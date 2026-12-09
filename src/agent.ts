/**
 * SmartThugs live demo trading agent — copy-trades our top Solana smart wallets with SIMULATED money.
 * No private keys, no real orders: every trade is a paper trade at a real CoinGecko price plus slippage and fees.
 *
 *   npx tsx src/agent.ts            → runs the agent (on the server: pm2 start "npx tsx src/agent.ts" --name smartthugs-agent)
 *   npx tsx src/agent.ts --status   → prints balance, open positions and the last trades, then exits
 *   npx tsx src/agent.ts --reset    → starts a fresh paper account (the old one is kept as a backup), then exits
 *
 * How it works
 *   1. WHO: the top wallets from wallets.json (by score), plus any you list in agent-settings.json.
 *   2. WHEN (real time): one Solana websocket with a logsSubscribe per wallet. Each new transaction of a followed
 *      wallet arrives within seconds; we read it (getTransaction) and see what the wallet bought or sold.
 *   3. CHECK: before copying a buy, the coin goes through our scorecard (src/analyze-ca.ts, CoinGecko data):
 *      safety, smart money, momentum, liquidity. Anything below the settings is skipped, with the reason logged.
 *   4. PAPER TRADE: price from CoinGecko's on-chain token price, plus modelled slippage (base + size vs liquidity)
 *      and fees (swap fee + network fee). Sells: copy the leader's sell, take-profit, stop-loss or max hold time.
 *   5. LOG: every trade and every skipped signal is written with its reason and its data source:
 *        agent-data/state.json     balance, open positions, stats (what the dashboard reads)
 *        agent-data/trades.jsonl   one line per paper trade
 *        agent-data/signals.jsonl  one line per signal (copied or skipped, and why)
 *
 * Settings: agent-settings.json (created with defaults on first run; edits are picked up while it runs).
 * .env: HELIUS_API_KEY (or AGENT_WS_URL / SOLANA_RPC_URL), COINGECKO_PRO_API_KEY. Not financial advice.
 */
import { config as loadEnv } from "dotenv";
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, renameSync, statSync, copyFileSync } from "fs";
import { analyzeCa } from "./analyze-ca.js";
import { getTransactionParsed } from "./helius.js";
import { sleep } from "./util.js";

loadEnv();

// ---------------- settings ----------------
const SETTINGS_FILE = "./agent-settings.json";
const WALLETS_FILE = "./wallets.json";
const DATA_DIR = "./agent-data";
const STATE_FILE = `${DATA_DIR}/state.json`;
const TRADES_FILE = `${DATA_DIR}/trades.jsonl`;
const SIGNALS_FILE = `${DATA_DIR}/signals.jsonl`;

const DEFAULTS = {
  paused: false,
  // who to follow
  followTop: 50, // top N wallets from wallets.json by score
  minWalletScore: 0,
  followWallets: [] as string[], // extra wallet addresses to follow
  ignoreWallets: [] as string[],
  // account and sizing
  startingBalanceUsd: 1000,
  positionSizeUsd: 50,
  maxOpenPositions: 8,
  // which leader buys to copy
  minLeaderBuyUsd: 100, // ignore smaller buys by the wallet we follow
  minScorecard: "mixed", // "strong" | "mixed" | "weak": lowest overall scorecard we still copy
  skipSafety: ["fail"], // safety levels we never copy
  minLiquidityUsd: 10_000,
  maxMarketCapUsd: 0, // 0 = no limit
  reentryCooldownMin: 120, // don't buy the same coin again this soon after closing it
  // exits
  takeProfitPct: 100, // +100% → sell all
  stopLossPct: -35, // -35% → sell all
  maxHoldHours: 48, // sell after this long (0 = never)
  copySells: true,
  copySellMinPct: 25, // copy a leader's sell when it sold at least this % of its bag
  // costs (modelled)
  swapFeeBps: 100, // 1% DEX/aggregator fee each way
  networkFeeUsd: 0.05, // base + priority fee per trade
  baseSlippageBps: 50, // 0.5% minimum slippage
  impactMultiplier: 1, // + (trade size / liquidity) × 10,000 × this, in bps
  maxSlippageBps: 1500, // a trade that would slip more than 15% is skipped
  // loops
  priceCheckSeconds: 30,
};
type Settings = typeof DEFAULTS;

