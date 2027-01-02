"use client";

import { useEffect } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowLeft,
  ArrowLeftRight,
  Bell,
  Building2,
  FileText,
  Gauge,
  Landmark,
  LockKeyhole,
  Receipt,
  Search,
  ShieldCheck,
  TrendingUp,
  Users,
  Vault,
  type LucideIcon,
  FileSignature,
} from "lucide-react";
import { create } from "zustand";

import { Brand } from "@/components/brand";
import { cx } from "@/components/ui/primitives";
import { ACTIVITY_PATH } from "@/lib/activity";
import type { TipoPersona } from "@/lib/api/types";
import { BENEFICIARIES_PATH } from "@/lib/beneficiaries";
import { CALENDAR_PATH } from "@/lib/calendar";
import { AGREEMENTS_PATH } from "@/lib/legal";
import { TREASURY_PATH } from "@/lib/company";
import { MODULOS_PROTOTIPO } from "@/lib/config";
import { isPrototypePath } from "@/lib/prototype";
import { INVESTOR_PROFILE_PATH } from "@/lib/investor-profile";
import { NOTIFICATIONS_PATH } from "@/lib/notifications";
import { DOCUMENTS_PATH } from "@/lib/documents";
import { ORDERS_PATH } from "@/lib/order-history";
import { SECURITY_PATH } from "@/lib/security";
import { TAXES_PATH } from "@/lib/taxes";
import { TRANSFERS_PATH } from "@/lib/transfers";
import { t } from "@/lib/i18n";

/*
 * Dashboard navigation: one list of destinations, two presentations.
 *
 * - From `lg` up, a fixed left sidebar: the web terminal.
 * - Below `lg`, a bottom tab bar within thumb reach, padded clear of the
 *   phone's home indicator.
 *
 * The active destination is Synthetic Capital Yellow: text, icon and its
 * indicator (a bar in the sidebar, a solid pill in the tab bar), and it
 * carries aria-current="page". Only one of the two is ever displayed, so
 * assistive technology meets a single "Main" navigation.
 *
 * An asset's page is not a tab of its own: it opens from the Vault's holdings
 * and from Discover, and the tab that opened it stays current there (its
 * Back link returns to that tab). Opened by its address, it is the Vault's.
 * The Orders page (open orders and the history), the Activity ledger
 * (opened from the Vault and from the Account page) and the Corporate
 * calendar (opened from Discover and from each asset) work the same way.
 *
 * Account pages (Transfers, Documents, Agreements, Taxes, Beneficiaries,
 * Investor profile, Security, Notifications) sit in the sidebar's own
 * "Account" group. On phones the tab bar keeps its five tabs: the Account tab
 * and each account page carry a strip of links to them (`AccountLinks`), and
 * the header's lock opens Security while its bell opens the notifications.
 *
 * A company's session (persona moral, migration 0036) also has Treasury, its
 * treasury users, after Transfers (`navFor`). An individual reaches the same
 * page, their roles in companies, from the notice of a waiting invitation.
 */

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  /** Active only on this exact path (a section root whose sub-pages are other items). */
  exact?: boolean;
  /** A settings page: the sidebar's "Account" group and the header, never the phone's tab bar. */
  settings?: boolean;
}

const HOME = "/dashboard";
const VAULT: NavItem = { href: HOME, label: t("shell.nav.vault"), icon: Vault, exact: true };

