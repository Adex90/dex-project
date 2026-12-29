"use client";

import { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { FileSignature } from "lucide-react";

import { Button } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import type { PendingAgreements } from "@/lib/api/types";
import { AGREEMENTS_PATH, AGREEMENTS_REQUIRED_EVENT, pendingAgreementsText } from "@/lib/legal";

/*
 * Agreements to accept before operating (migration 0039,
 * CONTRATOS_EXIGIR_ACEPTACION), on every dashboard page:
 *
 * - a notice while a version in force is still to be accepted, with the way to
 *   the Agreements page. Nothing shows while the server does not require it;
 * - a prompt, above whatever is open, when the server refuses an operation for
 *   it (403 CONTRATO_PENDIENTE; lib/api/client.ts announces it). Nothing was
 *   done.
 */
export function AgreementsGate({ token, forCompany }: { token: string; forCompany: boolean }) {
  const pathname = usePathname();
  const router = useRouter();
  const onAgreements = pathname === AGREEMENTS_PATH;
  const [view, setView] = useState<PendingAgreements | null>(null);
  const [refused, setRefused] = useState(0);
  const [prompting, setPrompting] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  // Read again on leaving the Agreements page, where they are accepted, and after a refusal.
  useEffect(() => {
    if (onAgreements) return;
    const controller = new AbortController();
    api.pendingAgreements(token, controller.signal).then(setView, () => undefined); // The server refuses what it must anyway.
    return () => controller.abort();
  }, [token, onAgreements, refused]);

  useEffect(() => {
    const onRefused = () => {
      setRefused((n) => n + 1);
      setPrompting(true);
    };
    window.addEventListener(AGREEMENTS_REQUIRED_EVENT, onRefused);
    return () => window.removeEventListener(AGREEMENTS_REQUIRED_EVENT, onRefused);
  }, []);

  // Mounted only while it is asked: closed, its heading would come before the page's own.
  useEffect(() => {
    if (prompting && dialog.current && !dialog.current.open) dialog.current.showModal();
  }, [prompting]);

  const text = view && !onAgreements ? pendingAgreementsText(view) : null;
  const who = forCompany ? "A treasury admin accepts them, acting for the company." : "Read and accept them to go on.";
  return (
    <>
      {text ? (
        <section
          aria-label="Agreements to accept"
          data-testid="agreements-notice"
          className="flex flex-col gap-3 border border-synthetic-yellow/40 bg-synthetic-yellow/5 p-4 sm:flex-row sm:items-center"
        >
          <FileSignature className="size-5 shrink-0 text-synthetic-yellow" aria-hidden />
          <p className="min-w-0 flex-1 text-sm text-ink">
            {text} <span className="text-ink-2">{who}</span>
          </p>
          <Link
            href={AGREEMENTS_PATH}
            className="inline-flex h-9 shrink-0 items-center justify-center self-start bg-accent px-4 text-sm font-medium text-accent-ink transition hover:brightness-110 focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none sm:self-auto"
          >
            Review agreements
          </Link>
        </section>
      ) : null}
      {prompting ? (
        <dialog
          ref={dialog}
          onClose={() => setPrompting(false)}
          aria-labelledby={titleId}
          data-testid="agreements-prompt"
          className="m-auto w-[min(28rem,calc(100vw-2rem))] border border-border bg-surface p-5 text-ink backdrop:bg-black/70"
        >
          <h2 id={titleId} className="text-base font-semibold">
            Accept the current agreements first
          </h2>
          <p className="mt-2 text-sm text-ink-2">
            Nothing was done. The current versions of the agreements this operation depends on are still to be accepted. {who}
          </p>
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Button type="button" size="sm" variant="secondary" onClick={() => dialog.current?.close()}>
              Not now
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => {
                dialog.current?.close();
                router.push(AGREEMENTS_PATH);
              }}
              data-testid="agreements-prompt-go"
            >
              Review agreements
            </Button>
          </div>
        </dialog>
      ) : null}
    </>
  );
}
