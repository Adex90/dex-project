//! Extractores que rechazan en el formato de error de la API.
//!
//! Los de axum responden texto plano (415, 400, 422) cuando el cuerpo, la
//! query o la ruta no se pueden leer. Estos envuelven a los originales y
//! convierten el rechazo en `AppError`, así que todo cliente recibe
//! `{"error": {"codigo", "mensaje"}}`. `Json` sirve también como respuesta.

use std::{
    convert::Infallible,
    net::{IpAddr, SocketAddr},
};

use axum::{
    extract::{ConnectInfo, FromRequest, FromRequestParts},
    http::{header, request::Parts, Extensions, HeaderMap},
    response::{IntoResponse, Response},
};
use serde::Serialize;

use crate::{auth::sesiones::Origen, config::LimitesHttp, error::AppError, state::AppState};

#[derive(FromRequest)]
#[from_request(via(axum::Json), rejection(AppError))]
pub struct Json<T>(pub T);

impl<T: Serialize> IntoResponse for Json<T> {
    fn into_response(self) -> Response {
        axum::Json(self.0).into_response()
    }
}

/// Un cuerpo JSON que puede faltar (una petición sin `Content-Type`).
pub struct JsonOpcional<T>(pub Option<T>);

impl<T, S> FromRequest<S> for JsonOpcional<T>
where
    T: serde::de::DeserializeOwned,
    S: Send + Sync,
{
    type Rejection = AppError;

    async fn from_request(req: axum::extract::Request, estado: &S) -> Result<Self, Self::Rejection> {
        if !req.headers().contains_key(header::CONTENT_TYPE) {
            return Ok(Self(None));
        }
        Ok(Self(Some(Json::from_request(req, estado).await?.0)))
    }
}

#[derive(FromRequestParts)]
#[from_request(via(axum::extract::Query), rejection(AppError))]
pub struct Query<T>(pub T);

#[derive(FromRequestParts)]
#[from_request(via(axum::extract::Path), rejection(AppError))]
pub struct Path<T>(pub T);

/// Cuerpo crudo (los webhooks se firman sobre los bytes exactos).
pub struct Cuerpo(pub axum::body::Bytes);

impl<S: Send + Sync> FromRequest<S> for Cuerpo {
    type Rejection = AppError;

    async fn from_request(req: axum::extract::Request, estado: &S) -> Result<Self, Self::Rejection> {
        axum::body::Bytes::from_request(req, estado).await.map(Cuerpo).map_err(AppError::from)
    }
}

/// IP del cliente: la de la conexión TCP o, si la conexión viene de un proxy
/// inverso propio (`HTTP_PROXY_CONFIABLE=true` y una de `HTTP_PROXY_REDES`), la
/// última de `X-Forwarded-For`, que es la que agregó ese proxy (las anteriores
/// las escribe el cliente).
pub struct IpCliente(pub Option<IpAddr>);

impl FromRequestParts<AppState> for IpCliente {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, estado: &AppState) -> Result<Self, Self::Rejection> {
        Ok(Self(ip_cliente(&parts.headers, &parts.extensions, &estado.config.http)))
    }
}

/// IP (la regla de [`IpCliente`]) y dispositivo, resumido del User-Agent, de
/// la petición: lo que guardan las sesiones y la bitácora de seguridad.
impl FromRequestParts<AppState> for Origen {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, estado: &AppState) -> Result<Self, Self::Rejection> {
        let ip = ip_cliente(&parts.headers, &parts.extensions, &estado.config.http);
        let user_agent = parts.headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok());
        Ok(Origen::nuevo(ip, user_agent))
    }
}

/// La regla de [`IpCliente`], también para el límite por IP
/// ([`super::limites`]): las dos ven siempre la misma IP. Sin la dirección de
/// la conexión (que pone el servidor) no se le cree a la cabecera.
pub fn ip_cliente(cabeceras: &HeaderMap, extensiones: &Extensions, http: &LimitesHttp) -> Option<IpAddr> {
    let conexion = extensiones.get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip());
    if conexion.is_some_and(|ip| http.es_proxy(ip)) {
        // Solo el último segmento (el del proxy), leído como bytes: un
        // valor no ASCII escrito por el cliente antes no lo invalida.
        let reenviada = cabeceras
            .get_all("x-forwarded-for")
            .iter()
            .next_back()
            .and_then(|v| v.as_bytes().rsplit(|b| *b == b',').next())
            .and_then(|segmento| std::str::from_utf8(segmento).ok())
            .and_then(|v| v.trim().parse::<IpAddr>().ok());
        if reenviada.is_some() {
            return reenviada;
        }
    }
    conexion
}
