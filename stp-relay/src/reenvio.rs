//! El reenvío al backend y lo que se le contesta a STP.
//!
//! Una petición por conexión, sin reintentos: si el resultado no se conoce, la
//! respuesta es un error y STP vuelve a mandar la notificación (el backend es
//! idempotente). Solo se prueba otra dirección del backend cuando la anterior
//! no aceptó la conexión, es decir, cuando nada se envió.
//!
//! La regla de las respuestas ([`traducir`]): un `200` solo se devuelve si el
//! backend confirmó esa notificación. Los rechazos de negocio, `429` y `5xx`
//! pasan tal cual. Lo que indica un error de configuración nuestro (firma
//! rechazada, ruta inexistente, una redirección) se convierte en `502`, para
//! que STP lo trate como una falla temporal y no descarte la notificación.

use std::{fmt, io, sync::Arc, time::Duration};

use bytes::Bytes;
use http_body_util::{BodyExt, Empty, Full, LengthLimitError, Limited};
use hyper::{
    body::Body,
    header::{HeaderValue, ACCEPT, CONNECTION, CONTENT_TYPE, HOST, RETRY_AFTER, USER_AGENT},
    Method, Request, StatusCode,
};
use hyper_util::rt::TokioIo;
use rustls::{pki_types::ServerName, ClientConfig};
use serde::Deserialize;
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpStream,
    time::timeout,
};
use tokio_rustls::{client::TlsStream, TlsConnector};

use crate::{
    contrato::Ruta,
    firma,
    respuesta::{self, Respuesta},
};

const AGENTE: &str = concat!("synthetic-capital-stp-relay/", env!("CARGO_PKG_VERSION"));

/// Para conectar (y negociar TLS) con cada dirección del backend.
const PLAZO_CONEXION: Duration = Duration::from_secs(3);
/// Para la sonda `/vivo` del backend: menos que la de `stp-relay salud`.
const PLAZO_VIVO: Duration = Duration::from_secs(2);
/// Las respuestas del backend son de unos cientos de bytes.
const MAX_RESPUESTA: usize = 64 * 1024;

/// Por qué no hay una respuesta del backend. El detalle es del sistema
/// operativo o de TLS, nunca de la notificación.
#[derive(Debug, thiserror::Error)]
pub enum Falla {
    /// Nada se envió.
    #[error("sin conexión con el backend: {0}")]
    SinConexion(String),
    /// Pudo llegar: el resultado no se conoce.
    #[error("el backend no respondió a tiempo")]
    Tiempo,
    /// Pudo llegar: el resultado no se conoce.
    #[error("la respuesta del backend no llegó completa: {0}")]
    Incompleta(String),
}

impl Falla {
    /// Lo que se le contesta a STP: siempre un error que invita a reintentar.
    pub fn respuesta(&self) -> Respuesta {
        match self {
            Falla::Tiempo => respuesta::error(
                StatusCode::GATEWAY_TIMEOUT,
                "TIEMPO_AGOTADO",
                "el servicio no respondió a tiempo; reintenta",
            ),
            Falla::SinConexion(_) | Falla::Incompleta(_) => sin_servicio(),
        }
    }
}

fn sin_servicio() -> Respuesta {
    respuesta::error(StatusCode::BAD_GATEWAY, "SERVICIO_NO_DISPONIBLE", "el servicio no está disponible; reintenta")
}

/// Lo que contestó el backend.
#[derive(Debug, Clone)]
pub struct DelBackend {
    pub estado: StatusCode,
    pub reintentar_en: Option<HeaderValue>,
    pub cuerpo: Bytes,
}

/// El backend: `STP_RELAY_BACKEND_URL`, ya validada ([`crate::config`]).
#[derive(Clone)]
pub struct Destino {
    host: String,
    puerto: u16,
    /// El valor de `Host`.
    autoridad: HeaderValue,
    tls: Option<(TlsConnector, ServerName<'static>)>,
}

impl fmt::Display for Destino {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let esquema = if self.tls.is_some() { "https" } else { "http" };
        write!(f, "{esquema}://{}", self.autoridad.to_str().unwrap_or_default())
    }
}

