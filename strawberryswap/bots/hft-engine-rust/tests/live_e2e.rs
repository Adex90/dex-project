//! End to end on a live chain (anvil), with the real contracts, the oracle pipeline, two vaults and the engine:
//!
//! ```text
//! stand-in exchanges ─► price-endpoint ─► notary (KMS) ─► relayer: Groth16 proof, a push every 2 s
//!                                                            └─► relayer vault (KMS key; ZkPriceFeed.submit only)
//!                                                                    │
//!                                                                    ▼
//!  engine ── one batched read per tick ──► anvil: ZkPriceFeed ◄─ ZkDecoOracle ◄─ dev Groth16 verifier
//!    │ └── eth_call simulation                  DarkPool (WETH/DAI) ◄── SearcherExecutor (operator: the KMS key)
//!    └── unsigned EIP-1559 ──► operator vault (KMS key; rebalance only) ──► signed ──► eth_sendRawTransaction
//! ```
//!
//! Every key is in the stand-in KMS (the oracle crate's, speaking AWS's wire protocol): the notary's, the relayer's and
//! the operator's, each its own. The vaults check their keys against the chain at start, and refuse each other's
//! functions. The market moves from 3,456.78 to 3,500: the relayer proves and pushes the new price through its vault,
//! the pool is now 1.25 % below it, and the engine rebalances it through the operator vault. The test checks the
//! rebalance on chain (the operator key signed it, the pool moved toward the oracle, the Treasury was paid), that
//! nothing reverted, the vaults' windows and audit logs, and scans memory for the operator key while the engine trades:
//! it is in the KMS stand-in (the positive control), and in neither the vault nor the engine. The engine runs with the
//! testnet's calibration and, as there, without its markup: after a move of 0.1 % it brings the pool next to the oracle
//! too. Then DAI leaves the dollar, twice: by Chainlink's feed on the chain alone, so that ZkPriceFeed has to stop the
//! pool by itself, and everywhere.
//!
//! CI only (`--ignored`): it needs anvil (ANVIL, default `anvil`), the contracts' forge build (contracts/out), node with
//! circuits/node_modules (the relayer's prover), the oracle crate's binaries and its `stand_ins` example
//! (ORACLE_BIN_DIR, e.g. oracle/target/debug) and the vault (THRESHOLD_SIGNER_BIN).

mod common;

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::TcpListener;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use alloy::consensus::{SignableTransaction, TxEip1559};
use alloy::eips::BlockNumberOrTag;
use alloy::network::TransactionBuilder;
use alloy::primitives::{Address, B256, I256, TxKind, U256, b256, hex, keccak256};
use alloy::providers::{DynProvider, Provider, ProviderBuilder};
use alloy::rpc::types::{Filter, TransactionRequest};
use alloy::sol;
use alloy::sol_types::{SolCall, SolConstructor, SolError, SolEvent};
use common::{
    Proc, STARTUP, TempDir, VAULT_TIMEOUT_MS, key_encodings_of, scan_memory, summary, vault_binary,
};
use serde_json::Value;

const CHAIN_ID: u64 = 421_614;
/// The testnet fixtures' provider (contracts/test/fixtures/FeedFixtures.sol).
const PROVIDER_ID: B256 =
    b256!("0x08abf07e8766aa49bf37ef22bd0341a2953a237b4933784bd9fee44bda8be771");
/// Mainnet's instrument: the pool is quoted in DAI, so its price is ETH's in DAI, not in dollars.
const SYMBOL: &str = "ETHDAI";
const SALT_LABEL: &str = "StrawberrySwap.e2e.ETHDAI.salt";
/// BN254's scalar field: the salt is keccak256(label) reduced into it.
const BN254_R: U256 = U256::from_limbs([
    0x43e1f593f0000001,
    0x2833e84879b97091,
    0xb85045b68181585d,
    0x30644e72e131a029,
]);

sol! {
    #[sol(rpc)]
    contract MockERC20 {
        constructor(string n);
        function mint(address to, uint256 a) external;
        function approve(address s, uint256 a) external returns (bool);
        function balanceOf(address) external view returns (uint256);
    }

    #[sol(rpc)]
    contract MockVerifier {
        constructor(bool accept_);
    }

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
        function lastObservation() external view returns (uint256 price1e18, uint64 observedAt);
    }

    #[sol(rpc)]
    contract MockChainlink {
        constructor(string description_);
        function set(int256 usd_, uint256 at_) external;
    }

    #[sol(rpc)]
    contract DarkPool {
        constructor(
            address token0_,
            address token1_,
            address token2_,
            uint256 virtual0_,
            uint256 virtual1_,
            address joinSplitVerifier_,
            address batchVerifier_,
            address hasher_,
            address oracle_,
            address treasury_,
            uint256 batchSize_
        );
        function addLiquidity(uint256 amount0, uint256 amount1, address to) external returns (uint256 minted);
        function spotPrice() external view returns (uint256);
        function extractableValue() external view returns (uint256);
        error StaleOracle();
        event Rebalanced(address indexed searcher, uint256 harvest, uint256 lpsPaid, uint256 treasuryPaid, uint256 priceBefore);
    }

    #[sol(rpc)]
    contract SearcherExecutor {
        constructor(address operator_, address pool_);
    }
}

