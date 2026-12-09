/**
 * Low-mcap / dip buyer finder — step 1: collect.
 * For each winner token: chart its market cap (GeckoTerminal), find the minutes it traded inside
 * your mcap bands, pull every buy in those minutes, and save them to dip-data/.
 *   npm run dip -- tokens.txt            (skips tokens already collected)
 *   npm run dip -- tokens.txt --force    (re-collect everything)
 */
import { config as loadEnv } from "dotenv";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { CONFIG } from "./config.js";
import { EVM_CHAINS, isEvmChain } from "./chains.js";
import { GECKO_NETWORK, getTokenMarket, getTokenPools, choosePools, getPoolCandles, isLaunchpadDex } from "./gecko.js";
import { getDexPaidTs } from "./dexscreener.js";
import { getSignaturesInRange, parseTransactions, getTransactionsParsed, rpcLabel } from "./helius.js";
import { classifySolanaTx } from "./profile.js";
import { getTokenTransfers, findBuys, blockAtTime, EvmTransfer, useContractCacheFile } from "./evm.js";
import { RawBuy, DipBuy, mergeCandles, bandMinutes, classifyBuys, minuteOf, nearBandRanges, combineCandles, mergeRanges, bandsFor } from "./dip-logic.js";
import type { Candle } from "./gecko.js";
import { fmtUsd } from "./util.js";

loadEnv();

export const DIP_DIR = "./dip-data";

export type DipTokenFile = {
  chain: string;
  token: string;
  symbol?: string;
  collectedAt: string;
  tradingStart: number;
  migratedAt: number | null;
  dexPaidAt: number | null;
  countFrom: number;
  peakMcapUsd: number;
  chartDays: number;
  currentPriceUsd: number;
  supplyFactor: number;
  // [unix seconds, USD price] — used to value every buy/sell in wallet profiles
  priceSeries: [number, number][];
  buys: DipBuy[];
};

function loadTokens(path: string) {
  if (!existsSync(path)) {
    console.error(`Missing ${path} — one line per token: CHAIN,ADDRESS,SYMBOL`);
    process.exit(1);
  }
  return readFileSync(path, "utf-8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => {
      const [chain, address, symbol] = l.split(",").map((s) => s.trim());
      return { chain: chain.toLowerCase(), address, symbol: symbol || undefined };
    });
}

async function solanaRawBuys(mint: string, poolWindows: Map<string, Set<number>>): Promise<RawBuy[]> {
  const sigTimes = new Map<string, number>();
  for (const [pool, minutes] of poolWindows) {
    if (!minutes.size) continue;
    // group band minutes into time ranges (gaps under 2h merged)
    const ranges = mergeRanges([...minutes].map((m) => [m - 3600, m + 3660] as [number, number])).map(
      ([a, b]) => [a + 3600, b - 3600] as [number, number]
    );
    console.log(`  pool ${pool.slice(0, 6)}...: ${ranges.length} time range(s) to scan`);
    for (const [a, b] of ranges) {
      const label = `${new Date(a * 1000).toISOString().slice(5, 16).replace("T", " ")} → ${new Date(b * 1000).toISOString().slice(5, 16).replace("T", " ")}`;
      const { sigs, complete, anchored } = await getSignaturesInRange(pool, a, b);
      console.log(`    ${label}: ${sigs.length} txs${anchored ? "" : " (jump failed — walked from today)"}${complete ? "" : " — hit cap, some missing"}`);
      for (const s of sigs) {
        if (!s.err && s.blockTime && minutes.has(minuteOf(s.blockTime))) sigTimes.set(s.signature, s.blockTime);
      }
    }
  }
  console.log(`  ${sigTimes.size} transactions inside your bands — parsing...`);
  const sigList = [...sigTimes.keys()];
  const raw: RawBuy[] = [];
  const parsed = await parseTransactions(sigList);
  if (parsed !== null) {
    for (const tx of parsed) {
      for (const tt of tx?.tokenTransfers ?? []) {
        if (tt.mint === mint && tt.toUserAccount === tx.feePayer && Number(tt.tokenAmount) > 0) {
          raw.push({ wallet: tx.feePayer, timestamp: tx.timestamp, signature: tx.signature });
          break;
        }
      }
    }
    return raw;
  }
  // Helius unavailable: read each transaction from the standard RPC and use balance changes
  console.log(`    reading transactions via ${rpcLabel()}...`);
  const txs = await getTransactionsParsed(sigList);
  if (txs === null) console.log(`    warning: some transaction lookups failed — some buys may be missing (re-run with --force later)`);
  for (const [sig, tx] of txs ?? []) {
    if (!tx) continue;
    const k0 = tx.transaction?.message?.accountKeys?.[0];
    const payer = typeof k0 === "string" ? k0 : k0?.pubkey;
    if (!payer) continue;
    const tr = classifySolanaTx(tx, payer, mint);
    if (tr?.side === "buy") raw.push({ wallet: payer, timestamp: Number(tx.blockTime ?? sigTimes.get(sig) ?? 0), signature: sig });
  }
  return raw;
}

