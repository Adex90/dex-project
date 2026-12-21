//! Relay de las notificaciones de STP (`stp-relay`).
//!
//! STP no firma sus notificaciones: se protegen por la dirección de origen y
//! TLS. El backend solo acepta notificaciones firmadas (`X-Spei-Firma`,
//! `backend/src/spei/firma.rs`). Este servicio está en medio:
//!
//! ```text
//! STP ──TLS──▶ nginx / ALB ──▶ stp-relay ──▶ backend /api/v1/spei/webhook/{inbound,estado,cep}
//! ```
//!
//! 1. Comprueba de dónde viene la petición: la dirección de origen
//!    ([`redes`]) y, si el TLS termina aquí, el certificado de cliente.
//! 2. Firma los bytes exactos que recibió ([`firma`]) y los reenvía
//!    ([`reenvio`]) sin cambiarlos: no traduce, no completa y no corrige
//!    ningún campo. El monto no se interpreta nunca.
//! 3. Devuelve lo que contestó el backend. Un `200` solo sale de aquí si el
//!    backend confirmó la notificación; toda falla es un error, para que STP
//!    la vuelva a mandar.
//!
//! Lo que STP mande se reenvía aunque no cumpla el contrato: el backend la
//! guarda en cuarentena, y rechazarla aquí perdería la evidencia de un pago ya
//! liquidado. [`contrato`] solo sirve para decir en la bitácora qué campo no
//! coincide.
//!
//! El proceso guarda un solo secreto, el HMAC de los webhooks. No tiene
//! credenciales de la base de datos ni código para conectarse a una, no
//! escribe en disco y nunca registra el contenido de una notificación.

pub mod cli;
pub mod config;
pub mod contrato;
pub mod firma;
pub mod redes;
pub mod reenvio;
pub mod respuesta;
pub mod servidor;
