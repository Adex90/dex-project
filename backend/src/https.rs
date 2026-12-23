//! Cliente HTTPS saliente: el participante liquidador (STP), el proveedor de
//! correo transaccional y el oráculo de precios.
//!
//! hyper (HTTP/1.1, una conexión por petición con `Connection: close`) sobre
//! tokio-rustls: TLS 1.2 o 1.3 con ring (ni OpenSSL ni aws-lc), las raíces de
//! confianza públicas de Mozilla (webpki-roots, dentro del binario: la imagen
//! distroless no trae almacén de certificados) y, para STP, certificado de
//! cliente (mTLS). Solo `https://`: otra URL se rechaza al configurar, no en la
//! primera petición.
//!
//! Los errores dicen si la petición pudo llegar al servidor, que es lo que el
//! despachador SPEI necesita para no pagar dos veces:
//! - [`ErrorHttps::NoEnviada`]: falló antes de escribir un byte de la petición
//!   (nombre, conexión TCP, TLS, o hyper la devolvió sin enviarla); repetirla
//!   no duplica nada;
//! - [`ErrorHttps::Tiempo`] y [`ErrorHttps::Comunicacion`]: la petición pudo
//!   llegar; el resultado es desconocido.
//!
//! Nada de esto escribe en la bitácora el cuerpo de una petición o de una
//! respuesta (el de un correo lleva el enlace de restablecimiento) ni el valor
//! de una cabecera: el `Debug` de [`Peticion`] y [`Respuesta`] solo dice el
//! destino, los nombres de las cabeceras y los tamaños.
//!
//! [`Transporte`] es la frontera que las pruebas sustituyen
//! ([`TransporteEnMemoria`]).

use std::{
    fmt,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
    time::Duration,
};

use anyhow::{bail, Context};
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    header::{HeaderName, HeaderValue, CONNECTION, CONTENT_TYPE, HOST, USER_AGENT},
    Method, Request, Uri,
};
use hyper_util::rt::TokioIo;
use rustls::{
    pki_types::{CertificateDer, PrivateKeyDer, ServerName},
    ClientConfig, RootCertStore,
};
use tokio::net::TcpStream;
use tokio_rustls::{client::TlsStream, TlsConnector};
use zeroize::Zeroizing;

pub type FuturoHttps<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Lo que este cliente se presenta como (`User-Agent`).
pub const AGENTE: &str = concat!("synthetic-capital/", env!("CARGO_PKG_VERSION"));

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Metodo {
    Get,
    Post,
    Put,
}

impl Metodo {
    fn hyper(self) -> Method {
        match self {
            Metodo::Get => Method::GET,
            Metodo::Post => Method::POST,
            Metodo::Put => Method::PUT,
        }
    }
}

/// La llave de un servicio HTTPS (`Authorization: Bearer`): el proveedor de
/// correo y el relevo del oráculo de precios. Su `Debug` no la muestra.
#[derive(Clone)]
pub struct LlaveApi(Arc<Zeroizing<String>>);

impl fmt::Debug for LlaveApi {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("LlaveApi(<oculta>)")
    }
}

impl LlaveApi {
    /// De 20 a 1024 caracteres ASCII visibles (va en una cabecera HTTP), con
    /// variedad, y no un valor de ejemplo. `variable` nombra la configuración
    /// en los errores, que nunca repiten el valor.
    pub fn nueva(variable: &str, valor: &str) -> anyhow::Result<Self> {
        let valor = valor.trim();
        if !(20..=1024).contains(&valor.len()) || !valor.bytes().all(|b| b.is_ascii_graphic()) {
            bail!(
                "{variable} debe tener de 20 a 1024 caracteres ASCII visibles, sin espacios (la llave del proveedor)"
            );
        }
        let minusculas = valor.to_ascii_lowercase();
        if ["change-me", "changeme", "cambiame", "example", "xxxxxxxx"].iter().any(|p| minusculas.contains(p)) {
            bail!("{variable} parece un valor de ejemplo: usa la llave que emite el proveedor");
        }
        if valor.bytes().collect::<std::collections::HashSet<_>>().len() < 10 {
            bail!("{variable} tiene muy poca variedad de caracteres para ser una llave del proveedor");
        }
        Ok(Self(Arc::new(Zeroizing::new(valor.to_owned()))))
    }

