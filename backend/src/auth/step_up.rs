//! Verificación reforzada (step-up) antes de las acciones sensibles
//! (migraciones 0022 y 0027).
//!
//! Sacar dinero de la cuenta (un retiro a una cuenta vinculada, una
//! transferencia a otra cuenta, un pago SPEI a terceros), cambiar a los
//! beneficiarios y administrar las llaves de acceso y los códigos de
//! recuperación piden, además de una sesión válida, haber comprobado de nuevo
//! una credencial hace poco. Vale la credencial más fuerte que la persona
//! tenga inscrita ([`Factores::metodos`]), en este orden:
//!
//! 1. **una llave de acceso** (WebAuthn, [`super::llaves`]), si registró una:
//!    biometría o PIN en su dispositivo, resistente al phishing;
//! 2. **el código TOTP vigente**, si activó el segundo factor;
//! 3. **un código de recuperación**, si tiene una llave o el TOTP y le quedan
//!    códigos: para cuando no tiene su dispositivo a la mano;
//! 4. **su contraseña**, solo si no tiene llave ni TOTP. Con un factor fuerte
//!    inscrito la contraseña ya no basta: un token robado junto con una
//!    contraseña filtrada no alcanza (riesgo 35 de DEPLOYMENT.md).
//!
//! `POST /auth/step-up` comprueba la credencial y abre en la sesión una
//! ventana de `kyc.vigencia_step_up()` (5 minutos, o hasta que la sesión
//! venza): la fecha la pone la base de datos, que además deja
//! `STEP_UP_VERIFICADO` en la bitácora con la IP y el dispositivo de esta
//! petición. Cada intento con un secreto (código TOTP, código de recuperación
//! o contraseña) cuenta en el mismo cupo que el inicio de sesión (5 fallos
//! bloquean la cuenta 15 minutos) y se cuenta **antes** de verificar, así una
//! ráfaga en paralelo no prueba más códigos. Cada fallo deja `STEP_UP_FALLIDO`
//! y la respuesta dice cuántos intentos quedan; el que agota el cupo cierra la
//! sesión (`BLOQUEO`), y quien tiene un token robado no se queda adivinando.
//! Un código TOTP sirve una sola vez, como en el inicio de sesión; un código de
//! recuperación también, para siempre. Una llave rechazada deja
//! PASSKEY_RECHAZADA y no cuenta en el cupo: una llave no se adivina.
//!
//! Las rutas sensibles llaman a [`Usuario::exigir_step_up`]: sin una ventana
//! abierta responden `403 STEP_UP_REQUERIDO` antes de tocar nada, y el cliente
//! repite la misma petición (con la misma clave de idempotencia) después de
//! verificar. La validación de cada petición lee la ventana junto con la
//! sesión; la designación de beneficiarios, las llaves y los códigos la
//! vuelven a exigir en la base de datos.

use chrono::{DateTime, Utc};
use serde::Serialize;
use sqlx::PgPool;
use uuid::Uuid;

use super::{
    llaves::{self, Proposito},
    mfa, password, rechazar_en_sesion, recuperacion,
    sesiones::Origen,
    webauthn::{Asercion, ErrorWebauthn, RespuestaUso},
    Usuario, MAX_INTENTOS, MINUTOS_BLOQUEO, SQL_RESERVAR_INTENTO,
};
use crate::{
    db::{self, Rol, Tx},
    error::{AppError, AppResult},
    models::kyc::RolUsuario,
    state::AppState,
};

/// Con qué se verifica, de la credencial más fuerte a la más débil.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Metodo {
    Passkey,
    Totp,
    CodigoRecuperacion,
    Contrasena,
}

/// Lo que la persona tiene inscrito (las llaves y los códigos, solo un cliente).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Factores {
    pub passkeys: bool,
    pub totp: bool,
    pub codigos: bool,
}

impl Factores {
    /// ¿Tiene una llave de acceso o el TOTP? Sin ninguno, inscribir el primero
    /// pide un código enviado a su correo ([`super::primer_factor`]).
    pub fn alguno_fuerte(self) -> bool {
        self.passkeys || self.totp
    }