const EVERY_PAGE: readonly NavItem[] = [
  VAULT,
  { href: "/dashboard/discover", label: t("shell.nav.discover"), icon: Search },
  { href: "/dashboard/account", label: t("shell.nav.account"), icon: Landmark },
  { href: "/dashboard/invest", label: t("shell.nav.invest"), icon: TrendingUp },
  { href: "/dashboard/reserve", label: t("shell.nav.reserve"), icon: ShieldCheck },
  { href: TRANSFERS_PATH, label: t("shell.nav.transfers"), icon: ArrowLeftRight, settings: true },
  { href: DOCUMENTS_PATH, label: t("shell.nav.documents"), icon: FileText, settings: true },
  { href: AGREEMENTS_PATH, label: t("shell.nav.agreements"), icon: FileSignature, settings: true },
  { href: TAXES_PATH, label: t("shell.nav.taxes"), icon: Receipt, settings: true },
  { href: BENEFICIARIES_PATH, label: t("shell.nav.beneficiaries"), icon: Users, settings: true },
  { href: INVESTOR_PROFILE_PATH, label: t("shell.nav.profile"), icon: Gauge, settings: true },
  { href: SECURITY_PATH, label: t("shell.nav.security"), icon: LockKeyhole, settings: true },
  { href: NOTIFICATIONS_PATH, label: t("shell.nav.notifications"), icon: Bell, settings: true },
];

/** The pages of this build: without the prototype modules, theirs are not offered. */
export const DASHBOARD_NAV: readonly NavItem[] = EVERY_PAGE.filter(
  (item) => MODULOS_PROTOTIPO || !isPrototypePath(item.href),
);

/** A company's treasury users (persona moral). */
const TREASURY: NavItem = { href: TREASURY_PATH, label: t("shell.nav.treasury"), icon: Building2, settings: true };

const COMPANY_NAV: readonly NavItem[] = DASHBOARD_NAV.flatMap((item) =>
  item.href === TRANSFERS_PATH ? [item, TREASURY] : [item],
);

/**
 * Acting for a company (lib/acting-for.ts): its vault, money, reserve,
 * documents, agreements, taxes and treasury, and the person's own security.
 * The markets, the beneficiaries and the investor profile are the person's.
 */
const ACTING_HIDDEN: readonly string[] = ["/dashboard/discover", "/dashboard/invest", BENEFICIARIES_PATH, INVESTOR_PROFILE_PATH, NOTIFICATIONS_PATH];
const ACTING_NAV: readonly NavItem[] = COMPANY_NAV.filter((item) => !ACTING_HIDDEN.includes(item.href));

/** The destinations of a session: a company's adds its Treasury. The same arrays every time. */
export function navFor(tipo: TipoPersona | null | undefined, acting = false): readonly NavItem[] {
  if (acting) return ACTING_NAV;
  return tipo === "MORAL" ? COMPANY_NAV : DASHBOARD_NAV;
}

/** The account pages, in the sidebar's "Account" group and in `AccountLinks`. */
export const ACCOUNT_PAGES: readonly NavItem[] = DASHBOARD_NAV.filter((item) => item.settings);

/** Pages that open from more than one tab: they belong to the tab that opened them. */
const DETAIL_PATHS: readonly string[] = ["/dashboard/asset", ORDERS_PATH, ACTIVITY_PATH, CALENDAR_PATH];

/** Under `path`: the page itself or one of its sub-pages. */
function isUnder(pathname: string, path: string): boolean {
  return pathname === path || pathname.startsWith(`${path}/`);
}

/** Whether `item` is the page at `pathname` (or, unless exact, one of its sub-pages). */
export function isActive(item: Pick<NavItem, "href" | "exact">, pathname: string): boolean {
  if (pathname === item.href) return true;
  return !item.exact && isUnder(pathname, item.href);
}

/** Whether `pathname` is a detail page (an asset's, the orders), which belongs to the tab that opened it. */
export function isDetailPage(pathname: string): boolean {
  return DETAIL_PATHS.some((path) => isUnder(pathname, path));
}

/** The tab at `href`; the Vault for anything else. */
export function tabFor(href: string, items: readonly NavItem[] = DASHBOARD_NAV): NavItem {
  return items.find((item) => item.href === href) ?? VAULT;
}

/**
 * The item for `pathname`, for the navigation and the page title; null outside
 * the list. A detail page belongs to `origin`, the tab that opened it.
 */
