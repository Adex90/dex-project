"use client";

import { useSettings } from "@/components/settings/Settings";
import { CopyButton } from "@/components/ui/motion";
import { Addr, Notice } from "@/components/ui/primitives";
import type { TxStatus } from "@/hooks/useTx";

/** Under a card's button: what its transaction is doing (confirm in the wallet, confirmed with its hash, or why it failed). */
export function TxNote({ tx, className = "" }: { tx: TxStatus; className?: string }) {
  const { t } = useSettings();
  if (tx.kind === "pending") return <Notice tone="warn" className={className}>{t("common.confirmWallet", { label: tx.label })}</Notice>;
  if (tx.kind === "error") return <Notice tone="err" className={className}>{tx.message}</Notice>;
  if (tx.kind !== "done") return null;
  return (
    <Notice tone="ok" className={className}>
      <span className="inline-flex flex-wrap items-center gap-1.5">
        {t("common.txConfirmed", { label: tx.label })} · <Addr value={tx.hash} />
        <CopyButton value={tx.hash} label={t("common.copyTx")} iconOnly className="icon-btn h-6 w-6 text-zinc-400" />
      </span>
    </Notice>
  );
}
