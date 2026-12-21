//! Configuración por variables de entorno.
//!
//! Como en el backend, cada variable `NOMBRE` admite `NOMBRE_FILE` (el valor se
//! lee de ese archivo: secretos de Docker o Kubernetes), definir ambas es un
//! error y un valor en blanco equivale a no definirla. Todo se valida al
//! arrancar: con una configuración insegura o a medias el proceso no atiende.
//! Los errores nombran la variable y nunca repiten un secreto.
//!
//! | Variable | Qué es |
//! |---|---|
//! | `STP_RELAY_ALLOWED_CIDRS` | Direcciones y redes de STP. Obligatoria, salvo en `MODO_DEMO` (solo redes privadas). Nunca un comodín |
//! | `STP_RELAY_BACKEND_URL` | Origen del backend. `http://` solo dentro de la red privada |
//! | `SPEI_WEBHOOK_SECRETO` | El secreto HMAC vigente del backend |
//! | `STP_RELAY_TRUSTED_PROXY_CIDRS` | Proxies cuya `X-Forwarded-For` se cree. Vacía: no se lee |
//! | `STP_RELAY_BIND_ADDR` | Dirección de escucha (`0.0.0.0:8081`) |
//! | `STP_RELAY_HEALTH_ADDR` | Sondas de salud, solo en el loopback (`127.0.0.1:8082`) |
//! | `STP_RELAY_TLS_CERT`, `STP_RELAY_TLS_KEY` | Si el TLS termina en el relay |
//! | `STP_RELAY_CLIENT_CA` | mTLS: la CA que emite el certificado de cliente de STP |
//! | `STP_RELAY_BACKEND_CA` | CA privada del backend con `https://` (si no, las raíces públicas) |
//! | `STP_RELAY_MAX_CONNECTIONS`, `STP_RELAY_RATE_PER_MINUTE`, `STP_RELAY_RATE_BURST`, `STP_RELAY_HEADER_TIMEOUT_SECONDS`, `STP_RELAY_BACKEND_TIMEOUT_SECONDS` | Límites |
//! | `STP_RELAY_LOG_LEVEL` | `error`, `warn`, `info` (por omisión) o `debug` |

use std::{
    io::Read,
    net::{IpAddr, SocketAddr},
    num::NonZeroU32,
    str::FromStr,
    sync::Arc,
    time::Duration,
};

use anyhow::{bail, ensure, Context};
use hyper::Uri;
use rustls::{
    pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer},
    server::WebPkiClientVerifier,
    ClientConfig, RootCertStore, ServerConfig,
};
use tracing::level_filters::LevelFilter;
use zeroize::Zeroizing;

use crate::{
    firma::Firmante,
    redes::{self, Origenes, Permitidas, Red},
    reenvio::Destino,
};

/// Tamaño máximo de un archivo `*_FILE`.
const MAX_ARCHIVO: u64 = 64 * 1024;

/// Límites del servicio.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limites {
    /// Conexiones a la vez, y también notificaciones en camino al backend.
    pub conexiones: usize,
    /// Peticiones por minuto de todos los orígenes permitidos juntos, y cuántas
    /// se admiten de golpe. El backend las cuenta todas a nombre del relay, así
    /// que conviene no pasar de su propio límite (3000 por minuto, 200 de golpe).
    pub por_minuto: NonZeroU32,
    pub rafaga: NonZeroU32,
    /// Para recibir las cabeceras; también cierra una conexión ociosa.
    pub cabeceras: Duration,
    /// Para recibir el cuerpo completo. Fijo: una notificación cabe en un paquete.
    pub cuerpo: Duration,
    /// Para que el backend conteste. Mayor que el tope por petición del backend
    /// (30 s), para recibir su respuesta en vez de adivinarla.
    pub backend: Duration,
}

/// El TLS que termina en el relay.
#[derive(Clone)]
pub struct Tls {
    pub servidor: Arc<ServerConfig>,
    /// Exige certificado de cliente.
    pub mutuo: bool,
}

pub struct Config {
    pub escucha: SocketAddr,
    pub salud: SocketAddr,
    pub origenes: Origenes,
    pub firmante: Firmante,
    pub destino: Destino,
    pub tls: Option<Tls>,
    pub limites: Limites,
    pub nivel: LevelFilter,
    pub modo_demo: bool,
}

