//! El cliente HTTPS (`src/https.rs`) contra un servidor TLS local con la PKI
//! de prueba (`tests/fixtures/stp`): el certificado de cliente de STP (mTLS)
//! desde su llave PKCS#8 cifrada, como en producción, y la clasificación de
//! las fallas que decide si una orden SPEI pudo registrarse: sin conexión, sin
//! TLS o con un servidor que no es de confianza, "no enviada" (reintentar no
//! duplica nada); sin respuesta a tiempo o con una respuesta enorme, el
//! resultado es desconocido. Y la pasarela STP de punta a punta contra un STP
//! simulado que verifica la firma RSA de cada orden y de cada consulta con su
//! propia reconstrucción de la cadena original.

use std::{
    collections::HashMap,
    convert::Infallible,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};

use base64::Engine;
use bytes::Bytes;
use chrono::NaiveDate;
use http_body_util::{BodyExt, Full};
use hyper::{body::Incoming, server::conn::http1, service::service_fn, Request, Response};
use hyper_util::rt::TokioIo;
use rust_decimal::Decimal;
use rustls::{
    pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer},
    server::WebPkiClientVerifier,
    RootCertStore, ServerConfig,
};
use serde_json::{json, value::RawValue, Value};
use synthetic_capital::{
    https::{
        ClienteHttps, ErrorHttps, IdentidadTls, Limites, Metodo, Peticion, Respuesta, Transporte, UrlHttps, AGENTE,
    },
    spei::{
        hoy_cdmx,
        pasarela::{ConsultaOrden, ErrorPasarela, EstadoProveedor, OrdenPasarela, Pasarela, Registro},
        stp::{ConfigStp, CredencialesStp, PasarelaStp, CAMPOS_ORDEN, CAUSA_RECHAZO},
    },
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};
use tokio_rustls::TlsAcceptor;

const CA: &[u8] = include_bytes!("fixtures/stp/ca.der");
const SERVIDOR: &[u8] = include_bytes!("fixtures/stp/servidor.der");
const SERVIDOR_LLAVE: &[u8] = include_bytes!("fixtures/stp/servidor-llave.der");
const STP_LLAVE: &[u8] = include_bytes!("fixtures/stp/stp-llave-aes.der");
const STP_CERTIFICADO: &[u8] = include_bytes!("fixtures/stp/stp-certificado.der");
/// La contraseña (pública) de las llaves de prueba.
const CLAVE: &str = "12345678";
const RESPUESTA: &[u8] = br#"{"resultado":{"id":4242}}"#;
const REGISTRA: &str = "/speiws/rest/ordenPago/registra";
const CONSULTA: &str = "/efws/API/consultaOrden";

/// PEM armado en memoria: el repositorio no guarda llaves en PEM.
fn pem(etiqueta: &str, der: &[u8]) -> String {
    let b64 = base64::engine::general_purpose::STANDARD.encode(der);
    let lineas: Vec<&str> = b64.as_bytes().chunks(64).map(|c| std::str::from_utf8(c).unwrap()).collect();
    format!("-----BEGIN {etiqueta}-----\n{}\n-----END {etiqueta}-----\n", lineas.join("\n"))
}

fn credenciales_stp() -> CredencialesStp {
    let llave = pem(&format!("ENCRYPTED {}", "PRIVATE KEY"), STP_LLAVE);
    CredencialesStp::cargar(&llave, CLAVE, &pem("CERTIFICATE", STP_CERTIFICADO)).unwrap()
}

/// El certificado de cliente de STP, desde su llave cifrada (como en producción).
fn identidad_stp() -> IdentidadTls {
    credenciales_stp().identidad_tls()
}

fn raices() -> RootCertStore {
    let mut raices = RootCertStore::empty();
    raices.add(CertificateDer::from(CA.to_vec())).unwrap();
    raices
}

/// Cliente HTTPS que confía en la CA de prueba.
fn cliente(identidad: Option<IdentidadTls>, limites: Limites) -> ClienteHttps {
    ClienteHttps::con_raices(raices(), identidad, limites).unwrap()
}

