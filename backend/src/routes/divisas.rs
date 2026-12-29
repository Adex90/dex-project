//! Divisas (roadmap 6, migración 0030): la cotización del USD/MXN y la
//! conversión entre los pesos y los dólares del cliente (`crate::divisas`).
//! Solo el cliente; rutas del grupo `api` del límite por IP (limites.rs), con
//! los nombres en inglés del frontend (`frontend/src/types/fx.ts`).

use axum::{
    extract::State,
    http::StatusCode,
    routing::{get, post},
    Router,
};
use rust_decimal::Decimal;
use serde::Deserialize;
use uuid::Uuid;

use super::status_de;
use crate::{
    auth::Usuario,
    divisas::{self, ReciboConversion, Sentido, SolicitudConversion, VistaCotizacion},
    error::AppResult,
    kyc::contratos,
    routes::extraccion::Json,
    state::AppState,
};

pub fn rutas() -> Router<AppState> {
    Router::new().route("/wealth/fx/quote", get(cotizar)).route("/wealth/fx/convert", post(convertir))
}

/// La cotización vigente del cliente (`FxQuote`): la tasa media, la compra, la
/// venta, el diferencial y hasta cuándo vale. No mueve dinero.
async fn cotizar(State(e): State<AppState>, u: Usuario) -> AppResult<Json<VistaCotizacion>> {
    u.exigir_cliente()?;
    Ok(Json(divisas::cotizar(&e.pool, &e.config, u.cliente_id).await?))
}

/// `FxConvertRequest`. Campos desconocidos: 400.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SolicitudConversionHttp {
    quote_id: Uuid,
    direction: Sentido,
    /// Lo que se vende (MXN o USD), con a lo más 2 decimales.
    #[serde(with = "rust_decimal::serde::str")]
    amount: Decimal,
    /// Lo que el cliente vio que iba a recibir: la conversión solo se ejecuta si es exactamente eso.
    #[serde(with = "rust_decimal::serde::str")]
    expected_credit: Decimal,
    idempotency_key: String,
}

/// Convierte al instante: 201 con el recibo (`FxReceipt`); 200 si repite una
/// clave ya usada para la misma conversión.
async fn convertir(
    State(e): State<AppState>,
    u: Usuario,
    Json(s): Json<SolicitudConversionHttp>,
) -> AppResult<(StatusCode, Json<ReciboConversion>)> {
    u.exigir_cliente()?;
    super::exigir_contratos(&e, &u, contratos::PARA_PESOS).await?;
    let solicitud = SolicitudConversion {
        cliente_id: u.cliente_id,
        cotizacion_id: s.quote_id,
        sentido: s.direction,
        monto: s.amount,
        esperado: s.expected_credit,
        clave_idempotencia: u.clave(&s.idempotency_key)?,
    };
    let r = divisas::convertir(&e.pool, &e.config, &solicitud).await?;
    Ok((status_de(r.idempotente), Json(r.recibo)))
}