let settingsCache: { mtime: number; s: Settings } | null = null;
function settings(): Settings {
  if (!existsSync(SETTINGS_FILE)) writeFileSync(SETTINGS_FILE, JSON.stringify(DEFAULTS, null, 2) + "\n");
  const mtime = statSync(SETTINGS_FILE).mtimeMs;
  if (!settingsCache || settingsCache.mtime !== mtime) {
    try {
      settingsCache = { mtime, s: { ...DEFAULTS, ...JSON.parse(readFileSync(SETTINGS_FILE, "utf-8")) } };
    } catch (e) {
      console.warn(`agent-settings.json has a mistake (${(e as Error).message}) — using the last good settings`);
      settingsCache = { mtime, s: settingsCache?.s ?? DEFAULTS };
    }
  }
  return settingsCache.s;
}

// ---------------- attribution (shown wherever this data is shown) ----------------
export const ATTRIBUTION = {
  prices: "Powered by CoinGecko (https://www.coingecko.com/en/api)",
  onchain: "On-chain data provided by GeckoTerminal (https://www.geckoterminal.com)",
  chain: "Wallet activity read from Solana mainnet",
  note: "Simulated trades with paper money. Not financial advice.",
};

// ---------------- state ----------------
type Position = {
  id: string;
  mint: string;
  symbol: string | null;
  name: string | null;
  openedAt: string;
  tokens: number;
  costUsd: number; // what we paid in total, fees included
  entryPriceUsd: number; // CoinGecko price at entry (before slippage)
  fillPriceUsd: number; // what we paid per token after slippage
  lastPriceUsd: number;
  lastPriceAt: string;
  highPriceUsd: number;
  leaders: string[]; // followed wallets in this coin (first one opened it)
  realizedUsd: number; // from partial sells
  scorecard: string;
};
type State = {
  version: 1;
  startedAt: string;
  startingBalanceUsd: number;
  cashUsd: number;
  open: Position[];
  closedCount: number;
  wins: number;
  losses: number;
  realizedPnlUsd: number;
  feesPaidUsd: number;
  signals: { seen: number; copied: number; skipped: number };
  lastClosed: Record<string, string>; // mint → ISO time closed (re-entry cooldown)
  equityHistory: [string, number][]; // [time, equity], one point per 5 min
  feed: { connected: boolean; wallets: number; lastEventAt: string | null; avgLagSec: number | null };
  updatedAt: string;
  attribution: typeof ATTRIBUTION;
};

function freshState(s: Settings): State {
  return {
    version: 1,
    startedAt: new Date().toISOString(),
    startingBalanceUsd: s.startingBalanceUsd,
    cashUsd: s.startingBalanceUsd,
    open: [],
    closedCount: 0,
    wins: 0,
    losses: 0,
    realizedPnlUsd: 0,
    feesPaidUsd: 0,
    signals: { seen: 0, copied: 0, skipped: 0 },
    lastClosed: {},
    equityHistory: [],
    feed: { connected: false, wallets: 0, lastEventAt: null, avgLagSec: null },
    updatedAt: new Date().toISOString(),
    attribution: ATTRIBUTION,
  };
}
function loadState(): State {
  mkdirSync(DATA_DIR, { recursive: true });
  if (!existsSync(STATE_FILE)) return freshState(settings());
  return { ...freshState(settings()), ...JSON.parse(readFileSync(STATE_FILE, "utf-8")), attribution: ATTRIBUTION };
}
let state: State;
const equityOf = (st: State) => st.cashUsd + st.open.reduce((sum, p) => sum + p.tokens * p.lastPriceUsd, 0);
function saveState() {
  state.updatedAt = new Date().toISOString();
  const tmp = STATE_FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify({ ...state, equityUsd: r2(equityOf(state)) }, null, 2));
  renameSync(tmp, STATE_FILE);
}
const logLine = (file: string, obj: unknown) => appendFileSync(file, JSON.stringify(obj) + "\n");

const r2 = (n: number) => Math.round(n * 100) / 100;
const usd = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const now = () => new Date().toISOString();

