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
//! | GET  | `/empresa/aprobaciones`, `/empresa/aprobaciones/{id}` | persona moral (o quien actúa por ella): los pagos que esperan a una segunda persona y los ya decididos (0038) |
//! | POST | `/empresa/aprobaciones/{id}/aprobar` | otra persona con papel ADMIN_TESORERIA, con verificación reforzada: aprueba lo que tiene en pantalla (`huella`) y lo paga |
//! | POST | `/empresa/aprobaciones/{id}/rechazar` | otra persona con papel ADMIN_TESORERIA: lo rechaza, con su motivo |
//! | POST | `/empresa/aprobaciones/{id}/cancelar` | quien lo pidió: lo cancela mientras está pendiente |
//! | GET  | `/kyc/empresa/documentos` | persona moral (o quien actúa por ella): los datos de sus documentos, nunca los archivos (0039) |
//! | POST | `/kyc/empresa/documentos` | persona moral o su ADMIN_TESORERIA, con verificación reforzada: registra tipo, nombre, formato, tamaño y SHA-256 de un archivo |
//! | GET  | `/kyc/empresa/representante` | persona moral (o quien actúa por ella): los cambios de su representante legal |
//! | POST | `/kyc/empresa/representante`, `/kyc/empresa/representante/{id}/cancelar` | persona moral verificada o su ADMIN_TESORERIA, con verificación reforzada: pide o cancela un cambio |
//! | GET  | `/empresa/representaciones` | persona física: los cambios que la nombran representante |
//! | POST | `/empresa/representaciones/{id}/aceptar`, `/empresa/representaciones/{id}/declinar` | esa persona, desde su propia sesión (aceptar pide su KYC y verificación reforzada) |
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
    auth::{sesiones::Origen, Usuario},
    avisos::{self, Cambio},
    error::{AppError, AppResult},
    kyc::aprobaciones::{self, VistaPago},
    kyc::empresa::{
        self, OperacionDelegada, PapelEnEmpresa, PapelPropio, SolicitudPapel, VistaActuacion, VistaUsuarios,
    },
    kyc::representante::{self, CambioNuevo, Documento, DocumentoNuevo, VistaCambio},
    routes::extraccion::{Json, Path, Query},
    state::AppState,
};

