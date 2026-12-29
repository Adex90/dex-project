//! Cuatro ojos en los pagos salientes de una persona moral (migración 0038).
//!
//! Los seis caminos que sacan dinero u oro de una bóveda (`/spei/transfer`,
//! `/wealth/withdraw`, `/wealth/gold/pay-spei`, `/ifpe/retiros`,
//! `/ifpe/transferencias`, `/ifpe/oro/transferencias`), a nombre de una
//! empresa, no pagan: [`solicitar`] valida el pago como siempre y lo deja
//! pendiente, con una copia inmutable de lo que se paga ([`Pago`]). Una persona
//! física paga como antes.
//!
//! Lo pide una persona con un papel, desde su propia sesión. La cuenta de la
//! empresa no pide pagos ([`es_de_empresa`]): no dice qué persona la usa, y
//! quien tuviera su contraseña y además aprobara haría solo las dos partes.
//!
//! [`aprobar`] lo ejecuta en una sola transacción:
//!
//! - lo aprueba **otra** persona con papel ADMIN_TESORERIA, desde su sesión con
//!   verificación reforzada, sobre lo que tiene en pantalla (la huella);
//! - el pago se arma solo con la copia guardada y corre a nombre de quien lo
//!   pidió: KYC, saldo, retenciones, PLD, lista blanca, papel y límites se
//!   revisan otra vez, con el dinero bloqueado;
//! - la base de datos no deja escribir la salida sin la solicitud pendiente y
//!   vigente, su aprobador y los mismos datos, y la cierra ahí mismo
//!   (`ifpe.fn_salida_autorizada`): dos aprobaciones a la vez pagan una sola
//!   vez, y la clave de idempotencia del pago es la de la solicitud;
//! - si el pago no puede hacerse por una regla (sin saldo, fuera de límite, más
//!   oro del máximo...), la solicitud queda FALLIDA y hay que pedirlo otra vez;
//!   si fue pasajero (sin precio del oro, sin SPEI), sigue pendiente.
//!
//! Un pago con oro guarda los pesos, el destino y el oro máximo ([`oro_maximo`]):
//! se vende al precio del momento de la aprobación.
//!
//! La base de datos avisa a quienes pueden aprobarlo cuando se pide, y a quien
//! lo pidió cuando se resuelve (`kyc.avisos_pago_empresa`, el centro de
//! notificaciones): sin correo de por medio.

use chrono::{DateTime, Utc};
use rust_decimal::{Decimal, RoundingStrategy};
use serde::{Deserialize, Serialize};
use sqlx::{types::Json, PgPool};
use uuid::Uuid;

use crate::{
    auth::Usuario,
    config::Config,
    db::{self, Rol, Tx},
    dinero,
    error::{AppError, AppResult},
    ledger,
    models::kyc::RolUsuario,
    oro::{
        self, calculo,
        pago_spei::{self, DestinoPago, SolicitudPagoOro},
        transferencias::{self, TransferenciaOro},
    },
    patrimonio::{
        modelos::{CuentaVinculada, VistaCuentaVinculada},
        vinculadas,
    },
    pld,
    spei::outbound::{self, SolicitudSpei},
    state::AppState,
};

/// Cuánto más oro del que se vio al pedirlo puede vender un pago, por si el
/// precio baja antes de la aprobación: 0.5 %. Con más no se paga y se pide otra
/// vez a la cotización del momento. La base de datos lo repite
/// (`ck_pago_empresa_oro_maximo`) y la pantalla lo dice (`GOLD_MARGIN_BPS`).
pub const MARGEN_ORO_PB: i64 = 50;

/// Lo que se paga: la copia que se guarda y lo único que se ejecuta. Los
/// importes van como texto, exactos.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "tipo", content = "carga", rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Pago {
    /// Un SPEI a un tercero.
    SpeiTercero {
        clabe: String,
        beneficiario_nombre: String,
        beneficiario_rfc_curp: Option<String>,
        #[serde(with = "rust_decimal::serde::str")]
        monto: Decimal,
        concepto: String,
        referencia_numerica: i32,
    },
    /// Un SPEI a una cuenta vinculada a nombre de la empresa.
    Retiro {
        clabe: String,
        cuenta_vinculada_id: Uuid,
        #[serde(with = "rust_decimal::serde::str")]
        monto: Decimal,
        concepto: String,
        referencia_numerica: i32,
    },
    /// Un SPEI pagado con oro: a una cuenta vinculada o a un tercero.
    PagoOroSpei {
        clabe: String,
        cuenta_vinculada_id: Option<Uuid>,
        beneficiario_nombre: Option<String>,
        beneficiario_rfc_curp: Option<String>,
        #[serde(with = "rust_decimal::serde::str")]
        monto: Decimal,
        concepto: String,
        referencia_numerica: i32,
        /// El oro que se vio al pedirlo, y lo más que puede venderse.
        #[serde(with = "rust_decimal::serde::str")]
        oro_esperado_mg: Decimal,
        #[serde(with = "rust_decimal::serde::str")]
        oro_maximo_mg: Decimal,
    },
    /// Pesos a otro cliente de la bóveda.
    TransferenciaMxn {
        clabe: String,
        #[serde(with = "rust_decimal::serde::str")]
        monto: Decimal,
        concepto: Option<String>,
    },
    /// Oro a otro cliente de la bóveda.
    TransferenciaOro {
        clabe: String,
        #[serde(with = "rust_decimal::serde::str")]
        oro_mg: Decimal,
        concepto: Option<String>,
    },
}

