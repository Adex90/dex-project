//! The relayer: every ~15 s it gets a fresh body signed by as many notaries as the feed's oracle asks for, checks it,
//! proves it, and pushes it to `ZkPriceFeed`, decoupled from any rebalance (decision 4). Relaying is permissionless: the
//! relayer is trusted for nothing, it pays the gas, and anyone may run another one for liveness.
//!
//! One cycle:
//! 1. `POST <notary>/v1/attest` to all the notaries at once: the body, its commitment and the notary's signature
//!    ([`crate::notaries`]).
//! 2. Check them as the contract will: provider, canonical body, commitment, a registered notary's low-s signature. Go on
//!    with the first ones that signed the same body.
//! 3. Skip if the feed already holds this observation or a newer one, or if its own check says that the quote asset is
//!    not worth a dollar: nobody could use the price, and the push costs gas.
//! 4. Prove (Groth16, ~1 s); the prover checks its five public signals against the attestation.
//! 5. Preflight `submit` with an eth_call; push it only if it would be accepted (waiting up to 4 s for the chain's
//!    clock to reach the observation's timestamp).
//! 6. Push: an EIP-1559 transaction signed by the relayer's KMS key, fees and gas capped. Without the gas for it no
//!    signature is asked for.

use std::fmt;
use std::future::Future;
use std::time::{Duration, Instant};

use alloy::primitives::{Address, B256, U256};

use crate::body::SYMBOL_LEN;
use crate::chain::{Attestation, ChainError, FeedChain, FeedSetup, Pushed};
use crate::commit::query_commitment;
use crate::notaries::{NoAttestation, Notaries};
use crate::prover::Prover;

/// How long, and how many times, a cycle waits for the chain's clock to reach the observation's timestamp.
const CLOCK_WAIT: Duration = Duration::from_secs(1);
const MAX_CLOCK_WAITS: u32 = 4;

#[derive(Clone, Debug)]
pub struct RelayerConfig {
    pub symbol: [u8; SYMBOL_LEN],
    /// The query salt: secret, a field element. Its commitment with the symbol must be the feed's queryCommitment.
    pub salt: U256,
    /// The heartbeat: one cycle per interval (~15 s on testnet).
    pub interval: Duration,
    /// How long it tries without success before it leaves, to be started afresh by whatever runs it.
    pub give_up_after: Duration,
}

/// What one cycle did.
#[derive(Debug)]
pub enum Outcome {
    Pushed {
        observed_at: u64,
        price: U256,
        /// Whose signatures it carried.
        notaries: Vec<Address>,
        pushed: Pushed,
        prove: Duration,
        total: Duration,
    },
    /// The feed already holds this observation or a newer one.
    NothingNew { observed_at: u64, latest: u64 },
    /// The feed gives nobody a price until Chainlink says that its quote asset is worth a dollar again.
    QuoteOff { observed_at: u64 },
    /// A notary's answer was refused and the others were not enough, or the feed's preflight refused this observation.
    Refused(String),
    /// Something failed on the way (too few notaries, prover, RPC).
    Failed(String),
}

impl fmt::Display for Outcome {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Pushed { observed_at, price, notaries, pushed, prove, total } => write!(
                f,
                "PUSHED observedAt={observed_at} price={price} tx={} block={} gas={} prove_ms={} total_ms={} notaries={}",
                pushed.tx_hash,
                pushed.block,
                pushed.gas_used,
                prove.as_millis(),
                total.as_millis(),
                notaries.iter().map(Address::to_string).collect::<Vec<_>>().join(",")
            ),
            Self::NothingNew { observed_at, latest } => {
                write!(f, "NOTHING_NEW observedAt={observed_at} latest={latest}")
            }
            Self::QuoteOff { observed_at } => write!(
                f,
                "QUOTE_OFF observedAt={observed_at}: not pushed, because the feed gives no price while its quote asset is off the dollar"
            ),
            Self::Refused(m) => write!(f, "REFUSED {m}"),
            Self::Failed(m) => write!(f, "FAILED {m}"),
        }
    }
}

/// Start-up checks: the salt's commitment is the feed's instrument, and the notaries are the ones that the feed's oracle
/// registered for its provider, and enough of them.
pub async fn check_setup<C: FeedChain>(
    config: &RelayerConfig,
    chain: &C,
    notaries: &Notaries,
) -> Result<FeedSetup, String> {
    let setup = chain.setup().await.map_err(|e| e.to_string())?;
    let ours = query_commitment(&config.symbol, config.salt).map_err(|e| format!("salt: {e}"))?;
    if ours != setup.query_commitment {
        return Err(format!(
            "the salt and symbol commit to {ours}, but the feed accepts {}: wrong salt, symbol or feed",
            setup.query_commitment
        ));
    }
    notaries.check(&setup).await?;
    Ok(setup)
}

