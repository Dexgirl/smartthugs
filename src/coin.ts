/**
 * Single-coin tracker: early buyers + profitable traders on one EVM coin.
 *   npm run coin -- <tokenAddress>              chain auto-detected (robinhood, base, ethereum)
 *   npm run coin -- <tokenAddress> base         force a chain
 *   npm run coin -- <tokenAddress> --fresh      ignore saved history and re-read everything
 *   npm run coin -- <solanaMint>                Solana coins (read in batches of coinSolanaBatchTxs; --all for everything)
 *
 * History is saved as it's read (coin-data/), so an interrupted run resumes where it stopped,
 * and re-running later only reads what's new.
 */
import { config as loadEnv } from "dotenv";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { CONFIG } from "./config.js";
import { EVM_CHAINS, isEvmChain, EvmChainConfig } from "./chains.js";
import { explorerApiCall, blockAtTime, contractFlagsMany, classifyVenues, walletVerdictEvm, useContractCacheFile, lastActivityEvm } from "./evm.js";
import { solanaWalletVerdict, rpcLabel, endpointUsage } from "./helius.js";
import { loadSolanaHistory, loadRecentSolana, lastSwapSolana, SOL_VENUE, solanaWalletRows, topHolderWallets, mintProgram, SolCache } from "./solana-history.js";
import { goldrushAvailable } from "./goldrush.js";
import { GECKO_NETWORK, getTokenMarket, getTokenPools, choosePools, getPoolCandles, getSolUsdHistory, Candle } from "./gecko.js";
import { mergeCandles, combineCandles } from "./dip-logic.js";
import { priceAt, portfolioUsdDetailed, solUsdNow } from "./profile.js";
import { fmtUsd, mapWithConcurrency, sleep } from "./util.js";
import { underBotLimit } from "./rules.js";

loadEnv();

const DATA_DIR = "./coin-data";
const REPORT_DIR = "./coin-reports";
const ZERO = "0x0000000000000000000000000000000000000000";
const DETECT_ORDER = ["robinhood", "base", "ethereum"];
const EXPLORER_ADDR: Record<string, string> = {
  robinhood: "https://robinhoodchain.blockscout.com/address/",
  base: "https://basescan.org/address/",
  ethereum: "https://etherscan.io/address/",
  solana: "https://solscan.io/account/",
};

// [timestamp, from, to, amount(tokens), txHash]
// Solana trades also carry what was paid/received: [..., SOL, USDC+USDT]
type T = [number, string, string, number, string, number?, number?];
type Cache = { chain: string; token: string; coveredFrom: number; coveredUntil: number; complete: boolean; transfers: T[] };

type WalletStat = {
  wallet: string;
  firstBuyTs: number;
  firstBuyTx: string;
  entryMcapUsd: number;
  buys: number;
  sells: number;
  boughtTok: number;
  soldTok: number;
  boughtUsd: number;
  soldUsd: number;
  receivedTok: number;
  sentTok: number;
  holdingTok: number;
  holdingUsd: number;
  pnlUsd: number;
  roiPct: number;
  status: string;
  sniper: boolean;
  bundled: boolean;
  earlyRank?: number;
  profitRank?: number;
  flags: string[];
  portfolioUsd?: number | null;
  portfolioPartial?: boolean;
  tier?: "big" | "small";
  style?: "conviction" | "swing";
  styleNote?: string;
  soldPct?: number;
  label?: string;
  lastTradeTs?: number | null;
  /** Latest buy or sell of this coin (from the coin's own history) */
  lastCoinTradeTs?: number;
  activity?: "active" | "inactive" | "unknown";
};

