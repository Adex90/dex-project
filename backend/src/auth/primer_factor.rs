//! El primer factor fuerte de una cuenta (riesgo 3): la contraseña sola no
//! alcanza para inscribirlo.
//!
//! Quien inscribe el primer TOTP o la primera llave de acceso decide quién
//! confirma después cada retiro. Por eso, mientras la persona no tiene ninguno,
//! inscribirlo pide además un código enviado al correo de la cuenta:
//!
//! 1. [`enviar_codigo`] (`POST /auth/mfa/email-code`) manda un código de un
//!    solo propósito y devuelve un token firmado que lo ata a la persona, a su
//!    correo y a su sesión. El token lleva el HMAC del código, no el código, y
//!    nada se guarda en la base de datos;
//! 2. [`exigir`] comprueba los dos al generar el secreto TOTP
//!    (`/auth/mfa/setup`) o al abrir el registro de la llave
//!    (`/auth/passkeys/register/start`).
//!
//! Vale [`MINUTOS_VIGENCIA`] minutos y deja de valer si se revocan las sesiones
//! de la persona (activar el TOTP lo hace). Con un factor ya inscrito no se
//! pide: la verificación reforzada de la sesión, que un cliente siempre
//! necesita, ya lo usa ([`super::step_up`]).
//!
//! **Falla cerrado**: sin proveedor de correo, fuera de MODO_DEMO, nadie
//! inscribe su primer factor (503 `CORREO_VERIFICACION_NO_DISPONIBLE`). Con el
//! buzón simulado, que solo existe en MODO_DEMO y no envía nada, la respuesta
//! trae el código (`demo_code`).

use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{
    jwt::DestinoCodigo,
    recuperacion,
    step_up::{self, Factores},
    IdentidadMfa,
};
use crate::{
    db::{self, Rol},
    error::{AppError, AppResult},
    models::kyc::RolUsuario,
    state::AppState,
};

pub const MINUTOS_VIGENCIA: i64 = 10;
/// 8 caracteres de Crockford: 40 bits, que solo pueden probarse en línea.
const CARACTERES: usize = 8;

/// Lo que prueba que quien inscribe lee el correo de la cuenta.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PruebaCorreo {
    pub email_token: String,
    pub email_code: String,
}

/// `POST /auth/mfa/email-code`.
#[derive(Debug, Clone, Default, Serialize)]
pub struct CodigoEnviado {
    /// `false`: ya tiene un factor fuerte y no hace falta código.
    pub required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email_token: Option<String>,
    /// A dónde se envió, sin decirlo completo.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sent_to: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<DateTime<Utc>>,
    /// Solo con el buzón simulado (MODO_DEMO): ningún correo sale.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub demo_code: Option<String>,
}

struct Cuenta {
    email: String,
    /// Sus sesiones se revocaron en este segundo unix (0: nunca).
    validos_desde: i64,
    factores: Factores,
}

