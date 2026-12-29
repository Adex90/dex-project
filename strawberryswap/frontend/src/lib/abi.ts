import { parseAbi } from "viem";

// Minimal human-readable ABIs: only what the UI calls. Keep in sync with contracts/src (Phase 1 & 3).

export const erc20Abi = parseAbi([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);

/** contracts/src/testnet/TestToken.sol: a token of the testnet, and the faucet in it. */
export const testTokenAbi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function faucet()",
  "function faucetAmount() view returns (uint256)",
  "function faucetCap() view returns (uint256)",
  "function faucetMinted() view returns (uint256)",
  "function nextFaucetAt(address) view returns (uint256)",
]);

export const darkPoolAbi = parseAbi([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function token2() view returns (address)",
  "function reserve0() view returns (uint128)",
  "function reserve1() view returns (uint128)",
  "function virtual0() view returns (uint256)",
  "function virtual1() view returns (uint256)",
  "function spotPrice() view returns (uint256)",
  "function invariantK() view returns (uint256)",
  "function getAmountOut(uint256 amountIn, bool zeroForOne) view returns (uint256)",
  "function extractableValue() view returns (uint256)",
  "function BATCH_VERSION() view returns (uint256)",
  "function FEE_BPS() view returns (uint256)",
  "function TREASURY_FEE_SHARE_BPS() view returns (uint256)",
  "function MIN_SWAPS() view returns (uint256)",
  "function EXTRACTION_BPS() view returns (uint256)",
  "function TREASURY_HARVEST_BPS() view returns (uint256)",
  "function oracle() view returns (address)",
  "function MAX_ORACLE_AGE() view returns (uint256)",
  "function MAX_PRICE() view returns (uint256)",
  "struct JoinSplit { bytes proof; bytes32 root; bytes32[2] nullifiers; bytes32[2] commitments; bytes[2] encryptedNotes; }",
  "function depositNote(uint256 assetId, uint256 amount, JoinSplit js)",
  "function transferNote(uint256 assetId, JoinSplit js)",
  "function withdrawNote(uint256 assetId, uint256 amount, address recipient, JoinSplit js)",
  "struct Batch { bytes proof; bytes32 root; uint64 tNow; bytes32[] nullifiers; bytes32[] commitments; bytes[] encryptedNotes; uint256 in0; uint256 in1; uint256 out0; uint256 out1; uint256 X; uint256 Y; uint256 P; uint256 feeOut0; uint256 feeOut1; }",
  "function settleBatch(Batch b)",
  "function effectiveReserves() view returns (uint256 x, uint256 y)",
  "function currentRoot() view returns (bytes32)",
  "function nullifierSpent(bytes32) view returns (bool)",
  "function nextLeafIndex() view returns (uint32)",
  "function batchSize() view returns (uint256)",
  "event NoteInserted(uint32 indexed leafIndex, bytes32 commitment, bytes encryptedNote)",
  "event BatchFee(uint256 feeOut0, uint256 feeOut1, uint256 treasury0, uint256 treasury1)",
  "event BatchSettled(uint256 in0, uint256 in1, uint256 out0, uint256 out1, uint32 firstLeaf)",
  "event Rebalanced(address indexed searcher, uint256 harvest, uint256 lpsPaid, uint256 treasuryPaid, uint256 priceBefore)",
]);

/**
 * contracts/src/interfaces/IZKOracle.sol: the price DarkPool checks every value-moving batch against. The rest is only in
 * contracts/src/oracle/ZkPriceFeed.sol: the last price pushed, usable or not, and what it asks of the quote asset.
 */
export const zkOracleAbi = parseAbi([
  "function latestVerifiedPrice() view returns (uint256 price1e18, uint64 updatedAt)",
  "function lastObservation() view returns (uint256 price1e18, uint64 observedAt)",
  "function quoteFeed() view returns (address)",
  "function quoteBandBps() view returns (uint256)",
  "function quoteMaxAge() view returns (uint256)",
]);

/** A Chainlink feed in dollars: `answer` has 8 decimals. */
export const chainlinkAbi = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

/** contracts/src/tokens/Berrycoin.sol: a plain ERC-20 whose constructor minted the whole supply to its fair launch. */
export const berrycoinAbi = parseAbi(["function fairLaunch() view returns (address)"]);

/** contracts/src/tokens/FairLaunch.sol: pays the allocations of `merkleRoot` until `claimDeadline`, then burns the rest. */
export const fairLaunchAbi = parseAbi([
  "function merkleRoot() view returns (bytes32)",
  "function claimDeadline() view returns (uint64)",
  "function isClaimed(uint256 index) view returns (bool)",
  "function claim(uint256 index, address account, uint256 amount, bytes32[] proof)",
]);

export const optionsMarketAbi = parseAbi([
  "struct SeriesParams { address underlying; address quote; uint128 underlyingPerContract; uint128 quotePerContract; uint64 expiry; bool isCall; }",
  "function EXERCISE_WINDOW() view returns (uint64)",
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
