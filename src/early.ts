/**
 * Early entry wallets for one Solana coin: the first wallets that bought after launch.
 *   GET /early?ca=<mint>   (src/api.ts)        npx tsx src/early.ts <mint>   (CLI check)
 *
 * CoinGecko has no "first buyers" list, so this reads the coin's launch-period transactions from the
 * Solana RPC (HELIUS_API_KEY / SOLANA_RPC_URL, same reader as `npm run coin`) and lists the first
 * EARLY_WALLETS distinct buyers. The launch time comes from the coin's pools on CoinGecko (GeckoTerminal).
 * Each wallet gets: seconds after launch, USD spent on its first buys, entry price, buys/sells in the window.
 * Only real wallets are listed. Left out: snipers (bought within CONFIG.sniperWindowSec of launch), bundles
 * (shared their first buy transaction with other wallets), the coin's creator, and bots (more than
 * BOT_MAX_TRADES trades in the launch window, or BOT_MICRO_BUYS+ buys averaging under BOT_MICRO_AVG_USD), and
 * wallets whose first buy was under MIN_FIRST_BUY_USD.
 * Results are saved in coin-data/ and kept EARLY_CACHE_HOURS, so a coin is only read once.
 */
import { config as loadEnv } from "dotenv";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { CONFIG } from "./config.js";
import { getTokenPools, getSolUsdHistory, GeckoPool } from "./gecko.js";
import { loadSolanaHistory, SOL_VENUE, SolCache, Row } from "./solana-history.js";
import { getSignaturesInRange } from "./helius.js";
import { priceAt } from "./profile.js";

loadEnv();

const DATA_DIR = "./coin-data";
const EARLY_WALLETS = 50; // listed
const EARLY_TARGET = 160; // read about this many distinct buyers (snipers, bundles and bots are dropped after)
const EARLY_MAX_TXS = 8000; // never read more launch transactions than this
const BOT_MAX_TRADES = 40;
const BOT_MICRO_BUYS = 10;
const BOT_MICRO_AVG_USD = 20;
const MIN_FIRST_BUY_USD = 5; // dust buys hidden (user, 7 Dec)
const EARLY_HOURS = 6; // never look further than this after launch
const EARLY_CACHE_HOURS = 24;

export type EarlyWallet = {
  rank: number;
  address: string;
  firstBuyAt: string;
  secondsAfterLaunch: number;
  firstBuyUsd: number | null;
  entryPriceUsd: number | null;
  buys: number;
  sells: number;
  firstBuyTx: string;
};
export type EarlyResult = {
  ca: string;
  chain: "solana";
  launchedAt: string;
  windowHours: number;
  txsRead: number;
  complete: boolean;
  leftOut: { snipers: number; bundles: number; bots: number; creator: number; dust: number };
  wallets: EarlyWallet[];
  source: string;
  at: string;
};

// ---------------- CoinGecko calls on the Pro (Analyst) key, same as analyze-ca.ts and agent.ts ----------------
// gecko.ts only knows the free/demo key, so without this the free GeckoTerminal limit (a few calls a minute) kicks in.
const PRO = "https://pro-api.coingecko.com/api/v3";
const proKey = () => process.env.COINGECKO_PRO_API_KEY || "";
async function proGet(path: string): Promise<any> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(PRO + path, { headers: { accept: "application/json", "x-cg-pro-api-key": proKey() }, signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (r?.ok) return r.json();
    if (r && r.status !== 429 && r.status < 500) return null;
    await new Promise((ok) => setTimeout(ok, 3000 * (attempt + 1)));
  }
  return null;
}
async function poolsOf(mint: string): Promise<GeckoPool[]> {
  if (!proKey()) return getTokenPools("solana", mint);
  const all = new Map<string, GeckoPool>();
  for (let page = 1; page <= 10; page++) {
    const json = await proGet(`/onchain/networks/solana/tokens/${encodeURIComponent(mint)}/pools?page=${page}`);
    const items: any[] = json?.data ?? [];
    for (const it of items) {
      const t = Math.floor(Date.parse(it?.attributes?.pool_created_at ?? "") / 1000);
      const p: GeckoPool = {
        address: String(it?.attributes?.address ?? ""),
        createdAt: t > 1577836800 ? t : NaN,
        reserveUsd: Number(it?.attributes?.reserve_in_usd ?? 0),
        dex: String(it?.relationships?.dex?.data?.id ?? "unknown"),
      };
      if (p.address) all.set(p.address, p);
    }
    if (items.length < 20) break;
  }
  return [...all.values()];
}
let solCache: { at: number; series: [number, number][] } | null = null;
async function solHistory_(): Promise<[number, number][]> {
  if (solCache && Date.now() - solCache.at < 3600_000) return solCache.series;
  let series: [number, number][] = [];
  if (proKey()) {
    const points = new Map<number, number>();
    for (const days of [365, 90]) {
      const json = await proGet(`/coins/solana/market_chart?vs_currency=usd&days=${days}`);
      for (const [ms, p] of (json?.prices ?? []) as [number, number][]) if (p > 0) points.set(Math.floor(ms / 1000), p);
    }
    series = [...points.entries()].sort((a, b) => a[0] - b[0]);
  } else series = await getSolUsdHistory().catch(() => []);
  if (series.length) solCache = { at: Date.now(), series };
  return series;
}

