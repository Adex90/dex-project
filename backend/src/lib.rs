//! Synthetic Capital — bóveda de custodia patrimonial y tesorería con reserva
//! del 100% (modelo rothbardiano).
//!
//! Capas:
//! - [`db`]: transacciones con rol de PostgreSQL por operación (`SET LOCAL ROLE`).
//! - [`ledger`]: motor de la IFPE (bóveda a la vista) y verificador de la cadena SHA-256.
//! - [`sofom`]: puente IFPE -> contratos de mutuo y originación de crédito con calce de plazos.
//! - [`crypto::merkle`]: árbol Merkle de sumas para Proof of Reserve.
//! - [`reserva`]: cortes de Proof of Reserve y pruebas de inclusión por cliente.
//! - [`mercado`]: mercado de valores: cotizaciones y órdenes de mercado, con su
//!   ledger encadenado y el efectivo por la bóveda.
//! - [`aml`]: monitoreo PLD/FT en línea (el esquema `aml` califica; Rust pasa hechos).
//! - [`patrimonio`]: cuentas vinculadas (la lista blanca de retiros) y retiros a ellas.
//! - [`notificaciones`]: centro de notificaciones del cliente (proyección de
//!   los hechos que ya están registrados; nada de PLD).
//! - [`pdf`]: PDF institucionales de los documentos del cliente, escritos en
//!   el servidor (Rust puro, deterministas).
//! - [`https`]: cliente HTTPS saliente (STP y el proveedor de correo), con mTLS.
//! - [`almacen`]: la frontera del almacén de documentos de las empresas; apagado.
//! - [`routes`]: API HTTP (Axum).
//! - [`cli`]: comandos del binario (servir, migrar, salud).
//!
//! Las reglas de negocio inviolables se hacen cumplir dos veces: aquí, con
//! errores claros, y en la base de datos (triggers, CHECKs y privilegios por
//! rol), que es la última palabra.

pub mod almacen;
pub mod aml;
pub mod auth;
pub mod avisos;
pub mod bootstrap;
pub mod boveda;
pub mod cli;
pub mod config;
pub mod crypto;
pub mod db;
pub mod dinero;
pub mod divisas;
pub mod error;
pub mod https;
pub mod kyc;
pub mod ledger;
pub mod mercado;
pub mod models;
pub mod notificaciones;
pub mod oraculo;
pub mod oro;
pub mod patrimonio;
pub mod pdf;
mod pdf_fonts;
pub mod plantillas;
pub mod pld;
pub mod reserva;
pub mod routes;
pub mod servidor;
pub mod sofom;
pub mod spei;
pub mod state;
pub mod tareas;
pub mod texto;

pub use error::{AppError, AppResult};
pub use state::AppState;
