//! Test stand-ins: AWS KMS (its real wire protocol, so the production AwsSigner code path runs), the three exchanges,
//! the price endpoint as the notary sees it, and a recording chain.
#![allow(dead_code)] // each test binary uses a part

use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use alloy::primitives::{Address, B256, Bytes, U256, keccak256};
use axum::Router;
use axum::body::Bytes as Body;
use axum::extract::{RawQuery, Request, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use k256::ecdsa::signature::hazmat::PrehashSigner;
use k256::ecdsa::{Signature, SigningKey};
use k256::pkcs8::EncodePublicKey;
use serde_json::{Value, json};
use zk_oracle::body::{CanonicalBody, Price};
use zk_oracle::chain::{Attestation, ChainError, FeedChain, FeedSetup, Held, Pushed};
use zk_oracle::commit::{det, query_commitment};
use zk_oracle::kms::{self, KmsConfig};
use zk_oracle::notary_service::{self, Notary, NotaryConfig};
use zk_oracle::prover::Prover;
use zk_oracle::sources::{CHAINLINK_DAI_USD, Market, Source};
use zk_oracle::unix_now;

/// The testnet fixtures' provider id and query salt (circuits/scripts/gen-feed-fixtures.mjs).
pub fn provider_id() -> B256 {
    B256::from(det("StrawberrySwap.testnet.price-endpoint"))
}

pub fn salt() -> U256 {
    det("StrawberrySwap.testnet.ETHUSD.salt")
}

pub fn ethusd_commitment() -> B256 {
    commitment_to("ETHUSD")
}

pub fn commitment_to(symbol: &str) -> B256 {
    query_commitment(symbol.as_bytes().try_into().unwrap(), salt()).unwrap()
}

/// Serves `app` on a free local port until the test's runtime ends.
pub async fn serve(app: Router) -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    address
}

/// A deterministic key for tests, derived from a label. Test-only: no real key is ever written down.
pub fn test_key(label: &str) -> SigningKey {
    SigningKey::from_bytes(&keccak256(label.as_bytes()).0.into()).unwrap()
}

pub fn address_of(key: &SigningKey) -> Address {
    Address::from_public_key(key.verifying_key())
}

// ---------------------------------------------------------------------------------------------------------------------
// AWS KMS
// ---------------------------------------------------------------------------------------------------------------------

/// AWS KMS over its awsJson1.1 protocol: GetPublicKey (DER SubjectPublicKeyInfo) and Sign (MessageType DIGEST,
/// ECDSA_SHA_256, DER signature), with KMS's error shape for anything else.
pub struct FakeKms {
    pub url: String,
    state: Arc<KmsState>,
}

struct KmsState {
    keys: HashMap<String, SigningKey>,
    /// Answer with the high-s twin of each signature, as KMS may: the signer must normalize it.
    high_s: AtomicBool,
    signed: Mutex<Vec<(String, B256)>>,
    public_key_reads: AtomicUsize,
}

impl FakeKms {
    pub async fn start(keys: &[(&str, SigningKey)]) -> Self {
        let state = Arc::new(KmsState {
            keys: keys.iter().map(|(id, key)| (id.to_string(), key.clone())).collect(),
            high_s: AtomicBool::new(false),
            signed: Mutex::new(Vec::new()),
            public_key_reads: AtomicUsize::new(0),
        });
        let address = serve(Router::new().route("/", post(kms_api)).with_state(Arc::clone(&state))).await;
        Self { url: format!("http://{address}"), state }
    }

    /// A client configuration for one of the keys (static test credentials, no AWS account involved).
    pub fn config(&self, key_id: &str) -> KmsConfig {
        KmsConfig {
            key_id: key_id.to_string(),
            endpoint: Some(self.url.clone()),
            region: Some("us-east-1".into()),
            static_credentials: Some(("AKIDFAKEKMSTEST".into(), "fake-kms-test-secret".into())),
        }
    }

