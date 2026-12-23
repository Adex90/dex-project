#!/usr/bin/env bash
# What this AWS organization holds for StrawberrySwap: accounts, the site's CloudFront distribution and bucket, machines,
# their disks, whether Systems Manager reaches them, the last attempts to update the relay, and who can reach port 22.
# It only reads. It prints no key, e-mail, command output beyond the updater's own verdict, or single IP address.
# From AWS CloudShell, in any account:   bash <(curl -fsSL <raw URL of this file>)
#
# When the site is in another account of the organization, it looks there too with a session of the role that AWS
# Organizations creates (OrganizationAccountAccessRole), which lasts as long as this script.
set -uo pipefail
export AWS_PAGER="" AWS_MAX_ATTEMPTS=2 AWS_DEFAULT_OUTPUT=json
HOST=d3eqtt7ix25roo.cloudfront.net DISTRIBUTION=E1D3G6VJII55M6 OWNER=321918867670 BUCKET=strawberryswap-web-321918867670

# The JSON of a call; {} and the error's code when it fails, so nothing is ever "None".
q() {
  local out
  if out=$(aws "$@" --cli-connect-timeout 5 --cli-read-timeout 20 2>&1); then
    if [ -n "$out" ]; then printf '%s' "$out"; else printf '{}'; fi
  else
    echo "  ! $1 $2: $(grep -oE '\([A-Za-z0-9.]+\)' <<<"$out" | head -1)" >&2
    printf '{}'
  fi
}

region() { # everything of interest in one region; nothing when it is empty
  local r=$1 id
  q ec2 describe-instances --region "$r" | jq -r '.Reservations[]?.Instances[]? | "  machine \(.InstanceId) \(.State.Name) \(.InstanceType) address=\(if (.PublicDnsName // "") == "" then "-" else .PublicDnsName end) role=\(.IamInstanceProfile.Arn // "-" | split("/") | last) groups=\([.SecurityGroups[]?.GroupId] | join(",")) name=\([.Tags[]? | select(.Key == "Name") | .Value][0] // "-")"'
  q ec2 describe-volumes --region "$r" | jq -r '.Volumes[]? | "  disk \(.VolumeId) \(.Size) GB \(.VolumeType) on \([.Attachments[]? | "\(.InstanceId) \(.Device)"] | join(",") | if . == "" then "no machine" else . end)"'
  q ec2 describe-volumes-modifications --region "$r" | jq -r '.VolumesModifications[]? | "  disk change \(.VolumeId): \(.OriginalSize) to \(.TargetSize) GB, \(.ModificationState), \(.StartTime)"'
  q ec2 describe-security-groups --region "$r" | jq -r '.SecurityGroups[]? | . as $g | .IpPermissions[]? | select(.IpProtocol == "-1" or (.IpProtocol == "tcp" and .FromPort <= 22 and .ToPort >= 22)) | [(.IpRanges[]?.CidrIp | if endswith("/32") then "one address" else . end), (.Ipv6Ranges[]?.CidrIpv6 | if endswith("/128") then "one address" else . end), (.PrefixListIds[]?.PrefixListId)] | select(length > 0) | "  port 22 of group \($g.GroupId) (\($g.GroupName)) open to \(join(", "))\(if any(. == "0.0.0.0/0" or . == "::/0") then "   <== THE WHOLE INTERNET" else "" end)"'
  for id in $(q ssm describe-instance-information --region "$r" | tee >(jq -r '.InstanceInformationList[]? | "  systems manager reaches \(.InstanceId): \(.PingStatus), \(.PlatformName // "-")"' >&3) | jq -r '.InstanceInformationList[]?.InstanceId'); do
    q ssm list-command-invocations --region "$r" --instance-id "$id" --details | jq -r '.CommandInvocations // [] | sort_by(.RequestedDateTime) | .[-4:][] | "  command on \(.InstanceId) at \(.RequestedDateTime): \(.Status); \([.CommandPlugins[]?.Output // "" | split("\n")[] | select(test("LISTO|ERROR|AVISO|vuelvo a la version|disco: antes|curl: ")) | .[0:150]] | if length == 0 then "no relay update in it" else join(" | ") end)"'
  done
}

account() { # $1: who this is
  local me out r
  me=$(q sts get-caller-identity | jq -r '.Account // "unknown"')
  echo "== account $me ($1)"
  q cloudfront list-distributions | jq -r --arg h "$HOST" '.DistributionList.Items // [] | if length == 0 then "  no CloudFront distributions" else .[] | "  distribution \(.Id) \(.DomainName) enabled=\(.Enabled)\(if .DomainName == $h then "   <== THE SITE" else "" end)", (.Origins.Items[]? | "    origin \(.Id): \(.DomainName)"), (.CacheBehaviors.Items[]? | "    path \(.PathPattern) goes to \(.TargetOriginId) [\(.AllowedMethods.Items // [] | join(","))]") end'
  if out=$(aws cloudfront get-distribution --id "$DISTRIBUTION" --query Distribution.DomainName --output text 2>&1); then echo "  $DISTRIBUTION is here: $out"; else echo "  $DISTRIBUTION is not here $(grep -oE '\([A-Za-z0-9.]+\)' <<<"$out" | head -1)"; fi
  q s3api list-buckets | jq -r --arg b "$BUCKET" '.Buckets // [] | if length == 0 then "  no buckets" else .[] | "  bucket \(.Name)\(if .Name == $b then "   <== THE SITE" else "" end)" end'
  for r in $(q ec2 describe-regions --region us-east-1 | jq -r '.Regions[]?.RegionName'); do
    (
      out=$( { region "$r"; } 3>&1 2>&1)
      [ -z "$out" ] || printf -- '-- %s\n%s\n' "$r" "$out"
    ) &
  done
  wait
}

account "where you are"
echo "== organization"
accounts=$(q organizations list-accounts)
jq -r --arg o "$OWNER" '.Accounts // [] | if length == 0 then "  not visible from here" else .[] | "  \(.Id) \(.Status) \(.Name)\(if .Id == $o then "   <== the site'"'"'s bucket carries this number" else "" end)" end' <<<"$accounts"
if [ "$(q sts get-caller-identity | jq -r .Account)" != "$OWNER" ] && jq -e --arg o "$OWNER" '.Accounts // [] | any(.Id == $o)' <<<"$accounts" >/dev/null; then
  session=$(q sts assume-role --role-arn "arn:aws:iam::$OWNER:role/OrganizationAccountAccessRole" --role-session-name inventory --duration-seconds 900)
  if [ "$(jq -r '.Credentials.AccessKeyId // ""' <<<"$session")" ]; then
    (
      AWS_ACCESS_KEY_ID=$(jq -r .Credentials.AccessKeyId <<<"$session") AWS_SECRET_ACCESS_KEY=$(jq -r .Credentials.SecretAccessKey <<<"$session") AWS_SESSION_TOKEN=$(jq -r .Credentials.SessionToken <<<"$session")
      export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
      account "the site's, entered from here"
    )
  else
    echo "  cannot enter $OWNER from here: open it with \"Switch Role\" and run this again there"
  fi
fi
echo "== end"
