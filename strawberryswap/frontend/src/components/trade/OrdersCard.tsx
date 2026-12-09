"use client";

import type { AutomatorIntentState } from "@/lib/automator";
import { mmss, nextCutoff, utcClock } from "@/lib/cutoff";
import { fmt } from "@/lib/format";
import type { IntentState, IntentView, OwnedNoteView } from "@/zk/engine";
import { useApp, useSymbols } from "@/components/AppState";
import { IconClock, IconLock } from "@/components/ui/icons";
import { Card, CardHeader, Loading, Skeleton, Tag, TokenIcon, type TagTone } from "@/components/ui/primitives";
import { useListPresence, type PresenceState } from "@/hooks/useMotion";
import { useSecond } from "@/hooks/useUi";
import { useEffect, useRef, useState, type ReactNode } from "react";

export const when = (unix: bigint): string => new Date(Number(unix) * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";

const STATE_TONE: Record<string, TagTone> = { settled: "mint", refunded: "blush", created: "neutral" };

const rowCls = "flex items-center justify-between gap-3 rounded-xl border border-line bg-plum-900 px-3 py-2.5";

/**
 * A list row. Without `state` it is a plain row (lists that do not animate); with it, the row opens and collapses
 * (height and opacity) as it joins or leaves the list, the gap below it collapsing too.
 */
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

/** The live mm:ss to the next settlement cutoff (lib/cutoff: :00, :15, :30 and :45 UTC), from the page's shared clock. */
function CutoffCountdown() {
  const now = useSecond();
  if (now === undefined) return <Skeleton className="my-0.5 h-3 w-24" />;
  const next = nextCutoff(now);
  // On the narrowest screens the label gives way; the figure never does.
  return (
    <span className="num flex min-w-0 items-baseline gap-1 text-[11px] text-haze" title={`Next settlement cutoff: ${utcClock(next)}`}>
      <span className="truncate">cutoff in</span>
      <span role="timer" className="shrink-0 text-lavender">
        {mmss(next - now)}
      </span>
      <span className="sr-only">, at {utcClock(next)}</span>
    </span>
  );
}

/**
 * What a pending order is waiting for. In a batch the relay has submitted: that batch. Reported closed by the relay
 * while the wallet has yet to see its output note: the rescan that is bringing it in. Otherwise: the next cutoff.
 */
function PendingLine({ relay }: { relay: AutomatorIntentState | undefined }) {
  if (relay === "inflight") return <span className="truncate text-[11px] text-lavender">batch submitted · settling</span>;
  if (relay === "settled" || relay === "refunded") return <span className="truncate text-[11px] text-lavender">{relay} · updating your balance…</span>;
  return <CutoffCountdown />;
}

/** One intent row: "<value> <sold> → ≥ <minOut> <bought>" plus its state (the relay's view while still open). */
export function IntentRow({ i, state }: { i: IntentView; state?: PresenceState }) {
  const { swapper } = useApp();
  const sym = useSymbols();
  const t = swapper.tracked.find((x) => x.commitment === i.commitment);
  const label = i.state === "created" ? (t ? `relay: ${t.state}` : "on-chain · not yet sent to a relay") : i.state;
  const deadline = when(i.deadline); // "2026-12-08 14:30 UTC"
  return (
    <RowShell state={state}>
      <span className="flex min-w-0 items-center gap-2">
        <TokenIcon symbol={sym(i.dir)} size={22} />
        <span className="flex min-w-0 flex-col">
          <span className="num truncate text-sm">
            {fmt(i.value)} {sym(i.dir)} → ≥ {fmt(i.minOut)} {sym(i.dir === 0 ? 1 : 0)}
          </span>
          {i.state === "created" ? <PendingLine relay={t?.state} /> : null}
        </span>
      </span>
      <span className="flex shrink-0 flex-col items-end gap-0.5">
        <Tag tone={STATE_TONE[i.state] ?? "neutral"}>{label}</Tag>
        <span className="num flex items-center gap-1 text-[11px] text-haze" title={`until ${deadline}`}>
          <IconClock className="h-3 w-3" />
          {i.state === "created" ? (
            // On a phone the year gives way, leaving the countdown beside it room (the full deadline is in the title).
            <span>
              until <span className="hidden sm:inline">{deadline.slice(0, 5)}</span>
              {deadline.slice(5)}
            </span>
          ) : (
            <>until {deadline}</>
          )}
        </span>
      </span>
    </RowShell>
  );
}

/** One shielded note; with `onWithdraw` it carries the unshield action. */
export function NoteRow({ n, onWithdraw, disabled, state }: { n: OwnedNoteView; onWithdraw?: () => void; disabled?: boolean; state?: PresenceState }) {
  const sym = useSymbols();
  return (
    <RowShell state={state}>
      <span className="flex min-w-0 items-center gap-2">
        <TokenIcon symbol={sym(n.assetId)} size={22} />
        <span className="num min-w-0 truncate text-sm">
          {fmt(n.value)} {sym(n.assetId)} <span className="text-xs text-haze">· leaf {n.index}{n.reserved ? " · in use" : ""}</span>
        </span>
      </span>
      {onWithdraw ? (
        <button type="button" className="btn-secondary !px-3 !py-1.5 text-xs" disabled={disabled} onClick={onWithdraw}>
          Withdraw
        </button>
      ) : null}
    </RowShell>
  );
}

/**
 * The orders that closed since the last wallet update. The wallet rescans by itself once one does (useShieldedWallet
 * follows the chain while an order is open; usePrivateSwap rescans when the relay reports it); the rows, balances and
 * Withdraw buttons then update on their own, and this names the change for a screen reader.
 */
function useJustClosed(intents: readonly IntentView[] | undefined): readonly IntentView[] {
  const prev = useRef<ReadonlyMap<bigint, IntentState> | undefined>(undefined);
  const [closed, setClosed] = useState<readonly IntentView[]>([]);
  useEffect(() => {
    if (!intents) return; // locked or loading: keep the last view to compare against
    const before = prev.current;
    prev.current = new Map(intents.map((i) => [i.commitment, i.state]));
    const now = before ? intents.filter((i) => i.state !== "created" && before.get(i.commitment) === "created") : [];
    if (now.length > 0) setClosed(now);
  }, [intents]);
  return closed;
}

/** Open and past private orders (intents) and spendable notes, with unshield (withdraw) per note. */
export function OrdersCard({ className = "" }: { className?: string }) {
  const { ready, shielded: w, swapper } = useApp();
  const sym = useSymbols();
  const canAct = ready && w.phase === "ready" && w.inSync !== false && !swapper.busy;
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
          .map((i) =>
            i.state === "settled"
              ? `Order settled: ${fmt(i.value)} ${sym(i.dir)} swapped, and your shielded balance is updated.`
              : `Order refunded: ${fmt(i.value)} ${sym(i.dir)} is back in your shielded balance.`,
          )
          .join(" ")}
      </p>
      <CardHeader
        icon={<IconClock />}
        title={<span id="orders-title">Your private orders</span>}
        subtitle="Intents settle in the next batch or refund after their deadline"
        right={
          intents.length > 0 ? (
            <button type="button" className="btn-secondary !px-3 !py-1.5 text-xs" disabled={!canAct} onClick={() => void swapper.resubmit()}>
              Resubmit pending
            </button>
          ) : null
        }
      />

      {!unlocked ? (
        <div className="card-inset flex items-center gap-3 text-sm text-lavender">
          <IconLock className="h-5 w-5 shrink-0 text-lavender" />
          Unlock your shielded wallet to see your intents and notes.
        </div>
      ) : !w.wallet ? (
        <Loading label="Loading your orders" className="space-y-2">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </Loading>
      ) : (
        <div className="space-y-5 animate-fade-in">
          <section>
            <h3 className="eyebrow mb-2">Intents</h3>
            {intentRows.length > 0 ? (
              <ul>
                {intentRows.map(({ key, item, state }) => (
                  <IntentRow key={key} i={item} state={state} />
                ))}
              </ul>
            ) : (
              <p className="text-sm text-haze">No intents yet. A private swap creates one.</p>
            )}
          </section>
          <section>
            <h3 className="eyebrow mb-2">Shielded notes</h3>
            {noteRows.length > 0 ? (
              <ul>
                {noteRows.map(({ key, item, state }) => (
                  <NoteRow key={key} n={item} state={state} disabled={!canAct || item.reserved || state === "closed"} onWithdraw={() => void swapper.withdraw(item.commitment)} />
                ))}
              </ul>
            ) : (
              <p className="text-sm text-haze">No notes yet. Shield tokens to create your first private note.</p>
            )}
          </section>
        </div>
      )}
    </Card>
  );
}
