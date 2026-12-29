//! Centro de notificaciones del cliente (roadmap 30, migración 0028): en un
//! solo lugar, lo que pasó en su cuenta.
//!
//! - **Listar** ([`listar`], `GET /api/v1/wealth/notifications`): una página de
//!   `kyc.v_notificaciones` leída con el rol del cliente y RLS, de la más
//!   reciente a la más antigua, con un cursor opaco como el del rastreador
//!   SPEI; `?category=` la limita a `MARKET`, `TRANSFERS` o `SECURITY`. Cada
//!   respuesta trae cuántas faltan por leer, en total y por categoría, de la
//!   misma foto (REPEATABLE READ): el contador del timbre y la lista nunca se
//!   contradicen.
//! - **Marcar leído** ([`marcar`], `POST /api/v1/wealth/notifications/read`):
//!   con `id`, esa; sin él, todas las que el cliente veía al pedirlo (a lo más
//!   [`MAXIMO_MARCAS`]; las que lleguen después siguen sin leer). Primero se
//!   confirma que la notificación es suya, leyendo con su rol; después se
//!   escribe la marca con `sc_kyc` a su nombre, y la RLS de 0028 solo deja
//!   escribir las del cliente de la transacción. Devuelve cuántas se marcaron
//!   y los contadores ya actualizados: el timbre se apaga sin otra consulta.
//! - **En tiempo real**: la base de datos avisa por `sc_boveda` cuando llega
//!   una notificación o se marcan leídas (0028), y la central de la bóveda
//!   reenvía el conteo nuevo por el WebSocket que ya está abierto
//!   (`notifications.changed`, [`crate::boveda`]).
//!
//! Nada se copia: cada notificación se proyecta del hecho que ya está
//! registrado (un objetivo de precio, una compra de un plan, un SPEI, una
//! aclaración, la bitácora de seguridad, los avisos de los pagos de una empresa). Nada de prevención de lavado de
//! dinero sale por aquí: la vista no lee esas tablas ni esas columnas (aviso
//! indebido, art. 115 de la Ley de Instituciones de Crédito), así que un
//! cliente con la cuenta congelada ve sus notificaciones como cualquier otro.

use chrono::{DateTime, TimeZone, Utc};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use crate::{
    db::{self, Rol},
    dinero,
    error::{AppError, AppResult},
};

/// Notificaciones por página, si no se pide otra cosa.
pub const PAGINA: i64 = 30;
/// Notificaciones por página, a lo más.
pub const MAXIMO_PAGINA: i64 = 100;
/// Notificaciones que "marcar todas" marca de una vez. Lo que no alcance queda
/// sin leer y se marca al volver a pedirlo: nadie escribe miles de filas por
/// un toque.
pub const MAXIMO_MARCAS: i64 = 500;
/// El `notificacion_id` más largo que admite la base de datos
/// (`ck_notificacion_id`: dos letras, un guion y a lo más 36 caracteres).
const MAXIMO_ID: usize = 39;

// -----------------------------------------------------------------------------
// Qué se pide
// -----------------------------------------------------------------------------

/// El filtro de la lista (`?category=`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub enum Categoria {
    /// Todas: el valor por omisión.
    #[default]
    #[serde(rename = "ALL")]
    Todas,
    /// Objetivos de precio alcanzados y compras de planes de ahorro.
    #[serde(rename = "MARKET")]
    Mercado,
    /// SPEI liquidados, devueltos o recibidos, los pasos de una aclaración y los
    /// pagos de una empresa que esperan a esta persona o que pidió ella (0038).
    #[serde(rename = "TRANSFERS")]
    Transferencias,
    /// Inicios de sesión desde un dispositivo nuevo y cambios de la cuenta.
    #[serde(rename = "SECURITY")]
    Seguridad,
}

impl Categoria {
    /// El valor de `kyc.v_notificaciones.categoria`; `None` para todas.
    const fn bd(self) -> Option<&'static str> {
        match self {
            Categoria::Todas => None,
            Categoria::Mercado => Some("MERCADO"),
            Categoria::Transferencias => Some("TRANSFERENCIAS"),
            Categoria::Seguridad => Some("SEGURIDAD"),
        }
    }
}

/// `POST /api/v1/wealth/notifications/read` (`MarkReadRequest`): con `id`, esa
/// notificación; sin él (o con el cuerpo vacío), todas las que el cliente ve.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SolicitudLectura {
    /// El `id` de una notificación de la lista; ausente o null, todas.
    #[serde(default)]
    pub id: Option<String>,
}

// -----------------------------------------------------------------------------
// Qué se devuelve
// -----------------------------------------------------------------------------

