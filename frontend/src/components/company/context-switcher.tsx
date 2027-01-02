"use client";

import { useEffect, useState } from "react";

import { api } from "@/lib/api/endpoints";
import type { PapelPropio } from "@/lib/api/types";
import { startActingFor, stopActingFor, type ActingFor } from "@/lib/acting-for";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";
import { cx } from "@/components/ui/primitives";

/*
 * Whose vault this tab is using, for an individual with an active role in a
 * company: their own (persona física) or the company's (lib/acting-for.ts).
 * Always in view on the dashboard, so the two are never confused; switching
 * reloads it so every store reads the other vault from scratch.
 *
 * While acting, only that company is offered: the roles list is then the
 * company's, not the person's.
 */
export function ContextSwitcher({ token, personId, acting }: { token: string; personId: string; acting: ActingFor | null }) {
  const [roles, setRoles] = useState<PapelPropio[]>([]);

  useEffect(() => {
    if (acting) return;
    const controller = new AbortController();
    api.treasuryRoles(token, controller.signal).then(
      (view) => setRoles(view.papeles.filter((p) => p.estado === "ACTIVO")),
      // Optional here: the treasury page says why the roles could not be read.
      () => undefined,
    );
    return () => controller.abort();
  }, [token, acting]);

  const companies = acting
    ? [{ id: acting.companyId, name: acting.companyName }]
    : roles.map((p) => ({ id: p.empresa.cliente_id, name: p.empresa.razon_social }));
  if (companies.length === 0) return null;

  const own = () => {
    stopActingFor();
    window.location.assign("/dashboard");
  };
  const company = (id: string, name: string) => {
    startActingFor({ personId, companyId: id, companyName: name });
    window.location.assign("/dashboard");
  };
  const option = (pressed: boolean) =>
    cx(
      "min-h-11 min-w-0 px-4 py-2 text-left text-sm focus-visible:ring-2 focus-visible:ring-action focus-visible:outline-none",
      pressed ? "bg-ink font-semibold text-bg" : "bg-surface text-ink-2 hover:bg-surface-2",
    );

  return (
    <div role="group" aria-label={t("shell.context.label")} data-testid="context-switcher" data-print="hide" className="flex flex-col gap-px border border-control bg-rule sm:flex-row">
      <button type="button" aria-pressed={!acting} onClick={acting ? own : undefined} className={option(!acting)} data-testid="context-person">
        {t("shell.context.person")}
      </button>
      {companies.map((c) => {
        const pressed = acting?.companyId === c.id;
        return (
          <button
            key={c.id}
            type="button"
            aria-pressed={pressed}
            onClick={pressed ? undefined : () => company(c.id, c.name)}
            className={option(pressed)}
            data-testid="context-company"
          >
            {tx("shell.context.company", { name: <span className="break-words">{c.name}</span> })}
          </button>
        );
      })}
    </div>
  );
}