// ---------------- followed wallets ----------------
type Leader = { address: string; rank: number | null; score: number | null; group: string | null };
function followedWallets(): Map<string, Leader> {
  const s = settings();
  const out = new Map<string, Leader>();
  if (existsSync(WALLETS_FILE)) {
    const list: any[] = JSON.parse(readFileSync(WALLETS_FILE, "utf-8")).wallets ?? [];
    list
      .filter((w) => (w.score ?? 0) >= s.minWalletScore && w.stillTrading !== "no")
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, s.followTop)
      .forEach((w) => out.set(w.address, { address: w.address, rank: w.rank ?? null, score: w.score ?? null, group: w.group ?? null }));
  }
  for (const a of s.followWallets) if (!out.has(a)) out.set(a, { address: a, rank: null, score: null, group: "added in settings" });
  for (const a of s.ignoreWallets) out.delete(a);
  return out;
}

// ---------------- CoinGecko prices ----------------
const WSOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const QUOTES = new Set([WSOL, USDC, USDT]);
type Quote = { priceUsd: number; liquidityUsd: number | null; marketCapUsd: number | null; at: string; source: string };

/** CoinGecko on-chain token price for up to 100 Solana mints (30 on the free GeckoTerminal API). */
async function prices(mints: string[]): Promise<Map<string, Quote>> {
  const out = new Map<string, Quote>();
  const key = process.env.COINGECKO_PRO_API_KEY || "";
  const per = key ? 100 : 30;
  for (let i = 0; i < mints.length; i += per) {
    const chunk = mints.slice(i, i + per);
    const base = key ? "https://pro-api.coingecko.com/api/v3/onchain" : "https://api.geckoterminal.com/api/v2";
    const url = `${base}/simple/networks/solana/token_price/${chunk.join(",")}?include_market_cap=true&mcap_fdv_fallback=true&include_total_reserve_in_usd=true`;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(url, { headers: { accept: "application/json", ...(key ? { "x-cg-pro-api-key": key } : {}) }, signal: AbortSignal.timeout(15_000) });
        if (res.status === 429 || res.status >= 500) {
          await sleep(2000 * (attempt + 1));
          continue;
        }
        const a = (await res.json())?.data?.attributes ?? {};
        for (const m of chunk) {
          const p = Number(a.token_prices?.[m]);
          if (!(p > 0)) continue;
          const liq = Number(a.total_reserve_in_usd?.[m]);
          const mc = Number(a.market_cap_usd?.[m]);
          out.set(m, {
            priceUsd: p,
            liquidityUsd: liq > 0 ? liq : null,
            marketCapUsd: mc > 0 ? mc : null,
            at: now(),
            source: key ? "CoinGecko on-chain token price (Analyst)" : "GeckoTerminal token price (free)",
          });
        }
        break;
      } catch {
        await sleep(1000);
      }
    }
  }
  return out;
}

// ---------------- reading a wallet's transaction ----------------
type Swap = { side: "buy" | "sell"; mint: string; tokens: number; ownedBefore: number; ownedAfter: number; quoteUsd: number | null };
const ui = (b: any) => Number(b?.uiTokenAmount?.uiAmountString ?? b?.uiTokenAmount?.uiAmount ?? 0) || 0;

/** What this wallet bought or sold in one transaction: coin in while SOL/USDC/USDT out = buy; the reverse = sell. */
export function swapsInTx(tx: any, wallet: string, solUsd: number | null): Swap[] {
  if (!tx?.meta || tx.meta.err) return [];
  const before = new Map<string, number>();
  const after = new Map<string, number>();
  for (const b of tx.meta.preTokenBalances ?? []) if (b?.owner === wallet) before.set(b.mint, (before.get(b.mint) ?? 0) + ui(b));
  for (const b of tx.meta.postTokenBalances ?? []) if (b?.owner === wallet) after.set(b.mint, (after.get(b.mint) ?? 0) + ui(b));
  const delta = (m: string) => (after.get(m) ?? 0) - (before.get(m) ?? 0);

  // quote moved by the wallet: native SOL (fee added back when it paid it) + wSOL, and stablecoins
  const keys: string[] = (tx.transaction?.message?.accountKeys ?? []).map((k: any) => (typeof k === "string" ? k : k?.pubkey));
  const idx = keys.indexOf(wallet);
  let sol = delta(WSOL);
  if (idx >= 0) sol += (Number(tx.meta.postBalances?.[idx] ?? 0) - Number(tx.meta.preBalances?.[idx] ?? 0) + (idx === 0 ? Number(tx.meta.fee ?? 0) : 0)) / 1e9;
  const stable = delta(USDC) + delta(USDT);
  const quoteUsd = solUsd !== null ? sol * solUsd + stable : stable !== 0 && Math.abs(sol) < 0.0005 ? stable : null;
  const quoteOut = sol < -0.0005 || stable < -0.01;
  const quoteIn = sol > 0.0005 || stable > 0.01;

  const mints = new Set([...before.keys(), ...after.keys()].filter((m) => !QUOTES.has(m)));
  const out: Swap[] = [];
  for (const m of mints) {
    const d = delta(m);
    if (d > 0 && quoteOut) out.push({ side: "buy", mint: m, tokens: d, ownedBefore: before.get(m) ?? 0, ownedAfter: after.get(m) ?? 0, quoteUsd: quoteUsd === null ? null : -quoteUsd });
    if (d < 0 && quoteIn) out.push({ side: "sell", mint: m, tokens: -d, ownedBefore: before.get(m) ?? 0, ownedAfter: after.get(m) ?? 0, quoteUsd });
  }
  // a multi-coin swap: split the quote evenly rather than double-count it
  if (out.length > 1) for (const x of out) if (x.quoteUsd !== null) x.quoteUsd /= out.length;
  return out;
}

