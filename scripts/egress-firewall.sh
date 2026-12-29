#!/usr/bin/env bash
# Restricts what the backend can reach once the compose egress network is open
# (DEPLOYMENT.md §5.11): TCP 443 to the listed networks, nothing else.
#
#   sudo scripts/egress-firewall.sh --allow CIDR [--allow CIDR ...] [--bridge NAME]
#                                   [--stp-staging CIDR] [--dry-run]
#
#   --allow CIDR        a provider's range: STP, the email provider, the price relay, ...
#   --stp-staging CIDR  SINGLE-HOST STAGING ONLY: STP's test environment, TCP 7024.
#                       Production STP uses 443 (--allow).
#   --bridge NAME       the egress network's interface (EGRESS_BRIDGE_NAME, default sc-egress)
#   --dry-run           print the rules, change nothing
#
# The rules live in their own chain, SC-EGRESS, replaced in one step on every run (no
# moment without the final reject), reached from Docker's DOCKER-USER chain. IPv4 only:
# the compose networks have no IPv6. Persist them (netfilter-persistent save) and run
# this again if Docker recreates DOCKER-USER.
set -euo pipefail

usage() { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; }
die() { echo "egress-firewall: $*" >&2; exit 1; }

cidr() { # cidr VALUE: an IPv4 address or network, never wider than /8
  local o p
  [[ "$1" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})(/([0-9]{1,2}))?$ ]] || die "not an IPv4 CIDR: $1"
  for o in "${BASH_REMATCH[@]:1:4}"; do (( 10#$o <= 255 )) || die "not an IPv4 CIDR: $1"; done
  p="${BASH_REMATCH[6]:-32}"
  (( 10#$p >= 8 && 10#$p <= 32 )) || die "refusing $1: a prefix between /8 and /32 (never the whole internet)"
}

bridge=sc-egress
dry_run=0
rules=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --allow) [[ $# -ge 2 ]] || die "--allow needs a value"; cidr "$2"; rules+=("-d $2 -p tcp --dport 443"); shift 2 ;;
    --stp-staging) [[ $# -ge 2 ]] || die "--stp-staging needs a value"; cidr "$2"; rules+=("-d $2 -p tcp --dport 7024"); shift 2 ;;
    --bridge) [[ $# -ge 2 ]] || die "--bridge needs a value"; bridge="$2"; shift 2 ;;
    --dry-run) dry_run=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown argument: $1" ;;
  esac
done
[[ "$bridge" =~ ^[A-Za-z0-9_.-]{1,15}$ ]] || die "invalid interface name: $bridge"
[[ ${#rules[@]} -gt 0 ]] || die "no --allow: to block every destination, keep EGRESS_NETWORK_INTERNAL=true instead"

restore() {
  local rule
  echo '*filter'
  echo ':SC-EGRESS - [0:0]'   # creates the chain, or empties it, within the same commit
  for rule in "${rules[@]}"; do echo "-A SC-EGRESS $rule -j RETURN"; done
  echo '-A SC-EGRESS -j REJECT'
  echo 'COMMIT'
}

if [[ $dry_run -eq 1 ]]; then
  restore
  echo "# and: iptables -I DOCKER-USER -i $bridge -j SC-EGRESS (once)"
  exit 0
fi
[[ $EUID -eq 0 ]] || die "run as root (or --dry-run)"
iptables -S DOCKER-USER >/dev/null 2>&1 || die "no DOCKER-USER chain: is Docker running?"
restore | iptables-restore --noflush
iptables -C DOCKER-USER -i "$bridge" -j SC-EGRESS 2>/dev/null || iptables -I DOCKER-USER -i "$bridge" -j SC-EGRESS
iptables -S SC-EGRESS