/// De dónde se leen las variables: el entorno, o un mapa en las pruebas.
type Entorno<'a> = &'a dyn Fn(&str) -> Option<String>;

/// El valor de una variable, directo o desde su archivo.
fn valor(entorno: Entorno, nombre: &str) -> anyhow::Result<Option<Zeroizing<String>>> {
    let definida = |v: Zeroizing<String>| (!v.trim().is_empty()).then_some(v);
    let directo = entorno(nombre).map(Zeroizing::new).and_then(definida);
    let Some(ruta) = entorno(&format!("{nombre}_FILE")).filter(|r| !r.trim().is_empty()) else {
        return Ok(directo);
    };
    ensure!(directo.is_none(), "{nombre} y {nombre}_FILE están definidas; usa solo una");
    let contenido = leer_archivo(&ruta).with_context(|| format!("no se pudo leer {nombre}_FILE ({ruta})"))?;
    Ok(definida(Zeroizing::new(contenido.trim_end_matches(['\n', '\r']).to_owned())))
}

fn leer_archivo(ruta: &str) -> anyhow::Result<Zeroizing<String>> {
    let mut contenido = Zeroizing::new(String::new());
    std::fs::File::open(ruta)?.take(MAX_ARCHIVO + 1).read_to_string(&mut contenido)?;
    ensure!(contenido.len() as u64 <= MAX_ARCHIVO, "el archivo excede {MAX_ARCHIVO} bytes");
    Ok(contenido)
}

/// Una variable que no es secreta, interpretada. El error sí repite el valor.
fn leer<T: FromStr>(entorno: Entorno, nombre: &str, omision: T) -> anyhow::Result<T>
where
    T::Err: std::fmt::Display,
{
    match valor(entorno, nombre)? {
        None => Ok(omision),
        Some(v) => v.trim().parse().map_err(|e| anyhow::anyhow!("{nombre} inválida ({}): {e}", v.trim())),
    }
}

/// Un entero dentro de su intervalo.
fn entero(
    entorno: Entorno,
    nombre: &str,
    omision: u32,
    intervalo: std::ops::RangeInclusive<u32>,
) -> anyhow::Result<u32> {
    let n = leer(entorno, nombre, omision)?;
    ensure!(intervalo.contains(&n), "{nombre} debe estar entre {} y {} (es {n})", intervalo.start(), intervalo.end());
    Ok(n)
}

fn lista(entorno: Entorno, nombre: &str) -> anyhow::Result<Vec<Red>> {
    let texto = valor(entorno, nombre)?;
    redes::leer_lista(texto.as_deref().map_or("", |t| t))
        .map_err(|(entrada, e)| anyhow::anyhow!("{nombre}: {entrada:?} {e}"))
}

/// Quién puede mandar notificaciones y en qué proxies se confía.
fn origenes(entorno: Entorno, modo_demo: bool) -> anyhow::Result<Origenes> {
    let permitidas = lista(entorno, "STP_RELAY_ALLOWED_CIDRS")?;
    let proxies = lista(entorno, "STP_RELAY_TRUSTED_PROXY_CIDRS")?;
    if let Some((red, proxy)) =
        permitidas.iter().flat_map(|r| proxies.iter().map(move |p| (r, p))).find(|(r, p)| r.se_traslapa(p))
    {
        bail!(
            "{red} (STP_RELAY_ALLOWED_CIDRS) y {proxy} (STP_RELAY_TRUSTED_PROXY_CIDRS) se traslapan: una dirección es \
             de STP o de un proxy propio, no de los dos"
        );
    }
    let permitidas = match (permitidas.is_empty(), modo_demo) {
        (false, _) => Permitidas::Redes(permitidas),
        (true, true) => Permitidas::SoloPrivadas,
        (true, false) => bail!(
            "falta STP_RELAY_ALLOWED_CIDRS: las direcciones desde las que STP manda sus notificaciones. STP no las \
             firma, así que sin esa lista cualquiera podría inventarlas"
        ),
    };
    Ok(Origenes { permitidas, proxies })
}

