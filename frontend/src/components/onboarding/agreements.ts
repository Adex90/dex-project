/**
 * The agreements a customer accepts when submitting the verification
 * (migration 0017): the account and custody agreement with Synthetic Capital,
 * S.A.P.I. de C.V., the privacy notice and the sworn statement. The backend
 * records the version in force (`contratos_vigentes` of the file) and sets
 * the instant itself, next to the IP and browser of the submission: a simple
 * electronic signature.
 *
 * Plain-language summaries for the review step; the legal texts are the
 * documents of that version. Client screens never use the words of an AML
 * hold (e2e/aml.mjs TIP_OFF).
 *
 * The wording lives in the dictionary (lib/i18n/agreements.ts), its English
 * word for word; the Spanish there waits for Legal's sign-off (art. 105 LIC,
 * risk 70, docs/legal-copy-review-pr4.md).
 *
 * Pure data and functions with relative `.ts` imports, so `node --test` runs them.
 */

import type { AceptacionContratos, DocumentoContrato } from "../../lib/api/types.ts";
import { t } from "../../lib/i18n/index.ts";

export interface Agreement {
  id: DocumentoContrato;
  title: string;
  /** The checkbox's label. */
  accept: string;
  /** What it says, in a few lines. */
  points: readonly string[];
}

export const AGREEMENTS: readonly Agreement[] = [
  {
    id: "CONTRATO_CUENTA",
    title: t("agreements.account.title"),
    accept: t("agreements.account.accept"),
    points: [
      t("agreements.account.point1"),
      t("agreements.account.point2"),
      t("agreements.account.point3"),
      t("agreements.account.point4"),
      t("agreements.account.point5"),
    ],
  },
  {
    id: "AVISO_PRIVACIDAD",
    title: t("agreements.privacy.title"),
    accept: t("agreements.privacy.accept"),
    points: [
      t("agreements.privacy.point1"),
      t("agreements.privacy.point2"),
      t("agreements.privacy.point3"),
    ],
  },
  {
    id: "DECLARACION_VERACIDAD",
    title: t("agreements.statement.title"),
    accept: t("agreements.statement.accept"),
    points: [
      t("agreements.statement.point1"),
      t("agreements.statement.point2"),
      t("agreements.statement.point3"),
    ],
  },
];

/** What POST /kyc/verificar takes, once every agreement is accepted; null until then. */
export function acceptanceFor(version: string, accepted: ReadonlySet<DocumentoContrato>): AceptacionContratos | null {
  if (AGREEMENTS.some((a) => !accepted.has(a.id))) return null;
  return { version, documentos: AGREEMENTS.map((a) => a.id) };
}
