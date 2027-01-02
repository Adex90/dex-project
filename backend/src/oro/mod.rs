//! Oro asignado en fideicomiso (migración 0036, rol `sc_oro`).
//!
//! El cliente guarda oro físico junto a sus pesos y sus dólares: miligramos de
//! oro fino (ley 999.9) respaldados por lingotes identificados (número de
//! serie, refinador, peso fino) que custodia un fideicomiso irrevocable de
//! administración y custodia, fuera del balance de la institución. La base de
//! datos lleva las reglas: la cuenta en oro de cada cliente, el ledger
//! encadenado (`SC-ORO-v1`), la reserva de cada fideicomiso igual al oro de los
//! clientes (`SC_RESERVA_ORO_100`) y nunca mayor que sus lingotes en custodia
//! (`SC_LINGOTES_RESPALDO_100`), y los lotes fiscales de cada adquisición y
//! cada salida. Aquí se piden en el orden correcto y se recalculan los hashes.
//!
//! - **Cotizar** (`GET /api/v1/ifpe/oro/cotizacion`): como las divisas, la
//!   base de datos fija la cotización a partir de `ifpe.precios_oro` (media,
//!   compra, venta, diferencial por lado y vigencia); mientras el cliente
//!   tenga una suya sin usar, del mismo precio y con al menos
//!   [`MARGEN_REUSO_SEG`] de vida, se devuelve esa. Fuera de MODO_DEMO un
//!   precio SIMULADO no se ofrece (503 `ORO_NO_DISPONIBLE`), ni uno fuera de
//!   operación o uno del oráculo más viejo que su antigüedad máxima.
//! - **Convertir** ([`conversion`]): pesos o dólares a oro y de vuelta, con
//!   el diferencial a la vista y exactamente el importe que el cliente vio.
//!   Una cotización vigente se ejecuta aunque el oráculo se atrase después de
//!   emitirla, pero no con el precio fuera de operación (el interruptor de
//!   operación detiene también las ya emitidas).
//! - **Transferir** ([`transferencias`]): oro entre clientes de la bóveda,
//!   sin comisión y al instante, con verificación reforzada.
//! - **La cuenta, sus movimientos y lo que la bóveda muestra**: el oro en
//!   miligramos y su valor a la media, al centavo hacia abajo.
//! - **La comisión de custodia** ([`custodia`]): almacenaje y seguro, en oro,
//!   al cerrar cada mes, por la tarea periódica.
//! - **Pagar por SPEI con oro** ([`pago_spei`]): se vende el oro exacto para
//!   pagar y la orden SPEI sale en la misma transacción, con la enajenación
//!   en los lotes fiscales del cliente.
//!
//! Candados (se suman al orden global de [`crate::ledger`]): todo camino del
//! oro bloquea primero la bóveda MXN de cada cliente que toca (1 del orden
//! global), así que, con ella tomada, nada más cambia el oro de ese cliente
//! hasta el COMMIT. Después de la reserva en pesos (3) y, si hay tramo en
//! dólares, de la cuenta en dólares y la custodia en dólares: las cuentas en
//! oro, por id ascendente, y al final la reserva de un fideicomiso, de una en
//! una en el orden `(creado_en, id)` y siempre hacia adelante.
//!
//! Una operación sale de un solo fideicomiso: la compra va al primero con
//! lingotes libres suficientes y la venta sale del primero con oro suficiente.
//! Con varios fideicomisos, una venta mayor que lo que cualquiera de ellos
//! tiene no se ejecuta (503 `ORO_NO_DISPONIBLE`) aunque la suma alcance.

pub mod calculo;
pub mod conversion;
pub mod custodia;
pub mod fideicomisos;
pub mod pago_spei;
pub mod transferencias;

use axum::http::StatusCode;
use chrono::{DateTime, NaiveDate, Utc};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, PgConnection, PgPool};
use uuid::Uuid;

use crate::{
    config::Config,
    db::{self, Rol, Tx},
    dinero, divisas,
    error::{AppError, AppResult},
    ledger::hash,
    models::ifpe::TransaccionOro,
};
use calculo::{Precios, Rechazo};

/// Una cotización con menos vida que esto ya no se reusa: se emite otra.
pub const MARGEN_REUSO_SEG: i32 = divisas::MARGEN_REUSO_SEG;

/// El nombre de la unidad del oro en los importes de la API: miligramos de oro fino.
pub const MONEDA_ORO: &str = "XAU_MG";

