//! El retiro de los factores perdidos de un cliente (riesgo 48, migración 0040).
//!
//! Quien pierde todas sus llaves, su app autenticadora y sus códigos ya no puede
//! confirmar nada, y solo el dueño de la base de datos podía ayudarle. Ahora, en la
//! consola de operaciones:
//!
//! 1. un operador que comprobó su identidad lo pide, con la evidencia;
//! 2. **otro** operador lo aprueba (o no), sobre la misma huella que tiene en pantalla;
//! 3. pasan 24 horas. El dueño de la cuenta recibe aviso de cada paso, en la
//!    aplicación y por correo, y puede cancelarlo desde cualquier sesión;
//! 4. el servicio lo ejecuta ([`ejecutar_vencidos`]): revoca las llaves, los códigos o
//!    el TOTP y cierra todas sus sesiones. Entra con su contraseña, e inscribir un
//!    factor nuevo le pide el código enviado a su correo ([`super::primer_factor`]).
//!
//! La base de datos exige todo esto por sí sola (`kyc.solicitar_retiro_factor` y sus
//! hermanas): dos operadores con su segundo factor, cada uno desde su sesión con
//! verificación reforzada, y la espera. Solo para clientes: el factor del personal lo
//! restablece el dueño del esquema (DEPLOYMENT.md §10.3).

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use super::Usuario;
use crate::{
    avisos,
    db::{self, Rol},
    error::{AppError, AppResult},
    state::AppState,
    texto,
};

/// Retiros que muestra la consola, los más recientes.
const MAXIMO_LISTA: i64 = 100;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "text", rename_all = "SCREAMING_SNAKE_CASE")]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Alcance {
    Passkeys,
    Totp,
    Todos,
}

/// `POST /operaciones/factores`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SolicitudRetiro {
    /// El correo de la cuenta del cliente.
    pub email: String,
    pub alcance: Alcance,
    /// Cómo se comprobó que es la persona (10 a 500 caracteres). No la lee el cliente.
    pub evidencia: String,
}

/// En la consola de operaciones.
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct VistaRetiro {
    pub id: Uuid,
    pub cliente_id: Uuid,
    pub cliente_email: String,
    pub alcance: Alcance,
    pub evidencia: String,
    /// `SOLICITADO`, `EN_ESPERA`, `RECHAZADO`, `CANCELADO` o `EJECUTADO`.
    pub estado: String,
    pub solicitado_por: String,
    pub solicitado_en: DateTime<Utc>,
    pub decidido_por: Option<String>,
    pub decidido_en: Option<DateTime<Utc>>,
    pub efectivo_desde: Option<DateTime<Utc>>,
    pub ejecutado_en: Option<DateTime<Utc>>,
    pub cancelado_en: Option<DateTime<Utc>>,
    /// Quién lo canceló; null si fue porque uno de los dos ya no es operador.
    pub cancelado_por: Option<String>,
    /// SHA-256 de lo que se pide: se decide sobre la que se tiene en pantalla.
    pub huella: String,
    /// El operador que pregunta puede decidirlo: está sin decidir y no lo pidió.
    pub puede_decidir: bool,
}

/// El estado, como lo dicen la consola y el centro de seguridad.
const ESTADO: &str = "CASE WHEN r.ejecutado_en IS NOT NULL THEN 'EJECUTADO' WHEN r.cancelado_en IS NOT NULL THEN 'CANCELADO' \
                           WHEN r.aprobado IS FALSE THEN 'RECHAZADO' WHEN r.aprobado THEN 'EN_ESPERA' ELSE 'SOLICITADO' END";

/// `$1`: el operador que pregunta; `$2`: uno, o todos.
async fn leer(pool: &PgPool, operador_id: Uuid, id: Option<Uuid>) -> AppResult<Vec<VistaRetiro>> {
    let mut tx = db::begin_lectura(pool, Rol::Auth).await?;
    let filas = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT r.id, r.cliente_id, c.email AS cliente_email, r.alcance, r.evidencia, {ESTADO} AS estado, \
                s.email AS solicitado_por, r.solicitado_en, d.email AS decidido_por, r.decidido_en, r.efectivo_desde, \
                r.ejecutado_en, r.cancelado_en, x.email AS cancelado_por, kyc.huella_retiro_factor(r)::text AS huella, \
                r.aprobado IS NULL AND r.cancelado_en IS NULL AND r.solicitado_por <> $1 AS puede_decidir \
           FROM kyc.retiros_factor r JOIN kyc.clientes c ON c.id = r.cliente_id \
           JOIN kyc.clientes s ON s.id = r.solicitado_por LEFT JOIN kyc.clientes d ON d.id = r.decidido_por \
           LEFT JOIN kyc.clientes x ON x.id = r.cancelado_por \
          WHERE $2::uuid IS NULL OR r.id = $2 \
          ORDER BY (r.ejecutado_en IS NULL AND r.cancelado_en IS NULL AND r.aprobado IS DISTINCT FROM FALSE) DESC, \
                   r.solicitado_en DESC LIMIT $3"
    )))
    .bind(operador_id)
    .bind(id)
    .bind(MAXIMO_LISTA)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(filas)
}

/// Los abiertos primero.
pub async fn listar(pool: &PgPool, u: &Usuario) -> AppResult<Vec<VistaRetiro>> {
    leer(pool, u.cliente_id, None).await
}

async fn uno(pool: &PgPool, u: &Usuario, id: Uuid) -> AppResult<VistaRetiro> {
    leer(pool, u.cliente_id, Some(id)).await?.pop().ok_or_else(|| AppError::no_encontrado("el retiro no existe"))
}

