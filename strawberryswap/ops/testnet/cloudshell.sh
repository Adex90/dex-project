#!/usr/bin/env bash
# StrawberrySwap's testnet, version 3, from AWS CloudShell: one short line for each step, and nothing to copy from one to the
# next. The first brings this file:
#
#   V=COMMIT; curl -fsSL https://raw.githubusercontent.com/Adex90/dex-project/$V/strawberryswap/ops/testnet/cloudshell.sh -o ~/testnet && bash ~/testnet use $V
#
#   bash ~/testnet use COMMIT           which commit to use, and is this the right account? Only reads
#   bash ~/testnet create               five signing keys, a firewall and a machine, and the programs on it
#   bash ~/testnet deploy               the contracts, on Arbitrum Sepolia
#   bash ~/testnet prices               the ETH/USD prices, and the bot that keeps the pool next to them
#   bash ~/testnet relay                the relay
#   bash ~/testnet switch               the public address goes to the new relay; keeps a copy of the site
#   bash ~/testnet back                 undoes `switch`
#   bash ~/testnet status               only reads
#   bash ~/testnet stop|start prices|relay
#   bash ~/testnet delete               removes what `create` made
#
# Each step checks the account before anything else, does only what is missing when it is repeated, and ends with a line that
# starts with RESULT. If CloudShell closes in the middle, run the same line again. ops/testnet/README.md has the rest.
set -uo pipefail
REGION=${REGION:-us-east-1}
# CloudShell has AWS_REGION, the one of the page it was opened from, and that one wins over AWS_DEFAULT_REGION.
export AWS_PAGER="" AWS_DEFAULT_OUTPUT=text AWS_REGION=$REGION AWS_DEFAULT_REGION=$REGION
SITE=${SITE:-d3eqtt7ix25roo.cloudfront.net} DISTRIBUTION=${DISTRIBUTION:-E1D3G6VJII55M6} BUCKET=${BUCKET:-strawberryswap-web-321918867670}
STACK=strawberryswap-testnet
RAW=${RAW:-https://raw.githubusercontent.com/Adex90/dex-project} SOURCE=${SOURCE:-https://codeload.github.com/Adex90/dex-project/tar.gz}
RPC_URL=${RPC_URL:-https://sepolia-rollup.arbitrum.io/rpc} EXPLORER=https://sepolia.arbiscan.io/address
BOT_GAS=0.02 # test ETH for each of the three that send transactions
KIND=t3.small # the machine: 2 processors and 2 GB
KEPT=$HOME/.strawberryswap # the commit, the deployment, and what `back` needs. CloudShell keeps this folder

say() { echo "* $*"; }
result() { printf '\n==============================\nRESULT: %s\n' "$1"; shift; for line in "$@"; do echo "$line"; done; echo "=============================="; }
stop() { result "$@"; exit 1; }
yes() { local answer; read -r -p "$1 Type yes to go on: " answer; [ "$answer" = yes ] || stop "NOTHING DONE"; }

# ---------------------------------------------------------------------------------------------- before anything else
right_account() {
  local here
  here=$(aws cloudfront get-distribution --id "$DISTRIBUTION" --query Distribution.DomainName 2>/dev/null)
  [ "$here" = "$SITE" ] || stop "WRONG ACCOUNT" "The site is not in this account, or this role cannot see it. Nothing was done." "Choose the site's account with Switch Role, open CloudShell again, and repeat the line."
}
commit() {
  V=$(cat "$KEPT/commit" 2>/dev/null)
  [[ $V =~ ^[0-9a-f]{40}$ ]] || stop "FIRST: bash ~/testnet use COMMIT"
}
output() { aws cloudformation describe-stacks --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" 2>/dev/null; }
stack_state() { aws cloudformation describe-stacks --stack-name "$STACK" --query "Stacks[0].StackStatus" 2>/dev/null; }
machine_there() {
  MACHINE=$(output Machine)
  [[ $MACHINE =~ ^i-[0-9a-f]+$ ]] || stop "THERE IS NO MACHINE YET" "First: bash ~/testnet create"
}

# Runs machine.sh there, with these words, and waits. What it said is in `said`.
machine() {
  local command id status=""
  printf -v command '%q ' "$@"
  command="curl -fsSL --retry 5 '$RAW/$V/strawberryswap/ops/testnet/machine.sh' -o /run/strawberryswap.sh && REPOSITORY='$SOURCE' RPC_URL='$RPC_URL' bash /run/strawberryswap.sh $command"
  id=$(aws ssm send-command --instance-ids "$MACHINE" --document-name AWS-RunShellScript --comment "strawberryswap testnet: $1" \
    --parameters "$(jq -nc --arg c "$command" '{commands: [$c], executionTimeout: ["900"]}')" --query Command.CommandId) || stop "AWS DID NOT TAKE THE COMMAND" "Run the same line again."
  for _ in $(seq 460); do
    sleep "${PAUSE:-2}"
    status=$(aws ssm get-command-invocation --command-id "$id" --instance-id "$MACHINE" --query Status 2>/dev/null)
    case $status in "" | Pending | InProgress | Delayed) ;; *) break ;; esac
  done
  said=$(aws ssm get-command-invocation --command-id "$id" --instance-id "$MACHINE" --query StandardOutputContent)
  [ "$status" = Success ] && return
  said+=$'\n'$(aws ssm get-command-invocation --command-id "$id" --instance-id "$MACHINE" --query StandardErrorContent)
  return 1
}
told() { tail -n "${1:-25}" <<<"$said" | sed 's/^/    /'; }

# ---------------------------------------------------------------------------------------------- create
who_am_i() { # as IAM names this role: a session's own name leaves out the role's path
  local me
  me=$(aws sts get-caller-identity --query Arn) || return
  if [[ $me =~ :assumed-role/([^/]+)/ ]]; then aws iam get-role --role-name "${BASH_REMATCH[1]}" --query Role.Arn; else echo "$me"; fi
}

create() {
  local state template=$KEPT/stack.yaml me image list zone online=""
  state=$(stack_state)
  if [ -z "$state" ]; then
    curl -fsSL --retry 5 "$RAW/$V/strawberryswap/ops/testnet/stack.yaml" -o "$template" || stop "GITHUB DID NOT ANSWER" "Run the same line again."
    me=$(who_am_i)
    image=$(aws ssm get-parameter --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64 --query Parameter.Value)
    list=$(aws ec2 describe-managed-prefix-lists --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing --query "PrefixLists[0].PrefixListId")
    # Not every zone has every machine, and AWS picks any zone when nobody says which.
    zone=$(aws ec2 describe-instance-type-offerings --location-type availability-zone --filters "Name=instance-type,Values=$KIND" \
      --query "InstanceTypeOfferings[].Location" | tr '\t' '\n' | grep -xE "${REGION}[a-z]" | sort | head -1)
    [[ "$me $image $list $zone" =~ ^arn:aws:iam::[^\ ]+\ ami-[0-9a-f]+\ pl-[0-9a-f]+\ ${REGION}[a-z]$ ]] || stop "THIS ROLE CANNOT DO IT" "It could not read who it is, the machine's image, a zone that has it, or CloudFront's addresses. Nothing was created."
    echo "This creates, in account $(aws sts get-caller-identity --query Account), $REGION:"
    sed -n '/^Resources:/,/^Outputs:/s/^ *Type: AWS:://p' "$template" | sort | uniq -c
    echo "It costs about \$28 a month while it is there. The version 1 machine is not touched."
    yes ""
    aws cloudformation create-stack --stack-name "$STACK" --template-body "file://$template" --capabilities CAPABILITY_IAM \
      --parameters "ParameterKey=ImageId,ParameterValue=$image" "ParameterKey=CloudFrontAddresses,ParameterValue=$list" "ParameterKey=Deployer,ParameterValue=$me" \
      "ParameterKey=Zone,ParameterValue=$zone" "ParameterKey=InstanceType,ParameterValue=$KIND" \
      --query StackId >/dev/null || stop "AWS DID NOT CREATE IT" "Nothing was created. The lines above say why."
  fi
  say "keys, firewall and machine"
  for _ in $(seq 240); do
    state=$(stack_state)
    case $state in *_IN_PROGRESS | "") printf .; sleep "${PAUSE:-5}" ;; *) break ;; esac
  done
  echo
  if [ "$state" != CREATE_COMPLETE ] && [ "$state" != UPDATE_COMPLETE ]; then
    aws cloudformation describe-stack-events --stack-name "$STACK" --query "StackEvents[?contains(ResourceStatus,'FAILED')].[LogicalResourceId,ResourceStatusReason]" | head -5
    stop "NOT CREATED ($state)" "AWS undid it by itself. Remove what is left with: bash ~/testnet delete"
  fi
  machine_there
  say "waiting for the machine to answer"
  for _ in $(seq 60); do
    online=$(aws ssm describe-instance-information --filters "Key=InstanceIds,Values=$MACHINE" --query "InstanceInformationList[0].PingStatus" 2>/dev/null)
    [ "$online" = Online ] && break
    printf .; sleep "${PAUSE:-5}"
  done
  echo
  [ "$online" = Online ] || stop "THE MACHINE DOES NOT ANSWER YET" "Run the same line again in five minutes."
  machine build "$V" "$REGION" "$(output Operator)" "$(output Relayer)" "$(output Automator)" "$(output Notary)" || { told; stop "THE MACHINE DID NOT TAKE IT" "Nothing changed on it. The lines above say why."; }
  say "the machine compiles its programs: some 15 minutes. If this window closes, run the same line again"
  local last="" now
  for _ in $(seq 400); do
    machine progress || true
    now=$(grep '^\[' <<<"$said" | tail -1)
    [ "$now" = "$last" ] || { echo "    $now"; last=$now; }
    if grep -q "^READY $V" <<<"$said"; then
      if [ -s "$KEPT/421614.json" ]; then result "THE MACHINE IS READY" "It goes on with ${V:0:7}. See it with: bash ~/testnet status"; else result "THE MACHINE IS READY" "Next: bash ~/testnet deploy"; fi
      return
    fi
    if grep -q "^FAILED" <<<"$said"; then told; stop "THE PROGRAMS DID NOT GET READY" "The lines above say why. What was running goes on. Repeating the line tries again."; fi
    sleep "${PAUSE:-10}"
  done
  stop "STILL WORKING" "Run the same line again."
}