/// Lo que hace con el oro una conversión, en la base de datos. En la API, la
/// dirección de [`conversion::Direccion`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "text")]
pub enum Sentido {
    /// El cliente compra oro con pesos (o con los pesos de sus dólares).
    #[sqlx(rename = "MXN_A_ORO")]
    #[serde(rename = "MXN_A_ORO")]
    MxnAOro,
    /// El cliente vende oro y recibe pesos (o dólares con esos pesos).
    #[sqlx(rename = "ORO_A_MXN")]
    #[serde(rename = "ORO_A_MXN")]
    OroAMxn,
}

/// Por qué se convierte: el cliente cambia, o vende lo exacto para pagar un SPEI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "text", rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Motivo {
    #[serde(rename = "CONVERSION")]
    Conversion,
    #[serde(rename = "PAGO_SPEI")]
    PagoSpei,
}

// -----------------------------------------------------------------------------
// Filas
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, FromRow)]
struct PrecioOro {
    precio_gramo: Decimal,
    diferencial_pb: i32,
    fuente: String,
    precio_en: DateTime<Utc>,
    antiguedad_maxima_seg: i32,
    operable: bool,
}

#[derive(Debug, Clone, FromRow)]
pub struct CotizacionOro {
    pub id: Uuid,
    pub cliente_id: Uuid,
    pub metal: String,
    pub precio_medio: Decimal,
    pub precio_compra: Decimal,
    pub precio_venta: Decimal,
    pub diferencial_pb: i32,
    pub fuente: String,
    pub precio_en: DateTime<Utc>,
    pub emitida_en: DateTime<Utc>,
    pub vence_en: DateTime<Utc>,
}

impl CotizacionOro {
    /// Sus precios, recalculados de la media: la base de datos los fijó con la
    /// misma regla (`ck_cotizacion_oro_precios`).
    pub(crate) fn precios(&self) -> AppResult<Precios> {
        let p = calculo::precios(self.precio_medio, self.diferencial_pb).map_err(rechazo)?;
        if p.compra != self.precio_compra || p.venta != self.precio_venta {
            return Err(AppError::Integridad(format!(
                "la cotización de oro {} no tiene los precios de su media",
                self.id
            )));
        }
        Ok(p)
    }
}

#[derive(Debug, Clone, FromRow)]
pub struct CuentaOro {
    pub id: Uuid,
    pub cliente_id: Uuid,
    pub cuenta_ifpe_id: Uuid,
    pub saldo_mg: Decimal,
    pub creado_en: DateTime<Utc>,
    pub actualizado_en: DateTime<Utc>,
}

// -----------------------------------------------------------------------------
// Contrato JSON (frontend/src/types/gold.ts)
// -----------------------------------------------------------------------------

/// `GoldQuote`: el precio que el cliente ve, su diferencial y hasta cuándo vale.
#[derive(Debug, Clone, Serialize)]
pub struct VistaCotizacionOro {
    #[serde(rename = "quote_id")]
    pub id: Uuid,
    /// "XAU/MXN": pesos por gramo de oro fino.
    pub pair: &'static str,
    #[serde(rename = "mid")]
    pub media: Decimal,
    /// Lo que recibe el cliente por cada gramo que vende.
    #[serde(rename = "bid")]
    pub compra: Decimal,
    /// Lo que paga el cliente por cada gramo que compra.
    #[serde(rename = "ask")]
    pub venta: Decimal,
    /// Por lado, en puntos base (50 = 0.50 %).
    #[serde(rename = "spread_bps")]
    pub diferencial_pb: i32,
    /// "simulated" u "oracle".
    #[serde(rename = "source")]
    pub fuente: &'static str,
    #[serde(rename = "price_as_of")]
    pub precio_en: DateTime<Utc>,
    #[serde(rename = "issued_at")]
    pub emitida_en: DateTime<Utc>,
    #[serde(rename = "expires_at")]
    pub vence_en: DateTime<Utc>,
    #[serde(rename = "valid_for_seconds")]
    pub vigencia_seg: i64,
}

impl From<&CotizacionOro> for VistaCotizacionOro {
    fn from(q: &CotizacionOro) -> Self {
        VistaCotizacionOro {
            id: q.id,
            pair: "XAU/MXN",
            media: precio_api(q.precio_medio),
            compra: precio_api(q.precio_compra),
            venta: precio_api(q.precio_venta),
            diferencial_pb: q.diferencial_pb,
            fuente: fuente_api(&q.fuente),
            precio_en: q.precio_en,
            emitida_en: q.emitida_en,
            vence_en: q.vence_en,
            vigencia_seg: (q.vence_en - q.emitida_en).num_seconds(),
        }
    }
}

