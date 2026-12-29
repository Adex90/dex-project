"use client";

import type { AutomatorIntentState } from "@/lib/automator";
import { config } from "@/lib/config";
import { isExpired, mmss, nextCutoff, utcClock } from "@/lib/cutoff";
import { fmt } from "@/lib/format";
import { refunds } from "@/zk/availability";
import type { IntentState, IntentView, OwnedNoteView } from "@/zk/engine";
import { useApp, useCanAct, useSymbols } from "@/components/AppState";
import { useSettings } from "@/components/settings/Settings";
import { IconClock, IconLock } from "@/components/ui/icons";
import { Card, CardHeader, Loading, Skeleton, Tag, TokenIcon, type TagTone } from "@/components/ui/primitives";
import { useListPresence, type PresenceState } from "@/hooks/useMotion";
import { useSecond } from "@/hooks/useUi";
import { useEffect, useRef, useState, type ReactNode } from "react";

export const when = (unix: bigint): string => new Date(Number(unix) * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";

const STATE_TONE: Record<string, TagTone> = { settled: "mint", refunded: "blush", created: "neutral" };

const rowCls = "flex items-center justify-between gap-3 rounded-xl border border-line bg-plum-900 px-3 py-2.5";

function RowShell({ state, children }: { state?: PresenceState; children: ReactNode }) {
  if (!state) return <li className={rowCls}>{children}</li>;
  return (
    <li className="collapse-y" data-state={state}>
      <div>
        <div className="pb-2">
          <div className={rowCls}>{children}</div>
        </div>
      </div>
    </li>
  );
}

function CutoffCountdown() {
  const { t } = useSettings();
  const now = useSecond();
  if (now === undefined) return <Skeleton className="my-0.5 h-3 w-24" />;
  const next = nextCutoff(now);
  return (
    <span className="num flex min-w-0 items-baseline gap-1 text-[11px] text-haze" title={utcClock(next)}>
      <span className="truncate">{t("orders.cutoffIn")}</span>
      <span role="timer" className="shrink-0 text-lavender">
        {mmss(next - now)}
      </span>
      <span className="sr-only">, {utcClock(next)}</span>
    </span>
  );
}

function PendingLine({ relay, expired }: { relay: AutomatorIntentState | undefined; expired: boolean }) {
  const { t } = useSettings();
  if (relay === "inflight") return <span className="truncate text-[11px] text-lavender">{t("orders.batchSettling")}</span>;
  if (relay === "settled" || relay === "refunded") return <span className="truncate text-[11px] text-lavender">{t("orders.updatingBalance", { state: relay })}</span>;
  if (expired) return <span className="truncate text-[11px] text-haze">{t("orders.expiredLine")}</span>;
  return <CutoffCountdown />;
}

/**
 * Orders whose time is over. A relay gives them back with its next batch; this is the way that needs none: the browser proves
 * that batch, and the user's own account sends it.
 */
export function ExpiredOrders({ className = "" }: { className?: string }) {
  const { pool, shielded: w, swapper } = useApp();
  const { t } = useSettings();
  const canAct = useCanAct();
  const n = (w.wallet?.intents ?? []).filter((i) => isExpired(i, pool.state?.time)).length;
  if (n === 0 || !refunds || !pool.state?.rules) return null;
  return (
    <div className={`card-inset space-y-2 ${className}`} data-testid="expired-orders">
      <p className="text-sm font-semibold">{n === 1 ? t("orders.expiredOne") : t("orders.expiredMany", { n: String(n) })}</p>
      <p className="text-xs leading-relaxed text-lavender">{t("orders.expiredBody", { mb: (refunds.bytes / 1e6).toFixed(0) })}</p>
      <button type="button" className="btn-secondary !px-3 !py-1.5 text-xs" disabled={!canAct} onClick={() => void swapper.refund()}>
        {t("orders.takeBack")}
      </button>
    </div>
  );
}

export function IntentRow({ i, state }: { i: IntentView; state?: PresenceState }) {
  const { pool, swapper } = useApp();
  const { t: tr } = useSettings();
  const sym = useSymbols();
  const t = swapper.tracked.find((x) => x.commitment === i.commitment);
  // Expired, unless the relay has already done something about it.
  const expired = isExpired(i, pool.state?.time) && (t === undefined || t.state === "queued" || t.state === "dropped");
  const label = i.state !== "created" ? i.state : expired ? tr("orders.expired") : t ? `relay: ${t.state}` : tr("orders.notSentRelay");
  const deadline = when(i.deadline);
  return (
    <RowShell state={state}>
      <span className="flex min-w-0 items-center gap-2">
        <TokenIcon symbol={sym(i.dir)} size={22} />
        <span className="flex min-w-0 flex-col">
          <span className="num truncate text-sm">
            {fmt(i.value)} {sym(i.dir)} → ≥ {fmt(i.minOut)} {sym(i.dir === 0 ? 1 : 0)}
          </span>
          {i.state === "created" ? <PendingLine relay={t?.state} expired={expired} /> : null}
        </span>
      </span>
      <span className="flex shrink-0 flex-col items-end gap-0.5">
        <Tag tone={expired ? "blush" : (STATE_TONE[i.state] ?? "neutral")}>{label}</Tag>
        <span className="num flex items-center gap-1 text-[11px] text-haze" title={`${tr("common.until")} ${deadline}`}>
          <IconClock className="h-3 w-3" />
          {i.state === "created" ? (
            <span>
              {tr("common.until")} <span className="hidden sm:inline">{deadline.slice(0, 5)}</span>
              {deadline.slice(5)}
            </span>
          ) : (
            <>{tr("common.until")} {deadline}</>
          )}
        </span>
      </span>
    </RowShell>
  );
}

export function NoteRow({ n, onWithdraw, disabled, state }: { n: OwnedNoteView; onWithdraw?: () => void; disabled?: boolean; state?: PresenceState }) {
  const sym = useSymbols();
  const { t } = useSettings();
  return (
    <RowShell state={state}>
      <span className="flex min-w-0 items-center gap-2">
        <TokenIcon symbol={sym(n.assetId)} size={22} />
        <span className="num min-w-0 truncate text-sm">
          {fmt(n.value)} {sym(n.assetId)}{" "}
          <span className="text-xs text-haze">
            · {t("orders.leaf", { index: String(n.index) })}
            {n.reserved ? ` · ${t("orders.inUse")}` : ""}
          </span>
        </span>
      </span>
      {onWithdraw ? (
        <button type="button" className="btn-secondary !px-3 !py-1.5 text-xs" disabled={disabled} onClick={onWithdraw}>
          {t("common.withdraw")}
        </button>
      ) : null}
    </RowShell>
  );
}

function useJustClosed(intents: readonly IntentView[] | undefined): readonly IntentView[] {
  const prev = useRef<ReadonlyMap<bigint, IntentState> | undefined>(undefined);
  const [closed, setClosed] = useState<readonly IntentView[]>([]);
  useEffect(() => {
    if (!intents) return;
    const before = prev.current;
    prev.current = new Map(intents.map((i) => [i.commitment, i.state]));
    const now = before ? intents.filter((i) => i.state !== "created" && before.get(i.commitment) === "created") : [];
    if (now.length > 0) setClosed(now);
  }, [intents]);
  return closed;
}

export function OrdersCard({ className = "" }: { className?: string }) {
  const { shielded: w, swapper } = useApp();
  const { t } = useSettings();
  const sym = useSymbols();
  const canAct = useCanAct();
  const unlocked = w.phase === "ready" || w.phase === "syncing";
  const unspent = (w.wallet?.notes ?? []).filter((n) => !n.spent);
  const intents = w.wallet?.intents ?? [];
  const intentRows = useListPresence(intents, (i) => i.commitment.toString());
  const noteRows = useListPresence(unspent, (n) => n.commitment.toString());
  const justClosed = useJustClosed(w.wallet?.intents);

  return (
    <Card className={className} aria-labelledby="orders-title">
      <p className="sr-only" aria-live="polite">
        {justClosed
          .map((i) => `${i.state}: ${fmt(i.value)} ${sym(i.dir)}`)
          .join(" ")}
      </p>
      <CardHeader
        icon={<IconClock />}
        title={<span id="orders-title">{t("orders.title")}</span>}
        subtitle={t("orders.subtitle")}
        right={
          intents.length > 0 ? (
            <button type="button" className="btn-secondary !px-3 !py-1.5 text-xs" disabled={!canAct || !config.relay} onClick={() => void swapper.resubmit()}>
              {t("orders.resubmit")}
            </button>
          ) : null
        }
      />

      {!unlocked ? (
        <div className="card-inset flex items-center gap-3 text-sm text-lavender">
          <IconLock className="h-5 w-5 shrink-0 text-lavender" />
          {t("orders.locked")}
        </div>
      ) : !w.wallet ? (
        <Loading label={t("orders.loading")} className="space-y-2">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </Loading>
      ) : (
        <div className="space-y-5 animate-fade-in">
          <section>
            <h3 className="eyebrow mb-2">{t("orders.intents")}</h3>
            <ExpiredOrders className="mb-2" />
            {intentRows.length > 0 ? (
              <ul>
                {intentRows.map(({ key, item, state }) => (
                  <IntentRow key={key} i={item} state={state} />
                ))}
              </ul>
            ) : (
              <p className="text-sm text-haze">{t("orders.noIntents")}</p>
            )}
          </section>
          <section>
            <h3 className="eyebrow mb-2">{t("orders.notes")}</h3>
            {noteRows.length > 0 ? (
              <ul>
                {noteRows.map(({ key, item, state }) => (
                  <NoteRow key={key} n={item} state={state} disabled={!canAct || item.reserved || state === "closed"} onWithdraw={() => void swapper.withdraw(item.commitment)} />
                ))}
              </ul>
            ) : (
              <p className="text-sm text-haze">{t("orders.noNotes")}</p>
            )}
          </section>
        </div>
      )}
    </Card>
  );
}
