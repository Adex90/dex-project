#!/usr/bin/env bash
# Updates the relay behind the public site from AWS CloudShell, in the account that holds both. Nothing to copy or read on
# the way: it finds the machine through the site's CloudFront distribution, runs deploy/update.sh on it through Systems
# Manager, waits, and checks the result from outside.
#
# If the machine has no room for the update, it adds 10 GB to its root volume, once, and tries again. That costs about a
# dollar a month and cannot be undone. It changes nothing else in the account.
set -uo pipefail
export AWS_PAGER="" AWS_DEFAULT_OUTPUT=text

DISTRIBUTION=${DISTRIBUTION:-E1D3G6VJII55M6}
PUBLIC_URL=${PUBLIC_URL:-https://d3eqtt7ix25roo.cloudfront.net}
UPDATER=https://raw.githubusercontent.com/Adex90/dex-project/cc53f1af7239ab274b7a4812c298474638f88bab/strawberryswap/bots/automator/deploy/update.sh
ADD_GB=10

say() { echo "* $*"; }
outside() { curl -s -m 15 -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: message/ohttp-req' -d x "$PUBLIC_URL/v1/ohttp"; } # 400: the new relay, 404: the old one
stop() {
  local relay
  if [ "$(curl -s -m 15 -o /dev/null -w '%{http_code}' "$PUBLIC_URL/v1/info")" = 200 ]; then relay="The relay still answers, on the old version."
  elif [ "$(outside)" = 400 ]; then relay="The relay answers, on the new version."
  else relay="WARNING: the public relay does not answer. Send this whole text."; fi
  printf '\n==============================\nRESULT: NOT UPDATED\n%s\n%s\n==============================\n' "$*" "$relay"
  exit 1
}

say "looking for the relay's machine"
host=$(aws cloudfront get-distribution --id "$DISTRIBUTION" --query "Distribution.DistributionConfig.Origins.Items[].DomainName" 2>&1) ||
  stop "The site is not in this account, or this role cannot see it: $(tail -1 <<<"$host" | cut -c1-200)"
host=$(tr '\t' '\n' <<<"$host" | grep '^ec2-')
[ "$(grep -c . <<<"$host")" = 1 ] || stop "The site names $(grep -c . <<<"$host") machines, not one."
region=$(cut -d. -f2 <<<"$host" | sed 's/^compute-1$/us-east-1/')
id=$(aws ec2 describe-instances --region "$region" --filters "Name=dns-name,Values=$host" --query "Reservations[].Instances[].InstanceId")
[[ $id =~ ^i-[0-9a-f]+$ ]] || stop "No machine with the relay's address in $region of this account."
[ "$(aws ssm describe-instance-information --region "$region" --filters "Key=InstanceIds,Values=$id" --query "InstanceInformationList[].PingStatus")" = Online ] ||
  stop "Systems Manager cannot reach $id right now."
say "found $id in $region"

# Runs the updater there and waits for it: sets `out` to what it said.
update() {
  local command status
  command=$(aws ssm send-command --region "$region" --instance-ids "$id" --document-name AWS-RunShellScript --comment "relay update" \
    --parameters "commands=[\"curl -fsSL $UPDATER -o /run/relay-update.sh && bash /run/relay-update.sh $PUBLIC_URL --grow-disk\"]" --query Command.CommandId) || stop "AWS did not take the command."
  say "updating (a few minutes; you can leave this window open)"
  for _ in $(seq 240); do
    sleep 5
    status=$(aws ssm get-command-invocation --region "$region" --command-id "$command" --instance-id "$id" --query Status 2>/dev/null)
    case $status in "" | Pending | InProgress | Delayed) printf . ;; *) break ;; esac
  done
  echo
  out=$(aws ssm get-command-invocation --region "$region" --command-id "$command" --instance-id "$id" --query "[Status,StandardOutputContent,StandardErrorContent]")
}

add_disk() {
  local device volume size state
  device=$(aws ec2 describe-instances --region "$region" --instance-ids "$id" --query "Reservations[].Instances[].RootDeviceName")
  volume=$(aws ec2 describe-volumes --region "$region" --filters "Name=attachment.instance-id,Values=$id" "Name=attachment.device,Values=$device" --query "Volumes[].VolumeId")
  size=$(aws ec2 describe-volumes --region "$region" --volume-ids "$volume" --query "Volumes[].Size")
  [[ $volume =~ ^vol-[0-9a-f]+$ && $size =~ ^[0-9]+$ ]] || stop "It needs more disk, and its root volume was not found."
  state=$(aws ec2 describe-volumes-modifications --region "$region" --volume-ids "$volume" --query "VolumesModifications[].ModificationState" 2>/dev/null)
  [ -z "$state" ] || [ "$state" = None ] || stop "It still lacks space, and its disk was enlarged before ($size GB now). Nothing was added."
  say "no room on its $size GB disk: adding $ADD_GB GB"
  aws ec2 modify-volume --region "$region" --volume-id "$volume" --size $((size + ADD_GB)) --query "VolumeModification.TargetSize" >/dev/null || stop "AWS did not enlarge the disk."
  for _ in $(seq 60); do
    sleep 5
    state=$(aws ec2 describe-volumes-modifications --region "$region" --volume-ids "$volume" --query "VolumesModifications[].ModificationState" 2>/dev/null)
    case $state in optimizing | completed) return ;; esac
    printf .
  done
  stop "The disk is still being enlarged. Run this again in 10 minutes."
}

update
if grep -qE "hacen falta [0-9]+ MB|no hay sitio" <<<"$out"; then add_disk; update; fi

if ! grep -q "LISTO" <<<"$out"; then
  echo "What the machine said:"; grep -vE "^go: |^[0-9]+[[:space:]]/" <<<"$out" | tail -12 | cut -c1-300 | sed 's/^/    /'
  stop "The lines above say why."
fi
for _ in 1 2 3 4 5 6; do code=$(outside); [ "$code" = 400 ] && break; sleep 5; done
printf '\n==============================\n'
if [ "$code" = 400 ]; then echo "RESULT: UPDATED"; else echo "RESULT: UPDATED, BUT THE PUBLIC ADDRESS ANSWERS $code"; fi
echo "The relay's public key (not a secret):"
grep -E '^[0-9a-f]{148}$' <<<"$out"
echo "The same key in short:"
grep -E '^ +([0-9a-f]{4} ?){6,7}$' <<<"$out"
echo "=============================="