/// El precio de referencia del oro, sin cotizar.
#[derive(Debug, Clone, Serialize)]
pub struct VistaPrecioOro {
    pub mid: Decimal,
    pub bid: Decimal,
    pub ask: Decimal,
    pub spread_bps: i32,
    pub source: &'static str,
    pub price_as_of: DateTime<Utc>,
    /// Si hoy se cotiza (se puede comprar, vender y transferir).
    pub tradable: bool,
}

/// La comisión de custodia vigente (almacenaje y seguro).
#[derive(Debug, Clone, Serialize)]
pub struct VistaTarifaCustodia {
    /// Puntos base anuales sobre el oro en custodia (40 = 0.40 %).
    pub annual_bps: i32,
    pub since: NaiveDate,
}

/// La comisión de custodia del mes en curso, como la cobraría su cierre si el
/// saldo no cambiara (`ifpe.comision_custodia_oro`, la misma función del cobro).
#[derive(Debug, Clone, Serialize)]
pub struct VistaComisionMes {
    /// "AAAA-MM", en la Ciudad de México.
    pub period: String,
    pub fee_mg: Decimal,
}

/// `GoldAccount`: el oro del cliente, su valor y las condiciones de su custodia.
#[derive(Debug, Clone, Serialize)]
pub struct VistaCuentaOro {
    /// `null` mientras el cliente no ha tenido oro.
    pub account_id: Option<Uuid>,
    /// Oro fino asignado, en miligramos (3 decimales: 1 µg).
    pub balance_mg: Decimal,
    /// Ese oro a la media vigente, al centavo hacia abajo; `null` sin precio.
    pub value_mxn: Option<Decimal>,
    /// Ley del oro: "999.9".
    pub fineness: &'static str,
    pub price: Option<VistaPrecioOro>,
    pub custody_fee: Option<VistaTarifaCustodia>,
    /// Estimada para el mes en curso; `null` sin cuenta en oro.
    pub month_fee: Option<VistaComisionMes>,
}

/// Un movimiento de la cuenta en oro, como lo ve su dueño.
#[derive(Debug, Clone, Serialize)]
pub struct VistaMovimientoOro {
    pub id: Uuid,
    pub sequence: i64,
    /// DEPOSITO_ORO, RETIRO_ORO, TRANSFERENCIA_ORO, COMPRA_ORO, VENTA_ORO o COMISION_CUSTODIA_AUC.
    #[serde(rename = "type")]
    pub tipo: String,
    /// "credit" (entra oro) o "debit" (sale).
    pub direction: &'static str,
    pub amount_mg: Decimal,
    /// Los pesos de una compra o una venta, o el valor de referencia de una
    /// transferencia o una comisión.
    pub mxn_amount: Option<Decimal>,
    /// El precio por gramo aplicado (compra o venta) o el de referencia.
    pub price_per_gram: Option<Decimal>,
    /// El concepto de una transferencia.
    pub concept: Option<String>,
    /// Una venta para pagar un SPEI (motivo PAGO_SPEI).
    pub spei_payment: bool,
    pub created_at: DateTime<Utc>,
    pub hash: String,
}

fn fuente_api(fuente: &str) -> &'static str {
    if fuente == "ORACULO" {
        "oracle"
    } else {
        "simulated"
    }
}

/// Un precio a sus 4 decimales (MXN por gramo).
pub(crate) fn precio_api(p: Decimal) -> Decimal {
    divisas::tasa_api(p)
}

/// Un peso de oro a sus 3 decimales (miligramos al µg).
pub(crate) fn mg_api(mg: Decimal) -> Decimal {
    let mut m = mg.round_dp(3);
    m.rescale(3);
    m
}

// -----------------------------------------------------------------------------
// Errores
// -----------------------------------------------------------------------------

/// El precio del oro no se cotiza: simulado fuera de MODO_DEMO, fuera de
/// operación o del oráculo y viejo (también `SC_ORO_NO_DISPONIBLE`).
pub fn no_disponible() -> AppError {
    AppError::peticion(
        StatusCode::SERVICE_UNAVAILABLE,
        "ORO_NO_DISPONIBLE",
        "el oro no se cotiza en este momento: abre cuando se conecte el oráculo de su precio",
    )
}

