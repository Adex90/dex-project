#!/usr/bin/env bash
# Generates the Docker secrets files used by docker-compose.yml (single-host deployment).
# Values are random and never printed. Existing files are kept unless rotated.
#
#   sudo scripts/generate-secrets.sh [--dir DIR] [--env-file FILE] [--rotate LIST]
#                                    [--clear-previous LIST] [--dev]
#
#   --dir DIR        output directory (default: <repo>/secrets; keep it out of git and
#                    equal to SECRETS_DIR in the env file)
#   --env-file FILE  where DB_OWNER and POSTGRES_DB come from (default:
#                    <repo>/deploy/compose.env if it exists). As in docker compose, a
#                    variable exported in the shell wins over the file.
#   --rotate LIST    comma-separated secrets to regenerate:
#                      app        sc_app password (+ database_url). Then, in a quiet window,
#                                 recreate migrate (it sets the new password) and the backend.
#                      jwt        JWT signing key (signs every session out)
#                      spei, kyc  webhook HMAC secrets. The replaced value moves to
#                                 *_previous, which the backend keeps accepting
#                                 (SPEI/KYC_WEBHOOK_SECRETO_ANTERIOR) until --clear-previous.
#                      mfa        AES-256-GCM key of the staff's TOTP secrets. The old key
#                                 moves to mfa_encryption_key_previous; recreate migrate (it
#                                 re-encrypts every TOTP secret) and the backend, and only
#                                 then --clear-previous mfa.
#                      owner      schema owner password (+ database_url_owner)
#                      superuser  postgres superuser password (break-glass only)
#                      db-tls     the database's CA and certificate (DB_TLS=true)
#                    owner and superuser also live in the database: when its volume exists,
#                    the db container must be running, and the new password is set there
#                    first (psql \password, authenticated with the old one).
#   --clear-previous LIST   spei, kyc and/or mfa: empties *_previous once the provider
#                    signs with the new secret (mfa: once migrate re-encrypted with the new key)
#   --dev            local testing without root: files are 0444 instead of being owned by
#                    the container users (world-readable on this host; never in production)
#
# With DB_TLS=true (docker-compose.db-tls.yml, DEPLOYMENT.md §5.12) it also creates a
# private CA and the database's certificate (CN db, 825 days; the CA's key is discarded,
# so renewing means --rotate db-tls, which replaces both) and writes the connection URLs
# with sslmode=verify-full. Without it they say sslmode=disable.
#
# Production (as root): every file is mode 0400 and owned by the uid that reads it
# inside its container: 70 (postgres) for postgres_password and db_owner_password,
# 65532 (backend, migrate) for the rest. The directory is 0700. Re-running the script
# restores those permissions on the files it keeps. The bootstrap passwords are only
# used when the migrate job first creates those accounts.
#
# Credentials a provider issues are never generated or replaced: stp_private_key,
# stp_private_key_passphrase, stp_certificate (the SPEI participant, STP),
# email_api_key (transactional email) and price_oracle_api_key (the price relay). A
# missing one is created empty, which the backend reads as "not configured"; fill it in
# as DEPLOYMENT.md §5.4 shows.
set -euo pipefail
shopt -s inherit_errexit