    /// Los métodos que acepta la verificación reforzada, el preferido primero
    /// (nunca vacío).
    pub fn metodos(self) -> Vec<Metodo> {
        let mut metodos = Vec::with_capacity(3);
        if self.passkeys {
            metodos.push(Metodo::Passkey);
        }
        if self.totp {
            metodos.push(Metodo::Totp);
        }
        if metodos.is_empty() {
            metodos.push(Metodo::Contrasena);
        } else if self.codigos {
            metodos.push(Metodo::CodigoRecuperacion);
        }
        metodos
    }
}

/// Los factores de la persona, leídos en `tx` (rol sc_auth).
pub(crate) async fn factores(tx: &mut Tx, cliente_id: Uuid, rol: RolUsuario) -> AppResult<Factores> {
    let (totp, passkeys, codigos): (bool, bool, bool) = sqlx::query_as(
        "SELECT cr.mfa_enabled, \
                EXISTS (SELECT 1 FROM kyc.credenciales_webauthn p \
                         WHERE p.cliente_id = cr.cliente_id AND p.revocada_en IS NULL), \
                EXISTS (SELECT 1 FROM kyc.codigos_recuperacion c \
                          JOIN kyc.lotes_recuperacion l ON l.id = c.lote_id \
                         WHERE c.cliente_id = cr.cliente_id AND c.usado_en IS NULL AND l.reemplazado_en IS NULL) \
         FROM kyc.credenciales cr WHERE cr.cliente_id = $1",
    )
    .bind(cliente_id)
    .fetch_one(&mut **tx)
    .await?;
    let cliente = rol == RolUsuario::Cliente;
    Ok(Factores { passkeys: passkeys && cliente, totp, codigos: codigos && cliente })
}

/// `GET /auth/step-up`: con qué se verifica esta sesión y si ya tiene una
/// ventana abierta.
#[derive(Debug, Serialize)]
pub struct EstadoStepUp {
    /// El preferido: el primero de `metodos`.
    pub metodo: Metodo,
    /// Los que se aceptan, el preferido primero.
    pub metodos: Vec<Metodo>,
    /// Fin de la ventana abierta, si la hay.
    pub valido_hasta: Option<DateTime<Utc>>,
    /// Lo que le queda, con el reloj de la base de datos (0 sin ventana).
    pub segundos_restantes: i64,
    /// Lo que dura una ventana nueva.
    pub vigencia_segundos: i64,
}

/// `POST /auth/step-up`: la ventana recién abierta.
#[derive(Debug, Serialize)]
pub struct VentanaStepUp {
    /// Con qué se verificó.
    pub metodo: Metodo,
    pub valido_hasta: DateTime<Utc>,
    /// Segundos de la ventana: 300, o menos si la sesión vence antes.
    pub segundos: i64,
}

/// El estado de la sesión de `u` (lectura con sc_auth, que ve las llaves y los códigos).
pub async fn estado(pool: &PgPool, u: &Usuario) -> AppResult<EstadoStepUp> {
    let mut tx = db::begin_lectura(pool, Rol::Auth).await?;
    let (valido_hasta, segundos_restantes, vigencia_segundos): (Option<DateTime<Utc>>, i64, i64) = sqlx::query_as(
        "SELECT CASE WHEN s.step_up_valido_hasta > now() THEN s.step_up_valido_hasta END, \
                greatest(coalesce(floor(extract(epoch FROM s.step_up_valido_hasta - now())), 0), 0)::bigint, \
                extract(epoch FROM kyc.vigencia_step_up())::bigint \
         FROM kyc.sesiones s WHERE s.id = $1 AND s.cliente_id = $2",
    )
    .bind(u.sesion_id)
    .bind(u.cliente_id)
    .fetch_one(&mut *tx)
    .await?;
    let factores = factores(&mut tx, u.cliente_id, u.rol).await?;
    tx.commit().await?;
    let metodos = factores.metodos();
    Ok(EstadoStepUp { metodo: metodos[0], metodos, valido_hasta, segundos_restantes, vigencia_segundos })
}

