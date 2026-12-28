// Builds BERRY's fair-launch claim list from its allocation file:
//
//   contracts/fairlaunch/allocations.<network>.json  ->  contracts/fairlaunch/<network>.json
//
// The claim list holds the Merkle root FairLaunch is deployed with (the deploy scripts read it: script/ClaimList.sol) and
// every allocation's index and proof; the site serves a copy (scripts/prepare-fairlaunch.mjs) so the Portfolio can claim.
// The output depends only on the allocations (sorted by address), so anyone can rebuild it and compare the root.
//
//   npm run fairlaunch                       # testnet: write contracts/fairlaunch/testnet.json
//   npm run fairlaunch -- --network mainnet  # another allocation file: never with anvil's public accounts in it, and only
//                                            # with the split that was decided (docs/FAIRLAUNCH_SPEC.md, 2.3)
//   npm run fairlaunch -- --check            # CI: exit 1 if the committed claim list is not this file's output
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatUnits } from "viem";
import { checkSplit, claimListFor, DECIMALS, MAX_SUPPLY, provesAgainst, serializeClaimList } from "../src/lib/fairlaunch";

const args = process.argv.slice(2);
const check = args.includes("--check");
const at = args.indexOf("--network");
const network = at >= 0 ? args[at + 1] : "testnet";
if (!network || !/^[a-z0-9-]+$/.test(network)) throw new Error("fairlaunch: --network takes a name like testnet or mainnet");

const dir = join(dirname(fileURLToPath(import.meta.url)), "../../contracts/fairlaunch");
const source = `allocations.${network}.json`;
const target = join(dir, `${network}.json`);

const allocations = JSON.parse(readFileSync(join(dir, source), "utf8"));
const list = claimListFor(network, allocations);
for (const c of list.claims) if (!provesAgainst(c, list.root)) throw new Error(`fairlaunch: the proof of claim ${c.index} does not verify`);
const json = serializeClaimList(list, source);

const berry = (wei: bigint) => `${formatUnits(wei, DECIMALS)} BERRY`;
const uses = network === "testnet" ? "" : ` (${Object.entries(checkSplit(allocations)).map(([use, wei]) => `${use} ${formatUnits(wei, DECIMALS)}`).join(", ")})`;
const summary = `${list.claims.length} allocations, ${berry(list.total)}${uses}; ${berry(MAX_SUPPLY - list.total)} unallocated (burned after the window); root ${list.root}`;

if (check) {
  let committed = "";
  try {
    committed = readFileSync(target, "utf8");
  } catch {
    // reported below
  }
  if (committed !== json) {
    console.error(`fairlaunch: contracts/fairlaunch/${network}.json is not the claim list of ${source}: run npm run fairlaunch and commit it`);
    process.exit(1);
  }
  console.log(`fairlaunch: contracts/fairlaunch/${network}.json is up to date: ${summary}`);
} else {
  writeFileSync(target, json);
  console.log(`fairlaunch: wrote contracts/fairlaunch/${network}.json: ${summary}`);
}