/// One cycle.
pub async fn cycle<C: FeedChain>(
    config: &RelayerConfig,
    setup: &FeedSetup,
    chain: &C,
    notaries: &Notaries,
    prover: &Prover,
) -> Outcome {
    let started = Instant::now();
    let attested = match notaries.attest(setup, config.symbol).await {
        Ok(attested) => attested,
        Err(e @ NoAttestation::Refused(_)) => return Outcome::Refused(e.to_string()),
        Err(e) => return Outcome::Failed(e.to_string()),
    };
    let body = &attested.body;
    let held = match chain.held().await {
        Ok(held) => held,
        Err(e) => return Outcome::Failed(e.to_string()),
    };
    if body.observed_at() <= held.observed_at {
        return Outcome::NothingNew { observed_at: body.observed_at(), latest: held.observed_at };
    }
    if !held.quote_ok {
        return Outcome::QuoteOff { observed_at: body.observed_at() };
    }

    let word = |b: B256| U256::from_be_bytes(b.0);
    let expected = [
        word(setup.provider_id),
        word(setup.query_commitment),
        body.price_wad(),
        U256::from(body.observed_at()),
        word(attested.body_commitment),
    ];
    let witness = body.witness(setup.provider_id, setup.query_commitment, attested.body_commitment, config.salt);
    let proving = Instant::now();
    let snark = match prover.prove(&witness, &expected).await {
        Ok(snark) => snark,
        Err(e) => return Outcome::Failed(e.to_string()),
    };
    let prove = proving.elapsed();

    let attestation = Attestation {
        providerId: setup.provider_id,
        queryCommitment: setup.query_commitment,
        price: body.price_wad(),
        observedAt: body.observed_at(),
    };
    let proof = attested.proof(&snark);
    // The observation is stamped by the endpoint's clock; the chain's may trail it by a second or two. Wait for it
    // (bounded) rather than drop the observation.
    let mut clock_waits = 0;
    loop {
        match chain.preflight(&attestation, &proof).await {
            Ok(()) => break,
            Err(ChainError::FromTheFuture { .. }) if clock_waits < MAX_CLOCK_WAITS => {
                clock_waits += 1;
                tokio::time::sleep(CLOCK_WAIT).await;
            }
            Err(e) => return Outcome::Refused(e.to_string()),
        }
    }
    match chain.submit(&attestation, &proof).await {
        Ok(pushed) => Outcome::Pushed {
            observed_at: body.observed_at(),
            price: body.price_wad(),
            notaries: attested.notaries().collect(),
            pushed,
            prove,
            total: started.elapsed(),
        },
        Err(e) => Outcome::Failed(e.to_string()),
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Stats {
    pub cycles: u64,
    pub pushed: u64,
    pub nothing_new: u64,
    pub quote_off: u64,
    pub refused: u64,
    pub failed: u64,
    /// It left because of `give_up_after`.
    pub gave_up: bool,
}

/// How soon it tries again after a cycle that was refused or failed. The pool takes no price older than 60 s, so with a long
/// interval one that is missed would already stop it.
const TRY_AGAIN: Duration = Duration::from_secs(5);

/// Cycles every `interval` until `max_cycles` or `shutdown`, printing one line per cycle. A slow cycle delays the
/// next one rather than bunching them, and one without a price is followed by another TRY_AGAIN later. It also ends after
/// `give_up_after` of trying in vain, even in the middle of a cycle: what has got stuck in here, a new start cures.
pub async fn run<C: FeedChain>(
    config: &RelayerConfig,
    setup: &FeedSetup,
    chain: &C,
    notaries: &Notaries,
    prover: &Prover,
    max_cycles: Option<u64>,
    shutdown: impl Future<Output = ()>,
) -> Stats {
    let mut stats = Stats::default();
    let mut tick = tokio::time::interval(config.interval);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut trying_since = None;
    tokio::pin!(shutdown);
    while max_cycles.is_none_or(|n| stats.cycles < n) {
        tokio::select! {
            biased;
            () = &mut shutdown => break,
            _ = tick.tick() => {}
        }
        let deadline = *trying_since.get_or_insert_with(tokio::time::Instant::now) + config.give_up_after;
        let attempt = cycle(config, setup, chain, notaries, prover);
        let Ok(outcome) = tokio::time::timeout_at(deadline, attempt).await else {
            stats.gave_up = true;
            break;
        };
        stats.cycles += 1;
        match &outcome {
            Outcome::Pushed { .. } => stats.pushed += 1,
            Outcome::NothingNew { .. } => stats.nothing_new += 1,
            Outcome::QuoteOff { .. } => stats.quote_off += 1,
            Outcome::Refused(_) => stats.refused += 1,
            Outcome::Failed(_) => stats.failed += 1,
        }
        println!("{outcome}");
        if matches!(outcome, Outcome::Refused(_) | Outcome::Failed(_)) {
            tick.reset_after(TRY_AGAIN.min(config.interval));
        } else {
            trying_since = None;
        }
    }
    stats
}
