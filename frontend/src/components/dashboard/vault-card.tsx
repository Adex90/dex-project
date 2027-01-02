"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Check, Copy, Plus, ShieldAlert, ShieldCheck, X } from "lucide-react";

import { KycLockNote, MovementErrorAlert, kycBlockCode } from "@/components/dashboard/kyc-status";
import { WithdrawAction } from "@/components/wealth/withdraw-section";
import { HIDDEN_MONEY, useBalanceText } from "@/components/ui/discreet";
import { Changing, HashText, Money } from "@/components/ui/data";
import { Alert, Badge, Button, Card, CardHeader, Input, Skeleton, Stat } from "@/components/ui/primitives";
import { ApiError } from "@/lib/api/client";
import { api, newIdempotencyKey } from "@/lib/api/endpoints";
import type { CuentaIfpe, EstadoReservaVista } from "@/lib/api/types";
import { HOLD_COPY } from "@/lib/aml";
import { writeToClipboard } from "@/lib/clipboard";
import { addUnits, compareAmounts, formatMoney, isZero, parseAmountInput } from "@/lib/decimal";
import { t } from "@/lib/i18n";

function formatClabe(clabe: string): string {
  return `${clabe.slice(0, 3)} ${clabe.slice(3, 6)} ${clabe.slice(6, 17)} ${clabe.slice(17)}`;
}

function CopyClabe({ clabe }: { clabe: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <>
      <button
        type="button"
        onClick={() => void writeToClipboard(clabe).then(setCopied)}
        aria-label={t("dashboard.spei.copy")}
        data-testid="vault-clabe-copy"
        className="grid size-9 shrink-0 place-items-center border border-control text-ink-2 hover:bg-surface-2 hover:text-ink focus-visible:ring-2 focus-visible:ring-action focus-visible:outline-none"
      >
        {copied ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}
      </button>
      <span className="sr-only" role="status">
        {copied ? t("dashboard.spei.copied_sr") : ""}
      </span>
    </>
  );
}

/** IFPE sight vault: 100% liquid, 100% backed, never lent. */
export function VaultCard({
  account,
  reserve,
  token,
  kycLocked = false,
  onChanged,
  onWithdraw,
}: {
  account: CuentaIfpe | null;
  reserve: EstadoReservaVista | null;
  token: string;
  /** Identity not verified yet: deposits are refused by the vault (and its database). */
  kycLocked?: boolean;
  onChanged: () => Promise<void>;
  /** Opens the withdrawal drawer; absent when another section offers it. */
  onWithdraw?: () => void;
}) {
  const { hidden, money } = useBalanceText();
  const backed = reserve?.reserva_100 ?? false;
  const held = account ? addUnits(account.saldo_disponible, account.saldo_bloqueado, account.saldo_comprometido ?? "0") : "0";
  // The demo's self-service deposit exists only on a demo server; anywhere else there is no button at all.
  const demo = reserve?.modo_demo === true;

  return (
    <Card className="flex flex-col" aria-labelledby="vault-title">
      <CardHeader
        title={
          <span id="vault-title">
            <span className="block text-[11px] font-semibold tracking-[0.12em] text-muted uppercase">{t("account.vault.eyebrow")}</span>{" "}
            {t("account.vault.title")}
          </span>
        }
        action={
          reserve ? (
            backed ? (
              <Badge tone="verified" icon={<ShieldCheck className="size-3" aria-hidden />}>
                {/* Short label on phones: the full one does not fit next to the title. */}
                <span className="sm:hidden">{t("account.vault.backed_short")}</span>
                <span className="hidden sm:inline">{t("account.vault.backed")}</span>
              </Badge>
            ) : (
              <Badge tone="danger" icon={<ShieldAlert className="size-3" aria-hidden />}>
                {t("account.vault.mismatch")}
              </Badge>
            )
          ) : null
        }
      />
      <div className="flex flex-1 flex-col gap-5 p-5">
        {account ? (
          <>
            <div>
              <p className="text-xs text-muted">{t("account.vault.available")}</p>
              {/* One figure: what can be spent or withdrawn now. */}
              <p className="mt-1 text-3xl font-semibold tracking-tight sm:text-4xl" data-testid="vault-available">
                <span data-testid="withdraw-available">
                  <Changing inline>
                    {hidden ? HIDDEN_MONEY : <Money value={account.saldo_disponible} currencyClassName="text-base" />}
                  </Changing>
                </span>
              </p>
              {/* Everything of theirs in custody: said only when it is more than what is available. */}
              {compareAmounts(held, account.saldo_disponible) !== 0 ? (
                <p className="mt-1 text-xs text-muted tabular-nums">
                  {t("account.vault.held")}: {money(held)} MXN
                </p>
              ) : null}
              {account.saldo_comprometido && !isZero(account.saldo_comprometido) ? (
                <p className="mt-1 text-xs text-muted" data-testid="vault-held-for-orders">
                  {t("account.vault.held_orders", { amount: money(account.saldo_comprometido) })}
                </p>
              ) : null}
              {/* Neutral wording: a hold must never disclose why it exists (no tipping off). */}
              {!isZero(account.saldo_bloqueado) ? (
                <p className="mt-1 text-xs text-warning">
                  {money(account.saldo_bloqueado)} MXN {HOLD_COPY}
                </p>
              ) : null}
            </div>
            <div className="flex flex-wrap items-start gap-3">
              {onWithdraw ? <WithdrawAction onWithdraw={onWithdraw} locked={kycLocked} /> : null}
              {demo ? kycLocked ? <LockedDeposit /> : <DemoDeposit token={token} onDone={onChanged} /> : null}
            </div>
            <div className="border-t border-rule pt-4">
              <Stat
                label={t("account.vault.clabe")}
                value={
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[13px]">{formatClabe(account.clabe)}</span>
                    <CopyClabe clabe={account.clabe} />
                  </span>
                }
                hint={kycLocked ? t("account.vault.returned") : undefined}
              />
            </div>
            {/* Only the disclosed legal freeze (CONGELADA) shows here: the preventive restriction arrives as ACTIVA. */}
            {account.estado !== "ACTIVA" ? (
              <Alert tone="warning" title={t("account.vault.state", { state: account.estado.toLowerCase() })}>
                {t("account.vault.outgoing")}
              </Alert>
            ) : null}
          </>
        ) : (
          <div className="space-y-3" aria-busy="true">
            <Skeleton className="h-10 w-2/3" />
            <Skeleton className="h-16 w-full" />
          </div>
        )}

        {reserve ? (
          <div className="mt-auto space-y-1.5 border-t border-border pt-4 text-xs text-muted">
            <p className="flex justify-between gap-2">
              <span>{t("account.vault.clients")}</span>
              <span className="font-medium text-ink-2 tabular-nums">{formatMoney(reserve.pasivo_clientes)}</span>
            </p>
            <p className="flex justify-between gap-2">
              <span>{t("account.vault.custody_cash")}{reserve.custodia[0] ? ` · ${reserve.custodia[0].institucion}` : ""}</span>
              <span className="font-medium text-ink-2 tabular-nums">{formatMoney(reserve.activo_reserva)}</span>
            </p>
            <p className="flex items-center justify-between gap-2">
              <span>{t("account.vault.height", { n: reserve.ledger.ultima_secuencia })}</span>
              <HashText value={reserve.ledger.ultimo_hash} head={8} tail={6} label={t("account.vault.head_hash")} className="text-[11px]" />
            </p>
          </div>
        ) : null}
      </div>
    </Card>
  );
}

