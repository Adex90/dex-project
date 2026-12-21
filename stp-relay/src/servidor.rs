//! El servidor que recibe a STP.
//!
//! Cada petición pasa, en este orden, por: la dirección de la conexión (antes
//! de leer un byte), el TLS o mTLS si termina aquí, el origen, el límite de
//! peticiones, la ruta, el método, el tipo de contenido y el tamaño. Lo que
//! sobrevive se firma y se reenvía ([`crate::reenvio`]).
//!
//! La bitácora de una notificación dice la ruta, el estado de STP si es del
//! catálogo, la respuesta y cuánto tardó. Nunca el cuerpo, la firma, una
//! cabecera ni los parámetros de la URL.

use std::{
    convert::Infallible,
    future::Future,
    net::{IpAddr, SocketAddr},
    num::NonZeroU32,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use bytes::Bytes;
use governor::{
    clock::{Clock, DefaultClock},
    DefaultDirectRateLimiter, Quota, RateLimiter,
};
use http_body_util::{BodyExt, LengthLimitError, Limited};
use hyper::{
    body::{Body, Incoming},
    header::{HeaderValue, ALLOW, CONTENT_ENCODING, CONTENT_TYPE, RETRY_AFTER},
    server::conn::http1,
    service::service_fn,
    HeaderMap, Method, Request, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpListener,
    sync::{watch, Semaphore},
    time::timeout,
};
use tokio_rustls::TlsAcceptor;

use crate::{
    config::Config,
    contrato::{self, Ruta},
    firma::{self, Firmante},
    redes::Origenes,
    reenvio::{self, Desenlace, Destino},
    respuesta::{self, Respuesta},
};

/// El tope del cuerpo de una notificación (una real ocupa menos de 2 KiB).
pub const MAX_CUERPO: usize = 64 * 1024;
/// Para negociar el TLS.
const PLAZO_TLS: Duration = Duration::from_secs(10);
/// El búfer de lectura, que también acota la línea de petición y las cabeceras.
const MAX_BUFER: usize = 16 * 1024;
/// Al apagar se espera lo que puede tardar una notificación en camino, y esto.
const MARGEN_APAGADO: Duration = Duration::from_secs(3);

/// Los avisos que cualquiera puede provocar (una conexión de un extraño, un
/// certificado que no es): 10 seguidos y después 10 por minuto. El siguiente
/// dice cuántos se omitieron, para que nadie llene la bitácora.
struct Avisos {
    limite: DefaultDirectRateLimiter,
    omitidos: AtomicU64,
}

impl Avisos {
    fn nuevos() -> Self {
        let diez = NonZeroU32::new(10).expect("10 no es 0");
        Self { limite: RateLimiter::direct(Quota::per_minute(diez)), omitidos: AtomicU64::new(0) }
    }

    /// `Some(omitidos)` si toca escribir este aviso.
    fn toca(&self) -> Option<u64> {
        if self.limite.check().is_ok() {
            return Some(self.omitidos.swap(0, Ordering::Relaxed));
        }
        self.omitidos.fetch_add(1, Ordering::Relaxed);
        None
    }
}

struct Relay {
    origenes: Origenes,
    firmante: Firmante,
    destino: Destino,
    plazo_cuerpo: Duration,
    plazo_backend: Duration,
    limite: DefaultDirectRateLimiter,
    /// Notificaciones en camino al backend.
    en_camino: Arc<Semaphore>,
    avisos: Avisos,
}

/// Los dos puertos: las notificaciones y, solo en el loopback, la salud.
pub struct Escuchas {
    pub notificaciones: TcpListener,
    pub salud: TcpListener,
}

/// Atiende hasta que `apagado` termine. Entonces deja de aceptar, espera las
/// notificaciones en camino (como máximo lo que el backend puede tardar) y
/// vuelve.
pub async fn servir(escuchas: Escuchas, config: Config, apagado: impl Future<Output = ()>) {
    let Escuchas { notificaciones: escucha, salud } = escuchas;
    let maximo = config.limites.conexiones;
    let cupo = Arc::new(Semaphore::new(maximo));
    let aceptador = config.tls.as_ref().map(|tls| TlsAcceptor::from(Arc::clone(&tls.servidor)));
    let relay = Arc::new(Relay {
        origenes: config.origenes,
        firmante: config.firmante,
        destino: config.destino,
        plazo_cuerpo: config.limites.cuerpo,
        plazo_backend: config.limites.backend,
        limite: RateLimiter::direct(Quota::per_minute(config.limites.por_minuto).allow_burst(config.limites.rafaga)),
        en_camino: Arc::new(Semaphore::new(maximo)),
        avisos: Avisos::nuevos(),
    });
    let salud = tokio::spawn(servir_salud(salud, relay.destino.clone()));
    let (avisar, aviso) = watch::channel(());
    let mut constructor = http1::Builder::new();
    constructor.timer(TokioTimer::new()).header_read_timeout(config.limites.cabeceras).max_buf_size(MAX_BUFER);
    tokio::pin!(apagado);

    loop {
        let permiso = tokio::select! {
            p = Arc::clone(&cupo).acquire_owned() => p.expect("el semáforo de conexiones nunca se cierra"),
            () = &mut apagado => break,
        };
        let (socket, par) = tokio::select! {
            r = escucha.accept() => match r {
                Ok(c) => c,
                Err(e) => {
                    // Sin descriptores (EMFILE) hay que esperar a que se libere alguno.
                    tracing::error!(error = %e, "no se pudo aceptar la conexión");
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    continue;
                }
            },
            () = &mut apagado => break,
        };
        // Un extraño no llega a hablar: se cierra sin leer ni contestar.
        if !relay.origenes.atiende(par.ip()) {
            if let Some(omitidos) = relay.avisos.toca() {
                tracing::warn!(origen = %par.ip(), omitidos, "conexión rechazada: no es de STP ni de un proxy propio");
            }
            continue;
        }
        let _ = socket.set_nodelay(true);
        let (relay, constructor, aceptador, aviso) =
            (Arc::clone(&relay), constructor.clone(), aceptador.clone(), aviso.clone());
        tokio::spawn(async move {
            // El permiso vive lo mismo que la conexión.
            let _permiso = permiso;
            let Some(aceptador) = aceptador else {
                return atender_conexion(&constructor, socket, par, relay, aviso).await;
            };
            match timeout(PLAZO_TLS, aceptador.accept(socket)).await {
                Ok(Ok(tls)) => atender_conexion(&constructor, tls, par, relay, aviso).await,
                Ok(Err(e)) => {
                    // El certificado de cliente que falta o que no es de la CA llega aquí.
                    if let Some(omitidos) = relay.avisos.toca() {
                        tracing::warn!(origen = %par.ip(), omitidos, error = %e, "TLS rechazado");
                    }
                }
                Err(_) => tracing::debug!(origen = %par.ip(), "TLS sin terminar a tiempo"),
            }
        });
    }

    drop(escucha);
    let _ = avisar.send(());
    let total = u32::try_from(maximo).unwrap_or(u32::MAX);
    // Cada conexión y cada reenvío devuelven su permiso al terminar.
    let todo = async {
        let _conexiones = cupo.acquire_many(total).await;
        let _en_camino = relay.en_camino.acquire_many(total).await;
    };
    match timeout(relay.plazo_backend + MARGEN_APAGADO, todo).await {
        Ok(()) => tracing::info!("apagado: no queda ninguna notificación en camino"),
        Err(_) => tracing::warn!(
            conexiones = maximo - cupo.available_permits(),
            en_camino = maximo - relay.en_camino.available_permits(),
            "apagado con conexiones abiertas: venció el plazo"
        ),
    }
    salud.abort();
}

async fn atender_conexion<S>(
    constructor: &http1::Builder,
    flujo: S,
    par: SocketAddr,
    relay: Arc<Relay>,
    mut aviso: watch::Receiver<()>,
) where
    S: AsyncRead + AsyncWrite + Unpin + 'static,
{
    let servicio = service_fn(move |peticion| {
        let relay = Arc::clone(&relay);
        async move { Ok::<_, Infallible>(relay.atender(par.ip(), peticion).await) }
    });
    let conexion = constructor.serve_connection(TokioIo::new(flujo), servicio);
    tokio::pin!(conexion);
    let resultado = tokio::select! {
        r = conexion.as_mut() => r,
        _ = aviso.changed() => {
            conexion.as_mut().graceful_shutdown();
            conexion.await
        }
    };
    if let Err(e) = resultado {
        tracing::debug!(origen = %par.ip(), error = %e, "conexión cerrada con error");
    }
}

/// `GET /vivo`: el proceso atiende. No dice nada del backend.
fn vivo(metodo: &Method) -> Respuesta {
    if matches!(*metodo, Method::GET | Method::HEAD) {
        respuesta::json(StatusCode::OK, Bytes::from_static(br#"{"estado":"ok"}"#))
    } else {
        metodo_no_permitido("GET, HEAD")
    }
}

fn metodo_no_permitido(admitidos: &'static str) -> Respuesta {
    let mut r = respuesta::error(StatusCode::METHOD_NOT_ALLOWED, "METODO_NO_PERMITIDO", "método no permitido");
    r.headers_mut().insert(ALLOW, HeaderValue::from_static(admitidos));
    r
}

fn ruta_inexistente() -> Respuesta {
    respuesta::error(StatusCode::NOT_FOUND, "RUTA_INEXISTENTE", "la ruta no existe")
}

fn reintentar_en(mut r: Respuesta, segundos: u64) -> Respuesta {
    r.headers_mut().insert(RETRY_AFTER, HeaderValue::from(segundos));
    r
}

/// `application/json`, una sola vez y sin comprimir: el cuerpo se firma como
/// llega y el backend no lo descomprime.
fn es_json(cabeceras: &HeaderMap) -> bool {
    let mut tipos = cabeceras.get_all(CONTENT_TYPE).iter();
    let (Some(tipo), None) = (tipos.next(), tipos.next()) else {
        return false;
    };
    let tipo = tipo.to_str().unwrap_or_default();
    let sin_parametros = tipo.split_once(';').map_or(tipo, |(t, _)| t);
    sin_parametros.trim().eq_ignore_ascii_case("application/json")
        && cabeceras.get_all(CONTENT_ENCODING).iter().all(|v| v == "identity")
}

impl Relay {
    async fn atender(self: Arc<Self>, par: IpAddr, peticion: Request<Incoming>) -> Respuesta {
        // La sonda del balanceador, que no dice de quién es la petición.
        if peticion.uri().path() == "/vivo" {
            return vivo(peticion.method());
        }
        if let Err(rechazo) = self.origenes.resolver(par, peticion.headers()) {
            if let Some(omitidos) = self.avisos.toca() {
                tracing::warn!(conexion = %par, omitidos, "petición rechazada: {rechazo}");
            }
            return respuesta::error(StatusCode::FORBIDDEN, "ORIGEN_NO_PERMITIDO", "origen no permitido");
        }
        if let Err(negativa) = self.limite.check() {
            let espera = negativa.wait_time_from(DefaultClock::default().now());
            tracing::warn!("petición rechazada: límite de peticiones");
            let r = respuesta::error(StatusCode::TOO_MANY_REQUESTS, "REINTENTAR", "demasiadas peticiones; reintenta");
            return reintentar_en(r, espera.as_secs() + 1);
        }
        let Some(ruta) = Ruta::de(peticion.uri().path()) else {
            tracing::warn!("petición rechazada: ruta inexistente");
            return ruta_inexistente();
        };
        let cuerpo = match recibir(peticion, self.plazo_cuerpo).await {
            Ok(cuerpo) => cuerpo,
            Err(r) => {
                tracing::warn!(ruta = ruta.nombre(), http = r.status().as_u16(), "notificación rechazada sin leerla");
                return r;
            }
        };
        let Ok(permiso) = Arc::clone(&self.en_camino).try_acquire_owned() else {
            tracing::warn!(ruta = ruta.nombre(), "notificación rechazada: demasiadas en camino al backend");
            let r = respuesta::error(StatusCode::SERVICE_UNAVAILABLE, "REINTENTAR", "servicio ocupado; reintenta");
            return reintentar_en(r, 1);
        };
        // En su propia tarea: si STP corta la conexión antes de la respuesta,
        // la notificación llega igual al backend.
        let reenvio = tokio::spawn(async move {
            let _permiso = permiso;
            self.reenviar(ruta, cuerpo).await
        });
        reenvio.await.unwrap_or_else(|_| {
            tracing::error!(ruta = ruta.nombre(), "el reenvío terminó de forma inesperada");
            respuesta::error(StatusCode::INTERNAL_SERVER_ERROR, "ERROR_INTERNO", "error interno; reintenta")
        })
    }

    /// Firma y reenvía, y deja una línea en la bitácora.
    async fn reenviar(&self, ruta: Ruta, cuerpo: Bytes) -> Respuesta {
        let inicio = Instant::now();
        let bytes = cuerpo.len();
        let estado_stp = match contrato::revisar(ruta, &cuerpo) {
            Ok(estado) => estado.unwrap_or("-"),
            Err(d) => {
                tracing::warn!(
                    ruta = ruta.nombre(),
                    campo = d.campo,
                    "la notificación no coincide con el contrato ({}): se reenvía igual",
                    d.motivo
                );
                "?"
            }
        };
        let firma = self.firmante.firmar(firma::ahora(), &cuerpo);
        let resultado = self.destino.enviar(ruta, &firma, cuerpo, self.plazo_backend).await;
        let ms = u64::try_from(inicio.elapsed().as_millis()).unwrap_or(u64::MAX);
        let ruta_backend = ruta;
        let ruta = ruta.nombre();
        let (respuesta, desenlace) = match resultado {
            Ok(r) => reenvio::traducir(ruta_backend, r),
            Err(falla) => {
                let r = falla.respuesta();
                tracing::error!(ruta, estado_stp, http = r.status().as_u16(), ms, bytes, "sin respuesta: {falla}");
                return r;
            }
        };
        let http = respuesta.status().as_u16();
        match desenlace {
            Desenlace::Aplicada(resultado) => {
                tracing::info!(ruta, estado_stp, http, resultado, ms, bytes, "notificación entregada");
            }
            Desenlace::Retenida(resultado) => {
                tracing::warn!(
                    ruta,
                    estado_stp,
                    http,
                    resultado,
                    ms,
                    bytes,
                    "notificación retenida: requiere revisión"
                );
            }
            Desenlace::Rechazada(resultado) => {
                tracing::warn!(ruta, estado_stp, http, resultado, ms, bytes, "el backend rechazó la notificación");
            }
            Desenlace::Reintentar(resultado) => {
                tracing::warn!(ruta, estado_stp, http, resultado, ms, bytes, "falla temporal del backend");
            }
            Desenlace::MalConfigurado(motivo) => {
                tracing::error!(ruta, estado_stp, http, ms, bytes, "el backend {motivo}");
            }
        }
        respuesta
    }
}

/// El cuerpo de una notificación, o la respuesta que explica por qué no.
async fn recibir(peticion: Request<Incoming>, plazo: Duration) -> Result<Bytes, Respuesta> {
    let grande =
        || respuesta::error(StatusCode::PAYLOAD_TOO_LARGE, "CUERPO_DEMASIADO_GRANDE", "el cuerpo excede 64 KiB");
    if peticion.method() != Method::POST {
        return Err(metodo_no_permitido("POST"));
    }
    if !es_json(peticion.headers()) {
        return Err(respuesta::error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "TIPO_NO_SOPORTADO",
            "el cuerpo debe ser JSON (Content-Type: application/json)",
        ));
    }
    if peticion.body().size_hint().lower() > MAX_CUERPO as u64 {
        return Err(grande());
    }
    let cuerpo = match timeout(plazo, Limited::new(peticion.into_body(), MAX_CUERPO).collect()).await {
        Ok(Ok(cuerpo)) => cuerpo.to_bytes(),
        Ok(Err(e)) if e.is::<LengthLimitError>() => return Err(grande()),
        Ok(Err(_)) => {
            return Err(respuesta::error(StatusCode::BAD_REQUEST, "CUERPO_INCOMPLETO", "el cuerpo no llegó completo"))
        }
        Err(_) => {
            return Err(respuesta::error(StatusCode::REQUEST_TIMEOUT, "TIEMPO_AGOTADO", "el cuerpo no llegó a tiempo"))
        }
    };
    if cuerpo.is_empty() {
        return Err(respuesta::error(StatusCode::BAD_REQUEST, "CUERPO_VACIO", "la notificación no trae cuerpo"));
    }
    Ok(cuerpo)
}

/// Las sondas de `stp-relay salud`, en texto plano y solo en el loopback:
/// funcionan igual si el puerto de las notificaciones exige mTLS.
async fn servir_salud(escucha: TcpListener, destino: Destino) {
    let cupo = Arc::new(Semaphore::new(4));
    loop {
        let permiso = Arc::clone(&cupo).acquire_owned().await.expect("el semáforo de salud nunca se cierra");
        let socket = match escucha.accept().await {
            Ok((socket, _)) => socket,
            Err(_) => {
                tokio::time::sleep(Duration::from_millis(200)).await;
                continue;
            }
        };
        let destino = destino.clone();
        tokio::spawn(async move {
            let _permiso = permiso;
            let servicio = service_fn(move |peticion: Request<Incoming>| {
                let destino = destino.clone();
                async move { Ok::<_, Infallible>(sonda(&destino, &peticion).await) }
            });
            let conexion = http1::Builder::new().keep_alive(false).serve_connection(TokioIo::new(socket), servicio);
            let _ = timeout(Duration::from_secs(5), conexion).await;
        });
    }
}

async fn sonda(destino: &Destino, peticion: &Request<Incoming>) -> Respuesta {
    match peticion.uri().path() {
        "/vivo" => vivo(peticion.method()),
        "/salud" if *peticion.method() != Method::GET => metodo_no_permitido("GET"),
        "/salud" => {
            if destino.vivo().await {
                respuesta::json(StatusCode::OK, Bytes::from_static(br#"{"estado":"ok","backend":"ok"}"#))
            } else {
                respuesta::json(
                    StatusCode::SERVICE_UNAVAILABLE,
                    Bytes::from_static(br#"{"estado":"degradado","backend":"error"}"#),
                )
            }
        }
        _ => ruta_inexistente(),
    }
}
