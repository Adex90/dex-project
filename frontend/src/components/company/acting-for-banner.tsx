"use client";

import { useEffect, useState } from "react";
import { Building2 } from "lucide-react";

import { RoleBadge } from "@/components/company/treasury";
import { Button } from "@/components/ui/primitives";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { VistaActuacion } from "@/lib/api/types";
import { stopActingFor, type ActingFor } from "@/lib/acting-for";
import { ROLE_RESTRICTIONS, TREASURY_PATH } from "@/lib/company";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/*
 * Shown on every dashboard page while this tab acts for a company
 * (lib/acting-for.ts): whose vault this is, the person's role and what it
 * allows, a payments operator's limits and what is left today, and the way
 * back to their own vault. A role revoked meanwhile shows here at once.
 *
 * A backend that does not know the route (404: one older than migration 0037,
 * after a rollback) would ignore X-Empresa-Id and act on the person's own
 * vault: the tab stops acting for the company at once.
 */
export function ActingForBanner({ token, acting }: { token: string; acting: ActingFor }) {
  const [view, setView] = useState<VistaActuacion | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    api
      .companyActing(token, controller.signal)
      .then((v) => {
        setView(v);
        setError(null);
      })
      .catch((e: unknown) => {
        if (e instanceof DOMException && e.name === "AbortError") return;
        if (e instanceof ApiError && e.status === 404) {
          stopActingFor();
          window.location.assign(TREASURY_PATH);
          return;
        }
        setError(e instanceof ApiError && e.code === "ROL_EMPRESA_INSUFICIENTE"
          ? t("ui.your_role_in_this_company_is")
          : describeError(e));
      });
    return () => controller.abort();
  }, [token]);

  const stop = () => {
    stopActingFor();
    window.location.assign(TREASURY_PATH);
  };

  return (
    <div
      role="status"
      className="border border-synthetic-yellow bg-synthetic-yellow/10 px-4 py-3 text-sm"
      data-testid="acting-for-banner"
      data-role={view?.rol ?? ""}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <Building2 className="mt-0.5 size-4 shrink-0 text-synthetic-yellow" aria-hidden />
          <div className="min-w-0 space-y-0.5">
            <p className="font-semibold text-ink">
              {tx("ui.acting_for", { value: view?.empresa.razon_social ?? acting.companyName })}
            </p>
            {view ? <p className="text-xs text-ink-2">{ROLE_RESTRICTIONS[view.rol]}</p> : null}
            {view?.limite_operacion && view.limite_diario ? (
              <p className="text-xs text-ink-2 tabular-nums" data-testid="acting-for-limits">
                {tx("ui.up_to_mxn_per_operation_mxn", { limite_operacion: view.limite_operacion, value: view.disponible_hoy ?? "0.00", limite_diario: view.limite_diario })}
              </p>
            ) : null}
            {error ? <p className="text-xs text-danger">{error}</p> : null}
          </div>
        </div>
        <div className="flex items-center gap-2">
          {view ? <RoleBadge rol={view.rol} /> : null}
          <Button type="button" size="sm" variant="secondary" onClick={stop} data-testid="acting-for-stop">
            {t("ui.back_to_my_own_vault")}
          </Button>
        </div>
      </div>
    </div>
  );
}
