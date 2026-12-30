//! De punta a punta: el relevo por TLS y, del otro lado, el cliente y el
//! validador reales del oráculo del backend (`OraculoPreciosHttp`).

use std::{
    net::SocketAddr,
    path::PathBuf,
    str::FromStr,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use chrono::{DateTime, Utc};
use price_relay::{
    probe, serve, tls_acceptor, ApiKey, Config, PriceUpstream, Reading, Relay, UpstreamError, UpstreamFuture, MAX_BODY,
};
use rcgen::{BasicConstraints, CertificateParams, IsCa, KeyPair};
use rust_decimal::Decimal;
use synthetic_capital::{
    https::{certificados_pem, ClienteHttps, Limites, LlaveApi, Peticion, Transporte, UrlHttps},
    oraculo::{ConfigOraculo, ErrorOraculo, OraculoPreciosHttp},
};
use tokio_rustls::rustls::RootCertStore;

const KEY: &str = "k3Jx9-Qa7Lm2Zp5Rt8Vw1Yb4";

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

/// Un proveedor que dice lo que la prueba le pone.
struct Scripted(Mutex<Result<Reading, String>>);

impl Scripted {
    fn says(&self, xau_usd: &str, usd_mxn: &str, observed_at: DateTime<Utc>) {
        *self.0.lock().unwrap() = Ok(Reading {
            xau_usd: d(xau_usd),
            usd_mxn: d(usd_mxn),
            xau_mxn_reference: None,
            observed_at,
            source: format!("proveedor\n{}", "x".repeat(40_000)),
        });
    }
}

impl PriceUpstream for Scripted {
    fn read(&self) -> UpstreamFuture<'_> {
        let value = self.0.lock().unwrap().clone().map_err(UpstreamError);
        Box::pin(async move { value })
    }
}

struct Pki {
    roots: RootCertStore,
    cert: PathBuf,
    key: PathBuf,
}

