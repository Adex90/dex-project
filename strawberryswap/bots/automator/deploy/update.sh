#!/usr/bin/env bash
# Updates the Automator that systemd runs on this host to COMMIT, and gives it the key that wallets seal their requests to.
#
#   sudo bash update.sh [https://PUBLIC_RELAY_URL]
#
# It builds in a temporary directory with its own Go, so nothing is installed. The running relay is touched only once the
# new binary works; if the new relay does not answer, the previous one goes back. It prints the relay's PUBLIC key, never
# the private one. The key lives in KEY_FILE (0600), which a systemd drop-in passes to the service.
set -euo pipefail

COMMIT=${COMMIT:-1dc810b9f0af22cb4b0dfab509f628fec662b149}
UNIT=${UNIT:-automator}.service
KEY_FILE=${KEY_FILE:-/etc/automator/ohttp.env}
DROPIN=/etc/systemd/system/$UNIT.d/ohttp.conf
PUBLIC_URL=${1:-}
GO=1.26.11

say() { echo "[relay] $*"; }
die() { echo "[relay] ERROR: $*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "ejecutalo con sudo"
for t in curl tar python3 sha256sum systemctl; do command -v "$t" >/dev/null || die "falta el programa $t"; done
case $(uname -m) in
  x86_64) arch=amd64 sum=e1edb778de0aa08c8e827f5a873b35a46afe680fb241482c531725b2355e470d ;;
  aarch64) arch=arm64 sum=51902dab7e130b07083119a36ce09e0cc50fdd9d0d64184c24bd302072ad8b70 ;;
  *) die "procesador no previsto: $(uname -m)" ;;
esac