export class EarlyError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const inFlight = new Map<string, Promise<EarlyResult>>();
const failed = new Map<string, { at: number; error: unknown }>(); // a failed read isn't retried for 5 minutes

export function earlyBuyers(ca: string): Promise<EarlyResult> {
  ca = ca.trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(ca)) return Promise.reject(new EarlyError(400, "Early entry wallets are Solana-only for now"));
  if (!process.env.HELIUS_API_KEY && !process.env.SOLANA_RPC_URL) return Promise.reject(new EarlyError(503, "No Solana RPC set up (HELIUS_API_KEY or SOLANA_RPC_URL in .env)"));
  const running = inFlight.get(ca);
  if (running) return running;
  const f = failed.get(ca);
  if (f && Date.now() - f.at < 5 * 60_000) return Promise.reject(f.error);
  const p = run(ca)
    .catch((e) => {
      failed.set(ca, { at: Date.now(), error: e });
      throw e;
    })
    .finally(() => inFlight.delete(ca));
  p.catch(() => {}); // callers that stopped waiting must not crash the process
  inFlight.set(ca, p);
  return p;
}

// ---------------- tally: every buy/sell seen, in time order → the real early wallets ----------------
type S = { address: string; ts: number; tx: string; usd: number; tokens: number; buys: number; sells: number; usdKnown: boolean; buyUsd: number; bundle: boolean };
class Tally {
  by = new Map<string, S>();
  creator: string | null = null;
  txsRead = 0;
  constructor(public mint: string, public launch: number) {}
  buy(w: string, ts: number, tx: string, tokens: number, usd: number | null, bundle = false) {
    let s = this.by.get(w);
    if (!s) this.by.set(w, (s = { address: w, ts, tx, usd: 0, tokens: 0, buys: 0, sells: 0, usdKnown: true, buyUsd: 0, bundle }));
    s.buys++;
    s.buyUsd += usd ?? 0;
    if (tx === s.tx) {
      if (usd === null || !(usd > 0)) s.usdKnown = false;
      else s.usd += usd;
      s.tokens += tokens;
      if (bundle) s.bundle = true;
    }
  }
  sell(w: string) {
    const s = this.by.get(w);
    if (s) s.sells++; // sold before we saw a buy: not an early buyer
  }
  result(complete: boolean): EarlyResult {
    const list = [...this.by.values()].sort((a, b) => a.ts - b.ts);
    const perTx = new Map<string, number>();
    for (const s of list) perTx.set(s.tx, (perTx.get(s.tx) ?? 0) + 1);
    const leftOut = { snipers: 0, bundles: 0, bots: 0, creator: 0, dust: 0 };
    const real = list.filter((s) => {
      if (this.creator && s.address === this.creator) return (leftOut.creator++, false);
      if (s.ts - this.launch < CONFIG.sniperWindowSec) return (leftOut.snipers++, false);
      if (s.bundle || (perTx.get(s.tx) ?? 0) > 1) return (leftOut.bundles++, false);
      const bot = s.buys + s.sells > BOT_MAX_TRADES || (s.buys >= BOT_MICRO_BUYS && s.buyUsd / s.buys < BOT_MICRO_AVG_USD);
      if (bot) return (leftOut.bots++, false);
      if (s.usdKnown && s.usd > 0 && s.usd < MIN_FIRST_BUY_USD) return (leftOut.dust++, false);
      return true;
    });
    const r0 = (n: number) => Math.round(n * 100) / 100;
    return {
      ca: this.mint,
      chain: "solana",
      launchedAt: new Date(this.launch * 1000).toISOString(),
      windowHours: EARLY_HOURS,
      txsRead: this.txsRead,
      complete,
      leftOut,
      wallets: real.slice(0, EARLY_WALLETS).map((s, i) => ({
        rank: i + 1,
        address: s.address,
        firstBuyAt: new Date(s.ts * 1000).toISOString(),
        secondsAfterLaunch: Math.max(0, s.ts - this.launch),
        firstBuyUsd: s.usdKnown && s.usd > 0 ? r0(s.usd) : null,
        entryPriceUsd: s.usdKnown && s.usd > 0 && s.tokens > 0 ? s.usd / s.tokens : null,
        buys: s.buys,
        sells: s.sells,
        firstBuyTx: s.tx,
      })),
      source: "Launch time: CoinGecko on-chain pools (GeckoTerminal). Buyers: Solana transactions read from the RPC.",
      at: new Date().toISOString(),
    };
  }
  realCount() {
    return this.result(false).wallets.length;
  }
}

