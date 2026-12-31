"use client";

import { Fragment, useState } from "react";
import Link from "next/link";
import {
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  Banknote,
  ChevronRight,
  Coins,
  DollarSign,
  FileSearch,
  Link2,
  Hourglass,
  Lock,
  ScrollText,
  Unlock,
  type LucideIcon,
} from "lucide-react";

import { ActivityLink } from "@/components/activity/activity-link";
import { HashText, Money } from "@/components/ui/data";
import { Time } from "@/components/ui/time";
import { Badge, Button, Card, CardHeader, Skeleton, cx, type Tone } from "@/components/ui/primitives";
import type { TipoTxIfpe, TransaccionIfpe } from "@/lib/api/types";
import { CLIENT_HOLD_LABELS } from "@/lib/aml";
import { isSpeiMovement, transfersPath } from "@/lib/transfers";
import { t } from "@/lib/i18n";

type Direction = "in" | "out" | "internal";

interface Kind {
  label: string;
  icon: LucideIcon;
  tone: Tone;
  direction: Direction;
}

function describe(tx: TransaccionIfpe, accountId: string | null): Kind {
  const map: Record<TipoTxIfpe, Kind> = {
    DEPOSITO: { label: t("account.ledger.deposit"), icon: ArrowDownLeft, tone: "verified", direction: "in" },
    RETIRO: { label: t("account.ledger.withdrawal"), icon: ArrowUpRight, tone: "neutral", direction: "out" },
    TRANSFERENCIA:
      tx.cuenta_origen_id === accountId
        ? { label: t("account.ledger.out"), icon: ArrowLeftRight, tone: "neutral", direction: "out" }
        : { label: t("account.ledger.in"), icon: ArrowLeftRight, tone: "verified", direction: "in" },
    TRASPASO_A_SOFOM: { label: t("account.ledger.to_fixed"), icon: Lock, tone: "accent", direction: "out" },
    RETORNO_DE_SOFOM: { label: t("account.ledger.matured"), icon: Unlock, tone: "verified", direction: "in" },
    // Neutral labels: a hold must never disclose why it exists (no tipping off).
    RETENCION: { label: CLIENT_HOLD_LABELS.RETENCION, icon: Hourglass, tone: "warning", direction: "internal" },
    LIBERACION_RETENCION: { label: CLIENT_HOLD_LABELS.LIBERACION_RETENCION, icon: Unlock, tone: "info", direction: "internal" },
    // The cash side of a market order; the asset itself is in the vault's holdings.
    COMPRA_MERCADO: { label: t("account.ledger.buy"), icon: Coins, tone: "accent", direction: "out" },
    VENTA_MERCADO: { label: t("account.ledger.sale"), icon: Banknote, tone: "verified", direction: "in" },
    // A limit or stop buy holds its cash inside the account until it fills or is cancelled.
    COMPROMISO_ORDEN: { label: t("account.ledger.held_order"), icon: Lock, tone: "info", direction: "internal" },
    LIBERACION_ORDEN: { label: t("account.ledger.released"), icon: Unlock, tone: "info", direction: "internal" },
    // The peso side of a currency conversion; the dollars are in the vault's USD balance.
    COMPRA_DIVISAS: { label: t("account.ledger.to_usd"), icon: DollarSign, tone: "accent", direction: "out" },
    VENTA_DIVISAS: { label: t("account.ledger.from_usd"), icon: DollarSign, tone: "verified", direction: "in" },
    // The peso side of a gold purchase or sale; the gold is in the vault's allocated gold.
    COMPRA_ORO: { label: t("account.ledger.gold_buy"), icon: Coins, tone: "accent", direction: "out" },
    VENTA_ORO: { label: t("account.ledger.gold_sale"), icon: Coins, tone: "verified", direction: "in" },
  };
  // A kind this build does not know yet: a plain movement, never a broken feed.
  return (
    map[tx.tipo] ?? {
      label: t("account.ledger.movement"),
      icon: ArrowLeftRight,
      tone: "neutral",
      direction: tx.cuenta_destino_id !== null && tx.cuenta_destino_id === accountId ? "in" : "out",
    }
  );
}