pub(crate) fn clave_reutilizada() -> AppError {
    AppError::conflicto(
        "CLAVE_IDEMPOTENCIA_REUTILIZADA",
        "la clave de idempotencia ya se usó para una operación distinta",
    )
}

pub(crate) fn rechazo(r: Rechazo) -> AppError {
    match r {
        Rechazo::ImporteInvalido => AppError::validacion(
            "el monto debe ser positivo, con 2 decimales como máximo (centavos) y hasta 999,999,999.99",
        ),
        Rechazo::PesoInvalido => AppError::validacion(
            "el oro se indica en miligramos: positivo, con 3 decimales como máximo (µg) y hasta 999,999,999.999",
        ),
        Rechazo::MontoInsuficiente => {
            AppError::negocio("MONTO_INSUFICIENTE", "el monto no alcanza para un microgramo de oro ni para un centavo")
        }
        Rechazo::PrecioInvalido => AppError::Integridad("la cotización del oro no tiene precios válidos".into()),
    }
}

/// Saldo en oro insuficiente, con lo que tiene.
pub(crate) fn oro_insuficiente(saldo: Decimal) -> AppError {
    AppError::negocio("SALDO_INSUFICIENTE", format!("saldo en oro insuficiente: tienes {} mg", mg_api(saldo)))
}

/// ¿Se ofrece hoy este precio? Real (o MODO_DEMO), en operación y fresco.
fn exigir_ofrecido(p: &PrecioOro, config: &Config) -> AppResult<()> {
    if !ofrecido(p, config) {
        return Err(no_disponible());
    }
    Ok(())
}

fn ofrecido(p: &PrecioOro, config: &Config) -> bool {
    let simulado = p.fuente != "ORACULO";
    // 0037: la menor de la antigüedad máxima de la base de datos y la de ORACULO_*.
    let viejo = !simulado
        && Utc::now().signed_duration_since(p.precio_en).num_seconds()
            > crate::oraculo::antiguedad_maxima(p.antiguedad_maxima_seg, config);
    p.operable && (!simulado || config.modo_demo) && !viejo
}

async fn leer_precio(conexion: &mut PgConnection) -> AppResult<Option<PrecioOro>> {
    Ok(sqlx::query_as(
        "SELECT precio_gramo, diferencial_pb, fuente, precio_en, antiguedad_maxima_seg, operable \
         FROM ifpe.precios_oro WHERE metal = 'XAU'",
    )
    .fetch_optional(conexion)
    .await?)
}

/// El precio medio vigente, si se ofrece: con él se valúa una transferencia.
pub(crate) async fn media_ofrecida(tx: &mut Tx, config: &Config) -> AppResult<Decimal> {
    let precio = leer_precio(tx).await?.ok_or_else(no_disponible)?;
    exigir_ofrecido(&precio, config)?;
    Ok(precio.precio_gramo)
}

// -----------------------------------------------------------------------------
// Cotizar
// -----------------------------------------------------------------------------

/// La cotización vigente del cliente: la suya sin usar o una nueva.
pub async fn cotizar(pool: &PgPool, config: &Config, cliente_id: Uuid) -> AppResult<VistaCotizacionOro> {
    let mut tx = db::begin(pool, Rol::Oro).await?;
    let precio = leer_precio(&mut tx).await?.ok_or_else(no_disponible)?;
    exigir_ofrecido(&precio, config)?;
    let vigente: Option<CotizacionOro> = sqlx::query_as(
        "SELECT q.* FROM ifpe.cotizaciones_oro q \
          WHERE q.cliente_id = $1 \
            AND q.vence_en > clock_timestamp() + $2 * interval '1 second' \
            AND q.precio_medio = $3 AND q.diferencial_pb = $4 AND q.fuente = $5 AND q.precio_en = $6 \
            AND NOT EXISTS (SELECT 1 FROM ifpe.conversiones_oro c WHERE c.cotizacion_id = q.id) \
          ORDER BY q.vence_en DESC LIMIT 1",
    )
    .bind(cliente_id)
    .bind(MARGEN_REUSO_SEG)
    .bind(precio.precio_gramo)
    .bind(precio.diferencial_pb)
    .bind(&precio.fuente)
    .bind(precio.precio_en)
    .fetch_optional(&mut *tx)
    .await?;
    let cotizacion = match vigente {
        Some(q) => q,
        // La base de datos pone los precios, la fuente y la vigencia.
        None => {
            sqlx::query_as("INSERT INTO ifpe.cotizaciones_oro (id, cliente_id) VALUES ($1, $2) RETURNING *")
                .bind(Uuid::new_v4())
                .bind(cliente_id)
                .fetch_one(&mut *tx)
                .await?
        }
    };
    tx.commit().await?;
    Ok(VistaCotizacionOro::from(&cotizacion))
}

