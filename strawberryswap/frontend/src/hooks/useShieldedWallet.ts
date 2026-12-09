"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Address } from "viem";
import { followStep, FOLLOW_MS, type FollowMark } from "@/lib/chainFollow";
import { getWalletClient } from "@/lib/clients";
import { coalesce } from "@/lib/coalesce";
import { chain, config } from "@/lib/config";
import { errMsg } from "@/lib/format";
import { chainHead, fetchLeaves, poolRoot, spentAmong } from "@/lib/shielded";
import { keyDerivationMessage } from "@/zk/notes";
import type { WalletState } from "@/zk/engine";
import { useProver } from "./useProver";

export type WalletPhase = "locked" | "unlocking" | "syncing" | "ready" | "error";

/**
 * The shielded wallet, as seen from the UI thread. The key is derived INSIDE the prover worker from a wallet
 * signature; this hook only ever holds public summaries (note values, indices, nullifiers). Closing the tab forgets
 * everything — signing the same message again re-derives the key and the chain scan restores every note.
 */
export function useShieldedWallet(account: Address | undefined) {
  const pool = config.darkPool;
  const prover = useProver();
  const [wallet, setWallet] = useState<WalletState>();
  const [phase, setPhase] = useState<WalletPhase>("locked");
  const [error, setError] = useState<string>();
  const [inSync, setInSync] = useState<boolean>();
  const nextBlock = useRef<bigint>(config.deployBlock);
  // The newest state a scan produced. React's copy can lag a render behind it, which matters to a scan that starts
  // right after another one.
  const latest = useRef<WalletState | undefined>(undefined);

  /** One scan: new NoteInserted leaves into the worker's tree, spent flags from the chain, then the React state. */
  const scan = async (): Promise<WalletState | undefined> => {
    if (!pool) return undefined;
    try {
      const client = await prover.ensureReady();
      const head = await chainHead();
      let st = latest.current;
      if (head.number >= nextBlock.current) {
        const leaves = await fetchLeaves(pool, nextBlock.current, head.number);
        st = await client.call("addLeaves", { leaves });
        nextBlock.current = head.number + 1n;
      }
      // Ask the chain which of our notes are already spent, then tell the worker.
      const unspent = (st?.notes ?? []).filter((n) => !n.spent);
      if (unspent.length > 0) st = await client.call("markSpent", { nullifiers: await spentAmong(pool, unspent.map((n) => n.nullifier)) });
      st ??= await client.call("state", {});
      latest.current = st;
      setWallet(st);
      setInSync((await poolRoot(pool)) === st.root); // a mismatch means a missed event: never prove against it
      setError(undefined); // scans now also run unasked (below): a later one that succeeds clears an earlier failure
      return st;
    } catch (e) {
      setError(errMsg(e));
      throw e;
    }
  };
  const scanRef = useRef(scan);
  scanRef.current = scan;

  /**
   * Brings the wallet up to the chain. Scans never overlap: a call made during a scan (a background refresh while the
   * user starts a swap, say) waits for it and then shares one fresh scan with every other call made meanwhile, instead
   * of being turned away.
   */
  const sync = useMemo(() => coalesce(() => scanRef.current()), []);

  const unlock = useCallback(async () => {
    setError(undefined);
    try {
      if (!pool || !account) throw new Error("connect a wallet and configure a DarkPool first");
      const wc = getWalletClient();
      if (!wc) throw new Error("no injected wallet");
      setPhase("unlocking");
      const client = await prover.ensureReady();
      // The signature is sent to the worker and nowhere else; it is the root of the shielded key.
      const message = keyDerivationMessage(chain.id, pool);
      const signature = await wc.signMessage({ account, message });
      // SAFETY: the key is derived from this signature, so it must be reproducible. A wallet that signs
      // non-deterministically would derive a different key next session and strand anything shielded now.
      // Ask twice and refuse unless identical — before any value is shielded.
      const again = await wc.signMessage({ account, message });
      if (signature !== again) throw new Error("this wallet signs non-deterministically, so a recoverable shielded key cannot be derived from it. Use a wallet with deterministic (RFC 6979) signatures.");
      await client.call("unlock", { signature });
      nextBlock.current = config.deployBlock;
      latest.current = undefined;
      setPhase("syncing");
      await sync();
      setPhase("ready");
    } catch (e) {
      setPhase("error");
      setError(errMsg(e));
    }
  }, [account, pool, prover, sync]);

  const lock = useCallback(async () => {
    if (prover.client) setWallet(await prover.client.call("lock", {}).catch(() => undefined));
    latest.current = undefined;
    nextBlock.current = config.deployBlock;
    setInSync(undefined);
    setPhase("locked");
  }, [prover.client]);

  // While an order is open, follow the chain: when a batch lands, the pool's root moves and the wallet rescans, so the
  // settled or refunded order and its output note show up (with the balances and Withdraw buttons) without a reload,
  // and without depending on the relay to report it (lib/chainFollow). One eth_call per check, only while the tab is
  // visible; a hidden tab catches up as soon as it is shown again.
  const open = !!wallet?.intents.some((i) => i.state === "created");
  useEffect(() => {
    if (!pool || phase !== "ready" || !open) return;
    let stopped = false;
    let checking = false;
    let mark: FollowMark | undefined;
    const check = async () => {
      if (stopped || checking || document.visibilityState !== "visible") return;
      checking = true;
      try {
        const chainRoot = await poolRoot(pool);
        const local = latest.current;
        if (stopped || !local) return;
        const step = followStep(chainRoot, local.root, mark);
        mark = step.mark;
        if (step.rescan) await sync().catch(() => undefined); // a failed scan shows in `error` and counts as a try
      } catch {
        /* the read failed: the next check tries again */
      } finally {
        checking = false;
      }
    };
    void check();
    const t = setInterval(() => void check(), FOLLOW_MS);
    const onVisible = () => void check();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [pool, phase, open, sync]);

  // Switching accounts must never leave the previous account's notes in memory.
  const lastAccount = useRef(account);
  useEffect(() => {
    if (lastAccount.current !== account) {
      lastAccount.current = account;
      void lock();
    }
  }, [account, lock]);

  return { prover, wallet, phase, error, inSync, unlock, lock, sync, setWallet, setError };
}
