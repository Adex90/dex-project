//! El TLS que termina en el relay (y el mTLS), y el `https://` hacia el backend.

use std::sync::Arc;

use rustls::{
    pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName},
    ClientConfig, RootCertStore, ServerConfig,
};
use tokio_rustls::{TlsAcceptor, TlsConnector};

use crate::comun::*;

const CA: &[u8] = include_bytes!("../fixtures/pki/ca.der");
const OTRA_CA: &[u8] = include_bytes!("../fixtures/pki/otra-ca.der");
const SERVIDOR: (&[u8], &[u8]) =
    (include_bytes!("../fixtures/pki/servidor.der"), include_bytes!("../fixtures/pki/servidor-llave.der"));
const CLIENTE: (&[u8], &[u8]) =
    (include_bytes!("../fixtures/pki/cliente.der"), include_bytes!("../fixtures/pki/cliente-llave.der"));
const AJENO: (&[u8], &[u8]) =
    (include_bytes!("../fixtures/pki/ajeno.der"), include_bytes!("../fixtures/pki/ajeno-llave.der"));

fn cadena((certificado, llave): (&[u8], &[u8])) -> (Vec<CertificateDer<'static>>, PrivateKeyDer<'static>) {
    let llave = PrivateKeyDer::from(PrivatePkcs8KeyDer::from(llave.to_vec()));
    (vec![CertificateDer::from(certificado.to_vec())], llave)
}

/// Un cliente TLS que confía en la CA de prueba.
fn cliente(certificado: Option<(&[u8], &[u8])>) -> TlsConnector {
    let mut raices = RootCertStore::empty();
    raices.add(CertificateDer::from(CA.to_vec())).unwrap();
    let base = ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(raices);
    TlsConnector::from(Arc::new(match certificado.map(cadena) {
        None => base.with_no_client_auth(),
        Some((cadena, llave)) => base.with_client_auth_cert(cadena, llave).unwrap(),
    }))
}

/// La notificación por TLS. `None`: el relay rechazó la conexión.
async fn notificar_tls(relay: &Relay, desde: &str, certificado: Option<(&[u8], &[u8])>) -> Option<Contestacion> {
    let socket = conectar(desde, relay.direccion).await.ok()?;
    let flujo = cliente(certificado).connect(ServerName::try_from("localhost").unwrap(), socket).await.ok()?;
    conversar(flujo, &notificacion("inbound", ABONO.as_bytes())).await
}

#[tokio::test]
async fn el_tls_puede_terminar_en_el_relay() {
    let backend = Backend::iniciar(Modo::Normal).await;
    let (certificado, llave) = (pem_certificado(SERVIDOR.0), pem_llave(SERVIDOR.1));
    let relay =
        Relay::iniciar(&backend.url(), &[("STP_RELAY_TLS_CERT", &certificado), ("STP_RELAY_TLS_KEY", &llave)]).await;
    assert_eq!(notificar_tls(&relay, STP, None).await.unwrap().estado, 200);
    // El origen se exige igual, y sin TLS no hay servicio.
    assert_eq!(notificar_tls(&relay, EXTRANO, None).await, None);
    let en_claro = conectar(STP, relay.direccion).await.unwrap();
    assert_eq!(conversar(en_claro, &notificacion("inbound", ABONO.as_bytes())).await, None);
    assert_eq!(backend.recibidas().len(), 1);
}

#[tokio::test]
async fn con_mtls_solo_entra_el_certificado_de_stp() {
    let backend = Backend::iniciar(Modo::Normal).await;
    let (certificado, llave, ca) = (pem_certificado(SERVIDOR.0), pem_llave(SERVIDOR.1), pem_certificado(CA));
    let tls = [
        ("STP_RELAY_TLS_CERT", certificado.as_str()),
        ("STP_RELAY_TLS_KEY", llave.as_str()),
        ("STP_RELAY_CLIENT_CA", ca.as_str()),
    ];
    let relay = Relay::iniciar(&backend.url(), &tls).await;
    assert_eq!(notificar_tls(&relay, STP, Some(CLIENTE)).await.unwrap().estado, 200);
    assert_eq!(notificar_tls(&relay, STP, None).await, None, "sin certificado");
    assert_eq!(notificar_tls(&relay, STP, Some(AJENO)).await, None, "de otra CA");
    assert_eq!(notificar_tls(&relay, STP, Some(SERVIDOR)).await, None, "un certificado de servidor");
    // El certificado no sustituye a la lista de orígenes.
    assert_eq!(notificar_tls(&relay, EXTRANO, Some(CLIENTE)).await, None);
    assert_eq!(backend.recibidas().len(), 1);
    // La salud no pide certificado: solo está en el loopback.
    let vivo = conversar(conectar(STP, relay.salud).await.unwrap(), &peticion("GET", "/vivo", &[], b"")).await;
    assert_eq!(vivo.unwrap().estado, 200);
}

#[tokio::test]
async fn el_backend_por_https_debe_ser_el_backend() {
    let (cadena, llave) = cadena(SERVIDOR);
    let servidor = ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(cadena, llave)
        .unwrap();
    let backend = Backend::con_tls(Modo::Normal, Some(TlsAcceptor::from(Arc::new(servidor)))).await;
    let puerto = backend.direccion.port();
    let ca = pem_certificado(CA);
    for host in ["localhost", "127.0.0.1"] {
        let relay = Relay::iniciar(&format!("https://{host}:{puerto}"), &[("STP_RELAY_BACKEND_CA", &ca)]).await;
        assert_eq!(notificar(&relay, "inbound", ABONO.as_bytes()).await.estado, 200, "{host}");
    }
    assert_eq!(backend.recibidas().len(), 2);
    // Otra CA, las raíces públicas o texto plano: nada se envía.
    let otra = pem_certificado(OTRA_CA);
    let https = format!("https://localhost:{puerto}");
    for (url, pares) in
        [(&https, vec![("STP_RELAY_BACKEND_CA", otra.as_str())]), (&https, vec![]), (&backend.url(), vec![])]
    {
        let relay = Relay::iniciar(url, &pares).await;
        assert_eq!(notificar(&relay, "inbound", ABONO.as_bytes()).await.estado, 502, "{url} {pares:?}");
    }
    assert_eq!(backend.recibidas().len(), 2);
}
