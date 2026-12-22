import { AppStateProvider } from "@/components/AppState";
import { SiteFooter } from "@/components/shell/Footer";
import { PoolTicker } from "@/components/shell/PoolTicker";
import { AppHeader, BottomNav } from "@/components/shell/Shell";
import { WalletModalProvider } from "@/components/wallet/WalletModal";

/**
 * Shared shell for Trade, Options and Portfolio. The layout stays mounted across these routes, so the state held by
 * AppStateProvider (wallet, pool, shielded wallet, swap progress, options, fair launch) survives switching tabs.
 */
export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <AppStateProvider>
      <WalletModalProvider>
        <AppHeader />
        <PoolTicker />
        {/* Bottom padding clears the fixed bottom navigation, which shows below lg (BottomNav: lg:hidden). */}
        <main className="mx-auto max-w-6xl px-4 pb-24 pt-6 sm:px-6 sm:pt-8 lg:pb-12">{children}</main>
        <SiteFooter withBottomNav />
        <BottomNav />
      </WalletModalProvider>
    </AppStateProvider>
  );
}