    /// El valor de la cabecera `Authorization`.
    pub fn portador(&self) -> String {
        format!("Bearer {}", self.0.as_str())
    }
}

/// La base `https://host[:puerto][/ruta]` de un servicio, validada al configurar.
#[derive(Clone, PartialEq, Eq)]
pub struct UrlHttps {
    /// Sin corchetes, también una IPv6.
    host: String,
    puerto: u16,
    /// Sin `/` final; vacía para la raíz.
    ruta: String,
}

impl UrlHttps {
    /// `variable` nombra la configuración en los errores.
    pub fn nueva(variable: &str, texto: &str) -> anyhow::Result<Self> {
        let texto = texto.trim();
        let uri: Uri = texto.parse().map_err(|e| anyhow::anyhow!("{variable}: URL inválida ({e})"))?;
        if uri.scheme_str() != Some("https") {
            bail!("{variable} debe ser una URL https:// (es {texto:?})");
        }
        let autoridad = uri.authority().with_context(|| format!("{variable}: la URL no tiene servidor"))?;
        if autoridad.as_str().contains('@') {
            bail!("{variable}: la URL no admite usuario ni contraseña");
        }
        if uri.query().is_some() {
            bail!("{variable}: la URL no admite parámetros (?...)");
        }
        let host = autoridad.host().trim_start_matches('[').trim_end_matches(']').to_owned();
        if host.is_empty() {
            bail!("{variable}: la URL no tiene servidor");
        }
        ServerName::try_from(host.clone()).map_err(|e| anyhow::anyhow!("{variable}: servidor inválido ({e})"))?;
        Ok(Self {
            host,
            puerto: autoridad.port_u16().unwrap_or(443),
            ruta: uri.path().trim_end_matches('/').to_owned(),
        })
    }

    pub fn host(&self) -> &str {
        &self.host
    }

    /// El recurso `recurso` (que empieza con `/`) de este servicio.
    pub fn destino(&self, recurso: &str) -> Destino {
        Destino { host: self.host.clone(), puerto: self.puerto, ruta: format!("{}{recurso}", self.ruta) }
    }
}

/// `host` o `host:puerto`, con corchetes si es IPv6.
fn autoridad(host: &str, puerto: u16) -> String {
    let host = if host.contains(':') { format!("[{host}]") } else { host.to_owned() };
    if puerto == 443 {
        host
    } else {
        format!("{host}:{puerto}")
    }
}

impl fmt::Display for UrlHttps {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "https://{}{}", autoridad(&self.host, self.puerto), self.ruta)
    }
}

impl fmt::Debug for UrlHttps {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}

/// Servidor y ruta de una petición.
#[derive(Clone, PartialEq, Eq)]
pub struct Destino {
    pub host: String,
    pub puerto: u16,
    /// Ruta absoluta (empieza con `/`).
    pub ruta: String,
}

impl fmt::Display for Destino {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "https://{}{}", autoridad(&self.host, self.puerto), self.ruta)
    }
}

impl fmt::Debug for Destino {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}

/// Una petición. `Host`, `User-Agent` y `Connection` los pone el cliente.
#[derive(Clone)]
pub struct Peticion {
    pub metodo: Metodo,
    pub destino: Destino,
    /// Nombre en minúsculas y valor. El valor nunca sale en el `Debug`.
    pub cabeceras: Vec<(&'static str, String)>,
    pub cuerpo: Vec<u8>,
}

impl Peticion {
    /// Cuerpo JSON (`Content-Type: application/json`).
    pub fn json(metodo: Metodo, destino: Destino, cuerpo: Vec<u8>) -> Self {
        Self {
            metodo,
            destino,
            cabeceras: vec![("content-type", "application/json".into()), ("accept", "application/json".into())],
            cuerpo,
        }
    }

    /// Una lectura (`GET`) que acepta JSON, sin cuerpo.
    pub fn get(destino: Destino) -> Self {
        Self {
            metodo: Metodo::Get,
            destino,
            cabeceras: vec![("accept", "application/json".into())],
            cuerpo: Vec::new(),
        }
    }

    /// Agrega una cabecera.
    pub fn con_cabecera(mut self, nombre: &'static str, valor: String) -> Self {
        self.cabeceras.push((nombre, valor));
        self
    }