# ---------------------------------------------------------------------------------------------- deploy
pinned() { # URL, SHA-256, file
  curl -fsSL --retry 5 -o "$3" "$1" || stop "GITHUB DID NOT ANSWER" "Run the same line again."
  echo "$2  $3" | sha256sum -c --quiet || stop "NOT THE EXPECTED FILE" "$1"
}
key_address() { AWS_KMS_KEY_ID=$1 "$W/bin/cast" wallet address --aws 2>/dev/null; }
balance() { "$W/bin/cast" balance "$1" --ether --rpc-url "$RPC_URL"; }
forge_deploy() ( # the deployer, its key, and how
  set -a
  # shellcheck source=/dev/null
  . "$KEPT/deploy.env"
  export RELEASE=batch-v3 DEPLOYER=$1 AWS_KMS_KEY_ID=$2 BOT_GAS_WEI
  BOT_GAS_WEI=$("$W/bin/cast" to-wei "$BOT_GAS")
  cd "$W/contracts" && "$W/bin/forge" script script/DeployTestnet.s.sol:DeployTestnet --rpc-url "$RPC_URL" --aws --sender "$1" "${@:3}" >"$KEPT/deploy.log" 2>&1
)
why() { grep -iE 'error|revert|insufficient|refused|timed out' "$KEPT/deploy.log" | tail -5 | cut -c1-300; }

