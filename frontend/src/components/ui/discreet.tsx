"use client";

import { Eye, EyeOff } from "lucide-react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { formatMoney } from "@/lib/decimal";
import { formatGrams, formatMg } from "@/lib/gold";
import { t } from "@/lib/i18n";

/*
 * Discreet mode: the client's peso and gram balances are masked while others
 * can see the screen. It lives in this tab's sessionStorage, so it survives a
 * reload and is forgotten when the tab closes. Only balances: an amount being
 * typed, confirmed or listed as a movement stays in view.
 */

/** Five dots for every figure, whatever its size: the mask says nothing about magnitude. */
export const HIDDEN = "•••••";
export const HIDDEN_MONEY = `$ ${HIDDEN}`;
export const HIDDEN_WEIGHT = `${HIDDEN} g`;

export const useDiscreetStore = create<{ discreet: boolean; toggle: () => void }>()(
  persist((set) => ({ discreet: false, toggle: () => set((s) => ({ discreet: !s.discreet })) }), {
    name: "synthetic-capital.discreet",
    storage: createJSONStorage(() => sessionStorage),
  }),
);

/** The balance formatters, masked while discreet mode is on. */
export function useBalanceText() {
  const hidden = useDiscreetStore((s) => s.discreet);
  return {
    hidden,
    money: (value: string | bigint) => (hidden ? HIDDEN_MONEY : formatMoney(value)),
    grams: (mg: string) => (hidden ? HIDDEN_WEIGHT : formatGrams(mg)),
    mg: (mg: string) => (hidden ? `${HIDDEN} mg` : formatMg(mg)),
  };
}

export function DiscreetToggle() {
  const discreet = useDiscreetStore((s) => s.discreet);
  const toggle = useDiscreetStore((s) => s.toggle);
  const Icon = discreet ? EyeOff : Eye;
  return (
    <button
      type="button"
      onClick={toggle}
      aria-pressed={discreet}
      className="inline-flex size-8 shrink-0 items-center justify-center border border-control text-ink hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-action focus-visible:outline-none aria-pressed:bg-ink aria-pressed:text-bg"
      aria-label={t("shell.discreet")}
      title={t("shell.discreet")}
      data-testid="discreet-toggle"
    >
      <Icon className="size-4" aria-hidden />
    </button>
  );
}