    /// El valor de una cabecera (pruebas).
    pub fn cabecera(&self, nombre: &str) -> Option<&str> {
        self.cabeceras.iter().find(|(n, _)| n.eq_ignore_ascii_case(nombre)).map(|(_, v)| v.as_str())
    }
}

impl fmt::Debug for Peticion {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Peticion")
            .field("metodo", &self.metodo)
            .field("destino", &self.destino)
            .field("cabeceras", &self.cabeceras.iter().map(|(n, _)| *n).collect::<Vec<_>>())
            .field("cuerpo_bytes", &self.cuerpo.len())
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct Respuesta {
    pub estado: u16,
    pub cuerpo: Vec<u8>,
}

impl Respuesta {
    /// Una respuesta JSON (pruebas y transportes en memoria).
    pub fn json(estado: u16, cuerpo: &serde_json::Value) -> Self {
        Self { estado, cuerpo: serde_json::to_vec(cuerpo).expect("JSON serializable") }
    }

    pub fn exitosa(&self) -> bool {
        (200..300).contains(&self.estado)
    }
}

impl fmt::Debug for Respuesta {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Respuesta").field("estado", &self.estado).field("cuerpo_bytes", &self.cuerpo.len()).finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ErrorHttps {
    /// Nada llegó al servidor: repetir la petición no duplica nada.
    #[error("la petición no se envió: {0}")]
    NoEnviada(String),
    /// Se agotó el tiempo con la petición ya en camino: resultado desconocido.
    #[error("tiempo de espera agotado")]
    Tiempo,
    /// La conexión falló con la petición ya en camino, o la respuesta no se
    /// pudo leer: resultado desconocido.
    #[error("error de comunicación: {0}")]
    Comunicacion(String),
}

/// Envía una petición y devuelve la respuesta (cualquier estado HTTP).
pub trait Transporte: Send + Sync {
    fn enviar(&self, peticion: Peticion) -> FuturoHttps<'_, Result<Respuesta, ErrorHttps>>;
}

/// Tiempos y tamaños máximos de una petición.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limites {
    /// Para resolver el nombre, conectar y negociar TLS.
    pub conexion: Duration,
    /// Para toda la petición, conexión incluida.
    pub total: Duration,
    /// Tamaño máximo del cuerpo de la respuesta.
    pub max_respuesta: usize,
}

impl Default for Limites {
    fn default() -> Self {
        Self { conexion: Duration::from_secs(5), total: Duration::from_secs(15), max_respuesta: 1024 * 1024 }
    }
}

/// Certificado de cliente (mTLS): la cadena, empezando por el del cliente, y su llave.
pub struct IdentidadTls {
    pub cadena: Vec<CertificateDer<'static>>,
    pub llave: PrivateKeyDer<'static>,
}

impl fmt::Debug for IdentidadTls {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("IdentidadTls").field("certificados", &self.cadena.len()).field("llave", &"<oculta>").finish()
    }
}

/// Las raíces de confianza públicas de Mozilla.
pub fn raices_publicas() -> RootCertStore {
    RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() }
}

/// Certificados de un PEM, en orden (al menos uno).
pub fn certificados_pem(variable: &str, pem: &str) -> anyhow::Result<Vec<CertificateDer<'static>>> {
    use rustls::pki_types::pem::PemObject;
    let certificados = CertificateDer::pem_slice_iter(pem.as_bytes())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| anyhow::anyhow!("{variable}: PEM inválido ({e})"))?;
    if certificados.is_empty() {
        bail!("{variable} no contiene ningún certificado PEM (-----BEGIN CERTIFICATE-----)");
    }
    Ok(certificados)
}

/// Cliente HTTPS real (hyper + rustls).
pub struct ClienteHttps {
    tls: TlsConnector,
    limites: Limites,
}

impl fmt::Debug for ClienteHttps {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ClienteHttps").field("limites", &self.limites).finish_non_exhaustive()
    }
}

impl ClienteHttps {
    /// Con las raíces públicas de Mozilla y, si se da, certificado de cliente.
    pub fn nuevo(identidad: Option<IdentidadTls>, limites: Limites) -> anyhow::Result<Self> {
        Self::con_raices(raices_publicas(), identidad, limites)
    }

