"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Address, Hex } from "viem";
import { darkPoolAbi, erc20Abi } from "@/lib/abi";
import { fetchInfo, getIntentStatus, NoteNotYetKnown, submitIntent, type AutomatorIntentState, type Relay } from "@/lib/automator";
import { confirmTx, getWalletClient, publicClient } from "@/lib/clients";
import { chain, config } from "@/lib/config";
import { isExpired } from "@/lib/cutoff";
import { errMsg } from "@/lib/format";
import { NO_ORACLE_BOUND, oracleBound, type BatchRules } from "@/lib/oracleCheck";
import { takeBack } from "@/lib/refund";
import { applyRelayStates, browserStore, dropClosedOnChain, editQueue, isOpenRelayState, moves, nowSec, queueKey, scheduleSettleSync, upsertOrder } from "@/lib/relayQueue";
import { chainHead, spentAmong, toJoinSplitArg } from "@/lib/shielded";
import { refunds } from "@/zk/availability";
import type { BatchContext } from "@/zk/batch";
import { bigintToHex32 } from "@/zk/field";
import type { IntentState } from "@/zk/engine";
import type { IntentOpening } from "@/zk/notes";
import type { AssetId, PoolState } from "./useDarkPool";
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

/**
 * What protects a market order: its least payout, from the pool's quote now, and how far below the oracle's price it may be
 * paid when it settles (lib/oracleCheck).
 */
async function marketBounds(pool: Address, dir: 0 | 1, amount: bigint, slippageBps: bigint): Promise<{ minOut: bigint; maxSlipBps: bigint }> {
  const c = { address: pool, abi: darkPoolAbi } as const;
  const [quote, spot] = await Promise.all([
    publicClient.readContract({ ...c, functionName: "getAmountOut", args: [amount, dir === 0] }),
    publicClient.readContract({ ...c, functionName: "spotPrice" }),
  ]);
  return { minOut: (quote * (10_000n - slippageBps)) / 10_000n, maxSlipBps: oracleBound(dir, amount, quote, spot, slippageBps) };
}

