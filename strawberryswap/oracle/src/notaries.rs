//! The provider's notaries, as the relayer reaches them. A price needs the signatures of as many of them as the feed's
//! oracle asks for (two out of three on mainnet) over the very same body, and each notary fetches that body by itself.
//!
//! The endpoint has one body a second. So the relayer asks all the notaries at once, just after a second begins, and takes
//! the first ones that signed the same body. If the second changes while they fetch all the same, it asks again.
//!
//! A notary that stops answering changes nothing while enough of them are left. That is what they are for, and also the
//! danger: nobody can be registered in its place, and with one more gone the prices end. So the relayer says it at once.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use alloy::primitives::{Address, B256};
use tokio::task::JoinSet;

use crate::body::{CanonicalBody, SYMBOL_LEN};
use crate::chain::FeedSetup;
use crate::error_chain;
use crate::notary::{Attested, NotarizedBody};
use crate::notary_service::REUSE_WITHIN;

/// How many times a price asks the notaries, when enough of them answer and not with the same body.
const MAX_ASKS: u32 = 3;
/// How far into a second it asks: the relayer's clock and the endpoint's are not quite the same.
const INTO_THE_SECOND: Duration = Duration::from_millis(200);

/// Why there is no attestation this time.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NoAttestation {
    /// Too few signatures, and at least one notary answered something that the contract would refuse.
    Refused(String),
    /// Too few signatures: the others did not answer.
    Failed(String),
    /// Enough of them signed, but this many different bodies.
    Disagree(usize),
}

impl fmt::Display for NoAttestation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Refused(m) | Self::Failed(m) => f.write_str(m),
            Self::Disagree(bodies) => {
                write!(f, "the notaries signed {bodies} different bodies, {MAX_ASKS} times in a row")
            }
        }
    }
}

/// One notary's answer, when it is of no use.
enum Useless {
    Refused(String),
    Failed(String),
}

/// Those that do not answer as they should, by URL, and why.
type Silent = Arc<Mutex<BTreeMap<String, String>>>;

pub struct Notaries {
    urls: Vec<String>,
    timeout: Duration,
    http: reqwest::Client,
    silent: Silent,
}

/// How many notaries have to sign the same body.
fn wanted(setup: &FeedSetup) -> usize {
    usize::try_from(setup.threshold).unwrap_or(usize::MAX)
}

/// Says when a notary stops answering, and when it is back: once each, not in every cycle.
fn hear(silent: &Silent, url: &str, trouble: Option<&str>) {
    let mut silent = silent.lock().unwrap_or_else(PoisonError::into_inner);
    match trouble {
        Some(why) => {
            if silent.insert(url.to_string(), why.to_string()).is_none() {
                eprintln!("WARNING: notary {url}: {why}");
            }
        }
        None => {
            if silent.remove(url).is_some() {
                eprintln!("notary {url}: answers again");
            }
        }
    }
}

/// From `now` (since 1970) to a little after the start of a second: the first one that starts more than `skip` from now.
fn until_a_second_starts(now: Duration, skip: Duration) -> Duration {
    Duration::from_secs((now + skip).as_secs() + 1) + INTO_THE_SECOND - now
}

async fn a_second_starts(skip: Duration) {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    tokio::time::sleep(until_a_second_starts(now, skip)).await;
}

impl Notaries {
    /// `urls`: the notaries' base URLs, each of a different one.
    pub fn new(urls: &[&str], timeout: Duration, http: reqwest::Client) -> Result<Self, String> {
        let urls: Vec<String> = urls.iter().map(|url| url.trim().trim_end_matches('/').to_string()).collect();
        if urls.is_empty() || urls.iter().any(String::is_empty) {
            return Err("a notary without a URL".into());
        }
        if urls.iter().collect::<BTreeSet<_>>().len() != urls.len() {
            return Err("a notary's URL given twice".into());
        }
        Ok(Self { urls, timeout, http, silent: Silent::default() })
    }

    pub fn urls(&self) -> &[String] {
        &self.urls
    }

    /// The notaries that do not answer as they should, and why.
    pub fn silent(&self) -> BTreeMap<String, String> {
        self.silent.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    /// At start: each notary that answers is one that the feed's oracle registered for its provider, none is there twice,
    /// and they are enough. One that does not answer is no reason to stop if the others are enough.
    pub async fn check(&self, setup: &FeedSetup) -> Result<(), String> {
        let wanted = wanted(setup);
        if setup.notaries.is_empty() {
            return Err(format!("no notary registered for provider {}", setup.provider_id));
        }
        if self.urls.len() < wanted {
            return Err(format!(
                "the feed's oracle wants {wanted} notaries to sign each price, and the relayer was given {}",
                self.urls.len()
            ));
        }
        let mut there: BTreeMap<Address, &str> = BTreeMap::new();
        let mut silent = Vec::new();
        for url in &self.urls {
            match self.info(url).await {
                Err(why) => {
                    hear(&self.silent, url, Some(&why));
                    silent.push(format!("{url}: {why}"));
                }
                Ok((Some(notary), Some(provider)))
                    if setup.notaries.contains(&notary) && provider == setup.provider_id =>
                {
                    if let Some(other) = there.insert(notary, url) {
                        return Err(format!("{other} and {url} are the same notary, {notary}"));
                    }
                }
                Ok((notary, provider)) => {
                    return Err(format!(
                        "the notary at {url} is {notary:?} for provider {provider:?}, but the feed's oracle registered \
                         {:?} for {}",
                        setup.notaries, setup.provider_id
                    ));
                }
            }
        }
        if there.len() < wanted {
            return Err(format!("{} of the {wanted} notaries needed answered: {}", there.len(), silent.join("; ")));
        }
        Ok(())
    }

    /// Who a notary says it is, and for which provider.
    async fn info(&self, url: &str) -> Result<(Option<Address>, Option<B256>), String> {
        let info: serde_json::Value = self
            .http
            .get(format!("{url}/v1/info"))
            .timeout(self.timeout)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|e| format!("notary info: {}", error_chain(&e)))?
            .json()
            .await
            .map_err(|e| format!("notary info: {}", error_chain(&e)))?;
        let field = |name: &str| info[name].as_str().map(str::to_string);
        Ok((field("notary").and_then(|a| a.parse().ok()), field("providerId").and_then(|p| p.parse().ok())))
    }