fn url(puerto: u16) -> UrlHttps {
    UrlHttps::nueva("URL_DE_PRUEBA", &format!("https://127.0.0.1:{puerto}")).unwrap()
}

// -----------------------------------------------------------------------------
// Servidor HTTPS local
// -----------------------------------------------------------------------------

/// Una petición que llegó al servidor (después del TLS).
#[derive(Debug, Clone)]
struct Recibida {
    metodo: String,
    ruta: String,
    /// Nombres en minúsculas.
    cabeceras: HashMap<String, String>,
    cuerpo: Vec<u8>,
    /// El certificado de cliente (DER) del mTLS, si lo hubo.
    certificado_cliente: Option<Vec<u8>>,
}

/// Cómo contesta el servidor.
#[derive(Debug, Clone, Copy)]
enum Modo {
    Responder,
    /// Recibe la petición y nunca contesta.
    Callar,
    /// Contesta 64 KiB.
    Enorme,
}

/// Qué contesta el servidor a una petición recibida.
enum Contestacion {
    Json(u16, Vec<u8>),
    Callar,
}

type Manejador = Arc<dyn Fn(&Recibida) -> Contestacion + Send + Sync>;

impl Modo {
    fn manejador(self) -> Manejador {
        Arc::new(move |_: &Recibida| match self {
            Modo::Responder => Contestacion::Json(201, RESPUESTA.to_vec()),
            Modo::Callar => Contestacion::Callar,
            Modo::Enorme => Contestacion::Json(200, vec![b'x'; 64 * 1024]),
        })
    }
}

struct Servidor {
    direccion: SocketAddr,
    recibidas: Arc<Mutex<Vec<Recibida>>>,
    tarea: tokio::task::JoinHandle<()>,
}

impl Servidor {
    fn url(&self) -> UrlHttps {
        url(self.direccion.port())
    }

    fn recibidas(&self) -> Vec<Recibida> {
        self.recibidas.lock().unwrap().clone()
    }
}

impl Drop for Servidor {
    fn drop(&mut self) {
        self.tarea.abort();
    }
}

fn respuesta(estado: u16, cuerpo: Vec<u8>) -> Response<Full<Bytes>> {
    Response::builder()
        .status(estado)
        .header("content-type", "application/json")
        .body(Full::new(Bytes::from(cuerpo)))
        .unwrap()
}

/// Servidor HTTPS en 127.0.0.1 con el certificado de la CA de prueba; con
/// `exigir_certificado`, solo atiende a un cliente con un certificado de esa
/// CA (como STP).
async fn servidor(exigir_certificado: bool, modo: Modo) -> Servidor {
    servidor_con(exigir_certificado, modo.manejador()).await
}

