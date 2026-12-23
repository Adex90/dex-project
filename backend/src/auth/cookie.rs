//! La sesión de un navegador (riesgo 17): el JWT viaja en una cookie que
//! JavaScript no puede leer, nunca en el cuerpo de una respuesta.
//!
//! - **La cookie** (`__Host-sc_sesion_<sid>`, una por sesión): `HttpOnly`,
//!   `Secure`, `SameSite=Strict`, `Path=/`, sin `Domain`, y dura lo que el
//!   token. Con `FRONTEND_ORIGIN` en http (desarrollo), `sc_sesion_<sid>` sin
//!   `Secure`. Al entrar se borran las más viejas ([`MAX_OTRAS`]).
//! - **La cookie sola no autentica**: la petición debe decir además de qué
//!   sesión es, en `X-Sesion-Id` (el `sid`, que no es secreto; un WebSocket, en
//!   el subprotocolo). Otro sitio no puede poner esa cabecera (CORS solo la
//!   admite al frontend), así que no hay CSRF; y cada pestaña actúa con su
//!   sesión, aunque en otra haya entrado alguien más.
//! - **Quien no es un navegador** (sin `Origin` ni `Sec-Fetch-Site`, que un
//!   script de una página no puede quitar) recibe el token en el cuerpo y lo manda en
//!   `Authorization: Bearer`, como siempre.

use std::convert::Infallible;

use axum::{
    extract::{FromRef, FromRequestParts},
    http::{
        header::{AUTHORIZATION, CACHE_CONTROL, COOKIE, ORIGIN, SET_COOKIE},
        request::Parts,
        HeaderMap, HeaderName, HeaderValue,
    },
};
use chrono::Utc;
use uuid::Uuid;

use super::{jwt, ResultadoLogin, Sesion};
use crate::{
    config::Config,
    error::{AppError, AppResult},
    state::AppState,
};

/// La sesión (`sid`) con la que cree estar la pestaña que hace la petición.
pub const CABECERA_SESION: HeaderName = HeaderName::from_static("x-sesion-id");

/// ¿El frontend se sirve por HTTPS? (Decide `Secure` y el prefijo `__Host-`.)
fn segura(config: &Config) -> bool {
    config.frontend_origin.trim().get(..8).is_some_and(|e| e.eq_ignore_ascii_case("https://"))
}

fn prefijo(config: &Config) -> &'static str {
    if segura(config) {
        "__Host-sc_sesion_"
    } else {
        "sc_sesion_"
    }
}

/// El nombre de la cookie de la sesión `sid`.
pub fn nombre(config: &Config, sid: Uuid) -> String {
    format!("{}{}", prefijo(config), sid.simple())
}

fn galleta(config: &Config, sid: Uuid, valor: &str, segundos: i64) -> AppResult<HeaderValue> {
    let secure = if segura(config) { "; Secure" } else { "" };
    let nombre = nombre(config, sid);
    HeaderValue::from_str(&format!("{nombre}={valor}; Path=/; Max-Age={segundos}; HttpOnly; SameSite=Strict{secure}"))
        .map_err(|_| AppError::Integridad("la cookie de sesión no es una cabecera válida".into()))
}

/// `Set-Cookie` que borra la de una sesión (al cerrarla).
pub fn borrar(config: &Config, sid: Uuid) -> AppResult<HeaderValue> {
    galleta(config, sid, "", 0)
}

/// Las cookies `nombre=valor` de una petición.
fn cookies(cabeceras: &HeaderMap) -> impl Iterator<Item = (&str, &str)> {
    cabeceras
        .get_all(COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|par| par.trim().split_once('='))
}

/// Quién hace la petición: si es un navegador (todos mandan `Origin` en un
/// POST; `Sec-Fetch-Mode` no cuenta, el `fetch` de Node también lo manda) y las
/// sesiones de las que ya trae cookie, la más vieja primero.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Navegador {
    pub si: bool,
    pub sesiones: Vec<Uuid>,
}

impl<S> FromRequestParts<S> for Navegador
where
    AppState: FromRef<S>,
    S: Send + Sync,
{
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let h = &parts.headers;
        let estado = AppState::from_ref(state);
        let prefijo = prefijo(&estado.config);
        let sesiones = cookies(h).filter_map(|(n, _)| Uuid::try_parse(n.strip_prefix(prefijo)?).ok()).collect();
        Ok(Self { si: h.contains_key(ORIGIN) || h.contains_key("sec-fetch-site"), sesiones })
    }
}

/// Las demás sesiones de las que un navegador conserva la cookie: sin un tope,
/// quien entra muchas veces sin salir acabaría con una cabecera demasiado larga.
pub const MAX_OTRAS: usize = 4;

/// Entrega una sesión recién abierta: la cookie y, a un navegador, el cuerpo
/// sin el token.
pub fn entregar(config: &Config, navegador: &Navegador, sesion: &mut Sesion) -> AppResult<HeaderMap> {
    let mut cabeceras = HeaderMap::new();
    let vida = (sesion.expira_en - Utc::now()).num_seconds().max(0);
    cabeceras.append(SET_COOKIE, galleta(config, sesion.sesion_id, &sesion.token, vida)?);
    let sobran = navegador.sesiones.len().saturating_sub(MAX_OTRAS);
    for vieja in &navegador.sesiones[..sobran] {
        cabeceras.append(SET_COOKIE, borrar(config, *vieja)?);
    }
    cabeceras.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if navegador.si {
        sesion.token.clear();
    }
    Ok(cabeceras)
}

/// [`entregar`] para un paso del inicio de sesión, que puede no abrirla todavía.
pub fn entregar_login(config: &Config, navegador: &Navegador, r: &mut ResultadoLogin) -> AppResult<HeaderMap> {
    match r {
        ResultadoLogin::Sesion(s) => entregar(config, navegador, s),
        _ => Ok(HeaderMap::from_iter([(CACHE_CONTROL, HeaderValue::from_static("no-store"))])),
    }
}

/// El token de `Authorization: Bearer`.
pub fn portador(cabeceras: &HeaderMap) -> Option<&str> {
    cabeceras.get(AUTHORIZATION)?.to_str().ok()?.strip_prefix("Bearer ")
}

/// Los claims de la cookie de la sesión `esperada`.
pub fn claims_de_cookie(estado: &AppState, cabeceras: &HeaderMap, esperada: Option<&str>) -> AppResult<jwt::Claims> {
    let esperada = esperada.and_then(|s| Uuid::parse_str(s.trim()).ok()).ok_or(AppError::NoAutenticado)?;
    let nombre = nombre(&estado.config, esperada);
    let (_, token) = cookies(cabeceras).find(|(n, _)| *n == nombre).ok_or(AppError::NoAutenticado)?;
    let claims = estado.jwt.validar(token)?;
    if claims.sid != Some(esperada) {
        return Err(AppError::NoAutenticado);
    }
    Ok(claims)
}

/// Los claims de una petición: `Authorization: Bearer`, o la cookie con su
/// `X-Sesion-Id`.
pub fn claims(estado: &AppState, cabeceras: &HeaderMap) -> AppResult<jwt::Claims> {
    if cabeceras.contains_key(AUTHORIZATION) {
        return estado.jwt.validar(portador(cabeceras).ok_or(AppError::NoAutenticado)?);
    }
    claims_de_cookie(estado, cabeceras, cabeceras.get(CABECERA_SESION).and_then(|v| v.to_str().ok()))
}
