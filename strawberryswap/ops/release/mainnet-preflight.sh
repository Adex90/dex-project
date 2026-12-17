#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
node -e 'const zk=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(zk.devKeys!==false||!zk.artifacts) process.exit(1);' "$ROOT/frontend/src/zk/manifest.generated.json"
(cd "$ROOT/bots/automator" && go test ./...)
(cd "$ROOT/contracts" && forge build --silent)
echo "MAINNET PREFLIGHT: OK"
