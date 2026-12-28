//! Three notaries and an oracle that wants two of them, as on mainnet: the real notary service three times, each with its
//! own key and fetching the provider's body by itself. One of them can be lost, hang or be somebody else's, and the price
//! is the provider's all the same. With two of them gone there is none.

mod common;

use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use alloy::primitives::{Address, B256, U256};
use common::{Provider, RunningNotary, Switch, ethusd_commitment, provider_id};
use zk_oracle::body::{CanonicalBody, Price};
use zk_oracle::chain::FeedSetup;
use zk_oracle::notaries::{NoAttestation, Notaries};
use zk_oracle::notary::{Attested, notary_digest, proof_len, recover};
use zk_oracle::notary_service::REUSE_WITHIN;
use zk_oracle::unix_now;

const TIMEOUT: Duration = Duration::from_secs(5);

struct Three {
    provider: Provider,
    notaries: [RunningNotary; 3],
    setup: FeedSetup,
    client: Notaries,
}

fn client(notaries: &[&RunningNotary]) -> Notaries {
    let urls: Vec<&str> = notaries.iter().map(|n| n.url.as_str()).collect();
    Notaries::new(&urls, TIMEOUT, reqwest::Client::new()).unwrap()
}

fn two_of(notaries: &[&RunningNotary]) -> FeedSetup {
    FeedSetup {
        provider_id: provider_id(),
        query_commitment: ethusd_commitment(),
        notaries: notaries.iter().map(|n| n.address).collect(),
        threshold: U256::from(2),
        max_submission_delay: 30,
    }
}

async fn three(label: &str) -> Three {
    let provider = Provider::start().await;
    provider.live("3456.78");
    let start = async |n: u8| RunningNotary::start(&format!("{label} {n}"), &provider).await;
    let notaries = [start(1).await, start(2).await, start(3).await];
    let all: Vec<&RunningNotary> = notaries.iter().collect();
    Three { setup: two_of(&all), client: client(&all), provider, notaries }
}

impl Three {
    async fn attest(&self) -> Result<Attested, NoAttestation> {
        self.client.attest(&self.setup, *b"ETHUSD").await
    }

