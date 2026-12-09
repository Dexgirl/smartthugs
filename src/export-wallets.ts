/**
 * Export every SOLANA wallet the alert bot watches into wallets.json (for SmartThugs or any other tool).
 * Read-only: no API calls, and nothing in the tracker changes. It reads the same files the tracker writes:
 *   coin-reports/*_solana.csv     per-coin stats for every buyer (from `npm run coin`)
 *   watchlist-*.json              the lists the alert bot follows (per coin, radar, dip, hand-picked)
 *
 *   npx tsx src/export-wallets.ts                 → ./wallets.json
 *   npx tsx src/export-wallets.ts out/wallets.json → custom path
 *
 * Which wallets: every Solana wallet in the watchlist files the bot reads, plus any wallet today's radar adds
 * (the same 5 groups and rules as `npm run radar`, rebuilt from the coin reports). Run `npm run radar` first
 * and the two are the same set; `onWatchlist` says whether a wallet is in your watchlist files yet.
 * Snipers, bots, bundled buys, fresh wallets, devs, contracts and wallets that got the coin by transfer are
 * left out the same way the tracker does it: a coin where the wallet carries one of those flags doesn't count
 * for it, and a wallet with only flagged coins is dropped.
 *
 * score (0–100), profit-led so a +$74 repeat wallet can't outrank a +$190k one:
 *   45 × profit        log scale on total PnL: $100 ≈ 15 · $1k ≈ 22 · $10k ≈ 30 · $100k ≈ 37 · $1M = 45
 * + 20 × repeat        profitable on 2+ coins (full at 3+); only 30% of it when combined profit is under $5k
 * + 15 × early         early wins (first 100 buyers, in profit) — full at 2 — scaled by the profit part
 * + 10 × activity      traded in the last 3 days = full, last 30 days = half
 * + 10 × funds/style   big funds 7 (unknown 3.5, small 2) + accumulator (more buys than sells) 3
 * rank = order by score (1 = best). `group` keeps the tracker's own grouping for filtering.
 */
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from "fs";
import { dirname } from "path";
import { CONFIG } from "./config.js";
import { parseCsv, loadReports, buildRadar } from "./radar.js";
import { hasBadFlag } from "./rules.js";

const REPORT_DIR = "./coin-reports";
const OUT = process.argv[2] || "./wallets.json";
const nowTs = Math.floor(Date.now() / 1000);

const BANDS: [number, string][] = [
  [10_000, "<$10k"],
  [50_000, "$10k–$50k"],
  [100_000, "$50k–$100k"],
  [500_000, "$100k–$500k"],
  [1_000_000, "$500k–$1M"],
  [5_000_000, "$1M–$5M"],
  [Infinity, "$5M+"],
];
const bandOf = (mcap: number) => BANDS.find(([max]) => mcap < max)![1];
const bandOrder = (b: string) => BANDS.findIndex(([, name]) => name === b);
const toIso = (s: string) => (s ? `${s.trim().replace(" ", "T")}:00Z` : null);
const num = (s: string | undefined) => (s === undefined || s === "" ? null : Number(s));
const round = (n: number) => Math.round(n);

// ---------- coin reports (Solana only) ----------
type Detail = { coin: string; r: Record<string, string> };
const details = new Map<string, Detail[]>();
const coins: string[] = [];
if (existsSync(REPORT_DIR)) {
  for (const f of readdirSync(REPORT_DIR).filter((x) => x.endsWith("_solana.csv")).sort()) {
    const coin = f.replace(/_solana\.csv$/, "");
    coins.push(coin);
    for (const r of parseCsv(readFileSync(`${REPORT_DIR}/${f}`, "utf-8"))) {
      if (!r.wallet) continue;
      details.set(r.wallet, [...(details.get(r.wallet) ?? []), { coin, r }]);
    }
  }
}