const TRACK_LINK =
  "inline-flex h-6 items-center gap-1 border border-synthetic-yellow/40 px-1.5 text-[10px] font-semibold tracking-[0.14em] text-synthetic-yellow uppercase transition-colors hover:bg-synthetic-yellow hover:text-black focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none";

/**
 * Your entries in the vault's append-only, SHA-256-chained IFPE ledger. A SPEI
 * movement (a deposit, a withdrawal, the refund of one that came back) links
 * to its transfer on the Transfers page: its settlement steps, tracking key
 * and Banxico CEP.
 */
export function LedgerFeed({
  movements,
  accountId,
  loading,
  hasMore,
  loadingMore,
  onLoadMore,
}: {
  movements: TransaccionIfpe[];
  accountId: string | null;
  loading: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);

  return (
    <Card aria-labelledby="ledger-title">
      <CardHeader
        icon={<ScrollText className="size-4.5" aria-hidden />}
        eyebrow={t("account.ledger.eyebrow")}
        title={<span id="ledger-title">{t("account.ledger.title")}</span>}
        action={
          <Badge tone="neutral" icon={<Link2 className="size-3" aria-hidden />}>
            {t("account.ledger.chained_append_only")}
          </Badge>
        }
      />
      {loading && movements.length === 0 ? (
        <div className="space-y-2 p-5" aria-busy="true">
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-8 w-full" />
          ))}
        </div>
      ) : movements.length === 0 ? (
        <p className="p-8 text-center text-sm text-muted">{t("account.ledger.empty")}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] border-collapse text-left text-[13px]">
            <thead>
              <tr className="border-b border-border bg-surface-2/60 text-[11px] tracking-wide text-muted uppercase">
                <th scope="col" className="w-8 py-2 pl-5" aria-label={t("account.ledger.details")} />
                <th scope="col" className="py-2 pr-3 font-medium">{t("account.ledger.seq")}</th>
                <th scope="col" className="py-2 pr-3 font-medium">{t("account.ledger.time")}</th>
                <th scope="col" className="py-2 pr-3 font-medium">{t("account.ledger.type")}</th>
                <th scope="col" className="py-2 pr-3 font-medium">{t("account.ledger.description")}</th>
                <th scope="col" className="py-2 pr-3 text-right font-medium">{t("account.ledger.amount")}</th>
                <th scope="col" className="py-2 pr-5 font-medium">tx_hash</th>
              </tr>
            </thead>
            <tbody>
              {movements.map((tx) => {
                const kind = describe(tx, accountId);
                const Icon = kind.icon;
                const open = expanded === tx.id;
                return (
                  <Fragment key={tx.id}>
                    <tr
                      className={cx(
                        "cursor-pointer border-b border-border/70 transition hover:bg-surface-2/60",
                        open && "bg-surface-2/60",
                      )}
                      onClick={() => setExpanded(open ? null : tx.id)}
                    >
                      <td className="py-2 pl-5">
                        <button
                          type="button"
                          className="rounded p-0.5 text-muted hover:text-ink focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                          aria-expanded={open}
                          aria-label={t(open ? "account.ledger.hide" : "account.ledger.show", { seq: tx.secuencia })}
                          onClick={(e) => {
                            e.stopPropagation();
                            setExpanded(open ? null : tx.id);
                          }}
                        >
                          <ChevronRight className={cx("size-3.5 transition", open && "rotate-90")} aria-hidden />
                        </button>
                      </td>
                      <td className="py-2 pr-3 font-mono text-xs text-muted">#{tx.secuencia}</td>
                      <td className="py-2 pr-3 whitespace-nowrap text-ink-2">
                        <Time at={tx.creado_en} />
                      </td>
                      <td className="py-2 pr-3">
                        <span className="inline-flex items-center gap-2">
                          <Badge tone={kind.tone} icon={<Icon className="size-3" aria-hidden />}>
                            {kind.label}
                          </Badge>
                          {isSpeiMovement(tx) ? (
                            <Link
                              href={transfersPath({ transfer: tx.id })}
                              onClick={(e) => e.stopPropagation()}
                              className={TRACK_LINK}
                              aria-label={t("account.ledger.track_aria", { seq: tx.secuencia })}
                              data-testid="ledger-track"
                            >
                              <FileSearch className="size-3" aria-hidden />
                              {t("account.ledger.track")}
                            </Link>
                          ) : null}
                        </span>
                      </td>
                      <td className="max-w-[260px] truncate py-2 pr-3 text-ink-2" title={tx.concepto ?? undefined}>
                        {tx.concepto ?? <span className="text-muted">—</span>}
                      </td>
                      <td
                        className={cx(
                          "py-2 pr-3 text-right font-semibold whitespace-nowrap",
                          kind.direction === "in" && "text-verified",
                          kind.direction === "internal" && "text-muted",
                        )}
                      >
                        <Money
                          value={tx.monto}
                          sign={kind.direction === "in" ? "+" : kind.direction === "out" ? "-" : undefined}
                        />
                      </td>
                      <td className="py-2 pr-5" onClick={(e) => e.stopPropagation()}>
                        <HashText value={tx.tx_hash} head={10} tail={6} label={t("account.ledger.transaction_hash")} />
                      </td>
                    </tr>
                    {open ? (
                      <tr className="border-b border-border bg-surface-2/40">
                        <td />
                        <td colSpan={6} className="py-3 pr-5">
                          <MovementDetails tx={tx} />
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {hasMore ? (
        <div className="border-t border-border p-3 text-center">
          <Button variant="ghost" size="sm" onClick={onLoadMore} loading={loadingMore}>
            {t("account.ledger.older")}
          </Button>
        </div>
      ) : null}
      <ActivityLink testId="ledger-activity" />
    </Card>
  );
}

function MovementDetails({ tx }: { tx: TransaccionIfpe }) {
  const rows: [string, React.ReactNode][] = [];
  if (isSpeiMovement(tx)) {
    rows.push([
      t("account.ledger.spei_transfer"),
      <Link
        key="t"
        href={transfersPath({ transfer: tx.id })}
        className="font-semibold text-synthetic-yellow underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
        data-testid="ledger-track-details"
      >
        {t("account.ledger.inspect")}
      </Link>,
    ]);
  }
  rows.push(
    [t("account.ledger.id"), <span key="id" className="font-mono">{tx.id}</span>],
    ["tx_hash", <HashText key="h" value={tx.tx_hash} head={32} tail={32} label={t("account.ledger.transaction_hash")} />],
    [t("account.ledger.previous_label"), <HashText key="p" value={tx.hash_anterior} head={32} tail={32} label={t("account.ledger.previous_hash")} />],
  );
  if (tx.referencia_externa) rows.push([t("account.ledger.external"), <span key="r" className="font-mono">{tx.referencia_externa}</span>]);
  if (tx.ref_movimiento_espejo)
    rows.push([t("account.ledger.mirror"), <span key="m" className="font-mono">{tx.ref_movimiento_espejo}</span>]);
  if (tx.reserva_id) rows.push([t("account.ledger.custody_moved"), <span key="c" className="font-mono">{tx.reserva_id}</span>]);
  return (
    <dl className="grid gap-x-6 gap-y-1.5 text-xs sm:grid-cols-[max-content_1fr]">
      {rows.map(([label, value]) => (
        <Fragment key={label}>
          <dt className="text-muted">{label}</dt>
          <dd className="min-w-0 break-all text-ink-2">{value}</dd>
        </Fragment>
      ))}
      <dt className="text-muted">{t("account.ledger.integrity")}</dt>
      <dd className="text-ink-2">
        {t("account.ledger.integrity_text")}
      </dd>
    </dl>
  );
}
