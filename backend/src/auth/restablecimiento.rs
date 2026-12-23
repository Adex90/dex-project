//! Restablecimiento de contraseña por enlace de un solo uso.
//!
//! - `solicitar` responde igual exista o no el email (no revela cuentas). Si
//!   existe, genera un token de 256 bits y guarda **solo su hash** SHA-256 con
//!   un vencimiento de [`MINUTOS_VIGENCIA`]; el token viaja únicamente en el
//!   correo ([`super::correo`]), que sale en una tarea aparte: la respuesta no
//!   espera al proveedor. Un nuevo pedido antes de [`SEGUNDOS_ESPERA`] no
//!   genera otro correo. Sin proveedor de correo (fuera de MODO_DEMO sin
//!   `CORREO_*`), 503 `CORREO_NO_DISPONIBLE` antes de buscar la cuenta.
//! - El enlace lleva el token en el fragmento (`#token=`): el navegador no lo
//!   envía al servidor, así no queda en bitácoras de acceso ni en `Referer`.
//! - `confirmar` comprueba primero el token (barato) y solo entonces calcula
//!   Argon2, así tokens al azar no consumen CPU. Luego cambia la contraseña y
//!   anula el token en una sola sentencia (un solo uso, también en paralelo),
//!   desbloquea la cuenta y **revoca todas las sesiones** (los tokens y sus
//!   filas en `kyc.sesiones`). El segundo factor sigue activo: el siguiente
//!   inicio de sesión vuelve a pedir el código. Con él activo, el bloqueo por
//!   intentos fallidos **no** se levanta: cuenta también los códigos TOTP, y
//!   quien solo controla el correo tendría cinco intentos nuevos por enlace.
//! - El personal interno que aún no inscribe su segundo factor no restablece su
//!   contraseña por correo (la respuesta es la misma de siempre): el código que
//!   pide inscribirlo llega a ese correo, y con los dos bastaría controlar el
//!   buzón. Lo hace soporte.

use axum::http::StatusCode;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rand::RngCore;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{
    mfa::registrar_evento,
    password,
    sesiones::{self, Evento, Origen},
};
use crate::{
    db::{self, Rol},
    error::{AppError, AppResult},
    state::AppState,
};

pub const MINUTOS_VIGENCIA: i64 = 30;
pub const SEGUNDOS_ESPERA: i64 = 60;
const BYTES_TOKEN: usize = 32;

