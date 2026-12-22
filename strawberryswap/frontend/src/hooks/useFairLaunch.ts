"use client";

import { useCallback, useEffect } from "react";
import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, type Address, type Hex } from "viem";
import { berrycoinAbi, erc20Abi, fairLaunchAbi } from "@/lib/abi";
import { publicClient } from "@/lib/clients";
import { config } from "@/lib/config";
import { claimOf, parseClaimList, provesAgainst, type Claim, type ClaimList } from "@/lib/fairlaunch";
import { usePolling } from "./usePolling";
import { useTx } from "./useTx";

/**
 * The claim list this site serves (scripts/prepare-fairlaunch.mjs). The testnets share one; BERRY launches on one mainnet
 * only, so there is one for mainnet. The browser fetches all of it from this site's own origin and looks the account up
 * on the device, so the site never learns which address is asking. (The RPC node does: it answers the balance reads.)
 */
const LIST_URL = `/fairlaunch/${config.testnet ? "testnet" : "mainnet"}.json`;

/** What a deployed fair launch can never change. */
interface Launch {
  address: Address;
  root: Hex;
  deadline: number; // unix seconds: claims are accepted before it
}

export interface FairLaunchState extends Launch {
  /** The account these figures are for. */
  account: Address | undefined;
  /** The chain's clock: the timestamp of the polled block. */
  now: number;
  /** BERRY still held by the fair launch: unclaimed, and burned after the deadline. */
  unclaimed: bigint;
  /** "ready" when the list this site serves has the root the contract was deployed with. */
  list: "ready" | "mismatch" | "unavailable";
  /** The account's allocation, with a proof this browser has checked against the contract's root. */
  claim: Claim | undefined;
  claimed: boolean;
  /** The account's public BERRY. */
  balance: bigint;
}

let launch: Promise<Launch | null> | undefined;
let claimList: Promise<ClaimList> | undefined;

async function readLaunch(berry: Address): Promise<Launch | null> {
  let address: Address;
  try {
    address = await publicClient.readContract({ address: berry, abi: berrycoinAbi, functionName: "fairLaunch" });
  } catch (e) {
    // A token with no fairLaunch() (BERRY bridged from the chain it launched on) has nothing to claim here.
    const absent = (x: unknown) => x instanceof ContractFunctionRevertedError || x instanceof ContractFunctionZeroDataError;
    if (e instanceof BaseError && e.walk(absent)) return null;
    throw e;
  }
  const c = { address, abi: fairLaunchAbi } as const;
  const [root, deadline] = await Promise.all([
    publicClient.readContract({ ...c, functionName: "merkleRoot" }),
    publicClient.readContract({ ...c, functionName: "claimDeadline" }),
  ]);
  return { address, root, deadline: Number(deadline) };
}

/** Read once; again after a failed read. */
function loadLaunch(berry: Address): Promise<Launch | null> {
  launch ??= readLaunch(berry).catch((e) => {
    launch = undefined;
    throw e;
  });
  return launch;
}

/** Fetched once; again after a failed fetch. */
function loadClaimList(): Promise<ClaimList> {
  claimList ??= (async () => {
    const r = await fetch(LIST_URL);
    if (!r.ok) throw new Error(`claim list: HTTP ${r.status}`);
    return parseClaimList(await r.json());
  })().catch((e) => {
    claimList = undefined;
    throw e;
  });
  return claimList;
}

/** null: this deployment's BERRY has no fair launch. */
async function loadFairLaunch(berry: Address, account: Address | undefined): Promise<FairLaunchState | null> {
  const l = await loadLaunch(berry);
  if (!l) return null;
  const token = { address: berry, abi: erc20Abi, functionName: "balanceOf" } as const;
  const [block, unclaimed, balance, list] = await Promise.all([
    publicClient.getBlock({ blockTag: "latest" }),
    publicClient.readContract({ ...token, args: [l.address] }),
    account ? publicClient.readContract({ ...token, args: [account] }) : 0n,
    loadClaimList().catch(() => undefined),
  ]);
  const base = { ...l, account, now: Number(block.timestamp), unclaimed, balance };
  if (!list) return { ...base, list: "unavailable", claim: undefined, claimed: false };
  const claim = account ? claimOf(list, account) : undefined;
  if (BigInt(list.root) !== BigInt(l.root) || (claim && !provesAgainst(claim, l.root))) {
    return { ...base, list: "mismatch", claim: undefined, claimed: false };
  }
  const claimed = claim
    ? await publicClient.readContract({ address: l.address, abi: fairLaunchAbi, functionName: "isClaimed", args: [BigInt(claim.index)] })
    : false;
  return { ...base, list: "ready", claim, claimed };
}

/**
 * BERRY's fair launch (contracts/src/tokens/FairLaunch.sol) as the connected account sees it, and its claim. `state` is
 * null when this deployment's BERRY has none, undefined while it loads (also right after the account changes).
 */
export function useFairLaunch(account: Address | undefined) {
  const berry = config.berry;
  const { data, error, refresh } = usePolling(() => loadFairLaunch(berry!, account), config.pollMs, !!berry);
  useEffect(() => {
    if (berry && account) void refresh();
  }, [berry, account, refresh]);

  const state = data && data.account !== account ? undefined : data;
  const { tx, run } = useTx(account, refresh);

  const claim = useCallback(
    (label: string) =>
      run(label, (w, a) => {
        const c = state?.claim;
        if (!state || !c) throw new Error("This account has no BERRY to claim");
        return w.writeContract({ account: a, address: state.address, abi: fairLaunchAbi, functionName: "claim", args: [BigInt(c.index), c.account, c.amount, c.proof] });
      }),
    [run, state],
  );

  return { configured: !!berry, state, error, tx, claim };
}