/// El pago que pide la petición, todavía sin validar.
#[derive(Debug, Clone)]
pub enum Pedido {
    Spei(SolicitudSpei),
    OroSpei(SolicitudPagoOro),
    TransferenciaMxn(ledger::Transferencia),
    TransferenciaOro(TransferenciaOro),
}

/// Lo más que puede vender un pago con oro: lo que se vio y [`MARGEN_ORO_PB`]
/// más, al µg hacia abajo: nunca pasa del margen.
pub fn oro_maximo(esperado_mg: Decimal) -> Decimal {
    (esperado_mg * Decimal::new(10_000 + MARGEN_ORO_PB, 4)).round_dp_with_strategy(3, RoundingStrategy::ToZero)
}

/// ¿El dinero es de una persona moral? Quien actúa siempre actúa por una; la
/// propia cuenta de la empresa no saca dinero: 403 `EMPRESA_NO_PIDE_PAGOS`.
pub async fn es_de_empresa(pool: &PgPool, u: &Usuario) -> AppResult<bool> {
    if u.actuando.is_some() {
        return Ok(true);
    }
    let mut tx = db::begin_lectura(pool, Rol::Kyc).await?;
    let moral: bool = sqlx::query_scalar("SELECT tipo_persona = 'MORAL' FROM kyc.clientes WHERE id = $1")
        .bind(u.cliente_id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    if moral {
        return Err(AppError::empresa_no_pide_pagos());
    }
    Ok(false)
}

// -----------------------------------------------------------------------------
// Pedir
// -----------------------------------------------------------------------------

/// Un pago recién pedido, o el mismo si repite su clave.
#[derive(Debug, Clone, Serialize)]
pub struct Solicitada {
    pub aprobacion: VistaPago,
    #[serde(skip)]
    pub nueva: bool,
}

/// La empresa opera y tiene con qué: `monto` pesos o `mg` de oro. Un
/// congelamiento preventivo no se dice aquí: lo resuelve PLD al ejecutar, con
/// la misma respuesta que cualquier operación bloqueada.
async fn exigir_fondos(tx: &mut Tx, empresa_id: Uuid, monto: Decimal, mg: Option<Decimal>) -> AppResult<()> {
    pld::cargar_perfil(tx, empresa_id).await?.exigir_operable()?;
    let cuenta_id = ledger::id_cuenta_ifpe_de_cliente(tx, empresa_id).await?;
    let cuenta =
        sqlx::query_as("SELECT * FROM ifpe.cuentas WHERE id = $1").bind(cuenta_id).fetch_one(&mut **tx).await?;
    ledger::exigir_debitable_salvo_aml(&cuenta)?;
    match mg {
        None => ledger::exigir_saldo(&cuenta, monto),
        Some(mg) => {
            let saldo = oro::saldo_oro(tx, empresa_id).await?;
            if saldo < mg {
                return Err(oro::oro_insuficiente(saldo));
            }
            Ok(())
        }
    }
}

/// La CLABE es de otro cliente de la bóveda.
async fn exigir_clabe_interna(tx: &mut Tx, empresa_id: Uuid, clabe: &str) -> AppResult<()> {
    if !crate::spei::clabe::es_valida(clabe) {
        return Err(AppError::validacion("CLABE destino inválida"));
    }
    let dueno: Option<Uuid> = sqlx::query_scalar(
        "SELECT c.cliente_id FROM ifpe.clabes_asignadas a JOIN ifpe.cuentas c ON c.id = a.cuenta_id \
          WHERE a.clabe = $1 AND a.activa",
    )
    .bind(clabe)
    .fetch_optional(&mut **tx)
    .await?;
    match dueno {
        None => Err(AppError::no_encontrado("la CLABE destino no corresponde a una cuenta de Synthetic Capital")),
        Some(d) if d == empresa_id => Err(AppError::validacion("no puedes transferir a tu propia cuenta")),
        Some(_) => Ok(()),
    }
}

/// La forma del SPEI, ya normalizada, y su cuenta vinculada (si no es a un tercero).
async fn validar_spei(tx: &mut Tx, s: &SolicitudSpei) -> AppResult<(outbound::SolicitudValida, Option<Uuid>)> {
    let v = outbound::validar(s)?;
    outbound::exigir_clabe_externa(tx, &v.clabe).await?;
    let vinculada = outbound::lista_blanca(tx, s.cliente_id, &v, s.cuenta_vinculada_id).await?;
    Ok((v, vinculada))
}

/// Valida el pedido y arma la copia que se guarda, con su valor en pesos.
async fn preparar(pool: &PgPool, config: &Config, pedido: Pedido) -> AppResult<(Pago, Decimal)> {
    Ok(match pedido {
        Pedido::Spei(s) => {
            let mut tx = db::begin_lectura(pool, Rol::Ifpe).await?;
            let (v, vinculada) = validar_spei(&mut tx, &s).await?;
            exigir_fondos(&mut tx, s.cliente_id, v.monto, None).await?;
            tx.commit().await?;
            let (clabe, monto) = (v.clabe.as_str().to_owned(), dinero::con_escala(v.monto));
            let pago = match (vinculada, v.nombre) {
                (Some(cuenta_vinculada_id), _) => Pago::Retiro {
                    clabe,
                    cuenta_vinculada_id,
                    monto,
                    concepto: v.concepto,
                    referencia_numerica: v.referencia,
                },
                (None, nombre) => Pago::SpeiTercero {
                    clabe,
                    beneficiario_nombre: nombre.unwrap_or_default(),
                    beneficiario_rfc_curp: v.rfc,
                    monto,
                    concepto: v.concepto,
                    referencia_numerica: v.referencia,
                },
            };
            (pago, v.monto)
        }
        Pedido::OroSpei(s) => {
            // Las mismas reglas del pago; la cotización solo dice cuánto oro se vio.
            let (spei, _) = pago_spei::validar(pool, config, &s).await?;
            let mut tx = db::begin_lectura(pool, Rol::Ifpe).await?;
            let (v, cuenta_vinculada_id) = validar_spei(&mut tx, &spei).await?;
            tx.commit().await?;
            let mut tx = db::begin_lectura(pool, Rol::Oro).await?;
            let cotizacion = oro::cotizacion_vigente(&mut tx, config, s.cliente_id, s.cotizacion_id).await?;
            let importes = calculo::para_pagar(v.monto, &cotizacion.precios()?).map_err(oro::rechazo)?;
            pago_spei::exigir_oro_visto(importes.mg, s.esperado_mg)?;
            exigir_fondos(&mut tx, s.cliente_id, v.monto, Some(importes.mg)).await?;
            tx.commit().await?;
            let pago = Pago::PagoOroSpei {
                clabe: v.clabe.as_str().to_owned(),
                cuenta_vinculada_id,
                beneficiario_nombre: v.nombre,
                beneficiario_rfc_curp: v.rfc,
                monto: dinero::con_escala(v.monto),
                concepto: v.concepto,
                referencia_numerica: v.referencia,
                oro_esperado_mg: oro::mg_api(importes.mg),
                oro_maximo_mg: oro_maximo(importes.mg),
            };
            (pago, v.monto)
        }
        Pedido::TransferenciaMxn(t) => {
            let monto = dinero::validar_monto(t.monto)?;
            ledger::validar_texto("concepto", t.concepto.as_deref(), 140)?;
            // Una empresa paga al centavo: es lo que ve y firma quien aprueba.
            if monto != monto.round_dp(2) {
                return Err(AppError::validacion("el monto admite como máximo 2 decimales"));
            }
            let mut tx = db::begin_lectura(pool, Rol::Ifpe).await?;
            exigir_clabe_interna(&mut tx, t.cliente_origen_id, &t.clabe_destino).await?;
            exigir_fondos(&mut tx, t.cliente_origen_id, monto, None).await?;
            tx.commit().await?;
            let monto = dinero::con_escala(monto);
            (Pago::TransferenciaMxn { clabe: t.clabe_destino, monto, concepto: t.concepto }, monto)
        }
        Pedido::TransferenciaOro(t) => {
            calculo::microgramos(t.monto_mg).map_err(oro::rechazo)?;
            let concepto = transferencias::normalizar_concepto(t.concepto.as_deref())?;
            let mut tx = db::begin_lectura(pool, Rol::Oro).await?;
            exigir_clabe_interna(&mut tx, t.cliente_origen_id, &t.clabe_destino).await?;
            let media = oro::media_ofrecida(&mut tx, config).await?;
            let valor = calculo::valor_a_la_media(t.monto_mg, media).map_err(oro::rechazo)?;
            if valor <= Decimal::ZERO {
                return Err(AppError::negocio("MONTO_INSUFICIENTE", "el oro a transferir vale menos de un centavo"));
            }
            exigir_fondos(&mut tx, t.cliente_origen_id, valor, Some(t.monto_mg)).await?;
            tx.commit().await?;
            (Pago::TransferenciaOro { clabe: t.clabe_destino, oro_mg: oro::mg_api(t.monto_mg), concepto }, valor)
        }
    })
}

/// Deja pendiente el pago de la empresa, a nombre de `u`. Con la misma clave,
/// la misma solicitud (también después de decidida).
pub async fn solicitar(e: &AppState, u: &Usuario, clave: String, pedido: Pedido) -> AppResult<Solicitada> {
    // Una repetición no se valida otra vez: el saldo o la cotización ya pueden ser otros.
    if let Some(previa) = por_clave(&e.pool, u.cliente_id, &clave).await? {
        if previa.creada_por != u.persona_id() || !describe(&previa.pago.0, &pedido) {
            return Err(AppError::conflicto(
                "CLAVE_IDEMPOTENCIA_REUTILIZADA",
                "la clave de idempotencia ya se usó para otro pago",
            ));
        }
        return Ok(Solicitada { aprobacion: ver(&e.pool, u, previa.id).await?, nueva: false });
    }
    let (pago, valor) = preparar(&e.pool, &e.config, pedido).await?;
    let (tipo, carga) = partes(&pago)?;
    let (id, nueva): (Uuid, bool) = db::con_reintentos(|| async {
        let mut tx = db::begin(&e.pool, Rol::Kyc).await?;
        let r = sqlx::query_as("SELECT solicitud_id, nueva FROM kyc.solicitar_pago_empresa($1, $2, $3, $4, $5, $6)")
            .bind(u.cliente_id)
            .bind(&tipo)
            .bind(&carga)
            .bind(valor)
            .bind(&clave)
            .bind(u.sesion_id)
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(r)
    })
    .await?;
    Ok(Solicitada { aprobacion: ver(&e.pool, u, id).await?, nueva })
}

/// El tipo y la carga, como los guarda la base de datos.
fn partes(pago: &Pago) -> AppResult<(String, serde_json::Value)> {
    let mut v = serde_json::to_value(pago).map_err(|e| AppError::Interno(e.into()))?;
    let tipo = v["tipo"].as_str().unwrap_or_default().to_owned();
    Ok((tipo, v["carga"].take()))
}

/// ¿El pedido es el del pago ya guardado?
fn describe(p: &Pago, pedido: &Pedido) -> bool {
    match (p, pedido) {
        (
            Pago::SpeiTercero {
                clabe,
                beneficiario_nombre,
                beneficiario_rfc_curp,
                monto,
                concepto,
                referencia_numerica,
            },
            Pedido::Spei(s),
        ) => outbound::validar(s).is_ok_and(|v| {
            v.nombre.as_ref() == Some(beneficiario_nombre)
                && (v.clabe.as_str(), &v.rfc, v.monto, &v.concepto, v.referencia)
                    == (clabe.as_str(), beneficiario_rfc_curp, *monto, concepto, *referencia_numerica)
        }),
        (Pago::Retiro { clabe, cuenta_vinculada_id, monto, concepto, referencia_numerica }, Pedido::Spei(s)) => {
            outbound::validar(s).is_ok_and(|v| {
                v.nombre.is_none()
                    && s.cuenta_vinculada_id.map_or(true, |id| id == *cuenta_vinculada_id)
                    && (v.clabe.as_str(), v.monto, &v.concepto, v.referencia)
                        == (clabe.as_str(), *monto, concepto, *referencia_numerica)
            })
        }
        (
            Pago::PagoOroSpei {
                clabe,
                cuenta_vinculada_id,
                beneficiario_nombre,
                beneficiario_rfc_curp,
                monto,
                concepto,
                referencia_numerica,
                oro_esperado_mg,
                ..
            },
            Pedido::OroSpei(s),
        ) => {
            // Si va a una cuenta vinculada, su CLABE es la que se guardó.
            let spei = s.spei(clabe);
            spei.cuenta_vinculada_id == *cuenta_vinculada_id
                && s.esperado_mg == *oro_esperado_mg
                && outbound::validar(&spei).is_ok_and(|v| {
                    (v.clabe.as_str(), &v.nombre, &v.rfc, v.monto, &v.concepto, v.referencia)
                        == (
                            clabe.as_str(),
                            beneficiario_nombre,
                            beneficiario_rfc_curp,
                            *monto,
                            concepto,
                            *referencia_numerica,
                        )
                })
        }
        (Pago::TransferenciaMxn { clabe, monto, concepto }, Pedido::TransferenciaMxn(t)) => {
            *clabe == t.clabe_destino && *monto == t.monto && *concepto == t.concepto
        }
        (Pago::TransferenciaOro { clabe, oro_mg, concepto }, Pedido::TransferenciaOro(t)) => {
            *clabe == t.clabe_destino
                && *oro_mg == t.monto_mg
                && transferencias::normalizar_concepto(t.concepto.as_deref()).is_ok_and(|c| c == *concepto)
        }
        _ => false,
    }
}

// -----------------------------------------------------------------------------
// Ver
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "text", rename_all = "SCREAMING_SNAKE_CASE")]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum EstadoPago {
    Pendiente,
    Aprobada,
    Rechazada,
    Cancelada,
    Vencida,
    Ejecutada,
    Fallida,
}

