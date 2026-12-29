"use client";

import { useApp } from "@/components/AppState";
import { useSettings } from "@/components/settings/Settings";
import { IconWallet } from "@/components/ui/icons";
import { Card, CardHeader, Loading, Notice, Skeleton, TokenIcon } from "@/components/ui/primitives";
import { TxNote } from "@/components/ui/TxNote";
import { useWalletModal } from "@/components/wallet/WalletModal";
import type { TestToken } from "@/hooks/useFaucets";
import { pays, waitText } from "@/lib/faucet";
import { fmt } from "@/lib/format";

function TokenRow({ token, now }: { token: TestToken; now: number }) {
  const { ready, faucets } = useApp();
  const { t } = useSettings();
  const state = pays(token, now);
  const label = t("tokens.get", { amount: fmt(token.amount), sym: token.symbol });
  return (
    <li className="card-inset flex items-center justify-between gap-3">
      <span className="flex min-w-0 items-center gap-3">
        <TokenIcon symbol={token.symbol} size={28} />
        <span className="min-w-0">
          <span className="block font-semibold">{token.symbol}</span>
          <span className="num block text-xs text-haze">{t("fair.balance", { amount: fmt(token.balance) })}</span>
        </span>
      </span>
      <button
        type="button"
        className="btn-secondary shrink-0 !px-3.5"
        disabled={!ready || state !== "yes" || faucets.tx.kind === "pending"}
        onClick={() => void faucets.take(token.address, label)}
      >
        {state === "yes" ? label : state === "empty" ? t("tokens.empty") : t("tokens.again", { time: waitText(state.inSeconds) })}
      </button>
    </li>
  );
}

/**
 * The testnet's tokens, from their own contracts to the connected wallet. Nothing of it exists in a build for a chain that
 * is not a testnet (hooks/useFaucets.ts).
 */
export function TestTokensCard({ className = "" }: { className?: string }) {
  const { wallet, faucets } = useApp();
  const { t } = useSettings();
  const { openWallet } = useWalletModal();
  if (!faucets.configured) return null;
  const s = faucets.state;

  return (
    <Card className={className} aria-labelledby="tokens-title" id="test-tokens">
      <CardHeader icon={<IconWallet />} title={<span id="tokens-title">{t("tokens.title")}</span>} subtitle={t("tokens.subtitle")} />
      {!wallet.account ? (
        <div className="card-inset flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-0 flex-1 basis-60 text-sm text-lavender">{t("tokens.connect")}</p>
          <button type="button" className="btn-secondary" onClick={openWallet}>
            <IconWallet className="h-5 w-5" />
            {t("header.connect")}
          </button>
        </div>
      ) : s ? (
        <ul className="space-y-3">
          {s.tokens.map((token) => (
            <TokenRow key={token.symbol} token={token} now={s.now} />
          ))}
        </ul>
      ) : faucets.error ? (
        <Notice tone="err">{faucets.error}</Notice>
      ) : (
        <Loading label={t("tokens.loading")} className="space-y-3">
          <Skeleton className="h-[4.5rem] w-full" />
          <Skeleton className="h-[4.5rem] w-full" />
        </Loading>
      )}
      <TxNote tx={faucets.tx} className="mt-3" />
    </Card>
  );
}
