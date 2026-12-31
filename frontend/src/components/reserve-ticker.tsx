"use client";

import { useEffect, useState } from "react";
import { ShieldAlert, ShieldCheck } from "lucide-react";

import { api } from "@/lib/api/endpoints";
import type { EstadoReservaVista } from "@/lib/api/types";
import { formatMoney } from "@/lib/decimal";
import { Skeleton } from "./ui/primitives";
import { t } from "@/lib/i18n";

/** Public, live view of the vault's reserve: liabilities vs. custody. */
export function ReserveTicker() {
  const [status, setStatus] = useState<EstadoReservaVista | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const load = () =>
      api
        .reserveStatus(controller.signal)
        .then((s) => {
          setStatus(s);
          setFailed(false);
        })
        .catch((e: unknown) => {
          if (!(e instanceof DOMException && e.name === "AbortError")) setFailed(true);
        });
    load();
    const id = setInterval(load, 20_000);
    return () => {
      controller.abort();
      clearInterval(id);
    };
  }, []);

  if (failed) {
    return <p className="text-sm text-muted">{t("shell.landing.ticker_unavailable")}</p>;
  }
  if (!status) return <div aria-busy="true"><Skeleton className="h-16 w-full max-w-xl" /></div>;

  const ok = status.reserva_100;
  return (
    <div className="grid w-full max-w-xl grid-cols-3 divide-x divide-border rounded-xl border border-border bg-surface text-left shadow-sm">
      <div className="p-4">
        <p className="text-[11px] tracking-wide text-muted uppercase">{t("shell.landing.client_deposits")}</p>
        <p className="mt-1 text-sm font-semibold tabular-nums">{formatMoney(status.pasivo_clientes)}</p>
      </div>
      <div className="p-4">
        <p className="text-[11px] tracking-wide text-muted uppercase">{t("shell.landing.cash_in_custody")}</p>
        <p className="mt-1 text-sm font-semibold tabular-nums">{formatMoney(status.activo_reserva)}</p>
      </div>
      <div className="p-4">
        <p className="text-[11px] tracking-wide text-muted uppercase">{t("shell.landing.reserve_ratio")}</p>
        <p className={`mt-1 inline-flex items-center gap-1 text-sm font-semibold ${ok ? "text-verified" : "text-danger"}`}>
          {ok ? <ShieldCheck className="size-4" aria-hidden /> : <ShieldAlert className="size-4" aria-hidden />}
          {ok ? "100%" : t("shell.landing.reserve_mismatch")}
        </p>
      </div>
    </div>
  );
}