/// La cotización con la que el cliente convierte: suya, sin usar, vigente y,
/// fuera de MODO_DEMO, del oráculo.
pub(crate) async fn cotizacion_vigente(
    tx: &mut Tx,
    config: &Config,
    cliente_id: Uuid,
    cotizacion_id: Uuid,
) -> AppResult<CotizacionOro> {
    let cotizacion: CotizacionOro = sqlx::query_as("SELECT * FROM ifpe.cotizaciones_oro WHERE id = $1")
        .bind(cotizacion_id)
        .fetch_optional(&mut **tx)
        .await?
        .filter(|q: &CotizacionOro| q.cliente_id == cliente_id)
        .ok_or_else(|| AppError::no_encontrado("la cotización no existe"))?;
    let usada: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM ifpe.conversiones_oro WHERE cotizacion_id = $1)")
            .bind(cotizacion.id)
            .fetch_one(&mut **tx)
            .await?;
    if usada {
        return Err(AppError::conflicto("ORO_COTIZACION_USADA", "esa cotización ya se usó; pide una nueva"));
    }
    if cotizacion.vence_en <= Utc::now() {
        return Err(AppError::conflicto("ORO_COTIZACION_VENCIDA", "la cotización venció; pide una nueva"));
    }
    if cotizacion.fuente != "ORACULO" && !config.modo_demo {
        return Err(no_disponible());
    }
    // Una cotización vigente se respeta aunque el oráculo se atrase (su precio
    // era fresco al emitirse), pero no con el precio fuera de operación: ese es
    // el interruptor de operación y detiene también las ya emitidas.
    let operable: Option<bool> = sqlx::query_scalar("SELECT operable FROM ifpe.precios_oro WHERE metal = 'XAU'")
        .fetch_optional(&mut **tx)
        .await?;
    if operable != Some(true) {
        return Err(no_disponible());
    }
    Ok(cotizacion)
}

// -----------------------------------------------------------------------------
// Cuentas, fideicomisos y el ledger del oro
// -----------------------------------------------------------------------------

/// El oro del cliente sin bloquear su cuenta (cero si no tiene). Con su bóveda
/// MXN bloqueada nada más lo cambia, así que basta para revisar que alcanza.
pub(crate) async fn saldo_oro(tx: &mut Tx, cliente_id: Uuid) -> AppResult<Decimal> {
    let saldo: Option<Decimal> = sqlx::query_scalar("SELECT saldo_mg FROM ifpe.cuentas_oro WHERE cliente_id = $1")
        .bind(cliente_id)
        .fetch_optional(&mut **tx)
        .await?;
    Ok(saldo.unwrap_or_default())
}

