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

use axum::{extract::State, http::StatusCode, routing::post, Router};
use uuid::Uuid;

use crate::{
    auth::Usuario,
    error::AppResult,
    kyc::empresa::{self, PapelEnEmpresa, PapelPropio, SolicitudPapel, VistaUsuarios},
    routes::extraccion::{Json, Path},
    state::AppState,
};

pub fn rutas() -> Router<AppState> {
    Router::new()
        .route("/empresa/usuarios", axum::routing::get(ver).post(otorgar))
        .route("/empresa/usuarios/{id}/aceptar", post(aceptar))
        .route("/empresa/usuarios/{id}/rechazar", post(rechazar))
        .route("/empresa/usuarios/{id}/revocar", post(revocar))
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
