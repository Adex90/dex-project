import { ShieldCheck } from "lucide-react";

import { Brand } from "@/components/brand";
import { SkipLink } from "@/components/skip-link";
import { t } from "@/lib/i18n";

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center px-4 py-10">
      <SkipLink />
      <div className="w-full max-w-md space-y-6">
        <div className="flex justify-center">
          <Brand tagline />
        </div>
        <main id="contenido" tabIndex={-1} className="bg-surface p-4 sm:p-8">
          {children}
        </main>
        <p className="flex items-center justify-center gap-1.5 text-xs text-muted">
          <ShieldCheck className="size-3.5" aria-hidden />
          {t("auth.hashed")}
        </p>
      </div>
    </div>
  );
}