/// Cuántas faltan por leer, en total y por categoría (`UnreadCounts`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, FromRow)]
pub struct Conteo {
    pub total: i64,
    #[serde(rename = "market")]
    pub mercado: i64,
    #[serde(rename = "transfers")]
    pub transferencias: i64,
    #[serde(rename = "security")]
    pub seguridad: i64,
}

/// Una notificación como la ve su dueño (`Notification`). Los campos que no
/// vienen al caso van en null: cada tipo llena los suyos.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Notificacion {
    /// Estable y opaco: identifica el hecho para marcarlo leído.
    pub id: String,
    #[serde(rename = "category")]
    pub categoria: Categoria,
    /// `PRICE_TARGET_REACHED`, `SPEI_SETTLED`, `NEW_DEVICE_SIGN_IN`...
    #[serde(rename = "kind")]
    pub tipo: Tipo,
    #[serde(rename = "occurred_at")]
    pub ocurrida_en: DateTime<Utc>,
    #[serde(rename = "read")]
    pub leida: bool,
    /// El activo (mercado).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ticker: Option<String>,
    /// Lo que se compró (una compra de plan de ahorro).
    #[serde(rename = "quantity", skip_serializing_if = "Option::is_none")]
    pub cantidad: Option<Decimal>,
    /// El precio: el que alcanzó el objetivo, o el de la compra.
    #[serde(rename = "price", skip_serializing_if = "Option::is_none")]
    pub precio: Option<Decimal>,
    /// El objetivo que se alcanzó.
    #[serde(rename = "target_price", skip_serializing_if = "Option::is_none")]
    pub objetivo: Option<Decimal>,
    /// MXN: lo cobrado, lo enviado o lo recibido.
    #[serde(rename = "amount", skip_serializing_if = "Option::is_none")]
    pub monto: Option<Decimal>,
    /// Hacia dónde iba el precio, la frecuencia del plan o la clase del SPEI.
    #[serde(rename = "detail", skip_serializing_if = "Option::is_none")]
    pub sentido: Option<Detalle>,
    /// La contraparte del SPEI, la empresa de un pago o el dispositivo de un evento de seguridad.
    #[serde(rename = "name", skip_serializing_if = "Option::is_none")]
    pub nombre: Option<String>,
    /// El banco de la contraparte: su clave de 3 dígitos y su nombre.
    #[serde(rename = "bank", skip_serializing_if = "Option::is_none")]
    pub banco: Option<String>,
    /// Los últimos cuatro dígitos de la cuenta de la contraparte.
    #[serde(rename = "account_last4", skip_serializing_if = "Option::is_none")]
    pub cuenta: Option<String>,
    /// La IP de quien hizo el cambio de seguridad.
    #[serde(rename = "ip", skip_serializing_if = "Option::is_none")]
    pub ip: Option<String>,
    /// El folio de una aclaración, o el detalle de un evento (sesiones
    /// cerradas, códigos que quedan, minutos de inactividad...).
    #[serde(rename = "count", skip_serializing_if = "Option::is_none")]
    pub numero: Option<i32>,
    /// Por qué no se hizo una compra programada, en código.
    #[serde(rename = "reason", skip_serializing_if = "Option::is_none")]
    pub motivo: Option<Motivo>,
    /// A qué llevar al cliente: el objetivo, el plan, el SPEI, la aclaración o la solicitud de pago.
    #[serde(rename = "reference_id", skip_serializing_if = "Option::is_none")]
    pub referencia: Option<Uuid>,
}

/// `GET /api/v1/wealth/notifications` (`Notifications`).
#[derive(Debug, Clone, Serialize)]
pub struct Notificaciones {
    #[serde(rename = "notifications")]
    pub notificaciones: Vec<Notificacion>,
    /// Las que faltan por leer, de la misma foto que la página.
    #[serde(rename = "unread")]
    pub no_leidas: Conteo,
    /// Para pedir la página siguiente (`?cursor=`); null en la última.
    pub next_cursor: Option<String>,
}

/// `POST /api/v1/wealth/notifications/read` (`MarkReadResult`).
#[derive(Debug, Clone, Serialize)]
pub struct Lectura {
    /// Cuántas se marcaron ahora (0 si ya estaban leídas).
    #[serde(rename = "marked")]
    pub marcadas: i64,
    /// Las que siguen sin leer, ya con esta marca aplicada.
    #[serde(rename = "unread")]
    pub no_leidas: Conteo,
}

