import type { Metadata } from "next";

import { NotFoundExit } from "@/components/not-found-exit";
import { PublicShell } from "@/components/public/public-shell";
import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("shell.not_found.title") };

/** The public pages' header and links; the way back is the reader's own home, signed in or not. */
export default function NotFound() {
  return (
    <PublicShell signIn={false}>
      <div className="flex max-w-md flex-col items-start gap-5" data-testid="not-found">
        <div className="space-y-2">
          <h1 className="text-2xl font-semibold tracking-tight text-ink">{t("shell.not_found.title")}</h1>
          <p className="text-sm text-ink-2">{t("shell.not_found.body")}</p>
        </div>
        <NotFoundExit />
      </div>
    </PublicShell>
  );
}
