/**
 * Paste-a-CA analysis (for SmartThugs' front end). Works for any coin on any chain that CoinGecko or DexScreener
 * lists: Solana, Robinhood, Base, Ethereum, BSC, Elysium (DexScreener only), and so on.
 * Separate from the tracker: it reads the tracker's files but changes nothing in it.
 *
 *   npx tsx src/analyze-ca.ts <CA> [chain]   → prints a summary and saves ca-analysis/<chain>_<CA>.json
 *   npx tsx src/api.ts                        → the same as a web API: GET /analyze?ca=<CA>  (see src/api.ts)
 *
 * Where the data comes from (about 5 calls per CA; the same CA asked again within 2 minutes is answered from memory):
 *   CoinGecko with COINGECKO_PRO_API_KEY (Analyst plan or higher):
 *       coin stats + pools, token info (holders, top 10 %, mint/freeze authority, honeypot, dev holding),
 *       Top Traders (50, with profit), Top Holders (40 on Solana, 50 elsewhere), last 24h trades (300)
 *   No key: the free GeckoTerminal API — same coin stats and token info, but no traders / holders / trades
 *   DexScreener (free): when CoinGecko doesn't list the coin or its chain (e.g. Elysium) — basic stats only
 *   Our own files: watchlist-*.json + wallets.json (our smart wallets), coin-reports/ (if we've scanned this coin)
 *
 * The chain is worked out from the CA: Solana addresses directly, 0x addresses through CoinGecko's pool search
 * (the chain where the coin has the most liquidity), then DexScreener. Pass a chain to skip the guess.
 * Top traders that look like bots are marked with the tracker's own rules: more than CONFIG.maxBuysPerCoin buys,
 * or CONFIG.microBotMinBuys+ buys averaging under CONFIG.microBotMaxAvgUsd, or flagged (sniper, bot, bundled...)
 * in our own scan of the coin.
 */
import { config as loadEnv } from "dotenv";
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from "fs";
import { dirname } from "path";
import { CONFIG } from "./config.js";
import { parseCsv } from "./radar.js";
import { hasBadFlag } from "./rules.js";
import { sleep } from "./util.js";
import { isLaunchpadDex } from "./gecko.js";

loadEnv();

export const CA_SETTINGS = {
  cacheSeconds: 120, // same CA asked again within this → answered from memory (saves API credits)
  topTraders: 50,
  topHoldersSolana: 40, // CoinGecko's max on Solana
  topHoldersOther: 50,
  recentTrades: 300, // last 24h trades read (one call)
  // warnings
  warnTop10Pct: 50, // top 10 holders own more than this %
  warnDevPct: 10, // dev wallet holds more than this %
  warnLiquidityUsd: 10_000,
  warnAgeHours: 1,
  // scorecard (see scorecardOf)
  momentumUpPct: 10, // 24h price change at or above this (and buys ≥ sells) = up
  momentumDownPct: -20, // at or below this = down
  sellsOverBuys: 1.2, // or sells more than this × buys = down
  strongSmartWallets: 3, // this many of our wallets trading/holding it now = strong smart money
};

const PRO_BASE = "https://pro-api.coingecko.com/api/v3/onchain";
const FREE_BASE = "https://api.geckoterminal.com/api/v2";
const WALLETS_FILE = "./wallets.json";
const REPORT_DIR = "./coin-reports";
const DATA_DIR = "./coin-data";
const OUT_DIR = "./ca-analysis";

const SOLANA_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// Any chain's token address: EVM 0x…, Starknet 0x…(64), Solana, Tron T…, TON EQ…/UQ…, Sui/Aptos 0x…::module::NAME, etc.
const ANY_RE = /^[A-Za-z0-9][A-Za-z0-9:_.\-]{9,199}$/;
const enc = (a: string) => encodeURIComponent(a);
/** Compare addresses across formats: hex is case-insensitive and Starknet pads with leading zeros */
const normAddr = (a: string) => (/^0x[0-9a-f]+$/i.test(a) ? "0x" + a.slice(2).toLowerCase().replace(/^0+/, "") : a.toLowerCase());

// chain names people type → CoinGecko network ids
const CG_NET: Record<string, string> = {
  solana: "solana", sol: "solana", ethereum: "eth", eth: "eth", base: "base", robinhood: "robinhood",
  bsc: "bsc", bnb: "bsc", arbitrum: "arbitrum", polygon: "polygon_pos", avalanche: "avax", avax: "avax", optimism: "optimism",
  starknet: "starknet-alpha", sui: "sui-network", ton: "ton", tron: "tron", aptos: "aptos", blast: "blast", linea: "linea",
  sonic: "sonic", abstract: "abstract", hyperevm: "hyperevm", berachain: "berachain", elysium: "elysium",
  // anything else is passed to CoinGecko as typed; if CoinGecko doesn't know it, DexScreener is tried with the same name
};
// CoinGecko network ids → the names the tracker uses
const OUR_NAME: Record<string, string> = { eth: "ethereum", polygon_pos: "polygon", avax: "avalanche", "starknet-alpha": "starknet", "sui-network": "sui" };
// DexScreener chain ids → CoinGecko network ids
const DS_TO_CG: Record<string, string> = {
  solana: "solana", ethereum: "eth", base: "base", robinhood: "robinhood", bsc: "bsc", arbitrum: "arbitrum",
  polygon: "polygon_pos", avalanche: "avax", optimism: "optimism", starknet: "starknet-alpha", sui: "sui-network", ton: "ton",
  tron: "tron", aptos: "aptos",
};
// chains `npm run coin` can deep-scan
const TRACKER_CHAINS = new Set(["solana", "robinhood", "base", "ethereum"]);