/// La persona que pidió o decidió un pago.
#[derive(Debug, Clone, Serialize)]
pub struct Quien {
    pub email: String,
    pub nombre: String,
}

/// Una solicitud de pago, para la empresa y quien actúa por ella.
#[derive(Debug, Clone, Serialize)]
pub struct VistaPago {
    pub id: Uuid,
    #[serde(flatten)]
    pub pago: Pago,
    /// SHA-256 de lo que se paga: aprobar pide la que se tiene en pantalla.
    pub huella: String,
    /// Lo que saca de la empresa, en pesos (el oro, valuado al pedirlo).
    #[serde(with = "rust_decimal::serde::str")]
    pub monto_mxn: Decimal,
    /// El titular y los últimos dígitos de la cuenta vinculada, si va a una.
    pub cuenta_vinculada: Option<VistaCuentaVinculada>,
    pub estado: EstadoPago,
    pub creada_por: Quien,
    pub creada_en: DateTime<Utc>,
    pub expira_en: DateTime<Utc>,
    pub decidida_por: Option<Quien>,
    pub cerrada_en: Option<DateTime<Utc>>,
    /// Por qué se rechazó.
    pub motivo: Option<String>,
    /// Por qué no pudo pagarse (el código de la API).
    pub codigo_fallo: Option<String>,
    pub spei_outbound_id: Option<Uuid>,
    pub transaccion_id: Option<Uuid>,
    pub transferencia_oro_id: Option<Uuid>,
    /// Lo que puede hacer quien pregunta.
    pub puede_decidir: bool,
    pub puede_cancelar: bool,
    /// La pidió quien pregunta: la decide otra persona.
    pub es_propia: bool,
}

