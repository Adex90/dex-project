//! Tesorería de personas morales (migración 0036): los papeles de las
//! personas físicas en una empresa. El expediente de la empresa vive en
//! `/kyc/empresa` ([`super::kyc`]); su dictamen, en la consola de operaciones.
//!
//! | Método | Ruta | Acceso |
//! |---|---|---|
//! | GET  | `/empresa/usuarios` | cliente: los papeles de su empresa, con su historia (persona moral), o los suyos en empresas, las invitaciones incluidas (persona física) |
//! | POST | `/empresa/usuarios` | persona moral verificada, con verificación reforzada: otorga ADMIN_TESORERIA, OPERADOR_PAGOS o AUDITOR_EXTERNO a una persona física registrada (201; 200 si ya lo tenía) |
//! | POST | `/empresa/usuarios/{id}/aceptar` | persona física: acepta un papel pendiente (exige su KYC verificado) |
//! | POST | `/empresa/usuarios/{id}/rechazar` | persona física: rechaza un papel pendiente |
//! | POST | `/empresa/usuarios/{id}/revocar` | persona moral, con verificación reforzada: revoca un papel pendiente o aceptado (no el del representante legal) |
//! | GET  | `/empresa/actuacion` | quien actúa por una persona moral (`X-Empresa-Id`, 0037): la empresa, su papel, lo que le permite y sus límites con lo usado hoy |
//! | GET  | `/empresa/operaciones` | persona moral (o quien actúa por ella): la bitácora de lo que cada persona hizo por la empresa desde su propia sesión |
//!
//! Con `X-Empresa-Id` ([`super::actuacion`]), el ADMIN_TESORERIA de la empresa
//! otorga y revoca papeles por ella (la base de datos lo exige y lo deja en la
//! bitácora); un OPERADOR_PAGOS lleva sus límites (`limite_operacion`,
//! `limite_diario`, en pesos).

use axum::{
    extract::State,
    http::StatusCode,
    routing::{get, post},
    Router,
};
use serde::Deserialize;
use uuid::Uuid;

use crate::{
    auth::Usuario,
    error::{AppError, AppResult},
    kyc::empresa::{
        self, OperacionDelegada, PapelEnEmpresa, PapelPropio, SolicitudPapel, VistaActuacion, VistaUsuarios,
    },
    routes::extraccion::{Json, Path, Query},
    state::AppState,
};

pub fn rutas() -> Router<AppState> {
    Router::new()
        .route("/empresa/usuarios", get(ver).post(otorgar))
        .route("/empresa/actuacion", get(actuacion))
        .route("/empresa/operaciones", get(operaciones))
        .route("/empresa/usuarios/{id}/aceptar", post(aceptar))
        .route("/empresa/usuarios/{id}/rechazar", post(rechazar))
        .route("/empresa/usuarios/{id}/revocar", post(revocar))
}

/// La empresa por la que actúa la persona, con su papel y sus límites (0037).
async fn actuacion(State(e): State<AppState>, u: Usuario) -> AppResult<Json<VistaActuacion>> {
    u.exigir_cliente()?;
    let a = u.actuando.ok_or_else(|| {
        AppError::no_encontrado("no actúas por una empresa: envía X-Empresa-Id con el id de la empresa")
    })?;
    Ok(Json(empresa::actuacion(&e.pool, u.cliente_id, a.persona_id).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Limite {
    limite: Option<i64>,
}

async fn operaciones(
    State(e): State<AppState>,
    u: Usuario,
    Query(p): Query<Limite>,
) -> AppResult<Json<Vec<OperacionDelegada>>> {
    u.exigir_cliente()?;
    Ok(Json(empresa::operaciones(&e.pool, u.cliente_id, p.limite.unwrap_or(100)).await?))
}

async fn ver(State(e): State<AppState>, u: Usuario) -> AppResult<Json<VistaUsuarios>> {
    u.exigir_cliente()?;
    Ok(Json(empresa::usuarios(&e.pool, u.cliente_id).await?))
}

/// Delegar la tesorería de la empresa pide verificación reforzada (0022).
async fn otorgar(
    State(e): State<AppState>,
    u: Usuario,
    Json(s): Json<SolicitudPapel>,
) -> AppResult<(StatusCode, Json<PapelEnEmpresa>)> {
    u.exigir_cliente()?;
    u.exigir_step_up()?;
    let r = empresa::otorgar(&e.pool, u.cliente_id, &s).await?;
    Ok((if r.creado { StatusCode::CREATED } else { StatusCode::OK }, Json(r.papel)))
}

async fn aceptar(State(e): State<AppState>, u: Usuario, Path(id): Path<Uuid>) -> AppResult<Json<PapelPropio>> {
    u.exigir_cliente()?;
    Ok(Json(empresa::responder(&e.pool, u.cliente_id, id, true).await?))
}

async fn rechazar(State(e): State<AppState>, u: Usuario, Path(id): Path<Uuid>) -> AppResult<Json<PapelPropio>> {
    u.exigir_cliente()?;
    Ok(Json(empresa::responder(&e.pool, u.cliente_id, id, false).await?))
}

async fn revocar(State(e): State<AppState>, u: Usuario, Path(id): Path<Uuid>) -> AppResult<Json<PapelEnEmpresa>> {
    u.exigir_cliente()?;
    u.exigir_step_up()?;
    Ok(Json(empresa::revocar(&e.pool, u.cliente_id, id).await?))
}
