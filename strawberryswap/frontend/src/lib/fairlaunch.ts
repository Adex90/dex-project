import { concat, encodeAbiParameters, formatUnits, getAddress, isAddress, keccak256, parseUnits, type Address, type Hex } from "viem";

/**
 * BERRY's fair launch (contracts/src/tokens/FairLaunch.sol): the allocation tree, its root and its proofs, built the way
 * the contract checks them. Used by scripts/fairlaunch.ts, which turns contracts/fairlaunch/allocations.<network>.json
 * into the claim list contracts/fairlaunch/<network>.json, and by the Portfolio's claim, which reads that list.
 *
 *   leaf i  = keccak256(keccak256(abi.encode(uint256 i, address account, uint256 amount)))
 *   node    = keccak256(min(a, b) ‖ max(a, b))       (children in sorted order: a proof is just the siblings)
 *   levels  : leaves in index order; an odd last node moves up a level unchanged
 */

export const FORMAT = "strawberryswap.fairlaunch.v1";
export const DECIMALS = 18;
const BERRY = 10n ** 18n;
/** Berrycoin.MAX_SUPPLY: 21,000,000 BERRY, all of it minted to FairLaunch. */
export const MAX_SUPPLY = 21_000_000n * BERRY;
/** FairLaunch.BURN_ADDRESS: where everything unclaimed goes after the window. */
export const BURN_ADDRESS: Address = "0x000000000000000000000000000000000000dEaD";

export interface Allocation {
  account: Address;
  amount: bigint;
}

export interface Claim extends Allocation {
  index: number;
  proof: Hex[];
}

export interface ClaimList {
  root: Hex;
  total: bigint;
  claims: Claim[];
}

const ZERO = "0x0000000000000000000000000000000000000000";
const AMOUNT = /^(0|[1-9]\d*)(\.\d{1,18})?$/;
const HEX32 = /^0x[0-9a-fA-F]{64}$/;

export function leaf(index: number | bigint, account: Address, amount: bigint): Hex {
  return keccak256(
    keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "uint256" }], [BigInt(index), account, amount])),
  );
}

export function hashPair(a: Hex, b: Hex): Hex {
  return BigInt(a) < BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a]));
}

/** Every level of the tree, the leaves first and the root last. */
export function levels(leaves: readonly Hex[]): Hex[][] {
  if (leaves.length === 0) throw new Error("fairlaunch: an empty tree has no root");
  const out: Hex[][] = [[...leaves]];
  for (let level = out[0]!; level.length > 1; ) {
    const next: Hex[] = [];
    for (let i = 0; i + 1 < level.length; i += 2) next.push(hashPair(level[i]!, level[i + 1]!));
    if (level.length % 2 === 1) next.push(level[level.length - 1]!);
    out.push(next);
    level = next;
  }
  return out;
}

export function proofOf(tree: readonly Hex[][], index: number): Hex[] {
  if (!Number.isInteger(index) || index < 0 || index >= tree[0]!.length) throw new Error(`fairlaunch: no leaf ${index}`);
  const proof: Hex[] = [];
  for (let l = 0, i = index; l < tree.length - 1; l++, i >>= 1) {
    const sibling = tree[l]![i ^ 1];
    if (sibling !== undefined) proof.push(sibling);
  }
  return proof;
}

/** FairLaunch.verify, off chain. */
export function verify(proof: readonly Hex[], leafHash: Hex, root: Hex): boolean {
  let node = leafHash;
  for (const sibling of proof) node = hashPair(node, sibling);
  return BigInt(node) === BigInt(root);
}

/**
 * Reads an allocation file: `{ "allocations": [{ "account": "0x…", "amount": "1234.5" }, …] }`, amounts in whole BERRY
 * (up to 18 decimals). Refuses anything FairLaunch could not pay as written: a malformed or mis-checksummed address,
 * the zero or burn address, an account listed twice, a zero amount, or more than the supply in all. The result is in
 * address order, which fixes each allocation's index whatever the file's order.
 */