// ---------- watchlist files the bot reads (same patterns as CONFIG.alertWatchlists) ----------
function expand(patterns: string[]): string[] {
  const out: string[] = [];
  for (const p of patterns) {
    if (!p.includes("*")) {
      if (existsSync(p)) out.push(p);
      continue;
    }
    const dir = dirname(p);
    const base = p.slice(dir.length + 1);
    const re = new RegExp("^" + base.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
    if (existsSync(dir)) for (const f of readdirSync(dir).sort()) if (re.test(f)) out.push(`${dir}/${f}`);
  }
  return [...new Set(out)];
}
type WatchEntry = { file: string; w: any };
const watch = new Map<string, WatchEntry[]>();
const mintOf = new Map<string, string>(); // coin symbol → mint
for (const file of expand(CONFIG.alertWatchlists)) {
  let data: any;
  try {
    data = JSON.parse(readFileSync(file, "utf-8"));
  } catch {
    continue;
  }
  for (const w of data.wallets ?? []) {
    if (w.family !== "solana") continue;
    watch.set(w.wallet, [...(watch.get(w.wallet) ?? []), { file, w }]);
    for (const t of w.tokens ?? []) if (t.chain === "solana" && t.symbol && t.token && !mintOf.has(t.symbol)) mintOf.set(t.symbol, t.token);
  }
}

// ---------- radar (same rules and groups as `npm run radar`) ----------
const rows = loadReports(REPORT_DIR, nowTs).filter((r) => r.chain === "solana");
const rowOf = new Map(rows.map((r) => [`${r.wallet}|${r.coin}`, r]));
const radar = buildRadar(rows);

function scoreOf(pnl: number, wins: number, earlyWins: number, lastTs: number | null, funds: string, accumulator: boolean) {
  const P = Math.min(1, Math.log10(1 + Math.max(0, pnl)) / 6);
  const R = wins >= 2 ? Math.min(1, (wins - 1) / 2) * (pnl >= CONFIG.radarRepeatMinUsd ? 1 : 0.3) : 0;
  const E = Math.min(1, earlyWins / 2) * P;
  const idle = lastTs ? (nowTs - lastTs) / 86400 : null;
  const A = idle === null ? 0.25 : idle <= CONFIG.coinRecentDays ? 1 : idle <= CONFIG.coinActiveDays ? 0.5 : 0;
  const F = (funds === "big" ? 0.7 : funds === "small" ? 0.2 : 0.35) + (accumulator ? 0.3 : 0);
  return Math.round((45 * P + 20 * R + 15 * E + 10 * A + 10 * F) * 10) / 10;
}

// Every Solana wallet on the bot's watchlist files, plus any wallet today's radar adds (run `npm run radar` first
// and the two are the same set). Wallets whose every coin row is flagged (sniper, bot, ...) are left out.
const radarOf = new Map(radar.map((rw) => [rw.address, rw]));
const addresses = [...new Set([...radar.map((rw) => rw.address), ...watch.keys()])];
const wallets: any[] = [];
let skippedFlagged = 0;
for (const address of addresses) {
  const rw = radarOf.get(address);
  const entries = watch.get(address) ?? [];
  const watchFiles = [...new Set(entries.map((e) => e.file.replace(/^\.\//, "")))];
  const all = details.get(address) ?? [];
  const clean = all.filter(({ r }) => !hasBadFlag((r.flags ?? "").split(/;\s*/).filter(Boolean), "solana"));
  if (all.length && !clean.length) {
    skippedFlagged++;
    continue;
  }
  const group = rw?.group ?? (all.length ? "watchlist only (not in today's radar)" : "watchlist only (no coin report)");

  if (!clean.length) {
    // hand-picked / dip-finder wallet with no coin report: only what its watchlist entry says
    const w = entries[0].w;
    const tokens = entries.flatMap((e) => e.w.tokens ?? []).filter((t: any) => t.chain === "solana");
    const bands = [...new Set(tokens.filter((t: any) => t.entryMcapUsd > 0).map((t: any) => bandOf(t.entryMcapUsd)))].sort((a, b) => bandOrder(a as string) - bandOrder(b as string));
    wallets.push({
      address, rank: 0, score: scoreOf(w.pnlUsd ?? 0, w.hits ?? tokens.length, 0, null, w.tier ?? "unknown", w.buys != null && w.sells != null && w.buys > w.sells), group, onWatchlist: true,
      labels: entries.map((e) => e.w.label),
      winningTokens: w.hits ?? tokens.length, winningTokensEarly: null, tokensTraded: tokens.length || null, winRate: null,
      entryMcapBands: bands, usualEntryBand: bands[0] ?? null,
      buys: w.buys ?? null, sells: w.sells ?? null, accumulator: w.buys != null && w.sells != null ? w.buys > w.sells : null,
      style: w.style ?? null,
      investedUsd: null, pnlUsd: w.pnlUsd ?? null, realizedPnlUsd: null, unrealizedPnlUsd: null, holdingUsd: null,
      portfolioUsd: w.portfolioUsd ?? null, funds: w.tier ?? "unknown", maxInvestedUsd: null,
      lastActive: null, stillTrading: "unknown",
      foundOn: tokens.map((t: any) => ({ symbol: t.symbol ?? null, mint: t.token, entryMcapUsd: t.entryMcapUsd ?? null })),
      watchFiles,
    });
    continue;
  }

  let buys = 0, sells = 0, invested = 0, pnl = 0, realized = 0, unrealized = 0, holding = 0;
  let wins = 0, earlyWins = 0, lastTs = 0, maxInvested = 0;
  let portfolio: number | null = null;
  const tiers = new Set<string>();
  const bands: string[] = [];
  const styles = new Set<string>();
  const labels: string[] = [];
  const foundOn: any[] = [];
  for (const { coin, r } of clean) {
    const b = Number(r.buys) || 0, s = Number(r.sells) || 0;
    const inv = Number(r.invested_usd) || 0, sold = Number(r.sold_usd) || 0, hold = Number(r.holding_usd) || 0, p = Number(r.pnl_usd) || 0;
    const soldShare = Math.min(1, (Number(r.sold_pct_of_bag) || 0) / 100);
    buys += b;
    sells += s;
    invested += inv;
    maxInvested = Math.max(maxInvested, inv);
    pnl += p;
    holding += hold;
    realized += sold - inv * soldShare; // average-cost estimate
    unrealized += hold - inv * (1 - soldShare);
    const early = num(r.early_rank);
    if (p > 0) {
      wins++;
      if (early !== null) earlyWins++;
    }
    const mcap = Number(r.entry_mcap_usd) || 0;
    if (mcap > 0) bands.push(bandOf(mcap));
    const port = num(r.portfolio_usd);
    if (port !== null) portfolio = Math.max(portfolio ?? 0, port);
    if (r.tier) tiers.add(r.tier);
    if (r.style) styles.add(r.style);
    const t = r.last_trade_utc ? Date.parse(toIso(r.last_trade_utc)!) / 1000 : 0;
    if (t > lastTs) lastTs = t;
    const row = rowOf.get(`${address}|${coin}`);
    if (row?.recommended && row.label) labels.push(`${coin}-${row.label}`);
    foundOn.push({
      symbol: coin,
      mint: mintOf.get(coin) ?? null,
      recommended: !!row?.recommended,
      label: row?.recommended ? row.label : null,
      firstBuyUtc: toIso(r.first_buy_utc),
      afterLaunch: r.after_launch || null,
      earlyRank: early,
      entryMcapUsd: mcap || null,
      buys: b,
      sells: s,
      investedUsd: inv,
      pnlUsd: p,
      style: r.style || null,
    });
  }
  const counts = new Map<string, number>();
  for (const b of bands) counts.set(b, (counts.get(b) ?? 0) + 1);
  const usual = [...counts].sort((a, b) => b[1] - a[1] || bandOrder(a[0]) - bandOrder(b[0]))[0]?.[0] ?? null;
  const funds = tiers.has("big") || (portfolio ?? 0) >= CONFIG.bigWalletPortfolioUsd ? "big" : tiers.has("small") || portfolio !== null ? "small" : "unknown";
  const score = scoreOf(pnl, wins, earlyWins, lastTs || null, funds, buys > sells);
  wallets.push({
    address,
    rank: 0,
    score,
    group,
    onWatchlist: watchFiles.length > 0,
    labels: labels.length ? labels : entries.map((e) => e.w.label),
    winningTokens: wins,
    winningTokensEarly: earlyWins,
    tokensTraded: clean.length,
    winRate: Math.round((wins / clean.length) * 100) / 100,
    entryMcapBands: [...counts.keys()].sort((a, b) => bandOrder(a) - bandOrder(b)),
    usualEntryBand: usual,
    buys,
    sells,
    accumulator: buys > sells,
    style: styles.size === 1 ? [...styles][0] : styles.size ? "mixed" : null,
    investedUsd: round(invested),
    pnlUsd: round(pnl),
    realizedPnlUsd: round(realized),
    unrealizedPnlUsd: round(unrealized),
    holdingUsd: round(holding),
    portfolioUsd: portfolio,
    funds,
    maxInvestedUsd: round(maxInvested),
    lastActive: lastTs ? new Date(lastTs * 1000).toISOString() : null,
    stillTrading: rw?.still_trading ?? (lastTs && (nowTs - lastTs) / 86400 <= CONFIG.coinActiveDays ? "yes" : "no"),
    foundOn,
    watchFiles,
  });
}

wallets.sort((a, b) => b.score - a.score || (b.pnlUsd ?? 0) - (a.pnlUsd ?? 0));
wallets.forEach((w, i) => (w.rank = i + 1));

const out = {
  generatedAt: new Date().toISOString(),
  source: "early-wallet-tracker",
  chain: "solana",
  count: wallets.length,
  coins: coins.map((c) => ({ symbol: c, mint: mintOf.get(c) ?? null })),
  fields: {
    score: "0–100, profit-led: 45 profit (log) + 20 repeat (2+ profitable coins, full only if $5k+ combined) + 15 early wins + 10 activity + 10 funds/accumulator",
    group: "1 repeat+recommended · 2 profitable on 2+ coins · 3 recommended $1k+ · 4 recommended <$1k · 5 big entry ($1k+ into one coin)",
    winningTokensEarly: "coins where it made a profit AND was among the first 100 buyers after trading started (or after the run started, for revived coins)",
    winRate: "profitable coins / coins traded, among the coins scanned here only",
    realizedPnlUsd: "estimate: sold value − average cost of the tokens sold",
    pnlUsd: "realized + unrealized (current value of tokens still held)",
    funds: "big = wallet value ≥ $1k or average buy ≥ $250 (tracker's tier); unknown = value never checked",
    lastActive: "latest trade the tracker saw (any coin), UTC",
  },
  wallets,
};
if (dirname(OUT) !== ".") mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(out, null, 2));

const byGroup = new Map<string, number>();
for (const w of wallets) byGroup.set(w.group, (byGroup.get(w.group) ?? 0) + 1);
console.log(`Wrote ${OUT} — ${wallets.length.toLocaleString()} Solana wallets from ${coins.length} coin reports (${skippedFlagged} left out: only flagged rows — sniper/bot/etc.)`);
const offList = wallets.filter((w) => !w.onWatchlist).length;
if (offList) console.log(`  ${offList} of them aren't in your watchlist files yet — run npm run radar first to sync`);
for (const [g, n] of [...byGroup].sort()) console.log(`  ${g.padEnd(38)} ${n.toLocaleString()}`);
const noMint = coins.filter((c) => !mintOf.has(c));
if (noMint.length) console.log(`  note: no mint address found for ${noMint.join(", ")} (its watchlist file is empty or missing)`);
console.log(`Top 5:`);
for (const w of wallets.slice(0, 5)) console.log(`  #${w.rank}  ${w.address}  score ${w.score}  ${w.group}  PnL $${(w.pnlUsd ?? 0).toLocaleString()}`);
