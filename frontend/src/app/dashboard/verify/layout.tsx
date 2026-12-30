import type { Metadata } from "next";
import { t } from "@/lib/i18n";

export const metadata: Metadata = {
  title: t("verify.verify_your_identity"),
  description:
    t("verify.identity_verification_in_four_steps_your"),
};

export default function VerifyLayout({ children }: { children: React.ReactNode }) {
  return children;
}