// ---------------- costs ----------------
function costModel(sizeUsd: number, liquidityUsd: number | null) {
  const s = settings();
  const impactBps = liquidityUsd ? (sizeUsd / liquidityUsd) * 10_000 * s.impactMultiplier : 300; // unknown liquidity: assume 3%
  const slippageBps = Math.round(s.baseSlippageBps + impactBps);
  const feeUsd = (sizeUsd * s.swapFeeBps) / 10_000 + s.networkFeeUsd;
  return { slippageBps, feeUsd, impactBps: Math.round(impactBps) };
}

// ---------------- trading ----------------
const ORDER = { weak: 0, mixed: 1, strong: 2 } as Record<string, number>;
let solUsdCache: { at: number; p: number } | null = null;
async function solUsd(): Promise<number | null> {
  if (solUsdCache && Date.now() - solUsdCache.at < 60_000) return solUsdCache.p;
  const p = (await prices([WSOL])).get(WSOL)?.priceUsd ?? null;
  if (p) solUsdCache = { at: Date.now(), p };
  return p ?? solUsdCache?.p ?? null;
}

function skip(sig: any, reason: string, extra: Record<string, unknown> = {}) {
  state.signals.skipped++;
  logLine(SIGNALS_FILE, { ...sig, action: "skipped", reason, ...extra, at: now() });
  console.log(`  · skip ${sig.side} ${short(sig.mint)} by ${short(sig.wallet)}: ${reason}`);
}