/// Una CA de prueba y el certificado de 127.0.0.1, generados en el momento.
fn pki() -> Pki {
    let ca_key = KeyPair::generate().unwrap();
    let mut ca = CertificateParams::new(Vec::new()).unwrap();
    ca.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    let ca = ca.self_signed(&ca_key).unwrap();
    let key = KeyPair::generate().unwrap();
    let leaf = CertificateParams::new(vec!["127.0.0.1".to_string()]).unwrap().signed_by(&key, &ca, &ca_key).unwrap();
    // Cada prueba con su carpeta: corren a la vez.
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let name = format!("price-relay-pki-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed));
    let dir = std::env::temp_dir().join(name);
    std::fs::create_dir_all(&dir).unwrap();
    let (cert_path, key_path) = (dir.join("cert.pem"), dir.join("key.pem"));
    std::fs::write(&cert_path, leaf.pem()).unwrap();
    std::fs::write(&key_path, key.serialize_pem()).unwrap();
    let mut roots = RootCertStore::empty();
    for certificate in certificados_pem("CA", &ca.pem()).unwrap() {
        roots.add(certificate).unwrap();
    }
    Pki { roots, cert: cert_path, key: key_path }
}

async fn start(upstream: Arc<Scripted>, pki: &Pki) -> SocketAddr {
    start_limited(upstream, pki, 240).await
}

async fn start_limited(upstream: Arc<Scripted>, pki: &Pki, per_minute: u32) -> SocketAddr {
    let relay = Arc::new(Relay::new(upstream, ApiKey::new(KEY).unwrap(), 120, per_minute));
    let acceptor = tls_acceptor(&pki.cert, &pki.key).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(serve(listener, relay, Some(acceptor), std::future::pending()));
    address
}

fn client(pki: &Pki) -> Arc<ClienteHttps> {
    let limits = Limites { conexion: Duration::from_secs(5), total: Duration::from_secs(10), max_respuesta: MAX_BODY };
    Arc::new(ClienteHttps::con_raices(pki.roots.clone(), None, limits).unwrap())
}

fn oracle(address: SocketAddr, key: &str, pki: &Pki) -> OraculoPreciosHttp {
    let config = ConfigOraculo {
        url: UrlHttps::nueva("ORACULO_PRECIOS_URL", &format!("https://{address}/quotes")).unwrap(),
        llave_api: LlaveApi::nueva("ORACULO_PRECIOS_API_KEY", key).unwrap(),
        max_antiguedad_seg: 120,
    };
    OraculoPreciosHttp::con_transporte(&config, client(pki))
}

fn unavailable(result: Result<impl std::fmt::Debug, ErrorOraculo>) {
    assert!(matches!(result, Err(ErrorOraculo::Estado(503))), "{result:?}");
}

#[tokio::test]
async fn the_backend_accepts_what_the_relay_serves_and_nothing_stale() {
    let pki = pki();
    let upstream = Arc::new(Scripted(Mutex::new(Err("caído".into()))));
    let address = start(Arc::clone(&upstream), &pki).await;
    let backend = oracle(address, KEY, &pki);

    unavailable(backend.observar().await);

    let now = Utc::now();
    upstream.says("2650.1250", "18.4512", now);
    let seen = backend.observar().await.unwrap();
    assert_eq!((seen.xau_usd, seen.usd_mxn, seen.xau_mxn), (d("2650.125"), d("18.4512"), d("48897.9864")));
    assert_eq!(seen.observado_en, now);
    assert_eq!(seen.fuente.chars().count(), 100, "the label is cleaned and cut");

    // Un salto, una observación vieja, una del futuro y una anterior: 503.
    for (xau, at) in [
        ("3000", now + chrono::Duration::seconds(1)),
        ("2650", now - chrono::Duration::seconds(121)),
        ("2650", now + chrono::Duration::seconds(60)),
        ("2650", now - chrono::Duration::seconds(1)),
    ] {
        upstream.says(xau, "18.4512", at);
        unavailable(backend.observar().await);
    }
}

#[tokio::test]
async fn without_the_key_nothing_is_served_and_the_body_stays_small() {
    let pki = pki();
    let upstream = Arc::new(Scripted(Mutex::new(Err(String::new()))));
    upstream.says("2650", "18", Utc::now());
    let address = start(upstream, &pki).await;
    let wrong = oracle(address, "Z9y8X7w6V5u4T3s2R1q0P9o8", &pki).observar().await;
    assert!(matches!(wrong, Err(ErrorOraculo::Estado(401))), "{wrong:?}");

    let base = UrlHttps::nueva("U", &format!("https://{address}")).unwrap();
    let send = |path: &str| {
        let request = Peticion::get(base.destino(path))
            .con_cabecera("authorization", LlaveApi::nueva("K", KEY).unwrap().portador());
        let client = client(&pki);
        async move { client.enviar(request).await.unwrap() }
    };
    let ok = send("/quotes").await;
    assert_eq!(ok.estado, 200);
    assert!(ok.cuerpo.len() < MAX_BODY, "{}", ok.cuerpo.len());
    assert_eq!(send("/other").await.estado, 404);
}

#[tokio::test]
async fn health_needs_no_key_and_readiness_follows_the_price() {
    let pki = pki();
    let upstream = Arc::new(Scripted(Mutex::new(Err("caído".into()))));
    let address = start(Arc::clone(&upstream), &pki).await;
    let base = UrlHttps::nueva("U", &format!("https://{address}")).unwrap();
    let send = |path: &str, key: bool| {
        let mut request = Peticion::get(base.destino(path));
        if key {
            request = request.con_cabecera("authorization", LlaveApi::nueva("K", KEY).unwrap().portador());
        }
        let client = client(&pki);
        async move { client.enviar(request).await.unwrap().estado }
    };
    // Vivo sin proveedor, pero no listo; y eso solo se dice con la llave.
    assert_eq!((send("/healthz", false).await, send("/readyz", true).await), (200, 503));
    assert_eq!((send("/readyz", false).await, send("/quotes", false).await), (401, 401));
    upstream.says("2650", "18", Utc::now());
    assert_eq!(send("/readyz", true).await, 200);
    // La sonda del contenedor, con el certificado de esa configuración.
    let config = |cert: &std::path::Path| {
        let cert = cert.to_str().unwrap().to_owned();
        let key = pki.key.to_str().unwrap().to_owned();
        Config::from_vars(move |name| match name {
            "PRICE_RELAY_API_KEY" => Some(KEY.into()),
            "PRICE_RELAY_BIND" => Some(address.to_string()),
            "PRICE_RELAY_TLS_CERT_FILE" => Some(cert.clone()),
            "PRICE_RELAY_TLS_KEY_FILE" => Some(key.clone()),
            _ => None,
        })
        .unwrap()
    };
    probe(&config(&pki.cert)).await.unwrap();
    assert!(probe(&config(&self::pki().cert)).await.is_err(), "another certificate");
}

#[tokio::test]
async fn too_many_requests_are_refused_before_asking_the_provider() {
    let pki = pki();
    let upstream = Arc::new(Scripted(Mutex::new(Err(String::new()))));
    upstream.says("2650", "18", Utc::now());
    let address = start_limited(upstream, &pki, 10).await;
    let backend = oracle(address, KEY, &pki);
    for _ in 0..10 {
        backend.observar().await.unwrap();
    }
    let refused = backend.observar().await;
    assert!(matches!(refused, Err(ErrorOraculo::Estado(429))), "{refused:?}");
    // Sin llave no gasta el cupo del backend, ni se atiende.
    let wrong = oracle(address, "Z9y8X7w6V5u4T3s2R1q0P9o8", &pki).observar().await;
    assert!(matches!(wrong, Err(ErrorOraculo::Estado(401))), "{wrong:?}");
}
