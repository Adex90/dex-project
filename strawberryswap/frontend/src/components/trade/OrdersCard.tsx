"use client";

import { fmt } from "@/lib/format";
import type { IntentView, OwnedNoteView } from "@/zk/engine";
import { useApp, useSymbols } from "@/components/AppState";
import { IconClock, IconLock } from "@/components/ui/icons";
import { Card, CardHeader, Loading, Skeleton, Tag, TokenIcon, type TagTone } from "@/components/ui/primitives";
import { useListPresence, type PresenceState } from "@/hooks/useMotion";
import type { ReactNode } from "react";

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

/** One intent row: "<value> <sold> → ≥ <minOut> <bought>" plus its state (the relay's view while still open). */
export function IntentRow({ i, state }: { i: IntentView; state?: PresenceState }) {
  const { swapper } = useApp();
  const sym = useSymbols();
  const t = swapper.tracked.find((x) => x.commitment === i.commitment);
  const label = i.state === "created" ? (t ? `relay: ${t.state}` : "on-chain · not yet sent to a relay") : i.state;
  return (
    <RowShell state={state}>
      <span className="flex min-w-0 items-center gap-2">
        <TokenIcon symbol={sym(i.dir)} size={22} />
        <span className="num min-w-0 truncate text-sm">
          {fmt(i.value)} {sym(i.dir)} → ≥ {fmt(i.minOut)} {sym(i.dir === 0 ? 1 : 0)}
        </span>
      </span>
      <span className="flex shrink-0 flex-col items-end gap-0.5">
        <Tag tone={STATE_TONE[i.state] ?? "neutral"}>{label}</Tag>
        <span className="num flex items-center gap-1 text-[11px] text-haze">
          <IconClock className="h-3 w-3" />
          until {when(i.deadline)}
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

/** Open and past private orders (intents) and spendable notes, with unshield (withdraw) per note. */
export function OrdersCard({ className = "" }: { className?: string }) {
  const { ready, shielded: w, swapper } = useApp();
  const canAct = ready && w.phase === "ready" && w.inSync !== false && !swapper.busy;
  const unlocked = w.phase === "ready" || w.phase === "syncing";
  const unspent = (w.wallet?.notes ?? []).filter((n) => !n.spent);
  const intents = w.wallet?.intents ?? [];
  const intentRows = useListPresence(intents, (i) => i.commitment.toString());
  const noteRows = useListPresence(unspent, (n) => n.commitment.toString());

  return (
    <Card className={className} aria-labelledby="orders-title">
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
