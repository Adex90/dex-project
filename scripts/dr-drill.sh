#!/usr/bin/env bash
# Disaster-recovery drill: restores a backup into a clean PostgreSQL 16 with pgaudit, in a
# throwaway container with no network, and checks that what came back is the bank's books.
#
#   sudo scripts/dr-drill.sh --globals globals.sql --dump synthetic_capital.dump
#                            [--manifest manifest.txt] [--image IMAGE]
#
#   --globals FILE   pg_dumpall --globals-only --no-role-passwords (DEPLOYMENT.md §5.9)
#   --dump FILE      pg_dump -Fc
#   --manifest FILE  scripts/dr-manifest.sql, run on the source BEFORE the dump: proves the
#                    copy has the source's ledgers and snapshots, not just consistent ones
#   --image IMAGE    PostgreSQL 16 with pgaudit (default: built by docker-compose.pgaudit.yml)
#
# Checks: pg_restore without one error; every policy of the dump restored, and clients
# isolated; pgaudit records DDL; the reserve equals the liabilities; the SC-POR-v1,
# SC-POR-v1:oro and SC-POR-v1:lingotes hashes recomputed from the restored rows equal the
# published ones. Prints how long the restore took: record it (recovery time).
#
# It never connects to the source or to production, and removes the container and its data
# at the end. The files hold client data: run it on a host allowed to hold them.
# On AWS, restore a point in time to a scratch instance first, dump that, and run this on it.
# With pipefail, a reader that stops early (head, grep -q) fails the pipe: files instead.
set -euo pipefail

die() { echo "dr-drill: $*" >&2; exit 1; }
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

globals='' dump='' manifest='' image=''
while [[ $# -gt 0 ]]; do
  case "$1" in
    --globals|--dump|--manifest|--image)
      [[ $# -ge 2 ]] || die "$1 needs a value"
      printf -v "${1#--}" '%s' "$2"; shift 2 ;;
    -h|--help) awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done
[[ -r "$globals" ]] || die "--globals: cannot read '$globals'"
[[ -r "$dump" ]] || die "--dump: cannot read '$dump'"
[[ -z "$manifest" || -r "$manifest" ]] || die "--manifest: cannot read '$manifest'"
command -v docker >/dev/null || die "docker is required"

work="$(mktemp -d)"
name="sc-dr-drill-$$"
cleanup() { docker rm -fv "$name" >/dev/null 2>&1 || true; rm -rf "$work"; }
trap cleanup EXIT

if [[ -z "$image" ]]; then
  # The compose file's own build; the variables it requires do not matter to an image.
  # shellcheck disable=SC2016 # literal characters to delete
  grep -ohE '\$\{[A-Z_]+:\?' "$repo"/docker-compose*.yml | tr -d '${:?' | sort -u | sed 's/$/=drill/' > "$work/env"
  compose=(docker compose --env-file "$work/env" -f "$repo/docker-compose.yml" -f "$repo/docker-compose.pgaudit.yml")
  "${compose[@]}" build --quiet db
  "${compose[@]}" config --images db > "$work/images"
  read -r image < "$work/images"
fi

# A password nobody needs: everything goes through the container's own socket.
openssl rand -hex 24 > "$work/password"
chmod 0644 "$work/password"
docker run -d --name "$name" --network none --shm-size 256m \
  -e POSTGRES_PASSWORD_FILE=/run/password -e POSTGRES_INITDB_ARGS="--encoding=UTF8 --locale=C" \
  -v "$work/password:/run/password:ro" "$image" \
  postgres -c shared_preload_libraries=pgaudit -c pgaudit.log=role,ddl -c pgaudit.log_parameter=off >/dev/null
sql() { docker exec -i "$name" psql -X -q -v ON_ERROR_STOP=1 -h /var/run/postgresql -U postgres "$@"; }
# The entry point's first server is temporary: the second one listens on TCP.
for i in $(seq 60); do
  docker exec "$name" pg_isready -q -h 127.0.0.1 -U postgres && break
  [[ "$i" -lt 60 ]] || { docker logs "$name" >&2; die "PostgreSQL did not start"; }
  sleep 1
done
echo "ok - clean PostgreSQL $(sql -At -d postgres -c 'SHOW server_version') started, with no network"

started=$SECONDS
# The only error expected: the superuser exists already.
sql -v ON_ERROR_STOP=0 -d postgres < "$globals" 2> "$work/globals.err" || true
if grep 'ERROR' "$work/globals.err" | grep -vF 'role "postgres" already exists' > /dev/null; then
  cat "$work/globals.err" >&2; die "the roles were not restored"
fi
docker exec -i "$name" pg_restore -l < "$dump" > "$work/toc"
owner="$(awk '/ SCHEMA - ifpe / { print $NF; exit }' "$work/toc")"
[[ "$owner" =~ ^[a-z_][a-z0-9_]*$ ]] || die "the dump has no ifpe schema: is it this system's?"
sql -d postgres -c "CREATE DATABASE dr OWNER \"$owner\" ENCODING 'UTF8' TEMPLATE template0"
docker exec -i "$name" pg_restore --exit-on-error -h /var/run/postgresql -U postgres -d dr < "$dump"
echo "ok - restored in $((SECONDS - started)) s, without errors"

for kind in "ROW SECURITY:SELECT count(*) FROM pg_class WHERE relrowsecurity" "POLICY:SELECT count(*) FROM pg_policies"; do
  want="$(grep -cE " ${kind%%:*} " "$work/toc" || true)"
  got="$(sql -At -d dr -c "${kind#*:}")"
  [[ "$want" == "$got" && "$got" -gt 0 ]] || die "${kind%%:*}: the dump has $want, the copy $got"
done

sql -At -d dr -v manifest_lines="$([[ -z "$manifest" ]] || cat "$manifest")" -f - < "$repo/scripts/dr-checks.sql" | grep .
[[ -n "$manifest" ]] || echo "note - without --manifest nothing proves the backup is recent or complete"

sql -d dr -c 'CREATE TABLE dr_audit_probe (id int); DROP TABLE dr_audit_probe;'
sleep 1
docker logs "$name" > "$work/log" 2>&1
grep -q 'AUDIT: SESSION.*CREATE TABLE.*dr_audit_probe' "$work/log" || die "pgaudit did not record a DDL statement"
echo "ok - pgaudit records DDL"
echo "Drill passed in ${SECONDS} s."
