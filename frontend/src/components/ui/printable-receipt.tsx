"use client";

import { Printer } from "lucide-react";

import { BRAND_DESCRIPTOR } from "@/components/brand";
import { PrintCopy } from "@/components/documents/document-dialog";
import { Button } from "@/components/ui/primitives";
import { t } from "@/lib/i18n";

/** One line of a receipt: what, and its value. */
export type ReceiptRow = readonly [label: string, value: string];

/**
 * "Print receipt", and the sheet it prints: the same lines the screen shows,
 * alone on paper (the browser saves it as a PDF too).
 */
export function PrintableReceipt({ title, rows }: { title: string; rows: readonly ReceiptRow[] }) {
  return (
    <>
      <Button type="button" variant="secondary" className="w-full" onClick={() => window.print()} data-testid="receipt-print">
        <Printer className="size-4" aria-hidden />{" "}{t("ui.print_receipt")}
      </Button>
      <PrintCopy>
        <p className="text-sm font-semibold tracking-wide uppercase">Synthetic Capital</p>
        <p className="text-xs">{BRAND_DESCRIPTOR}</p>
        <h1 className="mt-6 border-b-2 border-ink pb-2 text-xl font-semibold">{title}</h1>
        <dl data-testid="receipt-paper">
          {rows.map(([label, value]) => (
            <div key={label} className="flex justify-between gap-6 border-b border-rule py-2 text-sm">
              <dt>{label}</dt>
              <dd className="text-right break-all tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      </PrintCopy>
    </>
  );
}