#[derive(sqlx::FromRow)]
struct Fila {
    id: Uuid,
    pago: Json<Pago>,
    huella: String,
    monto_mxn: Decimal,
    estado: EstadoPago,
    creada_por: Uuid,
    creada_por_email: String,
    creada_por_nombre: String,
    creada_en: DateTime<Utc>,
    expira_en: DateTime<Utc>,
    decidida_por_email: Option<String>,
    decidida_por_nombre: Option<String>,
    cerrada_en: Option<DateTime<Utc>>,
    motivo: Option<String>,
    codigo_fallo: Option<String>,
    spei_outbound_id: Option<Uuid>,
    transaccion_id: Option<Uuid>,
    transferencia_oro_id: Option<Uuid>,
}

/// Una que ya venció se ve VENCIDA aunque la tarea aún no la haya marcado.
const FILAS: &str = "\
    SELECT s.id, jsonb_build_object('tipo', s.tipo, 'carga', s.carga) AS pago, s.huella::text AS huella, s.monto_mxn, \
           CASE WHEN s.estado = 'PENDIENTE' AND s.expira_en <= clock_timestamp() THEN 'VENCIDA' ELSE s.estado END AS estado, \
           s.creada_por, m.email AS creada_por_email, \
           concat_ws(' ', m.nombre, m.apellido_paterno, m.apellido_materno) AS creada_por_nombre, s.creada_en, \
           s.expira_en, c.email AS decidida_por_email, \
           CASE WHEN c.id IS NOT NULL THEN concat_ws(' ', c.nombre, c.apellido_paterno, c.apellido_materno) END \
             AS decidida_por_nombre, \
           s.cerrada_en, s.motivo, s.codigo_fallo, s.spei_outbound_id, s.transaccion_id, s.transferencia_oro_id \
      FROM kyc.solicitudes_pago_empresa s JOIN kyc.clientes m ON m.id = s.creada_por \
      LEFT JOIN kyc.clientes c ON c.id = s.decidida_por ";

