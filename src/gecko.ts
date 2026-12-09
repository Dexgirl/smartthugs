import { CONFIG } from "./config.js";
import { sleep } from "./util.js";

export const GECKO_NETWORK: Record<string, string> = {
  solana: "solana",
  ethereum: "eth",
  base: "base",
  robinhood: "robinhood",
};

export type GeckoPool = { address: string; createdAt: number; reserveUsd: number; dex: string };
export type Candle = { t: number; o: number; h: number; l: number; c: number; v: number };

const KEYED_BASE = "https://api.coingecko.com/api/v3/onchain";
const PUBLIC_BASE = "https://api.geckoterminal.com/api/v2";
/** Set when the CoinGecko key keeps getting 429s (e.g. monthly credits used up): use the free API for the rest of the run. */
let keyDisabled = false;
let keyed429 = 0;
const key = () => (keyDisabled ? "" : process.env.COINGECKO_API_KEY || "");
const baseUrl = () => (key() ? KEYED_BASE : PUBLIC_BASE);
const delayMs = () => (key() ? CONFIG.geckoDelayMsWithKey : CONFIG.geckoDelayMs);

let lastCall = 0;

function reasonOf(body: string) {
  try {
    const j = JSON.parse(body);
    return String(j?.status?.error_message ?? j?.error ?? j?.errors?.[0]?.title ?? body).slice(0, 160);
  } catch {
    return body.slice(0, 160);
  }
}

let warnedHistoryLimit = false;
/** Refused for being older than the plan allows (free CoinGecko key: 180 days) — no point retrying. */
export const isHistoryLimit = (status: number, body: string) => (status === 401 || status === 403) && /past \d+ days|beyond \d+ days/i.test(body);

async function geckoFetch(url: string, label: string): Promise<any> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const wait = lastCall + delayMs() - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();

    const usingKey = !!key();
    const headers: Record<string, string> = { accept: "application/json" };
    if (usingKey) headers["x-cg-demo-api-key"] = key();
    const target = !usingKey && url.startsWith(KEYED_BASE) ? PUBLIC_BASE + url.slice(KEYED_BASE.length) : url;

    let res: Response;
    try {
      res = await fetch(target, { headers, signal: AbortSignal.timeout(CONFIG.requestTimeoutMs) });
    } catch (err) {
      if (attempt === 5) {
        console.warn(`  ${label} network error: ${(err as Error).message}`);
        return null;
      }
      await sleep(5000);
      continue;
    }

    if (res.status === 429) {
      const body = await res.text().catch(() => "");
      if (usingKey && ++keyed429 >= 2) {
        keyDisabled = true;
        console.warn(`  CoinGecko key refused again (${reasonOf(body)}) — switching to the free GeckoTerminal API for this run (slower, but it keeps going)`);
        continue;
      }
      console.warn(`  ${label} rate limit${body ? ` (${reasonOf(body)})` : ""} — waiting 60s...`);
      await sleep(60000);
      continue;
    }
    if (usingKey) keyed429 = 0;
    if (res.status === 404) return null;
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (isHistoryLimit(res.status, body)) {
        if (!warnedHistoryLimit) {
          warnedHistoryLimit = true;
          console.warn(`  note: the free CoinGecko plan only gives the last 180 days of price charts — older periods are skipped`);
        }
        return null;
      }
      if (res.status === 401 || res.status === 403) {
        console.warn(`  ${label} refused (${res.status}): ${body.slice(0, 160)}`);
        return null;
      }
      if (attempt < 5) {
        await sleep(3000);
        continue;
      }
      console.warn(`  ${label} error ${res.status}: ${body.slice(0, 200)}`);
      return null;
    }
    return res.json().catch(() => null);
  }
  return null;
}

async function geckoGet(path: string): Promise<any> {
  return geckoFetch(`${baseUrl()}${path}`, "GeckoTerminal");
}

/**
 * SOL/USD history: hourly for the last 90 days, daily before that (up to a year).
 * Used to value Solana trades from the SOL each wallet actually paid or received.
 */
export async function getSolUsdHistory(): Promise<[number, number][]> {
  const base = "https://api.coingecko.com/api/v3/coins/solana/market_chart?vs_currency=usd&days=";
  const points = new Map<number, number>();
  for (const days of [365, 90]) {
    const json = await geckoFetch(`${base}${days}`, "CoinGecko SOL price");
    for (const [ms, p] of (json?.prices ?? []) as [number, number][]) {
      if (p > 0) points.set(Math.floor(ms / 1000), p);
    }
  }
  return [...points.entries()].sort((a, b) => a[0] - b[0]);
}

export async function getTokenMarket(
  network: string,
  token: string
): Promise<{ priceUsd: number; fdvUsd: number; symbol?: string } | null> {
  const json = await geckoGet(`/networks/${network}/tokens/${token}`);
  const a = json?.data?.attributes;
  if (!a) return null;
  return {
    priceUsd: Number(a.price_usd),
    fdvUsd: Number(a.fdv_usd ?? a.market_cap_usd),
    symbol: a.symbol,
  };
}

