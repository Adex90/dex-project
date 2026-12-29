//! The relayer: every ~15 s, a body signed by the notaries, its Groth16 proof and a push to ZkPriceFeed, signed by the relayer
//! vault (the relayer's key in KMS, behind the vault's policy). The relayer holds no key. See zk_oracle::relayer and
//! docs/ORACLE.md.

#![forbid(unsafe_code)]

use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use alloy::network::TxSigner;
use alloy::primitives::{Address, U256};
use zk_oracle::chain::{FeeCaps, RpcFeed};
use zk_oracle::cli::{self, Flags, TRUSTED_BOOTSTRAP};
use zk_oracle::notaries::Notaries;
use zk_oracle::prover::Prover;
use zk_oracle::relayer::{self, RelayerConfig};
use zk_oracle::vault::VaultSigner;

const USAGE: &str = "usage: relayer --rpc-url URL --chain-id ID --feed ADDRESS --notary-url URL[,URL...] --salt-file PATH
               --vault-socket PATH [--vault-timeout-ms MS] [--symbol SYMBOL]
               [--interval-ms MS] [--give-up-after-secs S] [--max-cycles N] [--zk-dir DIR] [--node PATH]
               [--prover-script PATH] [--prove-timeout-secs S] [--notary-timeout-ms MS] [--rpc-timeout-ms MS]
               [--max-fee-wei WEI] [--max-priority-fee-wei WEI] [--gas-limit GAS]

Keeps ZkPriceFeed fresh: every interval, a body signed by as many notaries as the feed's oracle asks for, a Groth16
proof of it, a preflight and a push signed by the relayer vault (vaults/threshold-signer --role relayer), which holds the relayer's key in AWS KMS
and signs ZkPriceFeed.submit only. The relayer holds no key. Relaying is permissionless: it is trusted for nothing.

  --rpc-url URL               the chain's JSON-RPC URL (required; never printed: it may hold an API key)
  --chain-id ID               the chain id, e.g. 421614 for Arbitrum Sepolia (required)
  --feed ADDRESS              the ZkPriceFeed contract (required)
  --notary-url URL[,URL...]   the notaries' base URLs: all of them, so that the prices go on when one stops (required)
  --salt-file PATH            the query salt, a field element, in a file only its owner can read (required)
  --vault-socket PATH         the relayer vault's socket (required)
  --vault-timeout-ms MS       deadline of each request to the vault (default 5000)
  --symbol SYMBOL             default ETHUSD
  --interval-ms MS            one cycle per interval (default 15000)
  --give-up-after-secs S      leave with an error after S seconds of trying in vain, to be started afresh by what runs
                              it (default 180)
  --max-cycles N              stop after N cycles (default: run until SIGTERM)
  --zk-dir DIR                zkdeco_oracle.{wasm,zkey,vkey.json} (default zk)
  --node PATH                 the node executable (default node)
  --prover-script PATH        default ../circuits/scripts/prove-zkdeco.mjs
  --prove-timeout-secs S      default 60
  --notary-timeout-ms MS      deadline of each request to a notary (default 5000)
  --rpc-timeout-ms MS         deadline of each request to the chain's node (default 10000)
  --max-fee-wei WEI           max fee per gas cap (default 2000000000)
  --max-priority-fee-wei WEI  priority fee cap (default 100000000)
  --gas-limit GAS             gas cap, Arbitrum's L1 data cost included (default 2000000)";

const VALUED: &[&str] = &[
    "--rpc-url",
    "--chain-id",
    "--feed",
    "--notary-url",
    "--salt-file",
    "--vault-socket",
    "--vault-timeout-ms",
    "--symbol",
    "--interval-ms",
    "--give-up-after-secs",
    "--max-cycles",
    "--zk-dir",
    "--node",
    "--prover-script",
    "--prove-timeout-secs",
    "--notary-timeout-ms",
    "--rpc-timeout-ms",
    "--max-fee-wei",
    "--max-priority-fee-wei",
    "--gas-limit",
];

struct Args {
    rpc_url: String,
    rpc_timeout: Duration,
    chain_id: u64,
    feed: Address,
    relayer: RelayerConfig,
    notaries: Notaries,
    vault_socket: PathBuf,
    vault_timeout: Duration,
    prover: Prover,
    caps: FeeCaps,
    max_cycles: Option<u64>,
}