    pub fn set_high_s(&self, on: bool) {
        self.state.high_s.store(on, Ordering::SeqCst);
    }

    /// The digests signed so far, with the key that signed each.
    pub fn signed(&self) -> Vec<(String, B256)> {
        self.state.signed.lock().unwrap().clone()
    }

    pub fn public_key_reads(&self) -> usize {
        self.state.public_key_reads.load(Ordering::SeqCst)
    }
}

fn kms_reply(status: StatusCode, body: Value) -> Response {
    (status, [(header::CONTENT_TYPE, "application/x-amz-json-1.1")], body.to_string()).into_response()
}

fn kms_error(kind: &str, message: &str) -> Response {
    let mut response = kms_reply(StatusCode::BAD_REQUEST, json!({ "__type": kind, "message": message }));
    response.headers_mut().insert("x-amzn-errortype", kind.parse().unwrap());
    response
}

async fn kms_api(State(state): State<Arc<KmsState>>, headers: HeaderMap, body: Body) -> Response {
    let target = headers.get("x-amz-target").and_then(|v| v.to_str().ok()).unwrap_or_default();
    if headers.get(header::AUTHORIZATION).is_none() {
        return kms_error("MissingAuthenticationTokenException", "unsigned request");
    }
    let Ok(request) = serde_json::from_slice::<Value>(&body) else {
        return kms_error("SerializationException", "not JSON");
    };
    let key_id = request["KeyId"].as_str().unwrap_or_default();
    let Some(key) = state.keys.get(key_id) else {
        return kms_error("NotFoundException", &format!("Key '{key_id}' does not exist"));
    };
    let arn = format!("arn:aws:kms:us-east-1:000000000000:key/{key_id}");
    match target {
        "TrentService.GetPublicKey" => {
            state.public_key_reads.fetch_add(1, Ordering::SeqCst);
            let der = k256::PublicKey::from(key.verifying_key()).to_public_key_der().unwrap();
            kms_reply(
                StatusCode::OK,
                json!({
                    "KeyId": arn,
                    "PublicKey": B64.encode(der.as_bytes()),
                    "KeySpec": "ECC_SECG_P256K1",
                    "CustomerMasterKeySpec": "ECC_SECG_P256K1",
                    "KeyUsage": "SIGN_VERIFY",
                    "SigningAlgorithms": ["ECDSA_SHA_256"],
                }),
            )
        }
        "TrentService.Sign" => {
            if request["MessageType"] != "DIGEST" || request["SigningAlgorithm"] != "ECDSA_SHA_256" {
                return kms_error("ValidationException", "expected a DIGEST signed with ECDSA_SHA_256");
            }
            let digest = match request["Message"].as_str().map(|m| B64.decode(m)) {
                Some(Ok(digest)) if digest.len() == 32 => digest,
                _ => return kms_error("ValidationException", "a digest is 32 bytes"),
            };
            let signature: Signature = key.sign_prehash(&digest).unwrap();
            let signature = if state.high_s.load(Ordering::SeqCst) {
                Signature::from_scalars(signature.r(), -signature.s()).unwrap()
            } else {
                signature
            };
            state.signed.lock().unwrap().push((key_id.to_string(), B256::from_slice(&digest)));
            kms_reply(
                StatusCode::OK,
                json!({
                    "KeyId": arn,
                    "Signature": B64.encode(signature.to_der().as_bytes()),
                    "SigningAlgorithm": "ECDSA_SHA_256",
                }),
            )
        }
        other => kms_error("UnknownOperationException", other),
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// The endpoint's sources
// ---------------------------------------------------------------------------------------------------------------------

type Prices = Arc<Mutex<HashMap<(Market, Source), String>>>;

/// All the public sources of the endpoint on one local server: three exchanges' tickers, and a chain's RPC with Chainlink's
/// DAI / USD. One without a price answers 503.
#[derive(Clone)]
pub struct FakeExchanges {
    pub base: String,
    prices: Prices,
}

/// A price with eight decimals, as an integer.
fn eight_decimals(price: &str) -> u128 {
    Price::parse_quote(price).unwrap().units() / 100
}

async fn quote(prices: Prices, market: Market, source: Source) -> Response {
    let Some(price) = prices.lock().unwrap().get(&(market, source)).cloned() else {
        return (StatusCode::SERVICE_UNAVAILABLE, "down").into_response();
    };
    axum::Json(match source {
        Source::Coinbase => json!({ "price": price, "time": "2026-11-16T00:00:00Z" }),
        Source::Kraken => json!({ "error": [], "result": { "PAIR": { "c": [price, "0.010"] } } }),
        Source::Bitstamp => json!({ "last": price, "timestamp": "1779000000" }),
        Source::Chainlink => {
            let words = [1, eight_decimals(&price), 1, unix_now().into(), 1].map(|w| U256::from(w).to_be_bytes::<32>());
            json!({ "jsonrpc": "2.0", "id": 1, "result": alloy::hex::encode_prefixed(words.concat()) })
        }
    })
    .into_response()
}

/// A string as a contract returns it (at most 32 bytes).
pub fn abi_string(text: &str) -> String {
    format!("0x{:064x}{:064x}{:0<64}", 32, text.len(), alloy::hex::encode(text))
}

/// `eth_call` to Chainlink's feed, which is the only contract there.
async fn rpc(State(prices): State<Prices>, axum::Json(request): axum::Json<Value>) -> Response {
    let call = &request["params"][0];
    let there = call["to"].as_str().and_then(|to| to.parse().ok()) == Some(CHAINLINK_DAI_USD);
    let result = match call["data"].as_str() {
        Some("0xfeaf968c") if there => return quote(prices, Market::DaiUsd, Source::Chainlink).await,
        Some("0x7284e416") if there => abi_string("DAI / USD"),
        Some("0x313ce567") if there => format!("0x{:064x}", 8),
        _ => "0x".to_string(),
    };
    axum::Json(json!({ "jsonrpc": "2.0", "id": 1, "result": result })).into_response()
}

impl FakeExchanges {
    pub async fn start() -> Self {
        let prices = Prices::default();
        // Coinbase's way: a client that does not say what it is gets nothing.
        let ticker = |market, source| {
            get(move |State(prices): State<Prices>, headers: HeaderMap| async move {
                if headers.get(header::USER_AGENT).is_none() {
                    return (StatusCode::BAD_REQUEST, "User-Agent header is required.").into_response();
                }
                quote(prices, market, source).await
            })
        };
        let kraken = async |State(prices): State<Prices>, RawQuery(query): RawQuery| match query.as_deref() {
            Some("pair=ETHUSD") => quote(prices, Market::EthUsd, Source::Kraken).await,
            Some("pair=DAIUSD") => quote(prices, Market::DaiUsd, Source::Kraken).await,
            _ => axum::Json(json!({ "error": ["EQuery:Unknown asset pair"] })).into_response(),
        };
        let app = Router::new()
            .route("/products/ETH-USD/ticker", ticker(Market::EthUsd, Source::Coinbase))
            .route("/products/USDS-USD/ticker", ticker(Market::DaiUsd, Source::Coinbase))
            .route("/0/public/Ticker", get(kraken))
            .route("/api/v2/ticker/ethusd/", ticker(Market::EthUsd, Source::Bitstamp))
            .route("/rpc", post(rpc))
            .with_state(Arc::clone(&prices));
        let address = serve(app).await;
        Self { base: format!("http://{address}"), prices }
    }

    pub fn set(&self, market: Market, source: Source, price: Option<&str>) {
        let mut prices = self.prices.lock().unwrap();
        match price {
            Some(p) => prices.insert((market, source), p.to_string()),
            None => prices.remove(&(market, source)),
        };
    }

    /// ETH, in dollars.
    pub fn set_all(&self, coinbase: Option<&str>, kraken: Option<&str>, bitstamp: Option<&str>) {
        for (source, price) in [(Source::Coinbase, coinbase), (Source::Kraken, kraken), (Source::Bitstamp, bitstamp)] {
            self.set(Market::EthUsd, source, price);
        }
    }

    pub fn set_dai(&self, coinbase: Option<&str>, kraken: Option<&str>, chainlink: Option<&str>) {
        for (source, price) in [(Source::Coinbase, coinbase), (Source::Kraken, kraken), (Source::Chainlink, chainlink)]
        {
            self.set(Market::DaiUsd, source, price);
        }
    }

    pub fn sources(&self) -> Vec<(Source, String)> {
        let base = |source| if source == Source::Chainlink { format!("{}/rpc", self.base) } else { self.base.clone() };
        Source::ALL.iter().map(|&source| (source, base(source))).collect()
    }

    /// For the endpoint's `--sources`, the ones of its symbol.
    pub fn list(&self, symbol: &str) -> String {
        let instrument = zk_oracle::sources::Instrument::from_symbol(symbol).unwrap();
        let needed = |source: Source| instrument.markets().iter().any(|&market| source.quotes(market));
        let list = self.sources().into_iter().filter(|(source, _)| needed(*source));
        list.map(|(source, base)| format!("{}={base}", source.name())).collect::<Vec<_>>().join(",")
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// The price endpoint, as the notary fetches it
// ---------------------------------------------------------------------------------------------------------------------

#[derive(Clone)]
enum Served {
    Body(Vec<u8>),
    /// The canonical ETHUSD body of this price, stamped with the time of each request (as the endpoint serves it).
    Live(String),
    /// These bodies, one for each request, and `Live` after them.
    Next(VecDeque<String>, String),
    Status(StatusCode),
    Redirect(String),
}

type ProviderState = (Arc<Mutex<Served>>, Arc<AtomicUsize>, Arc<Mutex<Duration>>);

/// Serves `GET /v1/<anything>` with whatever the test sets: a body, an error status or a redirect.
#[derive(Clone)]
pub struct Provider {
    pub base: String,
    served: Arc<Mutex<Served>>,
    pub requests: Arc<AtomicUsize>,
    /// When it was last asked, since 1970.
    last: Arc<Mutex<Duration>>,
}

impl Provider {
    pub async fn start() -> Self {
        let served = Arc::new(Mutex::new(Served::Status(StatusCode::SERVICE_UNAVAILABLE)));
        let requests = Arc::new(AtomicUsize::new(0));
        let last = Arc::default();
        let state = (Arc::clone(&served), Arc::clone(&requests), Arc::clone(&last));
        let app = Router::new()
            .route(
                "/v1/{symbol}",
                get(|State((served, requests, last)): State<ProviderState>| async move {
                    requests.fetch_add(1, Ordering::SeqCst);
                    *last.lock().unwrap() = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
                    let served = match &mut *served.lock().unwrap() {
                        Served::Next(bodies, then) => match bodies.pop_front() {
                            Some(body) => Served::Body(body.into_bytes()),
                            None => Served::Live(then.clone()),
                        },
                        other => other.clone(),
                    };
                    match served {
                        Served::Next(..) => unreachable!("one of its bodies, or live"),
                        Served::Body(body) => ([(header::CONTENT_TYPE, "application/json")], body).into_response(),
                        Served::Live(price) => {
                            let price = Price::parse_quote(&price).unwrap();
                            let body = CanonicalBody::new("ETHUSD", price, unix_now()).unwrap().text();
                            ([(header::CONTENT_TYPE, "application/json")], body).into_response()
                        }
                        Served::Status(status) => (status, "unavailable").into_response(),
                        Served::Redirect(to) => (StatusCode::FOUND, [(header::LOCATION, to)]).into_response(),
                    }
                }),
            )
            .with_state(state);
        let address = serve(app).await;
        Self { base: format!("http://{address}"), served, requests, last }
    }

    pub fn last_asked(&self) -> Duration {
        *self.last.lock().unwrap()
    }

    pub fn url(&self) -> String {
        format!("{}/v1/ETHUSD", self.base)
    }

    pub fn serve(&self, body: impl Into<Vec<u8>>) {
        *self.served.lock().unwrap() = Served::Body(body.into());
    }

    /// Serve `price`, stamped afresh on each request.
    pub fn live(&self, price: &str) {
        *self.served.lock().unwrap() = Served::Live(price.to_string());
    }

    /// Serve these bodies, one for each of the next requests, and then `price` live.
    pub fn serve_next(&self, bodies: &[&str], price: &str) {
        let bodies = bodies.iter().map(|b| b.to_string()).collect();
        *self.served.lock().unwrap() = Served::Next(bodies, price.to_string());
    }

    pub fn requests(&self) -> usize {
        self.requests.load(Ordering::SeqCst)
    }

    pub fn fail(&self, status: StatusCode) {
        *self.served.lock().unwrap() = Served::Status(status);
    }

    pub fn redirect(&self, to: &str) {
        *self.served.lock().unwrap() = Served::Redirect(to.to_string());
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Notaries
// ---------------------------------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
pub enum Switch {
    Up,
    /// It answers nothing but errors.
    Down,
    /// It takes requests and never answers.
    Hung,
}

/// The real notary service, its key in a stand-in KMS, behind a switch.
pub struct RunningNotary {
    pub url: String,
    pub address: Address,
    switch: Arc<Mutex<Switch>>,
}

impl RunningNotary {
    pub async fn start(key: &str, provider: &Provider) -> Self {
        let key = test_key(key);
        let address = address_of(&key);
        let kms = FakeKms::start(&[("notary-key", key)]).await;
        let config = NotaryConfig {
            provider_url: provider.url(),
            provider_id: provider_id(),
            symbol: *b"ETHUSD",
            max_age_secs: 60,
            max_ahead_secs: 2,
            request_timeout: Duration::from_secs(2),
            allow_http: true,
        };
        let notary = Notary::new(config, kms::signer(&kms.config("notary-key"), None).await.unwrap()).unwrap();
        let switch = Arc::new(Mutex::new(Switch::Up));
        let gate = middleware::from_fn_with_state(Arc::clone(&switch), behind_a_switch);
        let app = notary_service::router(Arc::new(notary)).layer(gate);
        Self { url: format!("http://{}", serve(app).await), address, switch }
    }

    pub fn set(&self, to: Switch) {
        *self.switch.lock().unwrap() = to;
    }
}

async fn behind_a_switch(State(switch): State<Arc<Mutex<Switch>>>, request: Request, next: Next) -> Response {
    let now = *switch.lock().unwrap();
    match now {
        Switch::Up => next.run(request).await,
        Switch::Down => (StatusCode::INTERNAL_SERVER_ERROR, "down").into_response(),
        Switch::Hung => std::future::pending().await,
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// The chain's node
// ---------------------------------------------------------------------------------------------------------------------

/// What a public node does now and then with a request.
#[derive(Clone, Copy, Debug)]
pub enum Trouble {
    /// It does not take it.
    Refused,
    /// It takes it, and what it answers never arrives.
    Lost,
    /// It never answers.
    Silent,
}

/// What stands in front of a public node: `trouble` happens once each, in order, to the requests with that method.
pub async fn gateway(node: &str, trouble: &[(&'static str, Trouble)]) -> String {
    let trouble = Arc::new(Mutex::new(VecDeque::from(trouble.to_vec())));
    let (node, http) = (node.to_string(), reqwest::Client::new());
    let app = Router::new().route(
        "/",
        post(async move |request: Body| {
            let what = {
                let mut trouble = trouble.lock().unwrap();
                let method = trouble.front().map(|(method, _)| format!("\"method\":\"{method}\""));
                let hit = method.is_some_and(|method| String::from_utf8_lossy(&request).contains(&method));
                hit.then(|| trouble.pop_front().unwrap().1)
            };
            match what {
                Some(Trouble::Silent) => std::future::pending().await,
                Some(Trouble::Refused) => return StatusCode::BAD_GATEWAY.into_response(),
                Some(Trouble::Lost) | None => {}
            }
            let answer =
                http.post(&node).header("content-type", "application/json").body(request).send().await.unwrap();
            let answer = answer.bytes().await.unwrap();
            if what.is_some() { StatusCode::BAD_GATEWAY.into_response() } else { answer.into_response() }
        }),
    );
    format!("http://{}", serve(app).await)
}

// ---------------------------------------------------------------------------------------------------------------------
// Prover and chain
// ---------------------------------------------------------------------------------------------------------------------

pub fn crate_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

/// The real prover: node, circuits/scripts/prove-zkdeco.mjs and the committed artifacts in zk/.
pub fn prover() -> Prover {
    let circuits = crate_dir().join("../circuits");
    assert!(
        circuits.join("node_modules/snarkjs").is_dir(),
        "snarkjs is missing: run `npm ci` in strawberryswap/circuits"
    );
    Prover::new(
        "node".into(),
        circuits.join("scripts/prove-zkdeco.mjs"),
        &crate_dir().join("zk"),
        Duration::from_secs(120),
    )
}

pub fn zk_dir() -> PathBuf {
    crate_dir().join("zk")
}

pub fn read(path: &Path) -> String {
    std::fs::read_to_string(path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

/// A chain that records what the relayer does. Preflight answers are scripted (default: accepted).
pub struct MockChain {
    pub setup: FeedSetup,
    pub held: Mutex<Held>,
    pub preflight_answers: Mutex<VecDeque<Result<(), ChainError>>>,
    pub preflights: AtomicUsize,
    pub submitted: Mutex<Vec<(Attestation, Bytes)>>,
    /// It takes questions and never answers.
    pub stuck: AtomicBool,
}

impl MockChain {
    pub fn new(notary: Address) -> Self {
        Self {
            setup: FeedSetup {
                provider_id: provider_id(),
                query_commitment: ethusd_commitment(),
                notaries: vec![notary],
                threshold: U256::from(1),
                max_submission_delay: 30,
            },
            held: Mutex::new(Held { observed_at: 0, quote_ok: true }),
            preflight_answers: Mutex::new(VecDeque::new()),
            preflights: AtomicUsize::new(0),
            submitted: Mutex::new(Vec::new()),
            stuck: AtomicBool::new(false),
        }
    }

    pub fn answer_preflight(&self, answer: Result<(), ChainError>) {
        self.preflight_answers.lock().unwrap().push_back(answer);
    }

    pub fn submitted(&self) -> Vec<(Attestation, Bytes)> {
        self.submitted.lock().unwrap().clone()
    }
}

impl FeedChain for MockChain {
    async fn setup(&self) -> Result<FeedSetup, ChainError> {
        Ok(self.setup.clone())
    }

    async fn held(&self) -> Result<Held, ChainError> {
        if self.stuck.load(Ordering::SeqCst) {
            std::future::pending::<()>().await;
        }
        Ok(*self.held.lock().unwrap())
    }

    async fn preflight(&self, _: &Attestation, _: &Bytes) -> Result<(), ChainError> {
        self.preflights.fetch_add(1, Ordering::SeqCst);
        self.preflight_answers.lock().unwrap().pop_front().unwrap_or(Ok(()))
    }

    async fn submit(&self, attestation: &Attestation, proof: &Bytes) -> Result<Pushed, ChainError> {
        let mut submitted = self.submitted.lock().unwrap();
        submitted.push((attestation.clone(), proof.clone()));
        self.held.lock().unwrap().observed_at = attestation.observedAt;
        Ok(Pushed { tx_hash: keccak256(proof), gas_used: 259_974, block: submitted.len() as u64 })
    }
}