/// Las reglas de `validar_secreto` del backend: un secreto que él rechaza no
/// sirve aquí.
fn firmante(entorno: Entorno) -> anyhow::Result<Firmante> {
    const NOMBRE: &str = "SPEI_WEBHOOK_SECRETO";
    let secreto = valor(entorno, NOMBRE)?.with_context(|| {
        format!("falta {NOMBRE}_FILE: el secreto HMAC de los webhooks SPEI, el mismo que usa el backend")
    })?;
    ensure!(secreto.len() >= 32, "{NOMBRE} debe tener al menos 32 caracteres (genera uno con: openssl rand -hex 64)");
    let minusculas = Zeroizing::new(secreto.to_lowercase());
    ensure!(
        !["change-me", "changeme", "cambiame", "secret", "password", "example"].iter().any(|p| minusculas.contains(p)),
        "{NOMBRE} parece un valor de ejemplo; genera uno aleatorio con: openssl rand -hex 64"
    );
    ensure!(
        secreto.chars().collect::<std::collections::HashSet<_>>().len() >= 10,
        "{NOMBRE} tiene muy poca variedad de caracteres; genera uno aleatorio con: openssl rand -hex 64"
    );
    Ok(Firmante::nuevo(secreto.as_bytes()))
}

fn certificados(nombre: &str, pem: &str) -> anyhow::Result<Vec<CertificateDer<'static>>> {
    let certificados = CertificateDer::pem_slice_iter(pem.as_bytes())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| anyhow::anyhow!("{nombre}: PEM inválido ({e})"))?;
    ensure!(!certificados.is_empty(), "{nombre} no contiene ningún certificado PEM");
    Ok(certificados)
}

fn raices(nombre: &str, pem: &str) -> anyhow::Result<RootCertStore> {
    let mut raices = RootCertStore::empty();
    for certificado in certificados(nombre, pem)? {
        raices.add(certificado).with_context(|| format!("{nombre}: certificado de CA inválido"))?;
    }
    Ok(raices)
}

/// El TLS del relay: certificado y llave, juntos o ninguno; con la CA de
/// cliente, además, mTLS obligatorio.
fn tls(entorno: Entorno) -> anyhow::Result<Option<Tls>> {
    let certificado = valor(entorno, "STP_RELAY_TLS_CERT")?;
    let llave = valor(entorno, "STP_RELAY_TLS_KEY")?;
    let ca = valor(entorno, "STP_RELAY_CLIENT_CA")?;
    let (certificado, llave) = match (certificado, llave) {
        (Some(c), Some(l)) => (c, l),
        (None, None) if ca.is_none() => return Ok(None),
        (None, None) => bail!(
            "STP_RELAY_CLIENT_CA exige un certificado de cliente, y eso solo se puede comprobar si el TLS termina en el \
             relay: faltan STP_RELAY_TLS_CERT_FILE y STP_RELAY_TLS_KEY_FILE"
        ),
        (Some(_), None) => bail!("falta STP_RELAY_TLS_KEY_FILE, la llave de STP_RELAY_TLS_CERT"),
        (None, Some(_)) => bail!("falta STP_RELAY_TLS_CERT_FILE, el certificado de STP_RELAY_TLS_KEY"),
    };
    let cadena = certificados("STP_RELAY_TLS_CERT", &certificado)?;
    // El error de la llave no se encadena: basta con saber que no se pudo leer.
    let llave = PrivateKeyDer::from_pem_slice(llave.as_bytes())
        .map_err(|_| anyhow::anyhow!("STP_RELAY_TLS_KEY no contiene una llave privada PEM sin cifrar"))?;
    let proveedor = Arc::new(rustls::crypto::ring::default_provider());
    let base = ServerConfig::builder_with_provider(Arc::clone(&proveedor)).with_safe_default_protocol_versions()?;
    let base = match &ca {
        None => base.with_no_client_auth(),
        Some(ca) => {
            let raices = Arc::new(raices("STP_RELAY_CLIENT_CA", ca)?);
            let verificador = WebPkiClientVerifier::builder_with_provider(raices, proveedor)
                .build()
                .context("STP_RELAY_CLIENT_CA: no se puede verificar con esa CA")?;
            base.with_client_cert_verifier(verificador)
        }
    };
    let mut servidor = base
        .with_single_cert(cadena, llave)
        .context("STP_RELAY_TLS_CERT no corresponde a STP_RELAY_TLS_KEY, o la llave no se admite")?;
    servidor.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Some(Tls { servidor: Arc::new(servidor), mutuo: ca.is_some() }))
}