/** What the proof of a batch says of the pool as it is now (DarkPool.settleBatch). */
async function batchContext(pool: Address, rules: BatchRules, now: bigint): Promise<BatchContext> {
  const c = { address: pool, abi: darkPoolAbi } as const;
  const [[x, y], size] = await Promise.all([
    publicClient.readContract({ ...c, functionName: "effectiveReserves" }),
    publicClient.readContract({ ...c, functionName: "batchSize" }),
  ]);
  return { x, y, feeBps: rules.feeBps, minSwaps: BigInt(rules.minSwaps), size: Number(size), now };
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
 *   refund   : proof of a batch with expired orders alone → DarkPool.settleBatch. The relay's part of a swap that ended
 *              without one, for when there is no relay.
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

  /** What an order needs before anything is spent: a pool that settles this build's orders, and a relay that makes them. */
  const requireOrders = useCallback(async () => {
    const r = requireReady();
    const relay = config.relay;
    if (!relay) throw new Error("no Automator is configured in this build");
    const info = await step("Checking the Automator (batch key, parameters)", async () => {
      if (!r.pool.rules) throw new Error("this pool settles batches of an earlier version: withdraw from it, new orders are for the new pool");
      return fetchInfo(relay);
    });
    return { ...r, relay, info };
  }, [requireReady, step]);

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
    (assetId: AssetId, amount: bigint) =>
      guard(async () => {
        const { wc, poolAddr: pa, account: acct, pool: ps } = requireReady();
        await step("Approving the token", async () => {
          const token = [ps.token0, ps.token1, ps.token2][assetId];
          if (!token) throw new Error("this pool does not take that token");
          const allowance = await publicClient.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [acct, pa] });
          if (allowance >= amount) return;
          const h = await wc.writeContract({ account: acct, address: token, abi: erc20Abi, functionName: "approve", args: [pa, amount] });
          await confirmTx(h);
        });
        await freshState();
        const client = await w.prover.ensureReady();
        const bundle = await step("Generating the zero-knowledge proof (in your browser)", () => client.call("proveDeposit", { assetId: BigInt(assetId), amount, caller: acct }));
        await step("Sending depositNote", async () => {
          const h = await wc.writeContract({ account: acct, address: pa, abi: darkPoolAbi, functionName: "depositNote", args: [bundle.assetId, bundle.amount, toJoinSplitArg(bundle.js)] });
          await confirmTx(h);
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
    async (relay: Relay, commitment: bigint, opening: IntentOpening) => {
      // The Automator syncs the chain on demand (rate-limited), so a just-created note may be unknown for a moment.
      let lastErr: unknown;
      for (let i = 0; i < 12; i++) {
        try {
          const receipt = await submitIntent(relay, opening);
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
        // 1. Before anything is spent: do the pool and the relay implement the rules our circuits implement?
        const { wc, poolAddr: pa, account: acct, relay, info } = await requireOrders();
        if (req.validitySec < info.epochSeconds * 2) {
          const id = begin("Validity window");
          end(id, "error", `must be at least two epochs (${info.epochSeconds * 2} s) so the intent can be batched before it expires`);
          throw new Error("validity too short");
        }
        await freshState();
        const client = await w.prover.ensureReady();

        // 2. Price protection, from the current curve quote and the oracle.
        const bounds = await step("Quoting the pool", () => marketBounds(pa, req.dir, req.amount, req.slippageBps));
        const head = await chainHead();
        const deadline = head.timestamp + BigInt(req.validitySec);

        // 3. The proof that moves funds into an intent note (owned by the unspendable batch key).
        const bundle = await step("Generating the zero-knowledge proof (in your browser)", () => client.call("proveIntent", { dir: req.dir, amount: req.amount, ...bounds, deadline }));
        try {
          await step("Sending transferNote (creates the shielded intent)", async () => {
            const h = await wc.writeContract({ account: acct, address: pa, abi: darkPoolAbi, functionName: "transferNote", args: [bundle.assetId, toJoinSplitArg(bundle.js)] });
            await confirmTx(h);
          });
        } catch (e) {
          await client.call("release", { commitment: bundle.spentCommitment }); // tx failed: the note is still ours
          throw e;
        }
        await step("Recovering the intent from chain events", async () => void (await w.sync()));

        // 4. Hand the Automator the OPENING only (terms, no key). If this fails the funds are NOT lost: the intent
        //    can be resubmitted, and after its deadline it can be refunded.
        await step("Sending the intent to the Automator", () => postOpening(relay, bundle.intentCommitment, bundle.opening));
      }),
    [begin, end, freshState, guard, postOpening, requireOrders, step, w],
  );

  const limit = useCallback(
    (req: LimitRequest) =>
      guard(async () => {
        const { wc, poolAddr: pa, account: acct, relay, info } = await requireOrders();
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
          client.call("proveIntent", { dir: req.dir, amount: req.amount, minOut: req.minOut, maxSlipBps: NO_ORACLE_BOUND, deadline }), // its price is its bound
        );
        try {
          await step("Sending transferNote (creates shielded limit intent)", async () => {
            const h = await wc.writeContract({ account: acct, address: pa, abi: darkPoolAbi, functionName: "transferNote", args: [bundle.assetId, toJoinSplitArg(bundle.js)] });
            await confirmTx(h);
          });
        } catch (e) {
          await client.call("release", { commitment: bundle.spentCommitment });
          throw e;
        }
        await step("Recovering limit intent from chain events", async () => void (await w.sync()));
        await step("Queueing limit order in Automator", () => postOpening(relay, bundle.intentCommitment, bundle.opening));
      }),
    [begin, end, freshState, guard, postOpening, requireOrders, step, w],
  );

  const twap = useCallback(
    (req: TwapRequest) =>
      guard(async () => {
        const { wc, poolAddr: pa, account: acct, relay, info } = await requireOrders();
        const slices = Math.max(2, Math.min(12, Math.floor(req.slices)));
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
          const bounds = await step(`${tag}: quoting slice`, () => marketBounds(pa, req.dir, piece, req.slippageBps));
          const releaseOffset = k * stepSec;
          const deadline = baseTs + BigInt(releaseOffset + Math.max(stepSec * 2, info.epochSeconds * 3));
          const notBefore = k === 0 ? undefined : Number(baseTs) + releaseOffset;

          const bundle = await step(`${tag}: generating ZK proof`, () =>
            client.call("proveIntent", { dir: req.dir, amount: piece, ...bounds, deadline }),
          );
          try {
            await step(`${tag}: sending transferNote`, async () => {
              const h = await wc.writeContract({ account: acct, address: pa, abi: darkPoolAbi, functionName: "transferNote", args: [bundle.assetId, toJoinSplitArg(bundle.js)] });
              await confirmTx(h);
            });
          } catch (e) {
            await client.call("release", { commitment: bundle.spentCommitment });
            throw e;
          }
          await step(`${tag}: syncing note tree`, async () => void (await w.sync()));
          const opening = notBefore !== undefined ? { ...bundle.opening, notBefore } : bundle.opening;
          await step(`${tag}: scheduling slice with Automator`, () => postOpening(relay, bundle.intentCommitment, opening));
        }
      }),
    [freshState, guard, postOpening, requireOrders, step, w],
  );

  /** Resubmit intents that exist on-chain but were never (successfully) handed to the Automator. */
  const resubmit = useCallback(
    () =>
      guard(async () => {
        const relay = config.relay;
        if (!relay || !w.prover.client) throw new Error("no Automator configured");
        const list = await w.prover.client.call("pendingOpenings", {});
        const known = new Set(tracked.filter((t) => t.state !== "dropped").map((t) => t.commitment)); // dropped: the relay lost it
        for (const p of list.filter((x) => !known.has(x.commitment))) await step("Resubmitting a pending intent", () => postOpening(relay, p.commitment, p.opening));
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
            await confirmTx(h);
          });
        } catch (e) {
          await client.call("release", { commitment: bundle.spentCommitment });
          throw e;
        }
        await step("Updating balances", async () => void (await w.sync()));
      }),
    [freshState, guard, requireReady, step, w],
  );

  // -------------------------------------------------------------------------------- refund
  /** Every expired order back to this wallet (lib/refund). Neither a relay nor a price is needed. */
  const refund = useCallback(
    () =>
      guard(async () => {
        const { wc, poolAddr: pa, account: acct, pool: ps } = requireReady();
        const { rules } = ps;
        if (!rules || !refunds) return;
        const client = await w.prover.ensureReady();
        await step(`Loading the batch proving key (${(refunds.bytes / 1e6).toFixed(0)} MB, the first time only)`, () => client.call("prepareRefunds", {}));
        const lost = await takeBack({
          sync: async () => (await freshState()).intents,
          now: async () => (await chainHead()).timestamp,
          prove: (now, closed) => step("Generating the refund's zero-knowledge proof (in your browser)", async () => client.call("proveRefunds", { ...(await batchContext(pa, rules, now)), closed })),
          spent: (nullifiers) => spentAmong(pa, nullifiers),
          send: (batch) =>
            step("Sending settleBatch (confirm it within five minutes)", async () => {
              const h = await wc.writeContract({ account: acct, address: pa, abi: darkPoolAbi, functionName: "settleBatch", args: [batch] });
              await confirmTx(h);
            }),
        });
        if (lost > 0) end(begin("Finding what came of the rest"), "error", `the pool has already closed ${lost} of these orders, but this wallet cannot find the result`);
      }),
    [begin, end, freshState, guard, requireReady, step, w],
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
    const relay = config.relay;
    const open = tracked.filter((t) => isOpenRelayState(t.state));
    // Only while the wallet is unlocked: the orders are shown, and a closed one is followed by a rescan, only then.
    if (!relay || open.length === 0 || w.phase !== "ready") return;
    const t = setInterval(() => {
      if (polling.current) return;
      polling.current = true;
      void (async () => {
        try {
          const replies = await Promise.all(
            open.map(async (x) => {
              try {
                return { x, state: (await getIntentStatus(relay, x.receipt)).state };
              } catch {
                return undefined;
              }
            }),
          );
          const moved = new Map<bigint, AutomatorIntentState>();
          for (const r of replies) if (r && moves(r.x.state, r.state)) moved.set(r.x.commitment, r.state);
          // Also drops records past their deadline, so one is cleared within a poll of expiring.
          if (qKey) editQueue(browserStore(), qKey, nowSec(), applyRelayStates(new Map([...moved].map(([c, st]) => [noteKey(c), st]))));
          if (moved.size === 0) return;
          setTracked((cur) =>
            cur.map((x) => {
              const st = moved.get(x.commitment);
              return st && moves(x.state, st) ? { ...x, state: st } : x;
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

  return { steps, busy, tracked, deposit, swap, limit, twap, withdraw, refund, resubmit, clearSteps: () => setSteps([]) };
}

export type PrivateSwap = ReturnType<typeof usePrivateSwap>;
export const noteKey = (c: bigint): Hex => bigintToHex32(c);
