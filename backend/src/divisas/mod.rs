//! Divisas (roadmap 6, migración 0030): la cuenta en dólares del cliente junto
//! a su bóveda en pesos, la cotización del USD/MXN y la conversión entre ambas
//! (rol `sc_divisas`).
//!
//! **Cotizar** (`GET /api/v1/wealth/fx/quote`): la base de datos fija la
//! cotización (media, compra, venta, diferencial, fuente y vigencia) a partir
//! de `ifpe.tasas_cambio`; aquí solo se pide para el cliente. Mientras tenga
//! una suya sin usar, de la misma tasa y con al menos [`MARGEN_REUSO_SEG`] de
//! vida, se devuelve esa: el cajón que la refresca no llena la tabla. Fuera de
//! MODO_DEMO una tasa SIMULADA no se ofrece (503 `FX_NO_DISPONIBLE`, como el
//! mercado sin oráculo); tampoco una fuera de operación o una del oráculo que
//! ya pasó su antigüedad máxima. Pedir una cotización no mueve dinero: un
//! cliente congelado la obtiene como cualquiera.
//!
//! **Convertir** (`POST /api/v1/wealth/fx/convert`), en una sola transacción:
//!
//! 1. la bóveda MXN del cliente `FOR NO KEY UPDATE`: el primer candado del
//!    orden global ([`crate::ledger`]). Toda conversión del cliente lo toma,
//!    así que su cuenta en dólares no cambia hasta el COMMIT;
//! 2. idempotencia, ya con el candado: la misma clave devuelve el recibo de su
//!    conversión; una clave usada para otra cosa es 409;
//! 3. reglas: KYC operable; la cotización es del cliente, vigente y sin usar;
//!    el importe que el cliente vio (`expected_credit`) es exactamente el que
//!    resulta ([`calculo`]): nunca se ejecuta otro; saldo en lo que vende;
//! 4. compra de dólares: PLD antes de cualquier escritura, en el canal
//!    COMPRA_DIVISAS (como la compra en el mercado); un BLOQUEAR confirma solo
//!    la evaluación. La venta no se evalúa (pesos del cliente que regresan),
//!    pero un cliente congelado no vende: el error constante, sin aviso;
//! 5. la reserva en pesos, la bóveda y su movimiento (COMPRA_DIVISAS o
//!    VENTA_DIVISAS); la cuenta en dólares (creada la primera vez), la
//!    custodia en dólares y su movimiento; la conversión. La base de datos
//!    revisa todo contra la cotización, encadena el ledger en dólares y exige
//!    al COMMIT ambas reservas al 100 %; aquí se recalculan los dos hashes.
//!
//! Candados tras el 3 del orden global: la cuenta en dólares del cliente y la
//! custodia en dólares (solo las toman las conversiones). El saldo en pesos
//! cambia, así que la versión de la bóveda sube una vez: al confirmar, el
//! WebSocket envía la bóveda nueva, con sus dólares.

pub mod calculo;

use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use crate::{
    aml::{self, Canal, Contraparte, Decision, Operacion},
    config::Config,
    db::{self, Rol, Tx},
    dinero,
    error::{AppError, AppResult},
    ledger::{self, hash, NuevaTxIfpe},
    models::ifpe::{TipoTxIfpe, TransaccionDivisas, TransaccionIfpe},
    pld,
};
use calculo::{Importes, Rechazo, Tasas};

/// Una cotización con menos vida que esto ya no se reusa: se emite otra.
pub const MARGEN_REUSO_SEG: i32 = 10;

/// El máximo de una conversión en lo que se vende, como una orden: 999 999 999.99.
fn maximo() -> Decimal {
    Decimal::new(99_999_999_999, 2)
}

/// Hacia dónde va el dinero. En la API, `MXN_TO_USD` y `USD_TO_MXN`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "text")]
pub enum Sentido {
    /// El cliente compra dólares con sus pesos.
    #[sqlx(rename = "MXN_A_USD")]
    #[serde(rename = "MXN_TO_USD")]
    MxnAUsd,
    /// El cliente vende dólares y recibe pesos.
    #[sqlx(rename = "USD_A_MXN")]
    #[serde(rename = "USD_TO_MXN")]
    UsdAMxn,
}

