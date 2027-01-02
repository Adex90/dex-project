import { t } from "@/lib/i18n";

/** The first stop of the keyboard: past the header and navigation, to the page itself (`id="contenido"`). */
export function SkipLink() {
  return (
    <a
      href="#contenido"
      className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:bg-action focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-action-ink"
      data-testid="skip-link"
    >
      {t("ui.skip_to_content")}
    </a>
  );
}
