//! El binario del relevo. Todavía no trae la integración con ningún proveedor:
//! sin ella (y sin el modo de desarrollo) no arranca, para no servir precios
//! que no son del mercado.
//!
//! ```text
//! price-relay          atiende
//! price-relay health   sonda del relevo de esta máquina; 0 solo si contesta
//! ```

use std::sync::Arc;

use price_relay::{probe, serve, tls_acceptor, Config, PriceUpstream, Relay};

/// Aquí se conecta el proveedor contratado. Con dos o más, `CrossChecked` los
/// compara y no publica un precio que nadie más confirme.
fn upstream(config: &Config) -> anyhow::Result<Arc<dyn PriceUpstream>> {
    let Some(prices) = config.mock else {
        anyhow::bail!(
            "no hay proveedor de precios: implementa PriceUpstream para el contratado (o, solo en desarrollo, \
             compila con --features dev-mock y define PRICE_RELAY_DEV_MOCK=true)"
        );
    };
    #[cfg(feature = "dev-mock")]
    {
        tracing::warn!("PRICE_RELAY_DEV_MOCK: precios fijos de desarrollo, no son del mercado");
        Ok(Arc::new(price_relay::StaticMockUpstream { xau_usd: prices.xau_usd, usd_mxn: prices.usd_mxn }))
    }
    #[cfg(not(feature = "dev-mock"))]
    {
        let _ = prices;
        anyhow::bail!("PRICE_RELAY_DEV_MOCK necesita un binario compilado con --features dev-mock")
    }
}

async fn shutdown() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        if let Ok(mut terminate) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = terminate.recv() => {}
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();
    let config = Config::from_vars(|name| std::env::var(name).ok())?;
    match std::env::args().nth(1).as_deref() {
        None => {}
        Some("health") => return probe(&config).await,
        Some(_) => anyhow::bail!("uso: price-relay [health]"),
    }
    let tls = config.tls.as_ref().map(|(cert, key)| tls_acceptor(cert, key)).transpose()?;
    let relay =
        Arc::new(Relay::new(upstream(&config)?, config.api_key.clone(), config.max_age_seconds, config.max_per_minute));
    let listener = tokio::net::TcpListener::bind(config.bind).await?;
    tracing::info!(direccion = %config.bind, tls = tls.is_some(), "relevo de precios escuchando");
    serve(listener, relay, tls, shutdown()).await?;
    Ok(())
}