/// Qué pasó. Nombres de cara al cliente, en inglés como la interfaz; cada uno
/// corresponde a un `tipo` de `kyc.v_notificaciones`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Tipo {
    // Mercado
    #[serde(rename = "PRICE_TARGET_REACHED")]
    ObjetivoAlcanzado,
    #[serde(rename = "SAVINGS_PLAN_PURCHASE")]
    CompraProgramada,
    #[serde(rename = "SAVINGS_PLAN_SKIPPED")]
    CompraProgramadaOmitida,
    // Transferencias
    #[serde(rename = "DEPOSIT_RECEIVED")]
    DepositoRecibido,
    #[serde(rename = "DEPOSIT_RETURNED")]
    DepositoDevuelto,
    #[serde(rename = "TRANSFER_SETTLED")]
    EnvioLiquidado,
    #[serde(rename = "TRANSFER_RETURNED")]
    EnvioDevuelto,
    #[serde(rename = "TRANSFER_REJECTED")]
    EnvioRechazado,
    #[serde(rename = "CLARIFICATION_OPENED")]
    AclaracionAbierta,
    #[serde(rename = "CLARIFICATION_IN_REVIEW")]
    AclaracionEnRevision,
    #[serde(rename = "CLARIFICATION_RESOLVED")]
    AclaracionResuelta,
    #[serde(rename = "CLARIFICATION_REJECTED")]
    AclaracionRechazada,
    /// Un pago de una empresa que esta persona puede aprobar (0038).
    #[serde(rename = "PAYMENT_NEEDS_APPROVAL")]
    PagoPorAprobar,
    /// Lo que pasó con el pago de una empresa que pidió esta persona.
    #[serde(rename = "COMPANY_PAYMENT_APPROVED")]
    PagoEmpresaAprobado,
    #[serde(rename = "COMPANY_PAYMENT_REJECTED")]
    PagoEmpresaRechazado,
    #[serde(rename = "COMPANY_PAYMENT_EXPIRED")]
    PagoEmpresaVencido,
    #[serde(rename = "COMPANY_PAYMENT_FAILED")]
    PagoEmpresaFallido,
    // Seguridad y cuenta
    #[serde(rename = "NEW_DEVICE_SIGN_IN")]
    InicioNuevoDispositivo,
    #[serde(rename = "PASSWORD_CHANGED")]
    ContrasenaCambiada,
    #[serde(rename = "PASSWORD_RESET")]
    ContrasenaRestablecida,
    #[serde(rename = "PASSWORD_RESET_REQUESTED")]
    RestablecimientoSolicitado,
    #[serde(rename = "TWO_STEP_ENABLED")]
    MfaActivado,
    #[serde(rename = "TWO_STEP_DISABLED")]
    MfaDesactivado,
    #[serde(rename = "PASSKEY_ADDED")]
    PasskeyRegistrada,
    #[serde(rename = "PASSKEY_REMOVED")]
    PasskeyRevocada,
    #[serde(rename = "RECOVERY_CODES_CREATED")]
    CodigosGenerados,
    #[serde(rename = "RECOVERY_CODE_USED")]
    CodigoUsado,
    #[serde(rename = "SIGN_IN_PAUSED")]
    InicioPausado,
    #[serde(rename = "SESSIONS_SIGNED_OUT")]
    SesionesCerradas,
    #[serde(rename = "IDLE_TIMEOUT_UPDATED")]
    InactividadActualizada,
    #[serde(rename = "BENEFICIARIES_UPDATED")]
    BeneficiariosDesignados,
    #[serde(rename = "W8BEN_CERTIFIED")]
    W8benCertificado,
    #[serde(rename = "INVESTOR_PROFILE_UPDATED")]
    PerfilActualizado,
    /// A qué cuentas puede salir el dinero (0040); `account_last4`, cuál.
    #[serde(rename = "BANK_ACCOUNT_LINK_REQUESTED")]
    VinculacionIniciada,
    #[serde(rename = "BANK_ACCOUNT_LINKED")]
    CuentaVinculada,
    #[serde(rename = "BANK_ACCOUNT_REMOVED")]
    CuentaVinculadaRetirada,
    /// Soporte tramita el retiro de los factores perdidos (0040).
    #[serde(rename = "FACTOR_REMOVAL_REQUESTED")]
    RetiroSolicitado,
    /// `count`: 1 si se aprobó.
    #[serde(rename = "FACTOR_REMOVAL_DECIDED")]
    RetiroDecidido,
    #[serde(rename = "FACTOR_REMOVAL_CANCELLED")]
    RetiroCancelado,
    #[serde(rename = "FACTORS_REMOVED")]
    FactoresRetirados,
}