/// SHA-256 en hexadecimal: lo único que guarda la base de datos.
fn hash_token(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

fn correo_no_disponible() -> AppError {
    AppError::peticion(
        StatusCode::SERVICE_UNAVAILABLE,
        "CORREO_NO_DISPONIBLE",
        "restablecer la contraseña por correo no está disponible por ahora; escribe a soporte",
    )
}

fn token_invalido() -> AppError {
    AppError::negocio(
        "TOKEN_RESTABLECIMIENTO_INVALIDO",
        "el enlace de restablecimiento no es válido o ya venció; solicita uno nuevo",
    )
}

/// Pide un enlace de restablecimiento para `email`. Siempre `Ok` si el email
/// tiene forma de email (exista o no la cuenta) y hay proveedor de correo.
pub async fn solicitar(estado: &AppState, email: &str, origen: &Origen) -> AppResult<()> {
    // Antes de buscar la cuenta: la respuesta no depende del email.
    if !estado.correo.operativo() {
        return Err(correo_no_disponible());
    }
    let email = email.trim().to_lowercase();
    if email.is_empty() || email.len() > 254 || !email.contains('@') {
        return Err(AppError::validacion("email inválido"));
    }
    let mut tx = db::begin(&estado.pool, Rol::Auth).await?;
    let fila: Option<(Uuid, bool)> = sqlx::query_as(
        "SELECT cr.cliente_id, \
                coalesce(cr.token_expires_at > now() + make_interval(secs => $2), false) AS reciente \
         FROM kyc.clientes c JOIN kyc.credenciales cr ON cr.cliente_id = c.id \
         WHERE lower(c.email) = $1 AND (cr.rol = 'CLIENTE' OR cr.mfa_enabled) FOR UPDATE OF cr",
    )
    .bind(&email)
    .bind((MINUTOS_VIGENCIA * 60 - SEGUNDOS_ESPERA) as f64)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((cliente_id, reciente)) = fila else {
        tx.commit().await?;
        return Ok(());
    };
    if reciente {
        tx.commit().await?;
        tracing::info!(target: "auth", %cliente_id, "restablecimiento repetido antes de la espera mínima: sin correo nuevo");
        return Ok(());
    }
    let mut crudo = [0u8; BYTES_TOKEN];
    rand::rngs::OsRng.fill_bytes(&mut crudo);
    let token = URL_SAFE_NO_PAD.encode(crudo);
    sqlx::query(
        "UPDATE kyc.credenciales SET password_reset_token = $2, \
           token_expires_at = now() + make_interval(mins => $3) WHERE cliente_id = $1",
    )
    .bind(cliente_id)
    .bind(hash_token(&token))
    .bind(MINUTOS_VIGENCIA as i32)
    .execute(&mut *tx)
    .await?;
    registrar_evento(&mut tx, cliente_id, "RESTABLECIMIENTO_SOLICITADO", origen).await?;
    tx.commit().await?;
    let enlace = format!("{}/auth/reset-password#token={token}", estado.config.frontend_origin.trim_end_matches('/'));
    estado.correo.restablecimiento(cliente_id, &email, enlace);
    Ok(())
}

/// Cambia la contraseña con el token del enlace.
pub async fn confirmar(estado: &AppState, token: &str, password_nueva: &str, origen: &Origen) -> AppResult<()> {
    password::validar_politica(password_nueva)?;
    let token = token.trim();
    if token.is_empty() || token.len() > 128 {
        return Err(token_invalido());
    }
    let hash = hash_token(token);

    // 1. Barato: ¿hay un token vigente con ese hash?
    let mut tx = db::begin_lectura(&estado.pool, Rol::Auth).await?;
    let vigente: Option<Uuid> = sqlx::query_scalar(
        "SELECT cliente_id FROM kyc.credenciales WHERE password_reset_token = $1 AND token_expires_at > now() \
           AND (rol = 'CLIENTE' OR mfa_enabled)",
    )
    .bind(&hash)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    if vigente.is_none() {
        return Err(token_invalido());
    }

    // 2. Argon2 sin retener una conexión.
    let nuevo_hash = password::hashear(password_nueva.to_owned()).await?;

    // 3. Un solo uso: la misma condición, en la misma sentencia que el cambio.
    let mut tx = db::begin(&estado.pool, Rol::Auth).await?;
    let cliente_id: Option<Uuid> = sqlx::query_scalar(
        "UPDATE kyc.credenciales SET password_hash = $2, password_reset_token = NULL, token_expires_at = NULL, \
           intentos_fallidos = CASE WHEN mfa_enabled THEN intentos_fallidos ELSE 0 END, \
           bloqueado_hasta = CASE WHEN mfa_enabled THEN bloqueado_hasta END, tokens_validos_desde = now() \
         WHERE password_reset_token = $1 AND token_expires_at > now() AND (rol = 'CLIENTE' OR mfa_enabled) \
         RETURNING cliente_id",
    )
    .bind(&hash)
    .bind(&nuevo_hash)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(cliente_id) = cliente_id else {
        return Err(token_invalido());
    };
    let revocadas = sesiones::revocar_vigentes(&mut tx, cliente_id, None, "CONTRASENA_RESTABLECIDA").await?;
    sesiones::registrar(&mut tx, &Evento::de(cliente_id, "CONTRASENA_RESTABLECIDA", origen).detalle(revocadas)).await?;
    tx.commit().await?;
    tracing::info!(target: "auth", %cliente_id, revocadas, "contraseña restablecida; sesiones revocadas");
    Ok(())
}

#[cfg(test)]
mod pruebas {
    use super::*;

    #[test]
    fn el_hash_cumple_el_formato_de_la_base_de_datos() {
        let h = hash_token("abc");
        assert_eq!(h.len(), 64);
        assert!(h.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
        assert_ne!(hash_token("abc"), hash_token("abd"));
    }
}