async function onBuy(sig: any, swap: Swap, leader: Leader) {
  const s = settings();
  const held = state.open.find((p) => p.mint === swap.mint);
  if (held) {
    if (!held.leaders.includes(leader.address)) held.leaders.push(leader.address);
    return skip(sig, "already holding this coin (leader added to the position)");
  }
  if (s.paused) return skip(sig, "agent is paused");
  if (swap.quoteUsd !== null && swap.quoteUsd < s.minLeaderBuyUsd) return skip(sig, `leader's buy ${usd(swap.quoteUsd)} is under ${usd(s.minLeaderBuyUsd)}`);
  if (state.open.length >= s.maxOpenPositions) return skip(sig, `already at ${s.maxOpenPositions} open positions`);
  if (state.cashUsd < s.positionSizeUsd) return skip(sig, `not enough paper cash (${usd(state.cashUsd)})`);
  const closed = state.lastClosed[swap.mint];
  if (closed && Date.now() - Date.parse(closed) < s.reentryCooldownMin * 60_000) return skip(sig, `closed this coin less than ${s.reentryCooldownMin} min ago`);

  // scorecard (CoinGecko data through our analysis)
  let a: any;
  try {
    a = await analyzeCa(swap.mint, "solana");
  } catch (e) {
    return skip(sig, `scorecard failed: ${(e as Error).message}`);
  }
  const sc = a.scorecard;
  const card = { overall: sc.overall, safety: sc.safety.level, smartMoney: sc.smartMoney.level, momentum: sc.momentum.level, reasons: [...sc.safety.reasons, ...sc.smartMoney.reasons, ...sc.momentum.reasons] };
  const symbol = a.token?.symbol ?? null;
  const name = a.token?.name ?? null;
  const ex = { symbol, scorecard: card };
  if (s.skipSafety.includes(sc.safety.level)) return skip(sig, `safety ${sc.safety.level}: ${sc.safety.reasons.join("; ")}`, ex);
  if ((ORDER[sc.overall] ?? 0) < (ORDER[s.minScorecard] ?? 1)) return skip(sig, `scorecard ${sc.overall}, below "${s.minScorecard}"`, ex);

  // live price and costs
  const q = (await prices([swap.mint])).get(swap.mint);
  if (!q) return skip(sig, "no CoinGecko price for this coin yet", ex);
  const liq = q.liquidityUsd ?? a.token?.liquidityUsd ?? null;
  if (liq !== null && liq < s.minLiquidityUsd) return skip(sig, `liquidity ${usd(liq)} is under ${usd(s.minLiquidityUsd)}`, ex);
  const mcap = q.marketCapUsd ?? a.token?.marketCapUsd ?? null;
  if (s.maxMarketCapUsd && mcap !== null && mcap > s.maxMarketCapUsd) return skip(sig, `market cap ${usd(mcap)} is over ${usd(s.maxMarketCapUsd)}`, ex);
  const c = costModel(s.positionSizeUsd, liq);
  if (c.slippageBps > s.maxSlippageBps) return skip(sig, `slippage would be ${(c.slippageBps / 100).toFixed(1)}%`, ex);

  const fill = q.priceUsd * (1 + c.slippageBps / 10_000);
  const tokens = (s.positionSizeUsd - c.feeUsd) / fill;
  const pos: Position = {
    id: `${swap.mint.slice(0, 6)}-${Date.now()}`,
    mint: swap.mint,
    symbol,
    name,
    openedAt: now(),
    tokens,
    costUsd: s.positionSizeUsd,
    entryPriceUsd: q.priceUsd,
    fillPriceUsd: fill,
    lastPriceUsd: q.priceUsd,
    lastPriceAt: q.at,
    highPriceUsd: q.priceUsd,
    leaders: [leader.address],
    realizedUsd: 0,
    scorecard: sc.overall,
  };
  state.cashUsd -= s.positionSizeUsd;
  state.feesPaidUsd += c.feeUsd;
  state.open.push(pos);
  state.signals.copied++;
  const leaderPrice = swap.quoteUsd !== null && swap.tokens > 0 ? swap.quoteUsd / swap.tokens : null;
  const trade = {
    at: now(),
    side: "buy",
    positionId: pos.id,
    mint: swap.mint,
    symbol,
    sizeUsd: s.positionSizeUsd,
    tokens,
    priceUsd: q.priceUsd,
    fillPriceUsd: fill,
    slippageBps: c.slippageBps,
    priceImpactBps: c.impactBps,
    feeUsd: r2(c.feeUsd),
    reason: `copied buy by wallet #${leader.rank ?? "?"} (${short(leader.address)}), scorecard ${sc.overall}`,
    leader: { ...leader, tx: sig.tx, buyUsd: swap.quoteUsd === null ? null : r2(swap.quoteUsd), priceUsd: leaderPrice, lagSec: sig.lagSec },
    scorecard: card,
    market: { liquidityUsd: liq, marketCapUsd: mcap },
    priceSource: q.source,
    priceAt: q.at,
  };
  logLine(TRADES_FILE, trade);
  logLine(SIGNALS_FILE, { ...sig, action: "copied", positionId: pos.id, symbol, scorecard: card, at: now() });
  console.log(`  ✓ BUY ${symbol ?? short(swap.mint)} ${usd(s.positionSizeUsd)} at ${q.priceUsd} (+${(c.slippageBps / 100).toFixed(2)}% slip) — ${trade.reason}`);
  saveState();
}