export function activeItem(pathname: string, origin = HOME, items: readonly NavItem[] = DASHBOARD_NAV): NavItem | null {
  if (isDetailPage(pathname)) return tabFor(origin, items);
  return items.find((item) => isActive(item, pathname)) ?? null;
}

/** The last tab shown: module state, so it outlives the pages between tabs. */
const useOriginStore = create<{ href: string }>()(() => ({ href: HOME }));

/**
 * The tab a detail page belongs to: the last tab shown before it, so an asset
 * opened from Discover keeps Discover current and its Back link returns
 * there. The Vault for a page opened by its address. Every caller records
 * the tab it is shown under.
 */
export function useNavOrigin(items: readonly NavItem[] = DASHBOARD_NAV): string {
  const pathname = usePathname();
  const origin = useOriginStore((state) => state.href);
  useEffect(() => {
    if (isDetailPage(pathname)) return;
    const tab = items.find((item) => isActive(item, pathname));
    if (tab && tab.href !== useOriginStore.getState().href) useOriginStore.setState({ href: tab.href });
  }, [pathname, items]);
  return origin;
}

/** Forgets the last tab (sign-out): the next session's first asset page belongs to the Vault. */
export function resetNavOrigin(): void {
  useOriginStore.setState({ href: HOME });
}

/** Width of the sidebar: the content column offsets by the same amount (`lg:pl-60`). */
export const SIDEBAR_WIDTH = "w-60";

