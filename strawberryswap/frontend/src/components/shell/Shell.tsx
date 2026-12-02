"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { chain } from "@/lib/config";
import { useApp } from "@/components/AppState";
import { SettingsMenu, useSettings } from "@/components/settings/Settings";
import { IconEarn, IconPortfolio, IconStocks, IconTrade, IconWallet } from "@/components/ui/icons";
import { Logo } from "@/components/ui/Mascot";
import { Addr } from "@/components/ui/primitives";
import { TestnetBadge } from "@/components/shell/TestnetBanner";
import { useWalletModal } from "@/components/wallet/WalletModal";

const TABS = [
  { href: "/trade/", label: "nav.trade", short: "nav.trade", Icon: IconTrade },
  { href: "/stocks/", label: "nav.stocks", short: "nav.stocks.short", Icon: IconStocks },
  { href: "/earn/", label: "nav.earn", short: "nav.earn.short", Icon: IconEarn },
  { href: "/portfolio/", label: "nav.portfolio", short: "nav.portfolio", Icon: IconPortfolio },
] as const;

function useActive() {
  const path = usePathname() ?? "";
  return (href: string) => path.replace(/\/?$/, "/").startsWith(href);
}

/** Connected: a compact rectangular chip (network dot + address). Disconnected: the primary action. */
function WalletButton() {
  const { wallet } = useApp();
  const { openWallet } = useWalletModal();
  const { t } = useSettings();
  if (wallet.account) {
    return (
      <span className="flex items-center gap-2">
        {!wallet.chainOk ? (
          <button className="btn-secondary hidden whitespace-nowrap !rounded-lg !px-3 !py-1.5 text-blush xl:inline-flex" onClick={() => void wallet.switchChain()}>
            {t("header.switch")}
          </button>
        ) : null}
        <button type="button" onClick={openWallet} title={wallet.account} className="chip shrink-0 text-ink">
          <span className={`dot ${wallet.chainOk ? "bg-mint" : "bg-blush"}`} aria-hidden />
          <Addr value={wallet.account} />
        </button>
      </span>
    );
  }
  return (
    <button className="btn-primary h-9 whitespace-nowrap !px-4 !py-0 text-sm" onClick={openWallet}>
      <IconWallet className="h-4 w-4" />
      {wallet.hasProvider ? t("header.connect") : t("header.noWallet")}
    </button>
  );
}

export function AppHeader() {
  const { wallet } = useApp();
  const { t } = useSettings();
  const active = useActive();
  return (
    <header className="sticky top-0 z-40 border-b border-line bg-plum-950">
      {/* Wider than the page content (as on most trading venues), so the brand, the four tabs, the network, settings
          and the wallet all fit on one line from 1024 px up without anything shrinking or clipping. */}
      <div className="mx-auto flex max-w-[90rem] items-center gap-2 px-4 py-2.5 sm:gap-3 sm:px-6">
        <Link href="/" aria-label="StrawberrySwap home" className="focus-ring shrink-0 rounded-lg">
          <Logo compact />
        </Link>
        <TestnetBadge />

        <nav aria-label="Main" className="tabs ml-2 hidden shrink-0 lg:flex xl:ml-4">
          {TABS.map(({ href, label, short, Icon }) => {
            const on = active(href);
            return (
              <Link key={href} href={href} aria-current={on ? "page" : undefined} className={`tab px-4 ${on ? "tab-on" : "tab-off"}`}>
                <Icon className="h-4 w-4" />
                <span className="2xl:hidden">{t(short)}</span>
                <span className="hidden 2xl:inline">{t(label)}</span>
              </Link>
            );
          })}
        </nav>

        <div className="ml-auto flex shrink-0 items-center gap-2">
          {/* The network, from 1360 px up (where every language still fits on one line); while the wallet is on another
              network, the Switch button takes its place. */}
          <span
            className={`chip hidden cursor-default ${wallet.account && !wallet.chainOk ? "" : "min-[1360px]:inline-flex"}`}
            title="Network this build talks to"
          >
            <span className="dot bg-haze" aria-hidden />
            <span className="num">{chain.name} · {chain.id}</span>
          </span>
          <SettingsMenu />
          <WalletButton />
        </div>
      </div>

      {wallet.account && !wallet.chainOk ? (
        <div role="alert" className="flex items-center justify-center gap-3 border-t border-blush/20 bg-blush/[0.08] px-4 py-2 text-center text-sm text-blush">
          <span>{t("header.wrongNetwork", { chain: chain.name })}</span>
          <button className="btn-secondary shrink-0 !rounded-lg !px-3 !py-1 text-xs text-blush xl:hidden" onClick={() => void wallet.switchChain()}>
            {t("header.switch")}
          </button>
        </div>
      ) : null}
      {wallet.error ? (
        <p role="alert" className="border-t border-berry/25 bg-berry/[0.08] px-4 py-2 text-center text-sm text-berry-soft">
          {wallet.error}
        </p>
      ) : null}
    </header>
  );
}

/** Mobile sticky bottom navigation (phones and tablets; from lg up the header tabs take over). The active tab is solid. */
export function BottomNav() {
  const active = useActive();
  const { t } = useSettings();
  return (
    <nav aria-label="Main" className="fixed inset-x-0 bottom-0 z-40 lg:hidden">
      <div className="pb-safe mx-auto max-w-md px-3">
        <div className="mb-1 grid grid-cols-4 gap-1 rounded-2xl border border-line bg-plum-900 p-1.5">
          {TABS.map(({ href, short, label, Icon }) => {
            const on = active(href);
            return (
              <Link
                key={href}
                href={href}
                aria-label={t(label)}
                aria-current={on ? "page" : undefined}
                className={`focus-ring flex flex-col items-center gap-0.5 rounded-xl py-2 text-[11px] font-semibold transition-[background-color,color,box-shadow] duration-150 ${
                  on ? "bg-strawberry text-plum-950 shadow-cta" : "text-lavender hover:bg-plum-800 hover:text-ink"
                }`}
              >
                <Icon className="h-5 w-5" />
                {t(short)}
              </Link>
            );
          })}
        </div>
      </div>
    </nav>
  );
}