/// La credencial con que se verifica.
#[derive(Debug, Clone, Copy)]
pub enum Credencial<'a> {
    /// El código de la app autenticadora.
    Totp(&'a str),
    Contrasena(&'a str),
    CodigoRecuperacion(&'a str),
    /// La respuesta de `navigator.credentials.get` a las opciones de
    /// `POST /auth/step-up/passkey` (`ceremonia`).
    Passkey {
        ceremonia: Uuid,
        respuesta: &'a RespuestaUso,
    },
}

impl Credencial<'_> {
    fn metodo(&self) -> Metodo {
        match self {
            Self::Totp(_) => Metodo::Totp,
            Self::Contrasena(_) => Metodo::Contrasena,
            Self::CodigoRecuperacion(_) => Metodo::CodigoRecuperacion,
            Self::Passkey { .. } => Metodo::Passkey,
        }
    }
}

/// Un secreto ya en su forma canónica.
enum Secreto<'a> {
    Totp(String),
    Contrasena(&'a str),
    CodigoRecuperacion(String),
}

impl Secreto<'_> {
    fn metodo(&self) -> Metodo {
        match self {
            Self::Totp(_) => Metodo::Totp,
            Self::Contrasena(_) => Metodo::Contrasena,
            Self::CodigoRecuperacion(_) => Metodo::CodigoRecuperacion,
        }
    }
}

/// Comprueba la credencial de `u` y abre la ventana de su sesión. Sin
/// credencial, o con una que la persona ya no puede usar, dice cuál pide.
pub async fn verificar(
    estado: &AppState,
    u: &Usuario,
    credencial: Option<Credencial<'_>>,
    origen: &Origen,
) -> AppResult<VentanaStepUp> {
    // Lo que no depende de la base de datos no gasta un intento.
    let secreto = match credencial {
        Some(Credencial::Totp(c)) => Some(Secreto::Totp(mfa::normalizar_codigo(c)?)),
        Some(Credencial::Contrasena(p)) if !p.is_empty() => Some(Secreto::Contrasena(p)),
        Some(Credencial::CodigoRecuperacion(c)) => {
            Some(Secreto::CodigoRecuperacion(recuperacion::normalizar(c).ok_or_else(|| {
                AppError::validacion("un código de recuperación tiene 16 letras y números (XXXX-XXXX-XXXX-XXXX)")
            })?))
        }
        _ => None,
    };
    // El método debe ser uno de los que la persona puede usar hoy.
    let metodos = {
        let mut tx = db::begin_lectura(&estado.pool, Rol::Auth).await?;
        let f = factores(&mut tx, u.cliente_id, u.rol).await?;
        tx.commit().await?;
        f.metodos()
    };
    let pedido = match credencial {
        Some(Credencial::Contrasena("")) => None,
        otra => otra.map(|c| c.metodo()),
    };
    match pedido {
        Some(m) if metodos.contains(&m) => {}
        otro => return Err(metodo_requerido(otro, &metodos)),
    }
    match (credencial, secreto) {
        (Some(Credencial::Passkey { ceremonia, respuesta }), _) => {
            verificar_con_llave(estado, u, ceremonia, respuesta, origen).await
        }
        (_, Some(secreto)) => verificar_con_secreto(estado, u, secreto, origen).await,
        _ => Err(metodo_requerido(None, &metodos)),
    }
}

#[derive(sqlx::FromRow)]
struct FilaIntento {
    password_hash: String,
    /// Este intento agotó el cupo y bloqueó la cuenta.
    agota: bool,
    /// Fallos contados, este incluido.
    intentos_fallidos: i32,
    totp_secret: Option<String>,
    totp_ultimo_paso: Option<i64>,
}