    /// Con otras raíces de confianza (pruebas: una CA propia). Falla si el
    /// certificado de cliente no corresponde a su llave.
    pub fn con_raices(
        raices: RootCertStore,
        identidad: Option<IdentidadTls>,
        limites: Limites,
    ) -> anyhow::Result<Self> {
        if limites.conexion.is_zero() || limites.conexion >= limites.total || limites.max_respuesta == 0 {
            bail!("límites HTTPS inválidos: la conexión debe tardar menos que la petición completa");
        }
        // `ring` se conserva a propósito por ahora (rustls la marca obsoleta por no traer algoritmos
        // poscuánticos); la migración poscuántica se sigue aparte.
        #[allow(deprecated)]
        let proveedor = Arc::new(rustls::crypto::ring::default_provider());
        let base = ClientConfig::builder_with_provider(proveedor)
            .with_safe_default_protocol_versions()
            .context("TLS: versiones de protocolo")?
            .with_root_certificates(raices);
        let mut tls = match identidad {
            None => base.with_no_client_auth(),
            Some(IdentidadTls { cadena, llave }) => base
                .with_client_auth_cert(cadena, llave)
                .context("el certificado de cliente no corresponde a la llave privada, o la llave no se admite")?,
        };
        tls.alpn_protocols = vec![b"http/1.1".to_vec()];
        Ok(Self { tls: TlsConnector::from(Arc::new(tls)), limites })
    }

    async fn conectar(&self, d: &Destino) -> Result<TlsStream<TcpStream>, ErrorHttps> {
        let no_enviada = |e: &dyn fmt::Display| ErrorHttps::NoEnviada(format!("{d}: {e}"));
        let tcp = TcpStream::connect((d.host.as_str(), d.puerto)).await.map_err(|e| no_enviada(&e))?;
        let _ = tcp.set_nodelay(true);
        let nombre = ServerName::try_from(d.host.clone()).map_err(|e| no_enviada(&e))?;
        self.tls.connect(nombre, tcp).await.map_err(|e| no_enviada(&e))
    }

    async fn intercambiar(&self, tls: TlsStream<TcpStream>, p: Peticion) -> Result<Respuesta, ErrorHttps> {
        let destino = p.destino.to_string();
        let no_enviada = |e: &dyn fmt::Display| ErrorHttps::NoEnviada(format!("{destino}: {e}"));
        let peticion = construir(p).map_err(|e| no_enviada(&e))?;
        let (mut emisor, conexion) =
            hyper::client::conn::http1::handshake(TokioIo::new(tls)).await.map_err(|e| no_enviada(&e))?;
        // La conexión avanza en su propia tarea, que muere con esta petición.
        let _conexion = AbortarAlSoltar(tokio::spawn(async move {
            if let Err(e) = conexion.await {
                tracing::debug!(target: "https", error = %e, "conexión HTTPS cerrada con error");
            }
        }));
        emisor.ready().await.map_err(|e| no_enviada(&e))?;
        let respuesta = match emisor.try_send_request(peticion).await {
            Ok(r) => r,
            // hyper devolvió la petición: no se escribió en la conexión.
            Err(e) if e.message().is_some() => return Err(no_enviada(e.error())),
            Err(e) => return Err(ErrorHttps::Comunicacion(format!("{destino}: {}", e.into_error()))),
        };
        let estado = respuesta.status().as_u16();
        let cuerpo = Limited::new(respuesta.into_body(), self.limites.max_respuesta).collect().await.map_err(|e| {
            if e.is::<http_body_util::LengthLimitError>() {
                ErrorHttps::Comunicacion(format!("{destino}: respuesta mayor que {} bytes", self.limites.max_respuesta))
            } else {
                ErrorHttps::Comunicacion(format!("{destino}: {e}"))
            }
        })?;
        Ok(Respuesta { estado, cuerpo: cuerpo.to_bytes().to_vec() })
    }
}

