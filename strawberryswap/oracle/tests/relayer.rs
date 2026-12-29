//! The relayer against a recording chain, with the real notary (over KMS) and the real prover (snarkjs on the
//! committed artifacts): what it pushes is exactly what ZkPriceFeed checks, and it pushes nothing the feed would
//! refuse.

mod common;

use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use alloy::primitives::{Address, U256};
use axum::http::StatusCode;
use axum::routing::post;
use axum::{Json, Router};
use common::{FakeKms, MockChain, Provider, RunningNotary, Trouble, ethusd_commitment, provider_id, salt, test_key};
use serde_json::{Value, json};
use zk_oracle::body::{CanonicalBody, Price};
use zk_oracle::chain::{ChainError, FeeCaps, FeedChain, RpcFeed};
use zk_oracle::commit::body_commitment;
use zk_oracle::kms;
use zk_oracle::notaries::Notaries;
use zk_oracle::notary::{notary_digest, proof_len, recover};
use zk_oracle::prover::{Prover, ProverError};
use zk_oracle::relayer::{self, Outcome, RelayerConfig};
use zk_oracle::unix_now;

struct Pipeline {
    provider: Provider,
    notary: Address,
    notaries: Notaries,
    config: RelayerConfig,
    prover: Prover,
}

fn notaries(urls: &[&str]) -> Notaries {
    Notaries::new(urls, Duration::from_secs(5), reqwest::Client::new()).unwrap()
}

/// One notary, as on the testnet (tests/notaries.rs has three).
async fn pipeline(label: &str) -> Pipeline {
    let provider = Provider::start().await;
    let notary = RunningNotary::start(label, &provider).await;
    Pipeline {
        provider,
        notary: notary.address,
        notaries: notaries(&[&notary.url]),
        config: RelayerConfig {
            symbol: *b"ETHUSD",
            salt: salt(),
            interval: Duration::from_millis(1_500),
            give_up_after: Duration::from_secs(180),
        },
        prover: common::prover(),
    }
}

impl Pipeline {
    async fn cycle(&self, chain: &MockChain) -> Outcome {
        relayer::cycle(&self.config, &chain.setup, chain, &self.notaries, &self.prover).await
    }
}

fn wad(price: &str) -> U256 {
    Price::parse_quote(price).unwrap().wad()
}

#[tokio::test]
async fn a_cycle_proves_and_pushes_exactly_what_the_feed_checks() {
    let p = pipeline("relayer test: push").await;
    let ts = unix_now();
    let served = CanonicalBody::new("ETHUSD", Price::parse_quote("3456.78").unwrap(), ts).unwrap();
    p.provider.serve(served.text());
    let chain = MockChain::new(p.notary);
    assert_eq!(relayer::check_setup(&p.config, &chain, &p.notaries).await.unwrap(), chain.setup);

    let outcome = p.cycle(&chain).await;
    assert!(outcome.to_string().ends_with(&format!(" notaries={}", p.notary)), "{outcome}");
    let Outcome::Pushed { observed_at, price, notaries, pushed, .. } = outcome else { panic!("{outcome}") };
    assert_eq!((observed_at, price), (ts, wad("3456.78")));
    assert_eq!(notaries, [p.notary]);
    assert_eq!(pushed.gas_used, 259_974);

    let submitted = chain.submitted();
    assert_eq!(submitted.len(), 1);
    let (attestation, proof) = &submitted[0];
    assert_eq!(attestation.providerId, provider_id());
    assert_eq!(attestation.queryCommitment, ethusd_commitment());
    assert_eq!(attestation.price, wad("3456.78"));
    assert_eq!(attestation.observedAt, ts);
    // ZkDecoOracle's wire format: snark ‖ bodyCommitment ‖ r ‖ s ‖ v, signed by the registered notary.
    assert_eq!(proof.len(), proof_len(1));
    let commitment = body_commitment(&served.padded());
    assert_eq!(&proof[256..288], commitment.as_slice());
    assert_eq!(recover(&proof[288..], notary_digest(provider_id(), commitment)).unwrap(), p.notary);

    // The same observation again: nothing to push.
    let outcome = p.cycle(&chain).await;
    assert!(
        matches!(outcome, Outcome::NothingNew { observed_at, latest } if observed_at == ts && latest == ts),
        "{outcome}"
    );
    assert_eq!(chain.submitted().len(), 1);
}

