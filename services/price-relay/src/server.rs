//! El servidor: `GET /quotes` y `GET /readyz` con `Authorization: Bearer`, y
//! `GET /healthz`.

use std::{
    convert::Infallible,
    future::Future,
    path::Path,
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

use anyhow::Context;
use chrono::Utc;
use http_body_util::Full;
use hyper::{
    body::{Bytes, Incoming},
    header::{HeaderValue, AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE, RETRY_AFTER},
    server::conn::http1,
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpListener,
    sync::Semaphore,
};
use tokio_rustls::{
    rustls::{
        self,
        pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer},
    },
    TlsAcceptor,
};

use crate::{
    config::ApiKey,
    limit::Bucket,
    quote::{validate, Published},
    upstream::PriceUpstream,
};

/// El cuerpo más grande que acepta el backend.
pub const MAX_BODY: usize = 16 * 1024;
/// Lo que se espera al proveedor: por debajo de los 10 s del backend.
const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(4);
const HEADER_TIMEOUT: Duration = Duration::from_secs(3);
/// Toda la conexión, TLS incluido (una petición por conexión).
const CONNECTION_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_CONNECTIONS: usize = 32;
/// Avisos de llave incorrecta por minuto: un intento repetido no llena la bitácora.
const REFUSALS_LOGGED_PER_MINUTE: u32 = 6;

pub struct Relay {
    upstream: Arc<dyn PriceUpstream>,
    api_key: ApiKey,
    max_age_seconds: u32,
    last: Mutex<Option<Published>>,
    /// Lo que se atiende con la llave: cada petición le pregunta al proveedor.
    allowed: Bucket,
    refusals: Bucket,
}

impl Relay {
    pub fn new(upstream: Arc<dyn PriceUpstream>, api_key: ApiKey, max_age_seconds: u32, max_per_minute: u32) -> Self {
        Self {
            upstream,
            api_key,
            max_age_seconds,
            last: Mutex::new(None),
            allowed: Bucket::new(max_per_minute),
            refusals: Bucket::new(REFUSALS_LOGGED_PER_MINUTE),
        }
    }

    /// El cuerpo de una observación fresca, o nada (la causa va a la bitácora).
    async fn quote(&self) -> Option<String> {
        let reading = match tokio::time::timeout(UPSTREAM_TIMEOUT, self.upstream.read()).await {
            Ok(Ok(reading)) => reading,
            Ok(Err(error)) => {
                tracing::warn!(%error, "el proveedor de precios falló");
                return None;
            }
            Err(_) => {
                tracing::warn!("el proveedor de precios no contestó a tiempo");
                return None;
            }
        };
        let mut last = self.last.lock().unwrap_or_else(PoisonError::into_inner);
        match validate(reading, Utc::now(), self.max_age_seconds, last.as_ref()) {
            Ok(published) => {
                let body = published.to_json();
                *last = Some(published);
                (body.len() <= MAX_BODY).then_some(body)
            }
            Err(rejection) => {
                tracing::warn!(%rejection, "observación rechazada");
                None
            }
        }
    }

    async fn answer(&self, request: Request<Incoming>) -> Response<Full<Bytes>> {
        // Lo único sin llave: que el proceso atiende. Ni el precio ni si lo hay.
        if request.uri().path() == "/healthz" && request.method() == Method::GET {
            return json(StatusCode::OK, r#"{"status":"ok"}"#.into());
        }
        // La llave antes que lo demás: sin ella no se dice ni qué rutas hay.
        if !self.api_key.authorizes(request.headers().get(AUTHORIZATION).map(|v| v.as_bytes())) {
            if self.refusals.take() {
                tracing::warn!("petición sin la llave correcta");
            }
            return error(StatusCode::UNAUTHORIZED, "unauthorized");
        }
        let ready = request.uri().path() == "/readyz";
        if !ready && request.uri().path() != "/quotes" {
            return error(StatusCode::NOT_FOUND, "not_found");
        }
        if request.method() != Method::GET {
            return error(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed");
        }
        if !self.allowed.take() {
            let mut response = error(StatusCode::TOO_MANY_REQUESTS, "too_many_requests");
            response.headers_mut().insert(RETRY_AFTER, HeaderValue::from_static("5"));
            return response;
        }
        match self.quote().await {
            Some(_) if ready => json(StatusCode::OK, r#"{"status":"ready"}"#.into()),
            Some(body) => json(StatusCode::OK, body),
            None => error(StatusCode::SERVICE_UNAVAILABLE, "price_unavailable"),
        }
    }
}

fn json(status: StatusCode, body: String) -> Response<Full<Bytes>> {
    let mut response = Response::new(Full::new(Bytes::from(body)));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn error(status: StatusCode, code: &str) -> Response<Full<Bytes>> {
    json(status, format!("{{\"error\":\"{code}\"}}"))
}

/// TLS 1.2 o 1.3 con el certificado y la llave de esos archivos.
pub fn tls_acceptor(cert: &Path, key: &Path) -> anyhow::Result<TlsAcceptor> {
    let chain = CertificateDer::pem_file_iter(cert)
        .and_then(Iterator::collect::<Result<Vec<_>, _>>)
        .context("PRICE_RELAY_TLS_CERT_FILE: PEM inválido")?;
    let key = PrivateKeyDer::from_pem_file(key).context("PRICE_RELAY_TLS_KEY_FILE: PEM inválido")?;
    // `ring` se conserva a propósito por ahora (rustls la marca obsoleta por no traer algoritmos
    // poscuánticos); la migración poscuántica se sigue aparte.
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(chain, key)
        .context("el certificado no corresponde a la llave")?;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(TlsAcceptor::from(Arc::new(config)))
}

async fn connection<S: AsyncRead + AsyncWrite + Unpin>(relay: Arc<Relay>, stream: S) {
    let service = service_fn(move |request| {
        let relay = Arc::clone(&relay);
        async move { Ok::<_, Infallible>(relay.answer(request).await) }
    });
    let _ = http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(HEADER_TIMEOUT)
        .keep_alive(false)
        .max_buf_size(MAX_BODY)
        .serve_connection(TokioIo::new(stream), service)
        .await;
}

/// Atiende hasta que `shutdown` termine.
pub async fn serve(
    listener: TcpListener,
    relay: Arc<Relay>,
    tls: Option<TlsAcceptor>,
    shutdown: impl Future<Output = ()>,
) -> std::io::Result<()> {
    let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    tokio::pin!(shutdown);
    loop {
        let stream = tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok((stream, _)) => stream,
                Err(error) => {
                    tracing::warn!(%error, "no se pudo aceptar una conexión");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                }
            },
            () = &mut shutdown => return Ok(()),
        };
        // Sin lugar, la conexión se cierra: el backend reintenta solo.
        let Ok(slot) = Arc::clone(&slots).try_acquire_owned() else {
            continue;
        };
        let relay = Arc::clone(&relay);
        let tls = tls.clone();
        tokio::spawn(async move {
            let _slot = slot;
            let _ = tokio::time::timeout(CONNECTION_TIMEOUT, async move {
                match tls {
                    Some(acceptor) => {
                        if let Ok(stream) = acceptor.accept(stream).await {
                            connection(relay, stream).await;
                        }
                    }
                    None => connection(relay, stream).await,
                }
            })
            .await;
        });
    }
}
