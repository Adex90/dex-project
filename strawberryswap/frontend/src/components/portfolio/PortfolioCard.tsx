"use client";

import { useState } from "react";
import { chain, config } from "@/lib/config";
import { fmt } from "@/lib/format";
import { proofsAvailable } from "@/zk/availability";
import { useApp, useShieldedBalances, useSymbols } from "@/components/AppState";
import { IntentRow, NoteRow } from "@/components/trade/OrdersCard";
import { IconLock, IconPortfolio, IconWallet } from "@/components/ui/icons";
import { Mascot } from "@/components/ui/Mascot";
import { Addr, Card, CardHeader, Loading, Notice, Reveal, Segmented, Skeleton, TabPanel, TokenIcon } from "@/components/ui/primitives";
import { useFiat, useSettings } from "@/components/settings/Settings";
import { useWalletModal } from "@/components/wallet/WalletModal";

const WAD = 10n ** 18n;
type Tab = "overview" | "liquidity" | "history";

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="card-inset text-center text-sm text-haze">{children}</p>;
}

function FiatTotal({ balances }: { balances: [bigint, bigint] }) {
  const { pool } = useApp();
  const { t } = useSettings();
  const fiat = useFiat();
  const s = pool.state;
  let usd: number | undefined;
  let stable: string | undefined;
  if (s && s.spot > 0n) {
    const b0 = Number(balances[0]) / 1e18;
    const b1 = Number(balances[1]) / 1e18;
    const spot = Number(s.spot) / 1e18;
    if (s.symbol0.toUpperCase().startsWith("USD")) [usd, stable] = [b0 + b1 / spot, s.symbol0];
    else if (s.symbol1.toUpperCase().startsWith("USD")) [usd, stable] = [b0 * spot + b1, s.symbol1];
  }
  const v = fiat(usd, stable);
  return (
    <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2 px-1">
      <span className="text-sm text-lavender">{t("portfolio.estimatedTotal")}</span>
      <span className="text-right">
        {v.text ? <span className="num text-xl font-semibold text-ink">≈ {v.text}</span> : null}
        <span className="ml-2 text-xs text-haze">{v.note}</span>
      </span>
    </div>
  );
}

function ShieldedBalances() {
  const { wallet, ready, shielded: w } = useApp();
  const { t } = useSettings();
  const unavailable = !config.darkPool || !proofsAvailable;
  const sym = useSymbols();
  const balances = useShieldedBalances();
  const reservedCount = (w.wallet?.notes ?? []).filter((n) => !n.spent && n.reserved).length;
  if (w.phase === "locked" || w.phase === "error") {
    return (
      <div className="card-inset flex flex-col items-center gap-3 py-6 text-center">
        <IconLock className="h-6 w-6 text-lavender" />
        <p className="max-w-sm text-sm text-lavender">{t("portfolio.lockedDesc")}</p>
        {!wallet.chainOk ? (
          <div className="flex flex-wrap items-center justify-center gap-2">
            <span className="text-xs text-blush">{t("modal.switchFirst", { chain: chain.name })}</span>
            <button type="button" className="btn-secondary !px-3 !py-1.5 text-xs" onClick={() => void wallet.switchChain()}>
              {t("header.switch")}
            </button>
          </div>
        ) : (
          <button type="button" className="btn-primary" disabled={unavailable || !ready} onClick={() => void w.unlock()}>
            {t("modal.account.unlock")}
          </button>
        )}
        {w.phase === "error" && w.error ? <Notice tone="err" className="w-full max-w-md text-left">{w.error}</Notice> : null}
      </div>
    );
  }
  if (!w.wallet) {
    return (
      <Loading label={t("wallet.scanning")} className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-24 w-full" />
      </Loading>
    );
  }
  return (
    <Reveal>
      <FiatTotal balances={balances} />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      {([0, 1] as const).map((a) => (
        <div key={a} className="card-inset min-w-0">
          <div className="flex items-center gap-2">
            <TokenIcon symbol={sym(a)} size={28} />
            <span className="font-semibold">{sym(a)}</span>
          </div>
          <div className="num mt-2 truncate text-2xl font-semibold">{fmt(balances[a])}</div>
          <div className="text-xs text-haze">{t("portfolio.shieldedSpendable")}</div>
        </div>
      ))}
      </div>
      {reservedCount > 0 ? (
        <p className="mt-2 px-1 text-xs text-haze">
          {reservedCount === 1 ? t("portfolio.reservedOne") : t("portfolio.reservedMany", { count: String(reservedCount) })}
        </p>
      ) : null}
    </Reveal>
  );
}