/// On mainnet: what the feed gets carries the signatures of two different notaries over the body that was proven.
#[tokio::test]
async fn a_cycle_with_two_notaries_carries_both_signatures() {
    let p = pipeline("relayer test: two notaries, the first").await;
    p.provider.live("3456.78");
    let second = RunningNotary::start("relayer test: two notaries, the second", &p.provider).await;
    let first = p.notaries.urls()[0].clone();
    // The third one is lost, and it is the first to be asked.
    let three = notaries(&["http://127.0.0.1:9", &first, &second.url]);
    let mut chain = MockChain::new(p.notary);
    chain.setup.notaries = vec![Address::repeat_byte(1), p.notary, second.address];
    chain.setup.threshold = U256::from(2);
    assert_eq!(relayer::check_setup(&p.config, &chain, &three).await.unwrap(), chain.setup);

    let outcome = relayer::cycle(&p.config, &chain.setup, &chain, &three, &p.prover).await;
    let Outcome::Pushed { notaries, .. } = outcome else { panic!("{outcome}") };
    let mut both = [p.notary, second.address];
    both.sort();
    assert_eq!(notaries, both);
    let (attestation, proof) = &chain.submitted()[0];
    assert_eq!(attestation.price, wad("3456.78"));
    assert_eq!(proof.len(), proof_len(2));
    let digest = notary_digest(provider_id(), alloy::primitives::B256::from_slice(&proof[256..288]));
    assert_eq!([&proof[288..353], &proof[353..]].map(|s| recover(s, digest).unwrap()), both);
}

#[tokio::test]
async fn the_setup_check_catches_a_wrong_salt_feed_or_notary() {
    let p = pipeline("relayer test: setup").await;
    let mut wrong_salt = p.config.clone();
    wrong_salt.salt = salt() + U256::from(1);
    let error = relayer::check_setup(&wrong_salt, &MockChain::new(p.notary), &p.notaries).await.unwrap_err();
    assert!(error.contains("wrong salt"), "{error}");

    let another = MockChain::new(Address::repeat_byte(7));
    let error = relayer::check_setup(&p.config, &another, &p.notaries).await.unwrap_err();
    assert!(error.contains("registered"), "{error}");

    // An oracle that takes 2 out of 3: one notary is not enough, and it says so before the first price.
    let mut two_of_three = MockChain::new(p.notary);
    two_of_three.setup.notaries = vec![Address::repeat_byte(1), p.notary, Address::repeat_byte(2)];
    two_of_three.setup.threshold = U256::from(2);
    let error = relayer::check_setup(&p.config, &two_of_three, &p.notaries).await.unwrap_err();
    assert!(error.contains("wants 2 notaries"), "{error}");
    // One of several, when one is enough.
    two_of_three.setup.threshold = U256::from(1);
    relayer::check_setup(&p.config, &two_of_three, &p.notaries).await.unwrap();

    let nowhere = notaries(&["http://127.0.0.1:9"]);
    let error = relayer::check_setup(&p.config, &MockChain::new(p.notary), &nowhere).await.unwrap_err();
    assert!(error.contains("notary info"), "{error}");
}

#[tokio::test]
async fn nothing_is_pushed_that_the_feed_would_refuse() {
    let p = pipeline("relayer test: refusals").await;

    // The endpoint has no price: the notary attests nothing, the cycle fails before proving.
    p.provider.fail(StatusCode::SERVICE_UNAVAILABLE);
    let chain = MockChain::new(p.notary);
    let outcome = p.cycle(&chain).await;
    assert!(matches!(&outcome, Outcome::Failed(m) if m.contains("502")), "{outcome}");

    // A notary other than the registered one: refused before proving, as ZkDecoOracle would.
    p.provider.live("3456.78");
    let impostor = MockChain::new(Address::repeat_byte(7));
    let outcome = p.cycle(&impostor).await;
    assert!(matches!(&outcome, Outcome::Refused(m) if m.contains("notarized body")), "{outcome}");
    assert_eq!(impostor.preflights.load(Ordering::SeqCst), 0);

    // The feed's preflight refuses: no transaction.
    chain.answer_preflight(Err(ChainError::Reverted("PriceOutOfBounds".into())));
    let outcome = p.cycle(&chain).await;
    assert!(matches!(&outcome, Outcome::Refused(m) if m.contains("PriceOutOfBounds")), "{outcome}");

    assert!(chain.submitted().is_empty() && impostor.submitted().is_empty());
}

