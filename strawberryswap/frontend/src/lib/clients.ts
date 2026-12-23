import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, createPublicClient, createWalletClient, custom, fallback, http, type Address, type EIP1193Provider, type Hex } from "viem";
import { erc20Abi } from "./abi";
import { ARBITRUM_SEPOLIA, chain } from "./config";
import { confirmed } from "./receipt";

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}

/** Asked when the configured endpoint fails. It serves the public testnet and would answer any other build about the wrong chain. */
const BACKUPS = chain.id === ARBITRUM_SEPOLIA ? ["https://arbitrum-sepolia-rpc.publicnode.com"] : [];

/** Read client: plain HTTP JSON-RPC to the configured endpoint (no wallet needed to look at the market). */
export const publicClient = createPublicClient({ chain, transport: fallback([undefined, ...BACKUPS].map((url) => http(url, { retryCount: 3, retryDelay: 400 }))), batch: { multicall: true } });

/** The configured endpoint asked once, without backup: for a request that has another way when it fails. */
export const oneTryClient = createPublicClient({ chain, transport: http(undefined, { retryCount: 0 }) });

/** For what a deployed contract can never change: read once per address (again after a failed read). */
export function oncePerAddress<T>(read: (address: Address) => Promise<T>): (address: Address) => Promise<T> {
  const known = new Map<Address, Promise<T>>();
  return (address) => {
    let p = known.get(address);
    if (!p) {
      p = read(address);
      known.set(address, p);
      p.catch(() => known.delete(address));
    }
    return p;
  };
}

export const symbolOf = oncePerAddress((address) => publicClient.readContract({ address, abi: erc20Abi, functionName: "symbol" }));

/** Whether a read failed because the contract at that address has no such function, rather than on the way there. */
export function isAbsent(e: unknown): boolean {
  const absent = (x: unknown) => x instanceof ContractFunctionRevertedError || x instanceof ContractFunctionZeroDataError;
  return e instanceof BaseError && !!e.walk(absent);
}

/** After every send: waits for the transaction and throws unless it succeeded (lib/receipt.ts). */
export const confirmTx = (hash: Hex, label?: string) => confirmed(publicClient, hash, label);

/** Write client: only exists in a browser with an injected EIP-1193 wallet. */
export function getWalletClient() {
  if (typeof window === "undefined" || !window.ethereum) return undefined;
  return createWalletClient({ chain, transport: custom(window.ethereum) });
}