function VaultPosition() {
  const { vault: v } = useApp();
  const { t } = useSettings();
  const s = v.state;
  if (!v.configured) return <Empty>{t("portfolio.vaultPrelaunch")}</Empty>;
  if (!s && v.error) return <Notice tone="err">{t("portfolio.vaultReadFailed", { err: v.error })}</Notice>;
  if (!s) {
    return (
      <Loading label={t("portfolio.loadingVault")}>
        <Skeleton className="h-20 w-full" />
      </Loading>
    );
  }
  const value = (s.myShares * s.sharePrice) / WAD;
  const shareBps = s.totalShares > 0n ? (s.myShares * 10_000n) / s.totalShares : 0n;
  return (
    <Reveal className="card-inset grid grid-cols-1 gap-2.5 sm:grid-cols-3 sm:gap-3">
      <div className="min-w-0">
        <div className="eyebrow">{t("portfolio.vaultShares")}</div>
        <div className="num truncate text-lg font-semibold">{fmt(s.myShares)}</div>
      </div>
      <div className="min-w-0">
        <div className="eyebrow">{t("portfolio.valueApprox")}</div>
        <div className="num truncate text-lg font-semibold">{fmt(value)} <span className="text-xs text-haze">{s.symbol}</span></div>
      </div>
      <div className="min-w-0">
        <div className="eyebrow">{t("portfolio.ofFund")}</div>
        <div className="num truncate text-lg font-semibold">{(Number(shareBps) / 100).toFixed(2)}%</div>
      </div>
    </Reveal>
  );
}

function BankPositions() {
  const { bank: b } = useApp();
  const { t } = useSettings();
  const s = b.state;
  if (!b.configured) return <Empty>{t("portfolio.bankEmpty")}</Empty>;
  if (!s) {
    return (
      <Loading label={t("bank.loading")}>
        <Skeleton className="h-20 w-full" />
      </Loading>
    );
  }
  const activeDemand = s.tokens.filter((tk) => tk.demandBalance > 0n);
  const activeTime = s.timeDeposits.filter((d) => !d.closed);
  const totalTimePrincipal = activeTime.reduce((acc, d) => acc + d.principal, 0n);

  if (activeDemand.length === 0 && activeTime.length === 0) {
    return <Empty>{t("portfolio.bankEmpty")}</Empty>;
  }

  return (
    <Reveal className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
      {activeDemand.map((tk) => (
        <div key={tk.address} className="card-inset min-w-0">
          <div className="eyebrow">{t("portfolio.bankDemand")} · {tk.symbol}</div>
          <div className="num mt-1 truncate text-lg font-semibold text-mint">
            {fmt(tk.demandBalance)} <span className="text-xs text-haze">{tk.symbol}</span>
          </div>
        </div>
      ))}
      <div className="card-inset min-w-0">
        <div className="eyebrow">{t("portfolio.bankTimeActive")}</div>
        <div className="num mt-1 text-lg font-semibold">{activeTime.length}</div>
      </div>
      <div className="card-inset min-w-0">
        <div className="eyebrow">{t("portfolio.bankTimeLocked")}</div>
        <div className="num mt-1 truncate text-lg font-semibold">{fmt(totalTimePrincipal)}</div>
      </div>
    </Reveal>
  );
}