impl fmt::Debug for Destino {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}

/// Una conexión al backend, con o sin TLS.
enum Conexion {
    Plana(TcpStream),
    Tls(Box<TlsStream<TcpStream>>),
}

/// Aborta la tarea al soltarse: la conexión no sobrevive a su petición.
struct AbortarAlSoltar(tokio::task::JoinHandle<()>);

impl Drop for AbortarAlSoltar {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl Destino {
    /// `host` sin corchetes, también una IPv6. Con `tls`, el certificado del
    /// backend debe ser de `host`.
    pub fn nuevo(host: &str, puerto: u16, tls: Option<ClientConfig>) -> anyhow::Result<Self> {
        let literal = if host.contains(':') { format!("[{host}]") } else { host.to_owned() };
        let tls = match tls {
            None => None,
            Some(config) => Some((TlsConnector::from(Arc::new(config)), ServerName::try_from(host.to_owned())?)),
        };
        Ok(Self {
            host: host.to_owned(),
            puerto,
            autoridad: HeaderValue::from_str(&format!("{literal}:{puerto}"))?,
            tls,
        })
    }

    /// Conecta con la primera dirección que acepte. En un despliegue, el
    /// nombre puede seguir resolviendo un momento a una réplica que ya terminó.
    async fn conectar(&self) -> Result<Conexion, Falla> {
        let mut ultimo = "el nombre no resuelve a ninguna dirección".to_owned();
        let direcciones = tokio::net::lookup_host((self.host.as_str(), self.puerto))
            .await
            .map_err(|e| Falla::SinConexion(format!("{self}: {e}")))?;
        for direccion in direcciones {
            let intento = async {
                let tcp = TcpStream::connect(direccion).await?;
                tcp.set_nodelay(true)?;
                Ok::<_, io::Error>(match &self.tls {
                    None => Conexion::Plana(tcp),
                    Some((conector, nombre)) => Conexion::Tls(Box::new(conector.connect(nombre.clone(), tcp).await?)),
                })
            };
            match timeout(PLAZO_CONEXION, intento).await {
                Ok(Ok(conexion)) => return Ok(conexion),
                Ok(Err(e)) => ultimo = e.to_string(),
                Err(_) => ultimo = "tiempo de conexión agotado".to_owned(),
            }
        }
        Err(Falla::SinConexion(format!("{self}: {ultimo}")))
    }

    async fn pedir<B>(&self, peticion: Request<B>) -> Result<DelBackend, Falla>
    where
        B: Body<Data = Bytes, Error = std::convert::Infallible> + Send + Unpin + 'static,
    {
        match self.conectar().await? {
            Conexion::Plana(tcp) => intercambiar(tcp, peticion).await,
            Conexion::Tls(tls) => intercambiar(tls, peticion).await,
        }
    }

    fn peticion(&self, metodo: Method, ruta: &'static str) -> hyper::http::request::Builder {
        Request::builder()
            .method(metodo)
            .uri(ruta)
            .header(HOST, self.autoridad.clone())
            .header(USER_AGENT, AGENTE)
            .header(ACCEPT, "application/json")
            .header(CONNECTION, "close")
    }

    /// Reenvía los bytes exactos de una notificación con su firma. Ninguna
    /// cabecera de la petición original pasa al backend.
    pub async fn enviar(&self, ruta: Ruta, firma: &str, cuerpo: Bytes, plazo: Duration) -> Result<DelBackend, Falla> {
        let peticion = self
            .peticion(Method::POST, ruta.del_backend())
            .header(CONTENT_TYPE, "application/json")
            .header(firma::CABECERA, firma)
            .body(Full::new(cuerpo))
            .expect("cabeceras fijas y una firma en hexadecimal");
        timeout(plazo, self.pedir(peticion)).await.map_err(|_| Falla::Tiempo)?
    }