/**
 * The deposit control while the identity is not verified: visibly disabled
 * but still focusable (aria-disabled), so the reason can be read.
 */
function LockedDeposit() {
  return (
    <div className="space-y-1.5">
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="cursor-not-allowed opacity-50 hover:bg-surface"
        aria-disabled="true"
        aria-describedby="deposit-locked-note"
        data-testid="deposit-locked"
      >
        <Plus className="size-3.5" aria-hidden /> {t("account.vault.add")}
      </Button>
      <KycLockNote id="deposit-locked-note">{t("account.vault.unlock")}</KycLockNote>
    </div>
  );
}

/** Simulated SPEI deposit. Only works when the backend runs with MODO_DEMO=true. */
function DemoDeposit({ token, onDone }: { token: string; onDone: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [key, setKey] = useState(newIdempotencyKey);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = parseAmountInput(amount);
    if (!parsed.ok) {
      setError(new Error(parsed.error));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.simulatedDeposit(token, parsed.value, key);
      setAmount("");
      setKey(newIdempotencyKey());
      setOpen(false);
      await onDone();
    } catch (e) {
      setError(
        e instanceof ApiError && e.status === 404
          ? new Error(
              t("account.vault.disabled"),
            )
          : e instanceof Error
            ? e
            : new Error(String(e)),
      );
      // The status changed behind our back (e.g. verification revoked): refresh it so the KYC banner shows.
      if (kycBlockCode(e)) void onDone();
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <Button variant="secondary" size="sm" className="self-start" onClick={() => setOpen(true)}>
        <Plus className="size-3.5" aria-hidden /> {t("account.vault.add")}
      </Button>
    );
  }
  return (
    <form onSubmit={submit} className="space-y-2 border border-dashed border-border-strong p-3">
      <div className="flex items-center justify-between">
        <label htmlFor="demo-amount" className="text-xs font-medium text-ink-2">
          {t("account.vault.simulated")}
        </label>
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="p-0.5 text-muted hover:text-ink"
          aria-label={t("account.vault.close")}
        >
          <X className="size-4" aria-hidden />
        </button>
      </div>
      <div className="flex gap-2">
        <Input
          id="demo-amount"
          inputMode="decimal"
          placeholder="10,000.00"
          value={amount}
          onChange={(e) => {
            setAmount(e.target.value);
            setKey(newIdempotencyKey());
          }}
        />
        <Button type="submit" loading={busy}>
          {t("account.vault.deposit")}
        </Button>
      </div>
      <p className="text-[11px] text-muted">{t("account.vault.rises")}</p>
      {error ? <MovementErrorAlert error={error} /> : null}
    </form>
  );
}