function SyntheticRwaPositions() {
  const { rwa } = useApp();
  const { t } = useSettings();
  const s = rwa.state;
  if (!rwa.configured) return <Empty>{t("portfolio.rwaEmpty")}</Empty>;
  if (!s) {
    return (
      <Loading label={t("rwa.loading")}>
        <Skeleton className="h-20 w-full" />
      </Loading>
    );
  }
  const held = s.seriesList.filter((sr) => sr.myLong > 0n || sr.myShort > 0n);
  if (held.length === 0) return <Empty>{t("portfolio.rwaEmpty")}</Empty>;

  const totalLong = held.reduce((acc, sr) => acc + sr.myLong, 0n);
  const totalShort = held.reduce((acc, sr) => acc + sr.myShort, 0n);

  return (
    <Reveal className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
      <div className="card-inset min-w-0">
        <div className="eyebrow">{t("portfolio.rwaActiveSeries")}</div>
        <div className="num mt-1 text-lg font-semibold">{held.length}</div>
      </div>
      <div className="card-inset min-w-0">
        <div className="eyebrow">{t("portfolio.rwaLongTotal")}</div>
        <div className="num mt-1 text-lg font-semibold text-mint">{totalLong.toString()}</div>
      </div>
      <div className="card-inset min-w-0">
        <div className="eyebrow">{t("portfolio.rwaShortTotal")}</div>
        <div className="num mt-1 text-lg font-semibold text-strawberry">{totalShort.toString()}</div>
      </div>
    </Reveal>
  );
}

function OptionsPositions() {
  const { options } = useApp();
  const { t } = useSettings();
  const s = options.state;
  if (!options.configured) return <Empty>{t("portfolio.optionsEmpty")}</Empty>;
  if (!s) {
    return (
      <Loading label={t("options.loading")}>
        <Skeleton className="h-20 w-full" />
      </Loading>
    );
  }
  const held = s.seriesList.filter((sr) => sr.myLong > 0n || sr.myWritten > 0n);
  if (held.length === 0) return <Empty>{t("portfolio.optionsEmpty")}</Empty>;

  const totalLong = held.reduce((acc, sr) => acc + sr.myLong, 0n);
  const totalWritten = held.reduce((acc, sr) => acc + sr.myWritten, 0n);

  return (
    <Reveal className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
      <div className="card-inset min-w-0">
        <div className="eyebrow">{t("portfolio.optionsSeries")}</div>
        <div className="num mt-1 text-lg font-semibold">{held.length}</div>
      </div>
      <div className="card-inset min-w-0">
        <div className="eyebrow">{t("portfolio.optionsLong")}</div>
        <div className="num mt-1 text-lg font-semibold text-mint">{totalLong.toString()}</div>
      </div>
      <div className="card-inset min-w-0">
        <div className="eyebrow">{t("portfolio.optionsWritten")}</div>
        <div className="num mt-1 text-lg font-semibold text-strawberry">{totalWritten.toString()}</div>
      </div>
    </Reveal>
  );
}