    /// One body of `symbol` and the signatures of as many notaries as the feed's oracle asks for, checked as it will check
    /// them.
    pub async fn attest(&self, setup: &FeedSetup, symbol: [u8; SYMBOL_LEN]) -> Result<Attested, NoAttestation> {
        if wanted(setup) > 1 {
            a_second_starts(Duration::ZERO).await;
        }
        let mut asks = 1;
        loop {
            match self.ask(setup, symbol).await {
                Err(NoAttestation::Disagree(_)) if asks < MAX_ASKS => {
                    asks += 1;
                    a_second_starts(REUSE_WITHIN).await; // until then they hand out the same attestations
                }
                answer => return answer,
            }
        }
    }

    /// Asks all of them at once, and returns with the last signature that was missing.
    async fn ask(&self, setup: &FeedSetup, symbol: [u8; SYMBOL_LEN]) -> Result<Attested, NoAttestation> {
        let wanted = wanted(setup);
        let mut asked = JoinSet::new();
        for url in &self.urls {
            let (http, timeout, url) = (self.http.clone(), self.timeout, url.clone());
            let (setup, silent) = (setup.clone(), Arc::clone(&self.silent));
            asked.spawn(async move {
                let answer = one(&http, timeout, &url, &setup, symbol).await;
                let trouble = match &answer {
                    Ok(_) => None,
                    Err(Useless::Refused(why) | Useless::Failed(why)) => Some(why.as_str()),
                };
                hear(&silent, &url, trouble);
                answer.map_err(|useless| (url, useless))
            });
        }
        let mut bodies: HashMap<B256, Attested> = HashMap::new();
        let mut useless = Vec::new();
        let mut refused = false;
        while let Some(answer) = asked.join_next().await {
            match answer.expect("a request to a notary panicked") {
                Ok((notarized, body, notary)) => {
                    let commitment = notarized.body_commitment;
                    let attested = bodies.entry(commitment).or_insert_with(|| Attested::new(body, commitment));
                    attested.sign(notary, notarized.signature);
                    if attested.notaries().len() == wanted {
                        // Nobody waits for the others, but whether they answer is still heard.
                        asked.detach_all();
                        return Ok(attested.clone());
                    }
                }
                Err((url, Useless::Refused(why))) => {
                    refused = true;
                    useless.push(format!("notary {url}: {why}"));
                }
                Err((url, Useless::Failed(why))) => useless.push(format!("notary {url}: {why}")),
            }
        }
        let signed: BTreeSet<Address> = bodies.values().flat_map(Attested::notaries).collect();
        if signed.len() >= wanted {
            return Err(NoAttestation::Disagree(bodies.len()));
        }
        let what = format!("{} of the {wanted} signatures needed: {}", signed.len(), useless.join("; "));
        Err(if refused { NoAttestation::Refused(what) } else { NoAttestation::Failed(what) })
    }
}

/// `POST <url>/v1/attest`, and the checks of the contract on the answer.
async fn one(
    http: &reqwest::Client,
    timeout: Duration,
    url: &str,
    setup: &FeedSetup,
    symbol: [u8; SYMBOL_LEN],
) -> Result<(NotarizedBody, CanonicalBody, Address), Useless> {
    let failed = |e: reqwest::Error| Useless::Failed(error_chain(&e));
    let response = http.post(format!("{url}/v1/attest")).timeout(timeout).send().await.map_err(failed)?;
    let status = response.status();
    if !status.is_success() {
        let text = response.text().await.unwrap_or_default();
        return Err(Useless::Failed(format!("HTTP {status}: {}", text.chars().take(200).collect::<String>())));
    }
    let notarized: NotarizedBody = response.json().await.map_err(failed)?;
    let (body, notary) = notarized
        .verify(setup.provider_id, &setup.notaries)
        .map_err(|e| Useless::Refused(format!("notarized body: {e}")))?;
    if body.symbol() != symbol {
        return Err(Useless::Refused(format!("it attested {}, not our instrument", body.symbol_str())));
    }
    Ok((notarized, body, notary))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_asks_just_after_a_second_begins() {
        for skip in [Duration::ZERO, REUSE_WITHIN] {
            for millis in 0..1_000 {
                let now = Duration::from_millis(1_767_225_600_000 + millis);
                let wait = until_a_second_starts(now, skip);
                assert!(wait > skip && wait <= skip + Duration::from_secs(1) + INTO_THE_SECOND, "{wait:?}");
                let then = now + wait;
                assert_eq!(Duration::from_nanos(then.subsec_nanos().into()), INTO_THE_SECOND, "{then:?}");
            }
        }
    }

    #[test]
    fn a_url_is_there_and_there_once() {
        let new = |urls: &[&str]| Notaries::new(urls, Duration::from_secs(1), reqwest::Client::new()).map(|n| n.urls);
        assert_eq!(new(&["http://a/", " http://b"]).unwrap(), ["http://a", "http://b"]);
        for bad in [&[][..], &[""], &["http://a", ""], &["http://a", "http://a/"]] {
            assert!(new(bad).is_err(), "{bad:?}");
        }
    }
}