/// What the price endpoint answers.
fn price_at(endpoint_url: &str) -> String {
    let answer = Command::new("curl")
        .args(["-s", "--noproxy", "*"])
        .arg(format!("{endpoint_url}/v1/{SYMBOL}"))
        .output()
        .unwrap();
    String::from_utf8(answer.stdout).unwrap()
}

fn wad(tokens: u64) -> U256 {
    U256::from(tokens) * U256::from(10u64).pow(U256::from(18u64))
}

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn oracle_bin(name: &str) -> PathBuf {
    let dir = std::env::var_os("ORACLE_BIN_DIR")
        .map(PathBuf::from)
        .expect("ORACLE_BIN_DIR: the oracle crate's target/debug (cargo build --bins --example stand_ins)");
    if name == "stand_ins" {
        dir.join("examples").join(name)
    } else {
        dir.join(name)
    }
}

/// The creation bytecode of a forge build artifact (contracts/out/<file>/<contract>.json).
fn bytecode(file: &str, contract: &str) -> Vec<u8> {
    let path = repo()
        .join("contracts/out")
        .join(file)
        .join(format!("{contract}.json"));
    let artifact: Value = serde_json::from_str(
        &fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("{}: {e} (run forge build)", path.display())),
    )
    .unwrap();
    let hex = artifact["bytecode"]["object"]
        .as_str()
        .unwrap_or_else(|| panic!("{}: no bytecode", path.display()));
    alloy::primitives::hex::decode(hex).unwrap()
}

async fn deploy(provider: &DynProvider, from: Address, code: Vec<u8>) -> Address {
    let tx = TransactionRequest::default()
        .with_from(from)
        .with_deploy_code(code);
    let receipt = provider
        .send_transaction(tx)
        .await
        .unwrap()
        .get_receipt()
        .await
        .unwrap();
    assert!(receipt.status(), "a deployment reverted");
    receipt.contract_address.unwrap()
}

/// Sends a call from an unlocked anvil account and waits for its success.
async fn transact(provider: &DynProvider, from: Address, to: Address, input: Vec<u8>) {
    let tx = TransactionRequest::default()
        .with_from(from)
        .with_to(to)
        .with_input(input);
    let receipt = provider
        .send_transaction(tx)
        .await
        .unwrap()
        .get_receipt()
        .await
        .unwrap();
    assert!(receipt.status(), "a set-up call to {to} reverted");
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

/// A service with test credentials and region for the stand-in KMS, and no AWS configuration of the runner's.
fn service(program: PathBuf) -> Command {
    let mut command = Command::new(program);
    command
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("AWS_ACCESS_KEY_ID", "AKIDFAKEKMSTEST")
        .env("AWS_SECRET_ACCESS_KEY", "fake-kms-test-secret")
        .env("AWS_REGION", "us-east-1")
        .env("AWS_EC2_METADATA_DISABLED", "true")
        .env("AWS_CONFIG_FILE", "/nonexistent/aws-config")
        .env(
            "AWS_SHARED_CREDENTIALS_FILE",
            "/nonexistent/aws-credentials",
        );
    command
}

/// The value of `key=` in a line such as `LISTENING kms=http://… exchanges=http://…`.
fn field(line: &str, key: &str) -> String {
    line.split_whitespace()
        .find_map(|kv| kv.strip_prefix(&format!("{key}=")))
        .unwrap_or_else(|| panic!("no {key} in {line}"))
        .to_string()
}

/// The engine's JSON event lines of one kind.
fn events(stdout: &str, kind: &str) -> Vec<Value> {
    stdout
        .lines()
        .filter(|l| l.starts_with('{'))
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|v| v["event"] == kind)
        .collect()
}

/// A vault of `role` with its key in the stand-in KMS, on `socket`. Returns once it listens, after its start-up
/// checks against the chain.
fn spawn_kms_vault(
    role: &'static str,
    key_id: &str,
    kms: &str,
    socket: &Path,
    args: &[&str],
) -> Proc {
    let mut command = service(vault_binary().to_path_buf());
    command
        .args([
            "--role",
            role,
            "--chain-id",
            &CHAIN_ID.to_string(),
            "--kms-key-id",
            key_id,
            "--kms-endpoint",
            kms,
            "--kms-region",
            "us-east-1",
            "--socket",
        ])
        .arg(socket)
        .args(args);
    let vault = Proc::spawn(role, &mut command);
    let banner = vault.wait_for(STARTUP, |l| l.starts_with("threshold-signer:"));
    assert!(
        banner.contains(&format!("role {role}")) && banner.contains(&format!("KMS key {key_id}")),
        "{banner}"
    );
    vault.wait_for(STARTUP, |l| l.starts_with("listening on"));
    vault
}