fn vista(f: Fila, u: &Usuario, vinculadas: &[CuentaVinculada]) -> VistaPago {
    let es_propia = f.creada_por == u.persona_id();
    let pendiente = f.estado == EstadoPago::Pendiente;
    let admin = u.actuando.is_some_and(|a| a.rol == super::empresa::RolEmpresa::AdminTesoreria);
    let cuenta = match &f.pago.0 {
        Pago::Retiro { cuenta_vinculada_id, .. } => Some(*cuenta_vinculada_id),
        Pago::PagoOroSpei { cuenta_vinculada_id, .. } => *cuenta_vinculada_id,
        _ => None,
    };
    VistaPago {
        id: f.id,
        cuenta_vinculada: vinculadas.iter().find(|c| Some(c.id) == cuenta).map(vinculadas::vista),
        pago: f.pago.0,
        huella: f.huella,
        monto_mxn: f.monto_mxn,
        estado: f.estado,
        creada_por: Quien { email: f.creada_por_email, nombre: f.creada_por_nombre },
        creada_en: f.creada_en,
        expira_en: f.expira_en,
        decidida_por: f
            .decidida_por_email
            .map(|email| Quien { email, nombre: f.decidida_por_nombre.unwrap_or_default() }),
        cerrada_en: f.cerrada_en,
        motivo: f.motivo,
        codigo_fallo: f.codigo_fallo,
        spei_outbound_id: f.spei_outbound_id,
        transaccion_id: f.transaccion_id,
        transferencia_oro_id: f.transferencia_oro_id,
        puede_decidir: pendiente && admin && !es_propia,
        puede_cancelar: pendiente && es_propia,
        es_propia,
    }
}

async fn por_clave(pool: &PgPool, empresa_id: Uuid, clave: &str) -> AppResult<Option<Fila>> {
    let mut tx = db::begin_lectura(pool, Rol::Kyc).await?;
    let fila =
        sqlx::query_as(sqlx::AssertSqlSafe(format!("{FILAS} WHERE s.empresa_id = $1 AND s.clave_idempotencia = $2")))
            .bind(empresa_id)
            .bind(clave)
            .fetch_optional(&mut *tx)
            .await?;
    tx.commit().await?;
    Ok(fila)
}

