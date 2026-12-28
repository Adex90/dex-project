#!/bin/bash
# Mutation testing for the batch_swap circuit: each single-line mutation must make the adversarial suite FAIL.
# Usage: CIRCOM=/path/to/circom [ONLY=M7] [JOBS=4] scripts/mutate-batch.sh      (JOBS: mutations at a time)
# Exits 1 if any selected mutation survives, no longer applies (its target line changed) or does not compile.
set -u
CIRCOM=${CIRCOM:-circom}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
mutate() { # <name> <from> <to>: says what caught it; 1 if nothing did, or it could not be tried
  local name="$1" from="$2" to="$3" dir="$WORK/${1%% *}" res
  mkdir -p "$dir/batch_swap" "$dir/lib" "$dir/out"
  cp "$ROOT/lib/merkle.circom" "$dir/lib/"
  cp "$ROOT/batch_swap/main_n4.circom" "$dir/batch_swap/"
  python3 - "$ROOT/batch_swap/batch_swap.circom" "$dir/batch_swap/batch_swap.circom" "$from" "$to" 2>/dev/null <<'PYEOF' || { echo "MUTATION $name: target missing"; return 1; }
import sys
src, dst, a, b = sys.argv[1:5]
s = open(src).read()
assert s.count(a) == 1, "mutation target not found once: " + a
open(dst, "w").write(s.replace(a, b))
PYEOF
  (cd "$ROOT" && "$CIRCOM" "$dir/batch_swap/main_n4.circom" --wasm -l node_modules -o "$dir/out" >/dev/null 2>&1) || { echo "MUTATION $name: did not compile"; return 1; }
  res=$(cd "$ROOT" && BATCH_WASM="$dir/out/main_n4_js/main_n4.wasm" node test/batch.test.mjs 2>&1 | grep -E "^  FAIL" | head -2 | cut -c1-110)
  if [ -z "$res" ]; then echo "MUTATION $name"$'\n'"   !!! SURVIVED"; return 1; fi
  echo "MUTATION $name"$'\n'"${res//  FAIL/   caught:   FAIL}"
}
tried=0
run() {
  [[ "$1" =~ ${ONLY:-.} ]] || return
  while [ "$(jobs -rp | wc -l)" -ge "${JOBS:-$(nproc)}" ]; do wait -n; done
  tried=$((tried + 1))
  { mutate "$@" >"$WORK/${1%% *}.log" && : >"$WORK/${1%% *}.ok"; cat "$WORK/${1%% *}.log"; } &
}
run "M1 drop the minOut check"            "rM.in <== above;"                                   "rM.in <== 0;"
run "M2 token1 sellers paid at pLo"        "pHi <== pLo + 1;"                                    "pHi <== pLo;"
run "M3 allow swaps after the deadline"    "left <== (isSwap - isRefund) * (deadline - tNow);"  "left <== (0 - isRefund) * (deadline - tNow);"
run "M4 drop the net-flow equation (asset0)" "netIn0 - Z0 === sA0[N] - sO0[N];"                  ""
run "M5 drop the nullifier binding"        "nullifier === active * nf.out;"                      ""
run "M6 never check Merkle membership"     "member.enabled <== active;"                          "member.enabled <== 0;"
run "M7 drop the division remainder bound" "isSwap * (1 - remLt.out) === 0;"                     ""
run "M8 drop the price remainder bound"    "pRemLt.out === 1;"                                   ""
run "M9 refunds allowed before deadline"   "rD.in <== left - isRefund;"                         "rD.in <== isSwap * left;"
run "M10 drop the floor"                   "(1 - none.out) * (1 - enough.out) === 0;"            ""
run "M11 swaps without a price"            "noPrice.out === none.out;"                           ""
run "M12 drop the oracle bound"            "isSwap * (1 - oracleOk.out) === 0;"                  ""
run "M13 oracle bound on the wrong side"   "payPrice <== WAD() + dir * (P - WAD());"             "payPrice <== P + dir * (WAD() - P);"
run "M14 bounds over 100 %"                "slipOk.out === 1;"                                   ""
run "M15 refunds depend on the bound"      "slip <== isSwap * maxSlipBps;"                       "slip <== maxSlipBps;"
run "M16 minOut before the fee"            "above <== isSwap * (net - minOut);"                 "above <== isSwap * (outValue - minOut);"
run "M17 oracle bound before the fee"      "paid <== net * payPrice;"                            "paid <== outValue * payPrice;"
run "M18 drop the share's remainder bound" "isSwap[i] * (1 - shareOk[i].out) === 0;"             ""
run "M19 drop the share equation"          "isSwap[i] * (share[i] - part[i] - feeRem[i]) === 0;" ""
run "M20 drop the fee's remainder bound (token1)" "l1.out === 1;"                               ""
run "M21 any rate in token1"               "feeBps * Z1 === F1 * 10000 + F1rem;"                 ""
run "M22 any rate in token0"               "feeBps * Z0 === F0 * 10000 + F0rem;"                 ""
run "M23 published fee not the sum (token1)" "feeOut1 === sG1[N];"                               ""
run "M24 a fee outside swaps"              "(1 - isSwap) * fee === 0;"                           ""
run "M25 the bound left out of the note"   "ib.inputs[4] <== maxSlipBps;"                        "ib.inputs[4] <== 10000;"
run "M26 drop the fee's remainder bound (token0)" "l0.out === 1;"                               ""
run "M27 published fee not the sum (token0)" "feeOut0 === sG0[N];"                               ""
run "M28 drop the net-flow equation (asset1)" "netIn1 - Z1 === sA1[N] - sO1[N];"                 ""
run "M29 net flow both ways (asset0)"      "netIn0 * Z0 === 0;"                                  ""
run "M30 net flow both ways (asset1)"      "netIn1 * Z1 === 0;"                                  ""
run "M31 refunds depend on minOut"         "above <== isSwap * (net - minOut);"                 "above <== net - minOut;"
run "M32 a refund in the deadline's second" "rD.in <== left - isRefund;"                        "rD.in <== left;"
run "M33 a swap a second late"             "rD.in <== left - isRefund;"                         "rD.in <== left - isRefund + isSwap;"
run "M34 a fee below zero"                 "rFr[i].in <== feeRem[i];"                           "rFr[i].in <== 0;"
run "M35 the owner told anything"          "masked === active * (sv + rv + mask.out);"          ""
run "M36 the owner of a refund told nothing" "masked === active * (sv + rv + mask.out);"        "masked === isSwap * (sv + mask.out);"
run "M37 the owner told the payout before the fee" "masked === active * (sv + rv + mask.out);"  "signal bf; bf <== isSwap * outValue; masked === active * (bf + rv + mask.out);"
run "M38 the amount in the clear"          "masked === active * (sv + rv + mask.out);"          "masked === active * (sv + rv);"
run "M39 a mask that anybody can take off" "mask.inputs[0] <== destBlinding;"                   "mask.inputs[0] <== 0;"
run "M40 the same mask for every amount"   "mask.inputs[1] <== cmOut.out;"                      "mask.inputs[1] <== cmIn.out;"
run "M41 empty slots with something in them" "masked === active * (sv + rv + mask.out);"        "active * (masked - sv - rv - mask.out) === 0;"
wait
caught=$(find "$WORK" -maxdepth 1 -name '*.ok' | wc -l)
if [ "$tried" -eq 0 ] || [ "$caught" -ne "$tried" ]; then echo "$((tried - caught)) of $tried mutation(s) survived, no longer apply or did not compile"; exit 1; fi
echo "every mutation was caught ($tried)"
