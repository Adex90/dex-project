#!/usr/bin/env bash
# The testnet machine, from the inside. cloudshell.sh runs this through Systems Manager, as root; nobody has to log in.
#
#   machine.sh build COMMIT REGION OPERATOR RELAYER AUTOMATOR NOTARY   (each signer: 'KEY_ARN ROLE_ARN')
#                                    everything that can exist before the contracts: programs, users, keys. In the background
#   machine.sh progress              how that goes; ends with READY or FAILED
#   machine.sh public                what the deployment of the contracts needs from here: nothing secret
#   machine.sh prices MANIFEST RELAYER_ADDRESS AUTOMATOR_ADDRESS       (the manifest in base64) starts the prices and the bot
#   machine.sh relay                 starts the relay and prints its public key
#   machine.sh stop|start prices|relay
#   machine.sh status
#
# Every step can be repeated: it does what is missing. Programs go to /opt/strawberryswap/COMMIT, and `current` points to the
# one in use, so going back to an earlier commit is `build` with that commit, and takes seconds.
set -euo pipefail
export HOME=/root LC_ALL=C.UTF-8
OPT=/opt/strawberryswap ETC=/etc/strawberryswap LOG=/var/log/strawberryswap-build.log
REPOSITORY=${REPOSITORY:-https://codeload.github.com/Adex90/dex-project/tar.gz}
RPC_URL=${RPC_URL:-https://sepolia-rollup.arbitrum.io/rpc}
PROVIDER=rothbard/ethusd-endpoint/testnet
# Who asks each vault for signatures. The notary signs prices, not transactions, and needs none.
declare -A CLIENT=([operator]=rebalancer [relayer]=price-relayer [automator]=automator)
FIRST=(strawberryswap-front strawberryswap-endpoint strawberryswap-notary)
PRICES=(strawberryswap-vault@relayer strawberryswap-prices strawberryswap-vault@operator strawberryswap-rebalancer)
RELAY=(strawberryswap-vault@automator strawberryswap-relay)

say() { echo "[$(date +%H:%M:%S)] $*"; }
die() { echo "ERROR: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run it as root"

# ------------------------------------------------------------------------------------------------ build
# A download that is not byte for byte the one that was tried is refused.
pinned() {
  curl -fsSL --retry 5 -o "$3" "$1" || die "no answer: $1"
  echo "$2  $3" | sha256sum -c --quiet || die "not the expected file: $1"
}

packages() {
  say "packages"
  dnf -y -q install gcc cmake xz tar gzip jq openssl python3 shadow-utils nginx nftables nodejs22 nodejs22-npm >/dev/null
  # Proving a batch and compiling need more than 2 GB for a moment.
  if [ "$(awk '/^(MemTotal|SwapTotal)/{s+=$2} END{print int(s/1024)}' /proc/meminfo)" -lt 4500 ] && [ ! -e /var/strawberryswap.swap ]; then
    say "3 GB of disk as extra memory"
    (umask 077 && dd if=/dev/zero of=/var/strawberryswap.swap.new bs=1M count=3072 status=none)
    mkswap /var/strawberryswap.swap.new >/dev/null
    mv /var/strawberryswap.swap.new /var/strawberryswap.swap
    echo "/var/strawberryswap.swap none swap defaults 0 0" >>/etc/fstab
    swapon /var/strawberryswap.swap || say "WARNING: this machine does not take it"
  fi
}

compile() { # $1: commit, $2: where to
  local rust=1.97.0 go=1.26.11 t=x86_64-unknown-linux-gnu part sum out=$2.new crate
  work=$(mktemp -d /var/tmp/strawberryswap-build.XXXXXX)
  cd "$work"
  say "sources of ${1:0:7}"
  curl -fsSL --retry 5 "$REPOSITORY/$1" | tar -xz --strip-components=2 --wildcards '*/strawberryswap/bots/automator/*' \
    '*/strawberryswap/bots/hft-engine-rust/*' '*/strawberryswap/oracle/*' '*/strawberryswap/vaults/threshold-signer/*' \
    '*/strawberryswap/circuits/package*.json' '*/strawberryswap/circuits/scripts/prove-zkdeco.mjs' '*/strawberryswap/ops/testnet/*'
  rm -rf -- "$out" && mkdir -p "$out"
  cp -r ops/testnet/{units,nginx.conf,calibration.json} "$out/"
  # The programs of a commit that changed none of them are the ones that are already here.
  find oracle vaults bots circuits -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum >"$out/sources"
  if cmp -s "$out/sources" "$OPT/current/sources"; then
    say "the same programs as before"
    cp -r "$OPT"/current/{bin,oracle-zk,batch-zk,circuits} "$out/"
    placed "$out" "$2"
    return
  fi
  say "the compilers"
  while read -r part sum; do
    pinned "https://static.rust-lang.org/dist/$part-$rust-$t.tar.xz" "$sum" part.tar.xz
    tar -xJf part.tar.xz && mkdir -p rust && cp -a "$part-$rust-$t/$part"*/. rust/ && rm -rf part.tar.xz "$part-$rust-$t"
  done <<SUMS
rustc 0a8787303c88b018af61b5c53a0c7024d516d175e623eeab35a35eab11dbcad0
rust-std 0c43618128a7a6b96b0b04c04cf7b28dd52fb0991a74c9615fbd1a684ff88712
cargo 5c5bc94af02797b699bb7d4e85b356192eab9fb50376053a1e6edf509fcf7129
SUMS
  pinned "https://proxy.golang.org/golang.org/toolchain/@v/v0.0.1-go$go.linux-amd64.zip" e1edb778de0aa08c8e827f5a873b35a46afe680fb241482c531725b2355e470d go.zip
  python3 -m zipfile -e go.zip go && rm go.zip
  local goroot=$work/go/golang.org/toolchain@v0.0.1-go$go.linux-amd64
  chmod -R u+x "$goroot/bin" "$goroot/pkg/tool"

  mkdir "$out/bin"
  for crate in oracle vaults/threshold-signer bots/hft-engine-rust; do
    say "compiling $crate (minutes)"
    (cd "$crate" && PATH=$work/rust/bin:$PATH CARGO_HOME=$work/cargo CARGO_TARGET_DIR=$work/target nice cargo build --release --locked --quiet)
  done
  install -s -m 0755 target/release/{price-endpoint,notary,relayer,query-commitment,threshold-signer,hft-engine} "$out/bin/"
  say "compiling the relay"
  (cd bots/automator && GOROOT=$goroot GOPATH=$work/gopath GOCACHE=$work/gocache GOTOOLCHAIN=local GOFLAGS="-mod=readonly -modcacherw" CGO_ENABLED=0 \
    nice "$goroot/bin/go" build -trimpath -ldflags="-s -w" -o "$out/bin/automator" ./cmd/automator)

  say "the provers and their keys"
  for part in oracle bots/automator; do (cd "$part/zk" && sha256sum -c --quiet SHA256SUMS) || die "a proving key of $part is not the committed one"; done
  cp -r oracle/zk "$out/oracle-zk" && cp -r bots/automator/zk "$out/batch-zk"
  (cd circuits && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent)
  cp -r circuits "$out/circuits"
  placed "$out" "$2"
}

placed() { # it is there whole, or it is not there
  chmod -R go=rX "$1"
  rm -rf -- "$2" && mv "$1" "$2" && touch "$2/ready"
  cd / && rm -rf --one-file-system -- "$work"
}

user() { id -u "$1" >/dev/null 2>&1 || useradd --system --user-group --home-dir "/var/lib/$1" --shell /sbin/nologin "$1"; }

people() {
  local signer role
  user price-endpoint; user price-relayer; user rebalancer; user automator; user front
  for signer in operator relayer automator notary; do
    user "signer-$signer"
    install -d -m 0700 -o "signer-$signer" -g "signer-$signer" "/var/lib/signer-$signer" "/var/lib/signer-$signer/.aws"
    role=$(sed -n "s/^${signer^^}_ROLE=//p" "$ETC/keys.env")
    # Its own role, which alone may sign with its key. No key is on this machine: KMS signs.
    printf '[default]\nregion = %s\nrole_arn = %s\ncredential_source = Ec2InstanceMetadata\nrole_session_name = signer-%s\n' \
      "$(sed -n 's/^REGION=//p' "$ETC/keys.env")" "$role" "$signer" >"/var/lib/signer-$signer/.aws/config"
    chown "signer-$signer:signer-$signer" "/var/lib/signer-$signer/.aws/config" && chmod 0600 "/var/lib/signer-$signer/.aws/config"
    [ "$signer" = notary ] || getent group "vault-$signer" >/dev/null || groupadd --system "vault-$signer"
  done
}

# The machine's credentials come from the metadata service. Only root (Systems Manager) and the four signers reach it, as in
# infra/terraform. Its name keeps it out of the hardening of the others: it needs to touch the firewall.
guard() {
  local uids=0 signer
  for signer in operator relayer automator notary; do uids+=", $(id -u "signer-$signer")"; done
  cat >"$ETC/metadata-guard.nft" <<NFT
table inet strawberry_metadata
delete table inet strawberry_metadata
table inet strawberry_metadata {
  chain output {
    type filter hook output priority filter; policy accept;
    ip daddr 169.254.169.254 meta skuid { $uids } accept
    ip6 daddr fd00:ec2::254 meta skuid { $uids } accept
    ip daddr 169.254.169.254 counter reject
    ip6 daddr fd00:ec2::254 counter reject
  }
}
NFT
  cat >/etc/systemd/system/strawberry-metadata-guard.service <<'UNIT'
[Unit]
Description=Instance metadata for root and the signers only
DefaultDependencies=no
Before=network-pre.target
Wants=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/strawberryswap/metadata-guard.nft

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload && systemctl enable --quiet strawberry-metadata-guard && systemctl restart strawberry-metadata-guard
}

# Made once, and kept: a new salt would be another price feed, and a new relay key another site.
secrets() {
  local tls=$ETC/tls hash
  [ -e "$ETC/relayer.salt" ] || "$1/bin/query-commitment" --salt-file "$ETC/relayer.salt" --new-salt >/dev/null
  chown price-relayer "$ETC/relayer.salt"
  "$1/bin/query-commitment" --salt-file "$ETC/relayer.salt" --provider-label "$PROVIDER" >"$ETC/feed.env"
  [ -s "$ETC/relay.env" ] || (umask 077 && printf 'AUTOMATOR_OHTTP_KEY=%s\nAUTOMATOR_STATE_KEY=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" >"$ETC/relay.env")
  if [ ! -e "$tls/localhost.crt" ]; then
    say "a certificate for the price endpoint, that only the notary trusts"
    rm -rf "$tls" && install -d -m 0755 "$tls" "$tls/authority"
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 -subj "/CN=StrawberrySwap testnet machine" \
      -addext "keyUsage=critical,keyCertSign" -keyout "$tls/authority.key" -out "$tls/authority.crt" 2>/dev/null
    openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=localhost" -keyout "$tls/localhost.key" -out "$tls/request" 2>/dev/null
    openssl x509 -req -in "$tls/request" -CA "$tls/authority.crt" -CAkey "$tls/authority.key" -days 3650 -out "$tls/localhost.new" \
      -extfile <(printf 'subjectAltName=DNS:localhost\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n') 2>/dev/null
    hash=$(openssl x509 -hash -noout -in "$tls/authority.crt")
    mv "$tls/authority.crt" "$tls/authority/$hash.0"
    rm "$tls/authority.key" "$tls/request" # nobody can sign another one
    chown front "$tls/localhost.key" && chmod 0400 "$tls/localhost.key" && chmod 0644 "$tls/authority/$hash.0" "$tls/localhost.new"
    mv "$tls/localhost.new" "$tls/localhost.crt"
  fi
}

finished() {
  local code=$?
  if [ -n "${work:-}" ]; then cd / && rm -rf --one-file-system -- "$work"; fi
  [ "$code" = 0 ] || echo "FAILED"
}

build_now() { # $1: commit
  local new=$OPT/$1
  trap finished EXIT
  packages
  people
  guard
  [ -e "$new/ready" ] || compile "$1" "$new"
  secrets "$new"
  say "services"
  cp -r "$new/units/." /etc/systemd/system/
  ln -sfn "$new" "$OPT/current.new" && mv -T "$OPT/current.new" "$OPT/current"
  [ -e "$ETC/public.json" ] || echo '{}' >"$ETC/public.json"
  systemctl daemon-reload
  # An update of a machine that has its deployment: this commit's settings for it
  [ ! -e "$ETC/deployment.json" ] || deployment "$(base64 -w0 "$ETC/deployment.json")" "$(of deployment RELAYER)" "$(of deployment AUTOMATOR)"
  systemctl enable --quiet "${FIRST[@]}" && systemctl restart "${FIRST[@]}"
  systemctl try-restart "${PRICES[@]}" "${RELAY[@]}"
  for _ in $(seq 30); do notary >/dev/null 2>&1 && break; sleep 2; done
  notary >/dev/null || { journalctl -u strawberryswap-notary -u strawberryswap-endpoint -u strawberryswap-front -n 12 --no-pager -o cat; die "the notary does not sign prices"; }
  say "the notary signs prices: ETH at $(market) dollars"
  # The two before this one stay, to go back to. Older ones go, and what a failed attempt left.
  find "$OPT" -mindepth 1 -maxdepth 1 -type d -regextype posix-extended -regex '.*/[0-9a-f]{40}\.new' -exec rm -rf -- {} +
  find "$OPT" -mindepth 1 -maxdepth 1 -type d -regextype posix-extended -regex '.*/[0-9a-f]{40}' ! -samefile "$OPT/current/" -printf '%T@ %p\n' |
    sort -rn | tail -n +3 | cut -d' ' -f2- | xargs -r rm -rf --
  echo "READY $1"
}

# ------------------------------------------------------------------------------------------------ what it says
market() { curl -fsS -m 5 http://127.0.0.1:8080/v1/ETHUSD | jq -r .price; }
notary() { # a price fetched over TLS and signed by KMS, now
  curl -fsS -m 10 -X POST http://127.0.0.1:8090/v1/attest | jq -e . >/dev/null && curl -fsS -m 5 http://127.0.0.1:8090/v1/info
}
rpc() { curl -fsS -m 15 -H 'Content-Type: application/json' -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":$2}" "$RPC_URL" | jq -er .result; }
ask() { rpc eth_call "[{\"to\":\"$1\",\"data\":\"$2\"},\"latest\"]"; }
of() { sed -n "s/^$2=//p" "$ETC/$1.env" 2>/dev/null; }
# The feed's price and how many seconds old it is, by the chain's clock; "none" before the first one.
feed() {
  local answer now
  answer=$(ask "$(of deployment FEED)" 0xaf7033ff) && now=$(rpc eth_getBlockByNumber '["latest",false]' | jq -r .timestamp)
  python3 -c 'import sys; a,n=sys.argv[1][2:],int(sys.argv[2],16); p,t=int(a[:64],16),int(a[64:128],16); print("none" if not p else f"{p/1e18:.2f} {max(0,n-t)}")' "$answer" "$now"
}
ether() { python3 -c 'import sys; print(f"{int(sys.argv[1],16)/1e18:.4f}")' "$(rpc eth_getBalance "[\"$1\",\"latest\"]")"; }
# For how many hours that much test ETH pays the prices: one every 30 seconds, of 290,000 gas, at the fee of now
hours() { python3 -c 'import sys; print(int(float(sys.argv[1]) * 1e18 / (290_000 * 120 * int(sys.argv[2], 16))))' "$1" "$(rpc eth_gasPrice '[]')"; }
probe() { curl -s -m 5 -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: message/ohttp-req' -d x http://127.0.0.1:8088/v1/ohttp || true; }
pubkey() { (set -a; . "$ETC/relay.env"; "$OPT/current/bin/automator" pubkey); }
trouble() { # the last words of each service that is not running as it should
  local unit
  for unit in "$@"; do
    [ "$(systemctl show -p NRestarts --value "$unit")" = 0 ] && systemctl is-active -q "$unit" && continue
    echo "--- $unit"; journalctl -u "$unit" -n 6 --no-pager -o cat | cut -c1-300
  done
}

status() {
  local unit seen who what least at have
  echo "programs: $(basename "$(readlink "$OPT/current" 2>/dev/null || echo none)")"
  for unit in "${FIRST[@]}" "${PRICES[@]}" "${RELAY[@]}"; do
    printf '%-34s %s\n' "${unit#strawberryswap-}" "$(systemctl is-active "$unit" || true), restarted $(systemctl show -p NRestarts --value "$unit") times"
  done
  echo "market: ETH at $(market || echo nothing)"
  if [ -e "$ETC/deployment.env" ]; then
    seen=$(feed || echo "no answer")
    echo "on the chain: ${seen/ / dollars, } seconds old"
    [[ ${seen#* } =~ ^[0-9]+$ && ${seen#* } -le 60 ]] || echo "NO SWAP SETTLES until there is a price less than 60 seconds old"
    # The last number is when to send more: three hours of prices, and for the others what one transaction may cost, twice
    while read -r who what least; do
      at=$(of deployment "$who")
      have=$(ether "$at" 2>/dev/null || echo "?")
      echo "gas of the $what: $have test ETH at $at$([ "$what" != prices ] || echo ", for about $(hours "$have" 2>/dev/null || echo "?") hours")"
      [ "$have" = "?" ] || awk "BEGIN{exit !($have >= $least)}" || echo "SEND TEST ETH to $at: the gas of the $what runs out"
    done <<<$'RELAYER prices 0.002\nOPERATOR rebalancer 0.001\nAUTOMATOR relay 0.005'
  fi
  echo "relay: $([ "$(probe)" = 400 ] && echo answers || echo "does not answer")"
  free -m | awk '/^(Mem|Swap)/{print $1, $3 " of " $2 " MB used"}'
  df -Pm / | awk 'NR==2{print "disk: " $3 " of " $2 " MB used"}'
}

# ------------------------------------------------------------------------------------------------ after the contracts
deployment() { # $1: the manifest in base64, $2 and $3: who pays the gas of the prices and of the batches
  local m=$ETC/deployment.json.new key
  if ! base64 -d <<<"$1" >"$m" || ! jq -e . "$m" >/dev/null; then die "that is not a manifest"; fi
  [ "$(jq -r '"\(.chainId) \(.batchVersion) \(.batchSize)"' "$m")" = "421614 3 4" ] || die "not a testnet deployment of batch version 3"
  [ "$(jq -r .queryCommitment "$m")" = "$(of feed QUERY_COMMITMENT)" ] || die "that feed is not for this machine's salt: its prices would be refused"
  mv "$m" "$ETC/deployment.json"
  {
    printf 'CHAIN_ID=421614\nRPC_URL=%s\nRELAYER=%s\nAUTOMATOR=%s\n' "$RPC_URL" "$2" "$3"
    jq -r '"POOL=\(.contracts.pool)\nFEED=\(.contracts.feed)\nEXECUTOR=\(.contracts.executor)\nOPERATOR=\(.operator)\nDEPLOY_BLOCK=\(.deployBlock)"' "$ETC/deployment.json"
  } >"$ETC/deployment.env"
  local fees="--max-fee-gwei 1 --max-fee-eth-per-window 0.2"
  vault relayer "--feed $(of deployment FEED) --executor $(of deployment EXECUTOR) --max-gas 2000000 --max-signs-per-window 240 $fees"
  vault operator "--executor $(of deployment EXECUTOR) --max-gas 900000 --max-signs-per-window 600 --max-volume0-per-window 50e18 --max-volume1-per-window 175000e18 $fees"
  vault automator "--pool $(of deployment POOL) --executor $(of deployment EXECUTOR) --max-gas 5000000 --max-signs-per-window 120 $fees"
  key=$OPT/current
  jq -n --arg rpc "$RPC_URL" --arg pool "$(of deployment POOL)" --argjson block "$(of deployment DEPLOY_BLOCK)" --arg at "$key" '{
    listen: "unix:/run/automator/intents.sock", rpcUrl: $rpc, vaultSocket: "/run/strawberryswap-vault-automator/automator.sock",
    maxFeeWei: 500000000, chainId: 421614, pool: $pool, deployBlock: $block, batchSize: 4, minSwaps: 2, intervalSeconds: 60,
    jitterSeconds: 15, gasLimit: 5000000, snarkjs: ($at + "/circuits/node_modules/.bin/snarkjs"), wasm: ($at + "/batch-zk/main_n4.wasm"),
    zkey: ($at + "/batch-zk/batch_swap_n4.zkey"), proverTmpDir: "/run/automator/prove", stateFile: "/var/lib/automator/orders",
    devAllowDirectEgress: true }' >"$ETC/relay.json"
  jq -n --arg commit "$(basename "$(readlink "$OPT/current")")" --arg key "$(pubkey)" --slurpfile m "$ETC/deployment.json" \
    '{commit: $commit, relayKey: $key, deployment: $m[0]}' >"$ETC/public.json"
}
vault() { printf 'KEY=%s\nCLIENT_UID=%s\nLIMITS="%s"\n' "$(of keys "${1^^}_KEY")" "$(id -u "${CLIENT[$1]}")" "$2" >"$ETC/vault-$1.env"; }

prices() {
  deployment "$@"
  systemctl enable --quiet "${PRICES[@]}" && systemctl restart "${PRICES[@]}"
  local seen market
  for _ in $(seq 40); do
    seen=$(feed || true)
    case $seen in "" | none) ;; *) [ "${seen#* }" -lt 60 ] && break ;; esac
    sleep 3
  done
  market=$(market)
  python3 - "$seen" "$market" <<'PY' || { trouble "${PRICES[@]}"; die "no fresh price on the chain: $seen"; }
import sys
price, age = sys.argv[1].split()
assert int(age) < 60 and abs(float(price) / float(sys.argv[2]) - 1) < 0.01
PY
  echo "PRICES ON: ${seen/ / dollars, } seconds old; the market is at $market"
}

relay() {
  [ -e "$ETC/relay.json" ] || die "the prices come first"
  systemctl enable --quiet "${RELAY[@]}" && systemctl restart "${RELAY[@]}"
  for _ in $(seq 40); do [ "$(probe)" = 400 ] && break; sleep 3; done
  [ "$(probe)" = 400 ] || { trouble "${RELAY[@]}"; die "the relay does not answer"; }
  echo "RELAY ON. Its public key:"
  pubkey
}

turn() { # start or stop, and what
  case ${2:-} in
    prices) systemctl "$1" "${PRICES[@]}" ;;
    relay) systemctl "$1" "${RELAY[@]}" ;;
    *) die "$1 what: prices or relay?" ;;
  esac
  echo "DONE: $1 $2"
}

case ${1:-} in
  build)
    [[ ${2:-} =~ ^[0-9a-f]{40}$ && $# = 7 ]] || die "usage: machine.sh build COMMIT REGION OPERATOR RELAYER AUTOMATOR NOTARY"
    if systemctl is-active -q strawberry-build; then echo "it is already working on it"; exit 0; fi
    install -d -m 0755 "$ETC" "$OPT"
    {
      echo "REGION=$3"
      for signer in "OPERATOR $4" "RELAYER $5" "AUTOMATOR $6" "NOTARY $7"; do
        read -r name key role <<<"$signer"
        printf '%s_KEY=%s\n%s_ROLE=%s\n' "$name" "$key" "$name" "$role"
      done
    } >"$ETC/keys.env"
    install -m 0755 "$0" "$OPT/machine.sh"
    : >"$LOG"
    systemd-run --quiet --collect --unit=strawberry-build -p StandardOutput=append:"$LOG" -p StandardError=append:"$LOG" \
      -E REPOSITORY="$REPOSITORY" -E RPC_URL="$RPC_URL" bash "$OPT/machine.sh" build-now "$2"
    echo "started" ;;
  build-now) build_now "$2" ;;
  progress)
    if systemctl is-active -q strawberry-build || grep -qE '^(READY|FAILED)' "$LOG" 2>/dev/null; then tail -n 15 "$LOG"; else echo "FAILED: nothing is being built"; tail -n 15 "$LOG" 2>/dev/null || true; fi ;;
  public) cat "$ETC/feed.env"; echo "NOTARY=$(notary | jq -r .notary)"; echo "PRICE=$(market)" ;;
  prices) [ $# = 4 ] || die "usage: machine.sh prices MANIFEST RELAYER_ADDRESS AUTOMATOR_ADDRESS"; prices "$2" "$3" "$4" ;;
  relay) relay ;;
  start | stop) turn "$1" "${2:-}" ;;
  status) status ;;
  *) sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
