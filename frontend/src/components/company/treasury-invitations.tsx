"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowRight, Building2 } from "lucide-react";

import { api } from "@/lib/api/endpoints";
import type { PapelPropio } from "@/lib/api/types";
import { ROLE_LABELS, TREASURY_PATH } from "@/lib/company";
import { t } from "@/lib/i18n";

/*
 * An individual's waiting invitations to companies' treasuries (migration
 * 0036), as a notice at the top of the dashboard that leads to the treasury
 * page. Nothing tells the person otherwise: the company only names their
 * email. Read when the dashboard opens and on leaving the treasury page
 * (where they answer); never shown there, nor without an invitation.
 */
export function TreasuryInvitations({ token }: { token: string }) {
  const pathname = usePathname();
  const onTreasury = pathname === TREASURY_PATH;
  const [pending, setPending] = useState<PapelPropio[]>([]);

  useEffect(() => {
    if (onTreasury) return;
    const controller = new AbortController();
    api.treasuryRoles(token, controller.signal).then(
      (view) => setPending(view.papeles.filter((p) => p.estado === "PENDIENTE")),
      // Optional: the treasury page itself says why the roles could not be read.
      () => undefined,
    );
    return () => controller.abort();
  }, [token, onTreasury]);

  if (onTreasury || pending.length === 0) return null;
  const [first] = pending;
  const text =
    pending.length > 1 || !first
      ? t("treasury.companies_invited_you_to_take_part", { length: pending.length })
      : first.es_representante
        ? t("treasury.named_you_its_legal_representative", { razon_social: first.empresa.razon_social })
        : t("treasury.invited_you_to_its_treasury_as", { razon_social: first.empresa.razon_social, ROLE_LABELS: ROLE_LABELS[first.rol] });

  return (
    <section
      aria-label={t("treasury.treasury_invitations")}
      data-testid="treasury-invitations-notice"
      className="flex flex-col gap-3 border border-synthetic-yellow/40 bg-synthetic-yellow/5 p-4 sm:flex-row sm:items-center"
    >
      <span className="flex size-9 shrink-0 items-center justify-center bg-synthetic-yellow/15 text-synthetic-yellow">
        <Building2 className="size-4" aria-hidden />
      </span>
      <p className="min-w-0 flex-1 text-sm text-ink">
        {text} <span className="text-ink-2">{t("treasury.review_it_to_accept_or_decline")}</span>
      </p>
      <Link
        href={TREASURY_PATH}
        className="inline-flex h-9 shrink-0 items-center justify-center gap-2 self-start rounded-lg bg-accent px-4 text-sm font-medium text-accent-ink shadow-sm transition hover:brightness-110 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-bg focus-visible:outline-none sm:self-auto"
      >
        {t("treasury.review")}
        <ArrowRight className="size-4" aria-hidden />
      </Link>
    </section>
  );
}