/// La petición de hyper: ruta relativa, `Host` explícito (la API de conexión
/// de hyper no lo agrega) y sin keep-alive.
fn construir(p: Peticion) -> Result<Request<Full<Bytes>>, String> {
    let mut r = Request::builder()
        .method(p.metodo.hyper())
        .uri(p.destino.ruta.as_str())
        .header(HOST, autoridad(&p.destino.host, p.destino.puerto))
        .header(USER_AGENT, AGENTE)
        .header(CONNECTION, "close");
    for (nombre, valor) in &p.cabeceras {
        let nombre = HeaderName::from_static(nombre);
        if nombre == HOST || nombre == CONNECTION || nombre == USER_AGENT {
            continue;
        }
        let mut valor = HeaderValue::from_str(valor).map_err(|_| format!("valor inválido en la cabecera {nombre}"))?;
        valor.set_sensitive(nombre != CONTENT_TYPE && nombre.as_str() != "accept");
        r = r.header(nombre, valor);
    }
    r.body(Full::new(Bytes::from(p.cuerpo))).map_err(|e| e.to_string())
}

/// Aborta la tarea al soltarse (la conexión no sobrevive a su petición).
struct AbortarAlSoltar(tokio::task::JoinHandle<()>);

impl Drop for AbortarAlSoltar {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl Transporte for ClienteHttps {
    fn enviar(&self, p: Peticion) -> FuturoHttps<'_, Result<Respuesta, ErrorHttps>> {
        Box::pin(async move {
            let inicio = tokio::time::Instant::now();
            let tls = tokio::time::timeout(self.limites.conexion, self.conectar(&p.destino))
                .await
                .map_err(|_| ErrorHttps::NoEnviada(format!("{}: tiempo de conexión agotado", p.destino)))??;
            let restante = self.limites.total.saturating_sub(inicio.elapsed());
            tokio::time::timeout(restante, self.intercambiar(tls, p)).await.map_err(|_| ErrorHttps::Tiempo)?
        })
    }
}

type Responder = Box<dyn Fn(&Peticion) -> Result<Respuesta, ErrorHttps> + Send + Sync>;

/// Transporte en memoria (pruebas): responde con una función y guarda cada
/// petición recibida.
pub struct TransporteEnMemoria {
    responder: Responder,
    recibidas: Mutex<Vec<Peticion>>,
}

impl TransporteEnMemoria {
    pub fn nuevo(responder: impl Fn(&Peticion) -> Result<Respuesta, ErrorHttps> + Send + Sync + 'static) -> Self {
        Self { responder: Box::new(responder), recibidas: Mutex::new(Vec::new()) }
    }

    /// Las peticiones recibidas, en orden.
    pub fn recibidas(&self) -> Vec<Peticion> {
        self.recibidas.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

impl Transporte for TransporteEnMemoria {
    fn enviar(&self, peticion: Peticion) -> FuturoHttps<'_, Result<Respuesta, ErrorHttps>> {
        let respuesta = (self.responder)(&peticion);
        self.recibidas.lock().unwrap_or_else(|e| e.into_inner()).push(peticion);
        Box::pin(async move { respuesta })
    }
}

#[cfg(test)]
mod pruebas {
    use super::*;

    #[test]
    fn solo_urls_https_sin_credenciales_ni_parametros() {
        let u = UrlHttps::nueva("X", " https://prod.stpmex.com/ ").unwrap();
        assert_eq!(u.to_string(), "https://prod.stpmex.com");
        assert_eq!(
            u.destino("/speiws/rest/ordenPago/registra").to_string(),
            "https://prod.stpmex.com/speiws/rest/ordenPago/registra"
        );
        let u = UrlHttps::nueva("X", "https://demo.stpmex.com:7024/base").unwrap();
        assert_eq!(u.destino("/a").to_string(), "https://demo.stpmex.com:7024/base/a");
        assert_eq!(u.destino("/a").puerto, 7024);
        let u = UrlHttps::nueva("X", "https://[::1]:8443").unwrap();
        assert_eq!((u.host(), u.to_string().as_str()), ("::1", "https://[::1]:8443"));
        for mala in [
            "http://prod.stpmex.com",
            "prod.stpmex.com",
            "https://usuario:clave@x.com",
            "https://x.com/?a=1",
            "ftp://x",
        ] {
            let e = UrlHttps::nueva("STP_URL_BASE", mala).unwrap_err().to_string();
            assert!(e.contains("STP_URL_BASE"), "{mala}: {e}");
        }
    }

