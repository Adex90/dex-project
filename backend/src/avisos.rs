//! Avisos por correo que no pide nadie: cambios sensibles de la cuenta, para su
//! dueño (riesgo 30), y aclaraciones por vencer, para los operadores (riesgo 45).
//!
//! - **Cambios de la cuenta** ([`Cambio`]): los beneficiarios, y a qué cuentas de
//!   banco puede salir el dinero. Quien los hizo pudo ser otro, con la sesión y la
//!   credencial del cliente: el correo llega por fuera de la aplicación. El de
//!   beneficiarios y los de cuentas vinculadas se suman a la notificación que da el
//!   centro de notificaciones (0028, 0040).
//! - **Con el cambio** (la bandeja de salida, `kyc.avisos_correo`, 0040). La base de
//!   datos escribe el correo pendiente en la misma transacción que el cambio y su
//!   evento: si el proceso muere después del COMMIT, o el proveedor no responde, lo
//!   envía después cualquier tarea del servicio ([`despachar`]; a lo más 10 veces en
//!   unas 4 horas). Un correo que no sale nunca deshace el cambio ni retrasa su
//!   respuesta, y repetirlo no lo duplica: su `id` es la clave de idempotencia.
//! - **El cambio de representante** de una empresa (0039) no pasa por la bitácora de
//!   nadie: se avisa después del COMMIT, en una tarea propia ([`hasta_el_final`]).
//! - **Qué dicen.** Qué cambió, cuándo y desde qué dispositivo. Nunca una CLABE
//!   completa (solo su terminación), un nombre o un porcentaje: el correo no es
//!   un canal cifrado. Nada de cumplimiento.

use std::future::Future;

use chrono::{DateTime, Utc};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    auth::{
        correo::{escapar_html, CorreoSaliente},
        sesiones::Origen,
    },
    db::{self, Rol},
    error::{AppError, AppResult},
    patrimonio::aclaraciones::{self, Plazos},
    state::AppState,
};

/// Operadores a los que se recuerda, a lo más.
const MAXIMO_OPERADORES: i64 = 50;

/// Lo que cambió en la cuenta.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Cambio {
    /// Una versión nueva de los beneficiarios: agregar, cambiar o quitar guarda
    /// siempre la lista completa.
    Beneficiarios,
    /// Alguien pidió vincular la cuenta que termina así.
    VinculacionPedida {
        terminacion: String,
    },
    /// Ya puede recibir retiros.
    CuentaVinculada {
        terminacion: String,
    },
    CuentaRetirada {
        terminacion: String,
    },
    /// La empresa pidió relevar a su representante legal: a ella y a quien releva (0039).
    RepresentantePedido,
    /// Dos operadores aprobaron el relevo.
    RepresentanteCambiado,
    /// Soporte pidió retirar los factores perdidos de la cuenta (0040).
    RetiroPedido,
    /// Se aprobó: se ejecuta en 24 horas. O no.
    RetiroDecidido {
        aprobado: bool,
    },
    RetiroCancelado,
    FactoresRetirados,
}

impl Cambio {
    /// El de un evento de la bitácora; `None` si no se avisa por correo.
    fn de_evento(evento: &str, detalle: Option<&str>) -> Option<Self> {
        let terminacion = || detalle.unwrap_or_default().to_owned();
        Some(match evento {
            "BENEFICIARIOS_DESIGNADOS" => Cambio::Beneficiarios,
            "CLABE_VERIFICACION_INICIADA" => Cambio::VinculacionPedida { terminacion: terminacion() },
            "CUENTA_VINCULADA" => Cambio::CuentaVinculada { terminacion: terminacion() },
            "CUENTA_VINCULADA_RETIRADA" => Cambio::CuentaRetirada { terminacion: terminacion() },
            "FACTOR_RETIRO_SOLICITADO" => Cambio::RetiroPedido,
            "FACTOR_RETIRO_DECIDIDO" => Cambio::RetiroDecidido { aprobado: detalle == Some("1") },
            "FACTOR_RETIRO_CANCELADO" => Cambio::RetiroCancelado,
            "FACTOR_RETIRADO" => Cambio::FactoresRetirados,
            _ => return None,
        })
    }