impl Tipo {
    /// El `tipo` de la vista; un valor desconocido no se inventa.
    fn de_bd(valor: &str) -> AppResult<Self> {
        Ok(match valor {
            "OBJETIVO_ALCANZADO" => Tipo::ObjetivoAlcanzado,
            "COMPRA_PROGRAMADA" => Tipo::CompraProgramada,
            "COMPRA_PROGRAMADA_OMITIDA" => Tipo::CompraProgramadaOmitida,
            "DEPOSITO_RECIBIDO" => Tipo::DepositoRecibido,
            "DEPOSITO_DEVUELTO" => Tipo::DepositoDevuelto,
            "ENVIO_LIQUIDADO" => Tipo::EnvioLiquidado,
            "ENVIO_DEVUELTO" => Tipo::EnvioDevuelto,
            "ENVIO_RECHAZADO" => Tipo::EnvioRechazado,
            "ACLARACION_ABIERTA" => Tipo::AclaracionAbierta,
            "ACLARACION_EN_REVISION" => Tipo::AclaracionEnRevision,
            "ACLARACION_RESUELTA" => Tipo::AclaracionResuelta,
            "ACLARACION_RECHAZADA" => Tipo::AclaracionRechazada,
            "PAGO_POR_APROBAR" => Tipo::PagoPorAprobar,
            "PAGO_EMPRESA_APROBADO" => Tipo::PagoEmpresaAprobado,
            "PAGO_EMPRESA_RECHAZADO" => Tipo::PagoEmpresaRechazado,
            "PAGO_EMPRESA_VENCIDO" => Tipo::PagoEmpresaVencido,
            "PAGO_EMPRESA_FALLIDO" => Tipo::PagoEmpresaFallido,
            "INICIO_NUEVO_DISPOSITIVO" => Tipo::InicioNuevoDispositivo,
            "CONTRASENA_CAMBIADA" => Tipo::ContrasenaCambiada,
            "CONTRASENA_RESTABLECIDA" => Tipo::ContrasenaRestablecida,
            "RESTABLECIMIENTO_SOLICITADO" => Tipo::RestablecimientoSolicitado,
            "MFA_ACTIVADO" => Tipo::MfaActivado,
            "MFA_DESACTIVADO" => Tipo::MfaDesactivado,
            "PASSKEY_REGISTRADA" => Tipo::PasskeyRegistrada,
            "PASSKEY_REVOCADA" => Tipo::PasskeyRevocada,
            "CODIGOS_RECUPERACION_GENERADOS" => Tipo::CodigosGenerados,
            "CODIGO_RECUPERACION_USADO" => Tipo::CodigoUsado,
            "INICIO_PAUSADO" => Tipo::InicioPausado,
            "SESIONES_CERRADAS" => Tipo::SesionesCerradas,
            "INACTIVIDAD_ACTUALIZADA" => Tipo::InactividadActualizada,
            "BENEFICIARIOS_DESIGNADOS" => Tipo::BeneficiariosDesignados,
            "W8BEN_CERTIFICADO" => Tipo::W8benCertificado,
            "PERFIL_INVERSIONISTA_ACTUALIZADO" => Tipo::PerfilActualizado,
            "CLABE_VERIFICACION_INICIADA" => Tipo::VinculacionIniciada,
            "CUENTA_VINCULADA" => Tipo::CuentaVinculada,
            "CUENTA_VINCULADA_RETIRADA" => Tipo::CuentaVinculadaRetirada,
            "FACTOR_RETIRO_SOLICITADO" => Tipo::RetiroSolicitado,
            "FACTOR_RETIRO_DECIDIDO" => Tipo::RetiroDecidido,
            "FACTOR_RETIRO_CANCELADO" => Tipo::RetiroCancelado,
            "FACTOR_RETIRADO" => Tipo::FactoresRetirados,
            otro => {
                tracing::error!(tipo = otro, "notificación de un tipo que la API no conoce");
                return Err(AppError::Interno(anyhow::anyhow!("tipo de notificación desconocido: {otro}")));
            }
        })
    }
}

/// El matiz de la notificación, con los nombres que ya usa el resto de la API:
/// hacia dónde iba el precio (`mercado::alertas::Direccion`), cada cuánto
/// compra el plan (`mercado::planes::Frecuencia`) o qué fue el SPEI
/// (`patrimonio::transferencias::Clase`). Los valores internos en español no
/// salen de la base de datos.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Detalle {
    #[serde(rename = "above")]
    Arriba,
    #[serde(rename = "below")]
    Abajo,
    #[serde(rename = "weekly")]
    Semanal,
    #[serde(rename = "biweekly")]
    Quincenal,
    #[serde(rename = "monthly")]
    Mensual,
    #[serde(rename = "deposit")]
    Deposito,
    #[serde(rename = "withdrawal")]
    Retiro,
    #[serde(rename = "payment")]
    Pago,
}

