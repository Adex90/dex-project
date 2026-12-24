//! The price endpoint over stand-in exchanges: it serves the canonical body of the median of fresh, agreeing quotes,
//! the same one for a whole second, and nothing (503) when the quotes do not support a price.

mod common;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::http::{StatusCode, header};
use common::FakeExchanges;
use zk_oracle::body::CanonicalBody;
use zk_oracle::endpoint::{self, EndpointConfig, Quotes};
use zk_oracle::sources::{Instrument, Market, Rules, Source};
use zk_oracle::unix_now;

struct Endpoint {
    symbol: &'static str,
    url: String,
    exchanges: FakeExchanges,
    http: reqwest::Client,
}

/// The testnet's: ETH in dollars.
async fn endpoint(max_age_secs: u64) -> Endpoint {
    endpoint_of("ETHUSD", max_age_secs).await
}

async fn endpoint_of(symbol: &'static str, max_age_secs: u64) -> Endpoint {
    let exchanges = FakeExchanges::start().await;
    let config = EndpointConfig {
        instrument: Instrument::from_symbol(symbol).unwrap(),
        sources: exchanges.sources(),
        poll_interval: Duration::from_millis(50),
        request_timeout: Duration::from_secs(1),
        rules: Rules { max_age_secs, ..Rules::DEFAULT },
    };
    let quotes = Arc::new(Quotes::default());
    tokio::spawn(endpoint::poll_sources(Arc::clone(&quotes), reqwest::Client::new(), config.clone()));
    let address = common::serve(endpoint::router(quotes, &config)).await;
    Endpoint { symbol, url: format!("http://{address}"), exchanges, http: reqwest::Client::new() }
}

impl Endpoint {
    async fn get(&self, path: &str) -> reqwest::Response {
        self.http.get(format!("{}{path}", self.url)).send().await.unwrap()
    }

