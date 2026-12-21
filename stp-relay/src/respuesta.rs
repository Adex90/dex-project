//! Las respuestas del relay, en el formato de error del backend:
//! `{"error":{"codigo","mensaje"}}`.

use bytes::Bytes;
use http_body_util::Full;
use hyper::{
    header::{HeaderValue, CACHE_CONTROL, CONTENT_TYPE, X_CONTENT_TYPE_OPTIONS},
    Response, StatusCode,
};
use serde::Serialize;

pub type Respuesta = Response<Full<Bytes>>;

/// Una respuesta con un cuerpo JSON ya escrito.
pub fn json(estado: StatusCode, cuerpo: Bytes) -> Respuesta {
    let mut r = Response::new(Full::new(cuerpo));
    *r.status_mut() = estado;
    let cabeceras = r.headers_mut();
    cabeceras.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    cabeceras.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    cabeceras.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    r
}

#[derive(Serialize)]
struct Sobre {
    error: Detalle,
}

#[derive(Serialize)]
struct Detalle {
    codigo: &'static str,
    mensaje: &'static str,
}

/// Un error propio del relay. Los textos son fijos: nunca repiten algo que
/// llegó en la petición.
pub fn error(estado: StatusCode, codigo: &'static str, mensaje: &'static str) -> Respuesta {
    let sobre = Sobre { error: Detalle { codigo, mensaje } };
    json(estado, serde_json::to_vec(&sobre).expect("textos fijos").into())
}