/// One request to a vault, one reply.
fn ask(socket: &Path, request: &Value) -> Value {
    use std::io::{BufRead, BufReader, Write};
    let mut stream = std::os::unix::net::UnixStream::connect(socket).unwrap();
    writeln!(stream, "{request}").unwrap();
    let mut reply = String::new();
    BufReader::new(stream).read_line(&mut reply).unwrap();
    serde_json::from_str(&reply).unwrap()
}

/// A request to sign `input` to `to`: what a client of another role would send.
fn sign_request(to: Address, input: Vec<u8>) -> Value {
    let tx = TxEip1559 {
        chain_id: CHAIN_ID,
        nonce: 0,
        gas_limit: 300_000,
        max_fee_per_gas: 30_000_000_000,
        max_priority_fee_per_gas: 1_000_000_000,
        to: TxKind::Call(to),
        input: input.into(),
        ..TxEip1559::default()
    };
    let mut payload = Vec::new();
    tx.encode_for_signing(&mut payload);
    serde_json::json!({ "id": 1, "method": "sign_transaction", "params": { "tx": hex::encode_prefixed(payload) } })
}

/// Sets what the stand-in sources say ("price": ETH in dollars; "dai": DAI in dollars).
fn tell(admin: &str, what: &str, value: &str) {
    let url = format!("{admin}/{what}");
    let sent = Command::new("curl")
        .args(["-s", "--noproxy", "*", "-X", "POST", "-d", value, &url])
        .status()
        .unwrap();
    assert!(sent.success());
}

/// `extractableValue()` as it would answer in a block with this time. It needs a fresh price, like every batch and every
/// rebalance.
async fn extractable_at(provider: &DynProvider, pool: Address, time: u64) -> Result<Value, String> {
    let data = alloy::hex::encode_prefixed(DarkPool::extractableValueCall {}.abi_encode());
    let call = serde_json::json!({ "to": pool, "data": data });
    let block = serde_json::json!({ "time": format!("{time:#x}") });
    provider
        .raw_request(
            "eth_call".into(),
            (call, "latest", serde_json::json!({}), block),
        )
        .await
        .map_err(|e| e.to_string())
}

