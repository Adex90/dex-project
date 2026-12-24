// The notice before somebody holds a token that its issuer can destroy (src/lib/issuerNote.ts), and that the two forms after
// which somebody holds one here do show it. Run: npm run test:unit
import { strict as assert } from "node:assert";
import { before, describe, it } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppState } from "../src/components/AppState";
import { issuerNote } from "../src/lib/issuerNote";

Object.assign(globalThis, { React }); // tsx compiles JSX to React.createElement; Next's components do not import it

const DAI = "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1";
const WETH = "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1";
const SAYS = "Sky, its issuer, can destroy DAI";

describe("which tokens have it", () => {
  it("DAI on Arbitrum One, however its address is written", () => {
    assert.equal(issuerNote(42161, DAI), "issuer.dai");
    assert.equal(issuerNote(42161, DAI.toLowerCase() as typeof DAI), "issuer.dai");
  });
  it("not another token, nor a test chain, nor a pool that has not been read yet", () => {
    assert.equal(issuerNote(42161, WETH), undefined);
    assert.equal(issuerNote(421614, DAI), undefined);
    assert.equal(issuerNote(31337, DAI), undefined);
    assert.equal(issuerNote(42161, undefined), undefined);
  });
});

describe("the forms, on a build for Arbitrum One", () => {
  let show: (form: "order" | "deposit", token0: string, token1: string) => string;

  before(async () => {
    process.env.NEXT_PUBLIC_CHAIN_ID = "42161"; // read once, when lib/config is loaded
    const { AppStateContext } = await import("../src/components/appStateContext");
    const { SettingsProvider } = await import("../src/components/settings/Settings");
    const { WalletModalProvider } = await import("../src/components/wallet/WalletModal");
    const { SwapCard } = await import("../src/components/trade/SwapCard");
    const { WalletCard } = await import("../src/components/trade/WalletCard");
    show = (form, token0, token1) => {
      const symbol = (t: string) => (t === DAI ? "DAI" : "WETH");
      // Only what the forms read before anybody touches them.
      const app = {
        ready: true,
        wallet: { account: "0x0000000000000000000000000000000000000001", chainOk: true, hasProvider: true },
        pool: {
          configured: true,
          requestQuote: async () => undefined,
          state: { token0, token1, symbol0: symbol(token0), symbol1: symbol(token1), token2: "0x0000000000000000000000000000000000000003", symbol2: "BERRY", spot: 10n ** 18n },
        },
        shielded: { phase: "ready", inSync: true, prover: { status: { phase: "idle" } }, wallet: { notes: [], pubKey: 1n, treeSize: 0 } },
        swapper: { busy: false, steps: [], tracked: [] },
      } as unknown as AppState;
      const page = (children: React.ReactNode) => (
        <SettingsProvider>
          <AppStateContext.Provider value={app}>
            <WalletModalProvider>{children}</WalletModalProvider>
          </AppStateContext.Provider>
        </SettingsProvider>
      );
      return renderToStaticMarkup(page(form === "order" ? <SwapCard /> : <WalletCard />));
    };
  });

  // Untouched, the order pays out token1 and the deposit is of token0.
  it("an order that pays out DAI says it, just before its button, and one that pays out WETH does not", () => {
    const html = show("order", WETH, DAI);
    assert.equal(html.split(SAYS).length, 2);
    assert.match(html, /Your WETH and BERRY would not be touched\.<\/p><button/);
    assert.ok(!show("order", DAI, WETH).includes(SAYS));
  });
  it("so does a deposit of DAI, and one of WETH does not", () => {
    const html = show("deposit", DAI, WETH);
    assert.equal(html.split(SAYS).length, 2);
    assert.match(html, /Your WETH and BERRY would not be touched\.<\/p><button/);
    assert.ok(!show("deposit", WETH, DAI).includes(SAYS));
  });
});