/// ¿Es un nombre que solo existe dentro de una red privada? Una dirección
/// privada, el nombre de un servicio (`backend`) o una zona interna.
fn es_interno(host: &str) -> bool {
    match host.parse::<IpAddr>() {
        Ok(ip) => redes::es_privada(ip),
        Err(_) => !host.contains('.') || host.ends_with(".internal") || host.ends_with(".local"),
    }
}

/// El backend: solo su origen. La ruta la pone el relay.
fn destino(entorno: Entorno) -> anyhow::Result<Destino> {
    const NOMBRE: &str = "STP_RELAY_BACKEND_URL";
    let texto =
        valor(entorno, NOMBRE)?.with_context(|| format!("falta {NOMBRE} (por ejemplo, http://backend:8080)"))?;
    let uri: Uri = texto.trim().parse().map_err(|e| anyhow::anyhow!("{NOMBRE}: URL inválida ({e})"))?;
    let (Some(esquema @ ("http" | "https")), Some(autoridad)) = (uri.scheme_str(), uri.authority()) else {
        bail!("{NOMBRE} debe ser http://servidor[:puerto] o https://servidor[:puerto]");
    };
    // Sin repetir la URL: podría traer una contraseña.
    ensure!(!autoridad.as_str().contains('@'), "{NOMBRE} no admite usuario ni contraseña");
    ensure!(
        uri.path().trim_end_matches('/').is_empty() && uri.query().is_none(),
        "{NOMBRE} es solo el origen del backend, sin ruta ni parámetros: la ruta del webhook la agrega el relay"
    );
    let host = autoridad.host().trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    ensure!(!host.is_empty(), "{NOMBRE} no tiene servidor");
    let ca = valor(entorno, "STP_RELAY_BACKEND_CA")?;
    if esquema == "http" {
        ensure!(
            es_interno(&host),
            "{NOMBRE}: http:// solo se admite dentro de la red privada (una dirección privada, un nombre sin dominio, \
             .internal o .local). Una notificación lleva datos personales: usa https://"
        );
        ensure!(ca.is_none(), "STP_RELAY_BACKEND_CA solo se usa con https:// en {NOMBRE}");
        return Destino::nuevo(&host, autoridad.port_u16().unwrap_or(80), None);
    }
    let raices = match ca {
        Some(ca) => raices("STP_RELAY_BACKEND_CA", &ca)?,
        None => RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() },
    };
    let mut tls = ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()?
        .with_root_certificates(raices)
        .with_no_client_auth();
    tls.alpn_protocols = vec![b"http/1.1".to_vec()];
    Destino::nuevo(&host, autoridad.port_u16().unwrap_or(443), Some(tls))
        .with_context(|| format!("{NOMBRE}: servidor inválido"))
}

/// Donde contesta las sondas de salud. Solo el loopback: detrás no hay
/// autenticación, y `salud` consulta al backend.
pub fn direccion_de_salud(entorno: Entorno) -> anyhow::Result<SocketAddr> {
    let direccion: SocketAddr = leer(entorno, "STP_RELAY_HEALTH_ADDR", SocketAddr::from(([127, 0, 0, 1], 8082)))?;
    ensure!(direccion.ip().is_loopback(), "STP_RELAY_HEALTH_ADDR debe ser del loopback (es {direccion})");
    Ok(direccion)
}

fn nivel(entorno: Entorno) -> anyhow::Result<LevelFilter> {
    let texto = leer(entorno, "STP_RELAY_LOG_LEVEL", "info".to_owned())?;
    Ok(match texto.to_ascii_lowercase().as_str() {
        "error" => LevelFilter::ERROR,
        "warn" => LevelFilter::WARN,
        "info" => LevelFilter::INFO,
        "debug" => LevelFilter::DEBUG,
        otro => bail!("STP_RELAY_LOG_LEVEL debe ser error, warn, info o debug (es {otro:?})"),
    })
}