#[tokio::test]
#[ignore = "needs anvil, the forge build, node, the oracle binaries and the vault: CI runs it with --ignored"]
async fn the_engine_rebalances_the_live_pool_through_the_vault() {
    let dir = TempDir::new("live");

    // ---- anvil
    let port = free_port();
    let rpc = format!("http://127.0.0.1:{port}");
    let anvil_bin = std::env::var("ANVIL").unwrap_or_else(|_| "anvil".into());
    let _anvil = Proc::spawn(
        "anvil",
        Command::new(&anvil_bin).args([
            "--port",
            &port.to_string(),
            "--chain-id",
            &CHAIN_ID.to_string(),
            "--block-time",
            "1",
            "--silent",
        ]),
    );
    let provider = ProviderBuilder::new()
        .connect_http(rpc.parse().unwrap())
        .erased();
    let deadline = Instant::now() + STARTUP;
    while provider.get_chain_id().await.is_err() {
        assert!(Instant::now() < deadline, "anvil did not start");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let deployer = provider.get_accounts().await.unwrap()[0];

    // ---- the stand-ins: KMS (the notary's, the relayer's and the operator's keys) and the exchanges at 3456.78
    let stand_ins = Proc::spawn(
        "stand-ins",
        Command::new(oracle_bin("stand_ins")).args([
            "--price",
            "3456.78",
            "--key",
            "notary-key=e2e: notary",
            "--key",
            "relayer-key=e2e: relayer",
            "--key",
            "operator-key=e2e: operator",
        ]),
    );
    let notary_line = stand_ins.wait_for(STARTUP, |l| l.starts_with("KEY notary-key "));
    let notary: Address = notary_line
        .split_whitespace()
        .nth(2)
        .unwrap()
        .parse()
        .unwrap();
    let relayer_line = stand_ins.wait_for(STARTUP, |l| l.starts_with("KEY relayer-key "));
    let relayer: Address = relayer_line
        .split_whitespace()
        .nth(2)
        .unwrap()
        .parse()
        .unwrap();
    let operator_line = stand_ins.wait_for(STARTUP, |l| l.starts_with("KEY operator-key "));
    let operator: Address = operator_line
        .split_whitespace()
        .nth(2)
        .unwrap()
        .parse()
        .unwrap();
    let listening = stand_ins.wait_for(STARTUP, |l| l.starts_with("LISTENING "));
    let (kms, exchanges, admin) = (
        field(&listening, "kms"),
        field(&listening, "exchanges"),
        field(&listening, "admin"),
    );

    // ---- the instrument: ETH in DAI, hidden behind a salt
    let salt = U256::from_be_bytes(keccak256(SALT_LABEL).0) % BN254_R;
    let salt_file = dir.0.join("ethdai.salt");
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&salt_file)
        .unwrap();
    writeln!(file, "{salt:#x}").unwrap();
    drop(file);
    let commitment = service(oracle_bin("query-commitment"))
        .args(["--symbol", SYMBOL, "--salt-file"])
        .arg(&salt_file)
        .output()
        .unwrap();
    let commitment = String::from_utf8(commitment.stdout).unwrap();
    let query_commitment: B256 = commitment
        .lines()
        .find_map(|line| line.strip_prefix("QUERY_COMMITMENT="))
        .expect("query-commitment prints it")
        .parse()
        .unwrap();

    // ---- the contracts
    let token_a = deploy(
        &provider,
        deployer,
        [
            bytecode("Mocks.sol", "MockERC20"),
            MockERC20::constructorCall { n: "WETH".into() }.abi_encode(),
        ]
        .concat(),
    )
    .await;
    let token_b = deploy(
        &provider,
        deployer,
        [
            bytecode("Mocks.sol", "MockERC20"),
            MockERC20::constructorCall { n: "DAI".into() }.abi_encode(),
        ]
        .concat(),
    )
    .await;
    // The oracle prices token0 in token1, so WETH must sort first, as it does on Arbitrum One.
    assert!(token_a < token_b, "WETH must be token0 for an ETHDAI price");
    let (weth, dai) = (token_a, token_b);
    let treasury = deploy(&provider, deployer, bytecode("Mocks.sol", "MockTreasury")).await;
    let accept = MockVerifier::constructorCall { accept_: true }.abi_encode();
    let join_split = deploy(
        &provider,
        deployer,
        [bytecode("Mocks.sol", "MockVerifier"), accept.clone()].concat(),
    )
    .await;
    let batch = deploy(
        &provider,
        deployer,
        [bytecode("Mocks.sol", "MockVerifier"), accept].concat(),
    )
    .await;
    let hasher = deploy(&provider, deployer, bytecode("Mocks.sol", "MockHasher")).await;
    let verifier = deploy(
        &provider,
        deployer,
        bytecode("OracleGroth16Verifier.dev.sol", "OracleGroth16Verifier"),
    )
    .await;
    let args = ZkDecoOracle::constructorCall {
        verifier_: verifier,
        verifierGas_: U256::from(600_000u64),
        threshold_: U256::from(1u64),
        providerIds: vec![PROVIDER_ID],
        notaries: vec![vec![notary]],
    };
    let zkdeco = deploy(
        &provider,
        deployer,
        [
            bytecode("ZkDecoOracle.sol", "ZkDecoOracle"),
            args.abi_encode(),
        ]
        .concat(),
    )
    .await;
    let chainlink = deploy(
        &provider,
        deployer,
        [
            bytecode("Mocks.sol", "MockChainlink"),
            MockChainlink::constructorCall {
                description_: "DAI / USD".into(),
            }
            .abi_encode(),
        ]
        .concat(),
    )
    .await;
    let args = ZkPriceFeed::constructorCall {
        c: ZkPriceFeed::Config {
            verifier: zkdeco,
            providerId: PROVIDER_ID,
            queryCommitment: query_commitment,
            maxSubmissionDelay: 30,
            minPrice: wad(100),
            maxPrice: wad(100_000),
            quoteFeed: chainlink,
            quoteBandBps: U256::from(200u64),
            quoteMaxAge: U256::from(25 * 3_600u64),
        },
    };
    let feed = deploy(
        &provider,
        deployer,
        [
            bytecode("ZkPriceFeed.sol", "ZkPriceFeed"),
            args.abi_encode(),
        ]
        .concat(),
    )
    .await;
    let berry = deploy(
        &provider,
        deployer,
        [
            bytecode("Mocks.sol", "MockERC20"),
            MockERC20::constructorCall { n: "BERRY".into() }.abi_encode(),
        ]
        .concat(),
    )
    .await;
    // The pool at the starting price: 1000 WETH and 3,456,780 DAI, real and virtual alike.
    let args = DarkPool::constructorCall {
        token0_: weth,
        token1_: dai,
        token2_: berry,
        virtual0_: wad(1_000),
        virtual1_: wad(3_456_780),
        joinSplitVerifier_: join_split,
        batchVerifier_: batch,
        hasher_: hasher,
        oracle_: feed,
        treasury_: treasury,
        batchSize_: U256::from(4u64),
    };
    let pool = deploy(
        &provider,
        deployer,
        [bytecode("DarkPool.sol", "DarkPool"), args.abi_encode()].concat(),
    )
    .await;
    let args = SearcherExecutor::constructorCall {
        operator_: operator,
        pool_: pool,
    };
    let executor = deploy(
        &provider,
        deployer,
        [
            bytecode("SearcherExecutor.sol", "SearcherExecutor"),
            args.abi_encode(),
        ]
        .concat(),
    )
    .await;
    for (token, amount) in [(weth, wad(1_000)), (dai, wad(3_456_780))] {
        transact(
            &provider,
            deployer,
            token,
            MockERC20::mintCall {
                to: deployer,
                a: amount,
            }
            .abi_encode(),
        )
        .await;
        transact(
            &provider,
            deployer,
            token,
            MockERC20::approveCall {
                s: pool,
                a: U256::MAX,
            }
            .abi_encode(),
        )
        .await;
    }
    let add = DarkPool::addLiquidityCall {
        amount0: wad(1_000),
        amount1: wad(3_456_780),
        to: deployer,
    };
    transact(&provider, deployer, pool, add.abi_encode()).await;
    // The executor's inventory: 20 WETH and 100,000 DAI. Gas for the operator's and the relayer's addresses.
    transact(
        &provider,
        deployer,
        weth,
        MockERC20::mintCall {
            to: executor,
            a: wad(20),
        }
        .abi_encode(),
    )
    .await;
    transact(
        &provider,
        deployer,
        dai,
        MockERC20::mintCall {
            to: executor,
            a: wad(100_000),
        }
        .abi_encode(),
    )
    .await;
    for account in [operator, relayer] {
        let _: Value = provider
            .raw_request("anvil_setBalance".into(), (account, wad(10)))
            .await
            .unwrap();
    }
    let darkpool = DarkPool::new(pool, &provider);
    let spot_before = darkpool.spotPrice().call().await.unwrap();
    assert_eq!(spot_before, U256::from(3_456_780_000_000_000_000_000u128));

    // ---- the oracle pipeline: endpoint, notary, relayer (a push every 2 s)
    let sources = [
        ("coinbase", ""),
        ("kraken", ""),
        ("bitstamp", ""),
        ("chainlink", "/rpc"),
    ]
    .map(|(source, path)| format!("{source}={exchanges}{path}"))
    .join(",");
    let mut command = service(oracle_bin("price-endpoint"));
    command.args([
        "--listen",
        "127.0.0.1:0",
        "--symbol",
        SYMBOL,
        "--sources",
        &sources,
        "--poll-ms",
        "200",
    ]);
    let endpoint = Proc::spawn("price-endpoint", &mut command);
    let endpoint_line = endpoint.wait_for(STARTUP, |l| l.starts_with("LISTENING "));
    let endpoint_url = format!(
        "http://{}",
        endpoint_line.trim_start_matches("LISTENING ").trim()
    );
    let mut command = service(oracle_bin("notary"));
    command.args([
        "--listen",
        "127.0.0.1:0",
        "--provider-url",
        &format!("{endpoint_url}/v1/{SYMBOL}"),
        "--symbol",
        SYMBOL,
        "--provider-id",
        &PROVIDER_ID.to_string(),
        "--kms-key-id",
        "notary-key",
        "--kms-endpoint",
        &kms,
        "--kms-region",
        "us-east-1",
        "--allow-http",
    ]);
    let notary_proc = Proc::spawn("notary", &mut command);
    let notary_line = notary_proc.wait_for(STARTUP, |l| l.starts_with("LISTENING "));
    let notary_url = format!(
        "http://{}",
        notary_line.trim_start_matches("LISTENING ").trim()
    );
    // The relayer vault: the relayer's key, ZkPriceFeed.submit only; its key must not be the executor's operator.
    let relayer_socket = dir.0.join("relayer.sock");
    let mut relayer_vault = spawn_kms_vault(
        "relayer",
        "relayer-key",
        &kms,
        &relayer_socket,
        &[
            "--rpc-url",
            &rpc,
            "--feed",
            &feed.to_string(),
            "--executor",
            &executor.to_string(),
            "--max-fee-eth-per-window",
            "1000",
        ],
    );
    let oracle_dir = repo().join("oracle");
    let mut command = service(oracle_bin("relayer"));
    command.args([
        "--rpc-url",
        &rpc,
        "--chain-id",
        &CHAIN_ID.to_string(),
        "--feed",
        &feed.to_string(),
        "--notary-url",
        &notary_url,
        "--symbol",
        SYMBOL,
        "--salt-file",
        salt_file.to_str().unwrap(),
        "--vault-socket",
        relayer_socket.to_str().unwrap(),
        "--zk-dir",
        oracle_dir.join("zk").to_str().unwrap(),
        "--prover-script",
        repo()
            .join("circuits/scripts/prove-zkdeco.mjs")
            .to_str()
            .unwrap(),
        "--interval-ms",
        "2000",
        "--max-fee-wei",
        "100000000000",
    ]);
    let relayer_proc = Proc::spawn("relayer", &mut command);
    relayer_proc.wait_for(Duration::from_secs(120), |l| l.starts_with("PUSHED "));

    // ---- the operator vault (the operator's key, rebalance only) and the engine, live
    let operator_socket = dir.0.join("operator.sock");
    let mut vault = spawn_kms_vault(
        "operator",
        "operator-key",
        &kms,
        &operator_socket,
        &[
            "--rpc-url",
            &rpc,
            "--executor",
            &executor.to_string(),
            "--max-fee-eth-per-window",
            "1000",
            "--max-volume0-per-window",
            "1000e18",
            "--max-volume1-per-window",
            "10000000e18",
        ],
    );
    // Strict separation, live: each vault refuses the other role's function, and their keys differ.
    let selector = |signature: &str| keccak256(signature)[..4].to_vec();
    let submit = [
        selector("submit((bytes32,bytes32,uint256,uint64),bytes)"),
        vec![0u8; 64],
    ]
    .concat();
    let refused = ask(&operator_socket, &sign_request(feed, submit));
    assert_eq!(refused["error"]["code"], "policy", "{refused}");
    assert!(
        refused["error"]["message"]
            .as_str()
            .unwrap()
            .contains("relayer role's function"),
        "{refused}"
    );
    let rebalance = [
        selector("rebalance(uint256,uint256,uint256,uint256,uint256)"),
        vec![0u8; 160],
    ]
    .concat();
    let refused = ask(&relayer_socket, &sign_request(executor, rebalance));
    assert!(
        refused["error"]["message"]
            .as_str()
            .unwrap()
            .contains("operator role's function"),
        "{refused}"
    );
    let (operator_policy, relayer_policy) = (
        ask(
            &operator_socket,
            &serde_json::json!({ "id": 2, "method": "policy" }),
        )["result"]
            .clone(),
        ask(
            &relayer_socket,
            &serde_json::json!({ "id": 3, "method": "policy" }),
        )["result"]
            .clone(),
    );
    assert_eq!(
        (
            operator_policy["role"].as_str(),
            relayer_policy["role"].as_str()
        ),
        (Some("operator"), Some("relayer"))
    );
    assert_eq!(operator_policy["address"], operator.to_string());
    assert_eq!(relayer_policy["address"], relayer.to_string());
    assert_eq!(
        (
            operator_policy["key"].as_str(),
            relayer_policy["key"].as_str()
        ),
        (Some("aws-kms"), Some("aws-kms"))
    );
    let mut engine = Proc::spawn(
        "engine",
        Command::new(env!("CARGO_BIN_EXE_hft-engine"))
            .arg("--vault-socket")
            .arg(&operator_socket)
            .arg("--calibration")
            .arg(repo().join("ops/testnet/calibration.json"))
            .args([
                "--vault-timeout-ms",
                VAULT_TIMEOUT_MS,
                "--rpc-url",
                &rpc,
                "--chain-id",
                &CHAIN_ID.to_string(),
                "--executor",
                &executor.to_string(),
                "--feed",
                &feed.to_string(),
                "--target-token0",
                "20",
                "--gas-limit",
                "500000",
                "--no-markup",
                "--json",
                "--metrics-every",
                "20",
                "--log-txs",
            ]),
    );
    let banner = engine.wait_for(STARTUP, |l| l.starts_with("hft-engine: LIVE"));
    assert!(banner.contains(&CHAIN_ID.to_string()), "{banner}");
    let deployment = engine.wait_for(STARTUP, |l| l.starts_with("deployment:"));
    assert!(
        deployment.contains(&pool.to_string()) && deployment.contains(&feed.to_string()),
        "{deployment}"
    );
    // On the starting price the pool sits on the oracle: nothing worth a rebalance.
    std::thread::sleep(Duration::from_secs(3));
    assert!(
        events(&engine.stdout(), "sent").is_empty(),
        "{}",
        engine.transcript()
    );

    // ---- the market moves to 3500: the relayer proves and pushes it, the engine rebalances the pool toward it
    tell(&admin, "price", "3500.00");
    relayer_proc.wait_for(Duration::from_secs(60), |l| {
        l.starts_with("PUSHED ") && l.contains("price=3500000000000000000000")
    });
    let mined = engine.wait_for(Duration::from_secs(60), |l| {
        l.contains("\"event\":\"mined\"")
    });
    let mined: Value = serde_json::from_str(&mined).unwrap();
    assert_eq!(mined["status"], "success", "{mined}");
    assert_eq!(
        mined["from"].as_str().unwrap().parse::<Address>().unwrap(),
        operator
    );
    let tx: B256 = mined["tx"].as_str().unwrap().parse().unwrap();

    // ---- while it trades: the operator key is in KMS (the stand-in's memory), in neither the vault's nor the engine's
    let needles = key_encodings_of(keccak256("e2e: operator"));
    let in_kms = scan_memory(stand_ins.pid(), &needles);
    assert!(
        !in_kms.found.is_empty(),
        "positive control: the scan finds the key in the KMS stand-in: {in_kms:?}"
    );
    let in_vault = scan_memory(vault.pid(), &needles);
    assert!(
        in_vault.bytes > 1 << 20 && in_vault.found.is_empty(),
        "the operator key is in the vault's memory: {in_vault:?}"
    );
    let in_engine = scan_memory(engine.pid(), &needles);
    assert!(
        in_engine.bytes > 4 << 20 && in_engine.mappings > 10,
        "the scan read the engine: {in_engine:?}"
    );
    assert!(
        in_engine.found.is_empty(),
        "the key is in the live engine's memory as {:?}",
        in_engine.found
    );
    eprintln!(
        "memory scan (live): operator key found in the KMS stand-in as {:?}; vault {} MiB, found as {:?}; engine {} MiB in {} mappings, found as {:?}",
        in_kms.found,
        in_vault.bytes >> 20,
        in_vault.found,
        in_engine.bytes >> 20,
        in_engine.mappings,
        in_engine.found
    );

    // ---- on chain
    let receipt = provider
        .get_transaction_receipt(tx)
        .await
        .unwrap()
        .expect("the rebalance's receipt");
    assert!(receipt.status());
    assert_eq!((receipt.from, receipt.to), (operator, Some(executor)));
    let rebalanced = provider
        .get_logs(
            &Filter::new()
                .address(pool)
                .event_signature(DarkPool::Rebalanced::SIGNATURE_HASH)
                .from_block(0),
        )
        .await
        .unwrap();
    assert!(!rebalanced.is_empty());
    for log in &rebalanced {
        let event = log.log_decode::<DarkPool::Rebalanced>().unwrap().inner.data;
        assert_eq!(event.searcher, executor);
        assert!(
            event.treasuryPaid > U256::ZERO && event.treasuryPaid == event.harvest / U256::from(10)
        );
        assert_eq!(
            event.lpsPaid + event.treasuryPaid,
            event.harvest * U256::from(8) / U256::from(10)
        );
    }
    let spot_after = darkpool.spotPrice().call().await.unwrap();
    let oracle = wad(3_500);
    let gap = |p: U256| if p > oracle { p - oracle } else { oracle - p };
    assert!(
        gap(spot_after) < gap(spot_before),
        "the pool moved toward the oracle: {spot_before} → {spot_after}"
    );
    let paid = MockERC20::new(dai, &provider)
        .balanceOf(treasury)
        .call()
        .await
        .unwrap();
    assert!(paid > U256::ZERO, "the Treasury was paid its cut");

    // ---- a move of 0.1 %. With the model's markup the engine would leave the pool there, and the orders that nearly cancel
    // each other waiting: the pool's fee covers a difference of 0.05 %
    tell(&admin, "price", "3503.50");
    let oracle = wad(7_007) / U256::from(2u64);
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        let spot = darkpool.spotPrice().call().await.unwrap();
        if spot.abs_diff(oracle) < oracle / U256::from(5_000u64) {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "the pool stayed at {spot}\n{}",
            engine.transcript()
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    tell(&admin, "price", "3500.00");

    // ---- the engine stops cleanly and accounts for everything
    assert!(
        engine.terminate(Duration::from_secs(10)).success(),
        "{}",
        engine.transcript()
    );
    let stdout = engine.stdout();
    let s = summary(&stdout);
    assert!(s["sent"] >= 1.0 && s["mined"] >= 1.0, "{s:?}");
    assert_eq!(
        (s["reverted"], s["rejected"], s["withdrawn"]),
        (0.0, 0.0, 0.0),
        "{s:?}\n{}",
        engine.transcript()
    );
    let metrics = events(&stdout, "metrics");
    let last = metrics.last().expect("a metrics snapshot");
    assert!(last["latency"]["read"]["count"].as_u64().unwrap() >= 20);
    assert!(
        last["latency"]["simulate"]["count"].as_u64().unwrap()
            >= last["counters"]["sent"].as_u64().unwrap(),
        "every broadcast was simulated first: {last}"
    );
    eprintln!(
        "live engine: {} sent, {} mined, {} beaten; spot {spot_before} → {spot_after}; treasury paid {paid}",
        s["sent"], s["mined"], s["beaten"]
    );
    // ---- the drill: DAI leaves the dollar, so there is no price, and the pool stops with it (docs/FAIRLAUNCH_SPEC.md, 4.1)
    let feed = ZkPriceFeed::new(feed, &provider);
    let stale = alloy::hex::encode(DarkPool::StaleOracle::SELECTOR);
    let chainlink_says = async |usd: u64| -> u64 {
        let latest = provider.get_block_by_number(BlockNumberOrTag::Latest);
        let at = latest.await.unwrap().unwrap().header.timestamp;
        let call = MockChainlink::setCall {
            usd_: I256::from_raw(U256::from(usd)),
            at_: U256::from(at),
        };
        transact(&provider, deployer, chainlink, call.abi_encode()).await;
        at
    };
    // First by Chainlink's feed on the chain and by nothing else, as if the price service and the notaries were wrong. The
    // prices go on, signed, and the feed gives none to the pool from that very moment, however new the last one is.
    relayer_proc.wait_for(Duration::from_secs(30), |l| l.starts_with("PUSHED "));
    darkpool.extractableValue().call().await.unwrap();
    let at = chainlink_says(97_500_000).await;
    let refused = darkpool.extractableValue().call().await.unwrap_err();
    assert!(refused.to_string().contains(&stale), "{refused}");
    let given = feed.latestVerifiedPrice().call().await.unwrap();
    assert_eq!((given.price1e18, given.updatedAt), (U256::ZERO, 0));
    let held = feed.lastObservation().call().await.unwrap();
    assert!(
        held.observedAt + 30 > at,
        "the last price is of {}, and it is {at}",
        held.observedAt
    );
    // The service noticed nothing, and the relayer did: nobody pays for a push that is no use.
    let quote_off = |l: &str| l.starts_with("QUOTE_OFF observedAt=");
    relayer_proc.wait_for(Duration::from_secs(30), quote_off);
    let held = feed.lastObservation().call().await.unwrap();
    let answer = price_at(&endpoint_url);
    assert!(answer.contains(SYMBOL), "{answer}");
    relayer_proc.wait_for(Duration::from_secs(30), quote_off);
    assert_eq!(
        feed.lastObservation().call().await.unwrap().observedAt,
        held.observedAt
    );
    chainlink_says(99_900_000).await;
    relayer_proc.wait_for(Duration::from_secs(30), |l| l.starts_with("PUSHED "));
    darkpool.extractableValue().call().await.unwrap();
    // And then everywhere: the service itself has no price any more.
    tell(&admin, "dai", "0.9750");
    for _ in 0..2 {
        relayer_proc.wait_for(Duration::from_secs(30), |l| {
            l.starts_with("FAILED 0 of the 1 signatures needed")
        });
    }
    assert_eq!(
        price_at(&endpoint_url),
        "no price: DAI is at $0.975, more than 2 % away from a dollar"
    );
    let last = feed.latestVerifiedPrice().call().await.unwrap();
    assert!(
        extractable_at(&provider, pool, last.updatedAt + 60)
            .await
            .is_ok()
    );
    let refused = extractable_at(&provider, pool, last.updatedAt + 61)
        .await
        .unwrap_err();
    assert!(refused.contains(&stale), "{refused}");
    // It comes back, and so does the pool. One ETH is now worth a few more DAI than dollars: 3500 / 0.999.
    tell(&admin, "dai", "0.9990");
    relayer_proc.wait_for(Duration::from_secs(60), |l| {
        l.starts_with("PUSHED ") && l.contains("price=3503503503503500000000")
    });
    let back = feed.latestVerifiedPrice().call().await.unwrap();
    assert!(back.updatedAt > last.updatedAt);
    darkpool.extractableValue().call().await.unwrap();
    eprintln!(
        "drill: no price for {} s while DAI was at $0.975, and then {} DAI for one ETH",
        back.updatedAt - last.updatedAt,
        back.price1e18
    );

    // The operator vault counted the rebalance in its window. Its nonce view is its last chain read, made at the next
    // signature or by its idle check (every 10 s): once that read sees the rebalance mined, it has verified the spent
    // nonce against the rebalance's receipt (its own transaction), and nothing stopped it.
    let policy = |id: u64| {
        ask(
            &operator_socket,
            &serde_json::json!({ "id": id, "method": "policy" }),
        )["result"]
            .clone()
    };
    assert!(
        policy(4)["window"]["used"]["signatures"].as_u64().unwrap() >= 1,
        "{}",
        policy(5)
    );
    let deadline = Instant::now() + Duration::from_secs(30);
    let verified = loop {
        let now = policy(6);
        if now["nonce"]["next"].as_u64().unwrap() >= 1 {
            break now;
        }
        assert!(
            Instant::now() < deadline,
            "the vault never read its spent nonce: {now}"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    };
    assert_eq!(verified["nonce"]["halted"], Value::Null, "{verified}");
    assert!(vault.terminate(Duration::from_secs(10)).success());
    assert!(
        vault.stderr().contains(&format!("tx {tx}")),
        "the vault's audit log has the rebalance"
    );
    // The relayer vault signed every push, and only pushes.
    assert!(relayer_vault.terminate(Duration::from_secs(10)).success());
    let audit = relayer_vault.stderr();
    assert!(audit.contains("audit: signed submit nonce 0"), "{audit}");
    assert!(!audit.contains("audit: signed rebalance"), "{audit}");
    eprintln!(
        "relayer vault: {} pushes signed",
        audit.matches("audit: signed submit").count()
    );
}
