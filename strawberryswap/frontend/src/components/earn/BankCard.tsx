"use client";

import { useState } from "react";
import { formatUnits, isAddress, type Address } from "viem";
import { useApp } from "@/components/AppState";
import { useSettings } from "@/components/settings/Settings";
import { IconBank, IconClock, IconLock, IconShield } from "@/components/ui/icons";
import { CopyButton } from "@/components/ui/motion";
import { Addr, Card, CardHeader, Loading, Notice, Row, Segmented, Skeleton, TabPanel, Tag, TokenIcon } from "@/components/ui/primitives";
import { useSecond } from "@/hooks/useUi";
import { fmt, parseAmount } from "@/lib/format";

const TERM_PRESETS = [1, 7, 30, 365] as const;
const DAY_SEC = 86_400n;

const fmtUtc = (unix: bigint): string => new Date(Number(unix) * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";

export function BankCard() {
  const { bank: b, ready, wallet } = useApp();
  const { t } = useSettings();
  const now = useSecond();
  const s = b.state;

  const [tab, setTab] = useState<"demand" | "time">("demand");
  const [selectedToken, setSelectedToken] = useState<Address | undefined>(undefined);
  const [depInput, setDepInput] = useState("");
  const [wdInput, setWdInput] = useState("");
  const [recipient, setRecipient] = useState("");
  const [timeInput, setTimeInput] = useState("");
  const [daysInput, setDaysInput] = useState("7");

  const activeToken = s?.tokens.find((tk) => tk.address.toLowerCase() === selectedToken?.toLowerCase()) ?? s?.tokens[0];
  const busy = b.tx.kind === "pending";
  const loading = b.configured && !s && !b.error;

  const depAmt = parseAmount(depInput);
  const wdAmt = parseAmount(wdInput);
  const timeAmt = parseAmount(timeInput);

  const depTooHigh = !!(activeToken && depAmt && depAmt > activeToken.walletBalance);
  const wdTooHigh = !!(activeToken && wdAmt && wdAmt > activeToken.demandBalance);
  const timeTooHigh = !!(activeToken && timeAmt && timeAmt > activeToken.walletBalance);

  const trimmedRecipient = recipient.trim();
  const recipientValid = trimmedRecipient === "" || isAddress(trimmedRecipient);
  const targetTo = trimmedRecipient === "" ? undefined : isAddress(trimmedRecipient) ? trimmedRecipient : undefined;

  const parsedDays = Number.parseInt(daysInput, 10);
  const validDays = Number.isFinite(parsedDays) && parsedDays >= 1 && parsedDays <= 1825;
  const termSec = validDays ? BigInt(parsedDays) * DAY_SEC : 0n;

  return (
    <Card aria-labelledby="bank-title">
      <CardHeader
        icon={<IconBank />}
        title={<span id="bank-title">Sovereign Bank</span>}
        subtitle={t("earn.bankSubtitle")}
        right={s ? <Addr value={s.bankAddress} className="text-xs text-lavender" /> : undefined}
      />

      {!b.configured ? (
        <Notice tone="info">{t("earn.bankNotice")}</Notice>
      ) : loading ? (
        <Loading label={t("bank.loading")} className="space-y-3">
          <Skeleton className="h-10 w-64" />
          <Skeleton className="h-36 w-full" />
        </Loading>
      ) : s ? (
        <>
          <div className="mb-4 grid gap-x-8 border-b border-line pb-3 md:grid-cols-2">
            <Row label={t("bank.demandContract")}><Addr value={s.demandAddress} /></Row>
            <Row label={t("bank.timeContract")}><Addr value={s.timeAddress} /></Row>
          </div>

          {s.tokens.length > 0 && activeToken ? (
            <div className="mb-5">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <span className="eyebrow">{t("bank.selectToken")}</span>
                <div role="group" aria-label={t("bank.selectToken")} className="flex flex-wrap gap-2">
                  {s.tokens.map((tk) => {
                    const isOn = tk.address.toLowerCase() === activeToken.address.toLowerCase();
                    return (
                      <button
                        key={tk.address}
                        type="button"
                        aria-pressed={isOn}
                        onClick={() => setSelectedToken(tk.address)}
                        className={`chip !h-8 gap-2 !px-3 text-xs font-semibold ${isOn ? "!border-strawberry/60 !bg-plum-700 text-ink" : ""}`}
                      >
                        <TokenIcon symbol={tk.symbol} size={18} />
                        {tk.symbol}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="card-inset min-w-0">
                  <div className="eyebrow">{t("bank.walletBal")}</div>
                  <div className="num mt-1 truncate text-lg font-semibold">{fmt(activeToken.walletBalance)} <span className="text-xs text-haze">{activeToken.symbol}</span></div>
                </div>
                <div className="card-inset min-w-0">
                  <div className="eyebrow">{t("bank.demandBal")}</div>
                  <div className="num mt-1 truncate text-lg font-semibold text-mint">{fmt(activeToken.demandBalance)} <span className="text-xs text-haze">{activeToken.symbol}</span></div>
                </div>
                <div className="card-inset min-w-0">
                  <div className="eyebrow">{t("bank.totalReserve")}</div>
                  <div className="num mt-1 truncate text-lg font-semibold">{fmt(activeToken.demandTotal)} <span className="text-xs text-haze">{activeToken.symbol}</span></div>
                </div>
              </div>
            </div>
          ) : null}

          <Segmented
            idPrefix="bank"
            label={t("earn.depositType")}
            value={tab}
            onChange={setTab}
            options={[
              { value: "demand", label: t("earn.demandTab") },
              { value: "time", label: t("earn.timeTab") },
            ]}
            className="mb-4 w-full [&>button]:flex-1 sm:w-auto sm:[&>button]:flex-none"
          />

          <TabPanel idPrefix="bank" value="demand" active={tab === "demand"}>
            <article className="card-inset mb-4 flex flex-col gap-3 sm:flex-row sm:items-center">
              <span className="flex min-w-0 flex-1 items-center gap-3">
                <span className="icon-tile h-10 w-10"><IconShield /></span>
                <span className="min-w-0">
                  <span className="block font-semibold">{t("earn.demandName")}</span>
                  <span className="num mt-0.5 block text-sm text-haze">{t("earn.fullReserve")} · {t("earn.zeroYield")}</span>
                </span>
              </span>
              <dl className="grid flex-[1.4] gap-1 text-sm">
                <div className="flex justify-between gap-3">
                  <dt className="text-haze">{t("earn.termWithdraw")}</dt>
                  <dd className="text-right text-lavender">{t("earn.termWithdrawVal")}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-haze">{t("earn.termCustody")}</dt>
                  <dd className="text-right text-lavender">{t("earn.termCustodyVal")}</dd>
                </div>
              </dl>
            </article>

            {!wallet.account ? (
              <Notice tone="info">{t("bank.connectToAct")}</Notice>
            ) : activeToken ? (
              <div className="grid gap-4 md:grid-cols-2">
                <div className="input-well">
                  <div className="flex items-center justify-between gap-2 text-sm">
                    <label htmlFor="bank-demand-dep" className="font-semibold">{t("bank.depositTitle")}</label>
                    <button
                      type="button"
                      className="chip num !h-6 !px-2 text-[11px]"
                      disabled={activeToken.walletBalance === 0n || busy}
                      onClick={() => setDepInput(formatUnits(activeToken.walletBalance, 18))}
                    >
                      MAX
                    </button>
                  </div>
                  <input
                    id="bank-demand-dep"
                    className="field mt-2"
                    inputMode="decimal"
                    placeholder="0.0"
                    value={depInput}
                    onChange={(e) => setDepInput(e.target.value)}
                    aria-label={t("wallet.depositAmount")}
                  />
                  <button
                    type="button"
                    className="btn-primary mt-3 w-full rounded-xl"
                    disabled={!ready || !depAmt || busy || depTooHigh}
                    onClick={async () => {
                      if (!depAmt) return;
                      await b.depositDemand(activeToken.address, depAmt);
                      if (depAmt <= activeToken.walletBalance) setDepInput("");
                    }}
                  >
                    {depTooHigh ? t("earn.insufficientAsset", { asset: activeToken.symbol }) : `${t("common.deposit")} ${activeToken.symbol}`}
                  </button>
                </div>

                <div className="input-well">
                  <div className="flex items-center justify-between gap-2 text-sm">
                    <label htmlFor="bank-demand-wd" className="font-semibold">{t("bank.withdrawTitle")}</label>
                    <button
                      type="button"
                      className="chip num !h-6 !px-2 text-[11px]"
                      disabled={activeToken.demandBalance === 0n || busy}
                      onClick={() => setWdInput(formatUnits(activeToken.demandBalance, 18))}
                    >
                      MAX
                    </button>
                  </div>
                  <input
                    id="bank-demand-wd"
                    className="field mt-2"
                    inputMode="decimal"
                    placeholder="0.0"
                    value={wdInput}
                    onChange={(e) => setWdInput(e.target.value)}
                    aria-label={t("bank.withdrawAmount")}
                  />
                  <input
                    className="field-sm mt-2 !w-full font-mono text-xs"
                    placeholder={t("bank.recipientLabel")}
                    value={recipient}
                    onChange={(e) => setRecipient(e.target.value)}
                    aria-label={t("bank.recipientLabel")}
                  />
                  <button
                    type="button"
                    className="btn-secondary mt-3 w-full rounded-xl !py-[11px] !text-base"
                    disabled={!ready || !wdAmt || busy || wdTooHigh || !recipientValid}
                    onClick={async () => {
                      if (!wdAmt || !recipientValid) return;
                      await b.withdrawDemand(activeToken.address, wdAmt, targetTo);
                      if (wdAmt <= activeToken.demandBalance) setWdInput("");
                    }}
                  >
                    {!recipientValid ? t("bank.invalidRecipient") : wdTooHigh ? t("bank.insufficientDemand") : `${t("common.withdraw")} ${activeToken.symbol}`}
                  </button>
                </div>
              </div>
            ) : null}
          </TabPanel>

          <TabPanel idPrefix="bank" value="time" active={tab === "time"}>
            <div className="space-y-4">
              <article className="card-inset flex flex-col gap-3 sm:flex-row sm:items-center">
                <span className="flex min-w-0 flex-1 items-center gap-3">
                  <span className="icon-tile h-10 w-10"><IconClock /></span>
                  <span className="min-w-0">
                    <span className="block font-semibold">{t("earn.timeHoldName")}</span>
                    <span className="num mt-0.5 block text-sm text-haze">{t("earn.fullReserve")} · {t("earn.zeroYield")}</span>
                  </span>
                </span>
                <dl className="grid flex-[1.4] gap-1 text-sm">
                  <div className="flex justify-between gap-3">
                    <dt className="text-haze">{t("earn.termDuration")}</dt>
                    <dd className="text-right text-lavender">{t("earn.termDurationVal")}</dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-haze">{t("earn.termMaturity")}</dt>
                    <dd className="text-right text-lavender">{t("earn.termMaturityHold")}</dd>
                  </div>
                </dl>
              </article>

              {wallet.account && activeToken ? (
                <div className="input-well space-y-3">
                  <div className="flex items-center justify-between gap-2 text-sm">
                    <label htmlFor="bank-time-amt" className="font-semibold">{t("bank.openHoldTitle")}</label>
                    <button
                      type="button"
                      className="chip num !h-6 !px-2 text-[11px]"
                      disabled={activeToken.walletBalance === 0n || busy}
                      onClick={() => setTimeInput(formatUnits(activeToken.walletBalance, 18))}
                    >
                      MAX
                    </button>
                  </div>
                  <input
                    id="bank-time-amt"
                    className="field"
                    inputMode="decimal"
                    placeholder="0.0"
                    value={timeInput}
                    onChange={(e) => setTimeInput(e.target.value)}
                    aria-label={t("wallet.depositAmount")}
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-semibold">{t("bank.termDays")}</span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span role="group" aria-label={t("bank.termPresets")} className="flex gap-1">
                        {TERM_PRESETS.map((d) => (
                          <button
                            key={d}
                            type="button"
                            onClick={() => setDaysInput(String(d))}
                            className={`chip num !h-7 !px-2.5 text-xs ${daysInput === String(d) ? "!border-strawberry/60 !bg-plum-700 text-ink" : ""}`}
                          >
                            {d}d
                          </button>
                        ))}
                      </span>
                      <input
                        className="field-sm !w-20 text-right"
                        inputMode="numeric"
                        value={daysInput}
                        onChange={(e) => setDaysInput(e.target.value)}
                        aria-label={t("bank.termDays")}
                      />
                      <span className="text-xs text-haze">{t("bank.days")}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn-primary w-full rounded-xl"
                    disabled={!ready || !timeAmt || busy || timeTooHigh || !validDays}
                    onClick={async () => {
                      if (!timeAmt || !validDays) return;
                      await b.openTimeHold(activeToken.address, timeAmt, termSec);
                      if (timeAmt <= activeToken.walletBalance) setTimeInput("");
                    }}
                  >
                    <IconLock className="h-4 w-4" />
                    {!validDays ? t("bank.badTerm") : timeTooHigh ? t("earn.insufficientAsset", { asset: activeToken.symbol }) : `${t("bank.openDeposit")} (${activeToken.symbol})`}
                  </button>
                </div>
              ) : (
                <Notice tone="info">{t("bank.connectToAct")}</Notice>
              )}

              <section>
                <h3 className="eyebrow mb-2">{t("bank.yourTimeDeposits")}</h3>
                {s.timeDeposits.length === 0 ? (
                  <p className="card-inset text-sm text-haze">{t("bank.noTimeDeposits")}</p>
                ) : (
                  <ul className="space-y-2">
                    {s.timeDeposits.map((d) => {
                      const matured = now !== undefined ? BigInt(now) >= d.maturity : false;
                      const statusLabel = d.closed ? t("bank.statusSettled") : matured ? t("bank.statusMatured") : t("bank.statusLocked");
                      const statusTone = d.closed ? "neutral" : matured ? "mint" : "blush";
                      return (
                        <li key={d.id.toString()} className="card-inset flex flex-wrap items-center justify-between gap-3">
                          <span className="flex items-center gap-2.5">
                            <TokenIcon symbol={d.symbol} size={24} />
                            <span>
                              <span className="num block text-sm font-semibold">
                                #{d.id.toString()} · {fmt(d.principal)} {d.symbol}
                              </span>
                              <span className="num block text-xs text-haze">{fmtUtc(d.maturity)}</span>
                            </span>
                          </span>
                          <span className="flex items-center gap-2">
                            <Tag tone={statusTone}>{statusLabel}</Tag>
                            {!d.closed && matured ? (
                              <button
                                type="button"
                                className="btn-primary !px-3 !py-1.5 text-xs"
                                disabled={!ready || busy}
                                onClick={() => void b.settleTime(d.id)}
                              >
                                {t("bank.settleBtn")}
                              </button>
                            ) : null}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              <Notice tone="info">{t("bank.routedUnavailable")}</Notice>
            </div>
          </TabPanel>

          {b.tx.kind === "pending" ? <Notice tone="warn" className="mt-4">{t("common.confirmWallet", { label: b.tx.label })}</Notice> : null}
          {b.tx.kind === "done" ? (
            <Notice tone="ok" className="mt-4">
              <span className="inline-flex flex-wrap items-center gap-1.5">
                {t("common.txConfirmed", { label: b.tx.label })} · <Addr value={b.tx.hash} />
                <CopyButton value={b.tx.hash} label={t("common.copyTx")} iconOnly className="icon-btn h-6 w-6 text-zinc-400" />
              </span>
            </Notice>
          ) : null}
          {b.tx.kind === "error" ? <Notice tone="err" className="mt-4">{b.tx.message}</Notice> : null}
        </>
      ) : null}

      {b.error ? <Notice tone="err" className="mt-3">{b.error}</Notice> : null}
    </Card>
  );
}