/// La cuenta en oro del cliente, abierta la primera vez (ligada a su bóveda
/// MXN). No la bloquea: ver [`bloquear_cuenta`].
pub(crate) async fn abrir_cuenta(tx: &mut Tx, cliente_id: Uuid, cuenta_ifpe_id: Uuid) -> AppResult<Uuid> {
    sqlx::query(
        "INSERT INTO ifpe.cuentas_oro (id, cliente_id, cuenta_ifpe_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    )
    .bind(Uuid::new_v4())
    .bind(cliente_id)
    .bind(cuenta_ifpe_id)
    .execute(&mut **tx)
    .await?;
    Ok(sqlx::query_scalar("SELECT id FROM ifpe.cuentas_oro WHERE cliente_id = $1")
        .bind(cliente_id)
        .fetch_one(&mut **tx)
        .await?)
}

pub(crate) async fn bloquear_cuenta(tx: &mut Tx, cuenta_oro_id: Uuid) -> AppResult<CuentaOro> {
    sqlx::query_as("SELECT * FROM ifpe.cuentas_oro WHERE id = $1 FOR NO KEY UPDATE")
        .bind(cuenta_oro_id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(|| AppError::no_encontrado("cuenta en oro no encontrada"))
}

/// Para qué se busca un fideicomiso.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Uso {
    /// Una compra: el primero activo con lingotes libres para el peso.
    Abonar,
    /// Una venta, un pago o una comisión: el primero con oro de clientes para el peso.
    Cargar,
}

/// El fideicomiso de una operación, ya bloqueado. Se bloquean de uno en uno en
/// el orden `(creado_en, id)` hasta dar con uno que sirva. Fuera de MODO_DEMO
/// nunca uno de demostración: sus lingotes no existen.
pub(crate) async fn fideicomiso(tx: &mut Tx, config: &Config, uso: Uso, mg: Decimal) -> AppResult<Uuid> {
    let candidatos: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM ifpe.reserva_oro WHERE ($1 OR NOT es_demostracion) AND ($2 OR activa) ORDER BY creado_en, id",
    )
    .bind(config.modo_demo)
    // Se vende de un fideicomiso inactivo (el cliente siempre puede salir); se compra solo en uno activo.
    .bind(uso == Uso::Cargar)
    .fetch_all(&mut **tx)
    .await?;
    for id in candidatos {
        let (saldo, activa): (Decimal, bool) =
            sqlx::query_as("SELECT saldo_mg, activa FROM ifpe.reserva_oro WHERE id = $1 FOR NO KEY UPDATE")
                .bind(id)
                .fetch_one(&mut **tx)
                .await?;
        let sirve = match uso {
            Uso::Cargar => saldo >= mg,
            Uso::Abonar => {
                let lingotes: Decimal = sqlx::query_scalar(
                    "SELECT coalesce(sum(peso_fino_mg), 0) FROM ifpe.lingotes_fideicomiso \
                     WHERE reserva_oro_id = $1 AND estado = 'EN_CUSTODIA'",
                )
                .bind(id)
                .fetch_one(&mut **tx)
                .await?;
                activa && lingotes - saldo >= mg
            }
        };
        if sirve {
            return Ok(id);
        }
    }
    Err(match uso {
        Uso::Abonar => AppError::negocio(
            "ORO_SIN_EXISTENCIAS",
            "no hay oro libre en custodia para esta compra; intenta con un monto menor",
        ),
        Uso::Cargar => {
            tracing::warn!(%mg, "ningún fideicomiso tiene el oro de la operación");
            no_disponible()
        }
    })
}

/// Un movimiento del ledger del oro.
pub(crate) struct NuevaTxOro<'a> {
    pub id: Uuid,
    pub tipo: &'static str,
    pub origen: Option<Uuid>,
    pub destino: Option<Uuid>,
    pub reserva: Option<Uuid>,
    pub monto_mg: Decimal,
    pub referencia: Uuid,
    pub clave: &'a str,
}

/// Inserta un movimiento del oro y verifica su hash. La base de datos asigna
/// la secuencia, el eslabón, la fecha y el hash (`ifpe.fn_encadenar_tx_oro`,
/// que además bloquea la cabeza del ledger del oro).
pub(crate) async fn insertar_tx_oro(tx: &mut Tx, n: NuevaTxOro<'_>) -> AppResult<TransaccionOro> {
    let t: TransaccionOro = sqlx::query_as(
        "INSERT INTO ifpe.transacciones_oro \
         (id, tipo, cuenta_origen_id, cuenta_destino_id, reserva_oro_id, monto_mg, referencia_id, clave_idempotencia) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *",
    )
    .bind(n.id)
    .bind(n.tipo)
    .bind(n.origen)
    .bind(n.destino)
    .bind(n.reserva)
    .bind(n.monto_mg)
    .bind(n.referencia)
    .bind(n.clave)
    .fetch_one(&mut **tx)
    .await?;
    let recalculado = hash::hash_oro(&t);
    if recalculado != t.tx_hash {
        return Err(AppError::Integridad(format!(
            "ORO secuencia {}: tx_hash de la base de datos {} != recalculado {}",
            t.secuencia, t.tx_hash, recalculado
        )));
    }
    Ok(t)
}

