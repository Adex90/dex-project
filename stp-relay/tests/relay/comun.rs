//! STP y el backend simulados, y el relay dentro de la prueba.

use std::{
    net::{IpAddr, SocketAddr},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use base64::Engine;
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::{body::Incoming, server::conn::http1, service::service_fn, HeaderMap, Request, Response};
use hyper_util::rt::TokioIo;
use stp_relay::{
    config::Config,
    servidor::{self, Escuchas},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpSocket},
    sync::oneshot,
};
use tokio_rustls::TlsAcceptor;

/// La firma del backend, el código de producción tal cual.
#[path = "../../../backend/src/spei/firma.rs"]
pub mod firma_backend;

pub const SECRETO: &str = "k3Vq9ZbT7rLw2XnYc8Hs5MdPf4JgAe6U-relay-pruebas";
/// STP, un proxy de confianza y un extraño: tres direcciones del loopback.
pub const STP: &str = "127.0.0.1";
pub const PROXY: &str = "127.0.0.2";
pub const EXTRANO: &str = "127.0.0.3";

pub const ABONO: &str = r#"{"id":2456305,"fechaOperacion":20261221,"institucionOrdenante":40012,"institucionBeneficiaria":90646,"claveRastreo":"MBAN01002612210000000001","monto":1500.10,"nombreOrdenante":"JOSE PEÑA LOPEZ","tipoCuentaOrdenante":40,"cuentaOrdenante":"012180001234567895","rfcCurpOrdenante":"PELJ800101AB1","cuentaBeneficiario":"999180000000000014","conceptoPago":"Renta de diciembre","referenciaNumerica":1234567,"tipoPago":1}"#;

pub fn ahora() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() as i64
}

/// PEM armado en memoria: el repositorio no guarda llaves en PEM.
pub fn pem(etiqueta: &str, der: &[u8]) -> String {
    let b64 = base64::engine::general_purpose::STANDARD.encode(der);
    let lineas: Vec<&str> = b64.as_bytes().chunks(64).map(|c| std::str::from_utf8(c).unwrap()).collect();
    format!("-----BEGIN {etiqueta}-----\n{}\n-----END {etiqueta}-----\n", lineas.join("\n"))
}

pub fn pem_certificado(der: &[u8]) -> String {
    pem("CERTIFICATE", der)
}

pub fn pem_llave(der: &[u8]) -> String {
    pem(&["PRIVATE", "KEY"].join(" "), der)
}

// -----------------------------------------------------------------------------
// El backend simulado
// -----------------------------------------------------------------------------

/// Una petición que llegó al backend.
#[derive(Debug, Clone)]
pub struct Recibida {
    pub metodo: String,
    pub ruta: String,
    pub cabeceras: HeaderMap,
    pub cuerpo: Vec<u8>,
}

impl Recibida {
    pub fn cabecera(&self, nombre: &str) -> &str {
        self.cabeceras.get(nombre).unwrap_or_else(|| panic!("falta {nombre}")).to_str().unwrap()
    }
}

/// Cómo contesta el backend.
#[derive(Debug, Clone)]
pub enum Modo {
    /// Como el real: 401 si la firma no es válida, y su confirmación si lo es.
    Normal,
    /// Siempre lo mismo: estado, cabeceras y cuerpo.
    Fijo(u16, Vec<(&'static str, &'static str)>, String),
    /// Como `Normal`, después de esperar.
    Lento(Duration),
    /// Recibe la petición y nunca contesta.
    Callado,
    /// Recibe la petición y corta la conexión.
    Corta,
    /// Contesta más de lo que el relay acepta.
    Enorme,
}

pub struct Backend {
    pub direccion: SocketAddr,
    visto: Arc<Visto>,
}

#[derive(Default)]
struct Visto {
    recibidas: Mutex<Vec<Recibida>>,
    /// Las que terminó de procesar. Como en el backend real, si el relay corta
    /// la conexión antes, hyper abandona la petición y no cuenta.
    terminadas: AtomicUsize,
}

impl Backend {
    pub async fn iniciar(modo: Modo) -> Self {
        Self::con_tls(modo, None).await
    }

