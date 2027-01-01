//! End to end, every piece real but the exchanges and KMS: the three binaries and the relayer vault as separate
//! processes, the dev Groth16 verifier, ZkDecoOracle and ZkPriceFeed deployed on anvil, and the relayer's pushes,
//! signed by the relayer vault with the relayer's KMS key, landing on chain. Once as on the testnet, with one notary and the
//! price in dollars. And once as on mainnet: three notaries of which two have to sign, and the price in DAI.
//!
//! ```text
//! stand-in exchanges ─► price-endpoint ─► notaries (KMS) ─► relayer (proof) ─► relayer vault (KMS) ─► ZkPriceFeed
//! ```
//!
//! It needs anvil, the contracts' forge build (contracts/out) and the vault's binary, so it is ignored by default; CI
//! runs it: `forge build` in strawberryswap/contracts, the vault built, then `cargo test --test e2e_anvil -- --ignored`.
//! `ANVIL` overrides the anvil executable, `THRESHOLD_SIGNER_BIN` the vault's.

mod common;

use std::fs;
use std::io::Write;
use std::net::TcpListener;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use alloy::consensus::Transaction as _;
use alloy::network::TransactionBuilder;
use alloy::primitives::{Address, B256, Bytes, U256, address};
use alloy::providers::{DynProvider, Provider, ProviderBuilder};
use alloy::rpc::types::{Filter, TransactionRequest};
use alloy::sol;
use alloy::sol_types::{SolCall, SolConstructor, SolEvent};
use common::{FakeExchanges, FakeKms, Trouble, address_of, commitment_to, provider_id, salt, test_key};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, BufReader, Lines};
use tokio::process::{Child, ChildStdout, Command};
use zk_oracle::body::Price;
use zk_oracle::chain::IZkPriceFeed;
use zk_oracle::notary::{notary_digest, proof_len, recover};

sol! {
    #[sol(rpc)]
    contract ZkDecoOracle {
        constructor(address verifier_, uint256 verifierGas_, uint256 threshold_, bytes32[] providerIds, address[][] notaries);
    }

    #[sol(rpc)]
    contract ZkPriceFeed {
        struct Config {
            address verifier;
            bytes32 providerId;
            bytes32 queryCommitment;
            uint64 maxSubmissionDelay;
            uint256 minPrice;
            uint256 maxPrice;
            address quoteFeed;
            uint256 quoteBandBps;
            uint256 quoteMaxAge;
        }

        constructor(Config c);
        function latestVerifiedPrice() external view returns (uint256 price1e18, uint64 updatedAt);
        event PriceUpdated(uint256 price, uint64 observedAt, address indexed relayer);
    }
}

const CHAIN_ID: u64 = 421_614; // Arbitrum Sepolia's id, as the testnet relayer runs with
const QUOTE_FEED: Address = address!("0x0000000000000000000000000000000000001a7c");

/// The code of a contract that gives Chainlink's answer to every call: a round (8, usd, 0, now, 0), and 8 decimals.
fn chainlink(usd: u32) -> Bytes {
    [
        &[0x60, 8, 0x5f, 0x52, 0x63][..],
        &usd.to_be_bytes(),
        &[0x60, 0x20, 0x52, 0x42, 0x60, 0x60, 0x52, 0x60, 0xa0, 0x5f, 0xf3],
    ]
    .concat()
    .into()
}

fn contracts_out() -> PathBuf {
    common::crate_dir().join("../contracts/out")
}

/// The creation bytecode of a forge build artifact.
fn bytecode(file: &str, contract: &str) -> Vec<u8> {
    let path = contracts_out().join(file).join(format!("{contract}.json"));
    let artifact: Value = serde_json::from_str(&common::read(&path)).unwrap();
    let hex = artifact["bytecode"]["object"].as_str().unwrap_or_else(|| panic!("{}: no bytecode", path.display()));
    alloy::hex::decode(hex).unwrap()
}

/// Kills the process when the test ends, however it ends.
struct Process(Child);

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.start_kill();
    }
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