/// While the feed's own check of its quote asset fails nobody gets a price from it, so a push would only cost gas.
#[tokio::test]
async fn nothing_is_paid_for_while_the_quote_asset_is_off_the_dollar() {
    let p = pipeline("relayer test: quote asset").await;
    p.provider.live("3456.78");
    let chain = MockChain::new(p.notary);
    chain.held.lock().unwrap().quote_ok = false;
    let outcome = p.cycle(&chain).await;
    assert!(matches!(outcome, Outcome::QuoteOff { .. }), "{outcome}");
    assert!(outcome.to_string().starts_with("QUOTE_OFF observedAt="), "{outcome}");
    let once =
        || relayer::run(&p.config, &chain.setup, &chain, &p.notaries, &p.prover, Some(1), std::future::pending());
    let stats = once().await;
    assert_eq!((stats.cycles, stats.quote_off, stats.pushed), (1, 1, 0), "{stats:?}");
    assert_eq!(chain.preflights.load(Ordering::SeqCst), 0);
    assert!(chain.submitted().is_empty());

    chain.held.lock().unwrap().quote_ok = true;
    let stats = once().await;
    assert_eq!((stats.cycles, stats.quote_off, stats.pushed), (1, 0, 1), "and it goes on when it is back: {stats:?}");
}

#[tokio::test]
async fn the_cycle_waits_for_the_chains_clock_then_pushes() {
    let p = pipeline("relayer test: clock").await;
    p.provider.live("3456.78");
    let chain = MockChain::new(p.notary);
    let ts = unix_now();
    chain.answer_preflight(Err(ChainError::FromTheFuture { observed_at: ts, block_time: ts - 1 }));
    let started = Instant::now();
    let outcome = p.cycle(&chain).await;
    assert!(matches!(outcome, Outcome::Pushed { .. }), "{outcome}");
    assert_eq!(chain.preflights.load(Ordering::SeqCst), 2);
    assert!(started.elapsed() >= Duration::from_secs(1));
}

#[tokio::test]
async fn the_loop_pushes_on_its_heartbeat_and_stops_on_shutdown() {
    let p = pipeline("relayer test: loop").await;
    p.provider.live("3456.78");
    let chain = MockChain::new(p.notary);
    let stats =
        relayer::run(&p.config, &chain.setup, &chain, &p.notaries, &p.prover, Some(2), std::future::pending()).await;
    assert_eq!((stats.cycles, stats.pushed), (2, 2), "{stats:?}");
    let submitted = chain.submitted();
    assert!(submitted[1].0.observedAt > submitted[0].0.observedAt);

    // A shutdown stops the loop between cycles.
    let stats = relayer::run(
        &p.config,
        &chain.setup,
        &chain,
        &p.notaries,
        &p.prover,
        None,
        tokio::time::sleep(Duration::from_millis(100)),
    )
    .await;
    assert_eq!(stats.cycles, 1, "{stats:?}");
}

/// With a price every minute, one that is missed would leave the pool without any for a while: it is worth another try soon.
#[tokio::test]
async fn a_price_that_did_not_get_through_is_tried_again_soon() {
    let p = pipeline("relayer test: again").await;
    p.provider.live("3456.78");
    let chain = MockChain::new(p.notary);
    chain.answer_preflight(Err(ChainError::Reverted("not this one".into())));
    let config = RelayerConfig { interval: Duration::from_secs(60), ..p.config.clone() };
    let started = Instant::now();
    let stats =
        relayer::run(&config, &chain.setup, &chain, &p.notaries, &p.prover, Some(2), std::future::pending()).await;
    assert_eq!((stats.cycles, stats.refused, stats.pushed), (2, 1, 1), "{stats:?}");
    assert!((5..30).contains(&started.elapsed().as_secs()), "{:?}", started.elapsed());
}

/// Whatever keeps it from giving a price, a relayer that goes on for ever is one that nobody starts again.
#[tokio::test]
async fn it_leaves_after_trying_in_vain_for_long_enough() {
    let p = pipeline("relayer test: leaving").await;
    p.provider.live("3456.78");
    let chain = MockChain::new(p.notary);
    let run = async |interval, max_cycles| {
        let config = RelayerConfig {
            interval: Duration::from_millis(interval),
            give_up_after: Duration::from_secs(1),
            ..p.config.clone()
        };
        let forever = std::future::pending();
        let run = relayer::run(&config, &chain.setup, &chain, &p.notaries, &p.prover, max_cycles, forever);
        tokio::time::timeout(Duration::from_secs(20), run).await.expect("it did not leave")
    };

    // The time between two good cycles does not count, however long it is.
    chain.held.lock().unwrap().observed_at = u64::MAX;
    let stats = run(1_500, Some(2)).await;
    assert_eq!((stats.nothing_new, stats.gave_up), (2, false), "{stats:?}");

    // One failure after another.
    p.provider.fail(StatusCode::SERVICE_UNAVAILABLE);
    let stats = run(200, None).await;
    assert!(stats.gave_up && stats.failed >= 2, "{stats:?}");

    // A cycle that never ends.
    p.provider.live("3456.78");
    chain.stuck.store(true, Ordering::SeqCst);
    let stats = run(200, None).await;
    assert_eq!((stats.cycles, stats.gave_up), (0, true), "{stats:?}");
}

