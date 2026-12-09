export type EvmChainKey = "ethereum" | "base" | "bsc" | "robinhood";

// Any Etherscan-style explorer API (Etherscan V2 or Blockscout PRO) — same request shape.
export type ExplorerApi = {
  name: string;
  apiBase: string;
  apiKeyEnv?: string; // omitted = public, no key
  chainIdParam?: "chainid" | "chain_id"; // omitted = single-chain explorer
  chainId: number;
};

export type EvmChainConfig = {
  key: EvmChainKey;
  label: string;
  // Where token transfer history comes from (and wallet checks, unless goldrushChainName is set)
  explorer: ExplorerApi;
  // If set, wallet checks + contract checks go through GoldRush
  goldrushChainName?: string;
  // Contract checks via the explorer's eth_getCode (Etherscan only) when GoldRush isn't used
  checkContracts: boolean;
  // Used automatically when the main explorer key runs out of credits
  fallbackExplorer?: ExplorerApi;
};

const ETHERSCAN = (chainId: number): ExplorerApi => ({
  name: "Etherscan",
  apiBase: "https://api.etherscan.io/v2/api",
  apiKeyEnv: "ETHERSCAN_API_KEY",
  chainIdParam: "chainid",
  chainId,
});

const BLOCKSCOUT = (chainId: number): ExplorerApi => ({
  name: "Blockscout",
  apiBase: "https://api.blockscout.com/v2/api",
  apiKeyEnv: "BLOCKSCOUT_API_KEY",
  chainIdParam: "chain_id",
  chainId,
});

// Base's own Blockscout instance — free and keyless (the unified PRO API charges for Base)
const BASE_BLOCKSCOUT: ExplorerApi = { name: "Blockscout (base)", apiBase: "https://base.blockscout.com/api", chainId: 8453 };

export const EVM_CHAINS: Record<EvmChainKey, EvmChainConfig> = {
  ethereum: { key: "ethereum", label: "Ethereum", explorer: ETHERSCAN(1), checkContracts: true },
  base: {
    key: "base",
    label: "Base",
    explorer: BASE_BLOCKSCOUT,
    goldrushChainName: "base-mainnet",
    checkContracts: false,
  },
  // Not used — Etherscan free tier doesn't cover BSC
  bsc: { key: "bsc", label: "BSC", explorer: ETHERSCAN(56), checkContracts: true },
  robinhood: {
    key: "robinhood",
    label: "Robinhood Chain",
    explorer: BLOCKSCOUT(4663),
    goldrushChainName: "robinhood-mainnet",
    checkContracts: false,
    // Robinhood Chain's own public Blockscout — free, no key
    fallbackExplorer: { name: "Blockscout (robinhood, free)", apiBase: "https://robinhoodchain.blockscout.com/api", chainId: 4663 },
  },
};

export function isEvmChain(key: string): key is EvmChainKey {
  return key in EVM_CHAINS;
}