export class CaError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const proKey = () => process.env.COINGECKO_PRO_API_KEY || "";
const keyOf = (a: string) => (a.startsWith("0x") ? a.toLowerCase() : a);
const num = (v: unknown): number | null => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const int = (v: unknown) => Math.round(num(v) ?? 0);
const r0 = (n: number | null) => (n === null ? null : Math.round(n));
const r2 = (n: number | null) => (n === null ? null : Math.round(n * 100) / 100);
const sanitize = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "");
const isoOf = (s: unknown) => {
  const t = Date.parse(String(s ?? ""));
  return Number.isFinite(t) && t > 1_577_836_800_000 ? new Date(t).toISOString() : null; // ignore placeholder 1970 dates
};
function usd(n: number | null | undefined): string {
  if (n === null || n === undefined) return "?";
  const a = Math.abs(n);
  const s = a >= 1e9 ? `$${(a / 1e9).toFixed(2)}B` : a >= 1e6 ? `$${(a / 1e6).toFixed(2)}M` : a >= 1e3 ? `$${(a / 1e3).toFixed(1)}k` : `$${a.toFixed(a < 1 && a > 0 ? 4 : 0)}`;
  return n < 0 ? `-${s}` : s;
}
const signedUsd = (n: number | null) => (n === null ? "?" : `${n >= 0 ? "+" : "-"}${usd(Math.abs(n))}`);
const ageText = (h: number) => (h < 1 ? `${Math.round(h * 60)} min` : h < 48 ? `${Math.round(h)}h` : `${Math.round(h / 24)} days`);

// ---------------- HTTP ----------------
type Got = { ok: boolean; status: number; json: any };
async function getJson(url: string, headers: Record<string, string> = {}): Promise<Got> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { accept: "application/json", ...headers }, signal: AbortSignal.timeout(15_000) });
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        await sleep(1500 * (attempt + 1));
        continue;
      }
      const json = await res.json().catch(() => null);
      return { ok: res.ok, status: res.status, json };
    } catch {
      if (attempt < 2) {
        await sleep(1000);
        continue;
      }
    }
  }
  return { ok: false, status: 0, json: null };
}

/** CoinGecko on-chain call (Analyst key if set, otherwise the free GeckoTerminal API). null = nothing / refused. */
async function cg(path: string, notes: string[] | null, what: string): Promise<any> {
  const key = proKey();
  const r = await getJson((key ? PRO_BASE : FREE_BASE) + path, key ? { "x-cg-pro-api-key": key } : {});
  if (r.ok) return r.json;
  if (notes) {
    if (r.status === 404) notes.push(`${what}: CoinGecko has no data for this coin`);
    else if (r.status === 401 || r.status === 403) notes.push(`${what}: CoinGecko refused (${r.status}) — needs the Analyst plan or higher`);
    else if (r.status === 429) notes.push(`${what}: CoinGecko rate limit — try again in a minute`);
    else notes.push(`${what}: CoinGecko error ${r.status || "(network)"}`);
  }
  return null;
}

// ---------------- our own data (smart wallets + earlier scans) ----------------
type Known = {
  address: string;
  chains: Set<string>;
  labels: Set<string>;
  files: Set<string>;
  tokens: Set<string>;
  rank?: number;
  score?: number;
  group?: string;
  pnlUsd?: number | null;
  funds?: string;
};
type KnownData = { at: number; map: Map<string, Known>; scanSymbols: Map<string, string> };
let knownCache: KnownData | null = null;