function sellPosition(pos: Position, fraction: number, priceUsd: number, priceSource: string, reason: string, extra: Record<string, unknown> = {}) {
  const s = settings();
  fraction = Math.min(1, Math.max(0, fraction));
  if (fraction >= 0.95) fraction = 1;
  const tokens = pos.tokens * fraction;
  const gross = tokens * priceUsd;
  const c = costModel(gross, (extra.liquidityUsd as number) ?? null);
  const fill = priceUsd * (1 - Math.min(c.slippageBps, s.maxSlippageBps) / 10_000);
  const proceeds = Math.max(0, tokens * fill - c.feeUsd);
  const costPart = (pos.costUsd * tokens) / pos.tokens;
  const pnl = proceeds - costPart;
  state.cashUsd += proceeds;
  state.feesPaidUsd += c.feeUsd;
  state.realizedPnlUsd += pnl;
  pos.realizedUsd += pnl;
  pos.costUsd -= costPart;
  pos.tokens -= tokens;
  const closed = fraction === 1;
  if (closed) {
    state.open = state.open.filter((p) => p.id !== pos.id);
    state.closedCount++;
    if (pos.realizedUsd >= 0) state.wins++;
    else state.losses++;
    state.lastClosed[pos.mint] = now();
  }
  const trade = {
    at: now(),
    side: "sell",
    positionId: pos.id,
    mint: pos.mint,
    symbol: pos.symbol,
    fraction: r2(fraction),
    tokens,
    priceUsd,
    fillPriceUsd: fill,
    slippageBps: c.slippageBps,
    feeUsd: r2(c.feeUsd),
    proceedsUsd: r2(proceeds),
    pnlUsd: r2(pnl),
    positionPnlUsd: closed ? r2(pos.realizedUsd) : null,
    closed,
    reason,
    priceSource,
    priceAt: now(),
    ...extra,
  };
  logLine(TRADES_FILE, trade);
  console.log(`  ✓ SELL ${Math.round(fraction * 100)}% ${pos.symbol ?? short(pos.mint)} at ${priceUsd} → ${usd(proceeds)} (PnL ${usd(pnl)}) — ${reason}`);
  saveState();
}

async function onSell(sig: any, swap: Swap, leader: Leader) {
  const s = settings();
  const pos = state.open.find((p) => p.mint === swap.mint && p.leaders.includes(leader.address));
  if (!pos) return; // a sell of something we don't hold: nothing to do (not logged, to keep the log useful)
  state.signals.seen++;
  if (!s.copySells) return skip(sig, "copy sells is off");
  const soldPct = swap.ownedBefore > 0 ? (swap.tokens / swap.ownedBefore) * 100 : 100;
  if (soldPct < s.copySellMinPct) return skip(sig, `leader sold only ${soldPct.toFixed(0)}% of its bag (copy from ${s.copySellMinPct}%)`);
  const q = (await prices([swap.mint])).get(swap.mint);
  if (!q) return skip(sig, "no CoinGecko price to sell at; will retry with take-profit/stop-loss checks");
  state.signals.copied++;
  sellPosition(pos, soldPct / 100, q.priceUsd, q.source, `copied sell: wallet #${leader.rank ?? "?"} (${short(leader.address)}) sold ${soldPct.toFixed(0)}% of its bag`, {
    leader: { ...leader, tx: sig.tx, sellUsd: swap.quoteUsd === null ? null : r2(swap.quoteUsd), lagSec: sig.lagSec },
    liquidityUsd: q.liquidityUsd,
  });
}

// ---------------- price loop: mark to market, take-profit, stop-loss, max hold ----------------
let lastEquityPoint = 0;
async function priceLoop() {
  for (;;) {
    const s = settings();
    try {
      if (state.open.length) {
        const q = await prices(state.open.map((p) => p.mint));
        for (const pos of [...state.open]) {
          const p = q.get(pos.mint);
          if (!p) continue;
          pos.lastPriceUsd = p.priceUsd;
          pos.lastPriceAt = p.at;
          pos.highPriceUsd = Math.max(pos.highPriceUsd, p.priceUsd);
          const changePct = (p.priceUsd / pos.fillPriceUsd - 1) * 100;
          const ageH = (Date.now() - Date.parse(pos.openedAt)) / 3_600_000;
          const ex = { liquidityUsd: p.liquidityUsd };
          if (changePct >= s.takeProfitPct) sellPosition(pos, 1, p.priceUsd, p.source, `take-profit: +${changePct.toFixed(1)}% (target +${s.takeProfitPct}%)`, ex);
          else if (changePct <= s.stopLossPct) sellPosition(pos, 1, p.priceUsd, p.source, `stop-loss: ${changePct.toFixed(1)}% (limit ${s.stopLossPct}%)`, ex);
          else if (s.maxHoldHours && ageH >= s.maxHoldHours) sellPosition(pos, 1, p.priceUsd, p.source, `max hold time: ${ageH.toFixed(1)}h (limit ${s.maxHoldHours}h)`, ex);
        }
      }
      if (Date.now() - lastEquityPoint >= 5 * 60_000) {
        lastEquityPoint = Date.now();
        state.equityHistory.push([now(), r2(equityOf(state))]);
        if (state.equityHistory.length > 2000) state.equityHistory = state.equityHistory.slice(-2000);
      }
      saveState();
    } catch (e) {
      console.warn(`price loop: ${(e as Error).message}`);
    }
    await sleep(s.priceCheckSeconds * 1000);
  }
}