    fn asunto(&self) -> &'static str {
        match self {
            Cambio::Beneficiarios => "Your beneficiaries were updated",
            Cambio::VinculacionPedida { .. } => "A bank account is being linked to your account",
            Cambio::CuentaVinculada { .. } => "A bank account was linked to your account",
            Cambio::CuentaRetirada { .. } => "A bank account was removed from your account",
            Cambio::RepresentantePedido => "A change of legal representative was requested",
            Cambio::RepresentanteCambiado => "A company's legal representative was changed",
            Cambio::RetiroPedido => "Support was asked to remove your sign-in verification",
            Cambio::RetiroDecidido { aprobado: true } => "Your sign-in verification will be removed in 24 hours",
            Cambio::RetiroDecidido { aprobado: false } => "Your sign-in verification stays as it is",
            Cambio::RetiroCancelado => "The removal of your sign-in verification was cancelled",
            Cambio::FactoresRetirados => "Your sign-in verification was removed",
        }
    }

    fn frase(&self) -> String {
        match self {
            Cambio::Beneficiarios => "The beneficiaries of your Synthetic Capital account were changed.".into(),
            Cambio::VinculacionPedida { terminacion } => format!(
                "Someone signed in to your Synthetic Capital account asked to link the bank account ending in \
                 {terminacion}. Once verified, withdrawals can go to it."
            ),
            Cambio::CuentaVinculada { terminacion } => {
                format!("The bank account ending in {terminacion} is now linked: withdrawals can go to it.")
            }
            Cambio::CuentaRetirada { terminacion } => {
                format!("The bank account ending in {terminacion} was removed: withdrawals can no longer go to it.")
            }
            Cambio::RepresentantePedido => "A company you represent, or your company, asked to replace its legal \
                                            representative. Nothing changes until we review it."
                .into(),
            Cambio::RepresentanteCambiado => {
                "The change of legal representative was approved and is now in force.".into()
            }
            Cambio::RetiroPedido => "Someone who says they are you told us they lost their passkeys, authenticator app or \
                                     recovery codes and asked us to remove them. Nothing changes until we review it."
                .into(),
            Cambio::RetiroDecidido { aprobado: true } => {
                "We approved removing your passkeys, authenticator app or recovery codes. It happens 24 hours after this \
                 notice, and every device is then signed out. Until then you can cancel it in Security."
                    .into()
            }
            Cambio::RetiroDecidido { aprobado: false } => {
                "We reviewed the request to remove your passkeys, authenticator app or recovery codes and did not approve \
                 it. Nothing changed."
                    .into()
            }
            Cambio::RetiroCancelado => "The request to remove your passkeys, authenticator app or recovery codes was \
                                        cancelled. Nothing changed."
                .into(),
            Cambio::FactoresRetirados => {
                "The passkeys, authenticator app or recovery codes you reported as lost no longer work, and every device \
                 was signed out. Sign in with your password and set up a new one in Security."
                    .into()
            }
        }
    }
}

fn componer(
    id: Uuid,
    cliente_id: Uuid,
    para: &str,
    cambio: &Cambio,
    dispositivo: Option<&str>,
    cuando: DateTime<Utc>,
) -> CorreoSaliente {
    let asunto = cambio.asunto().to_owned();
    let frase = cambio.frase();
    let detalle = match dispositivo {
        Some(d) => format!("{} UTC, from {d}", cuando.format("%Y-%m-%d %H:%M")),
        None => format!("{} UTC", cuando.format("%Y-%m-%d %H:%M")),
    };
    let que_hacer = "If it was you, there is nothing to do. If it wasn't, sign in, change your password and sign out \
                     every other device in Security, then contact support.";
    let texto = format!(
        "Hello,\n\n{frase}\n\nWhen: {detalle}\n\n{que_hacer}\n\nSynthetic Capital\n\
         Custody Vault & Treasury (Bóveda de Custodia Patrimonial y Tesorería)\n"
    );
    let html = pagina(&asunto, &[&frase, &format!("When: {detalle}"), que_hacer]);
    CorreoSaliente { id, cliente_id, para: para.to_owned(), asunto, enlace: String::new(), texto, html }
}

fn pagina(titulo: &str, parrafos: &[&str]) -> String {
    let cuerpo: String = parrafos.iter().map(|p| format!("<p>{}</p>", escapar_html(p))).collect();
    format!(
        "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><title>{}</title></head>\
         <body style=\"font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#111827;line-height:1.5\">\
         <p>Hello,</p>{cuerpo}<p>Synthetic Capital<br><span style=\"color:#6b7280\">Custody Vault &amp; Treasury \
         (Bóveda de Custodia Patrimonial y Tesorería)</span></p></body></html>\n",
        escapar_html(titulo)
    )
}

/// Corre `operacion` hasta que termine aunque nadie la siga esperando, con la
/// misma actuación por una empresa ([`db::ACTUACION`]) de quien la pidió.
pub async fn hasta_el_final<T: Send + 'static>(
    operacion: impl Future<Output = AppResult<T>> + Send + 'static,
) -> AppResult<T> {
    let actuacion = db::actuacion();
    let tarea = tokio::spawn(async move {
        match actuacion {
            Some(a) => db::ACTUACION.scope(a, operacion).await,
            None => operacion.await,
        }
    });
    tarea.await.unwrap_or_else(|e| Err(AppError::Interno(anyhow::anyhow!("la operación no terminó: {e}"))))
}

