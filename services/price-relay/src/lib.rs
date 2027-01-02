//! Relevo de precios de la institución (riesgo 71): toma XAU/USD y USD/MXN de
//! un proveedor ([`PriceUpstream`], ninguno contratado todavía), los revisa y
//! los sirve con el contrato que pide el oráculo del backend
//! (`backend/src/oraculo.rs`):
//!
//! ```text
//! GET /quotes
//! Authorization: Bearer <PRICE_RELAY_API_KEY>
//!
//! 200 {"source": "...", "observed_at": "<RFC 3339>",
//!      "quotes": {"XAU/USD": "...", "USD/MXN": "...", "XAU/MXN": "..."}}
//! ```
//!
//! Sin un precio fresco y coherente contesta 503: nunca repite uno viejo ni le
//! pone otra hora.
//!
//! `GET /healthz` (sin llave) dice que el proceso atiende; `GET /readyz` (con
//! llave), que en este momento puede dar un precio.

mod config;
mod cross;
mod health;
mod limit;
mod quote;
mod server;
mod upstream;

pub use config::{ApiKey, Config, MockPrices};
pub use cross::CrossChecked;
pub use health::probe;
pub use quote::{validate, Published, Rejection, JUMP_WINDOW_SECONDS};
pub use server::{serve, tls_acceptor, Relay, MAX_BODY};
#[cfg(any(test, feature = "dev-mock"))]
pub use upstream::StaticMockUpstream;
pub use upstream::{PriceUpstream, Reading, UpstreamError, UpstreamFuture};