deploy() {
  machine_there
  W=$(mktemp -d /tmp/strawberryswap.XXXXXX)
  mkdir -p "$W/bin" "$W/std" || stop "NO SPACE IN CLOUDSHELL"
  # shellcheck disable=SC2064 # this folder, now
  trap "rm -rf -- '$W'" EXIT
  say "the tools and the contracts"
  pinned https://github.com/foundry-rs/foundry/releases/download/v1.7.1/foundry_v1.7.1_linux_amd64.tar.gz cf7e688ed0c4c48adffca788b496076e31060b67ac5afe1e43dbb5499c20c88b "$W/foundry.tgz"
  tar -xzf "$W/foundry.tgz" -C "$W/bin" forge cast && rm "$W/foundry.tgz"
  curl -fsSL --retry 5 "$SOURCE/$V" | tar -xz -C "$W" --strip-components=2 --wildcards '*/strawberryswap/contracts/*' || stop "GITHUB DID NOT ANSWER" "Run the same line again."
  curl -fsSL --retry 5 https://codeload.github.com/foundry-rs/forge-std/tar.gz/refs/tags/v1.9.4 | tar -xz -C "$W/std" --strip-components=1
  [ "$(cd "$W/std" && find src -type f | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -d' ' -f1)" = 6796bb6e13e5fe07ebc0f8f3e31f92c7d96cf226a428cd9e381cbf0ede15b14d ] || stop "NOT THE EXPECTED FILE" "forge-std"
  mkdir -p "$W/contracts/lib" && mv "$W/std" "$W/contracts/lib/forge-std"
  # The keys answer to whoever this shell is.
  if [ -z "${AWS_ACCESS_KEY_ID:-}" ]; then eval "$(aws configure export-credentials --format env)" || stop "THIS SHELL HAS NO CREDENTIALS"; fi

  local deployer operator relayer automator notary key
  key=$(output Deployer)
  deployer=$(key_address "$key") operator=$(key_address "$(output Operator | cut -d' ' -f1)") relayer=$(key_address "$(output Relayer | cut -d' ' -f1)")
  automator=$(key_address "$(output Automator | cut -d' ' -f1)") notary=$(key_address "$(output Notary | cut -d' ' -f1)")
  [[ "$deployer$operator$relayer$automator$notary" =~ ^(0x[0-9a-fA-F]{40}){5}$ ]] || stop "A KEY DID NOT ANSWER" "Run the same line again."
  # What it still needs: gas for the bots that do not have theirs yet, and for itself.
  local has bot needs=0.005
  has=$(balance "$deployer") || stop "THE CHAIN DID NOT ANSWER" "Run the same line again."
  for bot in "$operator" "$relayer" "$automator"; do needs=$(awk "BEGIN{h = $BOT_GAS - $(balance "$bot"); print $needs + (h > 0 ? h : 0)}"); done
  if [ ! -s "$KEPT/421614.json" ] && awk "BEGIN{exit !($has < $needs - 0.001)}"; then
    stop "SEND IT $needs TEST ETH" "The deployer has $has. On Arbitrum Sepolia, send $needs test ETH to:" "$deployer" "$EXPLORER/$deployer" "Then run the same line again."
  fi
  if [ ! -s "$KEPT/started.json" ]; then
    machine public || { told; stop "THE MACHINE IS NOT READY" "First: bash ~/testnet create"; }
    grep -qix "NOTARY=$notary" <<<"$said" || { told; stop "THE NOTARY SIGNS WITH ANOTHER KEY" "Nothing was deployed."; }
    # Today's price. From the trial on they are kept: a deployment that stops half way goes on only with the same numbers.
    {
      grep -E '^(QUERY_COMMITMENT|PROVIDER_ID)=0x[0-9a-f]{64}$' <<<"$said"
      echo "INITIAL_PRICE=$("$W/bin/cast" to-wei "$(sed -n 's/^PRICE=//p' <<<"$said")")"
      echo "GIT_COMMIT=$V"
      printf 'OPERATOR_ADDRESS=%s\nNOTARY_ADDRESS=%s\nRELAYER_ADDRESS=%s\nAUTOMATOR_ADDRESS=%s\n' "$operator" "$notary" "$relayer" "$automator"
    } >"$KEPT/deploy.new"
    [ "$(wc -l <"$KEPT/deploy.new")" = 8 ] || stop "THE MACHINE DID NOT SAY EVERYTHING" "Run the same line again."
    mv "$KEPT/deploy.new" "$KEPT/deploy.env"
  fi
  # First without sending anything. That run also writes the manifest, with the block to read the pool's events from: kept
  # here, so that a deployment that is cut off and goes on later has the block of the first time.
  if [ ! -s "$KEPT/started.json" ]; then
    say "a trial, with nothing sent"
    forge_deploy "$deployer" "$key" || { why; stop "IT WOULD NOT WORK" "Nothing was sent. The lines above say why."; }
    cp "$W/contracts/deployments/421614.json" "$KEPT/started.json"
  fi
  cp "$KEPT/started.json" "$W/contracts/deployments/421614.json"
  say "deploying from $deployer"
  forge_deploy "$deployer" "$key" --broadcast --slow || { why; stop "THE DEPLOYMENT DID NOT FINISH" "The lines above say why. The same line goes on from where it stopped."; }
  cp "$W/contracts/deployments/421614.json" "$KEPT/421614.json"
  say "checking every contract against the manifest"
  (cd "$W/contracts" && "$W/bin/forge" script script/DeployTestnet.s.sol:CheckTestnet --rpc-url "$RPC_URL" >"$KEPT/check.log" 2>&1) || { grep -iE 'error|revert' "$KEPT/check.log" | tail -3 | cut -c1-300; stop "DEPLOYED, BUT A CHECK FAILED" "Do not go on. The lines above say which."; }
  local pool
  pool=$(jq -r .contracts.pool "$KEPT/421614.json")
  result "DEPLOYED AND CHECKED" "The pool, which says everything else: $pool" "$EXPLORER/$pool" "Next: bash ~/testnet prices"
}