/// Avisa por correo a la dirección de la cuenta. Llámese después del COMMIT, dentro
/// de [`hasta_el_final`].
pub async fn cambio_de_cuenta(estado: &AppState, cliente_id: Uuid, cambio: Cambio, origen: Option<&Origen>) {
    match direccion(estado, cliente_id).await {
        Ok(para) => {
            let dispositivo = origen.map(|o| o.dispositivo.as_str());
            estado.correo.entregar(componer(Uuid::new_v4(), cliente_id, &para, &cambio, dispositivo, Utc::now()));
        }
        Err(e) => tracing::error!(
            target: "correo", %cliente_id, codigo = e.codigo(), error = %e.detalle(),
            "ALERTA: un cambio de la cuenta quedó sin aviso por correo"
        ),
    }
}

// -----------------------------------------------------------------------------
// La bandeja de salida (0040)
// -----------------------------------------------------------------------------

/// Correos que toma una pasada.
const POR_PASADA: i32 = 50;
/// Los intentos que admite la base de datos.
const INTENTOS: i16 = 10;

#[derive(sqlx::FromRow)]
struct Pendiente {
    id: Uuid,
    cliente_id: Uuid,
    email: String,
    evento: String,
    dispositivo: Option<String>,
    detalle: Option<String>,
    ocurrido_en: DateTime<Utc>,
    intentos: i16,
}

/// Envía los correos pendientes que ya toca enviar; devuelve cuántos recibió el
/// proveedor. Varias a la vez, o en varios servidores, no toman el mismo.
pub async fn despachar(estado: &AppState) -> AppResult<usize> {
    let mut tx = db::begin(&estado.pool, Rol::Auth).await?;
    let pendientes: Vec<Pendiente> =
        sqlx::query_as("SELECT * FROM kyc.tomar_avisos_correo($1)").bind(POR_PASADA).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    let mut enviados = 0;
    for p in pendientes {
        let Some(cambio) = Cambio::de_evento(&p.evento, p.detalle.as_deref()) else {
            tracing::error!(target: "correo", evento = p.evento, "aviso por correo de un evento sin texto");
            continue;
        };
        let correo = componer(p.id, p.cliente_id, &p.email, &cambio, p.dispositivo.as_deref(), p.ocurrido_en);
        if estado.correo.enviar(correo).await {
            let mut tx = db::begin(&estado.pool, Rol::Auth).await?;
            sqlx::query("SELECT kyc.marcar_aviso_enviado($1)").bind(p.id).execute(&mut *tx).await?;
            tx.commit().await?;
            enviados += 1;
        } else if p.intentos >= INTENTOS {
            tracing::error!(
                target: "correo", cliente_id = %p.cliente_id, correo = %p.id,
                "ALERTA: un cambio de la cuenta quedó sin aviso por correo"
            );
        }
    }
    Ok(enviados)
}

/// Envía ya lo que un cambio acaba de dejar en la bandeja, sin hacer esperar a quien lo
/// pidió. Si no llega a correr, lo toma la siguiente pasada de `crate::tareas`.
pub fn despachar_ya(estado: &AppState) {
    let estado = estado.clone();
    tokio::spawn(async move {
        if let Err(e) = despachar(&estado).await {
            tracing::warn!(target: "correo", codigo = e.codigo(), error = %e.detalle(), "la bandeja de salida se reintenta");
        }
    });
}

async fn direccion(estado: &AppState, cliente_id: Uuid) -> AppResult<String> {
    let mut tx = db::begin_lectura_cliente(&estado.pool, cliente_id).await?;
    let para =
        sqlx::query_scalar("SELECT email FROM kyc.clientes WHERE id = $1").bind(cliente_id).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok(para)
}

// -----------------------------------------------------------------------------
// Aclaraciones por vencer
// -----------------------------------------------------------------------------

