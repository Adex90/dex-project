//! The price endpoint: `GET /v1/<SYMBOL>` serves the circuit's canonical object for the current price,
//! `{"symbol":"ETHUSD","price":3456.78,"ts":1767225600}`, or 503 and the reason when there is none (crate::sources).
//!
//! A second has one body. On mainnet two notaries have to sign the very same one, and each of them fetches it by itself.
//!
//! On testnet this is the "data provider" the notary vouches for. It is operated by Rothbard, and that is part of the
//! testnet's trusted bootstrap (docs/ORACLE.md). TLS is terminated in front of it, and its domain and TLS key root
//! define the providerId registered in ZkDecoOracle.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::extract::{Path, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use tokio::sync::{Mutex, RwLock};
use tokio::task::JoinSet;

use crate::body::CanonicalBody;
use crate::sources::{Instrument, Market, Quote, Rules, Source, SourceError};
use crate::{error_chain, unix_now};

#[derive(Clone, Debug)]
pub struct EndpointConfig {
    /// The one instrument served.
    pub instrument: Instrument,
    /// The sources polled, with their base URLs (tests point them at local stand-ins). Never shown: Chainlink's is the
    /// chain's RPC, whose URL may hold a key.
    pub sources: Vec<(Source, String)>,
    /// How often ETH is polled. DAI, half as often: it hardly moves, and the public APIs limit how often they answer.
    pub poll_interval: Duration,
    pub request_timeout: Duration,
    pub rules: Rules,
}

/// The latest quote of each source for each market, shared by the pollers and the handler.
#[derive(Default)]
pub struct Quotes(RwLock<HashMap<(Market, Source), Quote>>);

impl Quotes {
    pub async fn record(&self, quote: Quote) {
        self.0.write().await.insert((quote.market, quote.source), quote);
    }

    pub async fn snapshot(&self) -> Vec<Quote> {
        self.0.read().await.values().copied().collect()
    }
}

/// Asks one source once.
pub async fn fetch_quote(
    client: &reqwest::Client,
    source: Source,
    base: &str,
    market: Market,
) -> Result<Quote, SourceError> {
    let name = source.name();
    let upstream = |e: reqwest::Error| SourceError::Upstream(format!("{name}: {}", error_chain(&e.without_url())));
    let response = source.request(client, base, market).send().await.map_err(upstream)?;
    if !response.status().is_success() {
        return Err(SourceError::Upstream(format!("{name}: HTTP {}", response.status())));
    }
    let answer: serde_json::Value = response.json().await.map_err(upstream)?;
    let received_at = unix_now();
    let price = source.parse(&answer, received_at)?;
    Ok(Quote { market, source, price, received_at })
}

/// Polls every source of every market that the instrument needs, forever.
pub async fn poll_sources(quotes: Arc<Quotes>, client: reqwest::Client, config: EndpointConfig) {
    let mut markets = JoinSet::new();
    for &market in config.instrument.markets() {
        let sources = config.sources.iter().filter(|(source, _)| source.quotes(market)).cloned().collect();
        let every = if market == Market::EthUsd { config.poll_interval } else { 2 * config.poll_interval };
        markets.spawn(poll_market(Arc::clone(&quotes), client.clone(), market, sources, every));
    }
    markets.join_all().await;
}

/// A failing source keeps its last quote, which ages out under the rules' max age.
async fn poll_market(
    quotes: Arc<Quotes>,
    client: reqwest::Client,
    market: Market,
    sources: Vec<(Source, String)>,
    every: Duration,
) {
    let mut tick = tokio::time::interval(every);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_error: HashMap<Source, String> = HashMap::new();
    loop {
        tick.tick().await;
        let polls = sources.iter().map(|(source, base)| {
            let (client, source, base) = (client.clone(), *source, base.clone());
            async move { (source, fetch_quote(&client, source, &base, market).await) }
        });
        for (source, result) in futures_join_all(polls).await {
            match result {
                Ok(quote) => {
                    quotes.record(quote).await;
                    last_error.remove(&source);
                }
                Err(e) => {
                    let message = e.to_string();
                    if last_error.get(&source) != Some(&message) {
                        eprintln!("source of {}: {message}", market.name());
                        last_error.insert(source, message);
                    }
                }
            }
        }
    }
}

/// Runs the futures concurrently and collects their outputs in order (a small join_all without the futures crate).
async fn futures_join_all<F>(futures: impl IntoIterator<Item = F>) -> Vec<F::Output>
where
    F: std::future::Future + Send + 'static,
    F::Output: Send + 'static,
{
    let handles: Vec<_> = futures.into_iter().map(tokio::spawn).collect();
    let mut out = Vec::with_capacity(handles.len());
    for handle in handles {
        out.push(handle.await.expect("a source poll panicked"));
    }
    out
}

#[derive(Clone)]
struct AppState {
    quotes: Arc<Quotes>,
    instrument: Instrument,
    rules: Rules,
    /// The body served last: everybody who asks in the second that it is stamped with gets it.
    last: Arc<Mutex<Option<CanonicalBody>>>,
}

/// The endpoint's routes: `GET /v1/<symbol>` and `GET /healthz`.
pub fn router(quotes: Arc<Quotes>, config: &EndpointConfig) -> Router {
    Router::new().route("/v1/{symbol}", get(price)).route("/healthz", get(|| async { "ok" })).with_state(AppState {
        quotes,
        instrument: config.instrument,
        rules: config.rules,
        last: Arc::default(),
    })
}

async fn price(State(state): State<AppState>, Path(symbol): Path<String>) -> Response {
    if symbol != state.instrument.symbol() {
        return (StatusCode::NOT_FOUND, "unknown symbol").into_response();
    }
    match current(&state).await {
        Ok(body) => {
            let mut response = body.text().into_response();
            let headers = response.headers_mut();
            headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
            headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            response
        }
        Err(reason) => {
            (StatusCode::SERVICE_UNAVAILABLE, [(header::CACHE_CONTROL, "no-store")], format!("no price: {reason}"))
                .into_response()
        }
    }
}

/// This second's body: the first request of the second makes it, and the others get the same one.
async fn current(state: &AppState) -> Result<CanonicalBody, String> {
    let mut last = state.last.lock().await;
    let now = unix_now(); // read under the lock, so that no request can go back a second
    if let Some(body) = last.as_ref().filter(|body| body.observed_at() == now) {
        return Ok(body.clone());
    }
    let quotes = state.quotes.snapshot().await;
    let price = state.instrument.price(&quotes, now, &state.rules).map_err(|e| e.to_string())?;
    let body = CanonicalBody::new(state.instrument.symbol(), price, now).map_err(|e| e.to_string())?;
    *last = Some(body.clone());
    Ok(body)
}