# ---------------------------------------------------------------------------------------------- prices, relay
deployed() { [ -s "$KEPT/421614.json" ] || stop "THE CONTRACTS COME FIRST" "bash ~/testnet deploy"; }

prices() {
  machine_there && deployed
  say "starting the prices and the bot"
  machine prices "$(base64 -w0 "$KEPT/421614.json")" "$(sed -n 's/^RELAYER_ADDRESS=//p' "$KEPT/deploy.env")" "$(sed -n 's/^AUTOMATOR_ADDRESS=//p' "$KEPT/deploy.env")" || { told; stop "THE PRICES DID NOT START" "The lines above say why."; }
  told
  result "PRICES ON" "Next: bash ~/testnet relay"
}

relay() {
  local key
  machine_there && deployed
  say "starting the relay"
  machine relay || { told; stop "THE RELAY DID NOT START" "The lines above say why."; }
  key=$(grep -E '^[0-9a-f]{148}$' <<<"$said") || { told; stop "THE RELAY DID NOT SAY ITS KEY"; }
  echo "$key" >"$KEPT/relay.key"
  result "RELAY ON" "Nobody reaches it yet. Its key's mark: $(mark "$key")" "Next: bash ~/testnet switch"
}
mark() { printf %s "$1" | sha256sum | cut -c1-16 | sed 's/..../& /g'; }