    /// Polls until the endpoint's answer matches `want` (the pollers run every 50 ms), or fails after 5 s.
    async fn until(&self, want: impl Fn(StatusCode, &str) -> bool) -> (StatusCode, String) {
        let mut last = (StatusCode::IM_A_TEAPOT, String::new());
        for _ in 0..100 {
            let response = self.get(&format!("/v1/{}", self.symbol)).await;
            let status = response.status();
            let text = response.text().await.unwrap();
            if want(status, &text) {
                return (status, text);
            }
            last = (status, text);
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the endpoint kept answering {last:?}");
    }

    async fn price(&self, want: &str) -> CanonicalBody {
        let want = format!("\"price\":{want},");
        let (_, text) = self.until(|status, text| status == StatusCode::OK && text.contains(&want)).await;
        CanonicalBody::parse(text.as_bytes()).unwrap()
    }

    async fn no_price(&self) -> String {
        self.until(|status, _| status == StatusCode::SERVICE_UNAVAILABLE).await.1
    }
}

#[tokio::test]
async fn it_serves_the_canonical_body_of_the_median() {
    let endpoint = endpoint(10).await;
    endpoint.exchanges.set_all(Some("3456.70"), Some("3456.78000"), Some("3456.90"));
    let body = endpoint.price("3456.78").await;
    assert_eq!(body.symbol_str(), "ETHUSD");
    assert!(body.observed_at().abs_diff(unix_now()) <= 1);
    assert_eq!(body.text(), format!("{{\"symbol\":\"ETHUSD\",\"price\":3456.78,\"ts\":{}}}", body.observed_at()));

    let response = endpoint.get("/v1/ETHUSD").await;
    assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(endpoint.get("/v1/BTCUSD").await.status(), StatusCode::NOT_FOUND);
    assert_eq!(endpoint.get("/healthz").await.text().await.unwrap(), "ok");
}

#[tokio::test]
async fn two_of_three_suffice_and_an_outlier_is_ignored() {
    let endpoint = endpoint(10).await;
    // Kraken down: the median of two is their midpoint.
    endpoint.exchanges.set_all(Some("3456.00"), None, Some("3457.00"));
    endpoint.price("3456.5").await;
    // Bitstamp 10 % off the median (3456.20): dropped, and the price is the median of the two that agree.
    endpoint.exchanges.set_all(Some("3456.00"), Some("3456.20"), Some("3801.60"));
    endpoint.price("3456.1").await;
}

#[tokio::test]
async fn it_fails_closed() {
    let endpoint = endpoint(1).await;
    endpoint.exchanges.set_all(Some("3456.00"), Some("3456.20"), Some("3456.40"));
    endpoint.price("3456.2").await;

    // One source left: no price, rather than one exchange's word.
    endpoint.exchanges.set_all(Some("3456.00"), None, None);
    let reason = endpoint.no_price().await;
    assert!(reason.starts_with("no price"), "{reason}");

    // Two sources that disagree by more than 1 %: no price.
    endpoint.exchanges.set_all(Some("3456.00"), None, Some("3600.00"));
    endpoint.no_price().await;

    // Malformed tickers count as down.
    endpoint.exchanges.set_all(Some("3456.00"), Some("-1"), Some("NaN"));
    endpoint.no_price().await;

    // And everything comes back once two sources agree again.
    endpoint.exchanges.set_all(Some("3456.00"), Some("3456.10"), None);
    endpoint.price("3456.05").await;
}

/// Two notaries have to sign the same body, and each fetches it by itself: whatever the market does within a second, all
/// who ask in it get one answer.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_second_has_one_body() {
    let endpoint = Arc::new(endpoint(10).await);
    endpoint.exchanges.set_all(Some("3400"), Some("3400"), Some("3400"));
    endpoint.price("3400.0").await;
    let until = Instant::now() + Duration::from_millis(3_200);
    let market = tokio::spawn({
        let exchanges = endpoint.exchanges.clone();
        async move {
            for cents in 0.. {
                let price = format!("34{:02}.{:02}", cents / 100 % 100, cents % 100);
                exchanges.set_all(Some(&price), Some(&price), Some(&price));
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }
    });
    let asking: Vec<_> = (0..4)
        .map(|_| {
            let endpoint = Arc::clone(&endpoint);
            tokio::spawn(async move {
                let mut seen = Vec::new();
                while Instant::now() < until {
                    let text = endpoint.get("/v1/ETHUSD").await.text().await.unwrap();
                    seen.push(CanonicalBody::parse(text.as_bytes()).unwrap());
                }
                seen
            })
        })
        .collect();
    let mut bodies: HashMap<u64, CanonicalBody> = HashMap::new();
    let mut answers = 0;
    for one in asking {
        for body in one.await.unwrap() {
            answers += 1;
            let first = bodies.entry(body.observed_at()).or_insert_with(|| body.clone());
            assert_eq!(first.text(), body.text(), "one second, one body");
        }
    }
    market.abort();
    let prices: std::collections::HashSet<_> = bodies.values().map(|b| b.price_wad()).collect();
    assert!(bodies.len() >= 3 && prices.len() >= 3, "the price does change between seconds: {bodies:?}");
    assert!(answers > 100, "{answers}");
}

/// Mainnet's: ETH in DAI. The price follows both, and stops when DAI is not worth a dollar or nobody knows what it is worth.
#[tokio::test]
async fn in_dai_it_stops_when_dai_is_not_a_dollar() {
    let endpoint = endpoint_of("ETHDAI", 2).await;
    let exchanges = &endpoint.exchanges;
    exchanges.set_all(Some("3456.78"), Some("3456.78"), Some("3456.78"));
    exchanges.set_dai(Some("0.9990"), Some("0.9990"), Some("0.9990"));
    let body = endpoint.price("3460.2402402402").await;
    assert_eq!(body.symbol_str(), "ETHDAI");
    assert_eq!(endpoint.get("/v1/ETHUSD").await.status(), StatusCode::NOT_FOUND);
    // Coinbase does not trade it any more: the other two are enough.
    exchanges.set_dai(None, Some("0.9812"), Some("0.9814"));
    endpoint.price("3522.6536227453").await;
    // More than 2 % away.
    exchanges.set_dai(None, Some("0.9700"), Some("0.9702"));
    let why =
        endpoint.until(|status, text| status == StatusCode::SERVICE_UNAVAILABLE && text.contains("DAI is")).await.1;
    assert_eq!(why, "no price: DAI is at $0.9701, more than 2 % away from a dollar");
    // Back, and back too much.
    exchanges.set_dai(None, Some("1.0"), Some("1.0"));
    endpoint.price("3456.78").await;
    exchanges.set_dai(None, Some("1.0300"), Some("1.0300"));
    endpoint.no_price().await;
    // Its sources disagree, or there is one left.
    exchanges.set_dai(None, Some("1.0150"), Some("0.9850"));
    let why = endpoint.until(|_, text| text.contains("disagree")).await.1;
    assert_eq!(why, "no price: DAI-USD: the sources disagree: 0 near the median, 2 required");
    exchanges.set_dai(None, None, Some("1.0"));
    endpoint.until(|_, text| text.contains("DAI-USD: 1 fresh quotes")).await;
    exchanges.set_dai(Some("1.0"), None, Some("1.0"));
    endpoint.price("3456.78").await;
    // The exchanges halt with their last trade in the ticker, and Chainlink goes on.
    exchanges.set_dai(Some("1.0"), Some("1.0"), Some("0.9100"));
    let why = endpoint.no_price().await;
    assert_eq!(why, "no price: DAI is at $0.91, more than 2 % away from a dollar");
}

/// Chainlink's feed is found by its address: on another chain there is something else there, or nothing.
#[tokio::test]
async fn chainlinks_feed_is_checked_before_it_is_used() {
    let http = reqwest::Client::new();
    let exchanges = FakeExchanges::start().await;
    Source::Chainlink.check(&http, &format!("{}/rpc", exchanges.base)).await.unwrap();
    let empty = axum::Router::new().route(
        "/k3y",
        axum::routing::post(async || axum::Json(serde_json::json!({ "jsonrpc": "2.0", "id": 1, "result": "0x" }))),
    );
    let empty = format!("http://{}/k3y", common::serve(empty).await);
    let why = Source::Chainlink.check(&http, &empty).await.unwrap_err();
    assert!(why.contains("no contract there answers that"), "{why}");
    // A feed of something else, with as many decimals.
    let another = async |axum::Json(request): axum::Json<serde_json::Value>| {
        let described = request["params"][0]["data"] == "0x7284e416";
        let result = if described { common::abi_string("ETH / USD") } else { format!("0x{:064x}", 8) };
        axum::Json(serde_json::json!({ "jsonrpc": "2.0", "id": 1, "result": result }))
    };
    let another = common::serve(axum::Router::new().route("/", axum::routing::post(another))).await;
    let why = Source::Chainlink.check(&http, &format!("http://{another}")).await.unwrap_err();
    assert!(why.ends_with("on this chain is not the DAI / USD feed"), "{why}");
    // What goes wrong is said without the RPC's URL, which may hold a key: before the start and after it.
    let nowhere = "http://127.0.0.1:9/k3y";
    let why = Source::Chainlink.check(&http, nowhere).await.unwrap_err();
    assert!(why.starts_with("chainlink: ") && !why.contains("k3y"), "{why}");
    let why = endpoint::fetch_quote(&http, Source::Chainlink, nowhere, Market::DaiUsd).await.unwrap_err().to_string();
    assert!(why.starts_with("chainlink: ") && !why.contains("k3y"), "{why}");
    // And the service does not start.
    let output = tokio::process::Command::new(env!("CARGO_BIN_EXE_price-endpoint"))
        .args(["--listen", "127.0.0.1:0", "--symbol", "ETHDAI", "--rpc-url", &empty])
        .output();
    let output = tokio::time::timeout(Duration::from_secs(10), output).await.unwrap().unwrap();
    let said = String::from_utf8([output.stdout, output.stderr].concat()).unwrap();
    assert!(!output.status.success() && said.starts_with("error: chainlink: no contract there"), "{said}");
    assert!(!said.contains("k3y") && !said.contains("LISTENING"), "{said}");
}