impl Detalle {
    fn de_bd(valor: &str) -> AppResult<Self> {
        Ok(match valor {
            "ARRIBA" => Detalle::Arriba,
            "ABAJO" => Detalle::Abajo,
            "SEMANAL" => Detalle::Semanal,
            "QUINCENAL" => Detalle::Quincenal,
            "MENSUAL" => Detalle::Mensual,
            "DEPOSITO" => Detalle::Deposito,
            "RETIRO" => Detalle::Retiro,
            "PAGO" => Detalle::Pago,
            otro => {
                tracing::error!(detalle = otro, "detalle de notificación que la API no conoce");
                return Err(AppError::Interno(anyhow::anyhow!("detalle de notificación desconocido: {otro}")));
            }
        })
    }
}

/// Por qué no se hizo una compra programada. Los cinco de cara al cliente; la
/// vista traduce cualquier otra regla a `NO_DISPONIBLE`, sin decir cuál.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Motivo {
    #[serde(rename = "INSUFFICIENT_CASH")]
    SaldoInsuficiente,
    #[serde(rename = "MARKET_CLOSED")]
    MercadoCerrado,
    #[serde(rename = "MARKET_UNAVAILABLE")]
    MercadoNoDisponible,
    #[serde(rename = "AMOUNT_TOO_SMALL")]
    MontoInsuficiente,
    #[serde(rename = "VERIFICATION_PENDING")]
    KycNoVerificado,
    /// No estaba disponible en ese momento.
    #[serde(rename = "UNAVAILABLE")]
    NoDisponible,
}

impl Motivo {
    fn de_bd(valor: &str) -> Self {
        match valor {
            "SALDO_INSUFICIENTE" => Motivo::SaldoInsuficiente,
            "MERCADO_CERRADO" => Motivo::MercadoCerrado,
            "MERCADO_NO_DISPONIBLE" => Motivo::MercadoNoDisponible,
            "MONTO_INSUFICIENTE" => Motivo::MontoInsuficiente,
            "KYC_NO_VERIFICADO" => Motivo::KycNoVerificado,
            // La vista ya manda NO_DISPONIBLE por cualquier otra regla; si
            // llegara una nueva, se dice lo mismo y no la regla.
            _ => Motivo::NoDisponible,
        }
    }
}

// -----------------------------------------------------------------------------
// La lista
// -----------------------------------------------------------------------------

/// Una fila de `kyc.v_notificaciones`.
#[derive(Debug, FromRow)]
struct Fila {
    id: String,
    categoria: String,
    tipo: String,
    ocurrida_en: DateTime<Utc>,
    leida: bool,
    ticker: Option<String>,
    cantidad: Option<Decimal>,
    precio: Option<Decimal>,
    objetivo: Option<Decimal>,
    monto: Option<Decimal>,
    sentido: Option<String>,
    nombre: Option<String>,
    banco: Option<String>,
    cuenta: Option<String>,
    ip: Option<String>,
    numero: Option<i32>,
    motivo: Option<String>,
    referencia: Option<Uuid>,
}

impl Fila {
    fn notificacion(self) -> AppResult<Notificacion> {
        let categoria = match self.categoria.as_str() {
            "MERCADO" => Categoria::Mercado,
            "TRANSFERENCIAS" => Categoria::Transferencias,
            "SEGURIDAD" => Categoria::Seguridad,
            otra => {
                tracing::error!(categoria = otra, "notificación de una categoría que la API no conoce");
                return Err(AppError::Interno(anyhow::anyhow!("categoría de notificación desconocida: {otra}")));
            }
        };
        Ok(Notificacion {
            id: self.id,
            categoria,
            tipo: Tipo::de_bd(&self.tipo)?,
            ocurrida_en: self.ocurrida_en,
            leida: self.leida,
            ticker: self.ticker,
            cantidad: self.cantidad.map(dinero::con_escala),
            precio: self.precio.map(dinero::con_escala),
            objetivo: self.objetivo.map(dinero::con_escala),
            monto: self.monto.map(dinero::con_escala),
            sentido: self.sentido.as_deref().map(Detalle::de_bd).transpose()?,
            // El nombre corto del banco acompaña a su clave: "012 · BBVA México".
            banco: self.banco.map(|clave| match crate::patrimonio::vinculadas::nombre_banco(&clave) {
                Some(nombre) => format!("{clave} · {nombre}"),
                None => clave,
            }),
            nombre: self.nombre,
            cuenta: self.cuenta,
            ip: self.ip,
            numero: self.numero,
            motivo: self.motivo.as_deref().map(Motivo::de_bd),
            referencia: self.referencia,
        })
    }
}

/// `{micros}_{id}`: la fecha y el id de la última notificación de la página.
/// El id lleva letras, dígitos y guiones (`ck_notificacion_id`), nunca `_`.
fn cursor_de(en: DateTime<Utc>, id: &str) -> String {
    format!("{}_{}", en.timestamp_micros(), id)
}

