"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { useApp } from "@/components/AppState";
import { useSettings } from "@/components/settings/Settings";
import { IconShield, IconWallet } from "@/components/ui/icons";
import { StatusNote } from "@/components/ui/motion";
import { Card, CardHeader, Loading, Notice, PreLaunch, Skeleton, StatTile, StatusDot, TokenIcon } from "@/components/ui/primitives";
import { TxNote } from "@/components/ui/TxNote";
import { useWalletModal } from "@/components/wallet/WalletModal";
import type { FairLaunchState } from "@/hooks/useFairLaunch";
import { config } from "@/lib/config";
import { fmt, shortAddr } from "@/lib/format";

/** Whole days while there are at least two, then hours, rounded up: "1 h left" until the very end. */
function useTimeLeft() {
  const { t } = useSettings();
  return (sec: number) =>
    sec >= 2 * 86_400 ? t("fair.daysLeft", { days: String(Math.floor(sec / 86_400)) }) : t("fair.hoursLeft", { hours: String(Math.ceil(sec / 3_600)) });
}

/** What the connected account can do: claim its allocation, or why there is nothing to claim. */
function Allocation({ s }: { s: FairLaunchState }) {
  const { wallet, ready, fairLaunch } = useApp();
  const { t } = useSettings();
  const { openWallet } = useWalletModal();
  const closed = s.now >= s.deadline;
  const amount = fmt(s.claim?.amount);

  if (closed && !s.claimed) return <p className="card-inset text-sm text-lavender">{t(s.claim ? "fair.missed" : "fair.windowClosed")}</p>;
  if (!wallet.account) {
    return (
      <div className="card-inset flex flex-wrap items-center justify-between gap-3">
        <p className="min-w-0 flex-1 basis-60 text-sm text-lavender">{t("fair.connect")}</p>
        <button type="button" className="btn-secondary" onClick={openWallet}>
          <IconWallet className="h-5 w-5" />
          {t("header.connect")}
        </button>
      </div>
    );
  }
  if (s.list === "unavailable") return <Notice tone="warn">{t("fair.listUnavailable")}</Notice>;
  if (s.list === "mismatch") return <Notice tone="err">{t("fair.listMismatch")}</Notice>;
  if (!s.claim) return <p className="card-inset text-sm text-lavender">{t("fair.none", { address: shortAddr(wallet.account) })}</p>;
  if (s.claimed) return <StatusNote>{t("fair.claimed", { amount })}</StatusNote>;
  const label = t("fair.claim", { amount });
  return (
    <button type="button" className="btn-primary w-full" disabled={!ready || fairLaunch.tx.kind === "pending"} onClick={() => void fairLaunch.claim(label)}>
      {label}
    </button>
  );
}

/** Once the account holds public BERRY that the pool takes: the way to the form that deposits it. */
function Shield({ s }: { s: FairLaunchState }) {
  const { pool } = useApp();
  const { t } = useSettings();
  if (s.balance === 0n || !config.berry || pool.state?.token2?.toLowerCase() !== config.berry.toLowerCase()) return null;
  return (
    <Link href="/trade/#shielded-wallet" className="btn-secondary mt-3 no-underline">
      <IconShield className="h-5 w-5" />
      {t("fair.shield")}
    </Link>
  );
}

/**
 * BERRY's fair launch: the whole supply was minted to a contract that pays a fixed list of allocations for 90 days and
 * then burns the rest. Every figure comes from that contract; the account is looked up in the list on this device.
 */
export function FairLaunchCard({ className = "" }: { className?: string }) {
  const { wallet, fairLaunch } = useApp();
  const { t, locale } = useSettings();
  const timeLeft = useTimeLeft();
  const s = fairLaunch.state;

  let status: ReactNode = null;
  let body: ReactNode;
  if (!fairLaunch.configured || s === null) {
    body = <PreLaunch title={t("fair.notHere")}>{t("fair.notHereBody")}</PreLaunch>;
  } else if (!s) {
    body = fairLaunch.error ? (
      <Notice tone="err">{fairLaunch.error}</Notice>
    ) : (
      <Loading label={t("fair.loading")} className="space-y-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
        <Skeleton className="h-12 w-full" />
      </Loading>
    );
  } else {
    const open = s.now < s.deadline;
    status = <StatusDot tone={open ? "ok" : "idle"}>{t(open ? "fair.open" : "fair.closed")}</StatusDot>;
    const deadline = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(s.deadline * 1000);
    const deadlineTime = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", timeZone: "UTC" }).format(s.deadline * 1000);
    body = (
      <>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <StatTile
            label={t("fair.yours")}
            value={s.claim ? fmt(s.claim.amount) : "—"}
            sub={wallet.account ? t("fair.balance", { amount: fmt(s.balance) }) : undefined}
            tone={s.claim && (open || s.claimed) ? "mint" : "default"}
          />
          <StatTile label={t("fair.unclaimed")} value={fmt(s.unclaimed, 18, 0)} sub={t("fair.unclaimedSub")} />
          <StatTile
            label={t("fair.deadline")}
            value={deadline}
            sub={open ? `${deadlineTime} UTC · ${timeLeft(s.deadline - s.now)}` : `${deadlineTime} UTC`}
          />
        </div>
        <div className="mt-4">
          <Allocation s={s} />
          <Shield s={s} />
        </div>
        <TxNote tx={fairLaunch.tx} className="mt-3" />
        <p className="mt-3 px-1 text-xs text-haze">{t("fair.publicNote")}</p>
      </>
    );
  }

  return (
    <Card className={className} aria-labelledby="fair-title" id="fair-launch">
      <CardHeader
        icon={<TokenIcon symbol="BERRY" size={22} />}
        title={<span id="fair-title" className="whitespace-normal">{t("fair.title")}</span>}
        subtitle={t("fair.subtitle")}
        right={status}
      />
      {body}
    </Card>
  );
}
