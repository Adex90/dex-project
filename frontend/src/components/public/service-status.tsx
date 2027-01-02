"use client";

import { useEffect, useState } from "react";

import { Button, cx } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import { t } from "@/lib/i18n";
import { formatMexicoCity } from "@/lib/time";

type State = "checking" | "up" | "down" | "published" | "pending" | "unmonitored";

interface Row {
  id: string;
  name: string;
  state: State;
  detail: string;
}

const LABEL: Record<State, string> = {
  checking: t("public.status.checking"),
  up: t("public.status.up"),
  down: t("public.status.down"),
  published: t("public.status.published"),
  pending: t("public.status.pending"),
  unmonitored: t("public.status.unmonitored"),
};

/** Only what answered is marked so: a service nothing here checks says just that. */
const TONE: Record<State, string> = {
  checking: "text-muted",
  up: "text-verified",
  down: "text-danger",
  published: "text-verified",
  pending: "text-warning",
  unmonitored: "text-muted",
};

export function ServiceStatus() {
  const [api_, setApi] = useState<{ state: State; detail: string }>({ state: "checking", detail: "" });
  const [cuts, setCuts] = useState<{ state: State; detail: string }>({ state: "checking", detail: "" });
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all([
      api.health(signal).then(
        (ok) => setApi({ state: ok ? "up" : "down", detail: t(ok ? "public.status.api_up_detail" : "public.status.api_down_detail") }),
        () => !signal.aborted && setApi({ state: "down", detail: t("public.status.api_down_detail") }),
      ),
      api.cuts(1, signal).then(
        ([cut]) =>
          setCuts(
            cut
              ? { state: "published", detail: t("public.status.last_cut", { time: formatMexicoCity(cut.creado_en, "datetime") }) }
              : { state: "pending", detail: t("public.status.no_cut") },
          ),
        () => !signal.aborted && setCuts({ state: "down", detail: t("public.status.api_down_detail") }),
      ),
    ]).then(() => !signal.aborted && setCheckedAt(Date.now()));
    return () => controller.abort();
  }, [attempt]);

  const unmonitored = { state: "unmonitored" as const, detail: t("public.status.unmonitored_detail") };
  const rows: Row[] = [
    { id: "api", name: t("public.status.api"), ...api_ },
    { id: "cuts", name: t("public.status.cuts"), ...cuts },
    { id: "spei", name: t("public.status.spei"), ...unmonitored },
    { id: "oracle", name: t("public.status.oracle"), ...unmonitored },
  ];
  return (
    <div className="max-w-2xl space-y-4">
      <ul className="divide-y divide-rule border-y border-rule">
        {rows.map((row) => (
          <li key={row.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-4" data-testid="status-row" data-service={row.id} data-state={row.state}>
            <h2 className="text-base font-semibold text-ink">{row.name}</h2>
            <p className={cx("text-sm font-semibold", TONE[row.state])}>{LABEL[row.state]}</p>
            <p className="w-full text-sm text-ink-2">{row.detail}</p>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-muted tabular-nums" role="status">
          {checkedAt === null ? null : t("public.status.checked_at", { time: formatMexicoCity(checkedAt, "exact") })}
        </p>
        <Button variant="secondary" size="sm" onClick={() => setAttempt((n) => n + 1)}>
          {t("public.status.again")}
        </Button>
      </div>
    </div>
  );
}
