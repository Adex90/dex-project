import { parseAbi } from "viem";

// Minimal human-readable ABIs: only what the UI calls. Keep in sync with contracts/src (Phase 1 & 3).

export const erc20Abi = parseAbi([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);

export const darkPoolAbi = parseAbi([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function reserve0() view returns (uint128)",
  "function reserve1() view returns (uint128)",
  "function virtual0() view returns (uint256)",
  "function virtual1() view returns (uint256)",
  "function spotPrice() view returns (uint256)",
  "function invariantK() view returns (uint256)",
  "function getAmountOut(uint256 amountIn, bool zeroForOne) view returns (uint256)",
  "function extractableValue() view returns (uint256)",
  "function RETAIL_FEE_BPS() view returns (uint256)",
  "function EXTRACTION_BPS() view returns (uint256)",
  "function oracle() view returns (address)",
  "function MAX_ORACLE_AGE() view returns (uint256)",
  "function MAX_PRICE() view returns (uint256)",
  "struct JoinSplit { bytes proof; bytes32 root; bytes32[2] nullifiers; bytes32[2] commitments; bytes[2] encryptedNotes; }",
  "function depositNote(uint256 assetId, uint256 amount, JoinSplit js)",
  "function transferNote(uint256 assetId, JoinSplit js)",
  "function withdrawNote(uint256 assetId, uint256 amount, address recipient, JoinSplit js)",
  "function currentRoot() view returns (bytes32)",
  "function nullifierSpent(bytes32) view returns (bool)",
  "function nextLeafIndex() view returns (uint32)",
  "function batchSize() view returns (uint256)",
  "event NoteInserted(uint32 indexed leafIndex, bytes32 commitment, bytes encryptedNote)",
  "event BatchSettled(uint256 in0, uint256 in1, uint256 out0, uint256 out1, uint32 firstLeaf)",
  "event Rebalanced(address indexed searcher, uint256 harvest, uint256 treasuryPaid, uint256 priceBefore)",
]);

/** contracts/src/interfaces/IZKOracle.sol: the price DarkPool checks every value-moving batch against. */
export const zkOracleAbi = parseAbi(["function latestVerifiedPrice() view returns (uint256 price1e18, uint64 updatedAt)"]);

export const vaultAbi = parseAbi([
  "function asset() view returns (address)",
  "function manager() view returns (address)",
  "function managerDid() view returns (bytes32)",
  "function totalAssets() view returns (uint256)",
  "function totalShares() view returns (uint256)",
  "function sharePrice() view returns (uint256)",
  "function highWaterMark() view returns (uint256)",
  "function pendingFee() view returns (uint256)",
  "function sharesOf(address) view returns (uint256)",
  "function PERFORMANCE_FEE_BPS() view returns (uint256)",
  "function MAX_TRADE_BPS() view returns (uint256)",
  "function MAX_TRADE_LOSS_BPS() view returns (uint256)",
  "function deposit(uint256 assets, address to) returns (uint256 shares)",
  "function redeem(uint256 shares, address to) returns (uint256 assets)",
  "function settleFees()",
  "event TradeExecuted(address indexed adapter, uint256 amountIn, uint256 navBefore, uint256 navAfter)",
  "event FeeCrystallised(uint256 feeAssets, uint256 feeShares, uint256 newHighWaterMark, uint256 grossPrice)",
]);

export const sovereignBankAbi = parseAbi([
  "function demand() view returns (address)",
  "function time() view returns (address)",
]);

export const demandDepositsAbi = parseAbi([
  "function balanceOf(address token, address account) view returns (uint256)",
  "function totalDeposits(address token) view returns (uint256)",
  "function deposit(address token, uint256 amount)",
  "function withdraw(address token, uint256 amount, address to)",
  "event Deposited(address indexed token, address indexed account, uint256 amount)",
  "event Withdrawn(address indexed token, address indexed account, address to, uint256 amount)",
]);

export const timeDepositsAbi = parseAbi([
  "function MIN_TERM() view returns (uint64)",
  "function MAX_TERM() view returns (uint64)",
  "function depositCount() view returns (uint256)",
  "function heldInContract(address token) view returns (uint256)",
  "function deposits(uint256 id) view returns (address owner, address token, address adapter, uint128 principal, uint64 maturity, bool closed, bytes32 handle)",
  "function open(address token, uint256 amount, uint64 term, address adapter, bytes adapterData) returns (uint256 id)",
  "function settle(uint256 id, address to)",
  "event Opened(uint256 indexed id, address indexed owner, address token, uint256 amount, uint64 maturity, address adapter, bytes32 handle)",
  "event Settled(uint256 indexed id, address indexed owner, address to, uint256 principal, uint256 paid)",
]);

export const syntheticRwaAbi = parseAbi([
  "struct SeriesParams { address collateral; uint128 collateralPerContract; uint256 cap; uint64 expiry; bytes32 providerId; bytes32 queryCommitment; }",
  "function oracle() view returns (address)",
  "function SETTLE_WINDOW() view returns (uint64)",
  "function FALLBACK_DELAY() view returns (uint64)",
  "function seriesId(SeriesParams p) pure returns (bytes32)",
  "function createSeries(SeriesParams p) returns (bytes32 id)",
  "function series(bytes32 id) view returns (SeriesParams p, bool exists, bool settled, uint256 settlementPrice, uint64 settlementObservedAt)",
  "function pairsOutstanding(bytes32 id) view returns (uint256)",
  "function longSupply(bytes32 id) view returns (uint256)",
  "function shortSupply(bytes32 id) view returns (uint256)",
  "function longBalance(bytes32 id, address account) view returns (uint256)",
  "function shortBalance(bytes32 id, address account) view returns (uint256)",
  "function totalCollateral(address token) view returns (uint256)",
  "function longPayoutPerContract(bytes32 id) view returns (uint256)",
  "function mintPair(bytes32 id, uint256 qty, address longTo, address shortTo)",
  "function redeemPair(bytes32 id, uint256 qty, address to)",
  "function transferPosition(bytes32 id, bool isLong, address to, uint256 qty)",
  "function redeemLong(bytes32 id, uint256 qty, address to)",
  "function redeemShort(bytes32 id, uint256 qty, address to)",
  "event SeriesCreated(bytes32 indexed id, address collateral, uint256 c, uint256 cap, uint64 expiry, bytes32 providerId, bytes32 queryCommitment)",
  "event PairMinted(bytes32 indexed id, address indexed minter, address longTo, address shortTo, uint256 qty)",
  "event PairRedeemed(bytes32 indexed id, address indexed holder, uint256 qty)",
  "event Settled(bytes32 indexed id, uint256 price, uint64 observedAt)",
  "event Redeemed(bytes32 indexed id, address indexed holder, bool isLong, uint256 qty, uint256 payout)",
]);

export const zkDecoOracleAbi = parseAbi([
  "function notaryOf(bytes32 providerId) view returns (address)",
  "function verifier() view returns (address)",
  "function verifierGas() view returns (uint256)",
]);

export const optionsMarketAbi = parseAbi([
  "struct SeriesParams { address underlying; address quote; uint128 underlyingPerContract; uint128 quotePerContract; uint64 expiry; bool isCall; }",
  "function EXERCISE_WINDOW() view returns (uint64)",
  "function seriesId(SeriesParams p) pure returns (uint256)",
  "function series(uint256 id) view returns (address underlying, address quote, uint128 underlyingPerContract, uint128 quotePerContract, uint64 expiry, bool isCall, bool exists)",
  "function written(uint256 id) view returns (uint256)",
  "function exercised(uint256 id) view returns (uint256)",
  "function totalSupply(uint256 id) view returns (uint256)",
  "function collateralHeld(uint256 id) view returns (uint256)",
  "function proceedsHeld(uint256 id) view returns (uint256)",
  "function writtenBy(uint256 id, address writer) view returns (uint256)",
  "function balanceOf(uint256 id, address holder) view returns (uint256)",
  "function mintOptionToken(SeriesParams p, uint256 qty, address to) returns (uint256 id)",
  "function closePosition(uint256 id, uint256 qty)",
  "function exercise(uint256 id, uint256 qty, address to)",
  "function claimWriter(uint256 id, address to)",
  "function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)",
  "event SeriesCreated(uint256 indexed id, address underlying, address quote, uint256 u, uint256 q, uint64 expiry, bool isCall)",
  "event Written(uint256 indexed id, address indexed writer, address indexed to, uint256 qty, uint256 collateral)",
  "event Closed(uint256 indexed id, address indexed writer, uint256 qty, uint256 collateralReturned)",
  "event Exercised(uint256 indexed id, address indexed holder, address indexed to, uint256 qty, uint256 paid, uint256 received)",
  "event WriterClaimed(uint256 indexed id, address indexed writer, uint256 collateralOut, uint256 proceedsOut)",
]);
