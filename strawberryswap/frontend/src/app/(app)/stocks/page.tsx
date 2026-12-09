"use client";

import { useState } from "react";
import { useApp } from "@/components/AppState";
import { MarketChart } from "@/components/markets/MarketChart";
import { MarketRail, SyntheticTicker, useSyntheticFeed } from "@/components/markets/MarketStrip";
import { useSettings } from "@/components/settings/Settings";
import { useSynthPositions } from "@/components/stocks/positions";
import { PositionCard, PositionsCard } from "@/components/stocks/SyntheticTrading";
import { IconInfo, IconStocks } from "@/components/ui/icons";
import { Card, CardHeader, PageHeader, Segmented, SurfaceNote } from "@/components/ui/primitives";
import { useWalletModal } from "@/components/wallet/WalletModal";
import { useNow } from "@/hooks/useUi";
import { SYNTH_CATEGORIES, SYNTH_MARKETS, synthMarket, type SynthCategory } from "@/lib/synthetic";

type Category = "all" | SynthCategory;

const STEPS: [string, string][] = [
  ["Pick a side", "A long gains when the index rises, a short when it falls. Each is one side of a fully collateralised pair on a capped index."],
  ["Capped payoff", "A side is worth between 0 and twice its collateral: a long caps at twice the entry index, where a short is worth nothing. 1×, no leverage, no liquidation."],
  ["Settle on proof", "On mainnet a pair's collateral is split at expiry at a zk-DECO-attested index; with no valid proof, both sides get their collateral back. On this testnet, prices and settlement are simulated."],
];

export default function StocksPage() {
  const { t } = useSettings();
  const { wallet } = useApp();
  const { openWallet } = useWalletModal();
  const now = useNow(2_000);
  const [category, setCategory] = useState<Category>("all");
  const [symbol, setSymbol] = useState("NVDA");
  const { positions, open, close, persisted } = useSynthPositions(wallet.account);

  const markets = SYNTH_MARKETS.filter((m) => category === "all" || m.category === category);
  const market = synthMarket(symbol) ?? SYNTH_MARKETS[0]!;
  const feed = useSyntheticFeed(market)!;

  const pickCategory = (c: Category) => {
    setCategory(c);
    const visible = SYNTH_MARKETS.filter((m) => c === "all" || m.category === c);
    if (!visible.some((m) => m.symbol === symbol) && visible[0]) setSymbol(visible[0].symbol);
  };

  return (
    <>
      <PageHeader title={t("page.stocks.title")} subtitle={t("page.stocks.subtitle")} />
      <SurfaceNote icon={<IconInfo />} className="mb-6">
        Testnet simulation. Index prices on this page come from a simulated testnet oracle: a deterministic feed generated in your browser, the
        same for everyone at the same moment. They are not market data. No synthetic-market contract is deployed in this build, so positions are
        simulated too and no funds move.
      </SurfaceNote>

      <section aria-labelledby="synth-markets-title">
        <MarketRail
          title="Markets"
          titleId="synth-markets-title"
          deps={[category]}
          right={<Segmented label="Market category" value={category} onChange={pickCategory} options={SYNTH_CATEGORIES} />}
        >
          {markets.map((m) => (
            <SyntheticTicker key={m.symbol} market={m} now={now} selected={m.symbol === market.symbol} onSelect={() => setSymbol(m.symbol)} />
          ))}
        </MarketRail>
      </section>

      <div className="mt-4 grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_24rem]">
        <MarketChart feed={feed} className="" />
        <PositionCard market={market} now={now} account={wallet.account} onConnect={openWallet} onOpen={open} />
      </div>

      <PositionsCard className="mt-6" positions={positions} now={now} account={wallet.account} persisted={persisted} onClose={close} />

      <Card className="mt-6" aria-labelledby="rwa-title">
        <CardHeader icon={<IconStocks />} title={<span id="rwa-title">How synthetic positions work</span>} subtitle="Long/short index pairs with 100% collateral" />
        <ol className="grid gap-3 md:grid-cols-3">
          {STEPS.map(([title, text], i) => (
            <li key={title} className="card-inset">
              <span className="num grid h-8 w-8 place-items-center rounded-full border border-line bg-plum-800 text-sm font-semibold text-ink">{i + 1}</span>
              <h3 className="mt-3 font-semibold">{title}</h3>
              <p className="mt-1 text-sm text-lavender">{text}</p>
            </li>
          ))}
        </ol>
      </Card>
    </>
  );
}