/// Un código TOTP, un código de recuperación o la contraseña: el intento
/// cuenta en el cupo antes de verificarse.
async fn verificar_con_secreto(
    estado: &AppState,
    u: &Usuario,
    secreto: Secreto<'_>,
    origen: &Origen,
) -> AppResult<VentanaStepUp> {
    // 1. El intento cuenta antes de verificar (como el inicio de sesión).
    let mut tx = db::begin(&estado.pool, Rol::Auth).await?;
    let reservado: Option<(String, bool)> = sqlx::query_as(SQL_RESERVAR_INTENTO)
        .bind(u.cliente_id)
        .bind(MAX_INTENTOS)
        .bind(MINUTOS_BLOQUEO as i32)
        .fetch_optional(&mut *tx)
        .await?;
    let Some((_, agota)) = reservado else {
        return Err(cuenta_bloqueada());
    };
    let fila: FilaIntento = sqlx::query_as(
        "SELECT password_hash, $2 AS agota, intentos_fallidos, totp_secret, totp_ultimo_paso \
         FROM kyc.credenciales WHERE cliente_id = $1",
    )
    .bind(u.cliente_id)
    .bind(agota)
    .fetch_one(&mut *tx)
    .await?;
    let factores = factores(&mut tx, u.cliente_id, u.rol).await?;
    tx.commit().await?;
    let restantes = (MAX_INTENTOS - fila.intentos_fallidos).max(0);

    // 2. Los factores mandan aunque hayan cambiado desde la lectura anterior:
    //    un método que ya no vale cuenta como un intento fallido.
    let metodos = factores.metodos();
    if !metodos.contains(&secreto.metodo()) {
        return Err(rechazar(estado, u, origen, fila.agota, metodo_requerido(Some(secreto.metodo()), &metodos)).await);
    }

    // 3. La credencial.
    let paso = match &secreto {
        Secreto::Totp(codigo) => {
            let sobre = fila
                .totp_secret
                .as_deref()
                .ok_or_else(|| AppError::Integridad(format!("{}: segundo factor activo sin secreto", u.cliente_id)))?;
            let secreto_totp = mfa::descifrar(estado, sobre, u.cliente_id)?;
            match mfa::verificar_codigo(&secreto_totp, codigo, mfa::ahora_seg(), fila.totp_ultimo_paso) {
                Some(paso) => Some(paso),
                None => {
                    let error = AppError::CredencialRechazada {
                        codigo: "CODIGO_MFA_INVALIDO",
                        mensaje: "el código de verificación no es válido; usa el código actual de tu app autenticadora"
                            .into(),
                        intentos_restantes: restantes,
                    };
                    return Err(rechazar(estado, u, origen, fila.agota, error).await);
                }
            }
        }
        Secreto::Contrasena(password_plano) => {
            // Argon2 sin retener una conexión.
            if !password::verificar((*password_plano).to_owned(), fila.password_hash.clone()).await? {
                let error = AppError::CredencialRechazada {
                    codigo: "CONTRASENA_ACTUAL_INCORRECTA",
                    mensaje: "la contraseña no es correcta".into(),
                    intentos_restantes: restantes,
                };
                return Err(rechazar(estado, u, origen, fila.agota, error).await);
            }
            None
        }
        // Se busca (y se bloquea) en la transacción que lo usa.
        Secreto::CodigoRecuperacion(_) => None,
    };

    // 4. Todo o nada: el cupo vuelve a cero, el paso TOTP o el código de
    //    recuperación quedan usados y la sesión abre su ventana (la fecha y
    //    los eventos los pone la base de datos, con la IP y el dispositivo de
    //    esta petición).
    let mut tx = db::begin(&estado.pool, Rol::Auth).await?;
    if let Secreto::CodigoRecuperacion(codigo) = &secreto {
        let Some(id) = recuperacion::buscar(&mut tx, u.cliente_id, codigo).await? else {
            drop(tx);
            let error = AppError::CredencialRechazada {
                codigo: "CODIGO_RECUPERACION_INVALIDO",
                mensaje: "el código de recuperación no es válido o ya se usó".into(),
                intentos_restantes: restantes,
            };
            return Err(rechazar(estado, u, origen, fila.agota, error).await);
        };
        recuperacion::marcar_usado(&mut tx, id, u.cliente_id, u.sesion_id, origen).await?;
    }
    let n = sqlx::query(
        "UPDATE kyc.credenciales SET intentos_fallidos = 0, bloqueado_hasta = NULL, \
           totp_ultimo_paso = coalesce($2, totp_ultimo_paso) \
         WHERE cliente_id = $1 AND ($2::bigint IS NULL OR totp_ultimo_paso IS NULL OR totp_ultimo_paso < $2)",
    )
    .bind(u.cliente_id)
    .bind(paso)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if n != 1 {
        // Otra petición usó el mismo código al mismo tiempo.
        return Err(AppError::conflicto(
            "CODIGO_MFA_USADO",
            "ese código ya se usó; espera el siguiente de tu app autenticadora",
        ));
    }
    let metodo = secreto.metodo();
    let (valido_hasta, segundos) = abrir_ventana(&mut tx, u, origen).await?;
    tx.commit().await?;
    tracing::info!(target: "auth", cliente_id = %u.cliente_id, sid = %u.sesion_id, ?metodo, segundos,
        "verificación reforzada: ventana abierta");
    Ok(VentanaStepUp { metodo, valido_hasta, segundos })
}

