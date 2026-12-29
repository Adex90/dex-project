"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowLeftRight,
  Bell,
  BellRing,
  CalendarClock,
  Check,
  CheckCheck,
  Fingerprint,
  Gauge,
  Landmark,
  LockKeyhole,
  Target,
  TriangleAlert,
  X,
  type LucideIcon,
} from "lucide-react";

import { Alert, Button, Skeleton, cx } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import {
  CATEGORIES,
  CATEGORY_LABELS,
  DRAWER_SHOWN,
  NOTIFICATIONS_PATH,
  badgeText,
  bellLabel,
  groupByDay,
  notificationDetail,
  notificationLink,
  notificationTitle,
  notificationWhen,
  unreadIn,
} from "@/lib/notifications";
import { useAuthStore } from "@/store/auth";
import { useNotificationsStore } from "@/store/notifications";
import { useVaultStore } from "@/store/vault";
import type { Notification, NotificationCategory, NotificationKind } from "@/types/notifications";

/*
 * The Notification Center (roadmap item 30, migration 0028): everything that
 * happened in the account, in one place.
 *
 * - `NotificationBell` sits in the dashboard header: a bell with a gold
 *   badge when something is unread, on the desktop and at 390 px. It opens
 *   the drawer; the badge follows what happens, without being asked: a
 *   security change or a mark read in another tab arrives as
 *   `notifications.changed` on the vault's WebSocket, and anything that
 *   moves the vault (a price target reached, a scheduled purchase, a SPEI
 *   step, a clarification) is read again right after.
 * - `NotificationDrawer` is a sheet along the bottom on a phone and a panel
 *   on the right from `sm`: the category filters, the latest few, "Mark all
 *   as read", and a link to the full page.
 * - `NotificationList` is the shared list, used by the drawer and by
 *   `/dashboard/notifications`, where it pages through everything and groups
 *   by day.
 *
 * Reading one marks it read; so does following its link. Nothing here ever
 * names why an account could be under review: the notifications the API
 * sends carry no such thing (no tipping off).
 */

/** Vault moves this close together (one action's commits) read the counts once. */
const VAULT_MOVE_MS = 250;

const ICONS: Readonly<Record<NotificationKind, LucideIcon>> = {
  PRICE_TARGET_REACHED: Target,
  SAVINGS_PLAN_PURCHASE: CalendarClock,
  SAVINGS_PLAN_SKIPPED: CalendarClock,
  DEPOSIT_RECEIVED: Landmark,
  DEPOSIT_RETURNED: TriangleAlert,
  TRANSFER_SETTLED: ArrowLeftRight,
  TRANSFER_RETURNED: TriangleAlert,
  TRANSFER_REJECTED: TriangleAlert,
  CLARIFICATION_OPENED: ArrowLeftRight,
  CLARIFICATION_IN_REVIEW: ArrowLeftRight,
  CLARIFICATION_RESOLVED: ArrowLeftRight,
  CLARIFICATION_REJECTED: ArrowLeftRight,
  PAYMENT_NEEDS_APPROVAL: ArrowLeftRight,
  COMPANY_PAYMENT_APPROVED: ArrowLeftRight,
  COMPANY_PAYMENT_REJECTED: TriangleAlert,
  COMPANY_PAYMENT_EXPIRED: TriangleAlert,
  COMPANY_PAYMENT_FAILED: TriangleAlert,
  NEW_DEVICE_SIGN_IN: LockKeyhole,
  PASSWORD_CHANGED: LockKeyhole,
  PASSWORD_RESET: LockKeyhole,
  PASSWORD_RESET_REQUESTED: LockKeyhole,
  TWO_STEP_ENABLED: LockKeyhole,
  TWO_STEP_DISABLED: LockKeyhole,
  PASSKEY_ADDED: Fingerprint,
  PASSKEY_REMOVED: Fingerprint,
  RECOVERY_CODES_CREATED: LockKeyhole,
  RECOVERY_CODE_USED: LockKeyhole,
  SIGN_IN_PAUSED: LockKeyhole,
  SESSIONS_SIGNED_OUT: LockKeyhole,
  IDLE_TIMEOUT_UPDATED: LockKeyhole,
  BENEFICIARIES_UPDATED: LockKeyhole,
  W8BEN_CERTIFIED: LockKeyhole,
  INVESTOR_PROFILE_UPDATED: Gauge,
  BANK_ACCOUNT_LINK_REQUESTED: Landmark,
  BANK_ACCOUNT_LINKED: Landmark,
  BANK_ACCOUNT_REMOVED: Landmark,
  FACTOR_REMOVAL_REQUESTED: LockKeyhole,
  FACTOR_REMOVAL_DECIDED: LockKeyhole,
  FACTOR_REMOVAL_CANCELLED: LockKeyhole,
  FACTORS_REMOVED: LockKeyhole,
};