pub fn rutas() -> Router<AppState> {
    Router::new()
        .route("/empresa/usuarios", get(ver).post(otorgar))
        .route("/empresa/actuacion", get(actuacion))
        .route("/empresa/operaciones", get(operaciones))
        .route("/empresa/aprobaciones", get(aprobaciones_de_pagos))
        .route("/empresa/aprobaciones/{id}", get(aprobacion))
        .route("/empresa/aprobaciones/{id}/aprobar", post(aprobar_pago))
        .route("/empresa/aprobaciones/{id}/rechazar", post(rechazar_pago))
        .route("/empresa/aprobaciones/{id}/cancelar", post(cancelar_pago))
        .route("/kyc/empresa/documentos", get(documentos).post(registrar_documento))
        .route("/kyc/empresa/representante", get(cambios_de_representante).post(cambiar_representante))
        .route("/kyc/empresa/representante/{id}/cancelar", post(cancelar_cambio))
        .route("/empresa/representaciones", get(representaciones))
        .route("/empresa/representaciones/{id}/aceptar", post(aceptar_representacion))
        .route("/empresa/representaciones/{id}/declinar", post(declinar_representacion))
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

async fn aprobaciones_de_pagos(
    State(e): State<AppState>,
    u: Usuario,
    Query(p): Query<Limite>,
) -> AppResult<Json<Vec<VistaPago>>> {
    u.exigir_cliente()?;
    Ok(Json(aprobaciones::lista(&e.pool, &u, p.limite.unwrap_or(50)).await?))
}

async fn aprobacion(State(e): State<AppState>, u: Usuario, Path(id): Path<Uuid>) -> AppResult<Json<VistaPago>> {
    u.exigir_cliente()?;
    Ok(Json(aprobaciones::ver(&e.pool, &u, id).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Aprobar {
    /// La `huella` de la solicitud que el aprobador tiene en pantalla.
    huella: String,
}

/// El dinero sale con esta petición: verificación reforzada (0022).
async fn aprobar_pago(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(a): Json<Aprobar>,
) -> AppResult<Json<VistaPago>> {
    u.exigir_cliente()?;
    u.exigir_step_up()?;
    Ok(Json(aprobaciones::aprobar(&e, &u, id, &a.huella).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Rechazar {
    motivo: String,
}

async fn rechazar_pago(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(r): Json<Rechazar>,
) -> AppResult<Json<VistaPago>> {
    u.exigir_cliente()?;
    Ok(Json(aprobaciones::rechazar(&e.pool, &u, id, &r.motivo).await?))
}

async fn cancelar_pago(State(e): State<AppState>, u: Usuario, Path(id): Path<Uuid>) -> AppResult<Json<VistaPago>> {
    u.exigir_cliente()?;
    Ok(Json(aprobaciones::cancelar(&e.pool, &u, id).await?))
}

async fn ver(State(e): State<AppState>, u: Usuario) -> AppResult<Json<VistaUsuarios>> {
    u.exigir_cliente()?;
    Ok(Json(empresa::usuarios(&e.pool, u.cliente_id).await?))
}

async fn documentos(State(e): State<AppState>, u: Usuario) -> AppResult<Json<Vec<Documento>>> {
    u.exigir_cliente()?;
    Ok(Json(representante::documentos(&e.pool, u.cliente_id).await?))
}

async fn registrar_documento(
    State(e): State<AppState>,
    u: Usuario,
    Json(d): Json<DocumentoNuevo>,
) -> AppResult<(StatusCode, Json<Documento>)> {
    u.exigir_cliente()?;
    u.exigir_step_up()?;
    Ok((StatusCode::CREATED, Json(representante::registrar_documento(&e.pool, &u, &d).await?)))
}

async fn cambios_de_representante(State(e): State<AppState>, u: Usuario) -> AppResult<Json<Vec<VistaCambio>>> {
    u.exigir_cliente()?;
    Ok(Json(representante::de_la_empresa(&e.pool, u.cliente_id).await?))
}

/// A la empresa y a quien se releva se les avisa por correo, aunque quien lo
/// pidió cuelgue: podría ser alguien más con la sesión de la empresa.
async fn cambiar_representante(
    State(e): State<AppState>,
    u: Usuario,
    origen: Origen,
    Json(s): Json<CambioNuevo>,
) -> AppResult<(StatusCode, Json<VistaCambio>)> {
    u.exigir_cliente()?;
    u.exigir_step_up()?;
    let vista = avisos::hasta_el_final(async move {
        let (vista, anterior) = representante::solicitar(&e.pool, &u, &s).await?;
        for quien in [u.cliente_id, anterior] {
            avisos::cambio_de_cuenta(&e, quien, Cambio::RepresentantePedido, Some(&origen)).await;
        }
        Ok(vista)
    })
    .await?;
    Ok((StatusCode::CREATED, Json(vista)))
}

async fn cancelar_cambio(State(e): State<AppState>, u: Usuario, Path(id): Path<Uuid>) -> AppResult<Json<VistaCambio>> {
    u.exigir_cliente()?;
    u.exigir_step_up()?;
    Ok(Json(representante::cancelar(&e.pool, &u, id).await?))
}

async fn representaciones(State(e): State<AppState>, u: Usuario) -> AppResult<Json<Vec<VistaCambio>>> {
    u.exigir_cliente()?;
    Ok(Json(representante::de_la_persona(&e.pool, u.cliente_id).await?))
}

async fn aceptar_representacion(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
) -> AppResult<Json<VistaCambio>> {
    u.exigir_cliente()?;
    u.exigir_step_up()?;
    Ok(Json(representante::responder(&e.pool, &u, id, true).await?))
}

async fn declinar_representacion(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
) -> AppResult<Json<VistaCambio>> {
    u.exigir_cliente()?;
    Ok(Json(representante::responder(&e.pool, &u, id, false).await?))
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