/// Una llave de acceso: la aserción al desafío de esta sesión, con una llave
/// activa de la persona. No cuenta en el cupo de intentos.
async fn verificar_con_llave(
    estado: &AppState,
    u: &Usuario,
    ceremonia: Uuid,
    respuesta: &RespuestaUso,
    origen: &Origen,
) -> AppResult<VentanaStepUp> {
    let asercion = Asercion::leer(respuesta);
    let desafio =
        llaves::gastar_desafio(&estado.pool, ceremonia, Proposito::StepUp, Some((u.cliente_id, u.sesion_id))).await?;
    let mut tx = db::begin(&estado.pool, Rol::Auth).await?;
    // Una cuenta bloqueada no verifica nada (como con los secretos).
    let bloqueada: bool = sqlx::query_scalar(
        "SELECT coalesce(bloqueado_hasta > now(), false) FROM kyc.credenciales WHERE cliente_id = $1 FOR UPDATE",
    )
    .bind(u.cliente_id)
    .fetch_one(&mut *tx)
    .await?;
    if bloqueada {
        return Err(cuenta_bloqueada());
    }
    let verificado = match asercion {
        Ok(asercion) => match llaves::llave_activa(&mut tx, &asercion.credencial, Some(u.cliente_id)).await? {
            Some(fila) => {
                llaves::verificar_uso(&estado.config.webauthn, &desafio, &asercion, &fila).map(|uso| (fila, uso))
            }
            None => Err(ErrorWebauthn::Credencial),
        },
        Err(e) => Err(e),
    };
    let (fila, uso) = match verificado {
        Ok(v) => v,
        Err(e) => {
            drop(tx);
            llaves::registrar_rechazo(&estado.pool, u.cliente_id, Some(u.sesion_id), origen, &e).await?;
            return Err(AppError::negocio(
                "PASSKEY_RECHAZADA",
                "tu llave de acceso no se pudo verificar; inténtalo de nuevo o usa otro método",
            ));
        }
    };
    llaves::registrar_uso(&mut tx, fila.id, uso).await?;
    sqlx::query("UPDATE kyc.credenciales SET intentos_fallidos = 0, bloqueado_hasta = NULL WHERE cliente_id = $1")
        .bind(u.cliente_id)
        .execute(&mut *tx)
        .await?;
    let (valido_hasta, segundos) = abrir_ventana(&mut tx, u, origen).await?;
    tx.commit().await?;
    tracing::info!(target: "auth", cliente_id = %u.cliente_id, sid = %u.sesion_id, passkey = %fila.id, segundos,
        "verificación reforzada con llave de acceso: ventana abierta");
    Ok(VentanaStepUp { metodo: Metodo::Passkey, valido_hasta, segundos })
}

/// Abre la ventana de la sesión de `u` en `tx` (la fecha y STEP_UP_VERIFICADO
/// los pone la base de datos, con la IP y el dispositivo de esta petición).
async fn abrir_ventana(tx: &mut Tx, u: &Usuario, origen: &Origen) -> AppResult<(DateTime<Utc>, i64)> {
    sqlx::query("SELECT set_config('sc.origen_ip', $1, true), set_config('sc.origen_dispositivo', $2, true)")
        .bind(origen.ip.map(|ip| ip.to_string()).unwrap_or_default())
        .bind(&origen.dispositivo)
        .execute(&mut **tx)
        .await?;
    let ventana: Option<(DateTime<Utc>, i64)> = sqlx::query_as(
        "UPDATE kyc.sesiones SET step_up_valido_hasta = now() \
         WHERE id = $1 AND cliente_id = $2 AND revocada_en IS NULL AND expira_en > now() \
         RETURNING step_up_valido_hasta, floor(extract(epoch FROM step_up_valido_hasta - now()))::bigint",
    )
    .bind(u.sesion_id)
    .bind(u.cliente_id)
    .fetch_optional(&mut **tx)
    .await?;
    // La sesión se cerró mientras tanto: nada queda.
    ventana.ok_or(AppError::NoAutenticado)
}