/// Mueve el saldo de una cuenta en oro y el de un fideicomiso (sin movimiento:
/// [`insertar_tx_oro`] lo registra).
pub(crate) async fn mover_saldo(tx: &mut Tx, cuenta_oro_id: Uuid, delta_mg: Decimal) -> AppResult<()> {
    sqlx::query("UPDATE ifpe.cuentas_oro SET saldo_mg = saldo_mg + $1 WHERE id = $2")
        .bind(delta_mg)
        .bind(cuenta_oro_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

pub(crate) async fn mover_reserva(tx: &mut Tx, reserva_oro_id: Uuid, delta_mg: Decimal) -> AppResult<()> {
    sqlx::query("UPDATE ifpe.reserva_oro SET saldo_mg = saldo_mg + $1 WHERE id = $2")
        .bind(delta_mg)
        .bind(reserva_oro_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Un movimiento del oro por su clave (las claves son únicas en su ledger).
pub(crate) async fn tx_oro_por_clave(tx: &mut Tx, clave: &str) -> AppResult<Option<TransaccionOro>> {
    Ok(sqlx::query_as("SELECT * FROM ifpe.transacciones_oro WHERE clave_idempotencia = $1")
        .bind(clave)
        .fetch_optional(&mut **tx)
        .await?)
}

// -----------------------------------------------------------------------------
// Lo que ve el cliente
// -----------------------------------------------------------------------------

/// La cuenta en oro del cliente con su valor, el precio y la comisión de custodia.
pub async fn cuenta(pool: &PgPool, config: &Config, cliente_id: Uuid) -> AppResult<VistaCuentaOro> {
    let mut tx = db::begin_lectura_cliente(pool, cliente_id).await?;
    let cuenta: Option<(Uuid, Decimal)> =
        sqlx::query_as("SELECT id, saldo_mg FROM ifpe.cuentas_oro WHERE cliente_id = $1")
            .bind(cliente_id)
            .fetch_optional(&mut *tx)
            .await?;
    let precio = leer_precio(&mut tx).await?;
    let tarifa: Option<(i32, NaiveDate)> = sqlx::query_as(
        "SELECT tasa_anual_pb, vigente_desde FROM ifpe.tarifas_custodia \
          WHERE concepto = 'ALMACENAJE_Y_SEGURO_ORO' AND vigente_desde <= ifpe.dia_cdmx(now()) \
          ORDER BY vigente_desde DESC LIMIT 1",
    )
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;

    // Con la cuenta que la RLS del cliente acaba de devolver: la función es del rol del oro.
    let comision_mes: Option<(NaiveDate, Decimal)> = match cuenta {
        Some((cuenta_oro_id, _)) => {
            let mut tx = db::begin_lectura(pool, Rol::Oro).await?;
            let fila = sqlx::query_as(
                "SELECT m.periodo, c.comision_mg \
                   FROM (SELECT date_trunc('month', ifpe.dia_cdmx(now()))::date AS periodo) m, \
                        ifpe.comision_custodia_oro($1, m.periodo) c",
            )
            .bind(cuenta_oro_id)
            .fetch_one(&mut *tx)
            .await?;
            tx.commit().await?;
            Some(fila)
        }
        None => None,
    };

    let saldo = cuenta.map(|(_, s)| s).unwrap_or_default();
    let vista_precio = match &precio {
        Some(p) => {
            let precios = calculo::precios(p.precio_gramo, p.diferencial_pb).map_err(rechazo)?;
            Some(VistaPrecioOro {
                mid: precio_api(precios.media),
                bid: precio_api(precios.compra),
                ask: precio_api(precios.venta),
                spread_bps: precios.diferencial_pb,
                source: fuente_api(&p.fuente),
                price_as_of: p.precio_en,
                tradable: ofrecido(p, config),
            })
        }
        None => None,
    };
    let valor = match &precio {
        Some(p) => Some(dinero::con_escala(calculo::valor_a_la_media(saldo, p.precio_gramo).map_err(rechazo)?)),
        None => None,
    };
    Ok(VistaCuentaOro {
        account_id: cuenta.map(|(id, _)| id),
        balance_mg: mg_api(saldo),
        value_mxn: valor,
        fineness: "999.9",
        price: vista_precio,
        custody_fee: tarifa.map(|(annual_bps, since)| VistaTarifaCustodia { annual_bps, since }),
        month_fee: comision_mes.map(|(periodo, comision_mg)| VistaComisionMes {
            period: periodo.format("%Y-%m").to_string(),
            fee_mg: mg_api(comision_mg),
        }),
    })
}

#[derive(FromRow)]
struct FilaMovimiento {
    id: Uuid,
    secuencia: i64,
    tipo: String,
    entra: bool,
    monto_mg: Decimal,
    mxn: Option<Decimal>,
    precio: Option<Decimal>,
    concepto: Option<String>,
    pago_spei: bool,
    creado_en: DateTime<Utc>,
    tx_hash: String,
}

/// Los movimientos de la cuenta en oro del cliente, del más reciente al más
/// viejo, con lo que los explica (la conversión, la transferencia o el cobro).
pub async fn movimientos(
    pool: &PgPool,
    cliente_id: Uuid,
    limite: i64,
    antes_de_secuencia: Option<i64>,
) -> AppResult<Vec<VistaMovimientoOro>> {
    let mut tx = db::begin_lectura_cliente(pool, cliente_id).await?;
    let cuenta: Option<Uuid> = sqlx::query_scalar("SELECT id FROM ifpe.cuentas_oro WHERE cliente_id = $1")
        .bind(cliente_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(cuenta) = cuenta else {
        tx.commit().await?;
        return Ok(Vec::new());
    };
    let filas: Vec<FilaMovimiento> = sqlx::query_as(
        "SELECT t.id, t.secuencia, t.tipo, t.cuenta_destino_id IS NOT DISTINCT FROM $1 AS entra, t.monto_mg, \
                coalesce(c.monto_mxn, tr.valor_mxn, co.valor_mxn) AS mxn, \
                coalesce(c.precio, tr.precio_referencia, co.precio_referencia) AS precio, \
                tr.concepto, coalesce(c.motivo = 'PAGO_SPEI', FALSE) AS pago_spei, t.creado_en, t.tx_hash \
           FROM ifpe.transacciones_oro t \
           LEFT JOIN ifpe.conversiones_oro c ON c.tx_oro_id = t.id \
           LEFT JOIN ifpe.transferencias_oro tr ON tr.tx_oro_id = t.id \
           LEFT JOIN ifpe.cobros_custodia_oro co ON co.tx_oro_id = t.id \
          WHERE (t.cuenta_origen_id = $1 OR t.cuenta_destino_id = $1) AND t.secuencia < $2 \
          ORDER BY t.secuencia DESC LIMIT $3",
    )
    .bind(cuenta)
    .bind(antes_de_secuencia.unwrap_or(i64::MAX))
    .bind(limite.clamp(1, 200))
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(filas
        .into_iter()
        .map(|f| VistaMovimientoOro {
            id: f.id,
            sequence: f.secuencia,
            tipo: f.tipo,
            direction: if f.entra { "credit" } else { "debit" },
            amount_mg: mg_api(f.monto_mg),
            mxn_amount: f.mxn.map(dinero::con_escala),
            price_per_gram: f.precio.map(precio_api),
            concept: f.concepto,
            spei_payment: f.pago_spei,
            created_at: f.creado_en,
            hash: f.tx_hash,
        })
        .collect())
}

/// El oro de un cliente para su bóveda: el saldo, la media con que se valora
/// y la versión de su oro (la secuencia del último movimiento que tocó su
/// cuenta; cero sin movimientos). Las secuencias del ledger del oro se
/// asignan con su cabeza bloqueada hasta el COMMIT, así que crecen en orden
/// de confirmación: una foto más reciente nunca trae una versión menor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OroDeBoveda {
    pub mg: Decimal,
    pub media: Option<Decimal>,
    pub version: i64,
}

pub async fn oro_del_cliente(conexion: &mut PgConnection, cliente_id: Uuid) -> AppResult<OroDeBoveda> {
    let cuenta: Option<(Uuid, Decimal)> =
        sqlx::query_as("SELECT id, saldo_mg FROM ifpe.cuentas_oro WHERE cliente_id = $1")
            .bind(cliente_id)
            .fetch_optional(&mut *conexion)
            .await?;
    let version: i64 = match cuenta {
        Some((id, _)) => {
            sqlx::query_scalar(
                "SELECT coalesce(greatest( \
                 (SELECT max(secuencia) FROM ifpe.transacciones_oro WHERE cuenta_origen_id = $1), \
                 (SELECT max(secuencia) FROM ifpe.transacciones_oro WHERE cuenta_destino_id = $1)), 0)",
            )
            .bind(id)
            .fetch_one(&mut *conexion)
            .await?
        }
        None => 0,
    };
    let media: Option<Decimal> = sqlx::query_scalar("SELECT precio_gramo FROM ifpe.precios_oro WHERE metal = 'XAU'")
        .fetch_optional(&mut *conexion)
        .await?;
    Ok(OroDeBoveda { mg: cuenta.map(|(_, s)| s).unwrap_or_default(), media: media.map(precio_api), version })
}
