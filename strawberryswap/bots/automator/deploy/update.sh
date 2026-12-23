#!/usr/bin/env bash
# Updates the Automator that systemd runs on this host to COMMIT, and gives it the key that wallets seal their requests to.
#
#   sudo bash update.sh [https://PUBLIC_RELAY_URL] [--grow-disk]
#
# --grow-disk first gives the root file system the space added to the cloud volume under it, without a restart.
# It builds in a temporary directory with its own Go, so nothing is installed. The running relay is touched only once the
# new binary works; if the new relay does not answer, the previous one goes back. It prints the relay's PUBLIC key, never
# the private one. The key lives in KEY_FILE (0600), which a systemd drop-in passes to the service.
set -euo pipefail

COMMIT=${COMMIT:-1dc810b9f0af22cb4b0dfab509f628fec662b149}
UNIT=${UNIT:-automator}.service
KEY_FILE=${KEY_FILE:-/etc/automator/ohttp.env}
DROPIN=/etc/systemd/system/$UNIT.d/ohttp.conf
PUBLIC_URL=${1:-}
ROOT_FS=${ROOT_FS:-/}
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

grow_disk() {
  local part disk number before
  part=$(readlink -f "$(findmnt -no SOURCE "$ROOT_FS")")
  before=$(df -Pm "$ROOT_FS" | awk 'NR==2{print $2}')
  if [ -e "/sys/class/block/${part##*/}/partition" ]; then
    number=$(cat "/sys/class/block/${part##*/}/partition")
    disk=/dev/$(basename "$(readlink -f "/sys/class/block/${part##*/}/..")")
    command -v growpart >/dev/null || die "falta el programa growpart"
    TMPDIR=/run growpart "$disk" "$number" || true # 1 when there is nothing to grow; the size below tells
  fi
  case $(findmnt -no FSTYPE "$ROOT_FS") in
    xfs) xfs_growfs "$ROOT_FS" >/dev/null || die "no se pudo ampliar el disco. No he tocado el relay" ;;
    ext[234]) resize2fs "$part" >/dev/null || die "no se pudo ampliar el disco. No he tocado el relay" ;;
    *) die "sistema de archivos no previsto" ;;
  esac
  say "disco: antes $before MB, ahora $(df -Pm "$ROOT_FS" | awk 'NR==2{print $2 " MB, libres " $4}') MB"
}
[ "${2:-}" != --grow-disk ] || grow_disk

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
  key=$(AUTOMATOR_OHTTP_KEY=$key "$exe" pubkey)
  echo "$key"
  say "La misma clave en corto, por si hay que escribirla a mano:"
  # Its id, the parity of y and x: the rest follows from them. The last group of a line checks that line.
  python3 - "$key" <<'PY'
import hashlib, sys
b = bytes.fromhex(sys.argv[1])
h = (bytes([b[0], 2 + (b[67] & 1)]) + b[4:36]).hex()
for i in range(3):
    line = h[24 * i : 24 * i + 24]
    line += hashlib.sha256(f"{i}{line}".encode()).hexdigest()[:4]
    print("   ", " ".join(line[j : j + 4] for j in range(0, len(line), 4)))
PY
}
if [ "$(local_probe)" = 400 ]; then say "el relay ya esta actualizado"; finish; exit 0; fi

# ---- build, without touching the relay
work=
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
  if [[ $work =~ ^/(var/tmp|run)/automator-update\.[A-Za-z0-9]{6}$ ]]; then # nothing but the directory made below
    if mountpoint -q "$work"; then
      umount -l "$work" && rmdir "$work"
    else
      [ ! -e "$work/swap" ] || swapoff "$work/swap" 2>/dev/null
      rm -rf --one-file-system -- "$work"
    fi
  fi
  exit "$status"
}
trap restore EXIT
trap 'exit 1' HUP INT TERM

free() { df -Pm "$1" | awk 'NR==2{print $4}'; }
free_mb=$(free /var/tmp)
ram_mb=$(awk '/^MemAvailable/{print int($2/1024)}' /proc/meminfo)
swap_mb=$(awk '/^SwapFree/{print int($2/1024)}' /proc/meminfo)
say "libres: $ram_mb MB de memoria, $swap_mb MB de intercambio y $free_mb MB de disco"
no_space() {
  say "ERROR: $1. No he tocado nada. Lo que mas ocupa (MB):"
  du -xm --max-depth=3 / 2>/dev/null | sort -rn | head -20
  exit 1
}
[ "$(free "$(dirname "$exe")")" -ge 40 ] || no_space "hacen falta 40 MB libres de disco para el programa nuevo"
# The build goes to disk or, when that is nearly full, to memory; the cap makes one that needs too much fail on its own,
# rather than take memory from the relay.
cap=$((ram_mb > 280 ? ram_mb - 60 : 220))
swap_file=0 in_memory=0
if [ "$free_mb" -ge 1000 ] && [ $((ram_mb + swap_mb)) -lt 320 ]; then
  swap_file=1 base=/var/tmp
elif [ "$free_mb" -ge 360 ] && [ $((ram_mb + swap_mb)) -ge 320 ]; then
  base=/var/tmp
elif [ "$ram_mb" -ge 580 ]; then
  say "poco disco: compilo en la memoria"
  in_memory=1 base=/run cap=$((ram_mb - 160))
else
  no_space "no hay sitio para compilar: hacen falta 360 MB de disco y 320 de memoria, o 580 de memoria"
fi
work=$(mktemp -d "$base/automator-update.XXXXXX")
# A mount of its own: the host's may be too small, or refuse to run programs.
[ "$in_memory" = 0 ] || mount -t tmpfs -o size=400m,mode=0700 automator-update "$work"
if [ "$swap_file" = 1 ]; then
  say "poca memoria: uso 600 MB de disco mientras compilo"
  (umask 077 && dd if=/dev/zero of="$work/swap" bs=1M count=600 status=none)
  { mkswap "$work/swap" >/dev/null && swapon "$work/swap"; } || die "no se pudo usar el disco como memoria. No he tocado nada"
fi

say "descargando (1/3)"
curl -fsSL --retry 3 -o "$work/go.zip" "https://proxy.golang.org/golang.org/toolchain/@v/v0.0.1-go$GO.linux-$arch.zip"
echo "$sum  $work/go.zip" | sha256sum -c --quiet || die "la descarga de Go no es la esperada. No he tocado nada"
python3 - "$work/go.zip" "$work/go" <<'PY' # only what a build reads
import re, sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
skip = re.compile(r"^[^/]+/[^/]+/(api|doc|misc|test)/|/src/cmd/|/testdata/|_test\.go$|/bin/gofmt$|/pkg/tool/[^/]+/(?!(asm|compile|link)$)")
z.extractall(sys.argv[2], [n for n in z.namelist() if not skip.search(n)])
PY
rm "$work/go.zip"
goroot=$work/go/golang.org/toolchain@v0.0.1-go$GO.linux-$arch
chmod -R u+x "$goroot/bin" "$goroot/pkg/tool"
curl -fsSL --retry 3 "https://codeload.github.com/Adex90/dex-project/tar.gz/$COMMIT" | tar -xz -C "$work" --strip-components=3 --wildcards '*/strawberryswap/bots/automator/*' --exclude '*/zk/*'

say "compilando (2/3): tarda unos minutos"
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
