#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="${1:-}"

node -e '
  const fs = require("fs");
  const zk = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (zk.devKeys !== false || !zk.artifacts) {
    console.error("PREFLIGHT FAIL: manifest.generated.json still has devKeys !== false");
    process.exit(1);
  }
  if (!zk.batch) {
    console.error("PREFLIGHT FAIL: the site has no batch proving key: without a relay nobody could take an expired order back");
    process.exit(1);
  }
' "$ROOT/frontend/src/zk/manifest.generated.json"

# The contracts, the wallet, the relay and the oracle: one key per circuit, from the public phase 1 (docs/CEREMONY_C0_RUNBOOK.md).
(cd "$ROOT/circuits" && node scripts/ceremony-check.mjs release) || { echo "PREFLIGHT FAIL: the proving keys (npm ci in circuits/ first)"; exit 1; }

if [ -n "$ENV_FILE" ]; then
  [ -f "$ENV_FILE" ] || { echo "PREFLIGHT FAIL: env file not found: $ENV_FILE"; exit 1; }
  python3 - "$ENV_FILE" "$ROOT/contracts" << 'PY'
import pathlib, re, sys

p = pathlib.Path(sys.argv[1])
vals = {}
for line in p.read_text(encoding="utf-8", errors="replace").splitlines():
    s = line.strip()
    if not s or s.startswith("#") or "=" not in s:
        continue
    k, v = s.split("=", 1)
    vals[k.strip()] = v.strip().strip('"').strip("'")

errors = []
addr_re = re.compile(r"^0x[0-9a-fA-F]{40}$")
b32_re = re.compile(r"^0x[0-9a-fA-F]{64}$")
hex64_re = re.compile(r"^[0-9a-fA-F]{64}$")

for k in ["TREASURY_ADMIN", "OPERATOR_ADDRESS", "RELAYER_ADDRESS", "AUTOMATOR_ADDRESS",
          "TOKEN0_ADDRESS", "TOKEN1_ADDRESS", "JOINSPLIT_GROTH16", "BATCH_GROTH16", "ORACLE_VERIFIER", "QUOTE_FEED"]:
    v = vals.get(k, "")
    if not addr_re.match(v) or v == "0x" + "0" * 40:
        errors.append(f"{k}: invalid or missing address")

notaries = [a.strip().lower() for a in vals.get("NOTARY_ADDRESSES", "").split(",")]
if len(notaries) != 3 or len(set(notaries)) != 3 or not all(addr_re.match(a) and int(a, 16) for a in notaries):
    errors.append("NOTARY_ADDRESSES: three different addresses, separated by commas")

for k in ["PROVIDER_ID", "QUERY_COMMITMENT"]:
    if not b32_re.match(vals.get(k, "")):
        errors.append(f"{k}: invalid or missing bytes32")

for k in ["AUTOMATOR_STATE_KEY", "AUTOMATOR_OHTTP_KEY"]:
    if not hex64_re.match(vals.get(k, "")):
        errors.append(f"{k}: must be 64 hex chars")

dk = vals.get("DEPLOYER_PRIVATE_KEY", "")
if not (b32_re.match(dk) or hex64_re.match(dk)):
    errors.append("DEPLOYER_PRIVATE_KEY: invalid or missing private key")

pub_url = vals.get("AUTOMATOR_PUBLIC_URL", "")
if not pub_url.startswith("https://") or "REEMPLAZAR" in pub_url.upper():
    errors.append("AUTOMATOR_PUBLIC_URL: placeholder or non-https URL")

t0, t1 = vals.get("TOKEN0_ADDRESS", "").lower(), vals.get("TOKEN1_ADDRESS", "").lower()
if addr_re.match(t0) and addr_re.match(t1) and not (t0 < t1):
    errors.append("TOKEN0_ADDRESS must be < TOKEN1_ADDRESS")

# BERRY: an existing token, or a new Berrycoin with its fair-launch claim list (script/DeployMainnet.s.sol).
t2, claims = vals.get("TOKEN2_ADDRESS", ""), vals.get("FAIRLAUNCH_LIST", "")
if t2 and claims:
    errors.append("TOKEN2_ADDRESS or FAIRLAUNCH_LIST, not both")
elif t2 and not addr_re.match(t2):
    errors.append("TOKEN2_ADDRESS: invalid address")
elif not t2 and not claims:
    errors.append("FAIRLAUNCH_LIST: missing (BERRY's claim list), or set TOKEN2_ADDRESS")
elif claims and not (pathlib.Path(sys.argv[2]) / claims).is_file():
    errors.append(f"FAIRLAUNCH_LIST: contracts/{claims} does not exist (npm run fairlaunch in frontend/)")

# The launch price, and the first deposit that the deployer makes in the transaction that creates the pool.
v0, v1 = vals.get("VIRTUAL0", ""), vals.get("VIRTUAL1", "")
if not (v0.isdigit() and v1.isdigit() and int(v0) and int(v1)):
    errors.append("VIRTUAL0, VIRTUAL1: the first deposit, in wei")

# Chainlink's price of token1 in dollars, which the feed looks at (QUOTE_FEED), and how old it may be. The limits are
# ZkPriceFeed's; that it is the feed of that very coin is checked by the deployment itself.
age = vals.get("QUOTE_MAX_AGE", "") or "90000"
if not (age.isdigit() and 3_600 <= int(age) <= 7 * 86_400):
    errors.append("QUOTE_MAX_AGE: in seconds, from an hour to a week")

# The LPs' part of BERRY, all of it paid out from a million dollars of liquidity on (script/DeployMainnet.s.sol). The setting
# is ETH's price at the list's snapshot block; empty for none. The script itself checks that the claim list pays it.
price = vals.get("REWARDS_ETH_PRICE", "")
if price and not (price.isdigit() and int(price)):
    errors.append("REWARDS_ETH_PRICE: in whole dollars, or empty")
elif price and not claims:
    errors.append("REWARDS_ETH_PRICE goes with FAIRLAUNCH_LIST")

if errors:
    print("PREFLIGHT FAIL (" + str(p) + "):")
    for e in errors:
        print("  -", e)
    sys.exit(1)
print("OK: env file validated:", p)
print(f"CHECK BY HAND: no price while token1 is more than 2 % away from a dollar by {vals['QUOTE_FEED']}, or that is more than {int(age) / 3600:g} hours old: Chainlink has to write more often than that")
print(f"CHECK BY HAND: the pool opens at {int(v1) / int(v0):,.6g} of token1 for one of token0, with a first deposit of {int(v0) / 1e18:,.6g} and {int(v1) / 1e18:,.6g} from the deployer")
if price:
    # One of the two tokens is ETH and the other a dollar, in either order. The target was turned into shares at `price`.
    opens = max(int(v1) / int(v0), int(v0) / int(v1))
    print(f"CHECK BY HAND: LPs' rewards: all of them from $1,000,000 of liquidity on with ETH at ${int(price):,}, which is ${1e6 * (opens / int(price)) ** 0.5:,.0f} at the price that the pool opens at")
else:
    print("CHECK BY HAND: LPs' rewards: NONE, all of BERRY belongs to the list")
PY
fi

(cd "$ROOT/bots/automator" && go test ./...)
(cd "$ROOT/contracts" && forge build --silent)
echo "MAINNET PREFLIGHT: OK"
echo "Post-deploy reminder: TREASURY_ADMIN must call treasury.registerPool(pool, token1), or (pool, 0x0) if token0 is not WETH: the gas paid back is priced with the pool's oracle"