fn leer_cursor(cursor: &str) -> AppResult<(DateTime<Utc>, String)> {
    let invalido = || AppError::validacion("el cursor no es válido; pide la primera página sin cursor");
    let (micros, id) = cursor.split_once('_').ok_or_else(invalido)?;
    let micros: i64 = micros.parse().map_err(|_| invalido())?;
    let en = Utc.timestamp_micros(micros).single().ok_or_else(invalido)?;
    if id.is_empty() || id.len() > MAXIMO_ID {
        return Err(invalido());
    }
    Ok((en, id.to_owned()))
}

/// Cuántas faltan por leer, en total y por categoría. La consulta corre dentro
/// de la transacción que ya está abierta: el conteo y la página que lo
/// acompaña salen de la misma foto.
async fn conteo(tx: &mut db::Tx, cliente_id: Uuid) -> AppResult<Conteo> {
    let conteo = sqlx::query_as(
        "SELECT count(*) AS total, \
                count(*) FILTER (WHERE categoria = 'MERCADO') AS mercado, \
                count(*) FILTER (WHERE categoria = 'TRANSFERENCIAS') AS transferencias, \
                count(*) FILTER (WHERE categoria = 'SEGURIDAD') AS seguridad \
           FROM kyc.v_notificaciones WHERE cliente_id = $1 AND NOT leida",
    )
    .bind(cliente_id)
    .fetch_one(&mut **tx)
    .await?;
    Ok(conteo)
}

/// Las notificaciones del cliente, de la más reciente a la más antigua, y
/// cuántas faltan por leer.
pub async fn listar(
    pool: &PgPool,
    cliente_id: Uuid,
    categoria: Categoria,
    limite: Option<i64>,
    cursor: Option<&str>,
) -> AppResult<Notificaciones> {
    let limite = limite.unwrap_or(PAGINA);
    if !(1..=MAXIMO_PAGINA).contains(&limite) {
        return Err(AppError::validacion(format!("limit va de 1 a {MAXIMO_PAGINA}")));
    }
    let desde = cursor.map(leer_cursor).transpose()?;
    // Una foto: el conteo del timbre corresponde a la lista que lo acompaña.
    let mut tx = db::begin_lectura_instantanea_cliente(pool, cliente_id).await?;
    let mut filas: Vec<Fila> = sqlx::query_as(
        "SELECT id, categoria, tipo, ocurrida_en, leida, ticker, cantidad, precio, objetivo, monto, sentido, nombre, \
                banco, cuenta, ip, numero, motivo, referencia \
           FROM kyc.v_notificaciones \
          WHERE cliente_id = $1 AND ($2::text IS NULL OR categoria = $2) \
            AND ($3::timestamptz IS NULL OR (ocurrida_en, id) < ($3, $4)) \
          ORDER BY ocurrida_en DESC, id DESC LIMIT $5",
    )
    .bind(cliente_id)
    .bind(categoria.bd())
    .bind(desde.as_ref().map(|(en, _)| *en))
    .bind(desde.as_ref().map(|(_, id)| id.as_str()))
    .bind(limite + 1)
    .fetch_all(&mut *tx)
    .await?;
    let no_leidas = conteo(&mut tx, cliente_id).await?;
    tx.commit().await?;

    // Una de más dice si hay otra página.
    let hay_mas = filas.len() as i64 > limite;
    filas.truncate(limite as usize);
    let next_cursor = if hay_mas { filas.last().map(|f| cursor_de(f.ocurrida_en, &f.id)) } else { None };
    let notificaciones = filas.into_iter().map(Fila::notificacion).collect::<AppResult<Vec<_>>>()?;
    Ok(Notificaciones { notificaciones, no_leidas, next_cursor })
}

// -----------------------------------------------------------------------------
// Marcar leído
// -----------------------------------------------------------------------------

