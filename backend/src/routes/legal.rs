//! Contratos legales con su versión y su aceptación (migración 0037,
//! [`crate::kyc::contratos`]).
//!
//! | Método | Ruta | Acceso |
//! |---|---|---|
//! | GET  | `/legal/contratos` | público: la versión vigente de cada contrato, con su texto completo y su SHA-256 |
//! | GET  | `/legal/contratos/pendientes` | cliente (o quien actúa por una empresa): los vigentes que faltan por aceptar para operar, si se exigen (`CONTRATOS_EXIGIR_ACEPTACION`) |
//! | POST | `/legal/contratos/{codigo}/aceptar` | cliente (o, por una persona moral, su ADMIN_TESORERIA), con verificación reforzada: acepta la versión vigente devolviendo su versión y el SHA-256 de su texto (201; 200 si ya la había aceptado; 409 si el texto cambió) |
//! | GET  | `/wealth/contratos` | cliente: sus contratos aceptados |
//! | GET  | `/wealth/contratos/{id}` | cliente: el acuerdo firmado (texto completo y aceptación) |
//! | GET  | `/wealth/contratos/{id}/pdf` | cliente: el acuerdo firmado en PDF, con `X-Document-Digest` (SHA-256 del JSON anterior) |

use axum::{
    extract::State,
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Router,
};
use uuid::Uuid;

use crate::{
    auth::Usuario,
    error::{AppError, AppResult},
    kyc::contratos::{
        self, Aceptacion, CodigoContrato, Contrato, OrigenAceptacion, Pendientes, SignedAgreement,
        SignedAgreementDocument, SolicitudAceptacion,
    },
    patrimonio::pdf::CABECERA_RESUMEN,
    routes::extraccion::{IpCliente, Json, Path},
    state::AppState,
};

pub fn rutas() -> Router<AppState> {
    Router::new()
        .route("/legal/contratos", get(vigentes))
        .route("/legal/contratos/pendientes", get(pendientes))
        .route("/legal/contratos/{codigo}/aceptar", post(aceptar))
        .route("/wealth/contratos", get(firmados))
        .route("/wealth/contratos/{id}", get(documento))
        .route("/wealth/contratos/{id}/pdf", get(descargar))
}

async fn vigentes(State(e): State<AppState>) -> AppResult<Json<Vec<Contrato>>> {
    Ok(Json(contratos::vigentes(&e.pool, e.config.modo_demo).await?))
}

async fn pendientes(State(e): State<AppState>, u: Usuario) -> AppResult<Json<Pendientes>> {
    u.exigir_cliente()?;
    Ok(Json(contratos::pendientes(&e.pool, &e.config, u.cliente_id).await?))
}

/// Aceptar pide verificación reforzada (la base de datos la repite con la sesión).
async fn aceptar(
    State(e): State<AppState>,
    u: Usuario,
    IpCliente(ip): IpCliente,
    cabeceras: HeaderMap,
    Path(codigo): Path<String>,
    Json(s): Json<SolicitudAceptacion>,
) -> AppResult<(StatusCode, Json<Aceptacion>)> {
    u.exigir_cliente()?;
    let codigo = CodigoContrato::desde(&codigo).ok_or_else(|| AppError::no_encontrado("contrato no encontrado"))?;
    u.exigir_step_up()?;
    let origen = OrigenAceptacion {
        sesion_id: u.sesion_id,
        ip,
        user_agent: cabeceras.get(header::USER_AGENT).and_then(|v| v.to_str().ok()).map(str::to_owned),
    };
    let r = contratos::aceptar(&e.pool, e.config.modo_demo, u.cliente_id, codigo, &s, &origen).await?;
    Ok((if r.creada { StatusCode::CREATED } else { StatusCode::OK }, Json(r.aceptacion)))
}

async fn firmados(State(e): State<AppState>, u: Usuario) -> AppResult<Json<Vec<SignedAgreement>>> {
    u.exigir_cliente()?;
    Ok(Json(contratos::firmados(&e.pool, u.cliente_id).await?))
}

async fn documento(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
) -> AppResult<Json<SignedAgreementDocument>> {
    u.exigir_cliente()?;
    Ok(Json(contratos::documento(&e.pool, u.cliente_id, id).await?))
}

async fn descargar(State(e): State<AppState>, u: Usuario, Path(id): Path<Uuid>) -> AppResult<Response> {
    u.exigir_cliente()?;
    let a = contratos::pdf(&contratos::documento(&e.pool, u.cliente_id, id).await?)?;
    Ok((
        [
            (header::CONTENT_TYPE, "application/pdf".to_owned()),
            (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{}\"", a.nombre)),
            (header::CACHE_CONTROL, "no-store".to_owned()),
            (header::HeaderName::from_static(CABECERA_RESUMEN), a.resumen),
        ],
        a.bytes,
    )
        .into_response())
}
