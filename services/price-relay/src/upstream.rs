//! El proveedor de datos de mercado, sin atarse a ninguno.

use std::{future::Future, pin::Pin};

use chrono::{DateTime, Utc};
use rust_decimal::Decimal;

/// Lo que dice el proveedor en un instante.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reading {
    /// Dólares por onza troy de oro fino.
    pub xau_usd: Decimal,
    /// Pesos por dólar.
    pub usd_mxn: Decimal,
    /// Pesos por onza, si el proveedor (o una segunda fuente) los cotiza: solo
    /// para comparar con XAU/USD × USD/MXN, nunca se publica.
    pub xau_mxn_reference: Option<Decimal>,
    /// Cuándo observó el mercado esos precios (no cuándo se le preguntó).
    pub observed_at: DateTime<Utc>,
    /// Etiqueta para la bitácora.
    pub source: String,
}

/// El mensaje va a la bitácora del relevo: sin llaves ni cuerpos del proveedor.
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct UpstreamError(pub String);

pub type UpstreamFuture<'a> = Pin<Box<dyn Future<Output = Result<Reading, UpstreamError>> + Send + 'a>>;

/// La integración con el proveedor contratado implementa esto.
pub trait PriceUpstream: Send + Sync {
    fn read(&self) -> UpstreamFuture<'_>;
}

/// Precios fijos con la hora de ahora, para desarrollo. Solo se compila en las
/// pruebas o con la función `dev-mock`, y exige `PRICE_RELAY_DEV_MOCK=true`.
#[cfg(any(test, feature = "dev-mock"))]
pub struct StaticMockUpstream {
    pub xau_usd: Decimal,
    pub usd_mxn: Decimal,
}

#[cfg(any(test, feature = "dev-mock"))]
impl PriceUpstream for StaticMockUpstream {
    fn read(&self) -> UpstreamFuture<'_> {
        let reading = Reading {
            xau_usd: self.xau_usd,
            usd_mxn: self.usd_mxn,
            xau_mxn_reference: None,
            observed_at: Utc::now(),
            source: "DEV-MOCK".into(),
        };
        Box::pin(async move { Ok(reading) })
    }
}
