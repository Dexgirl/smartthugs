import { CONFIG } from "./config.js";

/** A "bot (N tx in 24h …)" verdict made under an older, lower limit no longer counts once N is within today's limit */
export function underBotLimit(verdict: string, chainKey: string) {
  const m = verdict.match(/^bot \((\d+)(\+?) tx in 24h/);
  if (!m || m[2]) return false;
  return Number(m[1]) <= (chainKey === "solana" ? CONFIG.solanaMaxTxsPerDay : CONFIG.maxTxsPerDay);
}

const BAD_FLAG = /contract|fresh|bot|sniper|bundled|transfer|creator/;

/** Does any of these flags rule the wallet out (with today's bot limit)? */
export function hasBadFlag(flags: string[], chainKey: string) {
  return flags.some((f) => BAD_FLAG.test(f) && !underBotLimit(f.trim(), chainKey));
}