impl Sentido {
    const fn tipo_ifpe(self) -> TipoTxIfpe {
        match self {
            Sentido::MxnAUsd => TipoTxIfpe::CompraDivisas,
            Sentido::UsdAMxn => TipoTxIfpe::VentaDivisas,
        }
    }

    /// El nombre del movimiento en los dos ledgers (son la misma operación).
    const fn tipo(self) -> &'static str {
        self.tipo_ifpe().as_str()
    }
}

// -----------------------------------------------------------------------------
// Filas
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, FromRow)]
struct TasaCambio {
    tasa_media: Decimal,
    diferencial_pb: i32,
    fuente: String,
    tasa_en: DateTime<Utc>,
    antiguedad_maxima_seg: i32,
    operable: bool,
}

#[derive(Debug, Clone, FromRow)]
pub struct Cotizacion {
    pub id: Uuid,
    pub cliente_id: Uuid,
    pub moneda: String,
    pub tasa_media: Decimal,
    pub tasa_compra: Decimal,
    pub tasa_venta: Decimal,
    pub diferencial_pb: i32,
    pub fuente: String,
    pub tasa_en: DateTime<Utc>,
    pub emitida_en: DateTime<Utc>,
    pub vence_en: DateTime<Utc>,
}

impl Cotizacion {
    pub(crate) fn tasas(&self) -> Tasas {
        Tasas {
            media: self.tasa_media,
            compra: self.tasa_compra,
            venta: self.tasa_venta,
            diferencial_pb: self.diferencial_pb,
        }
    }
}

#[derive(Debug, Clone, FromRow)]
pub struct Conversion {
    pub id: Uuid,
    pub cliente_id: Uuid,
    pub cuenta_ifpe_id: Uuid,
    pub cuenta_divisas_id: Uuid,
    pub cotizacion_id: Uuid,
    pub sentido: Sentido,
    pub moneda: String,
    pub tasa: Decimal,
    pub tasa_media: Decimal,
    pub diferencial_pb: i32,
    pub monto_mxn: Decimal,
    pub monto_usd: Decimal,
    pub costo_diferencial: Decimal,
    pub tx_ifpe_id: Uuid,
    pub tx_divisas_id: Uuid,
    pub clave_idempotencia: String,
    pub creado_en: DateTime<Utc>,
}

impl Conversion {
    /// Lo que el cliente vendió, en su moneda.
    fn cargo(&self) -> Decimal {
        match self.sentido {
            Sentido::MxnAUsd => self.monto_mxn,
            Sentido::UsdAMxn => self.monto_usd,
        }
    }
}

// -----------------------------------------------------------------------------
// Contrato JSON (frontend/src/types/fx.ts)
// -----------------------------------------------------------------------------

/// `FxQuote`: la tasa que el cliente ve, su diferencial y hasta cuándo vale.
#[derive(Debug, Clone, Serialize)]
pub struct VistaCotizacion {
    #[serde(rename = "quote_id")]
    pub id: Uuid,
    /// "USD/MXN": pesos por un dólar.
    pub pair: &'static str,
    #[serde(rename = "mid")]
    pub media: Decimal,
    /// Lo que recibe el cliente por cada dólar que vende.
    #[serde(rename = "bid")]
    pub compra: Decimal,
    /// Lo que paga el cliente por cada dólar que compra.
    #[serde(rename = "ask")]
    pub venta: Decimal,
    /// Por lado, en puntos base (30 = 0.30 %).
    #[serde(rename = "spread_bps")]
    pub diferencial_pb: i32,
    /// "simulated" u "oracle".
    #[serde(rename = "source")]
    pub fuente: &'static str,
    #[serde(rename = "rate_as_of")]
    pub tasa_en: DateTime<Utc>,
    #[serde(rename = "issued_at")]
    pub emitida_en: DateTime<Utc>,
    #[serde(rename = "expires_at")]
    pub vence_en: DateTime<Utc>,
    #[serde(rename = "valid_for_seconds")]
    pub vigencia_seg: i64,
}

