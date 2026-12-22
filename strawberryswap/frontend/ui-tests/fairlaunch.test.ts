// BERRY's fair-launch tree (src/lib/fairlaunch.ts): what the allocation file accepts, the tree and its proofs, the
// claim list's round trip, and the committed testnet list being this code's output. Run: npm run test:unit
// (contracts/test/FairLaunchList.t.sol checks the same list against the contract, in Solidity.)
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { getAddress, keccak256, parseUnits, type Address, type Hex } from "viem";
import {
  BURN_ADDRESS,
  buildClaimList,
  claimOf,
  FORMAT,
  hashPair,
  leaf,
  levels,
  MAX_SUPPLY,
  parseAllocations,
  parseClaimList,
  proofOf,
  provesAgainst,
  refuseDevAccounts,
  serializeClaimList,
  verify,
} from "../src/lib/fairlaunch";

const A = "0x00000000000000000000000000000000000a11ce";
const B = "0x0000000000000000000000000000000000000b0b";
const C = "0x00000000000000000000000000000000000ca201";
const addr = (n: number): Address => getAddress(`0x${(0x10000 + n).toString(16).padStart(40, "0")}`);
const alloc = (...entries: [string, string][]) => ({ allocations: entries.map(([account, amount]) => ({ account, amount })) });

test("allocations: amounts in BERRY to the wei, sorted by address whatever the file's order", () => {
  const out = parseAllocations(alloc([C, "1"], [A, "12345.678"], [B, "0.000000000000000001"]));
  assert.deepEqual(
    out.map((a) => [a.account, a.amount]),
    [
      [getAddress(B), 1n],
      [getAddress(A), parseUnits("12345.678", 18)],
      [getAddress(C), 10n ** 18n],
    ],
  );
  // the order of the file does not change the tree
  assert.equal(buildClaimList(out).root, buildClaimList(parseAllocations(alloc([A, "12345.678"], [B, "0.000000000000000001"], [C, "1"]))).root);
});

test("allocations: refuses what FairLaunch could not pay as written", () => {
  const bad: [unknown, RegExp][] = [
    [{}, /non-empty `allocations`/],
    [alloc(), /non-empty `allocations`/],
    [alloc(["0x00000000000000000000000000000000000a11CE", "1"]), /checksum/], // mixed case, wrong checksum (0x…0A11cE)
    [alloc(["0x1234", "1"]), /not an address/],
    [alloc(["0x0000000000000000000000000000000000000000", "1"]), /cannot receive/],
    [alloc([BURN_ADDRESS, "1"]), /cannot receive/],
    [alloc([A, "1"], [getAddress(A), "2"]), /listed twice/], // the same account, another spelling
    [alloc([A, "1"], [A, "2"]), /listed twice/],
    [alloc([A, "0"]), /zero allocation/],
    [alloc([A, "0.0"]), /zero allocation/],
    [alloc([A, "1.0000000000000000001"]), /at most 18 decimals/],
    [alloc([A, "-1"]), /at most 18 decimals/],
    [alloc([A, "1e18"]), /at most 18 decimals/],
    [alloc([A, "01"]), /at most 18 decimals/],
    [{ allocations: [{ account: A, amount: 1 }] }, /must be a string/],
    [alloc([A, "21000000"], [B, "0.000000000000000001"]), /more than the 21,000,000/],
  ];
  for (const [raw, msg] of bad) assert.throws(() => parseAllocations(raw), msg, JSON.stringify(raw));
  // the whole supply is fine
  assert.equal(parseAllocations(alloc([A, "21000000"]))[0]!.amount, MAX_SUPPLY);
});

test("allocations: outside the testnets, none to anvil's development accounts", () => {
  const testnet = parseAllocations(JSON.parse(readFileSync(new URL("../../contracts/fairlaunch/allocations.testnet.json", import.meta.url), "utf8")));
  assert.equal(testnet.length, 10);
  for (const a of testnet) assert.throws(() => refuseDevAccounts([a]), /its key is public/, a.account);
  assert.doesNotThrow(() => refuseDevAccounts(parseAllocations(alloc([A, "1"], [B, "2"]))));
});

test("tree: a single allocation is its own root, with an empty proof", () => {
  const list = buildClaimList(parseAllocations(alloc([A, "5"])));
  assert.equal(list.root, leaf(0, getAddress(A), 5n * 10n ** 18n));
  assert.deepEqual(list.claims[0]!.proof, []);
  assert.ok(provesAgainst(list.claims[0]!, list.root));
});

