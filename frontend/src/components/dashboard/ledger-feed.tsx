"use client";

import { Fragment, useMemo, useState } from "react";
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
import { DataTable, Flow, HashText, type Column } from "@/components/ui/data";
import { Badge, Button, CardHeader, cx, type Tone } from "@/components/ui/primitives";
import type { TipoTxIfpe, TransaccionIfpe } from "@/lib/api/types";
import { CLIENT_HOLD_LABELS } from "@/lib/aml";
import { addUnits, formatMoney } from "@/lib/decimal";
import { balancesAfter } from "@/lib/portfolio";
import { formatMexicoCity, MEXICO_CITY_LABEL, utcTitle } from "@/lib/time";
import { isSpeiMovement, transfersPath } from "@/lib/transfers";
import { useDashboardStore } from "@/store/dashboard";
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
  const account = useDashboardStore((s) => s.summary?.boveda ?? null);
  // All the account's cash (available, on hold and held for orders), as of the refresh that brought the movements.
  const balances = useMemo(() => {
    if (!account || account.id !== accountId) return new Map<string, string>();
    const cash = addUnits(account.saldo_disponible, account.saldo_bloqueado, account.saldo_comprometido ?? "0");
    return balancesAfter(movements, account.id, cash);
  }, [account, accountId, movements]);
  const toggle = (tx: TransaccionIfpe) => setExpanded((open) => (open === tx.id ? null : tx.id));
  const money = (tx: TransaccionIfpe, direction: "in" | "out") =>
    describe(tx, accountId).direction === direction ? <Flow value={tx.monto} direction={direction} /> : null;

  const columns: Column<TransaccionIfpe>[] = [
    {
      key: "date",
      header: t("account.ledger.date"),
      width: "8.5rem",
      cell: (tx) => (
        <span className="flex items-center gap-1">
          <button
            type="button"
            className="shrink-0 p-0.5 text-muted hover:text-ink focus-visible:ring-2 focus-visible:ring-action focus-visible:outline-none max-sm:hidden"
            aria-expanded={expanded === tx.id}
            aria-label={t(expanded === tx.id ? "account.ledger.hide" : "account.ledger.show", { seq: tx.secuencia })}
            onClick={() => toggle(tx)}
          >
            <ChevronRight className={cx("size-3.5", expanded === tx.id && "rotate-90")} aria-hidden />
          </button>
          <time dateTime={tx.creado_en} title={utcTitle(tx.creado_en)} className="tabular-nums">
            <span className="block max-sm:inline">{formatMexicoCity(tx.creado_en, "date")}</span>
            <span className="block text-xs text-muted max-sm:ml-1 max-sm:inline">
              {formatMexicoCity(tx.creado_en, "clock")} {MEXICO_CITY_LABEL}
            </span>
          </time>
        </span>
      ),
    },
    {
      key: "concept",
      header: t("account.ledger.concept"),
      stack: "primary",
      cell: (tx) => {
        const kind = describe(tx, accountId);
        const Icon = kind.icon;
        return (
          <span className="block min-w-0">
            <Badge tone={kind.tone} icon={<Icon className="size-3" aria-hidden />}>
              {kind.label}
            </Badge>
            {/* In full: the description is the record, never cut. */}
            {tx.concepto ? <span className="mt-0.5 block text-xs break-words whitespace-normal text-ink-2">{tx.concepto}</span> : null}
            {kind.direction === "internal" ? (
              <span className="mt-0.5 block text-xs whitespace-normal text-muted tabular-nums">
                {t("account.ledger.internal_amount", { amount: formatMoney(tx.monto) })}
              </span>
            ) : null}
          </span>
        );
      },
    },
    {
      key: "reference",
      header: t("account.ledger.reference"),
      width: "11.5rem",
      cell: (tx) => (
        <span className="block font-mono text-xs">
          <span className="text-muted">#{tx.secuencia}</span>
          <span className="max-sm:hidden">
            {" "}
            <HashText value={tx.tx_hash} head={8} tail={4} label={t("account.ledger.transaction_hash")} />
            {isSpeiMovement(tx) ? (
              <span className="mt-0.5 block">
                <Link
                  href={transfersPath({ transfer: tx.id })}
                  className={TRACK_LINK}
                  aria-label={t("account.ledger.track_aria", { seq: tx.secuencia })}
                  data-testid="ledger-track"
                >
                  <FileSearch className="size-3" aria-hidden />
                  {t("account.ledger.track")}
                </Link>
              </span>
            ) : null}
          </span>
        </span>
      ),
    },
    { key: "debit", header: t("account.ledger.debit"), unit: "MXN", width: "8.5rem", numeric: true, stack: "amount", cell: (tx) => money(tx, "out") },
    { key: "credit", header: t("account.ledger.credit"), unit: "MXN", width: "8.5rem", numeric: true, stack: "amount", cell: (tx) => money(tx, "in") },
    {
      key: "balance",
      header: t("account.ledger.balance"),
      unit: "MXN",
      width: "8.5rem",
      numeric: true,
      cell: (tx) => {
        const balance = balances.get(tx.id);
        return balance === undefined ? null : (
          <span className="tabular-nums">
            <span className="sm:hidden">{t("account.ledger.balance")} </span>
            {formatMoney(balance)}
          </span>
        );
      },
      text: (tx) => balances.get(tx.id),
    },
  ];

  return (
    <section aria-labelledby="ledger-title" className="bg-surface">
      <CardHeader
        icon={<ScrollText className="size-4.5" aria-hidden />}
        eyebrow={t("account.ledger.eyebrow")}
        title={<span id="ledger-title">{t("account.ledger.title")}</span>}
      />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-xs text-muted">
        <Badge tone="neutral" icon={<Link2 className="size-3" aria-hidden />}>
          {t("account.ledger.chained_append_only")}
        </Badge>
        <p data-testid="ledger-immutable">{t("account.ledger.immutable")}</p>
      </div>
      <DataTable
        caption={t("account.ledger.title")}
        columns={columns}
        rows={loading && movements.length === 0 ? null : movements}
        rowKey={(tx) => tx.id}
        onRowClick={toggle}
        detail={(tx) => (expanded === tx.id ? <MovementDetails tx={tx} /> : null)}
        fits="xl"
        minWidth="60rem"
        placeholders={4}
        empty={<p className="p-8 text-center text-sm text-muted">{t("account.ledger.empty")}</p>}
      />
      {hasMore ? (
        <div className="border-t border-rule p-3 text-center">
          <Button variant="ghost" size="sm" onClick={onLoadMore} loading={loadingMore}>
            {t("account.ledger.older")}
          </Button>
        </div>
      ) : null}
      <ActivityLink testId="ledger-activity" />
    </section>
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
