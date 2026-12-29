#!/usr/bin/env bash
# Stack for e2e/aml.mjs: a fresh database, the backend on :8080 (MODO_DEMO, two
# CUMPLIMIENTO officers, two operators and an auditor) and `next start` on :3000.
# Staff enroll two-step verification on their first sign-in (aml.mjs does it).
#
#   e2e/aml-stack.sh start   # SKIP_FRONTEND_BUILD=1 reuses frontend/.next from the same commit
#   e2e/aml-stack.sh stop    # kills both servers by PID and drops the database
#
# The prototype modules (lib/prototype.ts) are on: the suites use their screens.
# MODULOS_PROTOTIPO=false starts it without them, for e2e/ruta-a.mjs.
#
# Needs PostgreSQL with a user that can create databases (PG* variables below)
# and ports 8080 and 3000 free. PIDs and logs go to $AML_E2E_DIR.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
DIR="${AML_E2E_DIR:-${TMPDIR:-/tmp}/sc-aml-e2e}"
DB="${DB:-sc_e2e_aml}"
PROTOTIPO="${MODULOS_PROTOTIPO:-true}"
export PGHOST="${PGHOST:-localhost}" PGUSER="${PGUSER:-synthetic}" PGPASSWORD="${PGPASSWORD:-synthetic}"
mkdir -p "$DIR"

stop() {
  for f in frontend backend; do
    if [ -f "$DIR/$f.pid" ]; then kill "$(cat "$DIR/$f.pid")" 2>/dev/null || true; rm -f "$DIR/$f.pid"; fi
  done
  sleep 2
  psql -d postgres -q -c "DROP DATABASE IF EXISTS $DB WITH (FORCE)"
}

start() {
  for p in 8080 3000; do
    if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then echo "port $p is busy" >&2; exit 1; fi
  done
  psql -d postgres -v ON_ERROR_STOP=1 -q -c "DROP DATABASE IF EXISTS $DB" -c "CREATE DATABASE $DB ENCODING 'UTF8' TEMPLATE template0"

  cat > "$DIR/stack.env" <<ENV
DATABASE_URL=postgres://$PGUSER:$PGPASSWORD@$PGHOST:5432/$DB
MIGRAR_AL_INICIO=true
MODO_DEMO=true
MODULOS_PROTOTIPO=$PROTOTIPO
BIND_ADDR=127.0.0.1:8080
FRONTEND_ORIGIN=http://localhost:3000
CORTE_INTERVALO_SEG=0
LIQUIDACION_INTERVALO_SEG=0
CORTE_MIN_INTERVALO_SEG=0
SPEI_DESPACHO_INTERVALO_MS=0
RUST_LOG=info
JWT_SECRET=$(openssl rand -hex 32)
MFA_CLAVE_CIFRADO=$(openssl rand -hex 32)
# Every browser session comes from 127.0.0.1 and signs in far more than 5 times a minute;
# backend/tests/limites.rs covers the per-IP limits.
HTTP_LIMITE_IP=false
SPEI_WEBHOOK_SECRETO=$(openssl rand -hex 32)
# Off by default (own-name withdrawals only); the AML console suite sends third-party SPEI
# to trigger its rules, so this stack turns them on.
SPEI_TRANSFERENCIAS_TERCEROS=true
BOOTSTRAP_CUMPLIMIENTO_EMAILS=oficial1@cumplimiento.mx,oficial2@cumplimiento.mx
BOOTSTRAP_CUMPLIMIENTO_PASSWORD=cumplimiento-e2e-2026
BOOTSTRAP_OPERADOR_EMAIL=operador@synthetic.mx
BOOTSTRAP_OPERADOR_PASSWORD=operador-e2e-2026
ENV

  ( cd "$REPO/backend" && cargo build -q )
  ( set -a; . "$DIR/stack.env"; set +a; cd "$REPO/backend"; exec ./target/debug/synthetic-capital ) > "$DIR/backend.log" 2>&1 &
  echo $! > "$DIR/backend.pid"
  for _ in $(seq 1 120); do curl -sf http://127.0.0.1:8080/salud >/dev/null && break; sleep 1; done
  curl -sf http://127.0.0.1:8080/salud >/dev/null || { echo "backend did not start; see $DIR/backend.log" >&2; exit 1; }

  # Auditor and second operator (four eyes, 0039): the bootstrap only creates officers
  # and one operator, so register clients and promote them as the schema owner.
  for who in "AUDITOR auditor@synthetic.mx auditor-e2e-2026" "OPERADOR operador2@synthetic.mx operador-e2e-2026"; do
    read -r rol email password <<< "$who"
    curl -sf -X POST http://127.0.0.1:8080/api/v1/auth/registro -H 'content-type: application/json' \
      -d "{\"tipo_persona\":\"FISICA\",\"nombre\":\"Personal\",\"apellido_paterno\":\"Interno\",\"email\":\"$email\",\"password\":\"$password\"}" >/dev/null
    psql -d "$DB" -v ON_ERROR_STOP=1 -q -c \
      "UPDATE kyc.credenciales SET rol = '$rol' WHERE cliente_id = (SELECT id FROM kyc.clientes WHERE email = '$email')"
  done

  # An operator the way DEPLOYMENT.md §10.3 makes one: they register with their own
  # password and are promoted, so nothing asks them to change it (risk 15).
  curl -sf -X POST http://127.0.0.1:8080/api/v1/auth/registro -H 'content-type: application/json' \
    -d '{"tipo_persona":"FISICA","nombre":"Operacion","apellido_paterno":"Interna","email":"operador-alta@synthetic.mx","password":"operador-alta-e2e-2026"}' >/dev/null
  psql -d "$DB" -v ON_ERROR_STOP=1 -q -c \
    "UPDATE kyc.credenciales SET rol = 'OPERADOR' WHERE cliente_id = (SELECT id FROM kyc.clientes WHERE email = 'operador-alta@synthetic.mx')"

  if [ "${SKIP_FRONTEND_BUILD:-0}" != 1 ]; then
    ( cd "$REPO/frontend" && NEXT_PUBLIC_API_URL=http://localhost:8080 NEXT_PUBLIC_MODULOS_PROTOTIPO="$PROTOTIPO" \
        npm run build > "$DIR/frontend-build.log" 2>&1 )
  fi
  ( cd "$REPO/frontend"; exec ./node_modules/.bin/next start --port 3000 ) > "$DIR/frontend.log" 2>&1 &
  echo $! > "$DIR/frontend.pid"
  for _ in $(seq 1 60); do curl -sf -o /dev/null http://localhost:3000/ && break; sleep 1; done
  echo "backend pid $(cat "$DIR/backend.pid"), frontend pid $(cat "$DIR/frontend.pid"); logs in $DIR"
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  *) echo "usage: $0 start|stop" >&2; exit 2 ;;
esac