export function parseAllocations(raw: unknown): Allocation[] {
  const list = (raw as { allocations?: unknown } | null)?.allocations;
  if (!Array.isArray(list) || list.length === 0) throw new Error("fairlaunch: the file needs a non-empty `allocations` array");
  const seen = new Set<string>();
  let total = 0n;
  const out = list.map((entry: unknown, i): Allocation => {
    const { account, amount } = (entry ?? {}) as { account?: unknown; amount?: unknown };
    const where = `allocation ${i}`;
    if (typeof account !== "string" || !isAddress(account, { strict: true }))
      throw new Error(`fairlaunch: ${where}: ${String(account)} is not an address (or its checksum is wrong)`);
    const lower = account.toLowerCase();
    if (lower === ZERO || lower === BURN_ADDRESS.toLowerCase()) throw new Error(`fairlaunch: ${where}: ${account} cannot receive an allocation`);
    if (seen.has(lower)) throw new Error(`fairlaunch: ${where}: ${account} is listed twice`);
    seen.add(lower);
    if (typeof amount !== "string" || !AMOUNT.test(amount))
      throw new Error(`fairlaunch: ${where}: the amount must be a string of BERRY with at most ${DECIMALS} decimals, like "1250.5"`);
    const wei = parseUnits(amount, DECIMALS);
    if (wei === 0n) throw new Error(`fairlaunch: ${where}: a zero allocation`);
    total += wei;
    return { account: getAddress(account), amount: wei };
  });
  if (total > MAX_SUPPLY) throw new Error(`fairlaunch: the allocations add up to more than the 21,000,000 BERRY supply`);
  return out.sort((a, b) => (a.account.toLowerCase() < b.account.toLowerCase() ? -1 : 1));
}

/** Anvil's (and Hardhat's) ten development accounts: their private keys are public, so anyone can spend from them. */
const DEV_ACCOUNTS = new Set([
  "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
  "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
  "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc",
  "0x90f79bf6eb2c4f870365e785982e1f101e93b906",
  "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65",
  "0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc",
  "0x976ea74026e726554db657fa54763abd0c3a0aa9",
  "0x14dc79964da2c08b23698b3d3cc7ca32193d9955",
  "0x23618e81e3f5cdf7f54c3d65f7fbc0abf5b21e8f",
  "0xa0ee7a142d267c1f36714e4a8f75612f20a79720",
]);

/** Refuses an allocation to a development account. For every network but the testnets, where they are the testers. */
export function refuseDevAccounts(allocations: readonly Allocation[]): void {
  const found = allocations.find((a) => DEV_ACCOUNTS.has(a.account.toLowerCase()));
  if (found) throw new Error(`fairlaunch: ${found.account} is one of anvil's development accounts: its key is public, so anyone could take its BERRY`);
}

/**
 * What BERRY is given for on mainnet, and how much: decided on 24 December 2026 (docs/FAIRLAUNCH_SPEC.md, 2.3). Nobody gets
 * the rest, which burns.
 */
export const SPLIT = {
  /** The LPs' contract (contracts/src/tokens/LiquidityRewards.sol): one entry, all of it. */
  liquidity: 6_300_000n * BERRY,
  /** The key ceremony's contributors from outside the project: the same for each, and no more than CONTRIBUTORS of them. */
  ceremony: 1_050_000n * BERRY,
  /** Reviewers, by what they found. */
  review: 1_050_000n * BERRY,
} as const;
export const CONTRIBUTORS = 50n;
export type Use = keyof typeof SPLIT;

/**
 * Refuses a mainnet allocation file that breaks that split, and returns what it gives for each use. Every entry says in `for`
 * what it is for, and in `note` what proves it. The file has been through parseAllocations.
 */