# ---- the relay as it runs now
relay_pid() { # the automator process of the service, not its wrapper
  local p
  for p in $(pgrep -x automator); do grep -q "/$UNIT" "/proc/$p/cgroup" && { echo "$p"; return; }; done
  return 1
}
systemctl is-active -q "$UNIT" || die "el servicio $UNIT no esta en marcha"
pid=$(relay_pid) || die "el servicio $UNIT no tiene ningun proceso automator"
exe=$(readlink "/proc/$pid/exe")
[ -f "$exe" ] && [ "$(stat -Lc %d:%i "/proc/$pid/exe")" = "$(stat -c %d:%i "$exe")" ] || die "no encuentro el programa del relay ($exe)"
cfg=$(tr '\0' '\n' <"/proc/$pid/cmdline" | sed -nE 's/^--?config=//p; /^--?config$/{n;p}')
[[ $cfg = /* ]] || cfg=$(readlink "/proc/$pid/cwd")/$cfg
listen=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["listen"])' "$cfg") || die "no puedo leer $cfg"
case $listen in
  unix:*) at=(--unix-socket "${listen#unix:}" http://relay) ;;
  :* | 0.0.0.0:* | '[::]:'*) at=("http://127.0.0.1:${listen##*:}") ;;
  *) at=("http://$listen") ;;
esac
# What a relay answers to a body that is not sealed to its key: 400 from this version on, 404 before it.
probe() { curl -s -m 5 -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: message/ohttp-req' -d x "$@" || true; }
local_probe() { probe "${at[@]:0:${#at[@]}-1}" "${at[-1]}/v1/ohttp"; }

finish() {
  local pid key code
  pid=$(relay_pid)
  key=$(tr '\0' '\n' <"/proc/$pid/environ" | sed -n 's/^AUTOMATOR_OHTTP_KEY=//p')
  if [ -n "$PUBLIC_URL" ]; then
    code=$(env -u http_proxy curl -s -m 15 -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: message/ohttp-req' -d x "${PUBLIC_URL%/}/v1/ohttp" || true)
    if [ "$code" = 400 ]; then say "la direccion publica llega al relay nuevo"; else say "AVISO: la direccion publica responde $code, no 400: falta que reenvie /v1/ohttp al relay"; fi
  fi
  say "LISTO. Clave publica (no es secreta), copiala entera:"
  AUTOMATOR_OHTTP_KEY=$key "$exe" pubkey
}
if [ "$(local_probe)" = 400 ]; then say "el relay ya esta actualizado"; finish; exit 0; fi

# ---- build, without touching the relay
work=$(mktemp -d /var/tmp/automator-update.XXXXXX)
swapped=0
restore() {
  local status=$?
  trap '' HUP INT TERM
  set +e
  if [ "$swapped" = 1 ]; then
    say "algo fallo: vuelvo a la version anterior"
    journalctl -u "$UNIT" -n 8 --no-pager -o cat 2>/dev/null | sed -E 's#[a-z]+://[^ "]+#<direccion>#g; s/^/    /'
    rm -f "$DROPIN"
    mv -f "$previous" "$exe"
    systemctl daemon-reload
    systemctl reset-failed "$UNIT"
    systemctl restart "$UNIT"
    sleep 3
    if systemctl is-active -q "$UNIT"; then say "la version anterior esta en marcha"; else say "ATENCION: la version anterior no ha arrancado. No cierres esta ventana y copia el texto"; fi
  fi
  [ ! -e "$work/swap" ] || swapoff "$work/swap" 2>/dev/null
  rm -rf "$work"
  exit "$status"
}
trap restore EXIT
trap 'exit 1' HUP INT TERM

free_mb=$(df -Pm /var/tmp | awk 'NR==2{print $4}')
ram_mb=$(awk '/^MemAvailable/{print int($2/1024)}' /proc/meminfo)
swap_mb=$(awk '/^SwapFree/{print int($2/1024)}' /proc/meminfo)
say "libres: $ram_mb MB de memoria, $swap_mb MB de intercambio y $free_mb MB de disco"
[ "$free_mb" -ge 400 ] || die "hacen falta 400 MB libres de disco. No he tocado nada"
if [ $((ram_mb + swap_mb)) -lt 320 ]; then
  [ "$free_mb" -ge 1000 ] || die "hacen falta 320 MB libres de memoria, o 1000 MB de disco para suplirla. No he tocado nada"
  say "poca memoria: uso 600 MB de disco mientras compilo"
  (umask 077 && dd if=/dev/zero of="$work/swap" bs=1M count=600 status=none)
  { mkswap "$work/swap" >/dev/null && swapon "$work/swap"; } || die "no se pudo usar el disco como memoria. No he tocado nada"
fi

say "descargando (1/3)"
curl -fsSL --retry 3 -o "$work/go.zip" "https://proxy.golang.org/golang.org/toolchain/@v/v0.0.1-go$GO.linux-$arch.zip"
echo "$sum  $work/go.zip" | sha256sum -c --quiet || die "la descarga de Go no es la esperada. No he tocado nada"
python3 - "$work/go.zip" "$work/go" <<'PY' # without the tests and the sources of Go's own tools, which a build does not read
import sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
z.extractall(sys.argv[2], [n for n in z.namelist() if "/src/cmd/" not in n and not n.endswith("_test.go")])
PY
rm "$work/go.zip"
goroot=$work/go/golang.org/toolchain@v0.0.1-go$GO.linux-$arch
chmod -R u+x "$goroot/bin" "$goroot/pkg/tool"
curl -fsSL --retry 3 "https://codeload.github.com/Adex90/dex-project/tar.gz/$COMMIT" | tar -xz -C "$work" --strip-components=3 --wildcards '*/strawberryswap/bots/automator/*' --exclude '*/zk/*'

say "compilando (2/3): tarda unos minutos"
# The cap makes a build that needs too much fail on its own, rather than take memory from the relay.
cap=$((ram_mb > 180 ? ram_mb - 60 : 120))
systemd-run --quiet --scope -p "MemoryMax=${cap}M" -- nice -n 10 env -C "$work/automator" HOME="$work" GOROOT="$goroot" GOPATH="$work/gopath" GOCACHE="$work/cache" \
  GOTOOLCHAIN=local GOFLAGS="-p=1 -mod=readonly -modcacherw" GOMAXPROCS=1 GOGC=40 GOMEMLIMIT=150MiB CGO_ENABLED=0 \
  "$goroot/bin/go" build -trimpath -gcflags=all=-c=1 -ldflags="-s -w" -o "$work/new" ./cmd/automator ||
  die "no se pudo compilar. No he tocado nada"
AUTOMATOR_OHTTP_KEY=$(printf '01%.0s' {1..32}) "$work/new" pubkey >/dev/null || die "el programa nuevo no funciona. No he tocado nada"

[ ! -e "$work/swap" ] || swapoff "$work/swap"

# ---- replace the relay
say "cambiando el relay (3/3)"
if [ ! -s "$KEY_FILE" ]; then
  mkdir -p "$(dirname "$KEY_FILE")"
  (umask 077 && echo "AUTOMATOR_OHTTP_KEY=$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')" >"$KEY_FILE")
fi
previous=$exe.previous-$(date +%Y%m%d-%H%M%S)
cp -a "$exe" "$previous"
cp "$work/new" "$exe.new"
chown --reference="$exe" "$exe.new"
chmod --reference="$exe" "$exe.new"
chcon --reference="$exe" "$exe.new" 2>/dev/null || true
swapped=1
mkdir -p "$(dirname "$DROPIN")"
printf '[Service]\nEnvironmentFile=%s\n' "$KEY_FILE" >"$DROPIN"
mv -f "$exe.new" "$exe"
systemctl daemon-reload
systemctl restart "$UNIT"
code=
for _ in $(seq 30); do
  code=$(local_probe)
  [ "$code" = 400 ] && break
  sleep 2
done
[ "$code" = 400 ] || exit 1
swapped=0
say "el relay nuevo responde. Copia de la version anterior: $previous"
finish