/// Una variable del entorno del proceso.
pub fn entorno(nombre: &str) -> Option<String> {
    std::env::var(nombre).ok()
}

impl Config {
    pub fn desde_entorno() -> anyhow::Result<Self> {
        Self::leer(&entorno)
    }

    pub fn leer(entorno: Entorno) -> anyhow::Result<Self> {
        let modo_demo = leer(entorno, "MODO_DEMO", false)?;
        let limite = |nombre, omision, intervalo| entero(entorno, nombre, omision, intervalo);
        let no_cero = |n| NonZeroU32::new(n).context("un límite no puede ser 0");
        Ok(Self {
            escucha: leer(entorno, "STP_RELAY_BIND_ADDR", SocketAddr::from(([0, 0, 0, 0], 8081)))?,
            salud: direccion_de_salud(entorno)?,
            origenes: origenes(entorno, modo_demo)?,
            firmante: firmante(entorno)?,
            destino: destino(entorno)?,
            tls: tls(entorno)?,
            limites: Limites {
                conexiones: limite("STP_RELAY_MAX_CONNECTIONS", 128, 1..=4096)? as usize,
                por_minuto: no_cero(limite("STP_RELAY_RATE_PER_MINUTE", 3000, 1..=60_000)?)?,
                rafaga: no_cero(limite("STP_RELAY_RATE_BURST", 200, 1..=10_000)?)?,
                cabeceras: Duration::from_secs(limite("STP_RELAY_HEADER_TIMEOUT_SECONDS", 10, 1..=700)?.into()),
                cuerpo: Duration::from_secs(10),
                backend: Duration::from_secs(limite("STP_RELAY_BACKEND_TIMEOUT_SECONDS", 32, 1..=120)?.into()),
            },
            nivel: nivel(entorno)?,
            modo_demo,
        })
    }
}

#[cfg(test)]
mod pruebas {
    use std::collections::HashMap;

    use super::*;

    const SECRETO: &str = "k3Vq9ZbT7rLw2XnYc8Hs5MdPf4JgAe6U-relay-pruebas";

    /// Una configuración mínima válida más los cambios de `pares`.
    fn con(pares: &[(&str, &str)]) -> anyhow::Result<Config> {
        let mut variables = HashMap::from([
            ("STP_RELAY_ALLOWED_CIDRS", "203.0.113.0/24"),
            ("STP_RELAY_BACKEND_URL", "http://backend:8080"),
            ("SPEI_WEBHOOK_SECRETO", SECRETO),
        ]);
        variables.extend(pares.iter().copied());
        Config::leer(&|nombre| variables.get(nombre).map(|v| (*v).to_owned()))
    }

    fn error(pares: &[(&str, &str)]) -> String {
        match con(pares) {
            Ok(_) => panic!("se aceptó {pares:?}"),
            Err(e) => format!("{e:#}"),
        }
    }

    #[test]
    fn valores_por_omision() {
        let c = con(&[]).unwrap();
        assert_eq!(c.escucha, "0.0.0.0:8081".parse().unwrap());
        assert_eq!(c.salud, "127.0.0.1:8082".parse().unwrap());
        assert_eq!(c.destino.to_string(), "http://backend:8080");
        assert_eq!((c.limites.conexiones, c.limites.por_minuto.get(), c.limites.rafaga.get()), (128, 3000, 200));
        assert_eq!((c.limites.cabeceras.as_secs(), c.limites.backend.as_secs()), (10, 32));
        assert!(c.tls.is_none() && !c.modo_demo && c.origenes.proxies.is_empty());
        assert_eq!(c.nivel, LevelFilter::INFO);
    }

    #[test]
    fn sin_lista_de_origenes_no_arranca() {
        for vacia in ["", "  ", ",", "\n"] {
            assert!(
                error(&[("STP_RELAY_ALLOWED_CIDRS", vacia)]).contains("falta STP_RELAY_ALLOWED_CIDRS"),
                "{vacia:?}"
            );
        }
        let demo = con(&[("STP_RELAY_ALLOWED_CIDRS", ""), ("MODO_DEMO", "true")]).unwrap();
        assert_eq!(demo.origenes.permitidas, Permitidas::SoloPrivadas);
        // En demo, la lista configurada también manda.
        let demo = con(&[("MODO_DEMO", "true")]).unwrap();
        assert_eq!(demo.origenes.permitidas, Permitidas::Redes(vec!["203.0.113.0/24".parse().unwrap()]));
    }

