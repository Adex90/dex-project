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
          "TOKEN0_ADDRESS", "TOKEN1_ADDRESS", "JOINSPLIT_GROTH16", "BATCH_GROTH16", "ORACLE_VERIFIER"]:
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

if errors:
    print("PREFLIGHT FAIL (" + str(p) + "):")
    for e in errors:
        print("  -", e)
    sys.exit(1)
print("OK: env file validated:", p)
PY
fi

(cd "$ROOT/bots/automator" && go test ./...)
(cd "$ROOT/contracts" && forge build --silent)
echo "MAINNET PREFLIGHT: OK"
echo "Post-deploy reminder: TREASURY_ADMIN must call treasury.registerPool(pool, token1), or (pool, 0x0) if token0 is not WETH: the gas paid back is priced with the pool's oracle"
