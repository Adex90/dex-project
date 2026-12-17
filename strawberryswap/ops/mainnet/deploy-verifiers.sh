#!/usr/bin/env bash
set -euo pipefail
ENV_FILE="${1:?Uso: ./ops/mainnet/deploy-verifiers.sh ops/mainnet/<red>.env}"
set -a
# shellcheck source=/dev/null
source "$ENV_FILE"
set +a
export PATH="$HOME/.foundry/bin:$PATH"
cd "$(dirname "$0")/../../contracts"
forge script script/DeployVerifiers.s.sol --rpc-url "$RPC_URL" --private-key "$DEPLOYER_PRIVATE_KEY" --broadcast