const fmtTime = (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ");
const ago = (sec: number) =>
  sec < 120 ? `${Math.round(sec)}s` : sec < 3600 ? `${Math.round(sec / 60)}min` : sec < 172800 ? `${(sec / 3600).toFixed(1)}h` : `${(sec / 86400).toFixed(1)}d`;
const signed = (n: number) => `${n >= 0 ? "+" : "-"}${fmtUsd(Math.abs(n))}`;

// ---------------- chain + market ----------------
async function detectChain(token: string, forced?: string) {
  const candidates = forced ? [forced] : DETECT_ORDER;
  const found: { chain: string; m: NonNullable<Awaited<ReturnType<typeof getTokenMarket>>> }[] = [];
  for (const c of candidates) {
    const m = await getTokenMarket(GECKO_NETWORK[c], token);
    if (m && m.priceUsd > 0 && m.fdvUsd > 0) found.push({ chain: c, m });
  }
  if (!found.length) return null;
  found.sort((a, b) => b.m.fdvUsd - a.m.fdvUsd);
  if (found.length > 1) console.log(`  found on ${found.map((f) => f.chain).join(" and ")} — using ${found[0].chain} (largest market cap)`);
  return found[0];
}

// ---------------- history (block-range windows, split when busy, saved as it goes) ----------------
type FetchResult = { ok: true; rows: any[] } | { ok: false; reason: string };

async function fetchBlockRange(chain: EvmChainConfig, token: string, start: number, end: number): Promise<FetchResult> {
  const rows: any[] = [];
  for (let page = 1; page <= 10; page++) {
    const data = await explorerApiCall(chain, {
      module: "account",
      action: "tokentx",
      contractaddress: token,
      startblock: String(start),
      endblock: String(end),
      sort: "asc",
      page: String(page),
      offset: "1000",
    });
    await sleep(CONFIG.requestDelayMs);
    if (data === null) return { ok: false, reason: "explorer didn't respond" };
    if (data?.status === "0" && typeof data.result === "string") {
      const reason = `${data.message || ""} ${data.result}`.trim();
      if (/no (transactions|records|token transfers) found/i.test(reason)) break;
      return { ok: false, reason: reason.slice(0, 160) };
    }
    const batch: any[] = Array.isArray(data?.result) ? data.result : [];
    rows.push(...batch);
    if (batch.length < 1000) break;
  }
  return { ok: true, rows };
}

const blockCache = new Map<number, number | null>();
async function blockAt(chain: EvmChainConfig, ts: number) {
  if (!blockCache.has(ts)) blockCache.set(ts, await blockAtTime(chain, ts));
  return blockCache.get(ts)!;
}

/** Read [a, b] (unix seconds). Splits in half when a window hits the 10k cap. */
async function readWindow(chain: EvmChainConfig, token: string, a: number, b: number, depth = 0): Promise<{ ok: boolean; rows: any[]; reason?: string; capped?: boolean }> {
  const start = await blockAt(chain, a);
  const end = await blockAt(chain, b);
  if (start === null || end === null) return { ok: false, rows: [], reason: "couldn't map time to blocks" };
  const r = await fetchBlockRange(chain, token, start, end);
  if (!r.ok) return { ok: false, rows: [], reason: r.reason };
  if (r.rows.length >= 10000 && b - a > 60 && depth < 12) {
    const mid = Math.floor((a + b) / 2);
    const left = await readWindow(chain, token, a, mid, depth + 1);
    if (!left.ok) return left;
    const right = await readWindow(chain, token, mid + 1, b, depth + 1);
    if (!right.ok) return right;
    return { ok: true, rows: [...left.rows, ...right.rows], capped: left.capped || right.capped };
  }
  return { ok: true, rows: r.rows, capped: r.rows.length >= 10000 };
}

function toT(r: any): T | null {
  const from = String(r.from ?? "").toLowerCase();
  const to = String(r.to ?? "").toLowerCase();
  const dec = Number(r.tokenDecimal ?? 18);
  let amount = 0;
  try {
    amount = Number(BigInt(String(r.value ?? "0"))) / 10 ** dec;
  } catch {
    amount = Number(r.value ?? 0) / 10 ** dec;
  }
  if (!from || !to || !(amount > 0)) return null;
  return [Number(r.timeStamp), from, to, amount, String(r.hash)];
}

async function loadHistory(chainKey: string, chain: EvmChainConfig, token: string, launch: number, fresh: boolean): Promise<Cache> {
  mkdirSync(DATA_DIR, { recursive: true });
  const file = `${DATA_DIR}/${chainKey}_${token}.json`;
  let cache: Cache =
    !fresh && existsSync(file)
      ? JSON.parse(readFileSync(file, "utf-8"))
      : { chain: chainKey, token, coveredFrom: launch, coveredUntil: launch - 1, complete: false, transfers: [] };
  const now = Math.floor(Date.now() / 1000) - 60;
  if (cache.coveredUntil >= now - 120) return cache;
  if (cache.transfers.length) console.log(`  ${cache.transfers.length} transfers saved from earlier — reading from ${fmtTime(cache.coveredUntil + 1)}`);

  const seen = new Set(cache.transfers.map((t) => `${t[4]}:${t[1]}:${t[2]}:${t[3]}`));
  let from = cache.coveredUntil + 1;
  const DAY = 86400;
  while (from <= now) {
    if (cache.transfers.length >= CONFIG.coinMaxTransfers) {
      console.log(`  reached the ${CONFIG.coinMaxTransfers.toLocaleString()} transfer limit — stopping here (raise coinMaxTransfers in src/config.ts to read more)`);
      break;
    }
    const to = Math.min(now, from + DAY - 1);
    const r = await readWindow(chain, token, from, to);
    if (!r.ok) {
      console.log(`  stopped at ${fmtTime(from)}: ${r.reason} — progress saved, run the same command again to continue`);
      writeFileSync(file, JSON.stringify(cache));
      return cache;
    }
    let added = 0;
    for (const row of r.rows) {
      const t = toT(row);
      if (!t) continue;
      const k = `${t[4]}:${t[1]}:${t[2]}:${t[3]}`;
      if (seen.has(k)) continue;
      seen.add(k);
      cache.transfers.push(t);
      added++;
    }
    cache.coveredUntil = to;
    writeFileSync(file, JSON.stringify(cache));
    console.log(`    ${fmtTime(from).slice(5)} → ${fmtTime(to).slice(5)}: ${added} transfers${r.capped ? " — some missing (very busy)" : ""}  [total ${cache.transfers.length}]`);
    from = to + 1;
  }
  cache.complete = cache.coveredUntil >= now - 120;
  cache.transfers.sort((a, b) => a[0] - b[0]);
  writeFileSync(file, JSON.stringify(cache));
  return cache;
}

// ---------------- venues: pools, routers, launchpads ----------------
async function findVenues(chain: EvmChainConfig, transfers: T[]): Promise<Set<string>> {
  const recipients = new Map<string, Set<string>>();
  const inbound = new Map<string, Set<string>>();
  for (const [, from, to] of transfers) {
    if (from !== ZERO) {
      if (!recipients.has(from)) recipients.set(from, new Set());
      const s = recipients.get(from)!;
      if (s.size < 200) s.add(to);
    }
    if (from !== ZERO) {
      if (!inbound.has(to)) inbound.set(to, new Set());
      const s = inbound.get(to)!;
      if (s.size < 200) s.add(from);
    }
  }
  // Pools and routers send the coin to many different wallets, or collect it from many sellers
  const candidates = [...new Set([...recipients.keys(), ...inbound.keys()])].filter(
    (a) => a !== ZERO && ((recipients.get(a)?.size ?? 0) >= 3 || (inbound.get(a)?.size ?? 0) >= 3)
  );
  console.log(`  checking ${candidates.length} busy addresses for pools/routers/launchpads...`);
  const { venues, contracts, wallets, guessed } = await classifyVenues(
    chain,
    candidates,
    (a) => recipients.get(a)?.size ?? 0,
    (a) => inbound.get(a)?.size ?? 0
  );
  console.log(`  ${contracts} contracts, ${wallets} wallet${wallets === 1 ? "" : "s"}${guessed ? `, ${guessed} couldn't be checked (judged by behaviour)` : ""}`);
  // Airdrop / multisend contracts: send to many, take almost nothing back
  for (const v of [...venues]) {
    if ((recipients.get(v)?.size ?? 0) >= 100 && (inbound.get(v)?.size ?? 0) < 3) {
      venues.delete(v);
      console.log(`  excluded ${v}: sends to many wallets but receives from almost none — likely airdrop/distribution`);
    }
  }
  console.log(`  ${venues.size} pools/routers/launchpads found`);
  return venues;
}

// ---------------- per-wallet stats ----------------
/**
 * quoteToUsd: exact USD value of a trade from what was actually paid/received (Solana). When it isn't
 * available, the trade is valued at the chart price at that minute.
 */
function buildStats(
  transfers: T[],
  venues: Set<string>,
  series: [number, number][],
  price: number,
  supplyFactor: number,
  quoteToUsd?: (row: T) => number | null
) {
  const m = new Map<string, WalletStat>();
  const get = (w: string): WalletStat => {
    let s = m.get(w);
    if (!s) {
      s = { wallet: w, firstBuyTs: 0, firstBuyTx: "", entryMcapUsd: 0, buys: 0, sells: 0, boughtTok: 0, soldTok: 0, boughtUsd: 0, soldUsd: 0, receivedTok: 0, sentTok: 0, holdingTok: 0, holdingUsd: 0, pnlUsd: 0, roiPct: 0, status: "", sniper: false, bundled: false, flags: [] };
      m.set(w, s);
    }
    return s;
  };
  let tradingStart = 0;
  const valueOf = (row: T) => {
    const q = quoteToUsd?.(row);
    return q != null && q > 0 ? q : row[3] * priceAt(series, row[0]);
  };
  for (const row of transfers) {
    const [ts, from, to, amt, hash] = row;
    const fromVenue = venues.has(from);
    const toVenue = venues.has(to);
    if (fromVenue && !toVenue && to !== ZERO) {
      const s = get(to);
      if (!tradingStart) tradingStart = ts;
      if (!s.buys) {
        s.firstBuyTs = ts;
        s.firstBuyTx = hash;
        s.entryMcapUsd = (valueOf(row) / amt) * supplyFactor;
      }
      s.buys++;
      s.lastCoinTradeTs = Math.max(s.lastCoinTradeTs ?? 0, ts);
      s.boughtTok += amt;
      s.boughtUsd += valueOf(row);
    } else if (!fromVenue && from !== ZERO && toVenue) {
      const s = get(from);
      s.sells++;
      s.lastCoinTradeTs = Math.max(s.lastCoinTradeTs ?? 0, ts);
      s.soldTok += amt;
      s.soldUsd += valueOf(row);
    } else if (!fromVenue && !toVenue) {
      if (to !== ZERO) get(to).receivedTok += amt;
      if (from !== ZERO) get(from).sentTok += amt;
    }
  }
  const buyers = [...m.values()].filter((s) => s.buys > 0);
  // Bundles: several wallets whose first buy is in the same transaction
  const byTx = new Map<string, number>();
  for (const s of buyers) byTx.set(s.firstBuyTx, (byTx.get(s.firstBuyTx) ?? 0) + 1);
  for (const s of buyers) {
    s.holdingTok = Math.max(0, s.boughtTok + s.receivedTok - s.soldTok - s.sentTok);
    s.holdingUsd = s.holdingTok * price;
    // Profit only on coins they paid for — free (transferred-in) coins don't count as gains
    const soldFromBought = Math.min(s.soldTok, s.boughtTok);
    const realized = s.soldTok > 0 ? s.soldUsd * (soldFromBought / s.soldTok) : 0;
    const unrealized = Math.min(s.holdingTok, Math.max(0, s.boughtTok - soldFromBought)) * price;
    s.pnlUsd = realized + unrealized - s.boughtUsd;
    s.roiPct = s.boughtUsd > 0 ? (s.pnlUsd / s.boughtUsd) * 100 : 0;
    const left = s.holdingTok / Math.max(1e-18, s.boughtTok + s.receivedTok);
    s.status = s.soldTok === 0 && s.sentTok === 0 ? "holding all" : left < 0.01 ? "sold all" : "partly sold";
    s.sniper = s.firstBuyTs - tradingStart < CONFIG.sniperWindowSec;
    s.bundled = (byTx.get(s.firstBuyTx) ?? 0) > 1;
    // Style: conviction holder (keeps most of the bag, rarely sells) vs swing trader (sells often, or took profit)
    const soldShare = s.boughtTok > 0 ? Math.min(1, s.soldTok / s.boughtTok) : 0;
    s.soldPct = Math.round(soldShare * 100);
    const frequentSeller = s.sells >= 3 && s.sells > s.buys * CONFIG.convictionMaxSellsPerBuy;
    if (soldShare <= CONFIG.convictionMaxSoldShare && !frequentSeller) {
      s.style = "conviction";
      s.styleNote = s.soldTok === 0 ? "never sold" : `sold ${s.soldPct}% of bag`;
    } else {
      s.style = "swing";
      s.styleNote = frequentSeller ? `trades in & out, sold ${s.soldPct}% of bag` : `took profit, sold ${s.soldPct}% of bag`;
    }
    const movedPct = s.boughtTok > 0 ? Math.round(Math.min(1, s.sentTok / s.boughtTok) * 100) : 0;
    if (movedPct >= 5) s.styleNote += `, moved ${movedPct}% to another wallet`;
    if (s.receivedTok > 0.05 * s.boughtTok) s.flags.push("got coins by transfer");
    const avgBuy = s.boughtUsd / Math.max(1, s.buys);
    if (s.buys >= CONFIG.microBotMinBuys && avgBuy < CONFIG.microBotMaxAvgUsd) s.flags.push("micro-buy bot");
    if (s.buys > CONFIG.maxBuysPerCoin) s.flags.push(`bot (${s.buys} buys)`);
  }
  return { buyers, tradingStart };
}

/** A coin that can't be analyzed right now (reason already printed) — move on to the next one. */
class Skip extends Error {}

// ---------------- price chart ----------------
/**
 * Price candles for the coin. The free CoinGecko plan only serves the last 180 days, so the start is
 * clamped to that when a key is set. maxPools limits how many pools are charted.
 */
async function chartPrices(network: string, token: string, pools: Awaited<ReturnType<typeof getTokenPools>>, launch: number, maxPools = CONFIG.maxPoolsPerToken) {
  const chosen = choosePools(pools).slice(0, maxPools);
  const now = Math.floor(Date.now() / 1000);
  const oldest = process.env.COINGECKO_API_KEY ? now - 179 * 86400 : 0;
  const coarseLists: Candle[][] = [];
  const fineLists: Candle[][] = [];
  for (const p of chosen) {
    const created = Number.isFinite(p.createdAt) ? p.createdAt : launch;
    const from = Math.max(created, oldest);
    const coarseCalls = Math.max(CONFIG.coarseCallsPerPool, Math.ceil((now - from) / (1000 * 900)) + 1);
    coarseLists.push((await getPoolCandles(network, p.address, token, from, 15, coarseCalls)).candles);
    if (created >= oldest) {
      const fineCalls = Math.max(1, Math.ceil((CONFIG.coinFineHours * 60) / 1000));
      fineLists.push((await getPoolCandles(network, p.address, token, created, 1, fineCalls, created + CONFIG.coinFineHours * 3600)).candles);
    }
  }
  const candles = combineCandles(mergeCandles(fineLists), mergeCandles(coarseLists), 900);
  return { chosen, candles, series: candles.map((c) => [c.t, (c.o + c.c) / 2] as [number, number]), chartedFrom: oldest };
}

// ---------------- shared analysis + report (EVM and Solana) ----------------
type Ctx = {
  chainKey: string;
  family: "evm" | "solana";
  token: string;
  sym: string;
  price: number;
  supplyFactor: number;
  series: [number, number][];
  transfers: T[];
  venues: Set<string>;
  quoteToUsd?: (row: T) => number | null;
  historyNote: string | null;
  checkSources: string;
  prepareChecks?: (wallets: string[]) => Promise<void>;
  /** "ok", a reason to drop the wallet, or null = couldn't check */
  verdict: (s: WalletStat) => Promise<string | null>;
  /** time of the wallet's latest trade; null = none recently; undefined = couldn't check */
  lastTrade: (wallet: string) => Promise<number | null | undefined>;
  portfolio: (s: WalletStat) => Promise<{ usd: number | null; partial: boolean }>;
  creator?: string | null;
};

async function analyzeAndReport(ctx: Ctx) {
  const { chainKey, token, sym, transfers } = ctx;
  const { buyers, tradingStart } = buildStats(transfers, ctx.venues, ctx.series, ctx.price, ctx.supplyFactor, ctx.quoteToUsd);
  console.log(`  trading started ${fmtTime(tradingStart)} · ${buyers.length.toLocaleString()} wallets bought`);

  // Early buyers + top profitable traders
  const early = [...buyers].sort((a, b) => a.firstBuyTs - b.firstBuyTs).slice(0, CONFIG.coinEarlyCount);
  early.forEach((s, i) => (s.earlyRank = i + 1));
  const profitable = buyers
    .filter((s) => s.boughtUsd >= CONFIG.coinMinBuyUsd && s.pnlUsd > 0)
    .sort((a, b) => b.pnlUsd - a.pnlUsd)
    .slice(0, CONFIG.coinTopTraders);
  profitable.forEach((s, i) => (s.profitRank = i + 1));

  // Wallet checks (contract / fresh / bot) on the shortlist — cached
  const checksFile = `${DATA_DIR}/_checks.json`;
  const checks: Record<string, string> = existsSync(checksFile) ? JSON.parse(readFileSync(checksFile, "utf-8")) : {};
  // Older versions could wrongly mark active wallets "fresh" (failed lookups, or only reading the plain tx list)
  // — throw those verdicts away and check again with the current method
  const LEGACY_FRESH = new Set(["fresh (no history found)", "fresh (created just before the buy)", "fresh or bot"]);
  let purged = 0;
  for (const [k, v] of Object.entries(checks)) {
    if (LEGACY_FRESH.has(v)) {
      delete checks[k];
      purged++;
    }
  }
  if (purged) console.log(`  re-checking ${purged} wallet(s) an older version may have wrongly marked "fresh"`);
  const shortlist = [...new Set([...early, ...profitable])];
  const toCheck = shortlist.filter((s) => !(`${chainKey}:${s.wallet}` in checks));
  if (toCheck.length) console.log(`  checking ${toCheck.length} shortlisted wallets for fresh / bot (${ctx.checkSources})...`);
  if (ctx.prepareChecks) await ctx.prepareChecks(toCheck.map((s) => s.wallet));
  const unverified = new Set<string>();
  let done = 0;
  await mapWithConcurrency(toCheck, CONFIG.walletCheckConcurrency, async (s) => {
    const verdict = await ctx.verdict(s);
    if (verdict) checks[`${chainKey}:${s.wallet}`] = verdict;
    else unverified.add(s.wallet); // nothing answered — not saved, checked again next run
    if (++done % 25 === 0) {
      console.log(`    checked ${done}/${toCheck.length}...`);
      writeFileSync(checksFile, JSON.stringify(checks, null, 2));
    }
  });
  writeFileSync(checksFile, JSON.stringify(checks, null, 2));
  if (unverified.size) console.log(`  ${unverified.size} wallet(s) couldn't be checked right now — kept and marked "unverified"`);
  for (const s of shortlist) {
    const v = checks[`${chainKey}:${s.wallet}`];
    if (v && v !== "ok" && !underBotLimit(v, chainKey)) s.flags.push(v);
    if (unverified.has(s.wallet)) s.flags.push("unverified (age/activity not checked)");
    if (ctx.creator && s.wallet === ctx.creator) s.flags.push("coin creator (dev)");
    if (s.sniper) s.flags.push("sniper");
    if (s.bundled) s.flags.push("bundled buy");
  }

  // Still trading? Latest trade (any coin) for every shortlisted wallet — not cached, it changes
  const nowTs = Math.floor(Date.now() / 1000);
  console.log(`  checking which of the ${shortlist.length} shortlisted wallets are still trading (last ${CONFIG.coinActiveDays} days)...`);
  let actDone = 0;
  await mapWithConcurrency(shortlist, CONFIG.walletCheckConcurrency, async (s) => {
    const t = await ctx.lastTrade(s.wallet);
    // The wallet's own trades in this coin count too: the lookup only sees its latest transactions,
    // which can all be non-trades (spam tokens, transfers) even when it traded this coin days ago
    const own = s.lastCoinTradeTs ?? 0;
    const last = own && (typeof t !== "number" || own > t) ? own : t;
    s.lastTradeTs = last;
    s.activity =
      typeof last === "number" && nowTs - last <= CONFIG.coinActiveDays * 86400 ? "active" : t === undefined ? "unknown" : "inactive";
    if (++actDone % 50 === 0) console.log(`    ${actDone}/${shortlist.length}...`);
  });
  const actText = (s: WalletStat) =>
    s.activity === undefined
      ? ""
      : s.activity === "unknown"
        ? "activity ?"
        : s.lastTradeTs
          ? `${s.activity !== "active" ? "💤 " : nowTs - s.lastTradeTs <= CONFIG.coinRecentDays * 86400 ? "✅ " : "🕐 "}traded ${ago(Math.max(0, nowTs - s.lastTradeTs))} ago`
          : "💤 no recent trades";

  // Recommended: your criteria — clean wallet, profitable, still trading (and more buys than sells, if switched on)
  const bad = (s: WalletStat) => s.flags.some((f) => /contract|fresh|bot|sniper|bundled|transfer|creator/.test(f));
  const qualifies = (s: WalletStat) => !bad(s) && (!CONFIG.coinRequireMoreBuys || s.buys > s.sells) && s.pnlUsd > 0;
  const recommended = shortlist.filter((s) => qualifies(s) && s.activity !== "inactive");
  const dormant = shortlist.filter((s) => qualifies(s) && s.activity === "inactive").sort((a, b) => b.pnlUsd - a.pnlUsd);
  if (recommended.length) console.log(`  checking portfolio size for ${recommended.length} recommended wallets...`);
  await mapWithConcurrency(recommended, 3, async (s) => {
    const port = await ctx.portfolio(s);
    s.portfolioUsd = port.usd;
    s.portfolioPartial = port.partial;
  });
  // Second try, one at a time, for lookups that failed under load
  const missed = recommended.filter((s) => s.portfolioUsd == null);
  if (missed.length) {
    await sleep(5000);
    for (const s of missed) {
      const port = await ctx.portfolio(s);
      s.portfolioUsd = port.usd;
      s.portfolioPartial = port.partial;
    }
  }
  for (const s of recommended) {
    // Only partly priced (e.g. this coin's price missing): never show less than the bag of this coin it holds
    if (s.portfolioUsd != null && s.portfolioPartial && s.holdingUsd > s.portfolioUsd) s.portfolioUsd = s.holdingUsd;
    // Still unknown: at least the bag of this coin it holds (a lower bound, shown as ≥)
    if (s.portfolioUsd == null && s.holdingUsd > 0) {
      s.portfolioUsd = s.holdingUsd;
      s.portfolioPartial = true;
    }
    const avgBuy = s.boughtUsd / Math.max(1, s.buys);
    s.tier = (s.portfolioUsd ?? 0) >= CONFIG.bigWalletPortfolioUsd || avgBuy >= CONFIG.bigWalletAvgBuyUsd ? "big" : "small";
  }
  // Conviction holders first, then swing traders; within each, big wallets first, then by profit
  const rank = (s: WalletStat) => (s.style === "conviction" ? 0 : 2) + (s.tier === "big" ? 0 : 1);
  recommended.sort((a, b) => rank(a) - rank(b) || b.pnlUsd - a.pnlUsd);
  const conviction = recommended.filter((s) => s.style === "conviction");
  const swing = recommended.filter((s) => s.style !== "conviction");
  conviction.forEach((s, i) => (s.label = `C${i + 1}`));
  swing.forEach((s, i) => (s.label = `S${i + 1}`));

  // ---------------- report ----------------
  const line = (s: WalletStat, label: string) =>
    console.log(
      `${label.padEnd(6)} ${s.wallet}  +${ago(s.firstBuyTs - tradingStart).padEnd(6)} @ ${fmtUsd(s.entryMcapUsd).padEnd(7)} | in ${fmtUsd(s.boughtUsd).padEnd(7)} | PnL ${signed(s.pnlUsd).padEnd(8)} (${s.roiPct >= 0 ? "+" : ""}${s.roiPct.toFixed(0)}%) | ${s.buys}b/${s.sells}s | ${s.status} · ${s.style}${actText(s) ? ` | ${actText(s)}` : ""}${s.flags.length ? `  ⚠ ${s.flags.join(", ")}` : ""}`
    );
  console.log(`\n=== $${sym} (${chainKey}) — ${buyers.length.toLocaleString()} buyers, ${transfers.length.toLocaleString()} transfers ===`);
  if (ctx.historyNote) console.log(`  ${ctx.historyNote}`);
  console.log(`\nEARLY BUYERS (first ${Math.min(30, early.length)} of ${early.length} shown — entry time after trading start, entry market cap):`);
  early.slice(0, 30).forEach((s) => line(s, `E${s.earlyRank}`));
  console.log(`\nTOP PROFITABLE TRADERS (top ${Math.min(30, profitable.length)} of ${profitable.length}, min ${fmtUsd(CONFIG.coinMinBuyUsd)} in):`);
  profitable.slice(0, 30).forEach((s) => line(s, `P${s.profitRank}`));
  const recLine = (s: WalletStat) =>
    console.log(
      `${(s.label ?? "").padEnd(4)} [${s.tier}] ${s.wallet}  port ${s.portfolioUsd == null ? "n/a" : `${s.portfolioPartial ? "≥" : ""}${fmtUsd(s.portfolioUsd)}`} | PnL ${signed(s.pnlUsd)} on ${fmtUsd(s.boughtUsd)} | ${s.buys}b/${s.sells}s, ${s.styleNote} | ${actText(s)} | ${s.earlyRank ? `early #${s.earlyRank}` : ""}${s.earlyRank && s.profitRank ? ", " : ""}${s.profitRank ? `profit #${s.profitRank}` : ""}${unverified.has(s.wallet) ? "  ⚠ unverified" : ""}`
    );
  console.log(`\nRECOMMENDED TO TRACK (${recommended.length}) — clean (not sniper/bot/bundled/dev), ${CONFIG.coinRequireMoreBuys ? "more buys than sells, " : ""}in profit, traded in the last ${CONFIG.coinActiveDays} days (✅ last ${CONFIG.coinRecentDays} days · 🕐 quieter)`);
  console.log(`\n💎 CONVICTION HOLDERS (${conviction.length}) — kept most of what they bought, rarely sell:`);
  if (!conviction.length) console.log("  none");
  conviction.forEach(recLine);
  console.log(`\n🔁 SWING TRADERS (${swing.length}) — profitable, but sell often or already took profit:`);
  if (!swing.length) console.log("  none");
  swing.forEach(recLine);
  if (recommended.some((s) => s.portfolioPartial)) console.log(`  (≥ = some holdings couldn't be priced, so the real portfolio is probably bigger)`);
  if (dormant.length) {
    console.log(`\n💤 PROFITABLE BUT INACTIVE (${dormant.length}) — same criteria, no trade in ${CONFIG.coinActiveDays}+ days (not in the watchlist):`);
    dormant.slice(0, 15).forEach((s) =>
      console.log(`     ${s.wallet}  PnL ${signed(s.pnlUsd)} on ${fmtUsd(s.boughtUsd)} | ${s.buys}b/${s.sells}s · ${s.style} | ${actText(s)}`)
    );
    if (dormant.length > 15) console.log(`     ...and ${dormant.length - 15} more in the CSV`);
  }

  // ---------------- files ----------------
  mkdirSync(REPORT_DIR, { recursive: true });
  const base = `${REPORT_DIR}/${sym}_${chainKey}`;
  const rows = [...buyers].sort((a, b) => b.pnlUsd - a.pnlUsd);
  const csvEsc = (v: unknown) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const csv = [
    "wallet,recommended,label,style,style_note,sold_pct_of_bag,tier,early_rank,profit_rank,first_buy_utc,after_launch,entry_mcap_usd,buys,sells,invested_usd,sold_usd,holding_usd,pnl_usd,roi_pct,status,still_trading,last_trade_utc,portfolio_usd,flags,explorer",
    ...rows.map((s) =>
      [
        s.wallet,
        recommended.includes(s) ? "yes" : "",
        s.label ?? "",
        s.style ?? "",
        s.styleNote ?? "",
        s.soldPct ?? "",
        s.tier ?? "",
        s.earlyRank ?? "",
        s.profitRank ?? "",
        fmtTime(s.firstBuyTs),
        ago(s.firstBuyTs - tradingStart),
        Math.round(s.entryMcapUsd),
        s.buys,
        s.sells,
        Math.round(s.boughtUsd),
        Math.round(s.soldUsd),
        Math.round(s.holdingUsd),
        Math.round(s.pnlUsd),
        Math.round(s.roiPct),
        s.status,
        s.activity === "active" ? "yes" : s.activity === "inactive" ? "no" : s.activity === "unknown" ? "?" : "",
        s.lastTradeTs ? fmtTime(s.lastTradeTs) : "",
        s.portfolioUsd == null ? "" : Math.round(s.portfolioUsd),
        s.flags.join("; "),
        EXPLORER_ADDR[chainKey] + s.wallet,
      ]
        .map(csvEsc)
        .join(",")
    ),
  ].join("\n");
  writeFileSync(`${base}.csv`, csv + "\n");

  const watch = recommended.map((s) => ({
    label: `${sym.slice(0, 8)}-${s.label}`,
    wallet: s.wallet,
    style: s.style,
    styleNote: s.styleNote,
    family: ctx.family,
    chains: [chainKey],
    tier: s.tier,
    priority: s.tier === "big" && s.style === "conviction" ? "high" : "normal",
    clusterId: null,
    clusterSize: 1,
    hits: 1,
    portfolioUsd: s.portfolioUsd == null ? null : Math.round(s.portfolioUsd),
    pnlUsd: Math.round(s.pnlUsd),
    buys: s.buys,
    sells: s.sells,
    tokens: [{ chain: chainKey, token, symbol: sym, minutesAfterLaunch: Math.round((s.firstBuyTs - tradingStart) / 60), entryMcapUsd: Math.round(s.entryMcapUsd) }],
  }));
  const watchFile = `./watchlist-coin-${sym}-${chainKey}.json`;
  writeFileSync(watchFile, JSON.stringify({ type: `coin traders: $${sym}`, generatedAt: new Date().toISOString(), count: watch.length, wallets: watch }, null, 2));

  console.log(`\nSaved:`);
  console.log(`  ${base}.csv  — every buyer with stats (open in Excel/Sheets)`);
  console.log(`  ${watchFile}  — ${watch.length} recommended wallets (${conviction.length} conviction, ${swing.length} swing)`);
  console.log(`  next: npm run radar, then copy the watchlists to the server and restart the bot`);
  if (ctx.family === "evm" && !CONFIG.alertEvmChains.includes(chainKey)) console.log(`  note: the alert bot isn't watching ${chainKey} — add it to alertEvmChains in src/config.ts`);
  return recommended.map((s) => ({ wallet: s.wallet, chain: chainKey, sym, label: s.label!, style: s.style!, pnlUsd: s.pnlUsd, tier: s.tier }));
}
type Pick = { wallet: string; chain: string; sym: string; label: string; style: string; pnlUsd: number; tier?: string };

// ---------------- EVM coins ----------------
async function runEvm(token: string, args: string[]): Promise<Pick[]> {
  const forced = args.find((a) => DETECT_ORDER.includes(a.toLowerCase()))?.toLowerCase();
  const fresh = args.includes("--fresh");
  console.log(`\n[${token}] finding chain and market data...`);
  const hit = await detectChain(token, forced);
  if (!hit) {
    console.log(`  not found on GeckoTerminal on ${forced ?? DETECT_ORDER.join(", ")} — check the address, or pass the chain`);
    throw new Skip();
  }
  const chainKey = hit.chain;
  if (!isEvmChain(chainKey)) throw new Error(`unsupported chain ${chainKey}`);
  const chain = EVM_CHAINS[chainKey];
  const missing = [chain.explorer.apiKeyEnv].filter((k): k is string => !!k && !process.env[k]); // GoldRush is optional
  if (missing.length) {
    console.log(`  missing in .env: ${missing.join(", ")}`);
    throw new Skip();
  }
  const { priceUsd: price, fdvUsd } = hit.m;
  const supplyFactor = fdvUsd / price;
  const sym = (hit.m.symbol ?? token.slice(0, 8)).replace(/[^A-Za-z0-9_-]/g, "") || token.slice(0, 8);
  console.log(`  $${sym} on ${chainKey} · price $${price.toPrecision(4)} · market cap ${fmtUsd(fdvUsd)}`);

  // Pools + price history
  const pools = await getTokenPools(GECKO_NETWORK[chainKey], token);
  const dated = pools.filter((p) => Number.isFinite(p.createdAt));
  if (!dated.length) {
    console.log(`  no pools found on GeckoTerminal — can't date the launch`);
    throw new Skip();
  }
  const launch = Math.min(...dated.map((p) => p.createdAt));
  console.log(`  ${pools.length} pool(s); launched ${fmtTime(launch)}; charting ${choosePools(pools).map((p) => p.dex).join(", ")}`);
  const { candles, series, chartedFrom } = await chartPrices(GECKO_NETWORK[chainKey], token, pools, launch);
  if (!candles.length) {
    console.log(`  no price history — skipping`);
    throw new Skip();
  }
  const peak = candles.reduce((mx, c) => Math.max(mx, c.h), 0) * supplyFactor;
  console.log(`  peak market cap ${fmtUsd(peak)} (${(peak / fdvUsd).toFixed(1)}x today's)`);
  if (launch < chartedFrom)
    console.log(`  ⚠ launched over 180 days ago: trades before ${fmtTime(chartedFrom)} are valued at the oldest chart price CoinGecko allows, so early entries and profits are rough`);

  // History
  console.log(`  reading every transfer since launch (saved as it goes)...`);
  const cache = await loadHistory(chainKey, chain, token, launch - 60, fresh);
  const transfers = [...cache.transfers].sort((a, b) => a[0] - b[0]);
  if (!transfers.length) {
    console.log(`  no transfers read — nothing to analyze`);
    throw new Skip();
  }
  if (!cache.complete) console.log(`  note: history is incomplete (read up to ${fmtTime(cache.coveredUntil)}) — results cover that period only`);

  mkdirSync(DATA_DIR, { recursive: true });
  useContractCacheFile(`${DATA_DIR}/_contracts.json`);
  const venues = await findVenues(chain, transfers);
  let isContract = new Map<string, boolean | null>();
  return analyzeAndReport({
    chainKey,
    family: "evm",
    token,
    sym,
    price,
    supplyFactor,
    series,
    transfers,
    venues,
    historyNote: cache.complete ? null : `⚠ history read up to ${fmtTime(cache.coveredUntil)} only — results cover that period`,
    checkSources: goldrushAvailable() && chain.goldrushChainName ? "GoldRush, then free node / explorer" : "free node / explorer",
    prepareChecks: async (wallets) => {
      isContract = await contractFlagsMany(chain, wallets);
    },
    verdict: async (s) => {
      if (isContract.get(s.wallet) === true) return "contract";
      const v = await walletVerdictEvm(chain, s.wallet, s.firstBuyTs);
      return v.low === true ? v.reason : v.low === false ? "ok" : null;
    },
    lastTrade: (w) => lastActivityEvm(chain, w),
    portfolio: async (s) => {
      // The explorer's balance list can lag on young chains, so value this coin from the full trade history instead
      const port = await portfolioUsdDetailed(chainKey, s.wallet, token);
      return { usd: port.usd === null ? s.holdingUsd || null : port.usd + s.holdingUsd, partial: port.partial };
    },
  });
}

// ---------------- Solana coins ----------------
async function runSolana(mint: string, args: string[]): Promise<Pick[]> {
  const fresh = args.includes("--fresh");
  const batchArg = args.find((a) => /^--batch=\d+$/.test(a));
  const batchTxs = args.includes("--all") ? Infinity : batchArg ? Number(batchArg.split("=")[1]) : CONFIG.coinSolanaBatchTxs;
  if (!process.env.SOLANA_RPC_URL && !process.env.HELIUS_API_KEY) {
    console.log(`  missing in .env: SOLANA_RPC_URL (or HELIUS_API_KEY)`);
    throw new Skip();
  }
  console.log(`\n[${mint}] finding market data (Solana)...`);
  const m = await getTokenMarket("solana", mint);
  if (!m || !(m.priceUsd > 0) || !(m.fdvUsd > 0)) {
    console.log(`  not found on GeckoTerminal (solana) — check the address`);
    throw new Skip();
  }
  const price = m.priceUsd;
  const supplyFactor = m.fdvUsd / price;
  const sym = (m.symbol ?? mint.slice(0, 8)).replace(/[^A-Za-z0-9_-]/g, "") || mint.slice(0, 8);
  console.log(`  $${sym} on solana · price $${price.toPrecision(4)} · market cap ${fmtUsd(m.fdvUsd)}`);

  const pools = await getTokenPools("solana", mint);
  const dated = pools.filter((p) => Number.isFinite(p.createdAt));
  if (!dated.length) {
    console.log(`  no pools found on GeckoTerminal — can't date the launch`);
    throw new Skip();
  }
  const launch = Math.min(...dated.map((p) => p.createdAt));
  const mainPool = [...pools].sort((a, b) => b.reserveUsd - a.reserveUsd).slice(0, 1);
  console.log(`  ${pools.length} pool(s); launched ${fmtTime(launch)}; main pool ${mainPool[0]?.dex ?? "?"}`);
  // Trades are valued from the SOL/USDC each wallet actually paid or received, so old charts aren't needed:
  // chart just the main pool over the window the free plan allows (used for the peak and as a fallback)
  const { candles, series } = await chartPrices("solana", mint, mainPool, launch, 1);
  if (candles.length) {
    const peak = candles.reduce((mx, c) => Math.max(mx, c.h), 0) * supplyFactor;
    console.log(`  peak market cap ${fmtUsd(peak)}${launch < Math.floor(Date.now() / 1000) - 179 * 86400 ? " in the last 180 days" : ""} (${(peak / m.fdvUsd).toFixed(1)}x today's)`);
  }
  const solHistory = await getSolUsdHistory();
  const solNow = solHistory.length ? null : await solUsdNow();
  if (!solHistory.length) console.log(`  note: couldn't load SOL price history — valuing trades at today's SOL price${solNow ? ` ($${solNow.toFixed(0)})` : ""}`);
  const quoteToUsd = (row: T) => {
    if (row[5] === undefined) return null;
    const solUsd = solHistory.length ? priceAt(solHistory, row[0]) : solNow ?? 0;
    return (row[5] ?? 0) * solUsd + (row[6] ?? 0);
  };

  // Every transaction mentioning the coin. Older Raydium/Orca pools don't always list the coin's
  // address in their swaps, so their busiest pools are read too.
  const extra = pools
    .filter((p) => /^(raydium|orca)$/.test(p.dex))
    .sort((a, b) => b.reserveUsd - a.reserveUsd)
    .slice(0, 2)
    .map((p) => p.address);
  const addrs = [mint, ...extra];
  const nowTs = Math.floor(Date.now() / 1000);
  const ageDays = (nowTs - launch) / 86400;
  const sampled = !args.includes("--full") && ageDays > CONFIG.coinSolanaFullReadDays;
  const batchText = Number.isFinite(batchTxs) ? `up to ${batchTxs.toLocaleString()} this run` : "all of them";
  let transfers: T[];
  let historyNote: string | null;
  let creator: string | null;

  if (!sampled) {
    console.log(`  reading the coin's transactions from launch via ${rpcLabel()} (${batchText}; saved as it goes)...`);
    const cache = await loadSolanaHistory(DATA_DIR, mint, addrs, launch - 300, { fresh, batchTxs });
    transfers = [...cache.transfers].sort((a, b) => a[0] - b[0]) as T[];
    if (!transfers.length) {
      console.log(`  no trades read yet — run the same command again to continue`);
      throw new Skip();
    }
    historyNote = cache.complete
      ? null
      : `⚠ history read up to ${fmtTime(cache.coveredUntil)} so far (${cache.txsRead.toLocaleString()} transactions) — early buyers are complete for that period, profits only count trades up to then. Run the same command again to keep reading.`;
    creator = cache.creator;
  } else {
    // Old coin: reading every transaction would take days on a free plan. Instead find candidates
    // (launch buyers, recent traders, top holders) and read each one's own full history on this coin.
    const eh = CONFIG.coinSolanaEarlyHours, rd = CONFIG.coinSolanaRecentDays;
    console.log(`  coin is ${Math.round(ageDays)} days old → sampled mode: launch buyers + latest traders + top holders, then each wallet's own history on this coin (exact profits). Add --full to read every transaction instead.`);
    const earlyTarget = Math.ceil(CONFIG.coinSolanaEarlyCandidates * 1.2);
    const buyersIn = (c: SolCache) => new Set(c.transfers.filter((r) => r[1] === SOL_VENUE).map((r) => r[2])).size;
    console.log(`  [1/4] launch period (until ${earlyTarget} buyers, ${eh}h or ${CONFIG.coinSolanaEarlyMaxTxs.toLocaleString()} transactions)...`);
    // a full read from an earlier version already covers the launch? use it as is
    const fullFile = `${DATA_DIR}/solana_${mint}.json`;
    const prior: SolCache | null = !fresh && existsSync(fullFile) ? JSON.parse(readFileSync(fullFile, "utf-8")) : null;
    const early =
      prior && (buyersIn(prior) >= earlyTarget || prior.coveredUntil >= launch + eh * 3600)
        ? (console.log(`    using ${prior.txsRead.toLocaleString()} launch-period transactions read earlier`), prior)
        : await loadSolanaHistory(DATA_DIR, mint, addrs, launch - 300, {
            fresh,
            batchTxs,
            until: launch + eh * 3600,
            tag: "early",
            stopWhen: (c) => buyersIn(c) >= earlyTarget,
            maxTxs: CONFIG.coinSolanaEarlyMaxTxs,
            firstWindowSec: 900,
          });
    // Two cases where the launch window misses the buyers that matter, so the first buyers from a later
    // moment are read too:
    //  - revived coins: a quiet launch (few buyers), then the real run days or weeks later
    //  - a second, bigger run well after launch (the busiest hour of trading came days later)
    let breakout: SolCache | null = null;
    let breakoutWhy = "";
    const breakoutTs = (() => {
      if (!candles.length) return null;
      const hourly = new Map<number, number>();
      for (const c of candles) {
        const h = Math.floor(c.t / 3600) * 3600;
        hourly.set(h, (hourly.get(h) ?? 0) + (Number(c.v) || 0));
      }
      const hours = [...hourly.entries()].sort((a, b) => a[0] - b[0]);
      const maxH = hours.reduce((m, [, v]) => Math.max(m, v), 0);
      if (!(maxH > 0)) return null;
      const busy = maxH * CONFIG.coinSolanaBreakoutVolumeShare;
      const launchEnd = launch + eh * 3600;
      const launchRead = early.complete || early.coveredUntil >= launchEnd;
      if (launchRead && buyersIn(early) < CONFIG.coinSolanaEarlyCandidates / 2) {
        const first = hours.find(([h, v]) => h >= launchEnd && v >= busy);
        if (first) {
          breakoutWhy = "launch was quiet — trading took off";
          return first[0];
        }
      }
      const peakH = hours.find(([, v]) => v === maxH)![0];
      if (peakH < launchEnd + 86400) return null; // the biggest trading was at launch: already covered
      const runStart = hours.find(([h, v]) => h >= peakH - 72 * 3600 && h <= peakH && v >= busy)![0];
      if (runStart < launchEnd + 86400) return null;
      breakoutWhy = "the biggest run came well after launch — it started";
      return runStart;
    })();
    if (breakoutTs) {
      console.log(`  [1b/4] ${breakoutWhy} around ${fmtTime(breakoutTs)}: reading the first buyers from then...`);
      breakout = await loadSolanaHistory(DATA_DIR, mint, addrs, breakoutTs - 3600, {
        fresh,
        batchTxs,
        until: breakoutTs + eh * 3600,
        tag: `breakout_${breakoutTs}`,
        stopWhen: (c) => buyersIn(c) >= earlyTarget,
        maxTxs: CONFIG.coinSolanaEarlyMaxTxs,
        firstWindowSec: 900,
      });
    }
    console.log(`  [2/4] latest trading (last ${rd} days, up to ${CONFIG.coinSolanaRecentMaxTxs.toLocaleString()} transactions)...`);
    const latest = await loadRecentSolana(DATA_DIR, mint, addrs, nowTs - rd * 86400, CONFIG.coinSolanaRecentMaxTxs, fresh);
    const recent = { transfers: (latest?.rows ?? []) as T[], complete: !!latest, coveredUntil: nowTs };
    if (latest) console.log(`    ${latest.txs.toLocaleString()} transactions, back to ${fmtTime(latest.oldest)}`);
    console.log(`  [3/4] top holders...`);
    const holders = await topHolderWallets(mint);

    // candidates
    const firstBuy = new Map<string, number>();
    for (const r of [...early.transfers].sort((a, b) => a[0] - b[0])) if (r[1] === SOL_VENUE && !firstBuy.has(r[2])) firstBuy.set(r[2], r[0]);
    const earlyC = [...firstBuy.entries()].sort((a, b) => a[1] - b[1]).slice(0, CONFIG.coinSolanaEarlyCandidates).map(([w]) => w);
    const boFirst = new Map<string, number>();
    for (const r of [...(breakout?.transfers ?? [])].sort((a, b) => a[0] - b[0]))
      if (r[1] === SOL_VENUE && !firstBuy.has(r[2]) && !boFirst.has(r[2])) boFirst.set(r[2], r[0]);
    const breakoutC = [...boFirst.entries()].sort((a, b) => a[1] - b[1]).slice(0, CONFIG.coinSolanaEarlyCandidates).map(([w]) => w);
    const vol = new Map<string, number>();
    for (const r of recent.transfers as T[]) {
      const w = r[1] === SOL_VENUE ? r[2] : r[2] === SOL_VENUE ? r[1] : null;
      if (w) vol.set(w, (vol.get(w) ?? 0) + (quoteToUsd(r) ?? 0));
    }
    const recentC = [...vol.entries()].sort((a, b) => b[1] - a[1]).slice(0, CONFIG.coinSolanaRecentCandidates).map(([w]) => w);
    // each candidate's own history on this coin (saved; refreshed after 12h)
    const program = await mintProgram(mint);
    const profFile = `${DATA_DIR}/solana_${mint}_wallets.json`;
    const profiles: Record<string, { at: number; rows: T[]; capped: boolean }> = !fresh && existsSync(profFile) ? JSON.parse(readFileSync(profFile, "utf-8")) : {};
    // Wallets sampled on earlier runs stay in: the "busiest recent traders" change from day to day, and a
    // rerun shouldn't drop a profitable wallet just because it was quieter this week
    const sampledNow = new Set([...earlyC, ...breakoutC, ...recentC, ...holders]);
    const earlierC = Object.keys(profiles).filter((w) => !sampledNow.has(w) && profiles[w].rows.length > 0);
    const candidates = [...sampledNow, ...earlierC];
    const stale = Date.now() - 12 * 3600 * 1000;
    const toFetch = candidates.filter((w) => !profiles[w] || profiles[w].at < stale);
    console.log(`  [4/4] reading each candidate's own history on this coin: ${toFetch.length} wallet(s)${candidates.length - toFetch.length ? ` (${candidates.length - toFetch.length} saved from earlier)` : ""}...`);
    let done = 0, failed = 0, skippedBots = 0;
    await mapWithConcurrency(toFetch, CONFIG.walletCheckConcurrency, async (w) => {
      const r = await solanaWalletRows(w, mint, program);
      if (r) profiles[w] = { at: Date.now(), rows: r.rows as T[], capped: r.capped };
      else failed++;
      if (r?.skipped) skippedBots++;
      if (++done % 25 === 0) {
        console.log(`    ${done}/${toFetch.length}...`);
        writeFileSync(profFile, JSON.stringify(profiles));
      }
    });
    writeFileSync(profFile, JSON.stringify(profiles));
    const botsTotal = candidates.filter((w) => profiles[w]?.capped && !profiles[w]?.rows.length).length;
    if (botsTotal) console.log(`    skipped ${botsTotal} bot-like wallet(s) with ${CONFIG.coinSolanaMaxWalletTxs}+ transactions on this coin${skippedBots ? ` (${skippedBots} this run)` : ""}`);
    const seen = new Set<string>();
    transfers = [];
    for (const w of candidates) {
      for (const r of profiles[w]?.rows ?? []) {
        const k = `${r[4]}|${r[1]}|${r[2]}`;
        if (seen.has(k)) continue;
        seen.add(k);
        transfers.push(r);
      }
    }
    transfers.sort((a, b) => a[0] - b[0]);
    if (!transfers.length) {
      console.log(`  no trades read yet — run the same command again to continue`);
      throw new Skip();
    }
    const gaps = [
      early.complete || buyersIn(early) >= earlyTarget ? "" : `launch period read up to ${fmtTime(early.coveredUntil)} only`,
      recent.complete ? "" : `latest trading couldn't be read`,
      failed ? `${failed} wallet(s) couldn't be read` : "",
    ].filter(Boolean);
    historyNote =
      `ℹ sampled mode: ${candidates.length} wallets — first ${earlyC.length} buyers after launch, ${breakoutC.length ? `first ${breakoutC.length} buyers from ${fmtTime(breakoutTs!)} (when the run started), ` : ""}the ${recentC.length} busiest recent traders, ${holders.length} top holders${earlierC.length ? `, ${earlierC.length} from earlier runs` : ""}. ` +
      `Each profit is exact (from the wallet's full history on this coin); traders outside these groups aren't covered.` +
      (gaps.length ? `\n  ⚠ ${gaps.join("; ")} — run the same command again to fill in.` : "");
    creator = early.creator;
  }

  return analyzeAndReport({
    chainKey: "solana",
    family: "solana",
    token: mint,
    sym,
    price,
    supplyFactor,
    series,
    transfers,
    venues: new Set([SOL_VENUE]),
    quoteToUsd,
    historyNote,
    checkSources: rpcLabel(),
    verdict: async (s) => {
      const v = await solanaWalletVerdict(s.wallet, s.firstBuyTx, s.firstBuyTs);
      return v === null ? null : v.low ? v.reason : "ok";
    },
    lastTrade: (w) => lastSwapSolana(w),
    portfolio: async (s) => {
      const port = await portfolioUsdDetailed("solana", s.wallet);
      return { usd: port.usd, partial: port.partial };
    },
    creator,
  }).finally(() => {
    if (endpointUsage().includes(",")) console.log(`  Solana requests answered by: ${endpointUsage()}`);
  });
}

// ---------------- main ----------------
async function main() {
  const args = process.argv.slice(2).flatMap((a) => a.split(",")).map((a) => a.trim()).filter(Boolean);
  const coins = args.filter((a) => /^0x[0-9a-fA-F]{40}$/.test(a) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a));
  if (!coins.length) {
    console.log("Usage: npm run coin -- <token address> [more addresses...] [robinhood|base|ethereum] [--fresh] [--all] [--batch=50000]");
    process.exit(1);
  }
  const picks: Pick[] = [];
  const failed: string[] = [];
  for (const [i, coin] of coins.entries()) {
    if (coins.length > 1) console.log(`\n################ coin ${i + 1} of ${coins.length} ################`);
    try {
      const isEvm = coin.startsWith("0x");
      picks.push(...(isEvm ? await runEvm(coin.toLowerCase(), args) : await runSolana(coin, args)));
    } catch (err) {
      if (!(err instanceof Skip)) console.log(`  failed: ${(err as Error).message} — moving on`);
      failed.push(coin);
    }
  }
  if (coins.length < 2) {
    if (failed.length) process.exit(1);
    return;
  }
  // Wallets recommended on more than one of these coins = repeat smart money
  const byWallet = new Map<string, Pick[]>();
  for (const p of picks) byWallet.set(p.wallet, [...(byWallet.get(p.wallet) ?? []), p]);
  const repeat = [...byWallet.entries()].filter(([, ps]) => new Set(ps.map((p) => p.sym)).size >= 2).sort((a, b) => b[1].length - a[1].length);
  console.log(`\n################ SUMMARY: ${coins.length} coins ################`);
  console.log(`  ${picks.length} recommended picks across ${coins.length - failed.length} coin(s)${failed.length ? ` · ${failed.length} skipped: ${failed.join(", ")}` : ""}`);
  console.log(`\n⭐ WALLETS RECOMMENDED ON 2+ OF THESE COINS (${repeat.length}) — strongest signal:`);
  if (!repeat.length) console.log("  none");
  for (const [w, ps] of repeat) {
    const total = ps.reduce((a, p) => a + p.pnlUsd, 0);
    console.log(`  ${w}  ${ps.map((p) => `$${p.sym} ${p.label} (${p.style}, ${signed(p.pnlUsd)})`).join(" · ")}  → total ${signed(total)}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