/// Marca una notificación o todas las que el cliente ve sin leer.
///
/// Dos pasos, cada uno con su rol: primero se lee con el del cliente (RLS: solo
/// lo suyo) lo que hay que marcar; después `sc_kyc` escribe las marcas a su
/// nombre, y la RLS de 0028 vuelve a exigir que sean suyas. Lo que llegue entre
/// los dos pasos sigue sin leer, y se marca al volver a pedirlo.
pub async fn marcar(pool: &PgPool, cliente_id: Uuid, solicitud: &SolicitudLectura) -> AppResult<Lectura> {
    let pendientes: Vec<(String, DateTime<Utc>)> = match solicitud.id.as_deref() {
        // Una: tiene que existir y ser suya (si no, para él no existe).
        Some(id) => {
            if id.is_empty() || id.len() > MAXIMO_ID {
                return Err(AppError::validacion("id: no es una notificación"));
            }
            let mut tx = db::begin_lectura_cliente(pool, cliente_id).await?;
            let fila: Option<(String, DateTime<Utc>)> = sqlx::query_as(
                "SELECT id, ocurrida_en FROM kyc.v_notificaciones WHERE cliente_id = $1 AND id = $2 AND NOT leida",
            )
            .bind(cliente_id)
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
            // Ya leída: no es un error, no hay nada que hacer.
            let existe: bool = match &fila {
                Some(_) => true,
                None => {
                    sqlx::query_scalar(
                        "SELECT EXISTS (SELECT 1 FROM kyc.v_notificaciones WHERE cliente_id = $1 AND id = $2)",
                    )
                    .bind(cliente_id)
                    .bind(id)
                    .fetch_one(&mut *tx)
                    .await?
                }
            };
            tx.commit().await?;
            if !existe {
                return Err(AppError::no_encontrado("la notificación no existe"));
            }
            fila.into_iter().collect()
        }
        // Todas las que ve sin leer, hasta el tope.
        None => {
            let mut tx = db::begin_lectura_cliente(pool, cliente_id).await?;
            let filas = sqlx::query_as(
                "SELECT id, ocurrida_en FROM kyc.v_notificaciones WHERE cliente_id = $1 AND NOT leida \
                  ORDER BY ocurrida_en DESC, id DESC LIMIT $2",
            )
            .bind(cliente_id)
            .bind(MAXIMO_MARCAS)
            .fetch_all(&mut *tx)
            .await?;
            tx.commit().await?;
            filas
        }
    };

    let (ids, fechas): (Vec<String>, Vec<DateTime<Utc>>) = pendientes.into_iter().unzip();
    let mut tx = db::begin_por_cliente(pool, Rol::Kyc, cliente_id).await?;
    let marcadas = if ids.is_empty() {
        0
    } else {
        sqlx::query(
            "INSERT INTO kyc.notificaciones_leidas (cliente_id, notificacion_id, ocurrida_en) \
             SELECT $1, m.id, m.ocurrida_en FROM unnest($2::text[], $3::timestamptz[]) AS m(id, ocurrida_en) \
             ON CONFLICT (cliente_id, notificacion_id) DO NOTHING",
        )
        .bind(cliente_id)
        .bind(&ids)
        .bind(&fechas)
        .execute(&mut *tx)
        .await?
        .rows_affected() as i64
    };
    tx.commit().await?;

    // El conteo que el timbre necesita, ya con las marcas aplicadas.
    let mut tx = db::begin_lectura_cliente(pool, cliente_id).await?;
    let no_leidas = conteo(&mut tx, cliente_id).await?;
    tx.commit().await?;
    if marcadas > 0 {
        tracing::info!(target: "notificaciones", %cliente_id, marcadas, "notificaciones marcadas como leídas");
    }
    Ok(Lectura { marcadas, no_leidas })
}

/// Cuántas faltan por leer: para el WebSocket de la bóveda, que lo manda al
/// navegador cuando la base de datos avisa (0028).
pub async fn no_leidas(pool: &PgPool, cliente_id: Uuid) -> AppResult<Conteo> {
    let mut tx = db::begin_lectura_cliente(pool, cliente_id).await?;
    let conteo = conteo(&mut tx, cliente_id).await?;
    tx.commit().await?;
    Ok(conteo)
}

#[cfg(test)]
mod pruebas {
    use super::*;

    #[test]
    fn el_cursor_va_y_viene() {
        let en = Utc.with_ymd_and_hms(2026, 11, 30, 18, 4, 5).unwrap();
        let cursor = cursor_de(en, "ev-1234");
        assert_eq!(leer_cursor(&cursor).unwrap(), (en, "ev-1234".to_owned()));
        // Un id con un UUID: el cursor solo parte en el primer guion bajo.
        let cursor = cursor_de(en, "ts-0a000000-0000-0000-0000-000000000001");
        assert_eq!(leer_cursor(&cursor).unwrap().1, "ts-0a000000-0000-0000-0000-000000000001");
    }

    #[test]
    fn un_cursor_inventado_no_pasa() {
        for cursor in
            ["", "x", "abc_ev-1", "1_", &format!("1_{}", "x".repeat(MAXIMO_ID + 1)), "9223372036854775807_ev-1"]
        {
            assert!(leer_cursor(cursor).is_err(), "aceptó {cursor:?}");
        }
    }

    #[test]
    fn las_categorias_llevan_los_nombres_del_contrato() {
        for (categoria, nombre, bd) in [
            (Categoria::Todas, "\"ALL\"", None),
            (Categoria::Mercado, "\"MARKET\"", Some("MERCADO")),
            (Categoria::Transferencias, "\"TRANSFERS\"", Some("TRANSFERENCIAS")),
            (Categoria::Seguridad, "\"SECURITY\"", Some("SEGURIDAD")),
        ] {
            assert_eq!(serde_json::to_string(&categoria).unwrap(), nombre);
            assert_eq!(categoria.bd(), bd);
            // Y el filtro llega como lo manda el navegador.
            assert_eq!(serde_json::from_str::<Categoria>(nombre).unwrap(), categoria);
        }
        assert_eq!(Categoria::default(), Categoria::Todas);
    }