function expand(patterns: string[]): string[] {
  const out: string[] = [];
  for (const p of patterns) {
    if (!p.includes("*")) {
      if (existsSync(p)) out.push(p);
      continue;
    }
    const dir = dirname(p);
    const re = new RegExp("^" + p.slice(dir.length + 1).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
    if (existsSync(dir)) for (const f of readdirSync(dir).sort()) if (re.test(f)) out.push(`${dir}/${f}`);
  }
  return [...new Set(out)];
}

/** Every wallet the alert bot watches (all chains) + wallets.json scores. Re-read at most every 5 minutes. */
function loadKnown(): KnownData {
  if (knownCache && Date.now() - knownCache.at < 5 * 60_000) return knownCache;
  const map = new Map<string, Known>();
  const scanSymbols = new Map<string, string>(); // "chain:token" → symbol of our scan
  const get = (addr: string) => {
    const k = keyOf(addr);
    let e = map.get(k);
    if (!e) map.set(k, (e = { address: addr, chains: new Set(), labels: new Set(), files: new Set(), tokens: new Set() }));
    return e;
  };
  for (const file of expand(CONFIG.alertWatchlists)) {
    let data: any;
    try {
      data = JSON.parse(readFileSync(file, "utf-8"));
    } catch {
      continue;
    }
    for (const w of data.wallets ?? []) {
      if (!w?.wallet) continue;
      const e = get(String(w.wallet));
      for (const c of w.chains ?? [w.family]) if (c) e.chains.add(String(c));
      if (w.label) e.labels.add(String(w.label));
      e.files.add(file.replace(/^\.\//, ""));
      for (const t of w.tokens ?? []) {
        if (!t?.token) continue;
        e.tokens.add(keyOf(String(t.token)));
        const sk = `${t.chain}:${keyOf(String(t.token))}`;
        if (t.symbol && !scanSymbols.has(sk)) scanSymbols.set(sk, String(t.symbol));
      }
    }
  }
  if (existsSync(WALLETS_FILE)) {
    try {
      for (const w of JSON.parse(readFileSync(WALLETS_FILE, "utf-8")).wallets ?? []) {
        if (!w?.address) continue;
        const e = get(String(w.address));
        e.chains.add("solana");
        Object.assign(e, { rank: w.rank, score: w.score, group: w.group, pnlUsd: w.pnlUsd ?? null, funds: w.funds });
        for (const f of w.foundOn ?? []) if (f?.mint) e.tokens.add(String(f.mint));
      }
    } catch {}
  }
  return (knownCache = { at: Date.now(), map, scanSymbols });
}

/** Our own `npm run coin` report for this coin, if we've scanned it. */
function findScan(chainKey: string, ca: string, symbol: string | undefined, scanSymbols: Map<string, string>): string | null {
  if (!existsSync(REPORT_DIR)) return null;
  const names: string[] = [];
  const known = scanSymbols.get(`${chainKey}:${keyOf(ca)}`);
  if (known) names.push(sanitize(known));
  const scanned = [`${chainKey}_${ca}.json`, `${chainKey}_${ca.toLowerCase()}.json`, `solana_${ca}_wallets.json`].some((f) => existsSync(`${DATA_DIR}/${f}`));
  if (scanned) names.push(sanitize(symbol ?? "") || ca.slice(0, 8));
  for (const n of names) {
    const f = `${REPORT_DIR}/${n}_${chainKey}.csv`;
    if (n && existsSync(f)) return f;
  }
  return null;
}

// ---------------- DexScreener fallback ----------------
async function dexscreener(ca: string, chain?: string) {
  const r = await getJson(`https://api.dexscreener.com/latest/dex/tokens/${enc(ca)}`);
  if (!r.ok && r.status !== 404) throw new CaError(502, `Couldn't reach CoinGecko / DexScreener right now (${r.status || "network error"}) — try again in a minute`);
  const pairs: any[] = (r.json?.pairs ?? []).filter(
    (p: any) => normAddr(String(p?.baseToken?.address ?? "")) === normAddr(ca) && (!chain || p.chainId === chain)
  );
  if (!pairs.length) return null;
  pairs.sort((a, b) => (num(b?.liquidity?.usd) ?? 0) - (num(a?.liquidity?.usd) ?? 0));
  const chainId = String(pairs[0].chainId);
  return { chainId, pairs: pairs.filter((p) => p.chainId === chainId) };
}

/** Find which CoinGecko network a token lives on (any chain): the one where its pools hold the most liquidity. */
async function cgNetworkOf(ca: string): Promise<string | null> {
  const json = await cg(`/search/pools?query=${enc(ca)}`, null, "search");
  const want = normAddr(ca);
  const byNet = new Map<string, number>();
  for (const p of json?.data ?? []) {
    for (const rel of ["base_token", "quote_token"]) {
      const id = String(p?.relationships?.[rel]?.data?.id ?? "");
      // token ids look like "<network>_<address>"; networks and addresses can both contain "_", so try each split
      let net: string | null = null;
      for (let i = id.indexOf("_"); i > 0; i = id.indexOf("_", i + 1))
        if (normAddr(id.slice(i + 1)) === want) {
          net = id.slice(0, i);
          break;
        }
      if (!net) continue;
      net = String(p?.relationships?.network?.data?.id ?? net);
      byNet.set(net, (byNet.get(net) ?? 0) + (num(p?.attributes?.reserve_in_usd) ?? 0));
    }
  }
  return [...byNet].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

// ---------------- the analysis ----------------
const cache = new Map<string, { at: number; value: any }>();
const inflight = new Map<string, Promise<any>>();

/** Analyse any coin by its contract address, on any chain. chain is optional (solana, base, robinhood, bsc, starknet, sui, elysium...). */
export async function analyzeCa(caIn: string, chainIn?: string): Promise<any> {
  const ca = String(caIn ?? "").trim();
  if (!ANY_RE.test(ca)) throw new CaError(400, "That doesn't look like a token contract address");
  const chainArg = chainIn ? String(chainIn).trim().toLowerCase() : undefined;
  const key = `${chainArg ?? ""}:${keyOf(ca)}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CA_SETTINGS.cacheSeconds * 1000) return hit.value;
  if (inflight.has(key)) return inflight.get(key);
  const job = run(ca, chainArg)
    .then((value) => {
      cache.set(key, { at: Date.now(), value });
      if (cache.size > 500) cache.delete(cache.keys().next().value!);
      return value;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

async function run(ca: string, chainArg?: string) {
  const notes: string[] = [];
  const nowMs = Date.now();
  const hasKey = !!proKey();
  if (!hasKey) notes.push("No COINGECKO_PRO_API_KEY: coin stats only (free GeckoTerminal). Top traders, top holders and recent trades need the Analyst plan");

  // 1) which chain
  let net: string | null = chainArg ? CG_NET[chainArg] ?? chainArg : SOLANA_RE.test(ca) ? "solana" : await cgNetworkOf(ca);
  const tokenPath = (n: string) => `/networks/${n}/tokens/${enc(ca)}?include=top_pools`;
  let tok = net ? await cg(tokenPath(net), null, "token") : null;
  if (!tok?.data && !chainArg && net === "solana") {
    // looked like Solana but isn't on Solana (e.g. a Tron T… address): ask CoinGecko which chain it's on
    const other = await cgNetworkOf(ca);
    if (other && other !== "solana") {
      const t2 = await cg(tokenPath(other), null, "token");
      if (t2?.data) {
        tok = t2;
        net = other;
      }
    }
  }
  let ds: Awaited<ReturnType<typeof dexscreener>> = null;
  if (!tok?.data) {
    // not on CoinGecko (or chain unknown) → DexScreener on any chain (or the one asked for); try CoinGecko once more there
    const dsChain = chainArg ? Object.keys(DS_TO_CG).find((k) => DS_TO_CG[k] === net) ?? chainArg : undefined;
    ds = await dexscreener(ca, dsChain);
    if (!ds) throw new CaError(404, "No trading pool found for this CA on CoinGecko or DexScreener" + (chainArg ? ` (chain: ${chainArg})` : ""));
    const alt = DS_TO_CG[ds.chainId];
    if (alt && alt !== net) {
      tok = await cg(tokenPath(alt), null, "token");
      if (tok?.data) net = alt;
    }
  }
  if (tok?.data) return fromCoinGecko(ca, net!, tok, notes, nowMs, hasKey);
  return fromDexScreener(ca, ds!, notes, nowMs);
}

const SCAN_ONLY = "found on this coin by our scan";

function smartCollector(known: KnownData) {
  const smart = new Map<string, any>();
  const touch = (addr: string, how: string, extra: Record<string, unknown> = {}) => {
    const k = keyOf(addr);
    const kn = known.map.get(k);
    if (!kn) return;
    let s = smart.get(k);
    if (!s) {
      s = {
        address: kn.address,
        ourRank: kn.rank ?? null,
        ourScore: kn.score ?? null,
        ourGroup: kn.group ?? null,
        ourLabels: [...kn.labels].slice(0, 6),
        ourChains: [...kn.chains],
        ourPnlUsdAllCoins: kn.pnlUsd ?? null,
        seenAs: [] as string[],
      };
      smart.set(k, s);
    }
    if (!s.seenAs.includes(how)) s.seenAs.push(how);
    s.liveNow = s.seenAs.some((x: string) => x !== SCAN_ONLY); // top trader / top holder / traded in the last 24h
    Object.assign(s, extra);
  };
  const list = () =>
    [...smart.values()].sort(
      (a, b) => Number(b.liveNow) - Number(a.liveNow) || (b.ourScore ?? -1) - (a.ourScore ?? -1) || (b.realizedPnlUsd ?? 0) - (a.realizedPnlUsd ?? 0)
    );
  return { touch, list };
}

/** Candle size for the mini chart: young coins get 5-minute candles, older ones 15-minute or 4-hour. */
function chartPlan(ageH: number | null) {
  if (ageH !== null && ageH <= 6) return { tf: "minute", agg: 5, limit: 72, label: "5m" };
  if (ageH !== null && ageH <= 72) return { tf: "minute", agg: 15, limit: 96, label: "15m" };
  return { tf: "hour", agg: 4, limit: 42, label: "4h" };
}

function chartOf(json: any, interval: string) {
  const list: any[] = json?.data?.attributes?.ohlcv_list ?? [];
  const candles = list
    .map((c) => ({ t: int(c?.[0]), o: num(c?.[1]), h: num(c?.[2]), l: num(c?.[3]), c: num(c?.[4]), v: r0(num(c?.[5])) }))
    .filter((c) => c.t > 0 && c.c !== null)
    .sort((a, b) => a.t - b.t);
  if (!candles.length) return null;
  const first = candles[0].o ?? candles[0].c!;
  const last = candles[candles.length - 1].c!;
  return {
    interval,
    from: new Date(candles[0].t * 1000).toISOString(),
    to: new Date(candles[candles.length - 1].t * 1000).toISOString(),
    hours: r2((candles[candles.length - 1].t - candles[0].t) / 3600),
    changePct: first ? r2((last / first - 1) * 100) : null,
    candles,
  };
}

/** Where the coin launched (pump.fun, bonk.fun...): a launchpad pool if CoinGecko lists one, else the mint's vanity ending. */
function launchpadOf(ca: string, dexIds: string[]): string | null {
  const names: Record<string, string> = { "pump-fun": "pump.fun", pumpfun: "pump.fun", "letsbonk-fun": "bonk.fun", "raydium-launchlab": "LaunchLab" };
  const lp = dexIds.find((d) => d && isLaunchpadDex(d));
  if (lp) return names[lp] ?? lp;
  if (/pump$/.test(ca)) return "pump.fun";
  if (/bonk$/.test(ca)) return "bonk.fun";
  return null;
}

const isOn = (v: unknown) => v !== null && v !== undefined && v !== false && !["", "no", "false", "none", "null", "0", "disabled", "revoked", "unknown"].includes(String(v).toLowerCase());
/** CoinGecko sends null, "" or the word "unknown" when it hasn't checked something */
const unknownVal = (v: unknown) => v === null || v === undefined || ["", "unknown", "null"].includes(String(v).toLowerCase());
const isHoneypot = (v: unknown) => v === true || String(v).toLowerCase() === "yes" || String(v).toLowerCase() === "true";

/**
 * Plain scorecard — not a buy/sell call. Three parts, each with its reasons, and an overall setup:
 *   safety       fail: honeypot, or mint authority still on (Solana)
 *                caution: freeze authority, top 10 > warnTop10Pct, dev > warnDevPct, thin liquidity, very new,
 *                         or most top traders look like bots
 *   smartMoney   strong: strongSmartWallets+ of our wallets are top traders / top holders / traded in 24h; some: 1+
 *   momentum     up: 24h price ≥ momentumUpPct and buys ≥ sells; down: ≤ momentumDownPct, or sells > sellsOverBuys × buys
 *                while the price isn't rising
 *   overall      weak: safety fail, or no smart money and momentum down; strong: safety pass + strong smart money and
 *                momentum not down; otherwise mixed
 */
function scorecardOf(o: any) {
  const t = o.token;
  const s = o.safety;
  const fail: string[] = [];
  const caution: string[] = [];
  if (isHoneypot(s?.honeypot)) fail.push("CoinGecko flags it as a possible honeypot");
  if (t.chain === "solana" && isOn(s?.mintAuthority)) fail.push("mint authority still on");
  if (isOn(s?.freezeAuthority)) caution.push("freeze authority on");
  if ((s?.top10Pct ?? 0) > CA_SETTINGS.warnTop10Pct) caution.push(`top 10 holders own ${s.top10Pct}%`);
  if ((s?.devHoldingPct ?? 0) > CA_SETTINGS.warnDevPct) caution.push(`dev holds ${s.devHoldingPct}%`);
  if (t.liquidityUsd !== null && t.liquidityUsd < CA_SETTINGS.warnLiquidityUsd) caution.push(`thin liquidity (${usd(t.liquidityUsd)})`);
  if (t.ageHours !== null && t.ageHours < CA_SETTINGS.warnAgeHours) caution.push(`less than ${CA_SETTINGS.warnAgeHours}h old`);
  const st = o.topTradersStats;
  if (st?.read && st.likelyBots / st.read > 0.5) caution.push(`${st.likelyBots} of its ${st.read} top traders look like bots`);
  const missing = s
    ? [
        unknownVal(s.honeypot) ? "honeypot status" : "",
        t.chain === "solana" && unknownVal(s.mintAuthority) ? "mint authority" : "",
        s.devHoldingPct === null || s.devHoldingPct === undefined ? "dev holding" : "",
        t.chain === "solana" && unknownVal(s.freezeAuthority) ? "freeze authority" : "",
      ].filter(Boolean)
    : [];
  const safety = {
    level: fail.length ? "fail" : caution.length ? "caution" : !s ? "unknown" : missing.length ? "partial" : "pass",
    reasons: [
      ...fail,
      ...caution,
      ...(!fail.length && !caution.length && s && !missing.length ? ["no red flags in the checks we run"] : []),
      ...(missing.length ? [`not available from CoinGecko for this coin: ${missing.join(", ")}`] : []),
      ...(!s ? ["no safety data for this coin"] : []),
    ],
  };

  const live = (o.smartWallets as any[]).filter((w) => w.liveNow);
  const canSee = o.topTraders !== null || o.topHolders !== null || o.recentTrades !== null;
  const net24 = live.reduce((sum, w) => sum + (w.last24hBuyUsd ?? 0) - (w.last24hSellUsd ?? 0), 0);
  // "none" only counts when we could see the coin's top traders; without them a miss means "can't tell"
  const smartMoney = {
    level: !canSee ? "unknown" : live.length >= CA_SETTINGS.strongSmartWallets ? "strong" : live.length ? "some" : o.topTraders === null ? "unknown" : "none",
    wallets: live.length,
    net24hUsd: canSee ? r0(net24) : null,
    reasons: !canSee
      ? ["needs the CoinGecko Analyst key (top traders, holders, trades)"]
      : [
          live.length
            ? `${live.length} of our tracked wallets ${live.length === 1 ? "is a" : "are"} top trader${live.length === 1 ? "" : "s"}, holder${live.length === 1 ? "" : "s"} or traded it in the last 24h`
            : o.topTraders === null
              ? `none of our wallets seen among its top holders or latest ${CA_SETTINGS.recentTrades} trades, but CoinGecko has no top-trader list for this coin, so we can't tell`
              : "none of our wallets are among its top traders, top holders or latest trades",
          ...(net24 ? [`together they ${net24 > 0 ? "bought" : "sold"} ${usd(Math.abs(net24))} more than they ${net24 > 0 ? "sold" : "bought"} in 24h`] : []),
        ],
  };

  const ch = t.priceChangePct?.h24 ?? null;
  const b = t.txns24h?.buys ?? null;
  const sl = t.txns24h?.sells ?? null;
  // heavy selling only counts as "down" when the price isn't rising
  const down = (ch !== null && ch <= CA_SETTINGS.momentumDownPct) || (b !== null && sl !== null && sl > CA_SETTINGS.sellsOverBuys * b && (ch === null || ch <= 0));
  const up = ch !== null && ch >= CA_SETTINGS.momentumUpPct && (b === null || sl === null || b >= sl);
  const momentum = {
    level: ch === null && b === null ? "unknown" : down ? "down" : up ? "up" : "flat",
    reasons: [
      ...(ch !== null ? [`24h price ${ch >= 0 ? "+" : ""}${ch}%`] : []),
      ...(b !== null && sl !== null ? [`${b.toLocaleString("en-US")} buys / ${sl.toLocaleString("en-US")} sells in 24h`] : []),
    ],
  };

  const overall =
    safety.level === "fail" || (smartMoney.level === "none" && momentum.level === "down")
      ? "weak"
      : safety.level === "pass" && smartMoney.level === "strong" && momentum.level !== "down"
        ? "strong"
        : "mixed";
  return { overall, safety, smartMoney, momentum, note: "Not financial advice: a summary of the data, not a buy or sell call" };
}

function buildWarnings(t: any, s: any | null): string[] {
  const w: string[] = [];
  const on = isOn;
  if (isHoneypot(s?.honeypot)) w.push("Honeypot: CoinGecko flags that you may not be able to sell");
  if (on(s?.mintAuthority)) w.push("Mint authority still on: more coins can be minted");
  if (on(s?.freezeAuthority)) w.push("Freeze authority on: wallets can be frozen");
  if ((s?.top10Pct ?? 0) > CA_SETTINGS.warnTop10Pct) w.push(`Top 10 holders own ${s.top10Pct}%`);
  if ((s?.devHoldingPct ?? 0) > CA_SETTINGS.warnDevPct) w.push(`Dev wallet holds ${s.devHoldingPct}%`);
  if (t.liquidityUsd !== null && t.liquidityUsd < CA_SETTINGS.warnLiquidityUsd) w.push(`Thin liquidity (${usd(t.liquidityUsd)})`);
  if (t.ageHours !== null && t.ageHours < CA_SETTINGS.warnAgeHours) w.push(`Less than ${CA_SETTINGS.warnAgeHours}h old`);
  return w;
}

async function fromCoinGecko(ca: string, net: string, tok: any, notes: string[], nowMs: number, hasKey: boolean) {
  const chain = OUR_NAME[net] ?? net;
  const a = tok.data.attributes ?? {};
  const pools: any[] = (tok.included ?? []).filter((x: any) => x?.type === "pool");
  pools.sort((x, y) => (num(y?.attributes?.reserve_in_usd) ?? 0) - (num(x?.attributes?.reserve_in_usd) ?? 0));
  const main = pools[0]?.attributes;
  const created = pools.map((p) => Date.parse(isoOf(p?.attributes?.pool_created_at) ?? "")).filter(Number.isFinite);
  const launchMs = created.length ? Math.min(...created) : null;
  const ageH = launchMs ? (nowMs - launchMs) / 3_600_000 : null;
  const plan = chartPlan(ageH);

  // 2) everything else in parallel (Analyst-only calls are skipped without a key)
  const holdersN = net === "solana" ? CA_SETTINGS.topHoldersSolana : CA_SETTINGS.topHoldersOther;
  const [info, tt, th, tr, ohlcv] = await Promise.all([
    cg(`/networks/${net}/tokens/${enc(ca)}/info`, notes, "token info"),
    hasKey ? cg(`/networks/${net}/tokens/${enc(ca)}/top_traders?traders=${CA_SETTINGS.topTraders}&sort=realized_pnl_usd_desc&include_address_label=true`, notes, "top traders") : null,
    hasKey ? cg(`/networks/${net}/tokens/${enc(ca)}/top_holders?holders=${holdersN}&include_pnl_details=true`, notes, "top holders") : null,
    hasKey ? cg(`/networks/${net}/tokens/${enc(ca)}/trades?trading_period=1d&per_page=${CA_SETTINGS.recentTrades}`, notes, "recent trades") : null,
    main?.address ? cg(`/networks/${net}/pools/${enc(String(main.address))}/ohlcv/${plan.tf}?aggregate=${plan.agg}&limit=${plan.limit}&currency=usd`, notes, "chart") : null,
  ]);

  const token = {
    name: a.name ?? null,
    symbol: a.symbol ?? null,
    address: ca,
    chain,
    priceUsd: num(a.price_usd),
    marketCapUsd: r0(num(a.market_cap_usd) ?? num(a.fdv_usd)),
    marketCapIsFdv: num(a.market_cap_usd) === null && num(a.fdv_usd) !== null,
    fdvUsd: r0(num(a.fdv_usd)),
    liquidityUsd: r0(num(a.total_reserve_in_usd) ?? num(main?.reserve_in_usd)),
    volume24hUsd: r0(num(a.volume_usd?.h24)),
    priceChangePct: main
      ? Object.fromEntries(["m5", "h1", "h6", "h24"].map((k) => [k, r2(num(main.price_change_percentage?.[k]))]))
      : null,
    txns24h: main?.transactions?.h24
      ? { buys: int(main.transactions.h24.buys), sells: int(main.transactions.h24.sells), buyers: int(main.transactions.h24.buyers), sellers: int(main.transactions.h24.sellers), pool: "main pool" }
      : null,
    launchedAt: launchMs ? new Date(launchMs).toISOString() : null,
    ageHours: launchMs ? r2((nowMs - launchMs) / 3_600_000) : null,
    // age comes from the oldest pool CoinGecko lists; without the launchpad pool the coin may be older than this
    ageIsMinimum: !pools.some((p) => isLaunchpadDex(String(p?.relationships?.dex?.data?.id ?? ""))),
    mainPool: main
      ? { address: main.address, name: main.name ?? null, dex: pools[0]?.relationships?.dex?.data?.id ?? null, liquidityUsd: r0(num(main.reserve_in_usd)) }
      : null,
    pools: pools.length,
    launchpad: launchpadOf(ca, pools.map((p) => String(p?.relationships?.dex?.data?.id ?? ""))),
    description: null as string | null, // project's own description (unvetted), from token info
    image: a.image_url && a.image_url !== "missing.png" ? a.image_url : null,
    coingeckoId: a.coingecko_coin_id ?? null,
  };
  const chart = chartOf(ohlcv, plan.label);

  const ia = info?.data?.attributes;
  if (ia?.description) token.description = String(ia.description).slice(0, 800);
  const dist = ia?.holders?.distribution_percentage ?? null;
  const safety = ia
    ? {
        holders: num(ia.holders?.count),
        top10Pct: r2(num(dist?.top_10)),
        distributionPct: dist ? Object.fromEntries(Object.entries(dist).map(([k, v]) => [k, r2(num(v))])) : null,
        mintAuthority: ia.mint_authority ?? null,
        freezeAuthority: ia.freeze_authority ?? null,
        honeypot: ia.is_honeypot ?? null,
        devAddress: ia.developer_address ?? null,
        devHoldingPct: r2(num(ia.developer_holding_percentage)),
        gtScore: r2(num(ia.gt_score)),
        verified: ia.gt_verified ?? null,
        launchpad: ia.launchpad_details
          ? {
              graduationPct: r2(num(ia.launchpad_details.graduation_percentage)),
              graduated: ia.launchpad_details.completed ?? null,
              graduatedAt: isoOf(ia.launchpad_details.completed_at),
            }
          : null,
      }
    : null;
  const links = {
    website: ia?.websites?.[0] ?? null,
    twitter: ia?.twitter_handle ? `https://x.com/${ia.twitter_handle}` : null,
    telegram: ia?.telegram_handle ? `https://t.me/${ia.telegram_handle}` : null,
    discord: ia?.discord_url ?? null,
    geckoterminal: token.mainPool ? `https://www.geckoterminal.com/${net}/pools/${token.mainPool.address}` : null,
    chartEmbed: token.mainPool ? `https://www.geckoterminal.com/${net}/pools/${token.mainPool.address}?embed=1&info=0&swaps=0` : null,
    dexscreener: `https://dexscreener.com/${chain}/${ca}`,
  };

  // 3) our side: smart wallets and our own scan of this coin
  const known = loadKnown();
  const { touch, list } = smartCollector(known);
  const scanFile = findScan(chain, ca, a.symbol, known.scanSymbols);
  const scanRows = scanFile ? parseCsv(readFileSync(scanFile, "utf-8")).filter((r) => r.wallet) : [];
  const flagsOf = new Map(scanRows.map((r) => [keyOf(r.wallet), (r.flags ?? "").split(/;\s*/).filter(Boolean)]));

  let topTraders: any[] | null = null;
  let topTradersStats: any = null;
  if (tt) {
    const traders: any[] = (tt?.data?.attributes?.traders ?? []).map((t: any) => {
      const buys = int(t.total_buy_count);
      const sells = int(t.total_sell_count);
      const buyUsd = num(t.total_buy_usd);
      const avgBuy = buys && buyUsd !== null ? buyUsd / buys : null;
      const ourFlags = flagsOf.get(keyOf(String(t.address))) ?? [];
      const botReason =
        buys > CONFIG.maxBuysPerCoin
          ? `${buys} buys on this coin`
          : buys >= CONFIG.microBotMinBuys && avgBuy !== null && avgBuy < CONFIG.microBotMaxAvgUsd
            ? `${buys} buys averaging ${usd(avgBuy)}`
            : hasBadFlag(ourFlags, chain)
              ? `flagged in our scan: ${ourFlags.join(", ")}`
              : null;
      return {
        address: t.address,
        label: t.label ?? t.name ?? null,
        realizedPnlUsd: r0(num(t.realized_pnl_usd)),
        unrealizedPnlUsd: r0(num(t.unrealized_pnl_usd)),
        buyUsd: r0(buyUsd),
        sellUsd: r0(num(t.total_sell_usd)),
        buys,
        sells,
        avgBuyPriceUsd: num(t.average_buy_price_usd),
        avgSellPriceUsd: num(t.average_sell_price_usd),
        tokenBalance: num(t.token_balance),
        likelyBot: botReason !== null,
        botReason,
        ourFlags,
        explorer: t.explorer_url ?? null,
      };
    });
    topTraders = traders;
    const clean = traders.filter((t) => !t.likelyBot);
    topTradersStats = {
      read: traders.length,
      likelyBots: traders.length - clean.length,
      inProfit: clean.filter((t) => (t.realizedPnlUsd ?? 0) + (t.unrealizedPnlUsd ?? 0) > 0).length,
      bestPnlUsd: clean.length ? Math.max(...clean.map((t) => (t.realizedPnlUsd ?? 0) + (t.unrealizedPnlUsd ?? 0))) : null,
      totalRealizedPnlUsd: r0(clean.reduce((s, t) => s + (t.realizedPnlUsd ?? 0), 0)),
    };
    for (const t of traders.filter((x) => !x.likelyBot))
      touch(t.address, "top trader", {
        realizedPnlUsd: t.realizedPnlUsd,
        unrealizedPnlUsd: t.unrealizedPnlUsd,
        buyUsd: t.buyUsd,
        sellUsd: t.sellUsd,
        buys: t.buys,
        sells: t.sells,
      });
  }

  let topHolders: any[] | null = null;
  if (th) {
    const holders: any[] = (th?.data?.attributes?.holders ?? []).map((h: any) => ({
      rank: int(h.rank),
      address: h.address,
      label: h.label ?? null, // pools, exchanges, bonding curves usually have a label
      pct: r2(num(h.percentage)),
      valueUsd: r0(num(h.value)),
      buys: num(h.total_buy_count),
      sells: num(h.total_sell_count),
      avgBuyPriceUsd: num(h.average_buy_price_usd),
      realizedPnlUsd: r0(num(h.realized_pnl_usd)),
      unrealizedPnlUsd: r0(num(h.unrealized_pnl_usd)),
      ourFlags: flagsOf.get(keyOf(String(h.address))) ?? [],
      explorer: h.explorer_url ?? null,
    }));
    topHolders = holders;
    for (const h of holders) touch(h.address, "top holder", { holdingPct: h.pct, holdingUsd: h.valueUsd });
  }

  let recentTrades: any = null;
  if (tr) {
    const trades: any[] = (tr?.data ?? []).map((x: any) => x?.attributes ?? {});
    const per = new Map<string, { buyUsd: number; sellUsd: number; last: string }>();
    let buyUsd = 0, sellUsd = 0, buys = 0, sells = 0;
    for (const x of trades) {
      const v = num(x.volume_in_usd) ?? 0;
      const who = String(x.tx_from_address ?? "");
      const p = per.get(keyOf(who)) ?? { buyUsd: 0, sellUsd: 0, last: "" };
      if (x.kind === "buy") {
        buys++;
        buyUsd += v;
        p.buyUsd += v;
      } else if (x.kind === "sell") {
        sells++;
        sellUsd += v;
        p.sellUsd += v;
      }
      const ts = isoOf(x.block_timestamp) ?? "";
      if (ts > p.last) p.last = ts;
      if (who) {
        per.set(keyOf(who), p);
        touch(who, "traded in last 24h", { last24hBuyUsd: r0(p.buyUsd), last24hSellUsd: r0(p.sellUsd), lastTradeAt: p.last || null });
      }
    }
    recentTrades = {
      period: "24h",
      read: trades.length,
      buys,
      sells,
      buyUsd: r0(buyUsd),
      sellUsd: r0(sellUsd),
      uniqueWallets: per.size,
      note: trades.length >= CA_SETTINGS.recentTrades ? `latest ${CA_SETTINGS.recentTrades} trades only` : null,
    };
  }

  for (const kn of known.map.values()) if (kn.tokens.has(keyOf(ca))) touch(kn.address, SCAN_ONLY);

  const bad = (r: Record<string, string>) => hasBadFlag((r.flags ?? "").split(/;\s*/).filter(Boolean), chain);
  const rec = scanRows.filter((r) => r.recommended === "yes" && !bad(r));
  const ourScan = scanFile
    ? {
        file: scanFile.replace(/^\.\//, ""),
        walletsInReport: scanRows.length,
        flaggedSnipersBots: scanRows.filter(bad).length,
        recommended: rec.length,
        topRecommended: rec
          .sort((x, y) => Number(y.pnl_usd || 0) - Number(x.pnl_usd || 0))
          .slice(0, 10)
          .map((r) => ({
            wallet: r.wallet,
            label: r.label || null,
            style: r.style || null,
            pnlUsd: num(r.pnl_usd),
            investedUsd: num(r.invested_usd),
            entryMcapUsd: num(r.entry_mcap_usd),
            earlyRank: num(r.early_rank),
            status: r.status || null,
            stillTrading: r.still_trading || null,
            lastTradeUtc: r.last_trade_utc || null,
          })),
      }
    : null;

  const smartWallets = list();
  const warnings = buildWarnings(token, safety);
  return finish({
    ca,
    chain,
    network: net,
    source: hasKey ? "coingecko" : "geckoterminal",
    token,
    chart,
    safety,
    links,
    topTradersStats,
    topTraders,
    topHolders,
    recentTrades,
    smartWallets,
    ourScan,
    warnings,
    notes,
  });
}

async function fromDexScreener(ca: string, ds: NonNullable<Awaited<ReturnType<typeof dexscreener>>>, notes: string[], nowMs: number) {
  const p = ds.pairs[0];
  const created = ds.pairs.map((x) => num(x.pairCreatedAt)).filter((x): x is number => x !== null && x > 1_577_836_800_000);
  const launchMs = created.length ? Math.min(...created) : null;
  const chain = OUR_NAME[DS_TO_CG[ds.chainId] ?? ""] ?? ds.chainId;
  const token = {
    name: p.baseToken?.name ?? null,
    symbol: p.baseToken?.symbol ?? null,
    address: ca,
    chain,
    priceUsd: num(p.priceUsd),
    marketCapUsd: r0(num(p.marketCap) ?? num(p.fdv)),
    marketCapIsFdv: num(p.marketCap) === null && num(p.fdv) !== null,
    fdvUsd: r0(num(p.fdv)),
    liquidityUsd: r0(ds.pairs.reduce((s, x) => s + (num(x?.liquidity?.usd) ?? 0), 0)),
    volume24hUsd: r0(ds.pairs.reduce((s, x) => s + (num(x?.volume?.h24) ?? 0), 0)),
    priceChangePct: Object.fromEntries(["m5", "h1", "h6", "h24"].map((k) => [k, r2(num(p.priceChange?.[k]))])),
    txns24h: p.txns?.h24 ? { buys: int(p.txns.h24.buys), sells: int(p.txns.h24.sells), buyers: null, sellers: null, pool: "main pool" } : null,
    launchedAt: launchMs ? new Date(launchMs).toISOString() : null,
    ageHours: launchMs ? r2((nowMs - launchMs) / 3_600_000) : null,
    ageIsMinimum: !ds.pairs.some((x) => isLaunchpadDex(String(x.dexId ?? ""))),
    mainPool: { address: p.pairAddress, name: `${p.baseToken?.symbol ?? "?"} / ${p.quoteToken?.symbol ?? "?"}`, dex: p.dexId ?? null, liquidityUsd: r0(num(p.liquidity?.usd)) },
    pools: ds.pairs.length,
    launchpad: launchpadOf(ca, ds.pairs.map((x) => String(x.dexId ?? ""))),
    description: null,
    image: p.info?.imageUrl ?? null,
    coingeckoId: null,
  };
  const social = (t: string) => (p.info?.socials ?? []).find((s: any) => s?.type === t)?.url ?? null;
  const links = {
    website: p.info?.websites?.[0]?.url ?? null,
    twitter: social("twitter"),
    telegram: social("telegram"),
    discord: social("discord"),
    geckoterminal: null,
    chartEmbed: p.url ? `${p.url}?embed=1&theme=dark&info=0` : null,
    dexscreener: p.url ?? `https://dexscreener.com/${ds.chainId}/${p.pairAddress}`,
  };
  notes.push("CoinGecko doesn't list this coin or its chain — basic stats from DexScreener only (no holders, traders or safety checks)");
  const known = loadKnown();
  const { touch, list } = smartCollector(known);
  for (const kn of known.map.values()) if (kn.tokens.has(keyOf(ca))) touch(kn.address, SCAN_ONLY);
  return finish({
    ca,
    chain,
    network: null,
    source: "dexscreener",
    token,
    chart: null,
    safety: null,
    links,
    topTradersStats: null,
    topTraders: null,
    topHolders: null,
    recentTrades: null,
    smartWallets: list(),
    ourScan: null,
    warnings: buildWarnings(token, null),
    notes,
  });
}

function finish(o: any) {
  const t = o.token;
  const parts: string[] = [];
  parts.push(
    `$${t.symbol ?? "?"} on ${t.chain.charAt(0).toUpperCase() + t.chain.slice(1)}: ${t.marketCapIsFdv ? "FDV" : "mcap"} ${usd(t.marketCapUsd)}, liquidity ${usd(t.liquidityUsd)}, 24h volume ${usd(t.volume24hUsd)}` +
      (t.ageHours !== null ? `, ${t.ageIsMinimum ? "at least " : ""}${ageText(t.ageHours)} old.` : ".")
  );
  if (t.txns24h) parts.push(`24h on the main pool: ${t.txns24h.buys.toLocaleString("en-US")} buys / ${t.txns24h.sells.toLocaleString("en-US")} sells${t.priceChangePct?.h24 !== null && t.priceChangePct?.h24 !== undefined ? ` (price ${t.priceChangePct.h24 >= 0 ? "+" : ""}${t.priceChangePct.h24}%)` : ""}.`);
  if (o.safety?.holders) parts.push(`${o.safety.holders.toLocaleString("en-US")} holders${o.safety.top10Pct !== null ? `, top 10 own ${o.safety.top10Pct}%` : ""}.`);
  if (o.topTradersStats)
    parts.push(
      `Top traders (ranked by profit)` +
        (o.topTradersStats.bestPnlUsd !== null ? `: best ${signedUsd(o.topTradersStats.bestPnlUsd)}` : "") +
        (o.topTradersStats.likelyBots ? ` (${o.topTradersStats.likelyBots} look like bots, left out)` : "") +
        "."
    );
  const sw = o.smartWallets as any[];
  const live = sw.filter((w) => w.liveNow);
  const canSeeLive = o.topTraders !== null || o.topHolders !== null || o.recentTrades !== null;
  if (canSeeLive)
    parts.push(
      live.length
        ? `Smart money: ${live.length} of our tracked wallets ${live.length === 1 ? "is" : "are"} among its top traders, top holders or last-24h traders` +
            (live.some((w) => w.ourRank) ? ` (${live.filter((w) => w.ourRank).slice(0, 5).map((w) => `#${w.ourRank}`).join(", ")})` : "") +
            "."
        : "None of our tracked wallets are among its top traders, top holders or last-24h traders."
    );
  const scanOnly = sw.length - live.length;
  if (scanOnly) parts.push(`Our earlier scan of this coin found ${scanOnly}${live.length ? " more" : ""} of our wallets on it.`);
  if (o.warnings.length) parts.push(`Warnings: ${o.warnings.join("; ")}.`);
  const deepScan = TRACKER_CHAINS.has(t.chain) ? `npm run coin -- ${o.ca}${t.chain === "solana" ? "" : ` ${t.chain}`}` : null;
  return { generatedAt: new Date().toISOString(), summary: parts.join(" "), scorecard: scorecardOf(o), ...o, deepScan };
}

// ---------------- CLI ----------------
if (/analyze-ca\.ts$/.test(process.argv[1] ?? "")) {
  const [ca, chain] = process.argv.slice(2);
  if (!ca) {
    console.log("Usage: npx tsx src/analyze-ca.ts <contract address> [chain]");
    process.exit(1);
  }
  analyzeCa(ca, chain)
    .then((r) => {
      mkdirSync(OUT_DIR, { recursive: true });
      const file = `${OUT_DIR}/${r.chain}_${r.ca}.json`;
      writeFileSync(file, JSON.stringify(r, null, 2));
      console.log(`\n${r.token.name ?? "?"} ($${r.token.symbol ?? "?"}) — ${r.chain} — data from ${r.source}\n`);
      console.log(r.summary + "\n");
      const sc = r.scorecard;
      console.log(`Setup: ${sc.overall.toUpperCase()} (safety ${sc.safety.level} · smart money ${sc.smartMoney.level} · momentum ${sc.momentum.level}) — ${sc.note}`);
      if (r.chart) console.log(`Chart: ${r.chart.candles.length} × ${r.chart.interval} candles, ${r.chart.changePct >= 0 ? "+" : ""}${r.chart.changePct}% over ${Math.round(r.chart.hours)}h`);
      console.log("");
      if (r.topTraders?.length) {
        console.log("Top traders (bots left out):");
        for (const t of r.topTraders.filter((x: any) => !x.likelyBot).slice(0, 10))
          console.log(`  ${t.address}  realized ${signedUsd(t.realizedPnlUsd)}  unrealized ${signedUsd(t.unrealizedPnlUsd)}  ${t.buys}b/${t.sells}s${t.label ? `  [${t.label}]` : ""}`);
      }
      if (r.topHolders?.length) {
        console.log("Top holders:");
        for (const h of r.topHolders.slice(0, 10)) console.log(`  #${h.rank} ${h.address}  ${h.pct ?? "?"}%  ${usd(h.valueUsd)}${h.label ? `  [${h.label}]` : ""}`);
      }
      if (r.smartWallets.length) {
        console.log("Our smart wallets in it:");
        for (const w of r.smartWallets.slice(0, 15))
          console.log(`  ${w.address}  ${w.ourRank ? `#${w.ourRank} score ${w.ourScore}` : w.ourLabels[0] ?? ""}  — ${w.seenAs.join(", ")}`);
      }
      if (r.ourScan) console.log(`Our scan: ${r.ourScan.file} — ${r.ourScan.recommended} recommended wallets, ${r.ourScan.flaggedSnipersBots} snipers/bots flagged`);
      for (const n of r.notes) console.log(`  note: ${n}`);
      console.log(`\nSaved ${file}`);
    })
    .catch((e) => {
      console.error(e instanceof CaError ? `✗ ${e.message}` : e);
      process.exit(1);
    });
}