/** The fetchers the store needs, bound to the session's token. */
function useNotificationApi() {
  const token = useAuthStore((s) => s.token);
  const load = useNotificationsStore((s) => s.load);
  const loadMore = useNotificationsStore((s) => s.loadMore);
  const refreshCounts = useNotificationsStore((s) => s.refreshCounts);
  const markRead = useNotificationsStore((s) => s.markRead);
  const markAllRead = useNotificationsStore((s) => s.markAllRead);

  const page = useCallback(
    (category: NotificationCategory, cursor: string | null, signal: AbortSignal) =>
      api.notifications(token ?? "", category, cursor, signal),
    [token],
  );
  const mark = useCallback((id?: string) => api.markNotificationsRead(token ?? "", id), [token]);

  return useMemo(
    () => ({
      ready: token !== null,
      load: (category?: NotificationCategory) => load(page, category),
      loadMore: () => loadMore(page),
      refreshCounts: () => refreshCounts(page),
      markRead: (id: string) => markRead(id, mark),
      markAllRead: () => markAllRead(mark),
    }),
    [token, load, loadMore, refreshCounts, markRead, markAllRead, page, mark],
  );
}

// ---------------------------------------------------------------------------
// The bell
// ---------------------------------------------------------------------------

export function NotificationBell() {
  const unread = useNotificationsStore((s) => s.unread);
  const status = useNotificationsStore((s) => s.status);
  const stale = useNotificationsStore((s) => s.stale);
  const vaultMoved = useVaultStore((s) => s.updatedAt);
  const { ready, load, refreshCounts } = useNotificationApi();
  const [open, setOpen] = useState(false);

  // The first count arrives with the first page: the badge is right from the start.
  useEffect(() => {
    if (ready && status === "idle") void load();
  }, [ready, status, load]);

  // Everything that moves the vault may leave a notification (a target
  // reached, a scheduled purchase, a SPEI step, a clarification): the badge
  // follows without the client asking. Moves this close together count once.
  useEffect(() => {
    if (!ready || vaultMoved === null) return;
    const timer = setTimeout(() => void refreshCounts(), VAULT_MOVE_MS);
    return () => clearTimeout(timer);
  }, [ready, vaultMoved, refreshCounts]);

  const total = unread.total;
  const badge = badgeText(total);

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setOpen(true);
          // Opening always shows what is current.
          if (stale || status !== "ready") void load();
        }}
        aria-label={bellLabel(total)}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Notifications"
        data-testid="notification-bell"
        data-unread={total}
        className={cx(
          "relative inline-flex size-8 items-center justify-center transition-colors",
          "focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none",
          total > 0
            ? "border border-synthetic-yellow/50 text-synthetic-yellow hover:bg-synthetic-yellow/10"
            : "border border-border-strong text-ink-2 hover:bg-surface-2 hover:text-ink",
        )}
      >
        {total > 0 ? <BellRing className="size-4" aria-hidden /> : <Bell className="size-4" aria-hidden />}
        {badge === "" ? null : (
          <span
            aria-hidden
            data-testid="notification-badge"
            className={cx(
              "absolute -top-1.5 -right-1.5 min-w-4 px-1 py-px",
              "bg-synthetic-yellow text-[10px] leading-4 font-bold text-black tabular-nums",
            )}
          >
            {badge}
          </span>
        )}
      </button>
      {open ? <NotificationDrawer onClose={() => setOpen(false)} /> : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// The drawer
// ---------------------------------------------------------------------------

export function NotificationDrawer({ onClose }: { onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const unread = useNotificationsStore((s) => s.unread);

  // A modal from the first frame; the page behind does not scroll meanwhile.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    headingRef.current?.focus();
    const root = document.documentElement;
    const overflow = root.style.overflow;
    root.style.overflow = "hidden";
    return () => {
      root.style.overflow = overflow;
      if (dialog.open) dialog.close();
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onClose={onClose}
      onClick={(event) => {
        // A click on the backdrop lands on the dialog element itself.
        if (event.target === dialogRef.current) dialogRef.current?.close();
      }}
      className={cx(
        // Phone: a sheet along the bottom edge. From sm: a full-height panel on the right.
        "inset-0 mx-0 mt-auto mb-0 flex h-fit max-h-[88dvh] w-full max-w-full flex-col overflow-hidden p-0",
        "sm:my-0 sm:mr-0 sm:ml-auto sm:h-dvh sm:max-h-dvh sm:max-w-md",
        "border-t border-border bg-surface text-ink sm:border-t-0 sm:border-l",
        "backdrop:bg-black/75 backdrop:backdrop-blur-[2px]",
        "transition duration-200 starting:translate-y-6 starting:opacity-0 sm:starting:translate-x-6 sm:starting:translate-y-0",
        "motion-reduce:transition-none",
      )}
      data-testid="notification-drawer"
      data-unread={unread.total}
    >
      <header className="shrink-0 border-b border-border px-5 pt-4 pb-3">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">Notifications</p>
            <h2
              id={titleId}
              ref={headingRef}
              tabIndex={-1}
              className="mt-1 truncate text-base font-semibold tracking-tight outline-none"
            >
              {unread.total === 0
                ? "You are up to date"
                : `${unread.total} unread ${unread.total === 1 ? "notification" : "notifications"}`}
            </h2>
          </div>
          <button
            type="button"
            onClick={() => dialogRef.current?.close()}
            aria-label="Close"
            title="Close"
            data-testid="notification-drawer-close"
            className="grid size-8 shrink-0 place-items-center text-muted transition-colors hover:text-ink focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>
        <CategoryFilters className="mt-3" />
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <NotificationList
          limit={DRAWER_SHOWN}
          onNavigate={() => dialogRef.current?.close()}
          emptyWords="Price targets, scheduled purchases, transfers and security changes show up here."
        />
      </div>

      <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border px-5 py-3">
        <Link
          href={NOTIFICATIONS_PATH}
          onClick={() => dialogRef.current?.close()}
          className="text-xs font-semibold tracking-[0.14em] text-synthetic-yellow uppercase underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
          data-testid="notification-see-all"
        >
          See all
        </Link>
        <MarkAllButton />
      </footer>
    </dialog>
  );
}

// ---------------------------------------------------------------------------
// The list, shared by the drawer and the page
// ---------------------------------------------------------------------------

export function MarkAllButton({ className }: { className?: string }) {
  const unread = useNotificationsStore((s) => s.unread);
  const { markAllRead } = useNotificationApi();
  const [busy, setBusy] = useState(false);

  return (
    <Button
      variant="secondary"
      size="sm"
      disabled={unread.total === 0 || busy}
      loading={busy}
      className={className}
      data-testid="notification-mark-all"
      onClick={() => {
        setBusy(true);
        void markAllRead().finally(() => setBusy(false));
      }}
    >
      {busy ? null : <CheckCheck className="size-3.5" aria-hidden />}
      Mark all as read
    </Button>
  );
}

export function CategoryFilters({ className }: { className?: string }) {
  const category = useNotificationsStore((s) => s.category);
  const unread = useNotificationsStore((s) => s.unread);
  const { load } = useNotificationApi();

  return (
    <div
      role="group"
      aria-label="Filter notifications"
      className={cx("flex flex-wrap gap-2", className)}
      data-testid="notification-filters"
    >
      {CATEGORIES.map((option) => {
        const current = option === category;
        const count = unreadIn(unread, option);
        return (
          <button
            key={option}
            type="button"
            aria-pressed={current}
            onClick={() => void load(option)}
            data-testid="notification-filter"
            data-category={option}
            className={cx(
              "inline-flex items-center gap-1.5 border px-3 py-1.5 text-xs font-semibold tracking-[0.12em] uppercase transition-colors",
              "focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none",
              current
                ? "border-synthetic-yellow bg-synthetic-yellow text-black"
                : "border-border-strong text-ink-2 hover:border-synthetic-yellow/50 hover:text-ink",
            )}
          >
            {CATEGORY_LABELS[option]}
            {count > 0 ? (
              <span className={cx("tabular-nums", current ? "text-black/70" : "text-synthetic-yellow")}>{count}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export function NotificationList({
  limit,
  grouped = false,
  paged = false,
  onNavigate,
  emptyWords,
}: {
  /** The drawer shows only the latest few. */
  limit?: number;
  /** The page puts a heading on each day. */
  grouped?: boolean;
  /** The page offers "Load more" while there is another page. */
  paged?: boolean;
  onNavigate?: () => void;
  emptyWords: string;
}) {
  const notifications = useNotificationsStore((s) => s.notifications);
  const status = useNotificationsStore((s) => s.status);
  const error = useNotificationsStore((s) => s.error);
  const cursor = useNotificationsStore((s) => s.cursor);
  const loadingMore = useNotificationsStore((s) => s.loadingMore);
  const notice = useNotificationsStore((s) => s.notice);
  const dismissNotice = useNotificationsStore((s) => s.dismissNotice);
  const { load, loadMore, markRead } = useNotificationApi();

  const shown = limit === undefined ? notifications : notifications.slice(0, limit);
  const groups = useMemo(
    () => (grouped ? groupByDay(shown) : [["", shown] as [string, Notification[]]]),
    [grouped, shown],
  );

  if (status === "loading" && notifications.length === 0) {
    return (
      <div className="space-y-3 p-5" aria-busy="true" aria-label="Loading your notifications">
        <Skeleton className="h-14 w-full" />
        <Skeleton className="h-14 w-full" />
        <Skeleton className="h-14 w-full" />
      </div>
    );
  }

  if (status === "error" && notifications.length === 0) {
    return (
      <div className="space-y-3 p-5">
        <Alert tone="error" title="Your notifications could not be loaded">
          <span data-testid="notification-error">{error?.message ?? "Try again in a moment."}</span>
        </Alert>
        <Button variant="secondary" size="sm" onClick={() => void load()}>
          Try again
        </Button>
      </div>
    );
  }

  if (shown.length === 0) {
    return (
      <div className="p-5" data-testid="notifications-empty">
        <p className="text-sm font-medium text-ink">Nothing yet</p>
        <p className="mt-1 text-sm leading-relaxed text-muted">{emptyWords}</p>
      </div>
    );
  }

  return (
    <div>
      {notice === null ? null : (
        <div className="px-5 pt-4">
          <Alert tone="warning" className="text-left">
            <span data-testid="notification-notice">
              That could not be marked as read. It is still unread; try again.
            </span>
            <button
              type="button"
              onClick={dismissNotice}
              className="ml-2 text-xs font-semibold tracking-[0.14em] uppercase underline-offset-4 hover:underline"
            >
              Dismiss
            </button>
          </Alert>
        </div>
      )}
      {groups.map(([day, items]) => (
        <section key={day} aria-label={day === "" ? undefined : day}>
          {day === "" ? null : (
            <h3 className="sticky top-0 z-[1] border-y border-border bg-bg/90 px-5 py-2 text-[11px] font-semibold tracking-[0.2em] text-muted uppercase backdrop-blur-sm">
              {day}
            </h3>
          )}
          <ul className="divide-y divide-border">
            {items.map((n) => (
              <NotificationRow key={n.id} notification={n} onRead={() => void markRead(n.id)} onNavigate={onNavigate} />
            ))}
          </ul>
        </section>
      ))}
      {paged && cursor !== null ? (
        <div className="p-5">
          <Button
            variant="secondary"
            size="sm"
            loading={loadingMore}
            disabled={loadingMore}
            onClick={() => void loadMore()}
            data-testid="notifications-load-more"
          >
            Load more
          </Button>
        </div>
      ) : null}
      {limit !== undefined && notifications.length > limit ? (
        <p className="px-5 py-3 text-xs text-muted">{notifications.length - limit} more on the notifications page.</p>
      ) : null}
    </div>
  );
}

function NotificationRow({
  notification: n,
  onRead,
  onNavigate,
}: {
  notification: Notification;
  onRead: () => void;
  onNavigate?: () => void;
}) {
  const Icon = ICONS[n.kind];
  const link = notificationLink(n);
  const detail = notificationDetail(n);

  return (
    <li
      className={cx("flex items-start gap-3 px-5 py-4", n.read ? "bg-transparent" : "bg-synthetic-yellow/[0.04]")}
      data-testid="notification-row"
      data-notification-id={n.id}
      data-kind={n.kind}
      data-category={n.category}
      data-read={n.read}
    >
      <span
        aria-hidden
        className={cx(
          "mt-0.5 grid size-9 shrink-0 place-items-center border",
          n.read
            ? "border-border text-muted"
            : "border-synthetic-yellow/40 bg-synthetic-yellow/10 text-synthetic-yellow",
        )}
      >
        <Icon className="size-4" />
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <p className={cx("text-sm", n.read ? "text-ink-2" : "font-semibold text-ink")}>{notificationTitle(n)}</p>
          {n.read ? null : (
            <>
              <span className="sr-only">Unread</span>
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-synthetic-yellow" />
            </>
          )}
        </div>
        {detail === "" ? null : <p className="text-xs leading-relaxed text-muted">{detail}</p>}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5">
          <span className="text-[11px] text-muted tabular-nums">{notificationWhen(n.occurred_at)}</span>
          {link === null ? null : (
            <Link
              href={link.href}
              onClick={() => {
                if (!n.read) onRead();
                onNavigate?.();
              }}
              className="text-[11px] font-semibold tracking-[0.14em] text-synthetic-yellow uppercase underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
              data-testid="notification-link"
            >
              {link.label}
            </Link>
          )}
        </div>
      </div>
      {n.read ? null : (
        <button
          type="button"
          onClick={onRead}
          aria-label={`Mark as read: ${notificationTitle(n)}`}
          title="Mark as read"
          data-testid="notification-mark-read"
          className="grid size-8 shrink-0 place-items-center text-muted transition-colors hover:text-synthetic-yellow focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
        >
          <Check className="size-4" aria-hidden />
        </button>
      )}
    </li>
  );
}

/**
 * The full page's body: the filters, everything with a heading per day, and
 * "Mark all as read". It loads the first page on arrival and whenever
 * something changed elsewhere.
 */
export function NotificationCenter() {
  const status = useNotificationsStore((s) => s.status);
  const stale = useNotificationsStore((s) => s.stale);
  const unread = useNotificationsStore((s) => s.unread);
  const { ready, load } = useNotificationApi();

  useEffect(() => {
    if (ready && (status === "idle" || stale)) void load();
  }, [ready, status, stale, load]);

  return (
    <section className="space-y-5" data-testid="notification-center" data-unread={unread.total}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <CategoryFilters />
        <MarkAllButton />
      </div>
      <div className="border border-border bg-surface">
        <NotificationList
          grouped
          paged
          emptyWords="When a price target is reached, a scheduled purchase runs, a transfer settles or your security changes, it shows up here."
        />
      </div>
    </section>
  );
}