    /// ¿Contesta el backend a `GET /vivo`?
    pub async fn vivo(&self) -> bool {
        let peticion = self.peticion(Method::GET, "/vivo").body(Empty::new()).expect("cabeceras fijas");
        matches!(timeout(PLAZO_VIVO, self.pedir(peticion)).await, Ok(Ok(r)) if r.estado == StatusCode::OK)
    }
}

async fn intercambiar<S, B>(flujo: S, peticion: Request<B>) -> Result<DelBackend, Falla>
where
    S: AsyncRead + AsyncWrite + Send + Unpin + 'static,
    B: Body<Data = Bytes, Error = std::convert::Infallible> + Send + Unpin + 'static,
{
    let (mut emisor, conexion) = hyper::client::conn::http1::handshake(TokioIo::new(flujo))
        .await
        .map_err(|e| Falla::SinConexion(e.to_string()))?;
    let _conexion = AbortarAlSoltar(tokio::spawn(async move {
        // El error, si lo hay, lo ve quien espera la respuesta.
        let _ = conexion.await;
    }));
    let respuesta = emisor.send_request(peticion).await.map_err(|e| Falla::Incompleta(e.to_string()))?;
    let estado = respuesta.status();
    let reintentar_en = respuesta.headers().get(RETRY_AFTER).cloned();
    let cuerpo = Limited::new(respuesta.into_body(), MAX_RESPUESTA).collect().await.map_err(|e| {
        Falla::Incompleta(if e.is::<LengthLimitError>() {
            format!("más de {MAX_RESPUESTA} bytes")
        } else {
            e.to_string()
        })
    })?;
    Ok(DelBackend { estado, reintentar_en, cuerpo: cuerpo.to_bytes() })
}

/// La confirmación del backend.
#[derive(Deserialize)]
struct Acuse {
    mensaje: String,
    #[serde(default)]
    estado: Option<String>,
}

#[derive(Deserialize)]
struct SobreDeError {
    error: DetalleDeError,
}

#[derive(Deserialize)]
struct DetalleDeError {
    codigo: String,
}

/// Qué pasó con una notificación, para la bitácora.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Desenlace {
    /// El backend la aplicó (o ya la tenía).
    Aplicada(String),
    /// El backend la recibió y guardó, pero no la aplicó: alguien debe verla.
    Retenida(String),
    /// El backend la rechazó por su contenido.
    Rechazada(String),
    /// Una falla temporal del backend: STP debe reintentar.
    Reintentar(String),
    /// Un error de configuración entre el relay y el backend.
    MalConfigurado(&'static str),
}

/// Un código del backend (`FIRMA_INVALIDA`, `LIQUIDADA`...) para la bitácora:
/// solo constantes en mayúsculas, así que ningún otro texto suyo se registra.
fn constante(texto: Option<String>) -> String {
    texto
        .filter(|t| (1..=40).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_uppercase() || b == b'_'))
        .unwrap_or_else(|| "SIN_CODIGO".to_owned())
}

/// La respuesta para STP a partir de la del backend.
pub fn traducir(ruta: Ruta, r: DelBackend) -> (Respuesta, Desenlace) {
    let codigo = || constante(serde_json::from_slice::<SobreDeError>(&r.cuerpo).ok().map(|sobre| sobre.error.codigo));
    let mal = |motivo| (sin_servicio(), Desenlace::MalConfigurado(motivo));
    match r.estado {
        StatusCode::OK => match serde_json::from_slice::<Acuse>(&r.cuerpo) {
            Ok(acuse) if ruta.confirma(&acuse.mensaje) => {
                let retenida = matches!(acuse.estado.as_deref(), Some("CUARENTENA" | "EN_REVISION"));
                let estado = constante(acuse.estado.or_else(|| Some(acuse.mensaje.to_uppercase())));
                let desenlace = if retenida { Desenlace::Retenida(estado) } else { Desenlace::Aplicada(estado) };
                (respuesta::json(StatusCode::OK, r.cuerpo), desenlace)
            }
            _ => mal("contestó 200 sin confirmar la notificación: ¿STP_RELAY_BACKEND_URL es el backend?"),
        },
        StatusCode::UNAUTHORIZED => {
            mal("rechazó la firma: revisa que los dos usen el mismo SPEI_WEBHOOK_SECRETO y la hora de los relojes")
        }
        StatusCode::BAD_REQUEST | StatusCode::NOT_FOUND | StatusCode::CONFLICT | StatusCode::UNPROCESSABLE_ENTITY => {
            match codigo().as_str() {
                "SIN_CODIGO" => {
                    mal("rechazó la notificación sin su formato de error: ¿STP_RELAY_BACKEND_URL es el backend?")
                }
                "RUTA_INEXISTENTE" => mal("no tiene la ruta del webhook: ¿es otra versión del backend?"),
                codigo => (respuesta::json(r.estado, r.cuerpo.clone()), Desenlace::Rechazada(codigo.to_owned())),
            }
        }
        estado if estado == StatusCode::TOO_MANY_REQUESTS || estado.is_server_error() => {
            let codigo = codigo();
            // El cuerpo solo pasa si es el formato de error del backend.
            let mut salida = if codigo == "SIN_CODIGO" {
                respuesta::error(estado, "SERVICIO_NO_DISPONIBLE", "el servicio no está disponible; reintenta")
            } else {
                respuesta::json(estado, r.cuerpo)
            };
            if let Some(v) = r.reintentar_en.filter(|v| v.as_bytes().iter().all(u8::is_ascii_digit)) {
                salida.headers_mut().insert(RETRY_AFTER, v);
            }
            (salida, Desenlace::Reintentar(codigo))
        }
        _ => mal("contestó con un estado que un webhook nunca da: revisa STP_RELAY_BACKEND_URL"),
    }
}