async fn cuenta(estado: &AppState, cliente_id: Uuid, rol: RolUsuario) -> AppResult<Cuenta> {
    let mut tx = db::begin_lectura(&estado.pool, Rol::Auth).await?;
    let (email, validos_desde): (String, i64) = sqlx::query_as(
        "SELECT c.email, coalesce(floor(extract(epoch FROM cr.tokens_validos_desde)), 0)::bigint \
         FROM kyc.credenciales cr JOIN kyc.clientes c ON c.id = cr.cliente_id WHERE cr.cliente_id = $1",
    )
    .bind(cliente_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(AppError::NoAutenticado)?;
    let factores = step_up::factores(&mut tx, cliente_id, rol).await?;
    tx.commit().await?;
    Ok(Cuenta { email, validos_desde, factores })
}

fn generar() -> String {
    let mut bytes = [0u8; 16];
    rand::rngs::OsRng.fill_bytes(&mut bytes[11..]);
    recuperacion::en_base32(u128::from_be_bytes(bytes), CARACTERES)
}

/// `ana@example.mx` → `a•••@example.mx`.
fn ocultar(email: &str) -> String {
    match email.split_once('@') {
        Some((local, dominio)) => format!("{}•••@{dominio}", local.chars().next().unwrap_or('•')),
        None => "•••".into(),
    }
}

/// Envía el código al correo de la cuenta, si a la persona le hace falta. Un
/// cliente lo pide desde una sesión con su ventana abierta; el personal, con el
/// token de inscripción que le dio su contraseña.
pub async fn enviar_codigo(estado: &AppState, id: &IdentidadMfa) -> AppResult<CodigoEnviado> {
    if let Some(u) = &id.sesion {
        u.exigir_step_up()?;
    }
    let cuenta = cuenta(estado, id.cliente_id, id.rol).await?;
    if cuenta.factores.alguno_fuerte() {
        return Ok(CodigoEnviado::default());
    }
    if !estado.correo.operativo() {
        return Err(no_disponible());
    }
    let codigo = generar();
    let destino = DestinoCodigo { cliente_id: id.cliente_id, sesion_id: id.sesion_id(), email: &cuenta.email };
    let (token, expira_en) = estado.jwt.emitir_codigo_correo(&destino, &codigo)?;
    let visible = recuperacion::mostrar(&codigo);
    estado.correo.codigo_de_inscripcion(id.cliente_id, &cuenta.email, &visible);
    tracing::info!(target: "auth", cliente_id = %id.cliente_id, "código para inscribir el primer factor enviado al correo");
    Ok(CodigoEnviado {
        required: true,
        email_token: Some(token),
        sent_to: Some(ocultar(&cuenta.email)),
        expires_at: Some(expira_en),
        demo_code: estado.correo.es_simulado().then_some(visible),
    })
}

/// Exige el código si la persona todavía no tiene un factor fuerte. Devuelve
/// los que ya tenía: ninguno, si el que sigue es el primero.
pub async fn exigir(
    estado: &AppState,
    cliente_id: Uuid,
    rol: RolUsuario,
    sesion_id: Option<Uuid>,
    prueba: Option<&PruebaCorreo>,
) -> AppResult<Factores> {
    let cuenta = cuenta(estado, cliente_id, rol).await?;
    if cuenta.factores.alguno_fuerte() {
        return Ok(cuenta.factores);
    }
    let Some(prueba) = prueba else {
        // Sin correo no hay cómo cumplirlo: que lo diga en lugar de pedir un código.
        return Err(if estado.correo.operativo() { requerido() } else { no_disponible() });
    };
    let destino = DestinoCodigo { cliente_id, sesion_id, email: &cuenta.email };
    let emitido = recuperacion::normalizar_de(&prueba.email_code, CARACTERES)
        .and_then(|codigo| estado.jwt.validar_codigo_correo(&prueba.email_token, &destino, &codigo));
    match emitido {
        Some(iat) if iat >= cuenta.validos_desde => Ok(cuenta.factores),
        _ => {
            tracing::warn!(target: "auth", %cliente_id, "código de correo rechazado al inscribir el primer factor");
            Err(AppError::negocio(
                "CODIGO_CORREO_INVALIDO",
                "el código de tu correo no es válido o ya venció; pide uno nuevo",
            ))
        }
    }
}

fn requerido() -> AppError {
    AppError::peticion(
        StatusCode::FORBIDDEN,
        "CODIGO_CORREO_REQUERIDO",
        "tu primer factor de seguridad pide confirmar un código enviado a tu correo",
    )
}

fn no_disponible() -> AppError {
    AppError::peticion(
        StatusCode::SERVICE_UNAVAILABLE,
        "CORREO_VERIFICACION_NO_DISPONIBLE",
        "no podemos enviar el código a tu correo por ahora, y sin él no se inscribe el primer factor; escribe a soporte",
    )
}

#[cfg(test)]
mod pruebas {
    use super::*;

    #[test]
    fn el_codigo_tiene_8_caracteres_y_se_teclea_como_sea() {
        let c = generar();
        assert_eq!(c.len(), CARACTERES);
        let visto = recuperacion::mostrar(&c);
        assert_eq!(visto.len(), 9);
        assert_eq!(recuperacion::normalizar_de(&visto.to_lowercase(), CARACTERES), Some(c));
        assert_eq!(recuperacion::normalizar_de("7K3M", CARACTERES), None);
        let muchos: std::collections::HashSet<String> = (0..1000).map(|_| generar()).collect();
        assert_eq!(muchos.len(), 1000);
    }

    #[test]
    fn el_correo_no_se_dice_completo() {
        assert_eq!(ocultar("ana@example.mx"), "a•••@example.mx");
        assert_eq!(ocultar("@x"), "••••@x");
        assert_eq!(ocultar("raro"), "•••");
    }
}
