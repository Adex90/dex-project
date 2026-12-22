"use client";

import Link from "next/link";
import { SettingsMenu, useSettings } from "@/components/settings/Settings";
import { SiteFooter } from "@/components/shell/Footer";
import { TestnetBadge } from "@/components/shell/TestnetBanner";
import { IconCheck, IconLock, IconShield, IconZap } from "@/components/ui/icons";
import { Logo, Mascot } from "@/components/ui/Mascot";

export default function Home() {
  const { t } = useSettings();

  const principles = [
    { name: t("landing.p1Name"), scope: t("landing.p1Scope"), Icon: IconShield, text: t("landing.p1Text") },
    { name: t("landing.p2Name"), scope: t("landing.p2Scope"), Icon: IconCheck, text: t("landing.p2Text") },
    { name: t("landing.p3Name"), scope: t("landing.p3Scope"), Icon: IconZap, text: t("landing.p3Text") },
    { name: t("landing.p4Name"), scope: t("landing.p4Scope"), Icon: IconLock, text: t("landing.p4Text") },
  ] as const;

  const flow: [string, string][] = [
    [t("landing.flow1Title"), t("landing.flow1Text")],
    [t("landing.flow2Title"), t("landing.flow2Text")],
    [t("landing.flow3Title"), t("landing.flow3Text")],
  ];

  return (
    <>
      <header className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-4 sm:px-6">
        <div className="flex items-center gap-2 sm:gap-3">
          <Logo compact />
          <TestnetBadge />
        </div>
        <div className="flex items-center gap-2">
          <SettingsMenu />
          <Link href="/trade/" className="btn-primary !px-5 !py-2.5 text-sm no-underline">
            {t("landing.launch")}
          </Link>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 pb-16 sm:px-6">
        <section className="grid items-center gap-10 pb-16 pt-8 md:grid-cols-[1.2fr_1fr] md:pt-16">
          <div>
            <p className="text-sm font-medium text-lavender">{t("landing.eyebrow")}</p>
            <h1 className="mt-4 text-balance text-4xl font-semibold leading-[1.1] tracking-tight sm:text-5xl">
              {t("landing.heroTitle")}
            </h1>
            <p className="mt-5 max-w-xl text-lg text-lavender">
              {t("landing.heroSub")}
            </p>
            <div className="mt-8 flex flex-wrap gap-3">
              <Link href="/trade/" className="btn-primary px-7 py-3.5 text-base no-underline">
                {t("landing.ctaTrade")}
              </Link>
              <Link href="/portfolio/#fair-launch" className="btn-secondary px-6 py-3.5 text-base no-underline">
                {t("landing.ctaFairLaunch")}
              </Link>
            </div>
          </div>
          <div className="mx-auto grid h-72 w-72 place-items-center sm:h-80 sm:w-80">
            <Mascot className="h-56 w-56 sm:h-64 sm:w-64" title={t("landing.mascotAlt")} float />
          </div>
        </section>

        <section aria-labelledby="flow-title" className="card">
          <h2 id="flow-title" className="text-xl font-semibold tracking-tight">{t("landing.flowTitle")}</h2>
          <ol className="mt-5 grid gap-4 md:grid-cols-3">
            {flow.map(([title, text], i) => (
              <li key={title} className="card-inset">
                <span className="num grid h-8 w-8 place-items-center rounded-full border border-line bg-plum-800 text-sm font-semibold text-ink">{i + 1}</span>
                <h3 className="mt-3 text-base font-semibold">{title}</h3>
                <p className="mt-1 text-sm text-lavender">{text}</p>
              </li>
            ))}
          </ol>
        </section>

        <section aria-labelledby="principles-title" className="mt-12">
          <h2 id="principles-title" className="text-xl font-semibold tracking-tight">{t("landing.principlesTitle")}</h2>
          <div className="mt-5 grid gap-4 sm:grid-cols-2">
            {principles.map(({ name, scope, text, Icon }) => (
              <article key={name} className="card surface-hover">
                <div className="flex items-center gap-3">
                  <span className="icon-tile h-10 w-10">
                    <Icon />
                  </span>
                  <div>
                    <h3 className="text-base font-semibold">{name}</h3>
                    <p className="eyebrow">{scope}</p>
                  </div>
                </div>
                <p className="mt-3 text-lavender">{text}</p>
              </article>
            ))}
          </div>
        </section>

        <p className="mt-16 text-center text-xs text-haze">{t("landing.disclaimer")}</p>
      </main>
      <SiteFooter />
    </>
  );
}
