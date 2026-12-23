#!/usr/bin/env bash
# Despliega los tres verificadores Groth16 de la ceremonia, y ningun otro (docs/CEREMONY_C0_RUNBOOK.md).
set -euo pipefail
ENV_FILE="${1:?Uso: ./ops/mainnet/deploy-verifiers.sh ops/mainnet/<red>.env}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

# Primero, y antes de cargar ninguna clave privada, la comprobacion completa: cada verificador es, byte a byte, el que exporta
# la clave con la que se prueba. El script de Foundry solo ve el registro de la ceremonia y la clave del verificador.
(cd "$ROOT/circuits" && node scripts/ceremony-check.mjs release) || {
  echo "NO SE DESPLIEGA NADA: faltan las claves de la ceremonia, o no coinciden (antes, npm ci en circuits/)" >&2
  exit 1
}

set -a
# shellcheck source=/dev/null
source "$ENV_FILE"
set +a
export PATH="$HOME/.foundry/bin:$PATH"
cd "$ROOT/contracts"
# DEPLOYER_PRIVATE_KEY la lee el script: en la linea de comandos la veria cualquier otro programa de esta maquina.
forge script script/DeployVerifiers.s.sol --rpc-url "$RPC_URL" --broadcast
