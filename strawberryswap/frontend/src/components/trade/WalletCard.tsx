"use client";

import { useState } from "react";
import { fmt, parseAmount } from "@/lib/format";
import { devKeys, proofsAvailable } from "@/zk/availability";
import { useApp, useAssets, useShieldedBalances, useSymbols } from "@/components/AppState";
import { useSettings } from "@/components/settings/Settings";
import { IconInfo, IconLock, IconRefresh, IconShield } from "@/components/ui/icons";
import { IssuerNote } from "@/components/ui/IssuerNote";
import { Addr, Card, CardHeader, Loading, Notice, PHASE_TONE, Reveal, Row, Skeleton, StatusDot, SurfaceNote, TokenIcon, TokenSelect } from "@/components/ui/primitives";
import type { AssetId } from "@/hooks/useDarkPool";

/** BERRY's tile takes a row of its own under the pair's two. */
const span = (a: AssetId) => (a === 2 ? "col-span-2" : "");

export function WalletCard({ className = "" }: { className?: string }) {
  const { ready, shielded: w, swapper } = useApp();
  const { t } = useSettings();
  const sym = useSymbols();
  const assets = useAssets();
  const balances = useShieldedBalances();
  const [depAsset, setDepAsset] = useState<AssetId>(0);
  const [depAmount, setDepAmount] = useState("");
  const depAmt = parseAmount(depAmount);

  const canAct = ready && w.phase === "ready" && w.inSync !== false && !swapper.busy;
  const unlocked = w.phase === "ready" || w.phase === "syncing";
  const firstSync = unlocked && !w.wallet;

  return (
    <Card className={className} aria-labelledby="wallet-title" id="shielded-wallet">
      <CardHeader
        icon={<IconShield />}
        title={<span id="wallet-title">{t("wallet.title")}</span>}
        subtitle={t("wallet.subtitle")}
        right={<StatusDot tone={PHASE_TONE[w.phase]}>{t(`phase.${w.phase}`)}</StatusDot>}
      />

      {!proofsAvailable ? (
        <Notice tone="err" className="mb-3">{t("wallet.noArtifacts")}</Notice>
      ) : null}
      {proofsAvailable && devKeys ? (
        <SurfaceNote icon={<IconInfo />} className="mb-3">{t("wallet.devKeys")}</SurfaceNote>
      ) : null}

      {!unlocked ? (
        <div className="card-inset flex gap-3">
          <IconLock className="mt-0.5 h-5 w-5 shrink-0 text-lavender" />
          <p className="text-sm text-lavender">{t("wallet.lockedDesc")}</p>
        </div>
      ) : (
        <>
          {firstSync ? (
            <Loading label={t("wallet.scanning")} className="grid grid-cols-2 gap-3">
              {assets.map((a) => (
                <Skeleton key={a} className={`h-[5.25rem] w-full ${span(a)}`} />
              ))}
            </Loading>
          ) : (
            <Reveal className="grid grid-cols-2 gap-3">
              {assets.map((a) => (
                <div key={a} className={`card-inset min-w-0 ${span(a)}`}>
                  <div className="flex items-center gap-2">
                    <TokenIcon symbol={sym(a)} size={22} />
                    <span className="eyebrow">{t("wallet.shieldedAsset", { sym: sym(a) })}</span>
                  </div>
                  <div className="num mt-1 truncate text-xl font-semibold">{fmt(balances[a])}</div>
                  <div className="text-xs text-haze">{t("wallet.spendable")}</div>
                </div>
              ))}
            </Reveal>
          )}

          <div className="mt-3 px-1">
            <Row label={t("wallet.pubKey")}>
              {w.wallet ? <Addr value={`0x${(w.wallet.pubKey ?? 0n).toString(16).padStart(64, "0")}`} /> : <Skeleton className="ml-auto h-4 w-28" />}
            </Row>
            <Row label={t("wallet.notesScanned")}>
              {w.wallet ? <span className="num">{w.wallet.treeSize}</span> : <Skeleton className="ml-auto h-4 w-10" />}
            </Row>
            <Row label={t("wallet.chainConsistency")}>
              <StatusDot tone={w.inSync === undefined ? "idle" : w.inSync ? "ok" : "err"} className={w.inSync === false ? "!text-berry-soft" : ""}>
                {w.inSync === undefined ? t("wallet.checking") : w.inSync ? t("wallet.inSync") : t("wallet.mismatch")}
              </StatusDot>
            </Row>
          </div>
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" className="btn-accent" disabled={swapper.busy} onClick={() => void w.sync()}>
              <IconRefresh className="h-4 w-4" />
              {t("wallet.rescan")}
            </button>
            <button type="button" className="btn-ghost" disabled={swapper.busy} onClick={() => void w.lock()}>
              <IconLock className="h-4 w-4" />
              {t("modal.account.lock")}
            </button>
          </div>

          <div className="mt-5 border-t border-line pt-5">
            <h3 className="font-semibold">{t("wallet.shieldTitle")}</h3>
            <p className="mb-3 text-sm text-lavender">{t("wallet.shieldSub")}</p>
            <div className="input-well flex items-center gap-3">
              <TokenSelect
                value={depAsset}
                options={assets.map((a) => ({ value: a, symbol: sym(a) }))}
                onChange={setDepAsset}
                ariaLabel={t("wallet.depositAsset")}
              />
              <input className="field text-right" inputMode="decimal" placeholder="0.0" value={depAmount} onChange={(e) => setDepAmount(e.target.value)} aria-label={t("wallet.depositAmount")} />
            </div>
            <IssuerNote asset={depAsset} className="mt-3" />
            <button type="button" className="btn-primary mt-3 w-full rounded-xl" disabled={!canAct || !depAmt} onClick={() => depAmt && void swapper.deposit(depAsset, depAmt)}>
              <IconShield className="h-5 w-5" />
              {t("common.deposit")}
            </button>
            {depAsset === 2 ? <p className="mt-2 text-xs text-lavender">{t("wallet.shieldBerry", { sym: sym(2) })}</p> : null}
            <p className="mt-2 text-xs text-haze">{t("wallet.shieldFoot")}</p>
          </div>
        </>
      )}

      {w.error ? <Notice tone="err" className="mt-3">{w.error}</Notice> : null}
    </Card>
  );
}