// ---------------- signal queue (one at a time, so the paper balance never races) ----------------
const queue: { tx: string; wallet: string; seenAt: number }[] = [];
const seenTx = new Set<string>();
let lagSum = 0;
let lagN = 0;

async function worker(leaders: () => Map<string, Leader>) {
  for (;;) {
    const job = queue.shift();
    if (!job) {
      await sleep(250);
      continue;
    }
    try {
      let r = await getTransactionParsed(job.tx);
      for (let i = 0; i < 4 && !r.tx; i++) {
        await sleep(1500); // "confirmed" can take a moment to be readable
        r = await getTransactionParsed(job.tx);
      }
      if (!r.tx) continue;
      const leader = leaders().get(job.wallet);
      if (!leader) continue;
      const blockTime = Number(r.tx.blockTime ?? 0);
      const lagSec = blockTime ? Math.max(0, Math.round(job.seenAt / 1000 - blockTime)) : null;
      if (lagSec !== null) {
        lagSum += lagSec;
        lagN++;
        state.feed.avgLagSec = Math.round((lagSum / lagN) * 10) / 10;
      }
      for (const swap of swapsInTx(r.tx, job.wallet, await solUsd())) {
        const sig = { tx: job.tx, wallet: job.wallet, side: swap.side, mint: swap.mint, leaderUsd: swap.quoteUsd === null ? null : r2(swap.quoteUsd), lagSec };
        if (swap.side === "buy") {
          state.signals.seen++;
          console.log(`→ ${short(job.wallet)} (#${leader.rank ?? "?"}) bought ${short(swap.mint)} for ${swap.quoteUsd === null ? "?" : usd(swap.quoteUsd)} — ${lagSec ?? "?"}s after the block`);
          await onBuy(sig, swap, leader);
        } else {
          await onSell(sig, swap, leader);
        }
      }
      saveState();
    } catch (e) {
      console.warn(`signal ${short(job.tx)}: ${(e as Error).message}`);
    }
  }
}

// ---------------- real-time feed: Solana websocket, logsSubscribe per wallet ----------------
function wsUrl(): string {
  if (process.env.AGENT_WS_URL) return process.env.AGENT_WS_URL;
  if (process.env.HELIUS_API_KEY) return `wss://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}`;
  const http = (process.env.SOLANA_RPC_URL ?? "").split(",")[0].trim();
  if (http) return http.replace(/^http/, "ws");
  throw new Error("No websocket: set HELIUS_API_KEY (or AGENT_WS_URL / SOLANA_RPC_URL) in .env");
}

function runFeed(leaders: () => Map<string, Leader>) {
  let ws: WebSocket | null = null;
  let followed = "";
  let lastMsg = Date.now();
  let backoff = 1000;
  const subs = new Map<number, string>(); // subscription id → wallet
  const pending = new Map<number, string>(); // request id → wallet

  const connect = () => {
    const list = [...leaders().keys()];
    followed = list.join(",");
    subs.clear();
    pending.clear();
    const sock = new WebSocket(wsUrl());
    ws = sock;
    sock.onopen = () => {
      backoff = 1000;
      lastMsg = Date.now();
      list.forEach((w, i) => {
        pending.set(i + 1, w);
        sock.send(JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "logsSubscribe", params: [{ mentions: [w] }, { commitment: "confirmed" }] }));
      });
      state.feed = { ...state.feed, connected: true, wallets: list.length };
      console.log(`Feed connected — following ${list.length} wallets in real time`);
    };
    sock.onmessage = (ev) => {
      lastMsg = Date.now();
      let m: any;
      try {
        m = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (m.id && pending.has(m.id)) {
        if (typeof m.result === "number") subs.set(m.result, pending.get(m.id)!);
        else if (m.error) console.warn(`subscribe ${short(pending.get(m.id)!)} failed: ${m.error.message}`);
        pending.delete(m.id);
        return;
      }
      if (m.method !== "logsNotification") return;
      const wallet = subs.get(m.params?.subscription);
      const v = m.params?.result?.value;
      if (!wallet || !v?.signature || v.err) return;
      if (seenTx.has(v.signature)) return;
      seenTx.add(v.signature);
      if (seenTx.size > 50_000) seenTx.clear();
      state.feed.lastEventAt = now();
      queue.push({ tx: v.signature, wallet, seenAt: Date.now() });
    };
    sock.onclose = () => {
      state.feed.connected = false;
      if (ws !== sock) return;
      console.warn(`Feed closed — reconnecting in ${backoff / 1000}s`);
      setTimeout(connect, backoff);
      backoff = Math.min(60_000, backoff * 2);
    };
    sock.onerror = () => {}; // onclose follows
  };
  connect();

  // keep-alive (providers drop idle sockets), stuck-socket watchdog, and pick up settings/wallet changes
  let pingId = 1_000_000;
  setInterval(() => {
    if (!ws) return;
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ jsonrpc: "2.0", id: pingId++, method: "getHealth" }));
    const changed = [...leaders().keys()].join(",") !== followed;
    if (changed || Date.now() - lastMsg > 3 * 60_000) {
      console.log(changed ? "Followed wallets changed — resubscribing" : "Feed silent for 3 min — reconnecting");
      ws.close();
    }
  }, 50_000);
}

