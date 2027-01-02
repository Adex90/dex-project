import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";

import { ComplianceContact } from "@/components/compliance-contact";
import { PublicHeading, PublicShell } from "@/components/public/public-shell";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

export const metadata: Metadata = { title: t("public.help.title") };

export default function HelpPage() {
  return (
    <PublicShell>
      <PublicHeading title={t("public.help.title")} />
      <div className="max-w-2xl divide-y divide-rule border-y border-rule">
        <Topic title={t("public.help.password_title")} body={t("public.help.password_body")} href="/auth/forgot-password" action={t("public.help.password_link")} />
        <Topic title={t("public.help.transfer_title")} body={t("public.help.transfer_body")} />
        <Topic title={t("public.help.reserve_title")} body={t("public.help.reserve_body")} href="/reserva" action={t("public.help.reserve_link")} />
        <Topic title={t("public.help.status_title")} body={t("public.help.status_body")} href="/estado" action={t("public.help.status_link")} />
        <section className="space-y-2 py-6">
          <h2 className="text-lg font-semibold text-ink">{t("public.help.contact_title")}</h2>
          <p className="text-sm leading-relaxed text-ink-2">
            {tx("public.help.contact", { mark: <ComplianceContact className="text-ink underline underline-offset-2" /> })}
          </p>
        </section>
      </div>
    </PublicShell>
  );
}

function Topic({ title, body, href, action }: { title: string; body: ReactNode; href?: string; action?: string }) {
  return (
    <section className="space-y-2 py-6">
      <h2 className="text-lg font-semibold text-ink">{title}</h2>
      <p className="text-sm leading-relaxed text-ink-2">{body}</p>
      {href ? (
        <Link href={href} className="inline-block py-1 text-sm font-medium text-ink underline underline-offset-4">
          {action}
        </Link>
      ) : null}
    </section>
  );
}