    pub async fn con_tls(modo: Modo, tls: Option<TlsAcceptor>) -> Self {
        let escucha = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let direccion = escucha.local_addr().unwrap();
        let visto = Arc::new(Visto::default());
        let (copia, modo) = (Arc::clone(&visto), Arc::new(modo));
        tokio::spawn(async move {
            loop {
                let (socket, _) = escucha.accept().await.unwrap();
                let (visto, modo, tls) = (Arc::clone(&copia), Arc::clone(&modo), tls.clone());
                tokio::spawn(async move {
                    match tls {
                        None => atender(socket, visto, modo).await,
                        Some(tls) => {
                            if let Ok(flujo) = tls.accept(socket).await {
                                atender(flujo, visto, modo).await;
                            }
                        }
                    }
                });
            }
        });
        Self { direccion, visto }
    }

    pub fn url(&self) -> String {
        format!("http://{}", self.direccion)
    }

    pub fn recibidas(&self) -> Vec<Recibida> {
        self.visto.recibidas.lock().unwrap().clone()
    }

    pub fn terminadas(&self) -> usize {
        self.visto.terminadas.load(Ordering::SeqCst)
    }

    /// Espera a que lleguen `n` peticiones.
    pub async fn esperar(&self, n: usize) -> Vec<Recibida> {
        for _ in 0..200 {
            if self.recibidas().len() >= n {
                return self.recibidas();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("llegaron {} peticiones de {n}", self.recibidas().len());
    }
}

async fn atender<S>(flujo: S, visto: Arc<Visto>, modo: Arc<Modo>)
where
    S: AsyncRead + AsyncWrite + Unpin + 'static,
{
    let servicio = service_fn(move |peticion: Request<Incoming>| {
        let (visto, modo) = (Arc::clone(&visto), Arc::clone(&modo));
        async move {
            let (partes, cuerpo) = peticion.into_parts();
            let r = Recibida {
                metodo: partes.method.to_string(),
                ruta: partes.uri.to_string(),
                cabeceras: partes.headers,
                cuerpo: cuerpo.collect().await.map(|c| c.to_bytes().to_vec()).unwrap_or_default(),
            };
            visto.recibidas.lock().unwrap().push(r.clone());
            let respuesta = contestar(&r, &modo).await;
            visto.terminadas.fetch_add(1, Ordering::SeqCst);
            respuesta
        }
    });
    let _ = http1::Builder::new().serve_connection(TokioIo::new(flujo), servicio).await;
}

async fn contestar(r: &Recibida, modo: &Modo) -> Result<Response<Full<Bytes>>, &'static str> {
    match modo {
        Modo::Normal => Ok(como_el_real(r)),
        Modo::Fijo(estado, cabeceras, cuerpo) => {
            let mut respuesta = Response::builder().status(*estado).header("content-type", "application/json");
            for (nombre, valor) in cabeceras {
                respuesta = respuesta.header(*nombre, *valor);
            }
            Ok(respuesta.body(Full::new(Bytes::from(cuerpo.clone()))).unwrap())
        }
        Modo::Lento(espera) => {
            tokio::time::sleep(*espera).await;
            Ok(como_el_real(r))
        }
        Modo::Callado => std::future::pending().await,
        Modo::Corta => Err("conexión cortada"),
        Modo::Enorme => Ok(Response::new(Full::new(Bytes::from(vec![b' '; 128 * 1024])))),
    }
}

fn como_el_real(r: &Recibida) -> Response<Full<Bytes>> {
    let json = |estado: u16, cuerpo: String| {
        Response::builder()
            .status(estado)
            .header("content-type", "application/json")
            .body(Full::new(Bytes::from(cuerpo)))
            .unwrap()
    };
    let error =
        |estado, codigo: &str| json(estado, format!(r#"{{"error":{{"codigo":"{codigo}","mensaje":"del backend"}}}}"#));
    if r.ruta == "/vivo" {
        return json(200, r#"{"estado":"ok"}"#.into());
    }
    if r.metodo != "POST" {
        return error(405, "METODO_NO_PERMITIDO");
    }
    let firma = r.cabeceras.get(firma_backend::CABECERA).map(|v| v.to_str().unwrap());
    if firma_backend::verificar(&[SECRETO.as_bytes()], firma, &r.cuerpo, ahora(), 300).is_err() {
        return error(401, "FIRMA_INVALIDA");
    }
    match r.ruta.as_str() {
        "/api/v1/spei/webhook/inbound" => json(200, r#"{"mensaje":"confirmar"}"#.into()),
        "/api/v1/spei/webhook/estado" | "/api/v1/spei/webhook/cep" => {
            json(200, r#"{"mensaje":"recibido","estado":"LIQUIDADA","cambio":true}"#.into())
        }
        _ => error(404, "RUTA_INEXISTENTE"),
    }
}

// -----------------------------------------------------------------------------
// El relay
// -----------------------------------------------------------------------------

pub struct Relay {
    pub direccion: SocketAddr,
    pub salud: SocketAddr,
    apagar: Option<oneshot::Sender<()>>,
    tarea: tokio::task::JoinHandle<()>,
}

impl Relay {
    /// Un relay que admite a [`STP`] y confía en [`PROXY`], con los cambios de `pares`.
    pub async fn iniciar(backend: &str, pares: &[(&str, &str)]) -> Self {
        Self::con_config(backend, pares, |_| {}).await
    }

    pub async fn con_config(backend: &str, pares: &[(&str, &str)], ajustar: impl FnOnce(&mut Config)) -> Self {
        let mut variables = std::collections::HashMap::from([
            ("STP_RELAY_ALLOWED_CIDRS", STP),
            ("STP_RELAY_TRUSTED_PROXY_CIDRS", PROXY),
            ("STP_RELAY_BACKEND_URL", backend),
            ("SPEI_WEBHOOK_SECRETO", SECRETO),
        ]);
        variables.extend(pares.iter().copied());
        let mut config = Config::leer(&|n| variables.get(n).map(|v| (*v).to_owned())).unwrap();
        ajustar(&mut config);
        let escuchas = Escuchas {
            notificaciones: TcpListener::bind("127.0.0.1:0").await.unwrap(),
            salud: TcpListener::bind("127.0.0.1:0").await.unwrap(),
        };
        let direccion = escuchas.notificaciones.local_addr().unwrap();
        let salud = escuchas.salud.local_addr().unwrap();
        let (apagar, apagado) = oneshot::channel();
        let tarea = tokio::spawn(servidor::servir(escuchas, config, async move {
            let _ = apagado.await;
        }));
        Self { direccion, salud, apagar: Some(apagar), tarea }
    }

    /// La señal de apagado (SIGTERM).
    pub fn apagar(&mut self) {
        self.apagar.take().unwrap().send(()).unwrap();
    }

    pub async fn terminado(self) {
        self.tarea.await.unwrap();
    }
}

// -----------------------------------------------------------------------------
// STP
// -----------------------------------------------------------------------------

/// Lo que STP recibe.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Contestacion {
    pub estado: u16,
    pub cabeceras: String,
    pub cuerpo: String,
}

impl Contestacion {
    pub fn cabecera(&self, nombre: &str) -> Option<&str> {
        self.cabeceras.lines().find_map(|l| {
            let (n, v) = l.split_once(':')?;
            n.eq_ignore_ascii_case(nombre).then(|| v.trim())
        })
    }

    pub fn codigo(&self) -> String {
        let v: serde_json::Value = serde_json::from_str(&self.cuerpo).unwrap_or_default();
        v["error"]["codigo"].as_str().unwrap_or_default().to_owned()
    }
}

/// Una petición HTTP/1.1 escrita a mano, con `Connection: close`.
pub fn peticion(metodo: &str, ruta: &str, cabeceras: &[(&str, &str)], cuerpo: &[u8]) -> Vec<u8> {
    let mut texto = format!("{metodo} {ruta} HTTP/1.1\r\nHost: relay\r\nConnection: close\r\n");
    for (nombre, valor) in cabeceras {
        texto.push_str(&format!("{nombre}: {valor}\r\n"));
    }
    if !cuerpo.is_empty() {
        texto.push_str(&format!("Content-Length: {}\r\n", cuerpo.len()));
    }
    texto.push_str("\r\n");
    [texto.as_bytes(), cuerpo].concat()
}

/// La notificación de STP: `POST` con `Content-Type: application/json`.
pub fn notificacion(ruta: &str, cuerpo: &[u8]) -> Vec<u8> {
    peticion("POST", &format!("/stp/webhook/{ruta}"), &[("Content-Type", "application/json")], cuerpo)
}

/// Conecta desde una dirección del loopback.
pub async fn conectar(desde: &str, a: SocketAddr) -> std::io::Result<tokio::net::TcpStream> {
    let socket = TcpSocket::new_v4()?;
    socket.bind(SocketAddr::new(desde.parse::<IpAddr>().unwrap(), 0))?;
    socket.connect(a).await
}

/// Manda bytes y lee la respuesta hasta que se cierre la conexión. `None`: el
/// relay cerró sin contestar.
pub async fn conversar<S: AsyncRead + AsyncWrite + Unpin>(mut flujo: S, bytes: &[u8]) -> Option<Contestacion> {
    let _ = flujo.write_all(bytes).await;
    let _ = flujo.flush().await;
    let mut leido = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(20), flujo.read_to_end(&mut leido)).await.expect("sin respuesta");
    let corte = leido.windows(4).position(|v| v == b"\r\n\r\n")?;
    let cabeza = String::from_utf8(leido[..corte].to_vec()).unwrap();
    let estado = cabeza.split(' ').nth(1).unwrap().parse().unwrap();
    let cuerpo = String::from_utf8(leido[corte + 4..].to_vec()).unwrap();
    Some(Contestacion { estado, cabeceras: cabeza, cuerpo })
}

/// Una petición de `desde` y su respuesta.
pub async fn enviar(desde: &str, relay: &Relay, bytes: &[u8]) -> Contestacion {
    let socket = conectar(desde, relay.direccion).await.unwrap();
    conversar(socket, bytes).await.expect("el relay cerró sin contestar")
}

/// La notificación tal cual, desde la dirección de STP.
pub async fn notificar(relay: &Relay, ruta: &str, cuerpo: &[u8]) -> Contestacion {
    enviar(STP, relay, &notificacion(ruta, cuerpo)).await
}

// -----------------------------------------------------------------------------
// Los ejemplos que comparten el relay y el backend
// -----------------------------------------------------------------------------

/// `tests/fixtures/notificaciones.json`.
#[derive(Debug, serde::Deserialize)]
pub struct Ejemplo {
    pub nombre: String,
    pub ruta: String,
    /// El JSON exacto que manda STP, con las marcas `@...@` por sustituir.
    pub cuerpo: String,
    /// El campo que no cumple el contrato; vacío si lo cumple.
    #[serde(default)]
    pub discrepancia: String,
    /// Lo que contesta el backend real (`backend/tests/relay_stp.rs`).
    pub http: u16,
    pub respuesta: serde_json::Value,
}

/// Los ejemplos con las marcas sustituidas por valores fijos.
pub fn ejemplos() -> Vec<Ejemplo> {
    let texto = include_str!("../fixtures/notificaciones.json");
    let mut ejemplos: Vec<Ejemplo> = serde_json::from_str(texto).unwrap();
    for e in &mut ejemplos {
        for (marca, valor) in [
            ("@HOY@", "20261221"),
            ("@CLABE@", "999180000000000014"),
            ("@CLABE_AJENA@", "646180157000000004"),
            ("@TITULAR@", "ANA PRUEBA SINTETICA"),
            ("@ORDEN@", "SC2612210000000001"),
            ("@CENTAVO@", "SC2612210000000002"),
            ("@CLABE_CENTAVO@", "012180001234567895"),
        ] {
            e.cuerpo = e.cuerpo.replace(marca, valor);
        }
        assert!(!e.cuerpo.contains('@'), "{}: marca sin sustituir", e.nombre);
    }
    ejemplos
}