async fn servidor_con(exigir_certificado: bool, manejador: Manejador) -> Servidor {
    // `ring` se conserva a propósito por ahora (rustls la marca obsoleta por no traer algoritmos
    // poscuánticos); la migración poscuántica se sigue aparte.
    #[allow(deprecated)]
    let proveedor = Arc::new(rustls::crypto::ring::default_provider());
    let base = ServerConfig::builder_with_provider(proveedor.clone()).with_safe_default_protocol_versions().unwrap();
    let base = if exigir_certificado {
        base.with_client_cert_verifier(
            WebPkiClientVerifier::builder_with_provider(Arc::new(raices()), proveedor).build().unwrap(),
        )
    } else {
        base.with_no_client_auth()
    };
    let mut tls = base
        .with_single_cert(
            vec![CertificateDer::from(SERVIDOR.to_vec())],
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(SERVIDOR_LLAVE.to_vec())),
        )
        .unwrap();
    tls.alpn_protocols = vec![b"http/1.1".to_vec()];
    let aceptador = TlsAcceptor::from(Arc::new(tls));
    let escucha = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let direccion = escucha.local_addr().unwrap();
    let recibidas = Arc::new(Mutex::new(Vec::new()));
    let r = recibidas.clone();
    let tarea = tokio::spawn(async move {
        loop {
            let Ok((tcp, _)) = escucha.accept().await else { continue };
            let (aceptador, r, manejador) = (aceptador.clone(), r.clone(), manejador.clone());
            tokio::spawn(async move {
                // Sin el certificado de cliente que exige, el TLS falla aquí y
                // la petición nunca llega a HTTP.
                let Ok(tls) = aceptador.accept(tcp).await else { return };
                let certificado =
                    tls.get_ref().1.peer_certificates().and_then(|c| c.first()).map(|c| c.as_ref().to_vec());
                let servicio = service_fn(move |req: Request<Incoming>| {
                    let (r, certificado, manejador) = (r.clone(), certificado.clone(), manejador.clone());
                    async move {
                        let metodo = req.method().to_string();
                        let ruta = req.uri().path().to_owned();
                        let cabeceras = req
                            .headers()
                            .iter()
                            .map(|(n, v)| (n.as_str().to_owned(), v.to_str().unwrap_or_default().to_owned()))
                            .collect();
                        let cuerpo = req.into_body().collect().await.map(|c| c.to_bytes().to_vec()).unwrap_or_default();
                        let recibida = Recibida { metodo, ruta, cabeceras, cuerpo, certificado_cliente: certificado };
                        let contestacion = manejador(&recibida);
                        r.lock().unwrap().push(recibida);
                        Ok::<_, Infallible>(match contestacion {
                            Contestacion::Json(estado, cuerpo) => respuesta(estado, cuerpo),
                            Contestacion::Callar => {
                                tokio::time::sleep(Duration::from_secs(30)).await;
                                respuesta(504, Vec::new())
                            }
                        })
                    }
                });
                let _ = http1::Builder::new().serve_connection(TokioIo::new(tls), servicio).await;
            });
        }
    });
    Servidor { direccion, recibidas, tarea }
}