#[tokio::test]
async fn a_node_that_does_not_answer_is_not_waited_for() {
    let kms = FakeKms::start(&[("relayer-key", test_key("relayer test: silence"))]).await;
    let signer = kms::signer(&kms.config("relayer-key"), Some(421_614)).await.unwrap();
    // It says 421614 to everything, but for the second question it says nothing.
    let node = async |Json(request): Json<Value>| {
        Json(json!({ "jsonrpc": "2.0", "id": request["id"], "result": format!("{:#066x}", 421_614) }))
    };
    let node = format!("http://{}", common::serve(Router::new().route("/", post(node))).await);
    let node = common::gateway(&node, &[("eth_call", Trouble::Silent)]).await;
    let limit = Duration::from_millis(300);
    let feed = RpcFeed::connect(&node, Address::ZERO, signer, 421_614, FeeCaps::TESTNET, limit).await.unwrap();
    let held = async || tokio::time::timeout(Duration::from_secs(10), feed.held()).await.expect("it waits");
    let error = held().await.unwrap_err();
    assert!(matches!(&error, ChainError::Rpc(why) if !why.contains(&node)), "{error}");
    // The next question gets its answer, such as it is.
    let error = held().await.unwrap_err();
    assert!(!error.to_string().contains("request"), "{error}");
}

#[tokio::test]
async fn the_prover_checks_its_public_signals_and_its_deadline() {
    let prover = common::prover();
    let body = CanonicalBody::new("ETHUSD", Price::parse_quote("3456.78").unwrap(), 1_767_225_600).unwrap();
    let commitment = body_commitment(&body.padded());
    let witness = body.witness(provider_id(), ethusd_commitment(), commitment, salt());
    let word = |b: alloy::primitives::B256| U256::from_be_bytes(b.0);
    let expected = [
        word(provider_id()),
        word(ethusd_commitment()),
        wad("3456.78"),
        U256::from(1_767_225_600u64),
        word(commitment),
    ];
    assert_eq!(prover.prove(&witness, &expected).await.unwrap().len(), 256);

    let mut other = expected;
    other[2] = wad("3456.79");
    assert!(matches!(prover.prove(&witness, &other).await, Err(ProverError::PublicSignals)));

    let mut wrong_salt = witness.clone();
    wrong_salt["salt"] = serde_json::json!("1");
    assert!(matches!(prover.prove(&wrong_salt, &expected).await, Err(ProverError::Failed(_))), "no witness");

    let hurried = Prover { timeout: Duration::from_millis(1), ..prover.clone() };
    assert!(matches!(hurried.prove(&witness, &expected).await, Err(ProverError::Timeout)));

    let no_node = Prover { node: "/nonexistent/node".into(), ..prover };
    assert!(matches!(no_node.prove(&witness, &expected).await, Err(ProverError::Spawn(_))));
}

#[tokio::test]
async fn the_relayer_never_shows_its_rpc_url() {
    let kms = FakeKms::start(&[("relayer-key", test_key("relayer test: rpc"))]).await;
    let signer = || async { kms::signer(&kms.config("relayer-key"), Some(421_614)).await.unwrap() };
    let error = async |url| {
        let (feed, limit) = (Address::repeat_byte(1), Duration::from_secs(5));
        let connecting = RpcFeed::connect(url, feed, signer().await, 421_614, FeeCaps::TESTNET, limit);
        connecting.await.err().unwrap().to_string()
    };
    for url in ["http://127.0.0.1:9/v2/very-secret-api-key", "http://user:very-secret-api-key@127.0.0.1:9/"] {
        let shown = error(url).await;
        assert!(shown.starts_with("rpc: ") && !shown.contains("very-secret-api-key"), "{shown}");
    }
    let shown = error("not a url very-secret-api-key").await;
    assert!(!shown.contains("very-secret-api-key"), "{shown}");
}