/** Current USD prices, 30 tokens per call. Keys lowercased; tokens without a price are left out. */
export async function getTokenPrices(network: string, addresses: string[]): Promise<Map<string, number> | null> {
  const info = await getTokenPriceInfo(network, addresses);
  return info && new Map([...info].map(([a, v]) => [a, v.price]));
}

/** Price plus total pool liquidity (USD) per token. reserveUsd null = GeckoTerminal didn't say. */
export async function getTokenPriceInfo(
  network: string,
  addresses: string[]
): Promise<Map<string, { price: number; reserveUsd: number | null }> | null> {
  const out = new Map<string, { price: number; reserveUsd: number | null }>();
  for (let i = 0; i < addresses.length; i += 30) {
    const chunk = addresses.slice(i, i + 30);
    const json = await geckoGet(`/simple/networks/${network}/token_price/${chunk.join(",")}?include_total_reserve_in_usd=true`);
    if (json === null) return i === 0 ? null : out;
    const attrs = json?.data?.attributes ?? {};
    const prices = attrs.token_prices ?? {};
    const lower = (o: any) => Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const reserves = lower(attrs.total_reserve_in_usd);
    for (const [a, p] of Object.entries(lower(prices))) {
      const n = Number(p);
      const r = reserves[a] == null ? null : Number(reserves[a]);
      if (n > 0) out.set(a, { price: n, reserveUsd: r !== null && Number.isFinite(r) ? r : null });
    }
  }
  return out;
}

export async function getTokenPools(network: string, token: string): Promise<GeckoPool[]> {
  // 20 pools per page, ranked by liquidity. Finished bonding curves have none, so the launch pool
  // often sits on page 2 or 3 — keep reading while pages come back full.
  const all = new Map<string, GeckoPool>();
  for (let page = 1; page <= 10; page++) {
    const json = await geckoGet(`/networks/${network}/tokens/${token}/pools?page=${page}`);
    const items: any[] = json?.data ?? [];
    for (const it of items) {
      const p: GeckoPool = {
        address: String(it?.attributes?.address ?? ""),
        // some pools come back with no date or a placeholder (1970) — treat those as unknown
        createdAt: ((t) => (t > 1577836800 ? t : NaN))(Math.floor(Date.parse(it?.attributes?.pool_created_at ?? "") / 1000)),
        reserveUsd: Number(it?.attributes?.reserve_in_usd ?? 0),
        dex: String(it?.relationships?.dex?.data?.id ?? "unknown"),
      };
      if (p.address) all.set(p.address, p);
    }
    if (items.length < 20) break;
  }
  return [...all.values()];
}

/** Bonding-curve launchpads (pump.fun, stonkfun, LaunchLab, Meteora DBC, Moonshot...) — not real DEX pools. */
export function isLaunchpadDex(dex: string): boolean {
  const d = dex.toLowerCase();
  if (d === "pumpswap") return false;
  return /pump-?fun|fun$|launchlab|launchpad|dbc|moonshot|bonding/.test(d);
}

/** Launch pool (earliest) + most liquid pools, up to maxPoolsPerToken. */
export function choosePools(pools: GeckoPool[]): GeckoPool[] {
  const chosen = new Map<string, GeckoPool>();
  const byAge = pools.filter((p) => Number.isFinite(p.createdAt)).sort((a, b) => a.createdAt - b.createdAt);
  if (byAge[0]) chosen.set(byAge[0].address, byAge[0]);
  for (const p of [...pools].sort((a, b) => b.reserveUsd - a.reserveUsd)) {
    if (chosen.size >= CONFIG.maxPoolsPerToken) break;
    chosen.set(p.address, p);
  }
  return [...chosen.values()];
}

/**
 * USD candles for `token` in a pool, walking forward from fromTs to untilTs (default now).
 * aggregateMin: 1 or 15. Returns candles plus how many calls failed.
 */
export async function getPoolCandles(
  network: string,
  pool: string,
  token: string,
  fromTs: number,
  aggregateMin: 1 | 15,
  maxCalls: number,
  untilTs?: number
): Promise<{ candles: Candle[]; failed: number }> {
  const out = new Map<number, Candle>();
  const end = untilTs ?? Math.floor(Date.now() / 1000);
  const step = 1000 * aggregateMin * 60;
  let before = fromTs + step;
  let failed = 0;
  for (let call = 0; call < maxCalls; call++) {
    const json = await geckoGet(
      `/networks/${network}/pools/${pool}/ohlcv/minute?aggregate=${aggregateMin}&limit=1000&currency=usd&token=${token}&before_timestamp=${before}`
    );
    if (json === null) failed++;
    const list: number[][] = json?.data?.attributes?.ohlcv_list ?? [];
    for (const row of list) {
      const [t, o, h, l, c, v] = row.map(Number);
      if (Number.isFinite(t) && c > 0 && t >= fromTs - aggregateMin * 60 && t <= end) out.set(t, { t, o, h, l, c, v });
    }
    if (before >= end) break;
    before += step;
  }
  return { candles: [...out.values()].sort((a, b) => a.t - b.t), failed };
}
