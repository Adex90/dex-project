// The testnet's tokens (src/lib/faucet.ts, src/components/trade/TestTokensCard.tsx): when a faucet pays, which builds have
// one, and what the page offers. The transaction itself is tested in e2e/run.mjs. Run: npm run test:unit
import { strict as assert } from "node:assert";
import { before, describe, it } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppState } from "../src/components/AppState";
import { faucetsOf, pays, waitText, type Faucet } from "../src/lib/faucet";

Object.assign(globalThis, { React }); // tsx compiles JSX to React.createElement; Next's components do not import it
// Read once, when lib/config is loaded: the testnet, with its two tokens
const tWETH = "0x766A5cDa9d43e96464ed79f7bfbDE9F092d22104", tUSD = "0xBa4EAdb4E18e44915A169951384B2abdF8508E37";
Object.assign(process.env, { NEXT_PUBLIC_CHAIN_ID: "421614", NEXT_PUBLIC_TWETH_ADDRESS: tWETH, NEXT_PUBLIC_TUSD_ADDRESS: tUSD });

const T = 1_900_000_000;
const E = 10n ** 18n;
const faucet = (x: Partial<Faucet> = {}): Faucet => ({ amount: E, left: 100_000n * E, nextAt: 0, ...x });

describe("when a faucet pays: TestToken.faucet()'s own rule", () => {
  it("the first time, and from the second in which its day is over", () => {
    assert.equal(pays(faucet(), T), "yes");
    assert.equal(pays(faucet({ nextAt: T }), T), "yes", "block.timestamp < nextAt reverts, and not when they are the same");
    assert.deepEqual(pays(faucet({ nextAt: T + 1 }), T), { inSeconds: 1 });
  });
  it("while it has one more payment left", () => {
    assert.equal(pays(faucet({ left: E }), T), "yes");
    assert.equal(pays(faucet({ left: E - 1n }), T), "empty");
    assert.deepEqual(pays(faucet({ left: 0n, nextAt: T + 60 }), T), { inSeconds: 60 }, "in the contract's order");
  });
  it("says how long is left, and never less than it is", () => {
    assert.deepEqual([86_400, 82_801, 82_800, 3_601].map(waitText), ["24 h", "24 h", "23 h", "2 h"]);
    assert.deepEqual([3_600, 3_541, 61, 60, 1].map(waitText), ["60 min", "60 min", "2 min", "1 min", "1 min"]);
  });
});

describe("which builds have one", () => {
  it("a testnet's, for each token it knows", () => {
    assert.deepEqual(faucetsOf({ testnet: true, faucets: { tWETH, tUSD } }), [{ symbol: "tWETH", address: tWETH }, { symbol: "tUSD", address: tUSD }]);
    assert.deepEqual(faucetsOf({ testnet: true, faucets: { tWETH: undefined, tUSD } }), [{ symbol: "tUSD", address: tUSD }]);
  });
  it("never a mainnet's, whose real tokens come under the same names", () => {
    assert.deepEqual(faucetsOf({ testnet: false, faucets: { tWETH, tUSD } }), []);
  });
});

describe("what the page offers", () => {
  let show: (x?: { eth?: Partial<Faucet>; account?: boolean; ready?: boolean; pending?: boolean; loading?: boolean; error?: string; configured?: boolean }) => string;
  let banner: () => string;

  before(async () => {
    const { AppStateContext } = await import("../src/components/appStateContext");
    const { SettingsProvider } = await import("../src/components/settings/Settings");
    const { TestTokensCard } = await import("../src/components/trade/TestTokensCard");
    const { TestnetBanner } = await import("../src/components/shell/TestnetBanner");
    const { WalletModalProvider } = await import("../src/components/wallet/WalletModal");
    const { FAUCETS } = await import("../src/hooks/useFaucets");
    assert.deepEqual(FAUCETS.map((f) => f.address), [tWETH, tUSD], "this build's own");
    banner = () => renderToStaticMarkup(<SettingsProvider><TestnetBanner /></SettingsProvider>);
    show = (x = {}) => {
      const tokens = [
        { ...faucet(x.eth), symbol: "tWETH", address: tWETH, balance: 3n * E },
        { ...faucet({ amount: 5_000n * E, left: 10n ** 27n }), symbol: "tUSD", address: tUSD, balance: 0n },
      ];
      const app = {
        wallet: { account: x.account === false ? undefined : "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" },
        ready: x.ready ?? true,
        faucets: { configured: x.configured ?? true, state: x.loading || x.error ? undefined : { now: T, tokens }, error: x.error, tx: x.pending ? { kind: "pending", label: "Get 1 tWETH" } : { kind: "idle" } },
      } as unknown as AppState; // only what the card reads
      return renderToStaticMarkup(<SettingsProvider><AppStateContext.Provider value={app}><WalletModalProvider><TestTokensCard /></WalletModalProvider></AppStateContext.Provider></SettingsProvider>);
    };
  });
  const button = (html: string, text: string) => html.match(new RegExp(`<button[^>]*>${text}</button>`))?.[0];
  const enabled = (html: string, text: string) => { const b = button(html, text); assert.ok(b, `no button "${text}"`); return !b.includes("disabled"); };

  it("one button for each token, with what it pays, and what the wallet has", () => {
    const html = show();
    assert.ok(enabled(html, "Get 1 tWETH") && enabled(html, "Get 5,000 tUSD"));
    assert.match(html, /in your wallet: 3</);
    assert.match(html, /id="test-tokens"/, "where the banner's link leads");
  });
  it("when the next one is, for the token that was taken today and not for the other", () => {
    const html = show({ eth: { nextAt: T + 80_000 } });
    assert.ok(!enabled(html, "Again in 23 h") && enabled(html, "Get 5,000 tUSD"));
    assert.ok(!enabled(show({ eth: { left: 0n } }), "None left"));
  });
  it("nothing to press on another network, or while a transaction waits", () => {
    for (const x of [{ ready: false }, { pending: true }]) assert.ok(!enabled(show(x), "Get 1 tWETH") && !enabled(show(x), "Get 5,000 tUSD"));
    assert.match(show({ pending: true }), /confirm in wallet/);
  });
  it("without a wallet, a way to connect one; without an answer from the chain, why", () => {
    assert.match(show({ account: false }), /Connect a wallet to get them/);
    assert.match(show({ loading: true }), /Loading the test tokens/);
    assert.match(show({ error: "HTTP request failed." }), /HTTP request failed/);
  });
  it("nothing at all in a build without faucets", () => assert.equal(show({ configured: false }), ""));
  it("the banner on every page leads there, and no longer to an explorer that may not know the token's code", () => {
    assert.match(banner(), /<a[^>]*href="\/trade\/?#test-tokens"[^>]*>Get test tokens<\/a>/);
    assert.ok(!banner().includes("writeContract"));
  });
});