export function checkSplit(raw: unknown): Record<Use, bigint> {
  const given: Record<Use, bigint> = { liquidity: 0n, ceremony: 0n, review: 0n };
  const berry = (wei: bigint) => `${formatUnits(wei, DECIMALS)} BERRY`;
  (raw as { allocations: Record<string, unknown>[] }).allocations.forEach((entry, i) => {
    const refuse = (why: string): never => {
      throw new Error(`fairlaunch: allocation ${i}: ${why}`);
    };
    const use = Object.keys(SPLIT).find((u): u is Use => u === entry.for) ?? refuse(`\`for\` has to be one of ${Object.keys(SPLIT).join(", ")}`);
    if (typeof entry.note !== "string" || !entry.note.trim()) refuse("`note` has to say what proves it");
    const amount = parseUnits(entry.amount as string, DECIMALS);
    const each = { liquidity: SPLIT.liquidity, ceremony: SPLIT.ceremony / CONTRIBUTORS, review: undefined }[use];
    if (each !== undefined && amount !== each) refuse(`for ${use} it is ${berry(each)}, and not ${berry(amount)}`);
    given[use] += amount;
    if (given[use] > SPLIT[use]) refuse(`with it there are ${berry(given[use])} for ${use}, and the most is ${berry(SPLIT[use])}`);
  });
  if (given.liquidity === 0n) throw new Error("fairlaunch: the LPs' contract is not in the file (docs/FAIRLAUNCH_SPEC.md, 3.2)");
  return given;
}

/** An allocation file's claim list, with everything that is asked of a file for that network. */
export function claimListFor(network: string, raw: unknown): ClaimList {
  const allocations = parseAllocations(raw);
  if (network !== "testnet") {
    refuseDevAccounts(allocations);
    checkSplit(raw);
  }
  return buildClaimList(allocations);
}

/** The claim list: the root FairLaunch is deployed with, and each allocation's index and proof. */
export function buildClaimList(allocations: readonly Allocation[]): ClaimList {
  const tree = levels(allocations.map((a, i) => leaf(i, a.account, a.amount)));
  const root = tree[tree.length - 1]![0]!;
  const claims = allocations.map((a, index) => ({ index, account: a.account, amount: a.amount, proof: proofOf(tree, index) }));
  return { root, total: allocations.reduce((s, a) => s + a.amount, 0n), claims };
}

/** The claim list as the JSON file the deploy scripts and the site read (amounts in wei, as decimal strings). */
export function serializeClaimList(list: ClaimList, source: string): string {
  const doc = {
    format: FORMAT,
    source,
    root: list.root,
    total: list.total.toString(),
    count: list.claims.length,
    claims: list.claims.map((c) => ({ index: c.index, account: c.account, amount: c.amount.toString(), proof: c.proof })),
  };
  return JSON.stringify(doc, null, 2) + "\n";
}

/** Reads a claim list (the site fetches it); refuses anything malformed. Proofs are checked one by one when used. */
export function parseClaimList(raw: unknown): ClaimList {
  const doc = raw as { format?: unknown; root?: unknown; total?: unknown; claims?: unknown } | null;
  if (doc?.format !== FORMAT) throw new Error("fairlaunch: not a claim list in the expected format");
  if (typeof doc.root !== "string" || !HEX32.test(doc.root)) throw new Error("fairlaunch: the claim list has no root");
  if (typeof doc.total !== "string" || !/^\d+$/.test(doc.total)) throw new Error("fairlaunch: the claim list has no total");
  if (!Array.isArray(doc.claims)) throw new Error("fairlaunch: the claim list has no claims");
  const claims = doc.claims.map((c: unknown, i): Claim => {
    const { index, account, amount, proof } = (c ?? {}) as Record<string, unknown>;
    const ok =
      index === i &&
      typeof account === "string" &&
      isAddress(account, { strict: false }) &&
      typeof amount === "string" &&
      /^\d+$/.test(amount) &&
      Array.isArray(proof) &&
      proof.every((p) => typeof p === "string" && HEX32.test(p));
    if (!ok) throw new Error(`fairlaunch: claim ${i} is malformed`);
    return { index: i, account: getAddress(account as string), amount: BigInt(amount as string), proof: proof as Hex[] };
  });
  return { root: doc.root as Hex, total: BigInt(doc.total), claims };
}

/** The allocation of `account` in `list`, if it has one. */
export function claimOf(list: ClaimList, account: Address): Claim | undefined {
  const a = account.toLowerCase();
  return list.claims.find((c) => c.account.toLowerCase() === a);
}

/** Whether `claim` is part of the tree whose root is `root` (the deployed FairLaunch's merkleRoot). */
export function provesAgainst(claim: Claim, root: Hex): boolean {
  return verify(claim.proof, leaf(claim.index, claim.account, claim.amount), root);
}
