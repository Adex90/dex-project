import { Lock, LockOpen } from "lucide-react";

import { t } from "@/lib/i18n";

/**
 * Four eyes as two keys: who turned the first one, and the second still to
 * turn. Two equal tiles, each with its lock and its words.
 */
export function DualKey({ first, yours = false }: { first: string; yours?: boolean }) {
  return (
    <div className="grid grid-cols-2 gap-px border border-rule bg-rule" data-testid="aml-dual-key">
      <Key title={t("aml.operator_a")} state="open" name={first} note={t("aml.first_signature")} />
      <Key title={t("aml.operator_b")} state="locked" name={yours ? t("aml.you_can_sign") : t("aml.awaiting_another_officer")} note={t("aml.second_signature")} />
    </div>
  );
}

function Key({ title, state, name, note }: { title: string; state: "open" | "locked"; name: string; note: string }) {
  const Icon = state === "open" ? LockOpen : Lock;
  return (
    <div className="min-w-0 bg-surface-2 px-3 py-2" data-state={state}>
      <p className="flex items-center gap-1.5 text-[11px] text-muted">
        <Icon className={state === "open" ? "size-3.5 text-verified" : "size-3.5"} aria-hidden />
        {title} · {note}
      </p>
      <p className="mt-0.5 text-xs font-semibold break-words text-ink">{name}</p>
    </div>
  );
}