export function PortfolioCard() {
  const { wallet, ready, shielded: w, swapper } = useApp();
  const { t } = useSettings();
  const { openWallet } = useWalletModal();
  const [tab, setTab] = useState<Tab>("overview");
  const canAct = ready && w.phase === "ready" && w.inSync !== false && !swapper.busy;
  const notes = (w.wallet?.notes ?? []).filter((n) => !n.spent);
  const intents = w.wallet?.intents ?? [];

  if (!wallet.account) {
    return (
      <Card className="flex flex-col items-center gap-4 py-10 text-center">
        <Mascot className="h-20 w-20" />
        <div>
          <h2 className="text-lg font-semibold">{t("portfolio.connectTitle")}</h2>
          <p className="mt-1 text-sm text-lavender">{t("portfolio.connectSub")}</p>
        </div>
        <button type="button" className="btn-primary" onClick={openWallet}>
          <IconWallet className="h-5 w-5" />
          {t("header.connect")}
        </button>
      </Card>
    );
  }

  return (
    <Card aria-labelledby="pf-title">
      <CardHeader
        icon={<IconPortfolio />}
        title={<span id="pf-title">{t("portfolio.title")}</span>}
        subtitle={t("portfolio.subtitle")}
        right={<Addr value={wallet.account} className="text-sm text-lavender" />}
      />
      <Segmented
        idPrefix="pf"
        label={t("portfolio.viewLabel")}
        value={tab}
        onChange={setTab}
        options={[
          { value: "overview", label: t("portfolio.tabOverview") },
          { value: "liquidity", label: t("portfolio.tabLiquidity") },
          { value: "history", label: t("portfolio.tabHistory") },
        ]}
        className="mb-5 w-full [&>button]:flex-1 sm:w-auto sm:[&>button]:flex-none"
      />

      <TabPanel idPrefix="pf" value="overview" active={tab === "overview"}>
        <div className="space-y-5">
          <section>
            <h3 className="eyebrow mb-2">{t("portfolio.shieldedBalances")}</h3>
            <ShieldedBalances />
          </section>
          <section>
            <h3 className="eyebrow mb-2">{t("portfolio.strategyVault")}</h3>
            <VaultPosition />
          </section>
          <section>
            <h3 className="eyebrow mb-2">{t("portfolio.sovereignBank")}</h3>
            <BankPositions />
          </section>
          <section>
            <h3 className="eyebrow mb-2">{t("portfolio.syntheticRwa")}</h3>
            <SyntheticRwaPositions />
          </section>
          <section>
            <h3 className="eyebrow mb-2">{t("portfolio.optionsMarket")}</h3>
            <OptionsPositions />
          </section>
        </div>
      </TabPanel>

      <TabPanel idPrefix="pf" value="liquidity" active={tab === "liquidity"}>
        <div className="space-y-5">
          <section>
            <h3 className="eyebrow mb-2">{t("portfolio.vaultLiquidity")}</h3>
            <VaultPosition />
          </section>
          <section>
            <h3 className="eyebrow mb-2">{t("portfolio.privateNotes")}</h3>
            {w.phase === "locked" || w.phase === "error" ? (
              <Empty>{t("portfolio.unlockNotes")}</Empty>
            ) : !w.wallet ? (
              <Loading label={t("portfolio.loadingNotes")} className="space-y-2">
                <Skeleton className="h-12 w-full" />
                <Skeleton className="h-12 w-full" />
              </Loading>
            ) : notes.length > 0 ? (
              <ul className="space-y-2 animate-fade-in">
                {notes.map((n) => (
                  <NoteRow
                    key={n.commitment.toString()}
                    n={n}
                    disabled={!canAct || n.reserved}
                    onWithdraw={() => void swapper.withdraw(n.commitment)}
                  />
                ))}
              </ul>
            ) : (
              <Empty>{t("portfolio.noNotes")}</Empty>
            )}
          </section>
        </div>
      </TabPanel>

      <TabPanel idPrefix="pf" value="history" active={tab === "history"}>
        <div className="space-y-5">
          <section>
            <h3 className="eyebrow mb-2">{t("portfolio.privateSwaps")}</h3>
            {w.phase === "locked" || w.phase === "error" ? (
              <Empty>{t("portfolio.unlockIntents")}</Empty>
            ) : !w.wallet ? (
              <Loading label={t("portfolio.loadingIntents")}>
                <Skeleton className="h-12 w-full" />
              </Loading>
            ) : intents.length > 0 ? (
              <ul className="space-y-2 animate-fade-in">
                {intents.map((i) => (
                  <IntentRow key={i.commitment.toString()} i={i} />
                ))}
              </ul>
            ) : (
              <Empty>{t("portfolio.noSwaps")}</Empty>
            )}
          </section>
          <section>
            <h3 className="eyebrow mb-2">{t("portfolio.thisSession")}</h3>
            {swapper.steps.length > 0 ? (
              <ol className="card-inset space-y-0.5 text-sm">
                {swapper.steps.map((s) => (
                  <li key={s.id} className={s.state === "error" ? "text-berry-soft" : s.state === "done" ? "text-mint" : "text-ink"}>
                    {s.state === "done" ? "✓" : s.state === "error" ? "✗" : "…"} {s.label}
                    {s.detail ? <span className="num ml-2 text-xs text-haze">{s.detail}</span> : null}
                  </li>
                ))}
              </ol>
            ) : (
              <Empty>{t("portfolio.noSession")}</Empty>
            )}
          </section>
        </div>
      </TabPanel>
    </Card>
  );
}