    #[test]
    fn el_detalle_sale_en_el_vocabulario_del_contrato() {
        for (bd, nombre) in [
            ("ARRIBA", "\"above\""),
            ("ABAJO", "\"below\""),
            ("SEMANAL", "\"weekly\""),
            ("QUINCENAL", "\"biweekly\""),
            ("MENSUAL", "\"monthly\""),
            ("DEPOSITO", "\"deposit\""),
            ("RETIRO", "\"withdrawal\""),
            ("PAGO", "\"payment\""),
        ] {
            assert_eq!(serde_json::to_string(&Detalle::de_bd(bd).unwrap()).unwrap(), nombre, "{bd}");
        }
        // Ningún valor interno en español sale tal cual.
        assert!(Detalle::de_bd("CONGELADA").is_err());
    }

    #[test]
    fn un_tipo_desconocido_no_se_inventa() {
        assert_eq!(Tipo::de_bd("OBJETIVO_ALCANZADO").unwrap(), Tipo::ObjetivoAlcanzado);
        assert!(Tipo::de_bd("CONGELAMIENTO_PREVENTIVO").is_err());
    }

    #[test]
    fn una_regla_interna_no_sale_como_motivo() {
        assert_eq!(Motivo::de_bd("SALDO_INSUFICIENTE"), Motivo::SaldoInsuficiente);
        assert_eq!(Motivo::de_bd("NO_DISPONIBLE"), Motivo::NoDisponible);
        // Si la vista cambiara, el motivo sigue siendo el neutral.
        assert_eq!(Motivo::de_bd("OPERACION_NO_DISPONIBLE"), Motivo::NoDisponible);
        assert_eq!(Motivo::de_bd("CUENTA_CONGELADA"), Motivo::NoDisponible);
    }

    #[test]
    fn ninguna_palabra_del_contrato_delata_la_prevencion_de_lavado() {
        /// Lo que una pantalla del cliente no dice (aviso indebido); las mismas
        /// palabras que vigilan `frontend/e2e/aml.mjs` y `ifpe.nota_neutral()`.
        const PROHIBIDAS: [&str; 20] = [
            "aml",
            "pld",
            "uif",
            "pep",
            "alert",
            "cumplimiento",
            "compliance",
            "sospech",
            "suspicious",
            "congel",
            "frozen",
            "freez",
            "preventiv",
            "investig",
            "riesgo",
            "risk",
            "retenid",
            "hold",
            "restrict",
            "block",
        ];
        let mut textos = Vec::new();
        for tipo in [
            Tipo::ObjetivoAlcanzado,
            Tipo::CompraProgramada,
            Tipo::CompraProgramadaOmitida,
            Tipo::DepositoRecibido,
            Tipo::DepositoDevuelto,
            Tipo::EnvioLiquidado,
            Tipo::EnvioDevuelto,
            Tipo::EnvioRechazado,
            Tipo::AclaracionAbierta,
            Tipo::AclaracionEnRevision,
            Tipo::AclaracionResuelta,
            Tipo::AclaracionRechazada,
            Tipo::InicioNuevoDispositivo,
            Tipo::ContrasenaCambiada,
            Tipo::ContrasenaRestablecida,
            Tipo::RestablecimientoSolicitado,
            Tipo::MfaActivado,
            Tipo::MfaDesactivado,
            Tipo::PasskeyRegistrada,
            Tipo::PasskeyRevocada,
            Tipo::CodigosGenerados,
            Tipo::CodigoUsado,
            Tipo::InicioPausado,
            Tipo::SesionesCerradas,
            Tipo::InactividadActualizada,
            Tipo::BeneficiariosDesignados,
            Tipo::W8benCertificado,
            Tipo::PerfilActualizado,
        ] {
            textos.push(serde_json::to_string(&tipo).unwrap());
        }
        for motivo in [
            Motivo::SaldoInsuficiente,
            Motivo::MercadoCerrado,
            Motivo::MercadoNoDisponible,
            Motivo::MontoInsuficiente,
            Motivo::KycNoVerificado,
            Motivo::NoDisponible,
        ] {
            textos.push(serde_json::to_string(&motivo).unwrap());
        }
        for texto in textos {
            let minusculas = texto.to_ascii_lowercase();
            for palabra in PROHIBIDAS {
                assert!(!minusculas.contains(palabra), "{texto} dice «{palabra}»: delata la prevención de lavado");
            }
        }
    }
}