/// Un intento rechazado (ya contado): `STEP_UP_FALLIDO` en la bitácora. Si
/// agotó el cupo, la cuenta queda bloqueada, la sesión se cierra y la
/// respuesta lo dice (`SESION_BLOQUEADA`) en lugar de `error`. Una cuenta que
/// ya estaba bloqueada responde `BLOQUEADO` sin contar ni cerrar nada.
async fn rechazar(estado: &AppState, u: &Usuario, origen: &Origen, agota: bool, error: AppError) -> AppError {
    if let Err(e) = rechazar_en_sesion(&estado.pool, u, "STEP_UP_FALLIDO", agota, origen).await {
        return e;
    }
    if agota {
        AppError::SesionBloqueada { minutos: MINUTOS_BLOQUEO }
    } else {
        error
    }
}

/// Qué pedir cuando falta la credencial o la que llegó ya no vale
/// (`pedido`): la preferida de la persona.
fn metodo_requerido(pedido: Option<Metodo>, metodos: &[Metodo]) -> AppError {
    match (pedido, metodos.first().copied().unwrap_or(Metodo::Contrasena)) {
        (Some(Metodo::CodigoRecuperacion), Metodo::Passkey | Metodo::Totp) => AppError::negocio(
            "SIN_CODIGOS_RECUPERACION",
            "no tienes códigos de recuperación vigentes; verifica con tu llave de acceso o tu app autenticadora",
        ),
        (_, Metodo::Passkey) => AppError::negocio(
            "PASSKEY_REQUERIDA",
            "con una llave de acceso registrada, verifica con ella, con tu app autenticadora o con un código de recuperación",
        ),
        (_, Metodo::Totp) => codigo_requerido(),
        _ => contrasena_requerida(),
    }
}

fn codigo_requerido() -> AppError {
    AppError::negocio("CODIGO_MFA_REQUERIDO", "con el segundo factor activo, la verificación pide el código de tu app")
}

fn contrasena_requerida() -> AppError {
    AppError::negocio("CONTRASENA_REQUERIDA", "sin segundo factor, la verificación pide tu contraseña")
}

fn cuenta_bloqueada() -> AppError {
    AppError::Bloqueado("demasiados intentos fallidos; la cuenta está bloqueada temporalmente".into())
}

#[cfg(test)]
mod pruebas {
    use super::*;

    #[test]
    fn la_contrasena_solo_vale_sin_un_factor_fuerte() {
        use Metodo::*;
        let f = |passkeys, totp, codigos| Factores { passkeys, totp, codigos }.metodos();
        assert_eq!(f(false, false, false), [Contrasena]);
        assert_eq!(f(false, false, true), [Contrasena], "los códigos respaldan un factor fuerte, no a la contraseña");
        assert_eq!(f(false, true, false), [Totp]);
        assert_eq!(f(false, true, true), [Totp, CodigoRecuperacion]);
        assert_eq!(f(true, false, false), [Passkey]);
        assert_eq!(f(true, false, true), [Passkey, CodigoRecuperacion]);
        assert_eq!(f(true, true, true), [Passkey, Totp, CodigoRecuperacion]);
    }

    #[test]
    fn pide_el_metodo_preferido() {
        use Metodo::*;
        let codigo = |e: AppError| e.codigo().to_owned();
        assert_eq!(codigo(metodo_requerido(None, &[Passkey, CodigoRecuperacion])), "PASSKEY_REQUERIDA");
        assert_eq!(codigo(metodo_requerido(Some(Contrasena), &[Totp])), "CODIGO_MFA_REQUERIDO");
        assert_eq!(codigo(metodo_requerido(Some(Totp), &[Contrasena])), "CONTRASENA_REQUERIDA");
        assert_eq!(codigo(metodo_requerido(Some(CodigoRecuperacion), &[Totp])), "SIN_CODIGOS_RECUPERACION");
        assert_eq!(codigo(metodo_requerido(Some(CodigoRecuperacion), &[Contrasena])), "CONTRASENA_REQUERIDA");
    }
}