fn fuente_api(fuente: &str) -> &'static str {
    if fuente == "ORACULO" {
        "oracle"
    } else {
        "simulated"
    }
}

/// Una tasa a sus 4 decimales (MXN por dólar).
pub(crate) fn tasa_api(t: Decimal) -> Decimal {
    let mut t = t.round_dp(4);
    t.rescale(4);
    t
}

impl From<&Cotizacion> for VistaCotizacion {
    fn from(q: &Cotizacion) -> Self {
        VistaCotizacion {
            id: q.id,
            pair: "USD/MXN",
            media: tasa_api(q.tasa_media),
            compra: tasa_api(q.tasa_compra),
            venta: tasa_api(q.tasa_venta),
            diferencial_pb: q.diferencial_pb,
            fuente: fuente_api(&q.fuente),
            tasa_en: q.tasa_en,
            emitida_en: q.emitida_en,
            vence_en: q.vence_en,
            vigencia_seg: (q.vence_en - q.emitida_en).num_seconds(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct Importe {
    pub currency: &'static str,
    pub amount: Decimal,
}

/// Un eslabón de un ledger: su secuencia y su hash.
#[derive(Debug, Clone, Serialize)]
pub struct Eslabon {
    pub sequence: i64,
    pub hash: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Eslabones {
    pub mxn: Eslabon,
    pub usd: Eslabon,
}

#[derive(Debug, Clone, Serialize)]
pub struct SaldosTrasConversion {
    #[serde(rename = "mxn_available")]
    pub mxn: Decimal,
    #[serde(rename = "usd_available")]
    pub usd: Decimal,
}

/// `FxReceipt`: lo que se cargó, lo que se abonó, a qué tasa, el diferencial
/// pagado, sus dos movimientos y los saldos que quedaron.
#[derive(Debug, Clone, Serialize)]
pub struct ReciboConversion {
    #[serde(rename = "conversion_id")]
    pub id: Uuid,
    #[serde(rename = "direction")]
    pub sentido: Sentido,
    #[serde(rename = "debit")]
    pub cargo: Importe,
    #[serde(rename = "credit")]
    pub abono: Importe,
    /// La tasa aplicada: la venta (pesos -> dólares) o la compra de la cotización.
    #[serde(rename = "rate")]
    pub tasa: Decimal,
    #[serde(rename = "mid")]
    pub media: Decimal,
    #[serde(rename = "spread_bps")]
    pub diferencial_pb: i32,
    /// Lo pagado frente a la media, en pesos (exacto, el redondeo incluido).
    #[serde(rename = "spread_cost_mxn")]
    pub costo_diferencial: Decimal,
    pub quote_id: Uuid,
    #[serde(rename = "executed_at")]
    pub ejecutada_en: DateTime<Utc>,
    pub ledger: Eslabones,
    pub balances: SaldosTrasConversion,
}

#[derive(Debug, Clone)]
pub struct ResultadoConversion {
    pub recibo: ReciboConversion,
    /// `true` si la clave ya existía y se devolvió la conversión original.
    pub idempotente: bool,
}

/// La conversión que pide el cliente.
#[derive(Debug, Clone)]
pub struct SolicitudConversion {
    pub cliente_id: Uuid,
    pub cotizacion_id: Uuid,
    pub sentido: Sentido,
    /// Lo que vende: pesos o dólares, con centavos.
    pub monto: Decimal,
    /// Lo que vio que iba a recibir.
    pub esperado: Decimal,
    /// Clave ya acotada al cliente (`Usuario::clave`).
    pub clave_idempotencia: String,
}

// -----------------------------------------------------------------------------
// Errores
// -----------------------------------------------------------------------------

fn no_disponible() -> AppError {
    AppError::peticion(
        StatusCode::SERVICE_UNAVAILABLE,
        "FX_NO_DISPONIBLE",
        "el cambio de divisas abre cuando se conecte el oráculo del tipo de cambio; hoy el tipo de cambio es simulado",
    )
}

fn clave_reutilizada() -> AppError {
    AppError::conflicto(
        "CLAVE_IDEMPOTENCIA_REUTILIZADA",
        "la clave de idempotencia ya se usó para una operación distinta",
    )
}

pub(crate) fn rechazo(r: Rechazo) -> AppError {
    match r {
        Rechazo::ImporteInvalido => {
            AppError::validacion("el monto debe ser positivo y con 2 decimales como máximo (centavos)")
        }
        Rechazo::MontoInsuficiente => {
            AppError::negocio("MONTO_INSUFICIENTE", "el monto no alcanza para un centavo de la otra moneda")
        }
        Rechazo::TasaInvalida => AppError::Integridad("la cotización no tiene tasas válidas".into()),
    }
}

/// Lo que vende o lo que esperaba recibir: centavos, positivo, hasta el máximo.
fn validar_importe(monto: Decimal) -> AppResult<Decimal> {
    let monto = dinero::validar_monto(monto)?;
    if monto.normalize().scale() > 2 {
        return Err(AppError::validacion("el monto admite como máximo 2 decimales (centavos)"));
    }
    if monto > maximo() {
        return Err(AppError::validacion("el monto excede el máximo de una conversión (999,999,999.99)"));
    }
    Ok(monto)
}

/// ¿Se ofrece hoy esta tasa? Real (o MODO_DEMO), en operación y fresca.
fn exigir_ofrecida(t: &TasaCambio, config: &Config) -> AppResult<()> {
    let simulada = t.fuente != "ORACULO";
    // 0037: la menor de la antigüedad máxima de la base de datos y la de ORACULO_*.
    let vieja = !simulada
        && Utc::now().signed_duration_since(t.tasa_en).num_seconds()
            > crate::oraculo::antiguedad_maxima(t.antiguedad_maxima_seg, config);
    if !t.operable || (simulada && !config.modo_demo) || vieja {
        return Err(no_disponible());
    }
    Ok(())
}

// -----------------------------------------------------------------------------
// Cotizar
// -----------------------------------------------------------------------------

/// La cotización vigente del cliente: la suya sin usar o una nueva.
pub async fn cotizar(pool: &PgPool, config: &Config, cliente_id: Uuid) -> AppResult<VistaCotizacion> {
    let mut tx = db::begin(pool, Rol::Divisas).await?;
    let tasa: TasaCambio = sqlx::query_as(
        "SELECT tasa_media, diferencial_pb, fuente, tasa_en, antiguedad_maxima_seg, operable \
         FROM ifpe.tasas_cambio WHERE moneda = 'USD'",
    )
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(no_disponible)?;
    exigir_ofrecida(&tasa, config)?;
    let vigente: Option<Cotizacion> = sqlx::query_as(
        "SELECT q.* FROM ifpe.cotizaciones_divisas q \
          WHERE q.cliente_id = $1 AND q.moneda = 'USD' \
            AND q.vence_en > clock_timestamp() + $2 * interval '1 second' \
            AND q.tasa_media = $3 AND q.diferencial_pb = $4 AND q.fuente = $5 AND q.tasa_en = $6 \
            AND NOT EXISTS (SELECT 1 FROM ifpe.conversiones_divisas c WHERE c.cotizacion_id = q.id) \
          ORDER BY q.vence_en DESC LIMIT 1",
    )
    .bind(cliente_id)
    .bind(MARGEN_REUSO_SEG)
    .bind(tasa.tasa_media)
    .bind(tasa.diferencial_pb)
    .bind(&tasa.fuente)
    .bind(tasa.tasa_en)
    .fetch_optional(&mut *tx)
    .await?;
    let cotizacion = match vigente {
        Some(q) => q,
        // La base de datos pone las tasas, la fuente y la vigencia.
        None => {
            sqlx::query_as("INSERT INTO ifpe.cotizaciones_divisas (id, cliente_id) VALUES ($1, $2) RETURNING *")
                .bind(Uuid::new_v4())
                .bind(cliente_id)
                .fetch_one(&mut *tx)
                .await?
        }
    };
    tx.commit().await?;
    Ok(VistaCotizacion::from(&cotizacion))
}

// -----------------------------------------------------------------------------
// Convertir
// -----------------------------------------------------------------------------

pub async fn convertir(pool: &PgPool, config: &Config, s: &SolicitudConversion) -> AppResult<ResultadoConversion> {
    let monto = validar_importe(s.monto)?;
    let esperado = validar_importe(s.esperado)?;
    db::con_reintentos(|| convertir_tx(pool, config, s, monto, esperado)).await
}

async fn convertir_tx(
    pool: &PgPool,
    config: &Config,
    s: &SolicitudConversion,
    monto: Decimal,
    esperado: Decimal,
) -> AppResult<ResultadoConversion> {
    let mut tx = db::begin(pool, Rol::Divisas).await?;

    // 1. Bóveda MXN del cliente (primer candado).
    let cuenta_id = ledger::id_cuenta_ifpe_de_cliente(&mut tx, s.cliente_id).await?;
    let cuenta = ledger::bloquear_cuenta_ifpe(&mut tx, cuenta_id).await?;

    // 2. Idempotencia.
    if let Some(previa) = conversion_por_clave(&mut tx, &s.clave_idempotencia).await? {
        if previa.cliente_id != s.cliente_id
            || previa.cotizacion_id != s.cotizacion_id
            || previa.sentido != s.sentido
            || previa.cargo() != monto
        {
            return Err(clave_reutilizada());
        }
        let recibo = recibo(&mut tx, &previa).await?;
        tx.commit().await?;
        return Ok(ResultadoConversion { recibo, idempotente: true });
    }
    if ledger::buscar_por_clave(&mut tx, &s.clave_idempotencia).await?.is_some() {
        return Err(clave_reutilizada());
    }

    // 3. Reglas: KYC, la cotización y el importe que el cliente vio.
    pld::cargar_perfil(&mut tx, s.cliente_id).await?.exigir_operable()?;
    let cotizacion = cotizacion_vigente(&mut tx, config, s.cliente_id, s.cotizacion_id).await?;
    let importes = calculo::importes(s.sentido, monto, &cotizacion.tasas()).map_err(rechazo)?;
    if importes.abono(s.sentido) != esperado {
        return Err(AppError::conflicto(
            "FX_IMPORTE_DISTINTO",
            format!("a esta cotización recibes {}, no {esperado}", importes.abono(s.sentido)),
        ));
    }

    let conversion_id = Uuid::new_v4();
    let tx_ifpe_id = Uuid::new_v4();
    match s.sentido {
        Sentido::MxnAUsd => {
            // Deja pasar el congelamiento preventivo: PLD registra el intento y bloquea.
            ledger::exigir_debitable_salvo_aml(&cuenta)?;
            ledger::exigir_saldo(&cuenta, importes.mxn)?;
            // 4. PLD antes de cualquier escritura.
            let d = aml::evaluar(
                &mut tx,
                &Operacion {
                    cliente_id: s.cliente_id,
                    canal: Canal::CompraDivisas,
                    monto: importes.mxn,
                    transaccion_id: tx_ifpe_id,
                    clave: &s.clave_idempotencia,
                    contraparte: Contraparte::default(),
                },
            )
            .await?;
            if d.decision == Decision::Bloquear {
                return aml::confirmar_bloqueo(tx, &d).await;
            }
        }
        Sentido::UsdAMxn => {
            // Congelado (preventivo u operador) o cerrada: no vende. El
            // preventivo responde el error constante, sin aviso.
            ledger::exigir_debitable(&cuenta)?;
            let dolares: Option<Decimal> = sqlx::query_scalar(
                "SELECT saldo_disponible FROM ifpe.cuentas_divisas WHERE cliente_id = $1 AND moneda = 'USD'",
            )
            .bind(s.cliente_id)
            .fetch_optional(&mut *tx)
            .await?;
            if dolares.unwrap_or_default() < importes.usd {
                return Err(AppError::negocio(
                    "SALDO_INSUFICIENTE",
                    format!(
                        "saldo en dólares insuficiente: tienes {}",
                        dinero::con_escala(dolares.unwrap_or_default())
                    ),
                ));
            }
        }
    }

    // 5. Las dos reservas, los saldos, los dos movimientos y la conversión.
    let escrita = escribir(
        &mut tx,
        Escritura {
            id: conversion_id,
            tx_ifpe_id,
            cliente_id: s.cliente_id,
            cuenta_ifpe_id: cuenta.id,
            cotizacion: &cotizacion,
            sentido: s.sentido,
            importes,
            clave: &s.clave_idempotencia,
        },
    )
    .await?;
    let recibo = recibo(&mut tx, &escrita).await?;
    tx.commit().await?;
    tracing::info!(conversion = %escrita.id, sentido = ?escrita.sentido, "conversión de divisas ejecutada");
    Ok(ResultadoConversion { recibo, idempotente: false })
}

/// La cotización con la que el cliente convierte: suya, sin usar, vigente y,
/// fuera de MODO_DEMO, del oráculo. También la usa el tramo en dólares de una
/// conversión entre dólares y oro ([`crate::oro`]).
pub(crate) async fn cotizacion_vigente(
    tx: &mut Tx,
    config: &Config,
    cliente_id: Uuid,
    cotizacion_id: Uuid,
) -> AppResult<Cotizacion> {
    let cotizacion: Cotizacion =
        sqlx::query_as::<_, Cotizacion>("SELECT * FROM ifpe.cotizaciones_divisas WHERE id = $1")
            .bind(cotizacion_id)
            .fetch_optional(&mut **tx)
            .await?
            .filter(|q| q.cliente_id == cliente_id)
            .ok_or_else(|| AppError::no_encontrado("la cotización no existe"))?;
    let usada: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM ifpe.conversiones_divisas WHERE cotizacion_id = $1)")
            .bind(cotizacion.id)
            .fetch_one(&mut **tx)
            .await?;
    if usada {
        return Err(AppError::conflicto("FX_COTIZACION_USADA", "esa cotización ya se usó; pide una nueva"));
    }
    if cotizacion.vence_en <= Utc::now() {
        return Err(AppError::conflicto("FX_COTIZACION_VENCIDA", "la cotización venció; pide una nueva"));
    }
    if cotizacion.fuente != "ORACULO" && !config.modo_demo {
        return Err(no_disponible());
    }
    Ok(cotizacion)
}

/// Lo que escribe una conversión ya decidida (PLD incluido). La escribe
/// [`convertir`] y el tramo en dólares de una conversión entre dólares y oro.
pub(crate) struct Escritura<'a> {
    pub id: Uuid,
    pub tx_ifpe_id: Uuid,
    pub cliente_id: Uuid,
    pub cuenta_ifpe_id: Uuid,
    pub cotizacion: &'a Cotizacion,
    pub sentido: Sentido,
    pub importes: Importes,
    pub clave: &'a str,
}

/// La cuenta en dólares del cliente (abierta la primera vez) y la custodia en
/// dólares, bloqueadas en el orden global (después de la reserva en pesos):
/// una conversión de oro a dólares las toma antes que las del oro.
pub(crate) async fn bloquear_dolares(tx: &mut Tx, cliente_id: Uuid, cuenta_ifpe_id: Uuid) -> AppResult<(Uuid, Uuid)> {
    sqlx::query(
        "INSERT INTO ifpe.cuentas_divisas (id, cliente_id, cuenta_ifpe_id) VALUES ($1, $2, $3) \
         ON CONFLICT (cliente_id, moneda) DO NOTHING",
    )
    .bind(Uuid::new_v4())
    .bind(cliente_id)
    .bind(cuenta_ifpe_id)
    .execute(&mut **tx)
    .await?;
    let cuenta_usd: Uuid = sqlx::query_scalar(
        "SELECT id FROM ifpe.cuentas_divisas WHERE cliente_id = $1 AND moneda = 'USD' FOR NO KEY UPDATE",
    )
    .bind(cliente_id)
    .fetch_one(&mut **tx)
    .await?;
    let custodia: Uuid = sqlx::query_scalar(
        "SELECT id FROM ifpe.reserva_divisas WHERE activa AND moneda = 'USD' ORDER BY creado_en, id LIMIT 1 \
         FOR NO KEY UPDATE",
    )
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(|| AppError::Interno(anyhow::anyhow!("no hay custodia en dólares activa")))?;
    Ok((cuenta_usd, custodia))
}

pub(crate) async fn escribir(tx: &mut Tx, e: Escritura<'_>) -> AppResult<Conversion> {
    let compra = e.sentido == Sentido::MxnAUsd;
    let (mxn, usd) = (e.importes.mxn, e.importes.usd);

    // Pesos: la reserva en custodia (3 del orden global), la bóveda y su movimiento.
    let reserva = ledger::bloquear_reserva(tx).await?;
    let signo_mxn = if compra { -mxn } else { mxn };
    sqlx::query("UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + $1 WHERE id = $2")
        .bind(signo_mxn)
        .bind(e.cuenta_ifpe_id)
        .execute(&mut **tx)
        .await?;
    sqlx::query("UPDATE ifpe.reserva_custodia SET saldo = saldo + $1 WHERE id = $2")
        .bind(signo_mxn)
        .bind(reserva.id)
        .execute(&mut **tx)
        .await?;
    let concepto = if compra { "Compra de USD" } else { "Venta de USD" };
    ledger::insertar_tx_ifpe(
        tx,
        NuevaTxIfpe {
            id: e.tx_ifpe_id,
            tipo: e.sentido.tipo_ifpe(),
            origen: compra.then_some(e.cuenta_ifpe_id),
            destino: (!compra).then_some(e.cuenta_ifpe_id),
            reserva: Some(reserva.id),
            monto: mxn,
            concepto: Some(concepto),
            referencia_externa: None,
            clave: e.clave,
            espejo: Some(e.id),
        },
    )
    .await?;

    // Dólares: la cuenta del cliente (la primera vez se abre), la custodia y su movimiento.
    let (cuenta_usd, custodia) = bloquear_dolares(tx, e.cliente_id, e.cuenta_ifpe_id).await?;
    let signo_usd = if compra { usd } else { -usd };
    sqlx::query("UPDATE ifpe.cuentas_divisas SET saldo_disponible = saldo_disponible + $1 WHERE id = $2")
        .bind(signo_usd)
        .bind(cuenta_usd)
        .execute(&mut **tx)
        .await?;
    sqlx::query("UPDATE ifpe.reserva_divisas SET saldo = saldo + $1 WHERE id = $2")
        .bind(signo_usd)
        .bind(custodia)
        .execute(&mut **tx)
        .await?;
    let movimiento: TransaccionDivisas = sqlx::query_as(
        "INSERT INTO ifpe.transacciones_divisas \
         (id, tipo, cuenta_divisas_id, reserva_id, monto, conversion_id, clave_idempotencia) \
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *",
    )
    .bind(Uuid::new_v4())
    .bind(e.sentido.tipo())
    .bind(cuenta_usd)
    .bind(custodia)
    .bind(usd)
    .bind(e.id)
    .bind(e.clave)
    .fetch_one(&mut **tx)
    .await?;
    let recalculado = hash::hash_divisas(&movimiento);
    if recalculado != movimiento.tx_hash {
        return Err(AppError::Integridad(format!(
            "DIVISAS secuencia {}: tx_hash de la base de datos {} != recalculado {}",
            movimiento.secuencia, movimiento.tx_hash, recalculado
        )));
    }

    // La conversión: la base de datos la revisa contra la cotización y sus movimientos.
    let q = e.cotizacion;
    Ok(sqlx::query_as(
        "INSERT INTO ifpe.conversiones_divisas \
         (id, cliente_id, cuenta_ifpe_id, cuenta_divisas_id, cotizacion_id, sentido, tasa, tasa_media, diferencial_pb, \
          monto_mxn, monto_usd, costo_diferencial, tx_ifpe_id, tx_divisas_id, clave_idempotencia) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *",
    )
    .bind(e.id)
    .bind(e.cliente_id)
    .bind(e.cuenta_ifpe_id)
    .bind(cuenta_usd)
    .bind(q.id)
    .bind(e.sentido)
    .bind(e.importes.tasa)
    .bind(q.tasa_media)
    .bind(q.diferencial_pb)
    .bind(mxn)
    .bind(usd)
    .bind(e.importes.costo_diferencial)
    .bind(e.tx_ifpe_id)
    .bind(movimiento.id)
    .bind(e.clave)
    .fetch_one(&mut **tx)
    .await?)
}

pub(crate) async fn conversion_por_clave(tx: &mut Tx, clave: &str) -> AppResult<Option<Conversion>> {
    Ok(sqlx::query_as("SELECT * FROM ifpe.conversiones_divisas WHERE clave_idempotencia = $1")
        .bind(clave)
        .fetch_optional(&mut **tx)
        .await?)
}

/// El recibo de una conversión: la suya, sus dos movimientos y los saldos de ahora.
async fn recibo(tx: &mut Tx, c: &Conversion) -> AppResult<ReciboConversion> {
    let mxn: TransaccionIfpe = sqlx::query_as("SELECT * FROM ifpe.transacciones WHERE id = $1")
        .bind(c.tx_ifpe_id)
        .fetch_one(&mut **tx)
        .await?;
    let usd: TransaccionDivisas = sqlx::query_as("SELECT * FROM ifpe.transacciones_divisas WHERE id = $1")
        .bind(c.tx_divisas_id)
        .fetch_one(&mut **tx)
        .await?;
    let (saldo_mxn, saldo_usd): (Decimal, Decimal) = sqlx::query_as(
        "SELECT c.saldo_disponible, d.saldo_disponible FROM ifpe.cuentas c \
           JOIN ifpe.cuentas_divisas d ON d.cuenta_ifpe_id = c.id WHERE c.id = $1 AND d.id = $2",
    )
    .bind(c.cuenta_ifpe_id)
    .bind(c.cuenta_divisas_id)
    .fetch_one(&mut **tx)
    .await?;
    let (cargo, abono) = match c.sentido {
        Sentido::MxnAUsd => (("MXN", c.monto_mxn), ("USD", c.monto_usd)),
        Sentido::UsdAMxn => (("USD", c.monto_usd), ("MXN", c.monto_mxn)),
    };
    Ok(ReciboConversion {
        id: c.id,
        sentido: c.sentido,
        cargo: Importe { currency: cargo.0, amount: dinero::con_escala(cargo.1) },
        abono: Importe { currency: abono.0, amount: dinero::con_escala(abono.1) },
        tasa: tasa_api(c.tasa),
        media: tasa_api(c.tasa_media),
        diferencial_pb: c.diferencial_pb,
        costo_diferencial: dinero::con_escala(c.costo_diferencial),
        quote_id: c.cotizacion_id,
        ejecutada_en: c.creado_en,
        ledger: Eslabones {
            mxn: Eslabon { sequence: mxn.secuencia, hash: mxn.tx_hash },
            usd: Eslabon { sequence: usd.secuencia, hash: usd.tx_hash },
        },
        balances: SaldosTrasConversion { mxn: dinero::con_escala(saldo_mxn), usd: dinero::con_escala(saldo_usd) },
    })
}

// -----------------------------------------------------------------------------
// Lo que la bóveda muestra
// -----------------------------------------------------------------------------

/// Los dólares del cliente y la media con que se valoran en pesos. Sin cuenta
/// en dólares, cero; sin tasa, `None` (la bóveda no los valora).
pub async fn dolares_del_cliente(
    conexion: &mut sqlx::PgConnection,
    cliente_id: Uuid,
) -> AppResult<(Decimal, Option<(Decimal, DateTime<Utc>)>)> {
    let saldo: Option<Decimal> = sqlx::query_scalar(
        "SELECT saldo_disponible FROM ifpe.cuentas_divisas WHERE cliente_id = $1 AND moneda = 'USD'",
    )
    .bind(cliente_id)
    .fetch_optional(&mut *conexion)
    .await?;
    let tasa: Option<(Decimal, DateTime<Utc>)> =
        sqlx::query_as("SELECT tasa_media, tasa_en FROM ifpe.tasas_cambio WHERE moneda = 'USD'")
            .fetch_optional(&mut *conexion)
            .await?;
    Ok((saldo.unwrap_or_default(), tasa.map(|(m, en)| (tasa_api(m), en))))
}