async fn start_anvil() -> (Process, String) {
    let port = free_port();
    let anvil = std::env::var("ANVIL").unwrap_or_else(|_| "anvil".into());
    let child = Command::new(&anvil)
        .args(["--port", &port.to_string(), "--chain-id", &CHAIN_ID.to_string(), "--block-time", "1", "--silent"])
        .stdout(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap_or_else(|e| panic!("{anvil}: {e} (install Foundry, or set ANVIL)"));
    let url = format!("http://127.0.0.1:{port}");
    let provider = ProviderBuilder::new().connect_http(url.parse().unwrap());
    let deadline = Instant::now() + Duration::from_secs(30);
    while provider.get_chain_id().await.is_err() {
        assert!(Instant::now() < deadline, "anvil did not start");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    (Process(child), url)
}

async fn deploy(provider: &DynProvider, from: Address, code: Vec<u8>) -> Address {
    let tx = TransactionRequest::default().with_from(from).with_deploy_code(code);
    let receipt = provider.send_transaction(tx).await.unwrap().get_receipt().await.unwrap();
    assert!(receipt.status(), "deployment reverted");
    receipt.contract_address.unwrap()
}

/// The environment the services get: PATH (for node), test credentials and region for the stand-in KMS, and no
/// AWS configuration files or instance metadata.
fn service(program: &str) -> Command {
    let mut command = Command::new(program);
    command
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("AWS_ACCESS_KEY_ID", "AKIDFAKEKMSTEST")
        .env("AWS_SECRET_ACCESS_KEY", "fake-kms-test-secret")
        .env("AWS_REGION", "us-east-1")
        .env("AWS_EC2_METADATA_DISABLED", "true")
        .env("AWS_CONFIG_FILE", "/nonexistent/aws-config")
        .env("AWS_SHARED_CREDENTIALS_FILE", "/nonexistent/aws-credentials")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    command
}

/// Starts a service and waits for its `LISTENING <address>` line.
async fn listening(mut command: Command) -> (Process, String) {
    let mut child = command.spawn().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let line = tokio::time::timeout(Duration::from_secs(30), lines.next_line()).await.unwrap().unwrap().unwrap();
    let address = line.strip_prefix("LISTENING ").unwrap_or_else(|| panic!("unexpected first line {line:?}"));
    (Process(child), format!("http://{address}"))
}

fn salt_file(dir: &Path, name: &str, salt: U256) -> PathBuf {
    let path = dir.join(name);
    let mut file = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path).unwrap();
    writeln!(file, "{salt:#x}").unwrap();
    path
}

/// The relayer vault: the relayer's key in the stand-in KMS, `ZkPriceFeed.submit` only. Returns once it listens.
async fn relayer_vault(rpc: &str, feed: Address, kms: &FakeKms, socket: &Path) -> Process {
    let binary = std::env::var_os("THRESHOLD_SIGNER_BIN").map_or_else(
        || common::crate_dir().join("../vaults/threshold-signer/target/debug/threshold-signer"),
        PathBuf::from,
    );
    let mut command = service(binary.to_str().unwrap());
    command.args([
        "--role",
        "relayer",
        "--chain-id",
        &CHAIN_ID.to_string(),
        "--rpc-url",
        rpc,
        "--kms-key-id",
        "relayer-key",
        "--kms-endpoint",
        &kms.url,
        "--kms-region",
        "us-east-1",
        "--feed",
        &feed.to_string(),
        "--max-fee-eth-per-window",
        "100",
        "--socket",
        socket.to_str().unwrap(),
    ]);
    let mut child = command.spawn().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    loop {
        let line = tokio::time::timeout(Duration::from_secs(30), lines.next_line())
            .await
            .expect("the vault did not start")
            .unwrap()
            .expect("the vault exited");
        println!("vault: {line}");
        if line.starts_with("listening on") {
            break;
        }
    }
    Process(child)
}

fn relayer(rpc: &str, feed: Address, notaries: &[&str], salt_file: &Path, vault: &Path, cycles: u64) -> Command {
    let crate_dir = common::crate_dir();
    let mut command = service(env!("CARGO_BIN_EXE_relayer"));
    command.args([
        "--rpc-url",
        rpc,
        "--chain-id",
        &CHAIN_ID.to_string(),
        "--feed",
        &feed.to_string(),
        "--notary-url",
        &notaries.join(","),
        "--salt-file",
        salt_file.to_str().unwrap(),
        "--vault-socket",
        vault.to_str().unwrap(),
        "--zk-dir",
        crate_dir.join("zk").to_str().unwrap(),
        "--prover-script",
        crate_dir.join("../circuits/scripts/prove-zkdeco.mjs").to_str().unwrap(),
        "--interval-ms",
        "3000",
        "--max-cycles",
        &cycles.to_string(),
        "--max-fee-wei",
        "100000000000",
    ]);
    command
}

/// The relayer's PUSHED lines: (observedAt, price).
fn pushed(line: &str) -> Option<(u64, U256)> {
    let rest = line.strip_prefix("PUSHED ")?;
    let field = |key: &str| rest.split_whitespace().find_map(|kv| kv.strip_prefix(key)).map(str::to_string);
    Some((field("observedAt=")?.parse().ok()?, field("price=")?.parse().ok()?))
}

async fn next_line(lines: &mut Lines<BufReader<ChildStdout>>) -> Option<String> {
    tokio::time::timeout(Duration::from_secs(120), lines.next_line()).await.expect("the relayer went quiet").unwrap()
}

/// Everything up to the relayer, on a fresh anvil: the contracts, with one notary registered per key, and the services.
struct Stack {
    symbol: &'static str,
    rpc: String,
    provider: DynProvider,
    kms: FakeKms,
    exchanges: FakeExchanges,
    feed: Address,
    relayer: Address,
    notaries: Vec<Notary>,
    dir: PathBuf,
    socket: PathBuf,
    _running: Vec<Process>,
}

struct Notary {
    process: Process,
    url: String,
    address: Address,
}

impl Drop for Stack {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

impl Stack {
    /// ETH starts at 3,456.70, 3,456.78 and 3,456.90 dollars, and DAI at 0.9990.
    async fn start(symbol: &'static str, notary_keys: &[&str], threshold: u64) -> Self {
        let (anvil, rpc) = start_anvil().await;
        let provider = ProviderBuilder::new().connect_http(rpc.parse().unwrap()).erased();
        let deployer = provider.get_accounts().await.unwrap()[0];

        // KMS: the notaries' keys and the relayer's gas key (the relayer vault's). Its address gets test ETH for gas.
        let relayer_key = test_key("e2e: relayer");
        let relayer = address_of(&relayer_key);
        let keys: Vec<(&str, _)> = notary_keys.iter().map(|k| (*k, test_key(k))).collect();
        let kms = FakeKms::start(&[&keys[..], &[("relayer-key", relayer_key)]].concat()).await;
        let _: Value = provider
            .raw_request("anvil_setBalance".into(), (relayer, U256::from(10u64).pow(U256::from(19))))
            .await
            .unwrap();

        // The contracts: the dev verifier, ZkDecoOracle registering the notaries for the provider, and the feed.
        let wad = |p: &str| Price::parse_quote(p).unwrap().wad();
        let verifier =
            deploy(&provider, deployer, bytecode("OracleGroth16Verifier.dev.sol", "OracleGroth16Verifier")).await;
        let args = ZkDecoOracle::constructorCall {
            verifier_: verifier,
            verifierGas_: U256::from(600_000),
            threshold_: U256::from(threshold),
            providerIds: vec![provider_id()],
            notaries: vec![keys.iter().map(|(_, key)| address_of(key)).collect()],
        };
        let oracle =
            deploy(&provider, deployer, [bytecode("ZkDecoOracle.sol", "ZkDecoOracle"), args.abi_encode()].concat())
                .await;
        // As on mainnet, a feed in DAI asks Chainlink's what DAI is worth. One in tUSD has nobody to ask.
        let in_dai = symbol == "ETHDAI";
        if in_dai {
            let _: Value =
                provider.raw_request("anvil_setCode".into(), (QUOTE_FEED, chainlink(99_900_000))).await.unwrap();
        }
        let args = ZkPriceFeed::constructorCall {
            c: ZkPriceFeed::Config {
                verifier: oracle,
                providerId: provider_id(),
                queryCommitment: commitment_to(symbol),
                maxSubmissionDelay: 30,
                minPrice: wad("100"),
                maxPrice: wad("100000"),
                quoteFeed: if in_dai { QUOTE_FEED } else { Address::ZERO },
                quoteBandBps: U256::from(if in_dai { 200 } else { 0 }),
                quoteMaxAge: U256::from(if in_dai { 25 * 3_600 } else { 0 }),
            },
        };
        let feed =
            deploy(&provider, deployer, [bytecode("ZkPriceFeed.sol", "ZkPriceFeed"), args.abi_encode()].concat()).await;

        // The services.
        let exchanges = FakeExchanges::start().await;
        exchanges.set_all(Some("3456.70"), Some("3456.78"), Some("3456.90"));
        exchanges.set_dai(Some("0.9990"), Some("0.9990"), Some("0.9990"));
        let sources = exchanges.list(symbol);
        let mut command = service(env!("CARGO_BIN_EXE_price-endpoint"));
        command.args(["--listen", "127.0.0.1:0", "--symbol", symbol, "--sources", &sources, "--poll-ms", "200"]);
        let (endpoint, endpoint_url) = listening(command).await;
        let mut notaries = Vec::new();
        for (id, key) in &keys {
            let mut command = service(env!("CARGO_BIN_EXE_notary"));
            command.args([
                "--listen",
                "127.0.0.1:0",
                "--provider-url",
                &format!("{endpoint_url}/v1/{symbol}"),
                "--symbol",
                symbol,
                "--provider-id",
                &provider_id().to_string(),
                "--kms-key-id",
                id,
                "--kms-endpoint",
                &kms.url,
                "--kms-region",
                "us-east-1",
                "--allow-http",
            ]);
            let (process, url) = listening(command).await;
            notaries.push(Notary { process, url, address: address_of(key) });
        }
        let port = rpc.rsplit(':').next().unwrap(); // anvil's: no other stack has it
        let dir = std::env::temp_dir().join(format!("zk-oracle-e2e-{}-{port}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("vault").join("relayer.sock");
        let vault = relayer_vault(&rpc, feed, &kms, &socket).await;
        let running = vec![anvil, endpoint, vault];
        Self { symbol, rpc, provider, kms, exchanges, feed, relayer, notaries, dir, socket, _running: running }
    }

    fn relayer(&self, notaries: &[&str], salt_file: &Path, cycles: u64) -> Command {
        let mut command = relayer(&self.rpc, self.feed, notaries, salt_file, &self.socket, cycles);
        command.args(["--symbol", self.symbol]);
        command
    }

    /// What a relayer says when it does not start.
    async fn refuses(&self, notaries: &[&str], salt_file: &Path) -> String {
        let output = self.relayer(notaries, salt_file, 1).stderr(Stdio::piped()).output().await.unwrap();
        assert!(!output.status.success());
        String::from_utf8_lossy(&output.stderr).into_owned()
    }

    /// The feed's price and time, and its `PriceUpdated` events, each with the proof that brought it.
    async fn on_chain(&self) -> ((u64, U256), Vec<(u64, U256, Address, Vec<u8>)>) {
        let latest = ZkPriceFeed::new(self.feed, &self.provider).latestVerifiedPrice().call().await.unwrap();
        let updated = ZkPriceFeed::PriceUpdated::SIGNATURE_HASH;
        let filter = Filter::new().address(self.feed).event_signature(updated).from_block(0);
        let mut events = Vec::new();
        for log in self.provider.get_logs(&filter).await.unwrap() {
            let event = log.log_decode::<ZkPriceFeed::PriceUpdated>().unwrap().inner.data;
            let tx = self.provider.get_transaction_by_hash(log.transaction_hash.unwrap()).await.unwrap().unwrap();
            let call = IZkPriceFeed::submitCall::abi_decode(tx.input()).unwrap();
            events.push((event.observedAt, event.price, event.relayer, call.proof.to_vec()));
        }
        ((latest.updatedAt, latest.price1e18), events)
    }
}

/// Who signed the body that a proof is about.
fn signers(proof: &[u8]) -> Vec<Address> {
    let digest = notary_digest(provider_id(), B256::from_slice(&proof[256..288]));
    proof[288..].chunks(65).map(|signature| recover(signature, digest).unwrap()).collect()
}

fn wad(price: &str) -> U256 {
    Price::parse_quote(price).unwrap().wad()
}

#[tokio::test]
#[ignore = "needs anvil and the contracts' forge build: CI runs it with --ignored"]
async fn the_pipeline_keeps_the_feed_fresh_on_chain() {
    let s = Stack::start("ETHUSD", &["notary-key"], 1).await;
    assert_eq!(s.on_chain().await, ((0, U256::ZERO), vec![]));
    let notary = s.notaries[0].url.as_str();

    // A relayer with the wrong salt never starts: its instrument is not the feed's.
    let wrong = salt_file(&s.dir, "wrong-salt", salt() + U256::from(1));
    let why = s.refuses(&[notary], &wrong).await;
    assert!(why.contains("wrong salt"), "{why}");

    // The relayer: four cycles, 3 s apart. After its first push the market moves to 3500, and the feed follows.
    let right = salt_file(&s.dir, "salt", salt());
    let mut child = s.relayer(&[notary], &right, 4).spawn().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut relayer_process = Process(child);
    let mut pushes = Vec::new();
    while let Some(line) = next_line(&mut lines).await {
        println!("relayer: {line}");
        if let Some(push) = pushed(&line) {
            if pushes.is_empty() {
                assert_eq!(push.1, wad("3456.78"), "the median of the three exchanges");
                s.exchanges.set_all(Some("3500.00"), Some("3500.00"), Some("3500.00"));
            }
            pushes.push(push);
        }
    }
    let status = tokio::time::timeout(Duration::from_secs(30), relayer_process.0.wait()).await.unwrap().unwrap();
    assert!(status.success(), "the relayer exited with {status}");

    assert!(pushes.len() >= 3, "at least three of four cycles push a new observation: {pushes:?}");
    assert!(pushes.windows(2).all(|w| w[1].0 > w[0].0), "each push is newer: {pushes:?}");
    assert_eq!(pushes.last().unwrap().1, wad("3500"), "the feed follows the market");

    // On chain: the feed holds the last push, and every push is a PriceUpdated from the relayer's KMS address (the
    // relayer vault's), with the notary's signature.
    let (latest, events) = s.on_chain().await;
    assert_eq!(latest, *pushes.last().unwrap());
    assert_eq!(events.len(), pushes.len());
    for ((at, price, relayer, proof), push) in events.iter().zip(&pushes) {
        assert_eq!(((*at, *price), *relayer), (*push, s.relayer));
        assert_eq!(signers(proof), [s.notaries[0].address]);
    }
    println!("{} pushes on chain by {}", events.len(), s.relayer);

    // The notary signed one digest per attestation, and KMS never saw the relayer's key sign anything else than
    // the pushes: the vault signed once per transaction, and nothing for the refused relayer.
    let signed = s.kms.signed();
    let by_relayer = signed.iter().filter(|(key, _)| key == "relayer-key").count();
    assert_eq!(by_relayer, pushes.len());
    assert!(signed.iter().any(|(key, _)| key == "notary-key"));
}

/// Public nodes fail now and then. A price that does not get through is lost, and the next one gets there all the same.
#[tokio::test]
#[ignore = "needs anvil and the contracts' forge build: CI runs it with --ignored"]
async fn a_push_that_fails_does_not_stop_the_next_ones() {
    let s = Stack::start("ETHUSD", &["notary-key"], 1).await;
    let send = "eth_sendRawTransaction";
    let node = common::gateway(&s.rpc, &[(send, Trouble::Refused), (send, Trouble::Lost)]).await;
    let salt = salt_file(&s.dir, "salt", salt());
    let run = async |command: &mut Command| {
        let output = tokio::time::timeout(Duration::from_secs(120), command.stderr(Stdio::piped()).output());
        let output = output.await.expect("the relayer did not end").unwrap();
        let text = |bytes| String::from_utf8(bytes).unwrap();
        let (said, errors) = (text(output.stdout), text(output.stderr));
        println!("{said}{errors}");
        (output.status, said, errors)
    };
    let start = |cycles| relayer(&node, s.feed, &[&s.notaries[0].url], &salt, &s.socket, cycles);

    let (status, said, _) = run(&mut start(5)).await;
    assert!(status.success());
    let (failed, pushes) = said.lines().partition::<Vec<_>, _>(|line| pushed(line).is_none());
    assert!(failed.iter().all(|line| line.starts_with("FAILED rpc: ") && line.contains("502")), "{failed:?}");
    assert_eq!((failed.len(), pushes.len()), (2, 3));
    // The one that the node took is on the chain too, although the relayer never heard.
    let (latest, events) = s.on_chain().await;
    assert_eq!((latest, events.len()), (pushed(pushes[2]).unwrap(), 4), "{events:?}");

    // Without prices it does not go on for ever: it ends with an error, and what runs it starts it afresh.
    s.exchanges.set_all(None, None, None);
    let (status, _, errors) = run(start(1_000).args(["--give-up-after-secs", "1"])).await;
    assert!(status.code() == Some(1) && errors.contains("error: 1 s of trying, and no price"));
}

/// Out of gas it goes on trying and asks its vault for nothing, which has only so many signatures an hour. They are all there
/// when somebody sends it some: the next price is a few seconds away, without starting anything again.
#[tokio::test]
#[ignore = "needs anvil and the contracts' forge build: CI runs it with --ignored"]
async fn without_gas_no_signature_is_asked_for() {
    let s = Stack::start("ETHUSD", &["notary-key"], 1).await;
    let holds = async |wei: U256| {
        let _: Value = s.provider.raw_request("anvil_setBalance".into(), (s.relayer, wei)).await.unwrap();
    };
    holds(U256::from(1)).await;
    let salt = salt_file(&s.dir, "salt", salt());
    let mut child = s.relayer(&[&s.notaries[0].url], &salt, 5).spawn().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let _relayer = Process(child);
    for _ in 0..3 {
        let line = next_line(&mut lines).await.unwrap();
        assert!(line.starts_with("FAILED no gas: the relayer holds 1 wei, and a push may cost "), "{line}");
    }
    assert!(s.kms.signed().iter().all(|(key, _)| key != "relayer-key"));
    holds(U256::from(10u64).pow(U256::from(18))).await;
    let line = next_line(&mut lines).await.unwrap();
    assert!(pushed(&line).is_some(), "{line}");
    assert_eq!(s.kms.signed().iter().filter(|(key, _)| key == "relayer-key").count(), 1);
}

/// Mainnet's oracle, for a pool quoted in DAI. With one of the three notaries killed the prices go on, signed by the other two. With another one
/// gone they stop: the feed keeps its last price until it is too old, whatever the market does.
#[tokio::test]
#[ignore = "needs anvil and the contracts' forge build: CI runs it with --ignored"]
async fn one_notary_of_three_can_be_lost_and_two_cannot() {
    let mut s = Stack::start("ETHDAI", &["notary-1", "notary-2", "notary-3"], 2).await;
    let urls: Vec<String> = s.notaries.iter().map(|n| n.url.clone()).collect();
    let urls: Vec<&str> = urls.iter().map(String::as_str).collect();
    let salt = salt_file(&s.dir, "salt", salt());
    let why = s.refuses(&urls[..1], &salt).await;
    assert!(why.contains("wants 2 notaries to sign each price, and the relayer was given 1"), "{why}");

    let mut child = s.relayer(&urls, &salt, 6).stderr(Stdio::piped()).spawn().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let said = Arc::new(Mutex::new(Vec::new()));
    let mut errors = BufReader::new(child.stderr.take().unwrap()).lines();
    let hearing = tokio::spawn({
        let said = Arc::clone(&said);
        async move {
            while let Some(line) = errors.next_line().await.unwrap() {
                println!("relayer: {line}");
                said.lock().unwrap().push(line);
            }
        }
    });
    let mut relayer_process = Process(child);
    let mut pushes = Vec::new();
    let mut failed = Vec::new();
    while let Some(line) = next_line(&mut lines).await {
        println!("relayer: {line}");
        match pushed(&line) {
            Some(push) => {
                assert!(failed.is_empty(), "two notaries are gone, and there is a price: {line}");
                pushes.push(push);
            }
            None => failed.push(line),
        }
        match pushes.len() {
            1 => s.notaries[0].process.0.kill().await.unwrap(),
            3 if failed.is_empty() => {
                s.notaries[1].process.0.kill().await.unwrap();
                s.exchanges.set_all(Some("9000.00"), Some("9000.00"), Some("9000.00"));
            }
            _ => {}
        }
    }
    assert!(relayer_process.0.wait().await.unwrap().success());
    hearing.await.unwrap();
    assert_eq!((pushes.len(), failed.len()), (3, 3), "{pushes:?} {failed:?}");
    for line in &failed {
        assert!(line.starts_with("FAILED 1 of the 2 signatures needed: "), "{line}");
        assert!(line.contains(urls[0]) && line.contains(urls[1]), "{line}");
    }
    // It said so when each one went, once.
    for url in &urls[..2] {
        let warning = format!("WARNING: notary {url}: ");
        assert_eq!(said.lock().unwrap().iter().filter(|line| line.starts_with(&warning)).count(), 1, "{said:?}");
    }

    let (latest, events) = s.on_chain().await;
    assert_eq!(latest, pushes[2]);
    assert_eq!(latest.1, wad("3460.2402402402"), "3,456.78 dollars in DAI at 0.9990; 9,000 never got in");
    assert_eq!(events.len(), 3);
    let mut left = [s.notaries[1].address, s.notaries[2].address];
    left.sort();
    for (event, proof) in events.iter().map(|e| &e.3).enumerate() {
        assert_eq!(proof.len(), proof_len(2));
        let signers = signers(proof);
        assert!(signers[0] < signers[1]);
        if event > 0 {
            assert_eq!(signers, left, "the two that are left");
        }
    }
}