export function Navigation({ items = DASHBOARD_NAV }: { items?: readonly NavItem[] }) {
  const pathname = usePathname();
  const current = activeItem(pathname, useNavOrigin(items), items);
  const tabs = items.filter((item) => !item.settings);
  const settings = items.filter((item) => item.settings);

  return (
    <>
      <aside
        data-print="hide"
        className={cx(
          "fixed inset-y-0 left-0 z-30 hidden flex-col border-r border-border bg-bg lg:flex",
          SIDEBAR_WIDTH,
        )}
      >
        <div className="flex h-16 shrink-0 items-center border-b border-border px-5">
          <Brand href="/dashboard" tagline />
        </div>
        <nav aria-label={t("shell.main")} className="flex-1 overflow-y-auto px-3 py-5">
          <p className="px-3 pb-3 text-[10px] font-semibold tracking-[0.24em] text-muted uppercase">{t("shell.menu")}</p>
          <ul className="space-y-1">
            {tabs.map((item) => (
              <li key={item.href}>
                <SidebarLink item={item} active={item === current} />
              </li>
            ))}
          </ul>
          {settings.length > 0 ? (
            <>
              <p className="px-3 pt-6 pb-3 text-[10px] font-semibold tracking-[0.24em] text-muted uppercase">{t("shell.nav.account")}</p>
              <ul className="space-y-1">
                {settings.map((item) => (
                  <li key={item.href}>
                    <SidebarLink item={item} active={item === current} />
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </nav>
        <p className="border-t border-border px-5 py-4 text-[11px] leading-relaxed text-muted">
          <span className="font-semibold text-synthetic-yellow">{t("shell.full_reserve")}</span> {t("shell.held_never_lent")}
        </p>
      </aside>

      <nav
        data-print="hide"
        aria-label={t("shell.main")}
        className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-bg pb-[env(safe-area-inset-bottom)] lg:hidden"
      >
        <ul className="mx-auto grid max-w-lg" style={{ gridTemplateColumns: `repeat(${tabs.length}, minmax(0, 1fr))` }}>
          {tabs.map((item) => (
            <li key={item.href}>
              <TabLink item={item} active={item === current} />
            </li>
          ))}
        </ul>
      </nav>
    </>
  );
}

/* ------------------------------------------------------------------------ */

function SidebarLink({ item, active }: { item: NavItem; active: boolean }) {
  const Icon = item.icon;
  return (
    <Link
      href={item.href}
      aria-current={active ? "page" : undefined}
      className={cx(
        "relative flex min-h-10 items-center gap-3 px-3 text-sm font-medium transition-colors",
        "focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none",
        active
          ? "bg-surface-2 font-semibold text-synthetic-yellow"
          : "text-muted hover:bg-surface hover:text-ink",
      )}
    >
      {/* The active bar sits on the sidebar's inner edge. */}
      {active ? <span aria-hidden className="absolute inset-y-2 -left-3 w-[3px] bg-synthetic-yellow" /> : null}
      <Icon className="size-[18px] shrink-0" strokeWidth={active ? 2.25 : 1.75} aria-hidden />
      {item.label}
    </Link>
  );
}

function TabLink({ item, active }: { item: NavItem; active: boolean }) {
  const Icon = item.icon;
  return (
    <Link
      href={item.href}
      aria-current={active ? "page" : undefined}
      className="group flex min-h-16 flex-col items-center justify-center gap-1 px-1 pt-2 pb-1.5 focus-visible:outline-none"
    >
      <span
        className={cx(
          "grid h-8 w-14 place-items-center transition-colors",
          "group-focus-visible:ring-2 group-focus-visible:ring-synthetic-yellow",
          active ? "bg-synthetic-yellow text-black" : "text-muted group-hover:text-ink",
        )}
      >
        <Icon className="size-5" strokeWidth={active ? 2.25 : 1.75} aria-hidden />
      </span>
      <span
        className={cx(
          "text-[11px] leading-none",
          active ? "font-semibold text-synthetic-yellow" : "font-medium text-muted group-hover:text-ink",
        )}
      >
        {item.label}
      </span>
    </Link>
  );
}

/** Phones only, on an account page: the way back to the Account tab and its list of pages. */
export function BackToAccount() {
  return (
    <Link
      href="/dashboard/account"
      aria-label={t("shell.back_to_account")}
      className="inline-flex min-h-11 items-center gap-1.5 text-sm font-medium text-ink-2 hover:text-ink focus-visible:ring-2 focus-visible:ring-action focus-visible:outline-none lg:hidden"
      data-testid="back-to-account"
      data-print="hide"
    >
      <ArrowLeft className="size-4" aria-hidden />
      {t("shell.nav.account")}
    </Link>
  );
}

/**
 * Phones only (the sidebar lists them from `lg` up): the account pages as a
 * strip of links on the Account tab.
 */
export function AccountLinks({ className, items = DASHBOARD_NAV }: { className?: string; items?: readonly NavItem[] }) {
  const pathname = usePathname();
  const pages = items === DASHBOARD_NAV ? ACCOUNT_PAGES : items.filter((item) => item.settings);
  // Rows of three or four, whichever leaves no page alone; the last row stretches to fill.
  const basis = pages.length % 3 === 0 ? "basis-[30%]" : "basis-[22%]";
  return (
    <nav data-print="hide" aria-label={t("shell.account_pages")} className={cx("lg:hidden", className)}>
      {/* Hairlines between the cells whatever the columns: the gaps show the border color. */}
      <ul className="flex flex-wrap gap-px border border-border bg-border">
        {pages.map((item) => {
          const active = isActive(item, pathname);
          const Icon = item.icon;
          return (
            <li key={item.href} className={cx("min-w-0 grow bg-surface", basis)}>
              <Link
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={cx(
                  "flex h-full min-h-12 flex-col items-center justify-start gap-1 px-0.5 py-1.5 text-[11px] font-semibold tracking-tight transition-colors max-[379px]:text-[10px] sm:min-h-11 sm:flex-row sm:justify-center sm:gap-1.5 sm:px-2 sm:text-xs sm:tracking-normal",
                  "focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none focus-visible:ring-inset",
                  active ? "bg-synthetic-yellow text-black" : "text-muted hover:bg-surface-2 hover:text-ink",
                )}
              >
                <Icon className="size-4 shrink-0" strokeWidth={active ? 2.25 : 1.75} aria-hidden />
                {/* Two lines rather than a cut name ("Perfil de inversión" in a quarter of a phone). */}
                <span className="max-w-full text-center leading-tight">{item.label}</span>
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
