#!/usr/bin/env bash
# Checks the single-host deployment's edge configuration and opt-in profiles against real
# containers (CI, job "Single-host profiles"; locally as root with Docker):
#   - every compose combination resolves, and nginx accepts its configuration;
#   - scripts/egress-firewall.sh builds the rules it says;
#   - docker-compose.db-tls.yml: TLS 1.3 with the CA and name verified, plaintext refused;
#   - docker-compose.pgaudit.yml: pgaudit logs role and DDL changes, and the data changes
#     of a role that asks for them.
# It works in its own compose project and temporary directory, and removes both.
# SKIP_PGAUDIT=1 leaves pgaudit out (its image build needs Alpine's package mirror).
set -euo pipefail

die() { echo "check-profiles: $*" >&2; exit 1; }
ok() { echo "ok - $*"; }
[[ $EUID -eq 0 ]] || die "run as root (the secrets must belong to the container users)"
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo"

work="$(mktemp -d)"
export COMPOSE_PROJECT_NAME=sc-profiles
env_file="$work/compose.env"
# The values compose requires, over the example file; the last assignment wins.
{
  cat deploy/compose.env.example
  printf '%s\n' PUBLIC_HOST=localhost CLABE_PREFIJO=646180 RESERVA_CUENTA=check RESERVA_USD_INSTITUCION=check \
    RESERVA_USD_CUENTA=check CAJA_INSTITUCION=check CAJA_CUENTA=check DB_TLS=true NGINX_UID=10101 \
    "SECRETS_DIR=$work/secrets" "CERTS_DIR=$work/certs" "ACME_DIR=$work/acme" "NGINX_LOG_DIR=$work/logs"
} > "$env_file"
chmod 0755 "$work"

base=(docker compose --env-file "$env_file" -f docker-compose.yml)
tls=(-f docker-compose.db-tls.yml)
audit=(-f docker-compose.pgaudit.yml)
profiles=("${tls[@]}")
[[ "${SKIP_PGAUDIT:-0}" == 1 ]] || profiles+=("${audit[@]}")
stack=("${base[@]}" "${profiles[@]}")

cleanup() {
  "${stack[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

"${base[@]}" config -q
"${base[@]}" "${tls[@]}" config -q
"${base[@]}" "${audit[@]}" config -q
"${base[@]}" "${tls[@]}" "${audit[@]}" config -q
"${base[@]}" -f docker-compose.shared-limits.yml config -q
ok "compose resolves alone and with each profile"

scripts/generate-secrets.sh --env-file "$env_file" --dir "$work/secrets" >/dev/null
scripts/dev-certs.sh --out "$work/certs" --host localhost --owner 10101:10101 >/dev/null
install -d -o 10101 -g 10101 "$work/logs"
install -d "$work/acme"
"${base[@]}" run --rm --no-deps -T nginx nginx -t
ok "nginx accepts its configuration (uid 10101)"

# The egress rules, in a throwaway network namespace: a second run replaces the first.
rules="$(unshare -n bash -euc 'iptables -N DOCKER-USER
  scripts/egress-firewall.sh --allow 203.0.113.0/24 --stp-staging 198.51.100.7 >/dev/null
  scripts/egress-firewall.sh --allow 192.0.2.0/24 >/dev/null
  scripts/egress-firewall.sh --allow 192.0.2.0/24 >/dev/null
  iptables -S DOCKER-USER; iptables -S SC-EGRESS')"
[[ "$(grep -c -- '-j SC-EGRESS' <<<"$rules")" == 1 && "$(grep -c -- '-j RETURN' <<<"$rules")" == 1 ]] || die "egress rules: $rules"
grep -q -- '-A SC-EGRESS -j REJECT' <<<"$rules" || die "egress rules without the final reject: $rules"
if scripts/egress-firewall.sh --allow 0.0.0.0/0 --dry-run >/dev/null 2>&1; then die "egress accepted 0.0.0.0/0"; fi
ok "egress rules: one jump, replaced on each run, closed by a reject"

"${stack[@]}" up -d --wait --build db
image="$("${stack[@]}" config --images db)"
client() { # client SSLMODE_AND_OPTIONS SQL: psql over the data network, verifying the CA
  docker run --rm --network sc-profiles_data --user 65532:65532 -v "$work/secrets/db_ca:/ca.crt:ro" \
    -e PGPASSWORD="$(cat "$work/secrets/db_owner_password")" "$image" \
    psql -X -v ON_ERROR_STOP=1 -At "host=db user=synthetic_owner dbname=synthetic_capital $1" -c "$2"
}
got="$(client 'sslmode=verify-full sslrootcert=/ca.crt' 'SELECT version FROM pg_stat_ssl WHERE pid = pg_backend_pid()')"
[[ "$got" == TLSv1.3 ]] || die "expected TLSv1.3, got: $got"
ok "the database speaks TLS 1.3 and its certificate verifies for the name db"
if output="$(client 'sslmode=disable' 'SELECT 1' 2>&1)"; then die "a plaintext connection was accepted"; fi
[[ "$output" == *"no encryption"* ]] || die "unexpected refusal: $output"
ok "plaintext connections are refused"

if [[ "${SKIP_PGAUDIT:-0}" != 1 ]]; then
  # The password is read inside the container, not here.
  # shellcheck disable=SC2016
  superuser() { "${stack[@]}" exec -T db sh -c 'PGPASSWORD="$(cat /run/secrets/postgres_password)" exec psql -X -v ON_ERROR_STOP=1 -q -h /var/run/postgresql -U postgres -d synthetic_capital -c "$1"' sh "$1"; }
  superuser "ALTER ROLE synthetic_owner SET pgaudit.log = 'write,role,ddl'"
  client 'sslmode=require' 'CREATE TABLE check_audit (n int); INSERT INTO check_audit VALUES (41); DROP TABLE check_audit' >/dev/null
  log="$("${stack[@]}" logs --no-log-prefix db 2>&1)"
  for want in 'ROLE,ALTER ROLE' 'DDL,CREATE TABLE' 'WRITE,INSERT'; do
    grep -q "synthetic_capital.*AUDIT: SESSION.*$want" <<<"$log" || die "no pgaudit line for: $want"
  done
  ok "pgaudit logs role, DDL and data changes with the user and database"
fi