/** what the API can show while a coin is still being read */
const progress = new Map<string, EarlyResult>();
export const earlyProgress = (ca: string) => progress.get(ca.trim()) ?? null;

// ---------------- fast path: Helius parsed transactions, 100 per call ----------------
const HELIUS = () => process.env.HELIUS_API_KEY || "";
const STABLES = new Set(["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"]);
let lastHelius = 0;
async function heliusParse(sigs: string[]): Promise<any[] | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const wait = lastHelius + 120 - Date.now();
    if (wait > 0) await new Promise((ok) => setTimeout(ok, wait));
    lastHelius = Date.now();
    const r = await fetch(`https://api.helius.xyz/v0/transactions?api-key=${HELIUS()}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ transactions: sigs }),
      signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    if (r?.ok) return r.json();
    if (r && r.status !== 429 && r.status < 500) return null;
    await new Promise((ok) => setTimeout(ok, 1500 * (attempt + 1)));
  }
  return null;
}

/** one parsed transaction → buys/sells. The buyer is the fee payer; extra wallets receiving the coin = bundle */
function tallyParsed(t: Tally, tx: any, solUsd: (ts: number) => number) {
  if (!tx || tx.transactionError) return;
  const ts = Number(tx.timestamp) || 0;
  const fp = String(tx.feePayer ?? "");
  const net = new Map<string, number>();
  let stableOut = 0;
  for (const x of tx.tokenTransfers ?? []) {
    const a = Number(x.tokenAmount) || 0;
    if (x.mint === t.mint) {
      if (x.toUserAccount) net.set(x.toUserAccount, (net.get(x.toUserAccount) ?? 0) + a);
      if (x.fromUserAccount) net.set(x.fromUserAccount, (net.get(x.fromUserAccount) ?? 0) - a);
    } else if (STABLES.has(x.mint) && x.fromUserAccount === fp) stableOut += a;
  }
  if (!net.size) return;
  if (!t.creator && /CREATE|MINT/i.test(String(tx.type ?? ""))) t.creator = fp;
  const solChange = (acct: string) => Number((tx.accountData ?? []).find((d: any) => d.account === acct)?.nativeBalanceChange ?? 0) / 1e9;
  const mine = net.get(fp) ?? 0;
  if (mine > 0) {
    // other wallets that also got the coin and paid SOL in the same transaction: a bundle
    const others = [...net.entries()].filter(([w, v]) => w !== fp && v > 0 && solChange(w) < 0).map(([w]) => w);
    const usdOf = (w: string, extra = 0) => {
      const sol = -solChange(w);
      return sol > 0 || extra > 0 ? Math.max(0, sol) * solUsd(ts) + extra : null;
    };
    t.buy(fp, ts, tx.signature, mine, usdOf(fp, stableOut), others.length > 0);
    for (const w of others) t.buy(w, ts, tx.signature, net.get(w)!, usdOf(w), true);
  } else if (mine < 0) t.sell(fp);
}

async function readFast(t: Tally, solUsd: (ts: number) => number, onProgress: () => void): Promise<boolean> {
  const end = t.launch + EARLY_HOURS * 3600;
  let from = t.launch - 60;
  let win = 180; // grows while quiet
  while (from < end) {
    const to = Math.min(end, from + win - 1);
    const r = await getSignaturesInRange(t.mint, from, to);
    if (r.failed) throw new EarlyError(502, "The Solana node isn't answering — try again in a few minutes");
    const sigs = r.sigs.filter((s) => !s.err).sort((a, b) => (a.blockTime ?? 0) - (b.blockTime ?? 0) || (a.slot ?? 0) - (b.slot ?? 0));
    for (let i = 0; i < sigs.length; i += 100) {
      const chunk = sigs.slice(i, i + 100);
      const parsed = await heliusParse(chunk.map((s) => s.signature));
      if (!parsed) throw new Error("helius parse unavailable");
      const bySig = new Map(parsed.map((x: any) => [x?.signature, x]));
      for (const s of chunk) tallyParsed(t, bySig.get(s.signature), solUsd);
      t.txsRead += chunk.length;
      onProgress();
      if (t.txsRead >= EARLY_MAX_TXS) return false;
      // stop once there are enough real wallets AND a little extra was read, so bots show their trade counts
      if (t.realCount() >= EARLY_WALLETS && (t.by.size >= EARLY_TARGET || i + 100 >= sigs.length)) return true;
    }
    if (sigs.length < 500) win = Math.min(win * 2, 2 * 3600);
    from = to + 1;
  }
  return true;
}

// ---------------- slow path (no Helius key): the tracker's own reader ----------------
async function readSlow(t: Tally, pools: GeckoPool[], solUsd: (ts: number) => number): Promise<boolean> {
  const extra = pools.filter((p) => /^(raydium|orca)$/.test(p.dex)).sort((a, b) => b.reserveUsd - a.reserveUsd).slice(0, 2).map((p) => p.address);
  const buyersIn = (c: SolCache) => new Set(c.transfers.filter((r) => r[1] === SOL_VENUE && r[0] - t.launch >= CONFIG.sniperWindowSec).map((r) => r[2])).size;
  const cache = await loadSolanaHistory(DATA_DIR, t.mint, [t.mint, ...extra], t.launch - 300, {
    fresh: false,
    batchTxs: EARLY_MAX_TXS,
    until: t.launch + EARLY_HOURS * 3600,
    tag: "web-early",
    quiet: true,
    stopWhen: (c) => buyersIn(c) >= EARLY_TARGET,
    maxTxs: EARLY_MAX_TXS,
    firstWindowSec: 900,
  });
  const usdOf = (r: Row) => (r[5] === undefined ? null : (r[5] ?? 0) * solUsd(r[0]) + (r[6] ?? 0));
  t.creator = cache.creator;
  t.txsRead = cache.txsRead;
  for (const r of [...cache.transfers].sort((a, b) => a[0] - b[0]) as Row[]) {
    if (r[1] === SOL_VENUE) t.buy(r[2], r[0], r[4], r[3], usdOf(r));
    else if (r[2] === SOL_VENUE) t.sell(r[1]);
  }
  return cache.complete;
}

async function run(mint: string): Promise<EarlyResult> {
  mkdirSync(DATA_DIR, { recursive: true });
  const outFile = `${DATA_DIR}/early4_${mint}.json`;
  if (existsSync(outFile)) {
    const saved: EarlyResult = JSON.parse(readFileSync(outFile, "utf-8"));
    if (Date.now() - Date.parse(saved.at) < EARLY_CACHE_HOURS * 3600_000) return saved;
  }
  const [pools, sol] = await Promise.all([poolsOf(mint), solHistory_()]);
  const dated = pools.filter((p) => Number.isFinite(p.createdAt));
  if (!dated.length) throw new EarlyError(404, "No pools found for this coin, so its launch can't be dated");
  const launch = Math.min(...dated.map((p) => p.createdAt));
  const solUsd = (ts: number) => (sol.length ? priceAt(sol, ts) : 0);

  let t = new Tally(mint, launch);
  let complete: boolean;
  let lastSnap = 0;
  try {
    if (!HELIUS()) throw new Error("no helius key");
    complete = await readFast(t, solUsd, () => {
      if (Date.now() - lastSnap > 1500) (progress.set(mint, t.result(false)), (lastSnap = Date.now()));
    });
  } catch (e) {
    if (e instanceof EarlyError) throw e;
    t = new Tally(mint, launch);
    complete = await readSlow(t, pools, solUsd);
  } finally {
    progress.delete(mint);
  }
  const result = t.result(complete);
  writeFileSync(outFile, JSON.stringify(result));
  return result;
}

if (/(^|[\\/])early\.ts$/.test(process.argv[1] ?? "")) {
  const ca = process.argv[2];
  if (!ca) {
    console.log("usage: npx tsx src/early.ts <solana mint>");
    process.exit(1);
  }
  earlyBuyers(ca)
    .then((r) => {
      console.log(`launched ${r.launchedAt} · ${r.txsRead} transactions read · ${r.wallets.length} real early wallets (left out: ${r.leftOut.snipers} snipers, ${r.leftOut.bundles} bundles, ${r.leftOut.bots} bots, ${r.leftOut.creator} dev, ${r.leftOut.dust} buys under $${MIN_FIRST_BUY_USD})`);
      for (const w of r.wallets.slice(0, 15))
        console.log(`#${w.rank} ${w.address} +${w.secondsAfterLaunch}s ${w.firstBuyUsd ?? "?"}$ ${w.buys}b/${w.sells}s`);
    })
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}
export { tallyParsed as _tallyParsed, Tally as _Tally }; // for tests