    #[test]
    fn un_comodin_se_rechaza_siempre() {
        for comodin in ["0.0.0.0/0", "::/0", "203.0.113.0/24,0.0.0.0/0", "0.0.0.0", "::", "128.0.0.0/1,0.0.0.0/1"] {
            for demo in ["false", "true"] {
                for variable in ["STP_RELAY_ALLOWED_CIDRS", "STP_RELAY_TRUSTED_PROXY_CIDRS"] {
                    let e = error(&[(variable, comodin), ("MODO_DEMO", demo)]);
                    assert!(e.contains(variable), "{comodin}: {e}");
                    assert!(e.contains("comodín") || e.contains("demasiado grande"), "{comodin}: {e}");
                }
            }
        }
    }

    #[test]
    fn stp_y_los_proxies_no_se_traslapan() {
        let e = error(&[("STP_RELAY_TRUSTED_PROXY_CIDRS", "10.0.0.0/24, 203.0.113.128/25")]);
        assert!(e.contains("se traslapan") && e.contains("203.0.113.128/25"), "{e}");
        assert_eq!(con(&[("STP_RELAY_TRUSTED_PROXY_CIDRS", "10.0.0.0/24")]).unwrap().origenes.proxies.len(), 1);
    }

    #[test]
    fn el_secreto_sigue_las_reglas_del_backend_y_no_aparece_en_los_errores() {
        for (malo, motivo) in [
            ("", "falta SPEI_WEBHOOK_SECRETO_FILE"),
            ("corto", "al menos 32"),
            ("changeme-0123456789-abcdefghijklmnopq", "valor de ejemplo"),
            ("abababababababababababababababababab", "poca variedad"),
        ] {
            let e = error(&[("SPEI_WEBHOOK_SECRETO", malo)]);
            assert!(e.contains(motivo), "{e}");
            assert!(malo.is_empty() || !e.contains(malo), "{e}");
        }
        let c = con(&[]).unwrap();
        assert!(!format!("{:?}", c.firmante).contains(SECRETO));
    }