async fn cuentas_vinculadas(pool: &PgPool, empresa_id: Uuid) -> AppResult<Vec<CuentaVinculada>> {
    let mut tx = db::begin_lectura_cliente(pool, empresa_id).await?;
    let cuentas = sqlx::query_as("SELECT * FROM ifpe.cuentas_vinculadas WHERE cliente_id = $1")
        .bind(empresa_id)
        .fetch_all(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(cuentas)
}

/// `GET /empresa/aprobaciones/{id}`; una de otra empresa no existe.
pub async fn ver(pool: &PgPool, u: &Usuario, id: Uuid) -> AppResult<VistaPago> {
    let mut tx = db::begin_lectura(pool, Rol::Kyc).await?;
    let fila: Option<Fila> =
        sqlx::query_as(sqlx::AssertSqlSafe(format!("{FILAS} WHERE s.empresa_id = $1 AND s.id = $2")))
            .bind(u.cliente_id)
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
    tx.commit().await?;
    let fila = fila.ok_or_else(|| AppError::no_encontrado("la solicitud de pago no existe"))?;
    Ok(vista(fila, u, &cuentas_vinculadas(pool, u.cliente_id).await?))
}

/// `GET /empresa/aprobaciones`: las pendientes primero (la que vence antes,
/// arriba) y después la historia, lo más reciente primero.
pub async fn lista(pool: &PgPool, u: &Usuario, limite: i64) -> AppResult<Vec<VistaPago>> {
    let mut tx = db::begin_lectura(pool, Rol::Kyc).await?;
    let filas: Vec<Fila> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT * FROM ({FILAS} WHERE s.empresa_id = $1) x \
          ORDER BY x.estado = 'PENDIENTE' DESC, CASE WHEN x.estado = 'PENDIENTE' THEN x.expira_en END, \
                   x.creada_en DESC LIMIT $2"
    )))
    .bind(u.cliente_id)
    .bind(limite.clamp(1, 200))
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let cuentas = cuentas_vinculadas(pool, u.cliente_id).await?;
    Ok(filas.into_iter().map(|f| vista(f, u, &cuentas)).collect())
}

// -----------------------------------------------------------------------------
// Decidir
// -----------------------------------------------------------------------------

/// Solo decide una persona que actúa por la empresa; nunca su propia sesión.
fn aprobador(u: &Usuario) -> AppResult<Uuid> {
    if u.rol != RolUsuario::Cliente {
        return Err(AppError::Prohibido);
    }
    u.actuando.map(|a| a.persona_id).ok_or_else(|| {
        AppError::peticion(
            axum::http::StatusCode::FORBIDDEN,
            "APROBADOR_NO_AUTORIZADO",
            "la cuenta de la empresa no aprueba pagos: lo hace una persona con papel ADMIN_TESORERIA desde su sesión",
        )
    })
}

/// La clave del pago: la de su solicitud. Ninguna del cliente la repite (no
/// llevan `:` después de su prefijo).
fn clave_de_ejecucion(empresa_id: Uuid, id: Uuid) -> String {
    format!("cli:{empresa_id}:aprobacion:{id}")
}

/// ¿El pago no pudo hacerse por una regla, y no por algo pasajero ni por quien
/// aprueba?
fn es_definitivo(err: &AppError) -> bool {
    match err {
        AppError::Negocio { .. }
        | AppError::Validacion(_)
        | AppError::NoEncontrado(_)
        | AppError::Bloqueado(_)
        | AppError::OperacionNoDisponible
        // El papel de quien lo pidió ya no alcanza (el de quien aprueba tiene su propio código).
        | AppError::RolEmpresaInsuficiente => true,
        AppError::Conflicto { codigo, .. } => {
            !codigo.starts_with("ORO_COTIZACION") && !codigo.starts_with("PAGO_EMPRESA_")
        }
        _ => false,
    }
}

/// Aprueba la solicitud `id` y la paga (ver el módulo). Repetirla por la misma
/// persona, ya pagada, responde lo mismo.
pub async fn aprobar(e: &AppState, u: &Usuario, id: Uuid, huella: &str) -> AppResult<VistaPago> {
    let aprobador_id = aprobador(u)?;
    let previa = ver(&e.pool, u, id).await?;
    if ya_pagada_por(&e.pool, &previa, aprobador_id).await? {
        return Ok(previa);
    }
    db::con_reintentos(|| async {
        let mut tx = db::begin(&e.pool, Rol::Kyc).await?;
        sqlx::query("SELECT kyc.revisar_aprobacion_pago($1, $2, $3, $4, $5)")
            .bind(id)
            .bind(u.cliente_id)
            .bind(aprobador_id)
            .bind(u.sesion_id)
            .bind(huella)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    })
    .await?;
    // El contrato pudo cambiar desde que se pidió el pago: la empresa acepta el nuevo antes de pagar.
    let contratos = match previa.pago {
        Pago::PagoOroSpei { .. } | Pago::TransferenciaOro { .. } => super::contratos::PARA_ORO,
        _ => super::contratos::PARA_PESOS,
    };
    super::contratos::exigir(&e.pool, &e.config, u.cliente_id, contratos).await?;
    if !matches!(previa.pago, Pago::TransferenciaMxn { .. } | Pago::TransferenciaOro { .. }) {
        crate::routes::exigir_spei(e)?;
    }
    let maker = creada_por(&e.pool, id).await?;
    // A nombre de quien lo pidió: su papel y sus límites.
    let actuacion = db::Actuacion { persona_id: maker, solo_lectura: false };
    let salida =
        db::Salida { sesion_id: u.sesion_id, aprobacion: Some(db::Aprobacion { solicitud_id: id, aprobador_id }) };
    let pago = previa.pago.clone();
    let r = db::ACTUACION.scope(actuacion, db::SALIDA.scope(salida, ejecutar(e, u.cliente_id, id, pago))).await;
    match r {
        Ok(()) => {
            tracing::info!(solicitud = %id, "pago de empresa aprobado y ejecutado");
            ver(&e.pool, u, id).await
        }
        Err(err) => {
            // Otra aprobación simultánea pudo pagarla.
            let ahora = ver(&e.pool, u, id).await?;
            if ya_pagada_por(&e.pool, &ahora, aprobador_id).await? {
                return Ok(ahora);
            }
            if ahora.estado != EstadoPago::Pendiente {
                return Err(AppError::conflicto(
                    "PAGO_EMPRESA_NO_PENDIENTE",
                    "la solicitud ya no está pendiente; vuelve a cargarla",
                ));
            }
            if es_definitivo(&err) {
                registrar_fallo(e, u, id, aprobador_id, err.codigo()).await?;
            }
            Err(err)
        }
    }
}