    #[test]
    fn el_debug_no_muestra_cabeceras_ni_cuerpos() {
        let p = Peticion::json(
            Metodo::Post,
            UrlHttps::nueva("X", "https://correo.example.net").unwrap().destino("/v1/send"),
            br#"{"enlace":"https://app.example.mx/#token=secreto"}"#.to_vec(),
        )
        .con_cabecera("authorization", "Bearer llave-secreta".into());
        let texto = format!("{p:?}");
        assert!(texto.contains("authorization") && texto.contains("https://correo.example.net/v1/send"), "{texto}");
        assert!(!texto.contains("llave-secreta") && !texto.contains("token=secreto"), "{texto}");
        assert_eq!(p.cabecera("Authorization"), Some("Bearer llave-secreta"));
        let r = Respuesta { estado: 200, cuerpo: b"secreto".to_vec() };
        assert!(!format!("{r:?}").contains("secreto") && r.exitosa());
    }

    #[test]
    fn la_peticion_de_hyper_lleva_host_y_cierra_la_conexion() {
        let destino =
            UrlHttps::nueva("X", "https://demo.stpmex.com:7024").unwrap().destino("/speiws/rest/ordenPago/registra");
        let p = Peticion::json(Metodo::Put, destino, b"{}".to_vec())
            .con_cabecera("authorization", "Bearer x".into())
            .con_cabecera("connection", "keep-alive".into());
        let r = construir(p).unwrap();
        assert_eq!(r.method(), Method::PUT);
        assert_eq!(r.uri(), "/speiws/rest/ordenPago/registra");
        assert_eq!(r.headers()[HOST], "demo.stpmex.com:7024");
        assert_eq!(r.headers()[USER_AGENT], AGENTE);
        assert_eq!(r.headers().get_all(CONNECTION).iter().collect::<Vec<_>>(), ["close"]);
        assert!(r.headers()["authorization"].is_sensitive());
        assert!(!r.headers()[CONTENT_TYPE].is_sensitive() && !r.headers()["accept"].is_sensitive());
        // Un valor inválido no arma la petición: nada sale.
        let mala = Peticion::json(Metodo::Post, UrlHttps::nueva("X", "https://x.mx").unwrap().destino("/"), Vec::new())
            .con_cabecera("authorization", "a\nb".into());
        assert!(construir(mala).is_err());
    }

    #[test]
    fn los_limites_y_los_certificados_se_validan_al_configurar() {
        assert!(ClienteHttps::nuevo(None, Limites { conexion: Duration::from_secs(20), ..Limites::default() }).is_err());
        assert!(ClienteHttps::nuevo(None, Limites { conexion: Duration::ZERO, ..Limites::default() }).is_err());
        assert!(ClienteHttps::nuevo(None, Limites { max_respuesta: 0, ..Limites::default() }).is_err());
        assert!(ClienteHttps::nuevo(None, Limites::default()).is_ok());
        assert!(raices_publicas().len() > 100, "las raíces de Mozilla van dentro del binario");
        let e = certificados_pem("STP_CERTIFICADO_PEM", "no es un PEM").unwrap_err().to_string();
        assert!(e.contains("STP_CERTIFICADO_PEM"), "{e}");
    }

    #[tokio::test]
    async fn el_transporte_en_memoria_guarda_lo_recibido() {
        let t = TransporteEnMemoria::nuevo(|p| match p.metodo {
            Metodo::Post => Ok(Respuesta::json(201, &serde_json::json!({ "ok": true }))),
            Metodo::Put | Metodo::Get => Err(ErrorHttps::NoEnviada("sin conexión".into())),
        });
        let destino = UrlHttps::nueva("X", "https://x.mx").unwrap().destino("/a");
        let r = t.enviar(Peticion::json(Metodo::Post, destino.clone(), b"1".to_vec())).await.unwrap();
        assert_eq!(r.estado, 201);
        assert!(matches!(
            t.enviar(Peticion::json(Metodo::Put, destino, b"2".to_vec())).await,
            Err(ErrorHttps::NoEnviada(_))
        ));
        let recibidas = t.recibidas();
        assert_eq!(recibidas.iter().map(|p| p.cuerpo.clone()).collect::<Vec<_>>(), [b"1".to_vec(), b"2".to_vec()]);
    }
}
