"use client";

import { useState, type ReactNode } from "react";
import { useSettings } from "@/components/settings/Settings";
import { IconBank, IconClock, IconShield } from "@/components/ui/icons";
import { Card, CardHeader, Notice, Segmented, TabPanel } from "@/components/ui/primitives";

type Product = { name: string; icon: ReactNode; facts: string[]; terms: [string, string][] };

function ProductCard({ p }: { p: Product }) {
  const { t } = useSettings();
  return (
    <article className="card-inset flex flex-col gap-3 sm:flex-row sm:items-center">
      <span className="flex min-w-0 flex-1 items-center gap-3">
        <span className="icon-tile h-10 w-10">{p.icon}</span>
        <span className="min-w-0">
          <span className="block font-semibold">{p.name}</span>
          <span className="num mt-0.5 block text-sm text-haze">{p.facts.join(" · ")}</span>
        </span>
      </span>
      <dl className="grid flex-[1.3] gap-1 text-sm">
        {p.terms.map(([k, val]) => (
          <div key={k} className="flex justify-between gap-3">
            <dt className="text-haze">{k}</dt>
            <dd className="text-right text-lavender">{val}</dd>
          </div>
        ))}
      </dl>
      <button type="button" className="btn-secondary shrink-0" disabled title={t("common.notInBuild")}>
        {t("common.notInBuild")}
      </button>
    </article>
  );
}

export function BankCard() {
  const { t } = useSettings();
  const [tab, setTab] = useState<"demand" | "time">("demand");

  const demand: Product[] = [
    {
      name: t("earn.demandName"),
      icon: <IconShield />,
      facts: [t("earn.fullReserve"), t("earn.zeroYield")],
      terms: [
        [t("earn.termWithdraw"), t("earn.termWithdrawVal")],
        [t("earn.termCustody"), t("earn.termCustodyVal")],
        [t("earn.termLoss"), t("earn.termLossVal")],
      ],
    },
  ];

  const time: Product[] = [
    {
      name: t("earn.timeHoldName"),
      icon: <IconClock />,
      facts: [t("earn.fullReserve"), t("earn.zeroYield")],
      terms: [
        [t("earn.termDuration"), t("earn.termDurationVal")],
        [t("earn.termMaturity"), t("earn.termMaturityHold")],
        [t("earn.termBefore"), t("earn.termLocked")],
      ],
    },
    {
      name: t("earn.timeRoutedName"),
      icon: <IconClock />,
      facts: [t("earn.variableYield")],
      terms: [
        [t("earn.termDuration"), t("earn.termDurationVal")],
        [t("earn.termMaturity"), t("earn.termMaturityRouted")],
        [t("earn.termLossSingle"), t("earn.termLossSingleVal")],
      ],
    },
  ];

  return (
    <Card aria-labelledby="bank-title">
      <CardHeader
        icon={<IconBank />}
        title={<span id="bank-title">Sovereign Bank</span>}
        subtitle={t("earn.bankSubtitle")}
      />
      <Segmented
        idPrefix="bank"
        label={t("earn.depositType")}
        value={tab}
        onChange={setTab}
        options={[
          { value: "demand", label: t("earn.demandTab") },
          { value: "time", label: t("earn.timeTab") },
        ]}
        className="mb-4 w-full [&>button]:flex-1 sm:w-auto sm:[&>button]:flex-none"
      />
      <TabPanel idPrefix="bank" value="demand" active={tab === "demand"}>
        <div className="space-y-3">
          {demand.map((p) => (
            <ProductCard key={p.name} p={p} />
          ))}
        </div>
      </TabPanel>
      <TabPanel idPrefix="bank" value="time" active={tab === "time"}>
        <div className="space-y-3">
          {time.map((p) => (
            <ProductCard key={p.name} p={p} />
          ))}
        </div>
      </TabPanel>
      <Notice tone="info" className="mt-4">
        {t("earn.bankNotice")}
      </Notice>
    </Card>
  );
}
