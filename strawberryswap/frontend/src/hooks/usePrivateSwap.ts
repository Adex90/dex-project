"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Address, Hex } from "viem";
import { darkPoolAbi, erc20Abi } from "@/lib/abi";
import { fetchInfo, getIntentStatus, NoteNotYetKnown, submitIntent, validateAutomatorUrl, type AutomatorIntentState } from "@/lib/automator";
import { getWalletClient, publicClient } from "@/lib/clients";
import { chain, config } from "@/lib/config";
import { errMsg } from "@/lib/format";
import { advances, applyRelayStates, browserStore, dropClosedOnChain, editQueue, isOpenRelayState, nowSec, queueKey, scheduleSettleSync, upsertOrder } from "@/lib/relayQueue";
import { chainHead, toJoinSplitArg } from "@/lib/shielded";
import { bigintToHex32 } from "@/zk/field";
import type { IntentState } from "@/zk/engine";
import type { IntentOpening } from "@/zk/notes";
import type { PoolState } from "./useDarkPool";
import { useIsoLayoutEffect } from "./useMotion";
import type { useShieldedWallet } from "./useShieldedWallet";

export interface Step {
  id: number;
  label: string;
  state: "active" | "done" | "error";
  detail?: string;
}

export interface TrackedIntent {
  commitment: bigint;
  receipt: string;
  state: AutomatorIntentState;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface SwapRequest {
  dir: 0 | 1; // asset sold: 0 = token0, 1 = token1
  amount: bigint;
  slippageBps: bigint;
  validitySec: number;
}

export interface LimitRequest {
  dir: 0 | 1;
  amount: bigint;
  minOut: bigint;
  validitySec: number;
}

export interface TwapRequest {
  dir: 0 | 1;
  totalAmount: bigint;
  slices: number;
  intervalSec: number;
  slippageBps: bigint;
}

/**
 * Orchestrates the three private operations. Every proof is generated in the prover worker; this hook only moves
 * public bundles between the worker, the user's wallet (transactions) and the Automator (intent opening).
 *
 *   deposit  : approve → proof → DarkPool.depositNote
 *   swap     : check Automator → proof → DarkPool.transferNote (creates the INTENT NOTE) → POST opening → poll
 *   withdraw : proof → DarkPool.withdrawNote
 */
export function usePrivateSwap(account: Address | undefined, w: ReturnType<typeof useShieldedWallet>, pool: PoolState | undefined) {
  const poolAddr = config.darkPool;
  const [steps, setSteps] = useState<Step[]>([]);
  const [busy, setBusy] = useState(false);
  const [tracked, setTracked] = useState<TrackedIntent[]>([]);
  const seq = useRef(0);
  // Where orders the relay has accepted are remembered across reloads (lib/relayQueue): per chain and pool.
  const qKey = poolAddr ? queueKey(chain.id, poolAddr) : undefined;
  const wRef = useRef(w);
  wRef.current = w;

  const begin = useCallback((label: string): number => {
    const id = ++seq.current;
    setSteps((s) => [...s, { id, label, state: "active" }]);
    return id;
  }, []);
  const end = useCallback((id: number, state: "done" | "error", detail?: string) => {
    setSteps((s) => s.map((x) => (x.id === id ? { ...x, state, ...(detail ? { detail } : {}) } : x)));
  }, []);

  /** Runs one labelled step; marks it done/error and rethrows so the flow stops. */
  const step = useCallback(
    async <T,>(label: string, fn: () => Promise<T>): Promise<T> => {
      const id = begin(label);
      try {
        const r = await fn();
        end(id, "done");
        return r;
      } catch (e) {
        end(id, "error", errMsg(e));
        throw e;
      }
    },
    [begin, end],
  );

  const guard = useCallback(
    async (fn: () => Promise<void>): Promise<void> => {
      if (busy) return;
      setBusy(true);
      try {
        await fn();
      } catch {
        /* the failing step already recorded the reason */
      } finally {
        setBusy(false);
      }
    },
    [busy],
  );

  const requireReady = useCallback(() => {
    if (!poolAddr || !account || !pool) throw new Error("connect a wallet and configure the pool");
    if (w.phase !== "ready") throw new Error("unlock the shielded wallet first");
    const wc = getWalletClient();
    if (!wc) throw new Error("no injected wallet");
    return { wc, poolAddr, account, pool };
  }, [account, pool, poolAddr, w.phase]);

  /** Sync, and refuse to prove against a tree that does not match the chain. */
  const freshState = useCallback(async () => {
    const st = await step("Syncing the note tree from chain events", async () => {
      const s = await w.sync();
      if (!s) throw new Error("sync unavailable");
      return s;
    });
    return st;
  }, [step, w]);

  // -------------------------------------------------------------------------------- deposit
  const deposit = useCallback(
    (assetId: 0 | 1, amount: bigint) =>
      guard(async () => {
        const { wc, poolAddr: pa, account: acct, pool: ps } = requireReady();
        const token = assetId === 0 ? ps.token0 : ps.token1;
        await step("Approving the token", async () => {
          const allowance = await publicClient.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [acct, pa] });
          if (allowance >= amount) return;
          const h = await wc.writeContract({ account: acct, address: token, abi: erc20Abi, functionName: "approve", args: [pa, amount] });
          await publicClient.waitForTransactionReceipt({ hash: h });
        });
        await freshState();
        const client = await w.prover.ensureReady();
        const bundle = await step("Generating the zero-knowledge proof (in your browser)", () => client.call("proveDeposit", { assetId: BigInt(assetId), amount, caller: acct }));
        await step("Sending depositNote", async () => {
          const h = await wc.writeContract({ account: acct, address: pa, abi: darkPoolAbi, functionName: "depositNote", args: [bundle.assetId, bundle.amount, toJoinSplitArg(bundle.js)] });
          await publicClient.waitForTransactionReceipt({ hash: h });
        });
        await step("Recovering the new note from chain events", async () => void (await w.sync()));
      }),
    [freshState, guard, requireReady, step, w],
  );

  // -------------------------------------------------------------------------------- swap
  const track = useCallback(
    (commitment: bigint, receipt: string, deadline: number) => {
      setTracked((t) => [...t.filter((x) => x.commitment !== commitment), { commitment, receipt, state: "queued" }]);
      if (qKey) editQueue(browserStore(), qKey, nowSec(), upsertOrder({ commitment: noteKey(commitment), receipt, state: "queued", queuedAt: Date.now(), deadline }));
    },
    [qKey],
  );

  const postOpening = useCallback(
    async (base: string, commitment: bigint, opening: IntentOpening) => {
      // The Automator syncs the chain on demand (rate-limited), so a just-created note may be unknown for a moment.
      let lastErr: unknown;
      for (let i = 0; i < 12; i++) {
        try {
          const receipt = await submitIntent(base, opening);
          track(commitment, receipt, opening.deadline);
          return;
        } catch (e) {
          lastErr = e;
          if (!(e instanceof NoteNotYetKnown)) throw e;
          await sleep(5000);
        }
      }
      throw lastErr instanceof Error ? lastErr : new Error("Automator never saw the note");
    },
    [track],
  );

  const swap = useCallback(
    (req: SwapRequest) =>
      guard(async () => {
        const { wc, poolAddr: pa, account: acct } = requireReady();
        const base = config.automatorUrl;
        if (!base) throw new Error("no Automator is configured in this build");
        // 1. Before anything is spent: is this a relay that implements the rules our circuits implement?
        const info = await step("Checking the Automator (batch key, parameters)", async () => {
          validateAutomatorUrl(base);
          return fetchInfo(base);
        });
        if (req.validitySec < info.epochSeconds * 2) {
          const id = begin("Validity window");
          end(id, "error", `must be at least two epochs (${info.epochSeconds * 2} s) so the intent can be batched before it expires`);
          throw new Error("validity too short");
        }
        await freshState();
        const client = await w.prover.ensureReady();

        // 2. Price protection: slippage bound from the current curve quote.
        const quote = await step("Quoting the pool", () => publicClient.readContract({ address: pa, abi: darkPoolAbi, functionName: "getAmountOut", args: [req.amount, req.dir === 0] }));
        const minOut = (quote * (10_000n - req.slippageBps)) / 10_000n;
        const head = await chainHead();
        const deadline = head.timestamp + BigInt(req.validitySec);

        // 3. The proof that moves funds into an intent note (owned by the unspendable batch key).
        const bundle = await step("Generating the zero-knowledge proof (in your browser)", () => client.call("proveIntent", { dir: req.dir, amount: req.amount, minOut, deadline }));
        try {
          await step("Sending transferNote (creates the shielded intent)", async () => {
            const h = await wc.writeContract({ account: acct, address: pa, abi: darkPoolAbi, functionName: "transferNote", args: [bundle.assetId, toJoinSplitArg(bundle.js)] });
            await publicClient.waitForTransactionReceipt({ hash: h });
          });
        } catch (e) {
          await client.call("release", { commitment: bundle.spentCommitment }); // tx failed: the note is still ours
          throw e;
        }
        await step("Recovering the intent from chain events", async () => void (await w.sync()));

        // 4. Hand the Automator the OPENING only (terms, no key). If this fails the funds are NOT lost: the intent
        //    can be resubmitted, and after its deadline it can be refunded.
        await step("Sending the intent to the Automator", () => postOpening(base, bundle.intentCommitment, bundle.opening));
      }),
    [begin, end, freshState, guard, postOpening, requireReady, step, w],
  );

  const limit = useCallback(
    (req: LimitRequest) =>
      guard(async () => {
        const { wc, poolAddr: pa, account: acct } = requireReady();
        const base = config.automatorUrl;
        if (!base) throw new Error("no Automator is configured in this build");
        const info = await step("Checking the Automator (batch key, parameters)", async () => {
          validateAutomatorUrl(base);
          return fetchInfo(base);
        });
        if (req.validitySec < info.epochSeconds * 2) {
          const id = begin("Validity window");
          end(id, "error", `must be at least two epochs (${info.epochSeconds * 2} s)`);
          throw new Error("validity too short");
        }
        await freshState();
        const client = await w.prover.ensureReady();
        const head = await chainHead();
        const deadline = head.timestamp + BigInt(req.validitySec);

        const bundle = await step("Generating limit order ZK proof (in your browser)", () =>
          client.call("proveIntent", { dir: req.dir, amount: req.amount, minOut: req.minOut, deadline }),
        );
        try {
          await step("Sending transferNote (creates shielded limit intent)", async () => {
            const h = await wc.writeContract({ account: acct, address: pa, abi: darkPoolAbi, functionName: "transferNote", args: [bundle.assetId, toJoinSplitArg(bundle.js)] });
            await publicClient.waitForTransactionReceipt({ hash: h });
          });
        } catch (e) {
          await client.call("release", { commitment: bundle.spentCommitment });
          throw e;
        }
        await step("Recovering limit intent from chain events", async () => void (await w.sync()));
        await step("Queueing limit order in Automator", () => postOpening(base, bundle.intentCommitment, bundle.opening));
      }),
    [begin, end, freshState, guard, postOpening, requireReady, step, w],
  );

  const twap = useCallback(
    (req: TwapRequest) =>
      guard(async () => {
        const { wc, poolAddr: pa, account: acct } = requireReady();
        const base = config.automatorUrl;
        if (!base) throw new Error("no Automator is configured in this build");
        const slices = Math.max(2, Math.min(12, Math.floor(req.slices)));
        const info = await step("Checking the Automator (batch key, parameters)", async () => {
          validateAutomatorUrl(base);
          return fetchInfo(base);
        });
        await freshState();
        const client = await w.prover.ensureReady();
        const head = await chainHead();
        const baseTs = head.timestamp;
        const stepSec = Math.max(req.intervalSec, info.epochSeconds);
        const baseSlice = req.totalAmount / BigInt(slices);
        if (baseSlice <= 0n) throw new Error("slice amount too small");

        let allocated = 0n;
        for (let k = 0; k < slices; k++) {
          const piece = k === slices - 1 ? req.totalAmount - allocated : baseSlice;
          allocated += piece;
          const tag = `TWAP ${k + 1}/${slices}`;
          const quote = await step(`${tag}: quoting slice`, () =>
            publicClient.readContract({ address: pa, abi: darkPoolAbi, functionName: "getAmountOut", args: [piece, req.dir === 0] }),
          );
          const minOut = (quote * (10_000n - req.slippageBps)) / 10_000n;
          const releaseOffset = k * stepSec;
          const deadline = baseTs + BigInt(releaseOffset + Math.max(stepSec * 2, info.epochSeconds * 3));
          const notBefore = k === 0 ? undefined : Number(baseTs) + releaseOffset;

          const bundle = await step(`${tag}: generating ZK proof`, () =>
            client.call("proveIntent", { dir: req.dir, amount: piece, minOut, deadline }),
          );
          try {
            await step(`${tag}: sending transferNote`, async () => {
              const h = await wc.writeContract({ account: acct, address: pa, abi: darkPoolAbi, functionName: "transferNote", args: [bundle.assetId, toJoinSplitArg(bundle.js)] });
              await publicClient.waitForTransactionReceipt({ hash: h });
            });
          } catch (e) {
            await client.call("release", { commitment: bundle.spentCommitment });
            throw e;
          }
          await step(`${tag}: syncing note tree`, async () => void (await w.sync()));
          const opening = notBefore !== undefined ? { ...bundle.opening, notBefore } : bundle.opening;
          await step(`${tag}: scheduling slice with Automator`, () => postOpening(base, bundle.intentCommitment, opening));
        }
      }),
    [freshState, guard, postOpening, requireReady, step, w],
  );

  /** Resubmit intents that exist on-chain but were never (successfully) handed to the Automator. */
  const resubmit = useCallback(
    () =>
      guard(async () => {
        const base = config.automatorUrl;
        if (!base || !w.prover.client) throw new Error("no Automator configured");
        const list = await w.prover.client.call("pendingOpenings", {});
        const known = new Set(tracked.filter((t) => t.state !== "dropped").map((t) => t.commitment)); // dropped: the relay lost it
        for (const p of list.filter((x) => !known.has(x.commitment))) await step("Resubmitting a pending intent", () => postOpening(base, p.commitment, p.opening));
      }),
    [guard, postOpening, step, tracked, w.prover.client],
  );

  // -------------------------------------------------------------------------------- withdraw
  const withdraw = useCallback(
    (commitment: bigint) =>
      guard(async () => {
        const { wc, poolAddr: pa, account: acct } = requireReady();
        await freshState();
        const client = await w.prover.ensureReady();
        const bundle = await step("Generating the zero-knowledge proof (in your browser)", () => client.call("proveWithdraw", { commitment, recipient: acct }));
        try {
          await step("Sending withdrawNote", async () => {
            const h = await wc.writeContract({ account: acct, address: pa, abi: darkPoolAbi, functionName: "withdrawNote", args: [bundle.assetId, bundle.amount, bundle.recipient, toJoinSplitArg(bundle.js)] });
            await publicClient.waitForTransactionReceipt({ hash: h });
          });
        } catch (e) {
          await client.call("release", { commitment: bundle.spentCommitment });
          throw e;
        }
        await step("Updating balances", async () => void (await w.sync()));
      }),
    [freshState, guard, requireReady, step, w],
  );

  // -------------------------------------------------------------------------------- relay status across reloads
  // Orders the relay accepted are kept in localStorage until they close (lib/relayQueue). Expired records go at load.
  useEffect(() => {
    if (qKey) editQueue(browserStore(), qKey, nowSec());
  }, [qKey]);

  // Each time the wallet catches up with the chain (unlock included): forget records of orders the chain shows closed,
  // and show the relay's status again for those still pending on-chain and before their deadline, so a reload does not
  // turn "relay: queued" into "not yet sent to a relay". A layout effect, so the first paint already has the status.
  useIsoLayoutEffect(() => {
    const intents = w.wallet?.intents;
    if (!intents || !qKey) return;
    const onChain = new Map<string, IntentState>(intents.map((i) => [noteKey(i.commitment), i.state]));
    const kept = editQueue(browserStore(), qKey, nowSec(), dropClosedOnChain(onChain));
    setTracked((cur) => {
      // An order the chain shows closed needs no more relay polling.
      let next = cur.map((x) => {
        const s = onChain.get(noteKey(x.commitment));
        return (s === "settled" || s === "refunded") && isOpenRelayState(x.state) ? { ...x, state: s } : x;
      });
      const have = new Set<string>(next.map((x) => noteKey(x.commitment)));
      const revived = kept.filter((o) => onChain.get(o.commitment) === "created" && !have.has(o.commitment));
      if (revived.length > 0) next = [...next, ...revived.map((o) => ({ commitment: BigInt(o.commitment), receipt: o.receipt, state: o.state }))];
      return next.length === cur.length && next.every((x, i) => x === cur[i]) ? cur : next;
    });
  }, [w.wallet, qKey]);

  // -------------------------------------------------------------------------------- status polling
  const polling = useRef(false); // one round of status requests at a time
  const followUps = useRef(new Set<() => void>());
  useEffect(() => {
    const pending = followUps.current;
    return () => pending.forEach((cancel) => cancel());
  }, []);

  useEffect(() => {
    const base = config.automatorUrl;
    const open = tracked.filter((t) => isOpenRelayState(t.state));
    // Only while the wallet is unlocked: the orders are shown, and a closed one is followed by a rescan, only then.
    if (!base || open.length === 0 || w.phase !== "ready") return;
    const t = setInterval(() => {
      if (polling.current) return;
      polling.current = true;
      void (async () => {
        try {
          const replies = await Promise.all(
            open.map(async (x) => {
              try {
                return { x, state: (await getIntentStatus(base, x.receipt)).state };
              } catch {
                return undefined;
              }
            }),
          );
          const moved = new Map<bigint, AutomatorIntentState>();
          for (const r of replies) if (r && advances(r.x.state, r.state)) moved.set(r.x.commitment, r.state);
          // Also drops records past their deadline, so one is cleared within a poll of expiring.
          if (qKey) editQueue(browserStore(), qKey, nowSec(), applyRelayStates(new Map([...moved].map(([c, st]) => [noteKey(c), st]))));
          if (moved.size === 0) return;
          setTracked((cur) =>
            cur.map((x) => {
              const st = moved.get(x.commitment);
              return st && advances(x.state, st) ? { ...x, state: st } : x;
            }),
          );
          const closed = [...moved].filter(([, st]) => st === "settled" || st === "refunded").map(([c]) => c);
          if (closed.length === 0) return;
          // The output note is on-chain now. Rescan at once, again shortly after, and once more if the note is still
          // missing (the relay's view of the chain can be ahead of this browser's RPC).
          const cancel = scheduleSettleSync(closed, {
            sync: () => wRef.current.sync(),
            current: () => wRef.current.wallet,
            active: () => wRef.current.phase === "ready",
            done: () => followUps.current.delete(cancel),
          });
          followUps.current.add(cancel);
          if (wRef.current.phase === "ready") await wRef.current.sync().catch(() => undefined);
        } finally {
          polling.current = false;
        }
      })();
    }, 10_000);
    return () => clearInterval(t);
  }, [tracked, w.phase, qKey]);

  return { steps, busy, tracked, deposit, swap, limit, twap, withdraw, resubmit, clearSteps: () => setSteps([]) };
}

export type PrivateSwap = ReturnType<typeof usePrivateSwap>;
export const noteKey = (c: bigint): Hex => bigintToHex32(c);