/// Revisa las aclaraciones activas contra su fecha objetivo
/// ([`aclaraciones::PLAZO_RESPUESTA_DIAS`]) y, si alguna vence pronto o ya
/// venció, lo deja en la bitácora (para la alarma) y lo recuerda por correo a los
/// operadores. Solo cuenta: ni el cliente ni el motivo salen de la consola.
///
/// Un correo por aclaración y plazo (7 días, 1 día, vencida), aunque lo corran varias
/// tareas: queda en `ifpe.aclaraciones_recordatorios` (0040) cuando el proveedor lo
/// recibió. La alerta de la bitácora, en cambio, se repite mientras haya vencidas. Si dos
/// tareas coinciden, la clave de idempotencia del correo (el día, el operador y lo que
/// dice) hace que el proveedor entregue uno.
pub async fn recordar_aclaraciones(estado: &AppState) -> AppResult<Plazos> {
    let plazos = aclaraciones::plazos(&estado.pool).await?;
    if plazos.vencidas > 0 {
        tracing::error!(target: "aclaraciones", vencidas = plazos.vencidas, por_vencer = plazos.por_vencer,
            "ALERTA: aclaraciones SPEI fuera de su plazo de respuesta");
    } else if plazos.por_vencer > 0 {
        tracing::warn!(target: "aclaraciones", por_vencer = plazos.por_vencer, "aclaraciones SPEI por vencer");
    } else {
        return Ok(plazos);
    }
    let nuevos = aclaraciones::por_recordar(&estado.pool).await?;
    if nuevos.is_empty() {
        return Ok(plazos);
    }
    let mut tx = db::begin_lectura(&estado.pool, Rol::Auth).await?;
    let operadores: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT c.id, c.email FROM kyc.credenciales cr JOIN kyc.clientes c ON c.id = cr.cliente_id \
          WHERE cr.rol = 'OPERADOR' AND cr.mfa_enabled ORDER BY c.id LIMIT $1",
    )
    .bind(MAXIMO_OPERADORES)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    if operadores.is_empty() {
        tracing::error!(target: "aclaraciones", "ALERTA: no hay operadores a quién recordar las aclaraciones");
    }
    let dia = crate::spei::hoy_cdmx();
    let mut recibido = false;
    for (id, email) in operadores {
        recibido |= estado.correo.enviar(recordatorio(id, &email, &plazos, &dia.to_string())).await;
    }
    // Sin nadie que lo recibiera no cuenta como enviado: se intenta en la siguiente pasada.
    if recibido {
        aclaraciones::registrar_recordatorios(&estado.pool, &nuevos).await?;
    }
    Ok(plazos)
}

fn recordatorio(operador_id: Uuid, para: &str, p: &Plazos, dia: &str) -> CorreoSaliente {
    let asunto = "SPEI clarifications need an answer".to_owned();
    let frase = format!(
        "Overdue: {}. Due within {} days: {}. The target is {} calendar days from the day each one was opened.",
        p.vencidas,
        aclaraciones::AVISO_DIAS,
        p.por_vencer,
        aclaraciones::PLAZO_RESPUESTA_DIAS
    );
    let accion = "Open the operations console and answer the oldest first.";
    let clave = Sha256::digest(format!("aclaraciones|{dia}|{operador_id}|{}|{}", p.vencidas, p.por_vencer));
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&clave[..16]);
    CorreoSaliente {
        id: uuid::Builder::from_random_bytes(bytes).into_uuid(),
        cliente_id: operador_id,
        para: para.to_owned(),
        texto: format!("Hello,\n\n{frase}\n\n{accion}\n\nSynthetic Capital\n"),
        html: pagina(&asunto, &[&frase, accion]),
        asunto,
        enlace: String::new(),
    }
}

#[cfg(test)]
mod pruebas {
    use super::*;

    #[test]
    fn el_correo_dice_que_cambio_sin_la_cuenta_completa_y_escapa_el_dispositivo() {
        let cuando = DateTime::from_timestamp(1_798_050_000, 0).unwrap();
        for (cambio, dice) in [
            (Cambio::Beneficiarios, "beneficiaries"),
            (Cambio::VinculacionPedida { terminacion: "0045".into() }, "asked to link the bank account ending in 0045"),
            (Cambio::CuentaVinculada { terminacion: "0045".into() }, "ending in 0045 is now linked"),
            (Cambio::CuentaRetirada { terminacion: "0045".into() }, "ending in 0045 was removed"),
        ] {
            let c =
                componer(Uuid::nil(), Uuid::nil(), "ana@example.mx", &cambio, Some("<b>Chrome</b> on macOS"), cuando);
            assert!(c.texto.contains(dice) && c.html.contains(dice), "{}", c.texto);
            assert!(!c.html.contains("<b>Chrome"), "{}", c.html);
            assert!(c.html.contains("&lt;b&gt;Chrome") && c.texto.contains("If it wasn't"));
        }
    }

    #[test]
    fn el_recordatorio_del_mismo_dia_repite_su_clave() {
        let p = Plazos { por_vencer: 2, vencidas: 1 };
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        let id = |op, p: &Plazos, dia| recordatorio(op, "op@bank.example.mx", p, dia).id;
        assert_eq!(id(a, &p, "2026-12-23"), id(a, &p, "2026-12-23"));
        assert_ne!(id(a, &p, "2026-12-23"), id(b, &p, "2026-12-23"));
        assert_ne!(id(a, &p, "2026-12-23"), id(a, &p, "2026-12-24"));
        assert_ne!(id(a, &p, "2026-12-23"), id(a, &Plazos { vencidas: 2, ..p }, "2026-12-23"));
    }
}