fn peticion(s: &Servidor) -> Peticion {
    Peticion::json(Metodo::Put, s.url().destino(REGISTRA), br#"{"monto":1.20}"#.to_vec())
}

// -----------------------------------------------------------------------------
// El cliente HTTPS
// -----------------------------------------------------------------------------

/// mTLS con la llave cifrada de STP: el servidor recibe la petición con el
/// certificado de cliente, `Host`, `User-Agent`, `Connection: close` y las
/// cabeceras propias; el cliente recibe la respuesta tal cual.
#[tokio::test]
async fn mtls_con_la_llave_cifrada_y_el_certificado_de_stp() {
    let s = servidor(true, Modo::Responder).await;
    let c = cliente(Some(identidad_stp()), Limites::default());
    let r = c.enviar(peticion(&s).con_cabecera("authorization", "Bearer de-prueba".into())).await.unwrap();
    assert_eq!(r, Respuesta { estado: 201, cuerpo: RESPUESTA.to_vec() });

    let recibidas = s.recibidas();
    assert_eq!(recibidas.len(), 1);
    let p = &recibidas[0];
    assert_eq!((p.metodo.as_str(), p.ruta.as_str(), p.cuerpo.as_slice()), ("PUT", REGISTRA, &br#"{"monto":1.20}"#[..]));
    assert_eq!(p.certificado_cliente.as_deref(), Some(STP_CERTIFICADO), "el certificado de STP");
    let cabecera = |n: &str| p.cabeceras.get(n).map(String::as_str);
    let host = format!("127.0.0.1:{}", s.direccion.port());
    assert_eq!(cabecera("host"), Some(host.as_str()));
    assert_eq!(cabecera("user-agent"), Some(AGENTE));
    assert_eq!(cabecera("connection"), Some("close"));
    assert_eq!(cabecera("content-type"), Some("application/json"));
    assert_eq!(cabecera("authorization"), Some("Bearer de-prueba"));

    // Una URL base con ruta: el recurso va debajo; cada petición, su conexión.
    let con_ruta =
        UrlHttps::nueva("URL_DE_PRUEBA", &format!("https://localhost:{}/speiws/", s.direccion.port())).unwrap();
    let r = c.enviar(Peticion::json(Metodo::Post, con_ruta.destino("/rest/x"), b"{}".to_vec())).await.unwrap();
    assert_eq!(r.estado, 201);
    let p = &s.recibidas()[1];
    assert_eq!((p.metodo.as_str(), p.ruta.as_str()), ("POST", "/speiws/rest/x"));
    assert_eq!(p.cabeceras.get("host").map(String::as_str), Some(format!("localhost:{}", s.direccion.port()).as_str()));
}

/// Un servidor que exige certificado de cliente no atiende a quien no lo trae:
/// el cliente ve un error, nunca una respuesta, y la petición no llega a HTTP.
#[tokio::test]
async fn sin_certificado_de_cliente_el_servidor_no_atiende() {
    let s = servidor(true, Modo::Responder).await;
    let r = cliente(None, Limites::default()).enviar(peticion(&s)).await;
    // Con TLS 1.3 el cliente termina su parte antes de que el servidor lo
    // rechace, así que no puede saber si la petición salió.
    assert!(matches!(r, Err(ErrorHttps::NoEnviada(_) | ErrorHttps::Comunicacion(_))), "{r:?}");
    assert!(s.recibidas().is_empty());
}

/// Un servidor cuyo certificado no es de una CA de confianza no recibe nada:
/// el cliente corta durante el TLS, antes de enviar la petición.
#[tokio::test]
async fn un_servidor_que_no_es_de_confianza_no_recibe_nada() {
    let s = servidor(false, Modo::Responder).await;
    // Las raíces públicas de Mozilla no incluyen la CA de prueba.
    let publico = ClienteHttps::nuevo(Some(identidad_stp()), Limites::default()).unwrap();
    let r = publico.enviar(peticion(&s)).await;
    assert!(matches!(&r, Err(ErrorHttps::NoEnviada(e)) if e.contains("127.0.0.1")), "{r:?}");
    assert!(s.recibidas().is_empty());

    // Con la CA de prueba, el mismo servidor sí atiende.
    assert_eq!(cliente(None, Limites::default()).enviar(peticion(&s)).await.unwrap().estado, 201);
    assert_eq!(s.recibidas().len(), 1);
}

/// Sin conexión (nadie escucha) o sin TLS (el puerto habla HTTP en claro), la
/// petición no se envió: reintentar no duplica nada. Al puerto en claro solo
/// le llega el saludo TLS, nunca la petición.
#[tokio::test]
async fn sin_conexion_o_sin_tls_la_peticion_no_se_envio() {
    let c = cliente(Some(identidad_stp()), Limites::default());

    let libre = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let puerto = libre.local_addr().unwrap().port();
    drop(libre);
    let r = c.enviar(Peticion::json(Metodo::Put, url(puerto).destino(REGISTRA), b"{}".to_vec())).await;
    assert!(matches!(r, Err(ErrorHttps::NoEnviada(_))), "{r:?}");

    let claro = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let puerto = claro.local_addr().unwrap().port();
    let leido = tokio::spawn(async move {
        let (mut tcp, _) = claro.accept().await.unwrap();
        let mut leido = vec![0; 16 * 1024];
        let n = tcp.read(&mut leido).await.unwrap_or(0);
        let _ = tcp.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}").await;
        leido.truncate(n);
        leido
    });
    let cuerpo = br#"{"orden":"no debe viajar en claro"}"#.to_vec();
    let r = c.enviar(Peticion::json(Metodo::Put, url(puerto).destino(REGISTRA), cuerpo)).await;
    assert!(matches!(r, Err(ErrorHttps::NoEnviada(_))), "{r:?}");
    let leido = leido.await.unwrap();
    assert_eq!(leido.first(), Some(&0x16), "solo el saludo TLS (un registro handshake)");
    let texto = String::from_utf8_lossy(&leido);
    assert!(!texto.contains("PUT") && !texto.contains("en claro"), "la petición no salió");
}

/// Sin respuesta a tiempo, el resultado es desconocido: la petición llegó.
#[tokio::test]
async fn sin_respuesta_a_tiempo_el_resultado_es_desconocido() {
    let s = servidor(true, Modo::Callar).await;
    let limites = Limites { conexion: Duration::from_secs(2), total: Duration::from_secs(3), max_respuesta: 1024 };
    let r = cliente(Some(identidad_stp()), limites).enviar(peticion(&s)).await;
    assert_eq!(r, Err(ErrorHttps::Tiempo));
    assert_eq!(s.recibidas().len(), 1, "llegó: reintentarla podría duplicarla");
}

/// Una respuesta mayor que el máximo no se lee: resultado desconocido (la
/// petición llegó).
#[tokio::test]
async fn una_respuesta_enorme_no_se_lee() {
    let s = servidor(true, Modo::Enorme).await;
    let limites = Limites { max_respuesta: 16 * 1024, ..Limites::default() };
    let r = cliente(Some(identidad_stp()), limites).enviar(peticion(&s)).await;
    assert!(matches!(&r, Err(ErrorHttps::Comunicacion(e)) if e.contains("mayor que 16384 bytes")), "{r:?}");
    assert_eq!(s.recibidas().len(), 1);
}

// -----------------------------------------------------------------------------
// La pasarela STP de punta a punta
// -----------------------------------------------------------------------------

/// Un STP simulado: como el real, reconstruye la cadena original con los
/// valores que recibe (los 34 campos de `CAMPOS_ORDEN`, el monto con su texto
/// exacto) y verifica la firma RSA-SHA256 con la llave pública de la empresa.
/// Sin firma válida, registraOrden contesta "Error validando la firma" (id 0,
/// como el SDK de STP lo reconoce); consultaOrden, un estado distinto de 0
/// (aquí 2: el número es del simulador, no de STP). Una consulta sin fecha (el
/// día en curso) no encuentra la orden: es de una fecha anterior.
fn stp_simulado(llave_publica: Vec<u8>) -> Manejador {
    Arc::new(move |p: &Recibida| {
        let campos: HashMap<String, Box<RawValue>> = serde_json::from_slice(&p.cuerpo).unwrap();
        let texto = |campo: &str| -> String {
            match campos.get(campo) {
                None => String::new(),
                Some(v) => serde_json::from_str::<String>(v.get()).unwrap_or_else(|_| v.get().to_owned()),
            }
        };
        let firma = base64::engine::general_purpose::STANDARD.decode(texto("firma")).unwrap_or_default();
        let firmada = |cadena: &str| {
            ring::signature::UnparsedPublicKey::new(&ring::signature::RSA_PKCS1_2048_8192_SHA256, &llave_publica)
                .verify(cadena.as_bytes(), &firma)
                .is_ok()
        };
        let cuerpo = match (p.metodo.as_str(), p.ruta.as_str()) {
            ("PUT", REGISTRA) => {
                let cadena = format!("||{}||", CAMPOS_ORDEN.iter().map(|c| texto(c)).collect::<Vec<_>>().join("|"));
                if firmada(&cadena) {
                    json!({ "resultado": { "id": 4242 } })
                } else {
                    json!({ "resultado": { "id": 0, "descripcionError": "Error validando la firma" } })
                }
            }
            ("POST", CONSULTA) => {
                let fecha = texto("fechaOperacion");
                let cadena =
                    format!("||{}|{}|{}|{fecha}||", texto("empresa"), texto("claveRastreo"), texto("tipoOrden"));
                if !firmada(&cadena) {
                    json!({ "estado": 2, "mensaje": "Error validando la firma" })
                } else if fecha.is_empty() {
                    json!({ "estado": 6, "mensaje": "No se encontraron datos relacionados" })
                } else {
                    json!({ "estado": 0, "mensaje": "Datos consultados correctamente", "respuesta": {
                        "claveRastreo": texto("claveRastreo"), "estado": "LQ",
                        "fechaOperacion": fecha.parse::<u32>().unwrap() } })
                }
            }
            _ => return Contestacion::Json(404, b"{}".to_vec()),
        };
        Contestacion::Json(200, serde_json::to_vec(&cuerpo).unwrap())
    })
}

fn orden_stp() -> OrdenPasarela {
    OrdenPasarela {
        clave_rastreo: "SC20261013000000000042".into(),
        fecha_solicitud: NaiveDate::from_ymd_opt(2026, 10, 13).unwrap(),
        monto: Decimal::new(150_050, 2),
        ordenante_nombre: "ANA PRUEBA SINTETICA".into(),
        ordenante_clabe: "646180157000000017".into(),
        ordenante_rfc_curp: Some("PUAN800101AB1".into()),
        banco_receptor: "072".into(),
        beneficiario_clabe: "072180005757575715".into(),
        beneficiario_nombre: "ANA PRUEBA SINTETICA".into(),
        beneficiario_rfc_curp: None,
        concepto: "RETIRO A CUENTA PROPIA".into(),
        referencia_numerica: 42,
    }
}

fn pasarela_stp(credenciales: &Arc<CredencialesStp>, s: &Servidor) -> PasarelaStp {
    let cfg = ConfigStp {
        url_base: s.url(),
        url_consulta: s.url(),
        empresa: "TAMIZI".into(),
        credenciales: credenciales.clone(),
    };
    let transporte = Arc::new(cliente(Some(credenciales.identidad_tls()), Limites::default()));
    PasarelaStp::con_transporte(&cfg, transporte)
}

/// `PasarelaStp` sobre el cliente HTTPS real (mTLS con la llave cifrada):
/// registra una orden que el STP simulado acepta tras verificar su firma con
/// su propia reconstrucción de la cadena original, y la consulta (el día en
/// curso no la tiene; la fecha de la orden, sí: liquidada).
#[tokio::test]
async fn la_pasarela_stp_de_punta_a_punta() {
    let credenciales = Arc::new(credenciales_stp());
    let s = servidor_con(true, stp_simulado(credenciales.llave_publica().to_vec())).await;
    let stp = pasarela_stp(&credenciales, &s);
    assert_eq!((stp.nombre(), stp.operativa()), ("stp", true));

    let orden = orden_stp();
    assert_eq!(stp.registrar(&orden).await.unwrap(), Registro::Aceptada { id: "4242".into(), fecha_operacion: None });
    let consulta = ConsultaOrden {
        clave_rastreo: orden.clave_rastreo.clone(),
        id_proveedor: Some("4242".into()),
        fechas_candidatas: vec![hoy_cdmx(), orden.fecha_solicitud],
    };
    assert_eq!(
        stp.consultar(&consulta).await.unwrap(),
        EstadoProveedor::Liquidada { fecha_operacion: Some(orden.fecha_solicitud) }
    );

    let recibidas = s.recibidas();
    assert_eq!(recibidas.len(), 3, "registro, consulta del día en curso y de la fecha de la orden");
    assert!(recibidas.iter().all(|p| p.certificado_cliente.as_deref() == Some(STP_CERTIFICADO)), "mTLS");
    let registro: Value = serde_json::from_slice(&recibidas[0].cuerpo).unwrap();
    assert_eq!((recibidas[0].metodo.as_str(), recibidas[0].ruta.as_str()), ("PUT", REGISTRA));
    assert_eq!(
        (&registro["empresa"], &registro["institucionContraparte"], &registro["institucionOperante"]),
        (&json!("TAMIZI"), &json!("40072"), &json!(90646))
    );
    assert_eq!(
        (&registro["rfcCurpBeneficiario"], &registro["claveRastreo"]),
        (&json!("ND"), &json!(orden.clave_rastreo))
    );
    assert!(String::from_utf8_lossy(&recibidas[0].cuerpo).contains(r#""monto":1500.50"#), "el monto con 2 decimales");
    let hoy: Value = serde_json::from_slice(&recibidas[1].cuerpo).unwrap();
    assert_eq!((recibidas[1].metodo.as_str(), recibidas[1].ruta.as_str()), ("POST", CONSULTA));
    assert_eq!((&hoy["tipoOrden"], hoy.get("fechaOperacion")), (&json!("E"), None), "el día en curso va sin fecha");
    let anterior: Value = serde_json::from_slice(&recibidas[2].cuerpo).unwrap();
    assert_eq!((&anterior["tipoOrden"], &anterior["fechaOperacion"]), (&json!("E"), &json!("20261013")));
}

/// Si STP no valida la firma (otra llave registrada), la orden se rechaza en
/// su primer intento sin salir, con un motivo neutro; la consulta no se puede
/// interpretar y queda como resultado desconocido (se reintenta).
#[tokio::test]
async fn sin_firma_valida_stp_no_registra_nada() {
    let credenciales = Arc::new(credenciales_stp());
    let mut otra_llave = credenciales.llave_publica().to_vec();
    let medio = otra_llave.len() / 2;
    otra_llave[medio] ^= 0x01;
    let s = servidor_con(true, stp_simulado(otra_llave)).await;
    let stp = pasarela_stp(&credenciales, &s);

    match stp.registrar(&orden_stp()).await.unwrap() {
        Registro::Rechazada { causa, motivo } => {
            assert_eq!(causa, CAUSA_RECHAZO);
            assert!(motivo.contains("firma") && motivo.ends_with("(código 0)"), "{motivo}");
        }
        otro => panic!("debía rechazarse: {otro:?}"),
    }
    let consulta =
        ConsultaOrden { clave_rastreo: orden_stp().clave_rastreo, id_proveedor: None, fechas_candidatas: vec![] };
    let r = stp.consultar(&consulta).await;
    assert!(matches!(&r, Err(ErrorPasarela::Transitorio(e)) if e.contains("estado 2")), "{r:?}");
    assert_eq!(s.recibidas().len(), 2);
}

// -----------------------------------------------------------------------------
// El oráculo de precios (0037)
// -----------------------------------------------------------------------------

/// El relevo de precios por HTTPS: GET a su recurso con la llave, sin cuerpo;
/// la observación vuelve validada. Un relevo en mantenimiento no publica nada.
#[tokio::test]
async fn el_oraculo_de_precios_por_https() {
    use synthetic_capital::{
        https::LlaveApi,
        oraculo::{ConfigOraculo, ErrorOraculo, OraculoPreciosHttp},
    };
    let observado = chrono::Utc::now() - chrono::Duration::seconds(1);
    let cuerpo = serde_json::to_vec(&json!({
        "source": "relevo-tls",
        "observed_at": observado.to_rfc3339(),
        "quotes": { "XAU/USD": "2650.1250", "USD/MXN": "18.4512", "XAU/MXN": "48897.79" },
    }))
    .unwrap();
    let s = servidor_con(
        false,
        Arc::new(move |r: &Recibida| {
            if r.ruta == "/v1/actual" {
                Contestacion::Json(200, cuerpo.clone())
            } else {
                Contestacion::Json(503, br#"{"error":"mantenimiento"}"#.to_vec())
            }
        }),
    )
    .await;
    let config = |recurso: &str| ConfigOraculo {
        url: UrlHttps::nueva("ORACULO_PRECIOS_URL", &format!("https://127.0.0.1:{}{recurso}", s.direccion.port()))
            .unwrap(),
        llave_api: LlaveApi::nueva("ORACULO_PRECIOS_API_KEY", "llave-de-pruebas-oraculo-Q8w3Ej5rT1yU7iO2").unwrap(),
        max_antiguedad_seg: 120,
    };
    let o = OraculoPreciosHttp::con_transporte(&config("/v1/actual"), Arc::new(cliente(None, Limites::default())));
    let observacion = o.observar().await.unwrap();
    assert_eq!(observacion.fuente, "relevo-tls");
    assert_eq!(observacion.xau_mxn, "48897.79".parse::<Decimal>().unwrap());
    let r = &s.recibidas()[0];
    assert_eq!((r.metodo.as_str(), r.ruta.as_str()), ("GET", "/v1/actual"));
    assert_eq!(
        r.cabeceras.get("authorization").map(String::as_str),
        Some("Bearer llave-de-pruebas-oraculo-Q8w3Ej5rT1yU7iO2")
    );
    assert_eq!(r.cabeceras.get("accept").map(String::as_str), Some("application/json"));
    assert_eq!(r.cabeceras.get("user-agent").map(String::as_str), Some(AGENTE));
    assert!(r.cuerpo.is_empty());
    let mantenimiento =
        OraculoPreciosHttp::con_transporte(&config("/v1/otro"), Arc::new(cliente(None, Limites::default())));
    assert_eq!(mantenimiento.observar().await.unwrap_err(), ErrorOraculo::Estado(503));
}
