//! Oro asignado en fideicomiso (migración 0036, `crate::oro`): la cuenta en
//! oro, sus movimientos, la cotización, la conversión con pesos o dólares y
//! las transferencias de oro entre clientes. Solo el cliente; nombres en
//! inglés del frontend (`frontend/src/types/gold.ts`).

use axum::{
    extract::State,
    http::StatusCode,
    routing::{get, post},
    Router,
};
use rust_decimal::Decimal;
use serde::Deserialize;
use uuid::Uuid;

use super::{por_aprobar, status_de, RespuestaPago};
use crate::{
    auth::Usuario,
    db,
    error::AppResult,
    kyc::{aprobaciones::Pedido, contratos},
    oro::{
        self,
        conversion::{self, Direccion, ReciboConversionOro, SolicitudConversionOro},
        transferencias::{self, ReciboTransferenciaOro, TransferenciaOro},
        VistaCotizacionOro, VistaCuentaOro, VistaMovimientoOro,
    },
    routes::extraccion::{Json, Query},
    state::AppState,
};

pub fn rutas() -> Router<AppState> {
    Router::new()
        .route("/ifpe/oro/cuenta", get(cuenta))
        .route("/ifpe/oro/movimientos", get(movimientos))
        .route("/ifpe/oro/cotizacion", get(cotizar))
        .route("/ifpe/oro/convertir", post(convertir))
        .route("/ifpe/oro/transferencias", post(transferir))
}

/// El oro del cliente (en miligramos), su valor a la media, el precio y la
/// comisión de custodia vigente.
async fn cuenta(State(e): State<AppState>, u: Usuario) -> AppResult<Json<VistaCuentaOro>> {
    u.exigir_cliente()?;
    Ok(Json(oro::cuenta(&e.pool, &e.config, u.cliente_id).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Paginacion {
    limit: Option<i64>,
    /// La secuencia del último movimiento de la página anterior.
    before: Option<i64>,
}

async fn movimientos(
    State(e): State<AppState>,
    u: Usuario,
    Query(p): Query<Paginacion>,
) -> AppResult<Json<Vec<VistaMovimientoOro>>> {
    u.exigir_cliente()?;
    Ok(Json(oro::movimientos(&e.pool, u.cliente_id, p.limit.unwrap_or(50), p.before).await?))
}

/// La cotización vigente del cliente (`GoldQuote`). No mueve nada.
async fn cotizar(State(e): State<AppState>, u: Usuario) -> AppResult<Json<VistaCotizacionOro>> {
    u.exigir_cliente()?;
    Ok(Json(oro::cotizar(&e.pool, &e.config, u.cliente_id).await?))
}

/// `GoldConvertRequest`. Campos desconocidos: 400.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SolicitudConversionHttp {
    quote_id: Uuid,
    /// La cotización del USD/MXN: solo con `USD_TO_GOLD` y `GOLD_TO_USD`.
    #[serde(default)]
    fx_quote_id: Option<Uuid>,
    direction: Direccion,
    /// Lo que se vende: pesos o dólares (2 decimales) u oro en miligramos (3 decimales).
    #[serde(with = "rust_decimal::serde::str")]
    amount: Decimal,
    /// Lo que el cliente vio que iba a recibir: la conversión solo se ejecuta si es exactamente eso.
    #[serde(with = "rust_decimal::serde::str")]
    expected_credit: Decimal,
    idempotency_key: String,
}

/// Convierte al instante: 201 con el recibo (`GoldReceipt`); 200 si repite una
/// clave ya usada para la misma conversión.
async fn convertir(
    State(e): State<AppState>,
    u: Usuario,
    Json(s): Json<SolicitudConversionHttp>,
) -> AppResult<(StatusCode, Json<ReciboConversionOro>)> {
    u.exigir_cliente()?;
    super::exigir_contratos(&e, &u, contratos::PARA_ORO).await?;
    let solicitud = SolicitudConversionOro {
        cliente_id: u.cliente_id,
        cotizacion_id: s.quote_id,
        cotizacion_divisas_id: s.fx_quote_id,
        direccion: s.direction,
        monto: s.amount,
        esperado: s.expected_credit,
        clave_idempotencia: u.clave(&s.idempotency_key)?,
    };
    let r = conversion::convertir(&e.pool, &e.config, &solicitud).await?;
    Ok((status_de(r.idempotente), Json(r.recibo)))
}

/// `GoldTransferRequest`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SolicitudTransferenciaHttp {
    /// La CLABE de la bóveda del beneficiario.
    destination_clabe: String,
    #[serde(with = "rust_decimal::serde::str")]
    amount_mg: Decimal,
    #[serde(default)]
    concept: Option<String>,
    idempotency_key: String,
}

/// Transfiere oro a otro cliente, sin comisión: 201 con el recibo; 200 si
/// repite una clave ya usada para la misma transferencia.
async fn transferir(
    State(e): State<AppState>,
    u: Usuario,
    Json(s): Json<SolicitudTransferenciaHttp>,
) -> AppResult<RespuestaPago<ReciboTransferenciaOro>> {
    u.exigir_cliente()?;
    super::exigir_contratos(&e, &u, contratos::PARA_ORO).await?;
    // El oro sale de la cuenta: verificación reforzada (0022).
    u.exigir_step_up()?;
    let t = TransferenciaOro {
        cliente_origen_id: u.cliente_id,
        clabe_destino: s.destination_clabe,
        monto_mg: s.amount_mg,
        concepto: s.concept,
        clave_idempotencia: u.clave(&s.idempotency_key)?,
    };
    if let Some(r) = por_aprobar(&e, &u, &t.clave_idempotencia, || Pedido::TransferenciaOro(t.clone())).await? {
        return Ok(r);
    }
    let r = db::con_sesion(u.sesion_id, transferencias::transferir(&e.pool, &e.config, &t)).await?;
    Ok(RespuestaPago::Hecho(status_de(r.idempotente), r.recibo))
}