pub async fn solicitar(estado: &AppState, u: &Usuario, s: &SolicitudRetiro) -> AppResult<VistaRetiro> {
    let evidencia = texto::nota_para_cliente("la evidencia", &s.evidencia, 10, 500).map_err(AppError::validacion)?;
    let mut tx = db::begin(&estado.pool, Rol::Auth).await?;
    let cliente_id: Option<Uuid> = sqlx::query_scalar("SELECT id FROM kyc.clientes WHERE lower(email) = lower($1)")
        .bind(s.email.trim())
        .fetch_optional(&mut *tx)
        .await?;
    let cliente_id = cliente_id.ok_or_else(|| AppError::no_encontrado("no hay un cliente con esa cuenta"))?;
    let id: Uuid = sqlx::query_scalar("SELECT kyc.solicitar_retiro_factor($1, $2, $3, $4, $5)")
        .bind(cliente_id)
        .bind(s.alcance)
        .bind(&evidencia)
        .bind(u.cliente_id)
        .bind(u.sesion_id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    avisos::despachar_ya(estado);
    tracing::info!(target: "auth", %cliente_id, retiro = %id, operador = %u.cliente_id, "retiro de factores solicitado");
    uno(&estado.pool, u, id).await
}

pub async fn decidir(estado: &AppState, u: &Usuario, id: Uuid, aprobar: bool, huella: &str) -> AppResult<VistaRetiro> {
    let mut tx = db::begin(&estado.pool, Rol::Auth).await?;
    sqlx::query("SELECT kyc.decidir_retiro_factor($1, $2, $3, $4, $5)")
        .bind(id)
        .bind(u.cliente_id)
        .bind(u.sesion_id)
        .bind(aprobar)
        .bind(huella)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    avisos::despachar_ya(estado);
    tracing::info!(target: "auth", retiro = %id, operador = %u.cliente_id, aprobar, "retiro de factores decidido");
    uno(&estado.pool, u, id).await
}

/// Lo cancela un operador o, desde su cuenta, el cliente (`solo_de`: uno suyo; ajeno, 404).
async fn cancelar(estado: &AppState, u: &Usuario, id: Uuid, solo_de: Option<Uuid>) -> AppResult<()> {
    let mut tx = db::begin(&estado.pool, Rol::Auth).await?;
    if let Some(cliente_id) = solo_de {
        let suyo: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM kyc.retiros_factor WHERE id = $1 AND cliente_id = $2)")
                .bind(id)
                .bind(cliente_id)
                .fetch_one(&mut *tx)
                .await?;
        if !suyo {
            return Err(AppError::no_encontrado("el retiro no existe"));
        }
    }
    sqlx::query("SELECT kyc.cancelar_retiro_factor($1, $2, $3)")
        .bind(id)
        .bind(u.cliente_id)
        .bind(u.sesion_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    avisos::despachar_ya(estado);
    tracing::info!(target: "auth", retiro = %id, persona = %u.cliente_id, "retiro de factores cancelado");
    Ok(())
}

pub async fn cancelar_como_operador(estado: &AppState, u: &Usuario, id: Uuid) -> AppResult<VistaRetiro> {
    cancelar(estado, u, id, None).await?;
    uno(&estado.pool, u, id).await
}

/// Ejecuta los aprobados cuya espera ya pasó; devuelve cuántos cerró.
pub async fn ejecutar_vencidos(estado: &AppState) -> AppResult<usize> {
    let mut n = 0;
    loop {
        // Uno por transacción: el tropiezo de uno no detiene a los demás.
        let mut tx = db::begin(&estado.pool, Rol::Auth).await?;
        let cliente: Option<Uuid> =
            sqlx::query_scalar("SELECT kyc.ejecutar_retiro_factor()").fetch_one(&mut *tx).await?;
        tx.commit().await?;
        let Some(cliente_id) = cliente else { break };
        tracing::info!(target: "auth", %cliente_id, "retiro de factores cerrado");
        n += 1;
    }
    if n > 0 {
        avisos::despachar_ya(estado);
    }
    Ok(n)
}

// -----------------------------------------------------------------------------
// El dueño de la cuenta
// -----------------------------------------------------------------------------

/// El retiro abierto, como lo ve su cliente: sin la evidencia ni quién lo tramita.
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct MiRetiro {
    #[serde(rename = "recovery_id")]
    pub id: Uuid,
    /// `PASSKEYS`, `TOTP` o `TODOS`.
    #[serde(rename = "scope")]
    pub alcance: Alcance,
    #[serde(rename = "requested_at")]
    pub solicitado_en: DateTime<Utc>,
    /// Desde cuándo se ejecuta; null mientras no se aprueba.
    #[serde(rename = "effective_at")]
    pub efectivo_desde: Option<DateTime<Utc>>,
}

/// `GET /auth/factor-recovery`: `null` si no hay ninguno abierto.
pub async fn mio(pool: &PgPool, u: &Usuario) -> AppResult<Option<MiRetiro>> {
    u.exigir_cliente()?;
    let mut tx = db::begin_lectura_cliente(pool, u.cliente_id).await?;
    let retiro = sqlx::query_as(
        "SELECT id, alcance, solicitado_en, efectivo_desde FROM kyc.retiros_factor \
          WHERE cliente_id = $1 AND ejecutado_en IS NULL AND cancelado_en IS NULL AND aprobado IS DISTINCT FROM FALSE",
    )
    .bind(u.cliente_id)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(retiro)
}

/// Sin verificación reforzada: quien de verdad perdió sus factores no podría cancelarlo, y
/// cancelar solo deja todo como estaba.
pub async fn cancelar_el_mio(estado: &AppState, u: &Usuario, id: Uuid) -> AppResult<()> {
    u.exigir_cliente()?;
    cancelar(estado, u, id, Some(u.cliente_id)).await
}
