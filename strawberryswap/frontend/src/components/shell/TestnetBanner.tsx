"use client";

import Link from "next/link";
import { FAUCETS } from "@/hooks/useFaucets";
import { chain, config } from "@/lib/config";
import { useSettings } from "@/components/settings/Settings";
import { Tooltip } from "@/components/ui/motion";

/**
 * The trusted-bootstrap disclosure, at the top of every page of a testnet build (config.testnet). It cannot be
 * dismissed: whoever lands on any page sees, before anything else, that the price is only as honest as the operator's
 * endpoint and notary, that the verifiers' keys come from a single-party setup, and that the tokens have no value.
 * The same text stands on chain in TestnetDisclosure (linked when the build knows its address and an explorer). The other
 * link leads to the tokens (components/trade/TestTokensCard.tsx).
 */
export function TestnetBanner() {
  const { t } = useSettings();
  if (!config.testnet) return null;

  const disclosure = config.explorerUrl && config.disclosure ? `${config.explorerUrl}/address/${config.disclosure}#readContract` : undefined;
  const link = "focus-ring rounded font-semibold underline underline-offset-2 hover:text-ink";

  return (
    <aside aria-label={t("testnet.region")} data-testid="testnet-banner" className="border-b border-blush/25 bg-blush/[0.08] text-blush">
      <div className="mx-auto flex max-w-6xl gap-3 px-4 py-2.5 sm:px-6">
        {/* Phones: the header's badge, right below, says the same; the text gets the width. */}
        <span aria-hidden className="tag-blush mt-0.5 hidden shrink-0 select-none self-start uppercase tracking-wider sm:inline-flex">
          {t("testnet.badge")}
        </span>
        <div className="min-w-0 text-[13px] leading-snug sm:text-sm">
          <p className="font-semibold">{t("testnet.title", { chain: chain.name })}</p>
          <p className="mt-0.5 text-blush/90">
            {t("testnet.oracle")} {t("testnet.keys")} {t("testnet.tokens")}
          </p>
          {disclosure || FAUCETS.length > 0 ? (
            <p className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
              {FAUCETS.length > 0 ? (
                <Link href="/trade/#test-tokens" className={link}>
                  {t("testnet.getTokens")}
                </Link>
              ) : null}
              {disclosure ? (
                <a href={disclosure} target="_blank" rel="noopener noreferrer" className={link}>
                  {t("testnet.disclosure")} ↗
                </a>
              ) : null}
            </p>
          ) : null}
        </div>
      </div>
    </aside>
  );
}

/** Always-visible marker in the sticky header (the banner scrolls away with the page). */
export function TestnetBadge() {
  const { t } = useSettings();
  if (!config.testnet) return null;
  return (
    <Tooltip content={`${t("testnet.oracle")} ${t("testnet.keys")} ${t("testnet.tokens")}`} side="bottom" className="shrink-0">
      <span className="tag-blush shrink-0 uppercase tracking-wider">{t("testnet.badge")}</span>
    </Tooltip>
  );
}