// ---------------- CLI ----------------
function printStatus() {
  const st = loadState();
  const eq = equityOf(st);
  console.log(`Paper account since ${st.startedAt}: equity ${usd(eq)} (start ${usd(st.startingBalanceUsd)}, ${(((eq / st.startingBalanceUsd) - 1) * 100).toFixed(1)}%)`);
  console.log(`Cash ${usd(st.cashUsd)} · realized ${usd(st.realizedPnlUsd)} · fees ${usd(st.feesPaidUsd)} · closed ${st.closedCount} (${st.wins} wins / ${st.losses} losses)`);
  console.log(`Signals: ${st.signals.seen} seen, ${st.signals.copied} copied, ${st.signals.skipped} skipped · feed ${st.feed.connected ? "connected" : "offline"}, ${st.feed.wallets} wallets, avg lag ${st.feed.avgLagSec ?? "?"}s`);
  for (const p of st.open) console.log(`  open ${p.symbol ?? short(p.mint)}: ${usd(p.tokens * p.lastPriceUsd)} (${((p.lastPriceUsd / p.fillPriceUsd - 1) * 100).toFixed(1)}%) since ${p.openedAt}`);
  if (existsSync(TRADES_FILE)) {
    const lines = readFileSync(TRADES_FILE, "utf-8").trim().split("\n").filter(Boolean).slice(-10);
    if (lines.length) console.log("Last trades:");
    for (const l of lines) {
      const t = JSON.parse(l);
      console.log(`  ${t.at.slice(0, 19)} ${t.side.toUpperCase()} ${t.symbol ?? short(t.mint)} — ${t.reason}${t.pnlUsd !== undefined ? ` (PnL ${usd(t.pnlUsd)})` : ""}`);
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--status")) return printStatus();
  if (args.includes("--reset")) {
    mkdirSync(DATA_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    for (const f of [STATE_FILE, TRADES_FILE, SIGNALS_FILE]) if (existsSync(f)) renameSync(f, `${f}.backup-${stamp}`);
    if (existsSync(SETTINGS_FILE)) copyFileSync(SETTINGS_FILE, `${DATA_DIR}/settings.backup-${stamp}.json`);
    state = freshState(settings());
    saveState();
    return console.log(`Fresh paper account: ${usd(state.cashUsd)}. Old files kept as *.backup-${stamp}`);
  }

  settings(); // writes agent-settings.json with defaults the first time
  state = loadState();
  saveState();
  if (!process.env.COINGECKO_PRO_API_KEY) console.log("note: no COINGECKO_PRO_API_KEY — prices from the free GeckoTerminal API, scorecard without top traders/holders");
  let cache: { at: number; m: Map<string, Leader> } | null = null;
  const leaders = () => {
    if (!cache || Date.now() - cache.at > 30_000) cache = { at: Date.now(), m: followedWallets() };
    return cache.m;
  };
  if (!leaders().size) throw new Error("No wallets to follow — is wallets.json here? (npx tsx src/export-wallets.ts)");
  console.log(`SmartThugs agent — paper equity ${usd(equityOf(state))}, ${state.open.length} open positions. Settings: ${SETTINGS_FILE}`);
  runFeed(leaders);
  worker(leaders);
  await priceLoop();
}

if (/agent\.ts$/.test(process.argv[1] ?? "")) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