async fn creada_por(pool: &PgPool, id: Uuid) -> AppResult<Uuid> {
    quien(pool, "SELECT creada_por FROM kyc.solicitudes_pago_empresa WHERE id = $1", id)
        .await?
        .ok_or_else(|| AppError::no_encontrado("la solicitud de pago no existe"))
}

async fn quien(pool: &PgPool, sql: &'static str, id: Uuid) -> AppResult<Option<Uuid>> {
    let mut tx = db::begin_lectura(pool, Rol::Kyc).await?;
    let v: Option<Option<Uuid>> = sqlx::query_scalar(sql).bind(id).fetch_optional(&mut *tx).await?;
    tx.commit().await?;
    Ok(v.flatten())
}

async fn ya_pagada_por(pool: &PgPool, v: &VistaPago, aprobador_id: Uuid) -> AppResult<bool> {
    Ok(v.estado == EstadoPago::Ejecutada
        && quien(pool, "SELECT decidida_por FROM kyc.solicitudes_pago_empresa WHERE id = $1", v.id).await?
            == Some(aprobador_id))
}

async fn registrar_fallo(e: &AppState, u: &Usuario, id: Uuid, aprobador_id: Uuid, codigo: &str) -> AppResult<()> {
    db::con_reintentos(|| async {
        let mut tx = db::begin(&e.pool, Rol::Kyc).await?;
        sqlx::query("SELECT kyc.registrar_fallo_pago_empresa($1, $2, $3, $4, $5)")
            .bind(id)
            .bind(u.cliente_id)
            .bind(aprobador_id)
            .bind(u.sesion_id)
            .bind(codigo)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    })
    .await
}

/// Paga lo guardado, por el mismo camino que un pago de una persona física.
async fn ejecutar(e: &AppState, empresa_id: Uuid, id: Uuid, pago: Pago) -> AppResult<()> {
    let clave_idempotencia = clave_de_ejecucion(empresa_id, id);
    match pago {
        Pago::SpeiTercero {
            clabe,
            beneficiario_nombre,
            beneficiario_rfc_curp,
            monto,
            concepto,
            referencia_numerica,
        } => {
            if !e.config.spei.transferencias_terceros {
                return Err(outbound::terceros_no_disponibles());
            }
            let s = SolicitudSpei {
                cliente_id: empresa_id,
                clabe_destino: clabe,
                beneficiario_nombre: Some(beneficiario_nombre),
                beneficiario_rfc_curp,
                monto,
                concepto: Some(concepto),
                referencia_numerica: Some(referencia_numerica),
                clave_idempotencia,
                cuenta_vinculada_id: None,
            };
            outbound::solicitar(&e.pool, &e.config.pld, &e.config.spei, &s).await.map(drop)
        }
        Pago::Retiro { clabe, cuenta_vinculada_id, monto, concepto, referencia_numerica } => {
            let s = SolicitudSpei {
                cliente_id: empresa_id,
                clabe_destino: clabe,
                beneficiario_nombre: None,
                beneficiario_rfc_curp: None,
                monto,
                concepto: Some(concepto),
                referencia_numerica: Some(referencia_numerica),
                clave_idempotencia,
                cuenta_vinculada_id: Some(cuenta_vinculada_id),
            };
            outbound::solicitar(&e.pool, &e.config.pld, &e.config.spei, &s).await.map(drop)
        }
        Pago::PagoOroSpei {
            clabe,
            cuenta_vinculada_id,
            beneficiario_nombre,
            beneficiario_rfc_curp,
            monto,
            concepto,
            referencia_numerica,
            oro_maximo_mg,
            ..
        } => {
            // El precio de ahora: si el mismo peso ya pide más oro del aprobado, no se paga.
            let cotizacion = oro::cotizar(&e.pool, &e.config, empresa_id).await?;
            let precios = calculo::Precios {
                media: cotizacion.media,
                compra: cotizacion.compra,
                venta: cotizacion.venta,
                diferencial_pb: cotizacion.diferencial_pb,
            };
            let importes = calculo::para_pagar(monto, &precios).map_err(oro::rechazo)?;
            if importes.mg > oro_maximo_mg {
                return Err(AppError::negocio(
                    "ORO_MAXIMO_EXCEDIDO",
                    format!(
                        "al precio de ahora el pago vendería {} mg de oro, más de los {oro_maximo_mg} que se aprobaron: pídelo otra vez",
                        oro::mg_api(importes.mg)
                    ),
                ));
            }
            let destino = match cuenta_vinculada_id {
                Some(id) => DestinoPago::Vinculada(id),
                None => DestinoPago::Tercero {
                    clabe,
                    nombre: beneficiario_nombre.unwrap_or_default(),
                    rfc_curp: beneficiario_rfc_curp,
                },
            };
            let s = SolicitudPagoOro {
                cliente_id: empresa_id,
                cotizacion_id: cotizacion.id,
                monto,
                esperado_mg: importes.mg,
                destino,
                concepto: Some(concepto),
                referencia_numerica: Some(referencia_numerica),
                clave_idempotencia,
            };
            pago_spei::pagar(&e.pool, &e.config, &s).await.map(drop)
        }
        Pago::TransferenciaMxn { clabe, monto, concepto } => {
            let t = ledger::Transferencia {
                cliente_origen_id: empresa_id,
                clabe_destino: clabe,
                monto,
                concepto,
                clave_idempotencia,
            };
            ledger::transferir(&e.pool, &e.config.pld, &t).await.map(drop)
        }
        Pago::TransferenciaOro { clabe, oro_mg, concepto } => {
            let t = TransferenciaOro {
                cliente_origen_id: empresa_id,
                clabe_destino: clabe,
                monto_mg: oro_mg,
                concepto,
                clave_idempotencia,
            };
            transferencias::transferir(&e.pool, &e.config, &t).await.map(drop)
        }
    }
}