    #[test]
    fn el_secreto_se_lee_de_su_archivo_y_no_de_dos_lugares() {
        let dir = std::env::temp_dir().join(format!("stp-relay-config-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let archivo = dir.join("secreto");
        std::fs::write(&archivo, format!("{SECRETO}\n")).unwrap();
        let ruta = archivo.to_str().unwrap();
        let e = error(&[("SPEI_WEBHOOK_SECRETO_FILE", ruta)]);
        assert!(e.contains("usa solo una") && !e.contains(SECRETO), "{e}");
        let c = con(&[("SPEI_WEBHOOK_SECRETO", ""), ("SPEI_WEBHOOK_SECRETO_FILE", ruta)]).unwrap();
        // El salto de línea final del archivo no es parte del secreto.
        assert_eq!(c.firmante.firmar(7, b"{}"), Firmante::nuevo(SECRETO.as_bytes()).firmar(7, b"{}"));
        std::fs::write(&archivo, "").unwrap();
        let e = error(&[("SPEI_WEBHOOK_SECRETO", ""), ("SPEI_WEBHOOK_SECRETO_FILE", ruta)]);
        assert!(e.contains("falta SPEI_WEBHOOK_SECRETO_FILE"), "{e}");
        std::fs::write(&archivo, "x".repeat(70_000)).unwrap();
        let e = error(&[("SPEI_WEBHOOK_SECRETO", ""), ("SPEI_WEBHOOK_SECRETO_FILE", ruta)]);
        assert!(e.contains("excede"), "{e}");
        let e = error(&[("SPEI_WEBHOOK_SECRETO", ""), ("SPEI_WEBHOOK_SECRETO_FILE", "/no/existe")]);
        assert!(e.contains("no se pudo leer SPEI_WEBHOOK_SECRETO_FILE (/no/existe)"), "{e}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn el_backend_sin_tls_solo_dentro_de_la_red_privada() {
        for (url, texto) in [
            ("http://backend:8080", "http://backend:8080"),
            ("http://backend:8080/", "http://backend:8080"),
            ("http://127.0.0.1:9000", "http://127.0.0.1:9000"),
            ("http://10.0.3.7", "http://10.0.3.7:80"),
            ("http://[fd00::7]:8080", "http://[fd00::7]:8080"),
            ("http://Backend.Synthetic.Internal:8080", "http://backend.synthetic.internal:8080"),
            ("https://banco.example.mx", "https://banco.example.mx:443"),
        ] {
            assert_eq!(con(&[("STP_RELAY_BACKEND_URL", url)]).unwrap().destino.to_string(), texto);
        }
        for url in
            ["http://banco.example.mx", "http://203.0.113.9:8080", "http://8.8.8.8", "http://internal.example.mx"]
        {
            assert!(error(&[("STP_RELAY_BACKEND_URL", url)]).contains("usa https://"), "{url}");
        }
        for (url, motivo) in [
            ("", "falta STP_RELAY_BACKEND_URL"),
            ("backend:8080", "debe ser http://"),
            ("ftp://backend", "debe ser http://"),
            ("/api", "debe ser http://"),
            ("http://backend:8080/api/v1", "sin ruta ni parámetros"),
            ("http://backend:8080/?x=1", "sin ruta ni parámetros"),
        ] {
            let e = error(&[("STP_RELAY_BACKEND_URL", url)]);
            assert!(e.contains(motivo), "{url}: {e}");
        }
        let e = error(&[("STP_RELAY_BACKEND_URL", "http://usuario:clave-privada@backend:8080")]);
        assert!(e.contains("no admite usuario") && !e.contains("clave-privada"), "{e}");
        let e = error(&[("STP_RELAY_BACKEND_CA", "x")]);
        assert!(e.contains("solo se usa con https://"), "{e}");
    }

    #[test]
    fn el_tls_va_completo_o_no_va() {
        let casos: [(&[(&str, &str)], &str); 5] = [
            (&[("STP_RELAY_TLS_CERT", "x")], "falta STP_RELAY_TLS_KEY_FILE"),
            (&[("STP_RELAY_TLS_KEY", "x")], "falta STP_RELAY_TLS_CERT_FILE"),
            (&[("STP_RELAY_CLIENT_CA", "x")], "faltan STP_RELAY_TLS_CERT_FILE"),
            (&[("STP_RELAY_TLS_CERT", "x"), ("STP_RELAY_TLS_KEY", "x")], "ningún certificado PEM"),
            (&[("STP_RELAY_BACKEND_URL", "https://b.mx"), ("STP_RELAY_BACKEND_CA", "x")], "ningún certificado PEM"),
        ];
        for (pares, motivo) in casos {
            assert!(error(pares).contains(motivo), "{pares:?}: {}", error(pares));
        }
    }

    #[test]
    fn limites_direcciones_y_nivel() {
        for (nombre, malo) in [
            ("STP_RELAY_MAX_CONNECTIONS", "0"),
            ("STP_RELAY_RATE_PER_MINUTE", "0"),
            ("STP_RELAY_RATE_BURST", "-1"),
            ("STP_RELAY_HEADER_TIMEOUT_SECONDS", "0"),
            ("STP_RELAY_BACKEND_TIMEOUT_SECONDS", "600"),
            ("STP_RELAY_BIND_ADDR", "8081"),
            ("STP_RELAY_HEALTH_ADDR", "0.0.0.0:8082"),
            ("STP_RELAY_LOG_LEVEL", "trace"),
            ("MODO_DEMO", "si"),
        ] {
            assert!(error(&[(nombre, malo)]).contains(nombre), "{nombre}={malo}");
        }
        let c = con(&[("STP_RELAY_LOG_LEVEL", "WARN"), ("STP_RELAY_HEALTH_ADDR", "[::1]:9")]).unwrap();
        assert_eq!((c.nivel, c.salud), (LevelFilter::WARN, "[::1]:9".parse().unwrap()));
    }
}
