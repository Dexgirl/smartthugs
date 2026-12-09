import { CONFIG } from "./config.js";
import { Candle } from "./gecko.js";

export type RawBuy = { wallet: string; timestamp: number; signature: string };
export type DipBuy = {
  wallet: string;
  timestamp: number;
  secondsAfterLaunch: number;
  entryMcapUsd: number;
  band: string;
  peakMultiple: number;
  signature: string;
};

export const minuteOf = (ts: number) => ts - (ts % 60);

export type Bands = [number, number][];

/** Bands for a chain: the global ones plus any chain-specific extras. */
export function bandsFor(chain: string): Bands {
  return [...CONFIG.dipBandsUsd, ...(CONFIG.dipExtraBandsByChain[chain] ?? [])];
}

const label = (n: number) => (n >= 1_000_000 ? `$${n / 1_000_000}M` : `$${n / 1000}k`);

export function bandOf(mcap: number, bands: Bands = CONFIG.dipBandsUsd): string | null {
  for (const [lo, hi] of bands) {
    if (mcap >= lo && mcap <= hi) return `${label(lo)}-${label(hi)}`;
  }
  return null;
}

/** Merge candles from several pools: per minute, keep the candle with the most volume. */
export function mergeCandles(lists: Candle[][]): Candle[] {
  const best = new Map<number, Candle>();
  for (const list of lists) {
    for (const c of list) {
      const cur = best.get(c.t);
      if (!cur || c.v > cur.v) best.set(c.t, c);
    }
  }
  return [...best.values()].sort((a, b) => a.t - b.t);
}

/** Minutes where the mcap range touched any band. */
export function bandMinutes(candles: Candle[], supplyFactor: number, bands: Bands = CONFIG.dipBandsUsd): Set<number> {
  const out = new Set<number>();
  for (const c of candles) {
    const lo = c.l * supplyFactor;
    const hi = c.h * supplyFactor;
    if (bands.some(([a, b]) => hi >= a && lo <= b)) out.add(c.t);
  }
  return out;
}

/**
 * Turn raw buys into dip buys: entry mcap from that minute's candle, must sit in a band,
 * snipers (any buy in the first sniperWindowSec) are dropped entirely, lowest entry per wallet kept.
 */
export function classifyBuys(
  raw: RawBuy[],
  candles: Candle[],
  supplyFactor: number,
  tradingStart: number = candles[0]?.t ?? 0,
  bands: Bands = CONFIG.dipBandsUsd
): DipBuy[] {
  if (!candles.length) return [];

  // peak price from each minute onward
  const suffixHigh: number[] = new Array(candles.length);
  let m = 0;
  for (let i = candles.length - 1; i >= 0; i--) {
    m = Math.max(m, candles[i].h);
    suffixHigh[i] = m;
  }
  const times = candles.map((c) => c.t);
  const indexAt = (ts: number): number => {
    // last candle with t <= ts
    let lo = 0, hi = times.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] <= ts) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  };

  const snipers = new Set(
    raw.filter((b) => b.timestamp - tradingStart < CONFIG.sniperWindowSec).map((b) => b.wallet)
  );

  const best = new Map<string, DipBuy>();
  for (const b of raw) {
    if (snipers.has(b.wallet)) continue;
    const i = indexAt(b.timestamp);
    if (i < 0) continue;
    const entry = ((candles[i].o + candles[i].c) / 2) * supplyFactor;
    const band = bandOf(entry, bands);
    if (!band) continue;
    const dip: DipBuy = {
      wallet: b.wallet,
      timestamp: b.timestamp,
      secondsAfterLaunch: b.timestamp - tradingStart,
      entryMcapUsd: entry,
      band,
      peakMultiple: (suffixHigh[i] * supplyFactor) / entry,
      signature: b.signature,
    };
    const cur = best.get(b.wallet);
    if (!cur || dip.entryMcapUsd < cur.entryMcapUsd) best.set(b.wallet, dip);
  }
  return [...best.values()];
}

/** Merge time ranges [start, end] that touch or overlap. */
export function mergeRanges(ranges: [number, number][]): [number, number][] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

/** Coarse candles (bucketSec wide) whose mcap range came near a band → time ranges to fetch in detail. */
export function nearBandRanges(
  coarse: Candle[],
  supplyFactor: number,
  bucketSec: number,
  bands: Bands = CONFIG.dipBandsUsd
): [number, number][] {
  const ranges: [number, number][] = [];
  for (const c of coarse) {
    const lo = c.l * supplyFactor;
    const hi = c.h * supplyFactor;
    if (bands.some(([a, b]) => hi >= a && lo <= b)) {
      ranges.push([c.t - bucketSec, c.t + 2 * bucketSec]); // pad one bucket each side
    }
  }
  return mergeRanges(ranges);
}

/** Detailed candles where we have them, coarse candles everywhere else. */
export function combineCandles(fine: Candle[], coarse: Candle[], bucketSec: number): Candle[] {
  const fineBuckets = new Set(fine.map((c) => c.t - (c.t % bucketSec)));
  const kept = coarse.filter((c) => !fineBuckets.has(c.t - (c.t % bucketSec)));
  return [...fine, ...kept].sort((a, b) => a.t - b.t);
}
