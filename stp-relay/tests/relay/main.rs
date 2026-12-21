//! El relay de punta a punta: un STP simulado (conexiones TCP y TLS reales),
//! el relay y un backend simulado que verifica cada firma con el código real
//! del backend (`backend/src/spei/firma.rs`, incluido tal cual).
//!
//! `backend/tests/relay_stp.rs` completa el círculo: el backend real recibe las
//! mismas notificaciones firmadas con `src/firma.rs`.

mod aislamiento;
mod comun;
mod ingreso;
mod paridad;
mod proceso;
mod reenvio;
mod tls;
