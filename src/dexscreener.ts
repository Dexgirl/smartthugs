import { CONFIG } from "./config.js";
import { sleep } from "./util.js";

const DS_CHAIN: Record<string, string> = { solana: "solana", ethereum: "ethereum", base: "base", robinhood: "robinhood" };

/** When the token's DexScreener profile was paid ("DEX paid"), unix seconds — null if never / not found. */
export async function getDexPaidTs(chain: string, token: string): Promise<number | null> {
  const ds = DS_CHAIN[chain];
  if (!ds) return null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`https://api.dexscreener.com/orders/v1/${ds}/${token}`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(CONFIG.requestTimeoutMs),
      });
      if (res.status === 429) {
        await sleep(5000);
        continue;
      }
      if (!res.ok) return null;
      const json: any = await res.json().catch(() => null);
      const orders: any[] = Array.isArray(json) ? json : json?.orders ?? [];
      const paid = orders
        .filter((o) => o?.type === "tokenProfile" && o?.status === "approved" && Number(o?.paymentTimestamp) > 0)
        .map((o) => Math.floor(Number(o.paymentTimestamp) / 1000));
      return paid.length ? Math.min(...paid) : null;
    } catch {
      await sleep(2000);
    }
  }
  return null;
}