/// Rechaza la solicitud, con su motivo: otra persona con papel ADMIN_TESORERIA.
pub async fn rechazar(pool: &PgPool, u: &Usuario, id: Uuid, motivo: &str) -> AppResult<VistaPago> {
    aprobador(u)?;
    let motivo = motivo.trim();
    if !(3..=300).contains(&motivo.chars().count()) || motivo.chars().any(char::is_control) {
        return Err(AppError::validacion("motivo: de 3 a 300 caracteres, en una sola línea"));
    }
    cerrar(pool, u, id, Some(motivo)).await
}

/// Cancela una solicitud pendiente: solo quien la hizo.
pub async fn cancelar(pool: &PgPool, u: &Usuario, id: Uuid) -> AppResult<VistaPago> {
    cerrar(pool, u, id, None).await
}

async fn cerrar(pool: &PgPool, u: &Usuario, id: Uuid, rechazo: Option<&str>) -> AppResult<VistaPago> {
    db::con_reintentos(|| async {
        let mut tx = db::begin(pool, Rol::Kyc).await?;
        let consulta = match rechazo {
            Some(motivo) => sqlx::query("SELECT kyc.rechazar_pago_empresa($1, $2, $3, $4)")
                .bind(id)
                .bind(u.cliente_id)
                .bind(u.sesion_id)
                .bind(motivo),
            None => sqlx::query("SELECT kyc.cancelar_pago_empresa($1, $2, $3)")
                .bind(id)
                .bind(u.cliente_id)
                .bind(u.sesion_id),
        };
        consulta.execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    })
    .await?;
    ver(pool, u, id).await
}

/// Marca VENCIDA cada solicitud que nadie decidió en 24 horas.
pub async fn vencer(pool: &PgPool) -> AppResult<i32> {
    let mut tx = db::begin(pool, Rol::Kyc).await?;
    let n = sqlx::query_scalar("SELECT kyc.vencer_pagos_empresa()").fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok(n)
}

#[cfg(test)]
mod pruebas {
    use super::*;

    #[test]
    fn el_oro_maximo_nunca_pasa_del_margen() {
        let d = |s: &str| s.parse::<Decimal>().unwrap();
        assert_eq!(oro_maximo(d("1000.000")), d("1005.000"));
        assert_eq!(oro_maximo(d("0.001")), d("0.001"));
        assert_eq!(oro_maximo(d("425.532")), d("427.659"));
    }

    #[test]
    fn la_carga_guarda_los_importes_como_texto() {
        let pago = Pago::TransferenciaMxn { clabe: "0".repeat(18), monto: Decimal::new(80000, 2), concepto: None };
        let (tipo, carga) = partes(&pago).unwrap();
        assert_eq!((tipo.as_str(), &carga["monto"]), ("TRANSFERENCIA_MXN", &serde_json::json!("800.00")));
        let vuelta: Pago = serde_json::from_value(serde_json::json!({ "tipo": tipo, "carga": carga })).unwrap();
        assert_eq!(vuelta, pago);
    }

    #[test]
    fn lo_pasajero_no_cierra_la_solicitud() {
        assert!(es_definitivo(&AppError::negocio("SALDO_INSUFICIENTE", "")));
        assert!(es_definitivo(&AppError::OperacionNoDisponible));
        for e in [
            AppError::Reintentable,
            AppError::StepUpRequerido,
            oro::no_disponible(),
            AppError::conflicto("ORO_COTIZACION_VENCIDA", ""),
            AppError::conflicto("PAGO_EMPRESA_NO_PENDIENTE", ""),
        ] {
            assert!(!es_definitivo(&e), "{e:?}");
        }
    }
}
