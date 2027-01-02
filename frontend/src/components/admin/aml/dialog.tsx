"use client";

import { useContext, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

import { SplitContext, useWideScreen } from "@/components/admin/split";
import { StaleNotice } from "@/components/admin/stale";
import { cx } from "@/components/ui/primitives";
import { t } from "@/lib/i18n";
import { closeWithMotion } from "@/lib/motion";

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Open dialogs, innermost last (a confirmation on top of the case file). Esc
 * closes only the topmost one, even when focus was lost (e.g. the button that
 * opened a confirmation unmounted after the action); the page scroll stays
 * locked while a modal one is open.
 */
const stack: { panel: () => HTMLElement | null; close: () => void; modal: boolean }[] = [];

function lockScroll() {
  document.body.style.overflow = stack.some((entry) => entry.modal) ? "hidden" : "";
}

function onDocumentKeyDown(event: globalThis.KeyboardEvent) {
  const top = stack[stack.length - 1];
  if (!top || event.defaultPrevented) return;
  if (event.key === "Escape") {
    event.preventDefault();
    top.close();
    return;
  }
  // Tab with focus outside the topmost modal (the panel's own handler traps it inside): bring it back.
  const panel = top.panel();
  if (top.modal && event.key === "Tab" && panel && !(document.activeElement instanceof Node && panel.contains(document.activeElement))) {
    event.preventDefault();
    (panel.querySelector<HTMLElement>(FOCUSABLE) ?? panel).focus();
  }
}

/**
 * Modal dialog (`variant="modal"`, centered) or side drawer (`variant="drawer"`),
 * on the native <dialog>: focus trapped inside a modal one, Esc closes the
 * topmost, and focus returns to the element that opened it. Inside a console's
 * split view on a wide screen, the drawer takes the right column instead of
 * covering the list, and is not modal.
 */
export function Dialog({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  variant = "modal",
  className,
  busy = false,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  variant?: "modal" | "drawer";
  className?: string;
  /** While a request is in flight, Esc and the backdrop do not close the dialog. */
  busy?: boolean;
}) {
  const [mounted, setMounted] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const closeRef = useRef(onClose);
  const busyRef = useRef(busy);
  const split = useContext(SplitContext);
  const wide = useWideScreen();
  const side = variant === "drawer" && split !== null && wide;
  const slot = split?.slot ?? null;
  const shown = open && mounted && (!side || slot !== null);

  useEffect(() => {
    closeRef.current = onClose;
    busyRef.current = busy;
  }, [onClose, busy]);

  useEffect(() => setMounted(true), []);

  /** Plays the exit, then tells the owner. */
  const requestClose = () => {
    const dialog = dialogRef.current;
    if (busyRef.current || !dialog) return;
    closeWithMotion(dialog, () => closeRef.current(), panelRef.current ?? dialog);
  };
  const requestRef = useRef(requestClose);
  requestRef.current = requestClose;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!shown || !dialog) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.open) {
      if (side) dialog.show();
      else dialog.showModal();
    }
    const panel = panelRef.current;
    const first = panel?.querySelector<HTMLElement>("[data-autofocus]") ?? panel?.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? panel)?.focus({ preventScroll: true });
    const entry = { panel: () => panelRef.current, close: () => requestRef.current(), modal: !side };
    stack.push(entry);
    lockScroll();
    if (stack.length === 1) document.addEventListener("keydown", onDocumentKeyDown);
    return () => {
      const index = stack.indexOf(entry);
      if (index >= 0) stack.splice(index, 1);
      lockScroll();
      if (stack.length === 0) document.removeEventListener("keydown", onDocumentKeyDown);
      if (dialog.open) dialog.close();
      // The opener may be gone (a form that closed after its action): fall back to the dialog underneath.
      if (opener?.isConnected) opener.focus({ preventScroll: true });
      else stack[stack.length - 1]?.panel()?.focus({ preventScroll: true });
    };
  }, [shown, side]);

  if (!shown) return null;

  // Esc is handled at the document level (topmost dialog only); this traps Tab inside a modal panel.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (side || event.key !== "Tab" || !panelRef.current) return;
    event.stopPropagation();
    const items = Array.from(panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
      (el) => el.offsetParent !== null || el === document.activeElement,
    );
    if (items.length === 0) {
      event.preventDefault();
      panelRef.current.focus();
      return;
    }
    const firstItem = items[0]!;
    const lastItem = items[items.length - 1]!;
    const active = document.activeElement;
    const inside = active instanceof Node && panelRef.current.contains(active);
    if (event.shiftKey && (active === firstItem || !inside)) {
      event.preventDefault();
      lastItem.focus();
    } else if (!event.shiftKey && (active === lastItem || !inside)) {
      event.preventDefault();
      firstItem.focus();
    }
  };

  const drawer = variant === "drawer";
  return createPortal(
    // Dialogs opened from inside this one are modals of their own.
    <SplitContext value={null}>
      <dialog
        ref={dialogRef}
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        // Escape is ours (above), with its exit and its `busy`.
        onCancel={(event) => {
          event.preventDefault();
          requestClose();
        }}
        onMouseDown={(event) => {
          // A click that starts on the backdrop itself (not one bubbling from a nested dialog) closes a drawer.
          if (drawer && !side && event.target === event.currentTarget) requestClose();
        }}
        className={cx(
          "m-0 max-w-none border-0 bg-transparent p-0 text-ink open:flex",
          side
            ? "static h-full max-h-full w-full"
            : cx("fixed inset-0 h-dvh max-h-dvh w-screen overflow-clip backdrop:bg-black/60", drawer ? "justify-end" : "items-center justify-center p-4"),
        )}
      >
        <div
          ref={panelRef}
          tabIndex={-1}
          onKeyDown={onKeyDown}
          data-motion={drawer ? "drawer" : "modal"}
          className={cx(
            "flex max-h-full min-w-0 flex-col bg-surface outline-none",
            side
              ? "h-full w-full border-l border-rule"
              : drawer
                ? "h-full w-full max-w-4xl border-l border-rule max-sm:max-w-none max-sm:border-l-0"
                : "max-h-[calc(100dvh-2rem)] w-full max-w-lg border border-rule",
            className,
          )}
        >
          <header className="flex items-start justify-between gap-4 border-b border-rule px-5 py-4">
            <div className="min-w-0 space-y-1">
              <h2 id={titleId} className="text-base font-semibold text-ink">
                {title}
              </h2>
              {description ? (
                <div id={descriptionId} className="text-sm leading-relaxed text-ink-2">
                  {description}
                </div>
              ) : null}
            </div>
            <button
              type="button"
              onClick={requestClose}
              className="shrink-0 p-1 text-muted transition hover:bg-surface-2 hover:text-ink focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
              aria-label={t("aml.close")}
            >
              <X className="size-4" aria-hidden />
            </button>
          </header>
          {/* `relative`: screen-reader text is absolutely placed, and must scroll with the content it belongs to. */}
          <div className="relative min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden">{children}</div>
          {/* Below what is being read: when a poll fails, nothing above it moves. */}
          {/* 20 px clear above it: what scrolls is cut off before the notice, never against it. */}
          <StaleNotice className="pt-5" />
          {footer ? (
            <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-rule px-5 py-3">{footer}</footer>
          ) : null}
        </div>
      </dialog>
    </SplitContext>,
    side ? slot! : document.body,
  );
}