# ---------------------------------------------------------------------------------------------- the public address
# Changes where CloudFront finds the relay, and nothing else of the distribution. $1: machine's name, $2: port, $3: protocol
point() {
  local now=$KEPT/distribution.now etag
  aws cloudfront get-distribution-config --id "$DISTRIBUTION" --output json >"$now" || stop "CLOUDFRONT DID NOT ANSWER" "Nothing was changed."
  etag=$(jq -r .ETag "$now")
  [ "$(jq '[.DistributionConfig.Origins.Items[] | select(.DomainName | startswith("ec2-"))] | length' "$now")" = 1 ] || stop "THE SITE NAMES NOT ONE MACHINE BUT ANOTHER NUMBER" "Nothing was changed."
  [ -s "$KEPT/distribution.v1" ] || cp "$now" "$KEPT/distribution.v1"
  jq --arg host "$1" --argjson port "$2" --arg how "$3" '.DistributionConfig | (.Origins.Items[] | select(.DomainName | startswith("ec2-"))) |=
    (.DomainName = $host | .CustomOriginConfig.HTTPPort = $port | .CustomOriginConfig.OriginProtocolPolicy = $how)' "$now" >"$now.new"
  aws cloudfront update-distribution --id "$DISTRIBUTION" --if-match "$etag" --distribution-config "file://$now.new" --query Distribution.Status >/dev/null || stop "CLOUDFRONT DID NOT TAKE IT" "Nothing was changed."
  say "CloudFront takes a few minutes to tell all of its servers"
  aws cloudfront wait distribution-deployed --id "$DISTRIBUTION" || say "it is taking long; it goes on by itself"
}
name_of() { local ip=${1//./-}; if [ "$REGION" = us-east-1 ]; then echo "ec2-$ip.compute-1.amazonaws.com"; else echo "ec2-$ip.$REGION.compute.amazonaws.com"; fi; }
outside() { curl -s -m 15 -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: message/ohttp-req' -d x "${PUBLIC:-https://$SITE}/v1/ohttp"; }

switch() {
  local code key
  machine_there && deployed
  machine status || { told; stop "THE MACHINE DOES NOT ANSWER" "Nothing was changed."; }
  grep -q '^relay: answers' <<<"$said" || { told; stop "THE RELAY IS NOT ON" "First: bash ~/testnet relay"; }
  [ -s "$KEPT/relay.key" ] || stop "THIS CLOUDSHELL DOES NOT KNOW THE RELAY'S KEY" "Nothing was changed. First: bash ~/testnet relay"
  if [ ! -e "$KEPT/site-v1.done" ]; then
    say "a copy of today's site, for \`back\`"
    aws s3 sync "s3://$BUCKET" "$KEPT/site-v1" --only-show-errors || stop "THE SITE COULD NOT BE COPIED" "Nothing was changed."
    [ -s "$KEPT/site-v1/index.html" ] || stop "THE COPY OF THE SITE IS EMPTY" "Nothing was changed."
    touch "$KEPT/site-v1.done"
  fi
  echo "From now on the site's orders go to the new relay. The site that is published today speaks another language, so its"
  echo "private orders stop, before anything is spent, until the new site is published. Withdrawals go on."
  yes ""
  point "$(name_of "$(output Address)")" 8088 http-only
  for _ in 1 2 3 4 5 6; do code=$(outside); [ "$code" = 400 ] && break; sleep "${PAUSE:-5}"; done
  key=$(curl -fsS -m 15 "${PUBLIC:-https://$SITE}/v1/deployment" | jq -r .relayKey)
  if [ "$code" != 400 ] || [ "$key" != "$(cat "$KEPT/relay.key")" ]; then
    stop "SWITCHED, BUT THE NEW RELAY IS NOT WHAT ANSWERS ($code)" "Wait five minutes and repeat the line, or go back: bash ~/testnet back"
  fi
  result "SWITCHED" "The relay answers at https://$SITE" "Its key's mark: $(mark "$key")" "Next: the key goes to GitHub, and the site is published."
}

back() {
  local old=$KEPT/distribution.v1 origin
  [ -s "$old" ] || stop "NOTHING TO UNDO" "\`switch\` was never run from this CloudShell."
  origin=$(jq -r '.DistributionConfig.Origins.Items[] | select(.DomainName | startswith("ec2-")) | "\(.DomainName) \(.CustomOriginConfig.HTTPPort) \(.CustomOriginConfig.OriginProtocolPolicy)"' "$old")
  yes "The public address goes back to the version 1 relay, and the site to the copy."
  # shellcheck disable=SC2086 # three words
  point $origin
  if [ -e "$KEPT/site-v1.done" ]; then
    if ! aws s3 sync "$KEPT/site-v1" "s3://$BUCKET" --delete --only-show-errors ||
      ! aws cloudfront create-invalidation --distribution-id "$DISTRIBUTION" --paths '/*' --query Invalidation.Status >/dev/null; then
      stop "THE RELAY IS BACK, THE SITE IS NOT" "Run the same line again."
    fi
  fi
  result "BACK ON VERSION 1"
}

remove() {
  local origin state
  state=$(stack_state)
  [ -n "$state" ] || stop "THERE IS NOTHING TO REMOVE"
  origin=$(aws cloudfront get-distribution-config --id "$DISTRIBUTION" --output json | jq -r '.DistributionConfig.Origins.Items[].DomainName')
  if [ -n "$(output Address)" ] && grep -qxF "$(name_of "$(output Address)")" <<<"$origin"; then stop "THE SITE STILL USES THIS MACHINE" "First: bash ~/testnet back"; fi
  yes "This removes the machine and its firewall now, and its five keys in 7 days. Whatever test ETH they hold is lost."
  aws cloudformation delete-stack --stack-name "$STACK" || stop "AWS DID NOT TAKE IT"
  mkdir -p "$KEPT/removed" && for old in deploy.env started.json 421614.json relay.key; do [ ! -e "$KEPT/$old" ] || mv "$KEPT/$old" "$KEPT/removed/$old.$(date +%s)"; done
  result "BEING REMOVED" "It takes some minutes."
}

mkdir -p "$KEPT"
case ${1:-} in
  use)
    [[ ${2:-} =~ ^[0-9a-f]{40}$ ]] || stop "WHICH COMMIT?" "bash ~/testnet use COMMIT, its 40 characters"
    right_account
    echo "$2" >"$KEPT/commit"
    result "RIGHT ACCOUNT $(aws sts get-caller-identity --query Account)" "Next: bash ~/testnet create" ;;
  create | deploy | prices | relay | switch) right_account; commit; "$1" ;;
  back) right_account; back ;;
  delete) right_account; remove ;;
  status)
    right_account; commit; machine_there
    if machine status; then told 40; result "THAT IS HOW IT IS"; else told; stop "THE MACHINE DID NOT ANSWER"; fi ;;
  start | stop)
    [[ ${2:-} =~ ^(prices|relay)$ ]] || stop "$1 WHAT?" "bash ~/testnet $1 prices, or bash ~/testnet $1 relay"
    right_account; commit; machine_there
    if machine "$1" "$2"; then result "DONE: $1 $2"; else told; stop "IT DID NOT WORK"; fi ;;
  *) sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