test("tree: every proof verifies, for every size from 1 to 33 (odd nodes move up unchanged)", () => {
  for (let n = 1; n <= 33; n++) {
    const list = buildClaimList(Array.from({ length: n }, (_, i) => ({ account: addr(i), amount: BigInt(i + 1) })));
    for (const c of list.claims) {
      assert.ok(provesAgainst(c, list.root), `size ${n}, claim ${c.index}`);
      assert.ok(c.proof.length <= Math.ceil(Math.log2(n)), `size ${n}: the proof is at most the tree's depth`);
    }
  }
});

test("tree: the proof binds the index, the account and the amount", () => {
  const list = buildClaimList(Array.from({ length: 5 }, (_, i) => ({ account: addr(i), amount: 1000n + BigInt(i) })));
  const c = list.claims[2]!;
  assert.ok(provesAgainst(c, list.root));
  assert.ok(!provesAgainst({ ...c, index: 3 }, list.root));
  assert.ok(!provesAgainst({ ...c, account: addr(9) }, list.root));
  assert.ok(!provesAgainst({ ...c, amount: c.amount + 1n }, list.root));
  assert.ok(!provesAgainst({ ...c, proof: list.claims[1]!.proof }, list.root));
  const tampered = [...c.proof];
  tampered[0] = keccak256("0x01");
  assert.ok(!provesAgainst({ ...c, proof: tampered }, list.root));
  assert.ok(!provesAgainst(c, keccak256("0x02")), "another root");
});

test("tree: inner nodes hash their children in sorted order, leaves are hashed twice", () => {
  const x = keccak256("0x0a"), y = keccak256("0x0b");
  assert.equal(hashPair(x, y), hashPair(y, x));
  const tree = levels([x, y, keccak256("0x0c")]);
  assert.equal(tree.length, 3);
  assert.equal(tree[1]![1], keccak256("0x0c"), "the odd node moves up unchanged");
  assert.deepEqual(proofOf(tree, 2), [tree[1]![0]]);
  assert.ok(verify(proofOf(tree, 2), keccak256("0x0c"), tree[2]![0]!));
  assert.throws(() => levels([]), /empty tree/);
  assert.throws(() => proofOf(tree, 3), /no leaf/);
});

test("claim list: survives its JSON round trip; lookups ignore address case", () => {
  const list = buildClaimList(parseAllocations(alloc([A, "1"], [B, "2"], [C, "3"])));
  const back = parseClaimList(JSON.parse(serializeClaimList(list, "allocations.test.json")));
  assert.deepEqual(back, list);
  assert.equal(claimOf(back, getAddress(B).toLowerCase() as Address)?.amount, 2n * 10n ** 18n);
  assert.equal(claimOf(back, addr(7)), undefined);
});

test("claim list: refuses a malformed file", () => {
  const good = JSON.parse(serializeClaimList(buildClaimList(parseAllocations(alloc([A, "1"], [B, "2"]))), "x.json"));
  const broken = (f: (d: typeof good) => void) => {
    const d = structuredClone(good);
    f(d);
    return d;
  };
  assert.throws(() => parseClaimList(broken((d) => (d.format = "other"))), /expected format/);
  assert.throws(() => parseClaimList(broken((d) => (d.root = "0x12"))), /no root/);
  assert.throws(() => parseClaimList(broken((d) => (d.total = 5))), /no total/);
  assert.throws(() => parseClaimList(broken((d) => (d.claims[1].index = 0))), /claim 1 is malformed/);
  assert.throws(() => parseClaimList(broken((d) => (d.claims[0].amount = "1.5"))), /claim 0 is malformed/);
  assert.throws(() => parseClaimList(broken((d) => (d.claims[0].proof = ["0x1234"]))), /claim 0 is malformed/);
  assert.throws(() => parseClaimList(null), /expected format/);
});

test("the committed testnet claim list is the output of its allocation file", () => {
  const dir = new URL("../../contracts/fairlaunch/", import.meta.url);
  const allocations = parseAllocations(JSON.parse(readFileSync(new URL("allocations.testnet.json", dir), "utf8")));
  const committed = readFileSync(new URL("testnet.json", dir), "utf8");
  assert.equal(committed, serializeClaimList(buildClaimList(allocations), "allocations.testnet.json"));
  const list = parseClaimList(JSON.parse(committed));
  assert.equal(JSON.parse(committed).format, FORMAT);
  for (const c of list.claims) assert.ok(provesAgainst(c, list.root as Hex));
  // The browser e2e's user (anvil #1) has an allocation to claim.
  assert.ok(claimOf(list, "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"));
});