fn parse(flags: &Flags) -> Result<Args, String> {
    let feed: Address = flags
        .required("--feed", "the ZkPriceFeed address")?
        .parse()
        .map_err(|_| "--feed: not an address".to_string())?;
    if feed.is_zero() {
        return Err("--feed: the zero address is not a contract".into());
    }
    let chain_id = flags.parsed::<u64>("--chain-id")?.ok_or("--chain-id is required: the relayer never guesses")?;
    let interval_ms: u64 = flags.parsed_or("--interval-ms", 15_000)?;
    if interval_ms < 1_000 {
        return Err("--interval-ms: at least 1000 (a body's timestamp has 1 s resolution)".into());
    }
    let salt_file = PathBuf::from(flags.required("--salt-file", "the query salt's file")?);
    let relayer = RelayerConfig {
        symbol: cli::symbol(flags.get("--symbol").unwrap_or("ETHUSD"))?,
        salt: cli::read_salt(&salt_file)?,
        interval: Duration::from_millis(interval_ms),
        give_up_after: Duration::from_secs(flags.parsed_or("--give-up-after-secs", 180)?),
    };
    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("HTTP client: {e}"))?;
    let urls: Vec<&str> = flags.required("--notary-url", "the notaries' base URLs")?.split(',').collect();
    let timeout = Duration::from_millis(flags.parsed_or("--notary-timeout-ms", 5_000)?);
    let notaries = Notaries::new(&urls, timeout, http).map_err(|e| format!("--notary-url: {e}"))?;
    let vault_socket = PathBuf::from(flags.required("--vault-socket", "the relayer vault's socket")?);
    let vault_timeout = Duration::from_millis(flags.parsed_or("--vault-timeout-ms", 5_000)?);
    let zk_dir = PathBuf::from(flags.get("--zk-dir").unwrap_or("zk"));
    let prover = Prover::new(
        PathBuf::from(flags.get("--node").unwrap_or("node")),
        PathBuf::from(flags.get("--prover-script").unwrap_or("../circuits/scripts/prove-zkdeco.mjs")),
        &zk_dir,
        Duration::from_secs(flags.parsed_or("--prove-timeout-secs", 60)?),
    );
    for path in [&prover.script, &prover.wasm, &prover.zkey, &prover.vkey] {
        if !path.is_file() {
            return Err(format!("{}: no such file", path.display()));
        }
    }
    let caps = FeeCaps {
        max_fee_per_gas: flags.parsed_or("--max-fee-wei", FeeCaps::TESTNET.max_fee_per_gas)?,
        max_priority_fee_per_gas: flags
            .parsed_or("--max-priority-fee-wei", FeeCaps::TESTNET.max_priority_fee_per_gas)?,
        gas_limit: flags.parsed_or("--gas-limit", FeeCaps::TESTNET.gas_limit)?,
    };
    Ok(Args {
        rpc_url: flags.required("--rpc-url", "the chain's JSON-RPC URL")?.to_string(),
        rpc_timeout: Duration::from_millis(flags.parsed_or("--rpc-timeout-ms", 10_000)?),
        chain_id,
        feed,
        relayer,
        notaries,
        vault_socket,
        vault_timeout,
        prover,
        caps,
        max_cycles: flags.parsed("--max-cycles")?,
    })
}

#[tokio::main]
async fn main() -> ExitCode {
    let parsed = Flags::parse(std::env::args().skip(1), VALUED, &[]).and_then(|flags| parse(&flags).map_err(Some));
    let args = match parsed {
        Ok(args) => args,
        Err(None) => {
            println!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        Err(Some(message)) => {
            eprintln!("error: {message}\n\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    // The vault must hold the relayer's key, sign for this chain and feed, and allow the relayer's caps.
    let signer = match VaultSigner::connect(&args.vault_socket, args.vault_timeout).await {
        Ok(signer) => signer,
        Err(e) => {
            eprintln!("error: {e}");
            return ExitCode::FAILURE;
        }
    };
    if let Some(refusal) = signer.refuses(args.chain_id, args.feed, &args.caps) {
        eprintln!("error: the vault would refuse every push: {refusal}");
        return ExitCode::FAILURE;
    }
    let address = TxSigner::address(&signer);
    let connecting = RpcFeed::connect(&args.rpc_url, args.feed, signer, args.chain_id, args.caps, args.rpc_timeout);
    let chain = match connecting.await {
        Ok(chain) => chain,
        Err(e) => {
            eprintln!("error: {e}");
            return ExitCode::FAILURE;
        }
    };
    let setup = match relayer::check_setup(&args.relayer, &chain, &args.notaries).await {
        Ok(setup) => setup,
        Err(e) => {
            eprintln!("error: {e}");
            return ExitCode::FAILURE;
        }
    };
    let balance = chain.balance().await.unwrap_or(U256::ZERO);
    eprintln!("{TRUSTED_BOOTSTRAP}");
    eprintln!(
        "relayer {address} (signed by the relayer vault at {}, balance {balance} wei) on chain {}: feed {}, provider {}, {} of the notaries {:?}, every {} ms",
        args.vault_socket.display(),
        args.chain_id,
        args.feed,
        setup.provider_id,
        setup.threshold,
        setup.notaries,
        args.relayer.interval.as_millis()
    );
    if balance.is_zero() {
        eprintln!("WARNING: the relayer has no balance: its pushes cannot pay for gas");
    }
    let stats = relayer::run(
        &args.relayer,
        &setup,
        &chain,
        &args.notaries,
        &args.prover,
        args.max_cycles,
        cli::shutdown_signal(),
    )
    .await;
    eprintln!(
        "relayer stopped: {} cycles, {} pushed, {} nothing new, {} with the quote asset off, {} refused, {} failed",
        stats.cycles, stats.pushed, stats.nothing_new, stats.quote_off, stats.refused, stats.failed
    );
    if stats.gave_up {
        eprintln!("error: {} s of trying, and no price", args.relayer.give_up_after.as_secs());
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}