#[cfg(test)]
mod pruebas {
    use super::*;

    fn del_backend(estado: u16, cuerpo: &str) -> DelBackend {
        DelBackend {
            estado: StatusCode::from_u16(estado).unwrap(),
            reintentar_en: None,
            cuerpo: Bytes::copy_from_slice(cuerpo.as_bytes()),
        }
    }

    async fn traduce(ruta: Ruta, estado: u16, cuerpo: &str) -> (u16, String, Desenlace) {
        let (r, desenlace) = traducir(ruta, del_backend(estado, cuerpo));
        let estado = r.status().as_u16();
        let cuerpo = r.into_body().collect().await.unwrap().to_bytes();
        (estado, String::from_utf8(cuerpo.to_vec()).unwrap(), desenlace)
    }

    #[tokio::test]
    async fn una_confirmacion_pasa_sin_cambios() {
        let casos = [
            (Ruta::Inbound, r#"{"mensaje":"confirmar"}"#, Desenlace::Aplicada("CONFIRMAR".into())),
            (Ruta::Inbound, r#"{"mensaje":"devolver","id":1}"#, Desenlace::Aplicada("DEVOLVER".into())),
            (
                Ruta::Inbound,
                r#"{"mensaje":"devolver","id":14,"estado":"CUARENTENA"}"#,
                Desenlace::Retenida("CUARENTENA".into()),
            ),
            (
                Ruta::Inbound,
                r#"{"mensaje":"confirmar","estado":"EN_REVISION","motivo":"POSIBLE_DUPLICADO"}"#,
                Desenlace::Retenida("EN_REVISION".into()),
            ),
            (
                Ruta::Estado,
                r#"{"mensaje":"recibido","estado":"LIQUIDADA","cambio":true}"#,
                Desenlace::Aplicada("LIQUIDADA".into()),
            ),
            (
                Ruta::Cep,
                r#"{"mensaje":"recibido","estado":"VERIFICADA","cambio":true}"#,
                Desenlace::Aplicada("VERIFICADA".into()),
            ),
        ];
        for (ruta, cuerpo, desenlace) in casos {
            assert_eq!(traduce(ruta, 200, cuerpo).await, (200, cuerpo.to_owned(), desenlace));
        }
    }

    #[tokio::test]
    async fn un_200_que_no_confirma_nunca_llega_a_stp() {
        for (ruta, cuerpo) in [
            (Ruta::Inbound, ""),
            (Ruta::Inbound, "OK"),
            (Ruta::Inbound, "<html></html>"),
            (Ruta::Inbound, "{}"),
            (Ruta::Inbound, r#"{"mensaje":"recibido"}"#),
            (Ruta::Estado, r#"{"mensaje":"confirmar"}"#),
            (Ruta::Cep, r#"{"mensaje":7}"#),
        ] {
            let (estado, texto, desenlace) = traduce(ruta, 200, cuerpo).await;
            assert_eq!(estado, 502, "{cuerpo}");
            assert!(texto.contains("SERVICIO_NO_DISPONIBLE") && matches!(desenlace, Desenlace::MalConfigurado(_)));
        }
        // Otros 2xx tampoco: el backend solo confirma con 200.
        for estado in [201, 202, 204, 206] {
            assert_eq!(traduce(Ruta::Inbound, estado, r#"{"mensaje":"confirmar"}"#).await.0, 502, "{estado}");
        }
    }

    #[tokio::test]
    async fn los_rechazos_del_backend_pasan() {
        for (estado, codigo) in
            [(400, "VALIDACION"), (404, "NO_ENCONTRADO"), (409, "CONFLICTO"), (422, "CEP_INCONSISTENTE")]
        {
            let cuerpo = format!(r#"{{"error":{{"codigo":"{codigo}","mensaje":"algo"}}}}"#);
            assert_eq!(
                traduce(Ruta::Estado, estado, &cuerpo).await,
                (estado, cuerpo.clone(), Desenlace::Rechazada(codigo.into()))
            );
        }
    }

    #[tokio::test]
    async fn los_errores_de_configuracion_son_502() {
        let error = |codigo: &str| format!(r#"{{"error":{{"codigo":"{codigo}","mensaje":"x"}}}}"#);
        for (estado, cuerpo) in [
            (401, error("FIRMA_INVALIDA")),
            (404, error("RUTA_INEXISTENTE")),
            (404, "<html>Not Found</html>".to_owned()),
            (400, String::new()),
            (301, String::new()),
            (308, String::new()),
            (403, error("PROHIBIDO")),
            (405, error("METODO_NO_PERMITIDO")),
            (408, error("TIEMPO_AGOTADO")),
            (413, error("CUERPO_DEMASIADO_GRANDE")),
            (415, error("TIPO_NO_SOPORTADO")),
        ] {
            let (salida, texto, desenlace) = traduce(Ruta::Estado, estado, &cuerpo).await;
            assert_eq!(salida, 502, "{estado}");
            assert!(texto.contains("SERVICIO_NO_DISPONIBLE") && matches!(desenlace, Desenlace::MalConfigurado(_)));
        }
    }

    #[tokio::test]
    async fn las_fallas_del_backend_conservan_su_estado() {
        for estado in [429, 500, 502, 503, 504] {
            let cuerpo = r#"{"error":{"codigo":"REINTENTAR","mensaje":"x"}}"#;
            assert_eq!(
                traduce(Ruta::Inbound, estado, cuerpo).await,
                (estado, cuerpo.to_owned(), Desenlace::Reintentar("REINTENTAR".into()))
            );
            // Una página de error de un intermediario no se copia.
            let (salida, texto, desenlace) = traduce(Ruta::Inbound, estado, "<html>nginx/1.2</html>").await;
            assert_eq!((salida, desenlace), (estado, Desenlace::Reintentar("SIN_CODIGO".into())));
            assert!(!texto.contains("nginx"), "{texto}");
        }
        for (valor, pasa) in [("7", true), ("Wed, 21 Oct 2026 07:28:00 GMT", false)] {
            let mut r = del_backend(429, r#"{"error":{"codigo":"REINTENTAR","mensaje":"x"}}"#);
            r.reintentar_en = Some(HeaderValue::from_static(valor));
            assert_eq!(traducir(Ruta::Inbound, r).0.headers().contains_key(RETRY_AFTER), pasa, "{valor}");
        }
    }

    #[test]
    fn solo_constantes_en_la_bitacora() {
        assert_eq!(constante(Some("FIRMA_INVALIDA".into())), "FIRMA_INVALIDA");
        for texto in ["", "PEPE PEREZ", "646180157000000004", "PEGJ800101AB1", "ñ", &"A".repeat(41)] {
            assert_eq!(constante(Some(texto.to_owned())), "SIN_CODIGO", "{texto}");
        }
        assert_eq!(constante(None), "SIN_CODIGO");
    }
}