    /// Who is said not to answer, once it is these (the ones nobody waited for are heard a little later).
    async fn silent(&self, want: &[&RunningNotary]) {
        let want: std::collections::BTreeSet<&str> = want.iter().map(|n| n.url.as_str()).collect();
        let deadline = Instant::now() + TIMEOUT + Duration::from_secs(2);
        while self.client.silent().keys().map(String::as_str).collect::<std::collections::BTreeSet<_>>() != want {
            assert!(Instant::now() < deadline, "{:?}, expected {want:?}", self.client.silent());
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

fn wad(price: &str) -> U256 {
    Price::parse_quote(price).unwrap().wad()
}

/// What ZkDecoOracle checks: two different registered notaries, in ascending order, over the body that the proof commits to.
fn as_the_contract(setup: &FeedSetup, attested: &Attested) -> Vec<Address> {
    let proof = attested.proof(&[0; 256]);
    assert_eq!(proof.len(), proof_len(2));
    let digest = notary_digest(setup.provider_id, B256::from_slice(&proof[256..288]));
    let signers: Vec<Address> = proof[288..].chunks(65).map(|s| recover(s, digest).unwrap()).collect();
    assert!(signers[0] < signers[1] && signers.iter().all(|s| setup.notaries.contains(s)), "{signers:?}");
    signers
}

#[tokio::test]
async fn two_of_three_sign_the_same_body() {
    let t = three("notaries test: two of three").await;
    t.client.check(&t.setup).await.unwrap();
    let attested = t.attest().await.unwrap();
    assert_eq!(attested.body.price_wad(), wad("3456.78"));
    assert_eq!(as_the_contract(&t.setup, &attested), attested.notaries().collect::<Vec<_>>());
    t.silent(&[]).await;
}

/// The endpoint has one body a second, so they are asked just after one begins, whenever the relayer comes.
#[tokio::test]
async fn they_fetch_within_one_second() {
    let t = three("notaries test: one second").await;
    let now = || SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    for millis in [950, 500, 50] {
        tokio::time::sleep(REUSE_WITHIN).await;
        while now().subsec_millis().abs_diff(millis) > 5 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let begun = now().as_secs();
        t.attest().await.unwrap();
        let asked = t.provider.last_asked();
        assert_eq!(asked.as_secs(), begun + 1, "in the next second");
        assert!((200..900).contains(&asked.subsec_millis()), "{asked:?}, and not when it is about to end");
    }
    // Once each, every time: the third one too, although nobody waited for it.
    let deadline = Instant::now() + TIMEOUT;
    while t.provider.requests() < 9 && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(t.provider.requests(), 9);
}

#[tokio::test]
async fn one_that_is_lost_changes_nothing_and_is_said() {
    let t = three("notaries test: one lost").await;
    let [lost, second, third] = &t.notaries;
    lost.set(Switch::Down);
    let attested = t.attest().await.unwrap();
    let mut left = vec![second.address, third.address];
    left.sort();
    assert_eq!(as_the_contract(&t.setup, &attested), left);
    t.silent(&[lost]).await;
    // Nor does a relayer refuse to start without it.
    t.client.check(&t.setup).await.unwrap();
    // It comes back, and that is said too.
    lost.set(Switch::Up);
    t.attest().await.unwrap();
    t.silent(&[]).await;
}

#[tokio::test]
async fn one_that_hangs_delays_nobody() {
    let t = three("notaries test: one hangs").await;
    let hung = &t.notaries[1];
    hung.set(Switch::Hung);
    let started = Instant::now();
    let attested = t.attest().await.unwrap();
    assert!(started.elapsed() < TIMEOUT / 2, "it waited {:?}", started.elapsed());
    assert!(!as_the_contract(&t.setup, &attested).contains(&hung.address));
    t.silent(&[hung]).await;
}

#[tokio::test]
async fn with_two_lost_there_is_no_price() {
    let t = three("notaries test: two lost").await;
    let [first, second, _] = &t.notaries;
    first.set(Switch::Down);
    second.set(Switch::Down);
    let Err(NoAttestation::Failed(why)) = t.attest().await else { panic!("one signature is not enough") };
    assert!(why.starts_with("1 of the 2 signatures needed: "), "{why}");
    assert!(why.contains(&first.url) && why.contains(&second.url), "{why}");
    let why = t.client.check(&t.setup).await.unwrap_err();
    assert!(why.starts_with("1 of the 2 notaries needed answered: "), "{why}");
}

/// With one lost, the other two can fall on either side of a second's end. Twice in a row here: each time the relayer asks
/// for new attestations, and never spends an attempt on the ones that they still hand out.
#[tokio::test]
async fn it_asks_again_when_the_second_changed_between_them() {
    let t = three("notaries test: two seconds").await;
    let lost = &t.notaries[2];
    lost.set(Switch::Down);
    let now = unix_now();
    let body = |ts| CanonicalBody::new("ETHUSD", Price::parse_quote("3400").unwrap(), ts).unwrap().text();
    t.provider.serve_next(&[&body(now - 1), &body(now), &body(now + 1), &body(now)], "3456.78");
    let started = Instant::now();
    let attested = t.attest().await.unwrap();
    assert_eq!(attested.body.price_wad(), wad("3456.78"), "both got the last body");
    as_the_contract(&t.setup, &attested);
    assert_eq!(t.provider.requests(), 6);
    assert!(started.elapsed() < 2 * TIMEOUT, "{:?}", started.elapsed());
}

#[tokio::test]
async fn a_stolen_key_neither_moves_the_price_nor_stops_it() {
    let t = three("notaries test: a thief").await;
    // The third key is somebody else's now, who signs a price of their own.
    let theirs = Provider::start().await;
    theirs.live("9999.99");
    let thief = RunningNotary::start("notaries test: a thief 3", &theirs).await;
    let [first, second, robbed] = &t.notaries;
    assert_eq!(thief.address, robbed.address);
    let with_thief = client(&[&thief, first, second]);
    for _ in 0..3 {
        let attested = with_thief.attest(&t.setup, *b"ETHUSD").await.unwrap();
        assert_eq!(attested.body.price_wad(), wad("3456.78"));
        assert!(!as_the_contract(&t.setup, &attested).contains(&thief.address));
    }
    // With another notary lost, the thief can stop the price, and still not make one.
    second.set(Switch::Down);
    let answer = with_thief.attest(&t.setup, *b"ETHUSD").await;
    assert_eq!(answer, Err(NoAttestation::Disagree(2)));
}

#[tokio::test]
async fn an_answer_that_the_contract_would_refuse_does_not_count() {
    let t = three("notaries test: useless answers").await;
    let [first, second, third] = &t.notaries;
    // Not registered: its signature is good, and worth nothing.
    let stranger = RunningNotary::start("notaries test: useless answers, a stranger", &t.provider).await;
    let Err(NoAttestation::Refused(why)) = client(&[first, &stranger]).attest(&t.setup, *b"ETHUSD").await else {
        panic!("a stranger counted")
    };
    assert!(why.starts_with("1 of the 2 signatures needed: ") && why.contains("not a registered notary"), "{why}");
    // The same notary behind two URLs signs once.
    let again = RunningNotary::start("notaries test: useless answers 1", &t.provider).await;
    let Err(NoAttestation::Failed(why)) = client(&[first, &again]).attest(&t.setup, *b"ETHUSD").await else {
        panic!("one notary counted twice")
    };
    assert!(why.starts_with("1 of the 2 signatures needed"), "{why}");
    // They sign what they were set up for, and it is not what this relayer is for.
    let Err(NoAttestation::Refused(why)) = t.client.attest(&t.setup, *b"XAUUSD").await else {
        panic!("another instrument counted")
    };
    assert!(why.contains("ETHUSD, not our instrument"), "{why}");
    // None of that keeps two good ones from agreeing.
    let attested = client(&[&stranger, first, second, third]).attest(&t.setup, *b"ETHUSD").await.unwrap();
    assert!(!as_the_contract(&t.setup, &attested).contains(&stranger.address));
}

#[tokio::test]
async fn at_start_they_are_who_the_oracle_registered() {
    let t = three("notaries test: start").await;
    let [first, second, third] = &t.notaries;
    let refused = async |notaries: &[&RunningNotary], setup: &FeedSetup, want: &str| {
        let why = client(notaries).check(setup).await.unwrap_err();
        assert!(why.contains(want), "{why}");
    };
    refused(&[first], &t.setup, "wants 2 notaries to sign each price, and the relayer was given 1").await;
    let stranger = RunningNotary::start("notaries test: start, a stranger", &t.provider).await;
    refused(&[first, second, &stranger], &t.setup, "registered").await;
    let again = RunningNotary::start("notaries test: start 1", &t.provider).await;
    refused(&[first, second, &again], &t.setup, "the same notary").await;
    refused(&[first, second], &FeedSetup { provider_id: B256::repeat_byte(9), ..t.setup.clone() }, "registered").await;
    refused(&[first, second], &FeedSetup { notaries: vec![], ..t.setup.clone() }, "no notary registered").await;
    client(&[third, first]).check(&t.setup).await.unwrap();
}
