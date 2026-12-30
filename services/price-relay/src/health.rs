//! `price-relay health`: la sonda del contenedor, que no trae curl. Pregunta
//! `GET /healthz` al relevo de esta máquina, con la misma configuración.

use std::{net::Ipv4Addr, sync::Arc, time::Duration};

use anyhow::{bail, Context};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio_rustls::{
    rustls::{
        self,
        client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
        crypto::{verify_tls12_signature, verify_tls13_signature, CryptoProvider},
        pki_types::{pem::PemObject, CertificateDer, ServerName, UnixTime},
        DigitallySignedStruct, SignatureScheme,
    },
    TlsConnector,
};

use crate::config::Config;

const TIMEOUT: Duration = Duration::from_secs(4);

/// Acepta solo el certificado configurado, byte por byte: la sonda no sabe con
/// qué nombre se emitió, y habla con la máquina local.
#[derive(Debug)]
struct Pinned {
    certificate: CertificateDer<'static>,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for Pinned {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if end_entity.as_ref() == self.certificate.as_ref() {
            return Ok(ServerCertVerified::assertion());
        }
        Err(rustls::Error::InvalidCertificate(rustls::CertificateError::ApplicationVerificationFailure))
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

async fn ask(mut stream: impl AsyncRead + AsyncWrite + Unpin) -> anyhow::Result<()> {
    stream.write_all(b"GET /healthz HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n").await?;
    let mut status = [0u8; 12];
    stream.read_exact(&mut status).await?;
    if &status != b"HTTP/1.1 200" {
        bail!("el relevo no contestó 200");
    }
    Ok(())
}

/// Falla si el relevo de esta máquina no contesta.
pub async fn probe(config: &Config) -> anyhow::Result<()> {
    let mut address = config.bind;
    if address.ip().is_unspecified() {
        address.set_ip(Ipv4Addr::LOCALHOST.into());
    }
    let check = async {
        let stream = tokio::net::TcpStream::connect(address).await.context("nadie escucha")?;
        let Some((cert, _)) = &config.tls else {
            return ask(stream).await;
        };
        #[allow(deprecated)] // La misma que el servidor (server.rs).
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let certificate = CertificateDer::from_pem_file(cert).context("PRICE_RELAY_TLS_CERT_FILE: PEM inválido")?;
        let client = rustls::ClientConfig::builder_with_provider(Arc::clone(&provider))
            .with_safe_default_protocol_versions()?
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(Pinned { certificate, provider }))
            .with_no_client_auth();
        let name = ServerName::from(address.ip());
        ask(TlsConnector::from(Arc::new(client)).connect(name, stream).await?).await
    };
    tokio::time::timeout(TIMEOUT, check).await.context("el relevo no contestó a tiempo")?
}
