export type QualifiedBuy = {
  wallet: string;
  chain: string;
  mint: string;
  symbol?: string;
  minutesAfterLaunch: number;
  secondsAfterLaunch?: number;
  signature: string;
  // Dip finder only
  entryMcapUsd?: number;
  band?: string;
  peakMultiple?: number;
  timestamp?: number;
};

export type WalletEntry = {
  wallet: string;
  tokens: QualifiedBuy[];
  // Set on repeat wallets that move together with other wallets (likely one operator / insiders)
  clusterId?: number;
  clusterSize?: number;
  profile?: WalletProfile;
  tier?: "big" | "small";
};

export type TokenTradeSummary = {
  buys: number;
  sells: number;
  boughtUsd: number;
  soldUsd: number;
  holdingUsd: number;
  pnlUsd: number;
};

export type WalletProfile = {
  portfolioUsd: number | null;
  buys: number;
  sells: number;
  pnlUsd: number;
  investedUsd: number;
  winners: number; // coins with positive PnL
  perToken: Record<string, TokenTradeSummary>; // key: chain:token
  checkedAt: string;
};