usage() { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; }
die() { echo "generate-secrets: $*" >&2; exit 1; }
info() { echo "generate-secrets: $*"; }

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dir="$repo_root/secrets"
env_file=""
rotate=""
clear_previous=""
dev=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) [[ $# -ge 2 ]] || die "--dir needs a value"; dir="$2"; shift 2 ;;
    --env-file) [[ $# -ge 2 ]] || die "--env-file needs a value"; env_file="$2"; shift 2 ;;
    --rotate) [[ $# -ge 2 ]] || die "--rotate needs a value"; rotate="$2"; shift 2 ;;
    --clear-previous) [[ $# -ge 2 ]] || die "--clear-previous needs a value"; clear_previous="$2"; shift 2 ;;
    --dev) dev=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown argument: $1" ;;
  esac
done

if [[ -z "$env_file" && -f "$repo_root/deploy/compose.env" ]]; then
  env_file="$repo_root/deploy/compose.env"
fi

# KEY as docker compose resolves it: the shell environment, then the env file (the last
# assignment wins; quotes and trailing " # comments" are stripped), then DEFAULT. The
# file is parsed, never executed.
env_value() {
  local key="$1" default="$2" line value=""
  if [[ -n "${!key:-}" ]]; then
    printf '%s' "${!key}"
    return
  fi
  if [[ -n "$env_file" ]]; then
    [[ -r "$env_file" ]] || die "cannot read $env_file"
    while IFS= read -r line || [[ -n "$line" ]]; do
      if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?${key}[[:space:]]*=[[:space:]]*(.*)$ ]]; then
        value="${BASH_REMATCH[2]}"
        if [[ "$value" =~ ^\"([^\"]*)\" || "$value" =~ ^\'([^\']*)\' ]]; then
          value="${BASH_REMATCH[1]}"
        else
          value="${value%%[[:space:]]#*}"
          value="${value%"${value##*[![:space:]]}"}"
        fi
      fi
    done < "$env_file"
  fi
  printf '%s' "${value:-$default}"
}

owner_user="$(env_value DB_OWNER synthetic_owner)"
db_name="$(env_value POSTGRES_DB synthetic_capital)"
superuser="postgres"
project="${COMPOSE_PROJECT_NAME:-synthetic-capital}"
db_host="db"
app_user="sc_app"
db_tls="$(env_value DB_TLS false)"
[[ "$db_tls" == true || "$db_tls" == false ]] || die "DB_TLS must be true or false: $db_tls"
[[ -z "$rotate" || ",$rotate," != *,db-tls,* || "$db_tls" == true ]] || die "--rotate db-tls needs DB_TLS=true"

[[ "$owner_user" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || die "DB_OWNER must match [a-z_][a-z0-9_]*: $owner_user"
[[ "$db_name" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || die "POSTGRES_DB must match [a-z_][a-z0-9_]*: $db_name"
case "$owner_user" in
  "$superuser"|pg_*|sc_*) die "DB_OWNER cannot be $owner_user (the superuser, a reserved name or an application role)" ;;
  *) ;;
esac

if [[ $dev -eq 0 && $EUID -ne 0 ]]; then
  die "run as root (the files must be owned by the container users), or pass --dev for local testing"
fi

declare -A rotating=() clearing=()
if [[ -n "$rotate" ]]; then
  IFS=',' read -r -a items <<<"$rotate"
  for item in "${items[@]}"; do
    case "$item" in
      app|jwt|spei|kyc|mfa|owner|superuser|db-tls) rotating[$item]=1 ;;
      *) die "unknown secret to rotate: $item (app, jwt, spei, kyc, mfa, owner, superuser, db-tls)" ;;
    esac
  done
fi
if [[ -n "$clear_previous" ]]; then
  IFS=',' read -r -a items <<<"$clear_previous"
  for item in "${items[@]}"; do
    case "$item" in
      spei|kyc|mfa) [[ -z "${rotating[$item]:-}" ]] || die "--rotate $item and --clear-previous $item together would drop the live secret's predecessor at once; run them separately"
                clearing[$item]=1 ;;
      *) die "unknown previous secret to clear: $item (spei, kyc, mfa)" ;;
    esac
  done
fi

# Files, in display order, and the uid that reads each one inside its container.
files=(postgres_password db_owner_password database_url_owner db_app_password database_url
       jwt_secret spei_webhook_secret spei_webhook_secret_previous kyc_webhook_secret
       kyc_webhook_secret_previous mfa_encryption_key mfa_encryption_key_previous
       bootstrap_operador_password bootstrap_cumplimiento_password)
declare -A uid_of=()
for name in "${files[@]}"; do uid_of[$name]=65532; done
uid_of[postgres_password]=70
uid_of[db_owner_password]=70

# Hex: high entropy, no URL encoding needed, accepted by every validator in the backend.
random_hex() {
  local bytes="$1" value
  if command -v openssl >/dev/null 2>&1; then
    value="$(openssl rand -hex "$bytes")"
  else
    value="$(head -c "$bytes" /dev/urandom | od -An -tx1 -v | tr -d ' \n')"
  fi
  [[ ${#value} -eq $((bytes * 2)) && "$value" =~ ^[0-9a-f]+$ ]] || die "random generation failed"
  printf '%s' "$value"
}

protect() { # protect FILE UID: 0400 owned by UID, or 0444 with --dev
  if [[ $dev -eq 1 ]]; then
    chmod 0444 "$1"
  else
    chown "$2:$2" "$1"
    chmod 0400 "$1"
  fi
}

umask 077
mkdir -p "$dir"
chmod 0700 "$dir"

# A temporary file holding a secret that is not in place yet; removed on any exit.
pending=""
trap 'if [[ -n "$pending" ]]; then rm -f "$pending"; fi' EXIT

stage() { # stage NAME VALUE: writes VALUE to a protected temporary file ($pending)
  pending="$(mktemp "$dir/.${1}.XXXXXX")"
  printf '%s' "$2" > "$pending"
  protect "$pending" "${uid_of[$1]}"
}
commit() { # commit NAME: moves the staged file into place (atomic)
  mv -f "$pending" "$dir/$1"
  pending=""
}
write_secret() { stage "$1" "$2"; commit "$1"; }
read_secret() { cat "$dir/$1"; }

declare -A estado=()

ensure() { # ensure NAME BYTES ROTATION_KEY: generates the file if missing, empty or rotated
  local name="$1" bytes="$2" key="$3" value
  if [[ ! -s "$dir/$name" || -n "${rotating[$key]:-}" ]]; then
    value="$(random_hex "$bytes")"
    write_secret "$name" "$value"
    estado[$name]=generated
  else
    estado[$name]=kept
  fi
}

# Whether the database volume exists, i.e. the cluster already holds the passwords.
volume_exists() {
  command -v docker >/dev/null 2>&1 || return 1
  docker info >/dev/null 2>&1 || die "docker is not reachable: cannot tell whether the database volume ${project}_pgdata exists"
  docker volume inspect "${project}_pgdata" >/dev/null 2>&1
}

# db_password NAME ROLE ROTATION_KEY: the superuser and owner passwords also live in the
# cluster (PostgreSQL reads POSTGRES_PASSWORD_FILE, and the init script the owner's file,
# only when an empty volume is initialised). A new value is set there before the file is
# replaced, so the files never name a password the cluster does not have.
db_password() {
  local name="$1" role="$2" key="$3" value old cid output
  if [[ -s "$dir/$name" && -z "${rotating[$key]:-}" ]]; then
    estado[$name]=kept
    return
  fi
  value="$(random_hex 32)"
  stage "$name" "$value"
  if volume_exists; then
    [[ -s "$dir/$name" ]] || die "the volume ${project}_pgdata exists but $dir/$name is missing: restore the secrets directory from its backup"
    cid="$(docker ps -q --filter "label=com.docker.compose.project=${project}" \
                       --filter "label=com.docker.compose.service=db")"
    [[ -n "$cid" ]] || die "the volume ${project}_pgdata exists: start the database first (docker compose --env-file ... up -d db), so the new $role password can be set in it"
    old="$(read_secret "$name")"
    # psql reads its prompts (current password, new password twice) from stdin when there
    # is no terminal; \password sends a SCRAM verifier, never the password itself.
    if ! output="$(printf '%s\n%s\n%s\n' "$old" "$value" "$value" \
        | docker exec -i "$cid" psql -X -q -h /var/run/postgresql -U "$role" -d "$db_name" \
            -c "\\password ${role}" 2>&1)"; then
      die "could not set the new $role password in the database (nothing changed): ${output}"
    fi
    info "$role password changed in the database (container ${cid:0:12})"
  fi
  commit "$name"
  estado[$name]=generated
}

# Provider credentials (DEPLOYMENT.md §5.4): never generated or replaced. Compose needs
# every secret's file to exist, so a missing one is created empty ("not configured").
# Checked before anything is generated, so a bad one stops the run with nothing changed.
provided=(stp_private_key stp_private_key_passphrase stp_certificate email_api_key price_oracle_api_key)
for name in "${provided[@]}"; do
  if [[ -L "$dir/$name" || ( -e "$dir/$name" && ! -f "$dir/$name" ) ]]; then
    die "$dir/$name must be a regular file (not a link or a directory)"
  fi
done
for name in "${provided[@]}"; do
  uid_of[$name]=65532
  files+=("$name")
  if [[ ! -e "$dir/$name" ]]; then
    write_secret "$name" ""
    estado[$name]="created empty (provided by the operator; not configured)"
  elif [[ -s "$dir/$name" ]]; then
    estado[$name]="kept (provided by the operator)"
  else
    estado[$name]="empty (not configured)"
  fi
done

db_password postgres_password "$superuser" superuser
db_password db_owner_password "$owner_user" owner
ensure db_app_password 32 app
ensure jwt_secret 64 jwt

# Webhook secrets and the MFA key: on rotation the replaced value becomes *_previous,
# which the backend still accepts (webhooks: deliveries the provider signed with it;
# mfa: TOTP secrets not re-encrypted yet). An empty *_previous file means there is none.
declare -A rotable=([spei]=spei_webhook_secret [kyc]=kyc_webhook_secret [mfa]=mfa_encryption_key)
for key in spei kyc mfa; do
  name="${rotable[$key]}"
  if [[ -n "${rotating[$key]:-}" && -s "$dir/$name" ]]; then
    old="$(read_secret "$name")"
    write_secret "${name}_previous" "$old"
    estado[${name}_previous]="holds the replaced secret"
  elif [[ -n "${clearing[$key]:-}" || ! -e "$dir/${name}_previous" ]]; then
    write_secret "${name}_previous" ""
    estado[${name}_previous]="empty"
  else
    estado[${name}_previous]=kept
  fi
  ensure "$name" 32 "$key"
done

ensure bootstrap_operador_password 24 none
ensure bootstrap_cumplimiento_password 24 none

# The database's private CA and server certificate. All three change together.
tls_files=(db_ca db_tls_cert db_tls_key)
uid_of[db_ca]=65532
uid_of[db_tls_cert]=70
uid_of[db_tls_key]=70
if [[ $db_tls == true ]]; then
  if [[ -s "$dir/db_ca" && -s "$dir/db_tls_cert" && -s "$dir/db_tls_key" && -z "${rotating[db-tls]:-}" ]]; then
    for name in "${tls_files[@]}"; do estado[$name]=kept; done
  else
    command -v openssl >/dev/null 2>&1 || die "openssl is required for DB_TLS=true"
    tls_tmp="$(mktemp -d "$dir/.tls.XXXXXX")"
    trap 'if [[ -n "$pending" ]]; then rm -f "$pending"; fi; rm -rf "$tls_tmp"' EXIT
    printf '%s\n' '[req]' 'distinguished_name=dn' '[dn]' '[ca]' 'basicConstraints=critical,CA:TRUE,pathlen:0' \
      'keyUsage=critical,keyCertSign,cRLSign' 'subjectKeyIdentifier=hash' > "$tls_tmp/openssl.cnf"
    printf '%s\n' 'basicConstraints=critical,CA:FALSE' 'keyUsage=critical,digitalSignature' \
      'extendedKeyUsage=serverAuth' "subjectAltName=DNS:${db_host}" 'authorityKeyIdentifier=keyid' > "$tls_tmp/server.ext"
    openssl req -x509 -config "$tls_tmp/openssl.cnf" -extensions ca -newkey ec -pkeyopt ec_paramgen_curve:P-256 \
      -nodes -days 825 -subj "/CN=synthetic-capital database CA" -keyout "$tls_tmp/ca.key" -out "$tls_tmp/ca.crt" 2>/dev/null
    openssl req -config "$tls_tmp/openssl.cnf" -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
      -subj "/CN=${db_host}" -keyout "$tls_tmp/server.key" -out "$tls_tmp/server.csr" 2>/dev/null
    openssl x509 -req -in "$tls_tmp/server.csr" -CA "$tls_tmp/ca.crt" -CAkey "$tls_tmp/ca.key" -set_serial "0x$(random_hex 16)" \
      -days 825 -extfile "$tls_tmp/server.ext" -out "$tls_tmp/server.crt" 2>/dev/null
    write_secret db_ca "$(cat "$tls_tmp/ca.crt")"
    write_secret db_tls_cert "$(cat "$tls_tmp/server.crt")"
    write_secret db_tls_key "$(cat "$tls_tmp/server.key")"
    rm -rf "$tls_tmp"
    for name in "${tls_files[@]}"; do estado[$name]=generated; done
  fi
  files+=("${tls_files[@]}")
  url_tls="sslmode=verify-full&sslrootcert=/run/secrets/db_ca"
else
  url_tls="sslmode=disable"
fi

# Connection URLs are derived from the passwords, so they are rebuilt whenever a password
# changed (or the database name, owner or file is missing). Inside the internal `data`
# network the traffic never leaves the host: sslmode=disable, unless DB_TLS=true
# (see DEPLOYMENT.md §5.12).
owner_password="$(read_secret db_owner_password)"
app_password="$(read_secret db_app_password)"
declare -A url=(
  [database_url_owner]="postgres://${owner_user}:${owner_password}@${db_host}:5432/${db_name}?${url_tls}"
  [database_url]="postgres://${app_user}:${app_password}@${db_host}:5432/${db_name}?${url_tls}"
)
for name in database_url_owner database_url; do
  current=""
  if [[ -s "$dir/$name" ]]; then current="$(read_secret "$name")"; fi
  if [[ "$current" != "${url[$name]}" ]]; then
    write_secret "$name" "${url[$name]}"
    estado[$name]=generated
  else
    estado[$name]=kept
  fi
done

# Kept files get their ownership and mode back (e.g. after a copy or a --dev run).
for name in "${files[@]}"; do
  protect "$dir/$name" "${uid_of[$name]}"
  info "$(printf '%-32s %s' "$name" "${estado[$name]}")"
done
if [[ $dev -eq 1 ]]; then
  info "directory: $dir (DEV MODE: files are world-readable)"
else
  info "directory: $dir (files 0400, owned by uid 70 / 65532)"
fi

compose="docker compose --env-file ${env_file:-<env file>}"
if [[ -n "${rotating[app]:-}" ]]; then
  info "sc_app password changed. In a quiet window, run: $compose up -d --force-recreate migrate backend"
fi
if [[ -n "${rotating[jwt]:-}${rotating[spei]:-}${rotating[kyc]:-}" ]]; then
  info "apply the new secrets with: $compose up -d --force-recreate backend"
fi
if [[ -n "${rotating[mfa]:-}" ]]; then
  info "MFA key rotated. Run: $compose up -d --force-recreate migrate backend (migrate re-encrypts the TOTP secrets); check its log says so, then: $0 --clear-previous mfa and recreate the backend"
fi
webhooks=""
for key in spei kyc; do
  if [[ -n "${rotating[$key]:-}" ]]; then webhooks+="${webhooks:+,}$key"; fi
done
if [[ -n "$webhooks" ]]; then
  info "give the provider its new webhook secret; once it signs with it, run $0 --clear-previous $webhooks and recreate the backend"
fi
if [[ -n "${clearing[spei]:-}${clearing[kyc]:-}${clearing[mfa]:-}" ]]; then
  info "previous secret cleared: $compose up -d --force-recreate backend"
fi