async function evmRawBuys(chainKey: string, token: string, minutes: Set<number>): Promise<RawBuy[]> {
  const chain = EVM_CHAINS[chainKey as keyof typeof EVM_CHAINS];
  const ranges = mergeRanges([...minutes].map((m) => [m - 3600, m + 3660] as [number, number])).map(
    ([a, b]) => [a + 3600, b - 3600] as [number, number]
  );
  console.log(`  ${ranges.length} time range(s) to scan`);

  const transfers: EvmTransfer[] = [];
  // Fetch one window by block range; if it hits the 10k cap, split it in half (up to 10 times)
  const fetchRange = async (a: number, b: number, depth: number): Promise<void> => {
    const start = await blockAtTime(chain, a);
    const end = await blockAtTime(chain, b + 60);
    if (start === null || end === null) {
      console.log(`    couldn't map ${new Date(a * 1000).toISOString().slice(5, 16)} to blocks — falling back to reading from launch`);
      transfers.push(...(await getTokenTransfers(chain, token, b + 60)));
      return;
    }
    const got = await getTokenTransfers(chain, token, undefined, { start, end });
    if (got.length >= 10000 && depth < 10 && b - a > 120) {
      const mid = Math.floor((a + b) / 2);
      await fetchRange(a, mid, depth + 1);
      await fetchRange(mid + 1, b, depth + 1);
      return;
    }
    const label = `${new Date(a * 1000).toISOString().slice(5, 16).replace("T", " ")} → ${new Date(b * 1000).toISOString().slice(5, 16).replace("T", " ")}`;
    console.log(`    ${label}: ${got.length} transfers${got.length >= 10000 ? " — hit cap, some missing" : ""}`);
    transfers.push(...got);
  };
  for (const [a, b] of ranges) await fetchRange(a, b, 0);

  const seen = new Set<string>();
  const unique = transfers.filter((t) => {
    const k = `${t.hash}:${t.from}:${t.to}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const buys = await findBuys(chain, unique);
  return buys
    .filter((t) => minutes.has(minuteOf(Number(t.timeStamp))))
    .map((t) => ({ wallet: t.to.toLowerCase(), timestamp: Number(t.timeStamp), signature: t.hash }));
}

async function collectToken(chain: string, token: string, symbol?: string): Promise<DipTokenFile | null> {
  const network = GECKO_NETWORK[chain];
  const COARSE = 15 * 60;
  const bands = bandsFor(chain);
  console.log(`\n[${chain}:${symbol || token}] loading chart from GeckoTerminal...`);

  const market = await getTokenMarket(network, token);
  if (!market || !(market.priceUsd > 0) || !(market.fdvUsd > 0)) {
    console.log(`  not found on GeckoTerminal (no price/market cap) — skipping`);
    return null;
  }
  const supplyFactor = market.fdvUsd / market.priceUsd;
  const name = symbol || market.symbol;

  const pools = await getTokenPools(network, token);
  if (!pools.length) {
    console.log(`  no pools on GeckoTerminal — skipping`);
    return null;
  }
  const fmtTime = (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ");
  const dated = pools.filter((p) => Number.isFinite(p.createdAt));
  const launch = dated.length ? Math.min(...dated.map((p) => p.createdAt)) : NaN;
  const launchpads = dated.filter((p) => isLaunchpadDex(p.dex));
  const dexPools = pools.filter((p) => !isLaunchpadDex(p.dex));

  // Migration = first real DEX pool. Direct DEX launches count as migrated at launch.
  const dexDated = dexPools.filter((p) => Number.isFinite(p.createdAt));
  const migratedAt = dexDated.length ? Math.min(...dexDated.map((p) => p.createdAt)) : null;
  if (CONFIG.dipAfterMigration && migratedAt === null) {
    console.log(`  never migrated to a DEX (only launchpad pools) — skipping`);
    return null;
  }
  const dexPaidAt = await getDexPaidTs(chain, token);
  let countFrom = Number.isFinite(launch) ? launch : 0;
  if (CONFIG.dipAfterMigration && migratedAt !== null) countFrom = Math.max(countFrom, migratedAt);
  if (CONFIG.dipAfterDexPaid && dexPaidAt !== null) countFrom = Math.max(countFrom, dexPaidAt);

  const launchpadNote = launchpads.length ? ` from ${launchpads[0].dex}` : " (launched directly on a DEX)";
  console.log(`  migrated ${migratedAt !== null ? fmtTime(migratedAt) : "?"}${launchpadNote}`);
  console.log(`  DEX paid ${dexPaidAt !== null ? fmtTime(dexPaidAt) : "— not found on DexScreener"}`);
  console.log(`  counting buys from ${fmtTime(countFrom)}; bands ${bands.map(([a, b]) => `${fmtUsd(a)}-${fmtUsd(b)}`).join(", ")}`);

  // Chart only real DEX pools when counting after migration
  const chosen = choosePools(CONFIG.dipAfterMigration ? dexPools : pools);
  console.log(`  ${pools.length} pool(s) on GeckoTerminal, charting ${chosen.length}:`);
  for (const p of chosen) {
    const created = Number.isFinite(p.createdAt) ? fmtTime(p.createdAt) : "unknown";
    console.log(`    ${p.dex.padEnd(18)} created ${created}  ${p.address}`);
  }

  // Pass 1: 15-minute candles over each pool's life
  let failed = 0;
  const coarseByPool = new Map<string, Candle[]>();
  for (const p of chosen) {
    const from = Number.isFinite(p.createdAt) ? p.createdAt : Number.isFinite(launch) ? launch : countFrom;
    const r = await getPoolCandles(network, p.address, token, from, 15, CONFIG.coarseCallsPerPool);
    failed += r.failed;
    coarseByPool.set(p.address, r.candles);
  }
  const coarse = mergeCandles([...coarseByPool.values()]);
  if (!coarse.length) {
    console.log(`  no chart data — skipping`);
    return null;
  }
  const first = coarse[0];
  const afterCoarse = coarse.filter((c) => c.t + COARSE >= countFrom);
  const lowest = Math.min(...(afterCoarse.length ? afterCoarse : coarse).map((c) => c.l)) * supplyFactor;
  const peakMcapUsd = Math.max(...coarse.map((c) => c.h)) * supplyFactor;
  const chartDays = (coarse[coarse.length - 1].t - first.t) / 86400;
  console.log(
    `  chart starts ${new Date(first.t * 1000).toISOString().slice(0, 16).replace("T", " ")} at ${fmtUsd(first.o * supplyFactor)} mcap; lowest after counting starts ${fmtUsd(lowest)}, peak ${fmtUsd(peakMcapUsd)}, ${chartDays.toFixed(1)} days`
  );

  // Pass 2: 1-minute candles only where the market cap came near your bands
  const fineByPool = new Map<string, Candle[]>();
  let rangesTotal = 0;
  for (const p of chosen) {
    const ranges = nearBandRanges(
      (coarseByPool.get(p.address) ?? []).filter((c) => c.t + COARSE >= countFrom),
      supplyFactor,
      COARSE,
      bands
    ).map(([a, b]) => [Math.max(a, countFrom - 60), b] as [number, number]);
    rangesTotal += ranges.length;
    const list: Candle[] = [];
    let budget = CONFIG.fineCallsPerPool;
    for (const [a, b] of ranges) {
      if (budget <= 0) break;
      const calls = Math.min(budget, Math.ceil((b - a) / 60000) + 1);
      budget -= calls;
      const r = await getPoolCandles(network, p.address, token, a, 1, calls, b);
      failed += r.failed;
      list.push(...r.candles);
    }
    fineByPool.set(p.address, list);
  }
  if (failed) console.log(`  warning: ${failed} chart request(s) failed — results for this token may be incomplete`);

  const fine = mergeCandles([...fineByPool.values()]);
  const afterStart = (set: Set<number>) => new Set([...set].filter((m) => m + 60 > countFrom));
  const allBandMinutes = afterStart(bandMinutes(fine, supplyFactor, bands));
  if (!rangesTotal) {
    console.log(`  never traded inside your bands after ${fmtTime(countFrom)} — nothing to collect`);
  } else {
    console.log(`  ${allBandMinutes.size} minutes traded inside your bands`);
  }

  let raw: RawBuy[] = [];
  if (allBandMinutes.size) {
    if (chain === "solana") {
      const poolWindows = new Map<string, Set<number>>();
      for (const [addr, list] of fineByPool) poolWindows.set(addr, afterStart(bandMinutes(list, supplyFactor, bands)));
      raw = await solanaRawBuys(token, poolWindows);
    } else {
      raw = await evmRawBuys(chain, token, allBandMinutes);
    }
  }

  const candles = combineCandles(fine, coarse, COARSE);

  // Price history for valuing trades: include the launch curve (coarse, max 2 calls)
  let curveCoarse: Candle[] = [];
  const curve = [...launchpads].sort((a, b) => a.createdAt - b.createdAt)[0];
  if (curve) {
    const r = await getPoolCandles(network, curve.address, token, curve.createdAt, 15, 2, migratedAt ?? undefined);
    curveCoarse = r.candles;
  }
  const priceCandles = combineCandles(fine, mergeCandles([coarse, curveCoarse]), COARSE);
  const priceSeries: [number, number][] = priceCandles.map((c) => [c.t, Number(((c.o + c.c) / 2).toPrecision(6))]);
  const tradingStart = Number.isFinite(launch) ? Math.min(launch, candles[0].t) : candles[0].t;
  const buys = classifyBuys(raw.filter((b) => b.timestamp >= countFrom), candles, supplyFactor, tradingStart, bands);
  console.log(`  ${raw.length} buys in band minutes → ${buys.length} wallets bought inside your bands (snipers removed)`);

  return {
    chain,
    token,
    symbol: name,
    collectedAt: new Date().toISOString(),
    tradingStart,
    migratedAt,
    dexPaidAt,
    countFrom,
    peakMcapUsd,
    chartDays,
    currentPriceUsd: market.priceUsd,
    supplyFactor,
    priceSeries,
    buys,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const force = args.includes("--force");
  const tokensPath = args.find((a) => !a.startsWith("--")) || "./tokens.txt";
  const tokens = loadTokens(tokensPath);
  mkdirSync(DIP_DIR, { recursive: true });
  useContractCacheFile(`${DIP_DIR}/_contracts.json`);
  console.log(`Loaded ${tokens.length} tokens from ${tokensPath}`);

  for (const { chain, address, symbol } of tokens) {
    const file = `${DIP_DIR}/${chain}_${address}.json`;
    if (!force && existsSync(file)) {
      console.log(`\n[${chain}:${symbol || address}] already collected — skipping (use --force to redo)`);
      continue;
    }
    if (!GECKO_NETWORK[chain]) {
      console.warn(`\nSkipping ${address}: chain "${chain}" not supported (use solana, ethereum, base, robinhood)`);
      continue;
    }
    if (chain === "solana" && !process.env.HELIUS_API_KEY) {
      console.warn(`\nSkipping ${address}: HELIUS_API_KEY not set`);
      continue;
    }
    if (isEvmChain(chain)) {
      const c = EVM_CHAINS[chain];
      const needed = c.explorer.apiKeyEnv ? [c.explorer.apiKeyEnv] : []; // GoldRush is optional now
      const missing = needed.filter((k) => !process.env[k]);
      if (missing.length) {
        console.warn(`\nSkipping ${address}: ${missing.join(", ")} not set`);
        continue;
      }
    }
    try {
      const result = await collectToken(chain, address, symbol);
      if (result) writeFileSync(file, JSON.stringify(result, null, 2));
    } catch (err) {
      console.warn(`  Failed on ${symbol || address} (${chain}), skipping: ${(err as Error).message}`);
    }
  }
  console.log(`\nDone. Now run:  npm run dip-report`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
