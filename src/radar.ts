/**
 * Radar: combine every ticker report (coin-reports/*.csv) into one ranked wallet list, and a watchlist
 * the alert bot follows.
 *
 *   npm run radar
 *
 * Groups (strongest first):
 *   1 repeat + recommended   — profitable on 2+ coins, and on a coin's recommended list
 *   2 repeat                 — profitable on 2+ coins
 *   3 recommended, $1k+ profit on one coin
 *   4 recommended, smaller profit
 *   5 big entry              — put $1k+ into a coin and is in profit, or still holding $500+
 * Wallets flagged contract / fresh / bot / sniper / bundled / got-coins-by-transfer / dev are never included.
 *
 * Writes:
 *   radar/radar-wallets.csv      every wallet with its group, coins, profit, biggest entry
 *   radar/radar-addresses.txt    all addresses (for Eureka Scout etc.)
 *   radar/radar-core.txt         groups 1–4 only
 *   ./watchlist-radar.json       picked up by the alert bot (group 5 = "bulk": $500+ buys only)
 */
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from "fs";
import { CONFIG } from "./config.js";
import { fmtUsd } from "./util.js";
import { hasBadFlag } from "./rules.js";

const REPORT_DIR = "./coin-reports";
const OUT_DIR = "./radar";

/** Minimal CSV parser (handles quoted fields with commas and doubled quotes). */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  const [head, ...body] = rows;
  if (!head) return [];
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}

type Row = {
  wallet: string;
  coin: string;
  chain: string;
  recommended: boolean;
  label: string;
  style: string;
  buys: number;
  sells: number;
  invested: number;
  pnl: number;
  holding: number;
  roi: number;
  active: string; // yes / no / ""
  bad: boolean;
  promoted?: boolean; // left out by an older report (3-day rule) but traded within coinActiveDays
};

const parseUtc = (s: string) => {
  const t = Date.parse(`${s.trim().replace(" ", "T")}:00Z`);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
};

export type RadarWallet = {
  group: string;
  address: string;
  chain: string;
  recommended_as: string;
  profitable_on: string;
  total_pnl_usd: number;
  max_invested_usd: number;
  still_trading: string;
  styles: string;
  notes: string;
  mainCoin: string;
};

export function loadReports(dir = REPORT_DIR, nowTs = Math.floor(Date.now() / 1000)): Row[] {
  if (!existsSync(dir)) return [];
  const out: Row[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".csv")).sort()) {
    const m = f.match(/^(.+)_([a-z]+)\.csv$/);
    if (!m) continue;
    const [, coin, chain] = m;
    const fileRows: Row[] = [];
    const lastTrade = new Map<Row, number | null>();
    for (const r of parseCsv(readFileSync(`${dir}/${f}`, "utf-8"))) {
      if (!r.wallet) continue;
      const row: Row = {
        wallet: chain === "solana" ? r.wallet : r.wallet.toLowerCase(),
        coin,
        chain,
        recommended: r.recommended === "yes",
        label: r.label ?? "",
        style: r.style ?? "",
        buys: Number(r.buys) || 0,
        sells: Number(r.sells) || 0,
        invested: Number(r.invested_usd) || 0,
        pnl: Number(r.pnl_usd) || 0,
        holding: Number(r.holding_usd) || 0,
        roi: Number(r.roi_pct) || 0,
        active: r.still_trading ?? "",
        bad: hasBadFlag((r.flags ?? "").split(/;\s*/).filter(Boolean), chain),
      };
      fileRows.push(row);
      lastTrade.set(row, r.last_trade_utc ? parseUtc(r.last_trade_utc) : null);
    }
    // Reports made under older rules (3-day activity, more-buys-than-sells, 500 tx/day Solana bot limit) left
    // out wallets today's rules keep. Add back the ones that pass today's rules and traded within
    // coinActiveDays (counted from now). Only wallets whose activity was checked (the shortlist) qualify.
    const qualifiesNow = (row: Row) => {
      const t = lastTrade.get(row);
      return (
        !row.recommended &&
        (row.active === "yes" || row.active === "no") &&
        !row.bad &&
        (!CONFIG.coinRequireMoreBuys || row.buys > row.sells) &&
        row.pnl > 0 &&
        t != null &&
        nowTs - t <= CONFIG.coinActiveDays * 86400
      );
    };
    const used = { C: 0, S: 0 };
    for (const row of fileRows) {
      const n = row.label.match(/^([CS])(\d+)$/);
      if (n) used[n[1] as "C" | "S"] = Math.max(used[n[1] as "C" | "S"], Number(n[2]));
    }
    for (const row of fileRows.filter(qualifiesNow).sort((a, b) => b.pnl - a.pnl)) {
      const k = row.style === "conviction" ? "C" : "S";
      row.label = `${k}${++used[k]}`;
      row.recommended = true;
      row.promoted = true;
    }
    out.push(...fileRows);
  }
  return out;
}

export function buildRadar(rows: Row[]): RadarWallet[] {
  const byWallet = new Map<string, Row[]>();
  for (const r of rows) byWallet.set(r.wallet, [...(byWallet.get(r.wallet) ?? []), r]);
  const out: RadarWallet[] = [];
  for (const [wallet, all] of byWallet) {
    const clean = all.filter((r) => !r.bad);
    if (!clean.length) continue;
    const profitable = clean.filter((r) => r.pnl > 0);
    const coinsProfitable = new Set(profitable.map((r) => r.coin));
    const rec = clean.filter((r) => r.recommended);
    const total = profitable.reduce((s, r) => s + r.pnl, 0);
    const maxInvested = Math.max(0, ...clean.map((r) => r.invested));
    const repeat = coinsProfitable.size >= 2;
    let group: string | null = null;
    if (repeat && rec.length) group = "1 repeat + recommended";
    else if (repeat) group = repeat && total >= CONFIG.radarRepeatMinUsd ? "2 repeat (profitable on 2+ coins)" : null;
    else if (rec.length) group = total >= 1000 ? "3 profitable on 1 coin ($1k+)" : "4 small profit (under $1k)";
    if (!group) {
      const big = clean.some((r) => r.invested >= CONFIG.radarBigEntryUsd && (r.pnl > 0 || r.holding >= CONFIG.radarBigHoldingUsd));
      if (big) group = `5 big entry ($${(CONFIG.radarBigEntryUsd / 1000).toFixed(0)}k+ into one coin)`;
    }
    if (!group) continue;
    const show = group.startsWith("5") ? clean : profitable;
    const active = clean.some((r) => r.active === "yes") ? "yes" : clean.some((r) => r.promoted) ? "quiet" : clean.some((r) => r.active === "no") ? "no" : "unknown";
    const main = [...clean].sort((a, b) => b.invested - a.invested)[0];
    out.push({
      group,
      address: wallet,
      chain: all[0].chain,
      recommended_as: rec.map((r) => `${r.coin}-${r.label}`).join(";"),
      profitable_on: [...coinsProfitable].sort().join(";"),
      total_pnl_usd: Math.round(group.startsWith("5") ? clean.reduce((s, r) => s + r.pnl, 0) : total),
      max_invested_usd: Math.round(maxInvested),
      still_trading: active,
      styles: show.map((r) => `${r.coin}:${r.style}`).join(";"),
      notes: show
        .map((r) => `${r.coin}: ${r.buys}b/${r.sells}s ${r.style} put in ${fmtUsd(r.invested)}, PnL ${r.pnl >= 0 ? "+" : "-"}${fmtUsd(Math.abs(r.pnl))}, holding ${fmtUsd(r.holding)}`)
        .join(" | "),
      mainCoin: main.coin,
    });
  }
  return out.sort((a, b) => a.group.localeCompare(b.group) || (a.group.startsWith("5") ? b.max_invested_usd - a.max_invested_usd : b.total_pnl_usd - a.total_pnl_usd));
}

export function watchlistFromRadar(radar: RadarWallet[]) {
  const counters: Record<string, number> = {};
  const next = (k: string) => (counters[k] = (counters[k] ?? 0) + 1);
  return radar.map((r) => {
    const bulk = r.group.startsWith("5");
    const label = r.group.startsWith("1") || r.group.startsWith("2") ? `REPEAT-${next("rep")}` : bulk ? `BIG-${r.mainCoin.slice(0, 8)}-${next(`big:${r.mainCoin}`)}` : r.recommended_as.split(";")[0];
    return {
      label,
      wallet: r.address,
      family: r.chain === "solana" ? "solana" : "evm",
      chains: [r.chain],
      tier: r.max_invested_usd >= 10000 || r.total_pnl_usd >= 10000 ? "big" : "small",
      priority: bulk ? "bulk" : r.group.startsWith("1") || r.group.startsWith("2") ? "high" : "normal",
      style: null,
      styleNote: bulk ? `biggest entry ${fmtUsd(r.max_invested_usd)} (${r.mainCoin})` : `profitable on ${r.profitable_on.replace(/;/g, ", ")}`,
      clusterId: null,
      clusterSize: 1,
      hits: r.profitable_on ? r.profitable_on.split(";").length : 0,
      portfolioUsd: null,
      pnlUsd: r.total_pnl_usd,
    };
  });
}

function main() {
  const rows = loadReports();
  if (!rows.length) {
    console.log(`No reports found in ${REPORT_DIR}/ — run "npm run coin -- <token>" first.`);
    process.exit(1);
  }
  const coins = [...new Set(rows.map((r) => `${r.coin} (${r.chain})`))];
  console.log(`Combining ${coins.length} ticker reports: ${coins.join(", ")}`);
  const promoted = rows.filter((r) => r.promoted).length;
  if (promoted) console.log(`  + ${promoted} wallets added back from older reports under today's rules (traded within ${CONFIG.coinActiveDays} days${CONFIG.coinRequireMoreBuys ? "" : ", sellers allowed"}, Solana bot limit ${CONFIG.solanaMaxTxsPerDay} tx/day)`);
  const radar = buildRadar(rows);

  mkdirSync(OUT_DIR, { recursive: true });
  const cols: (keyof RadarWallet)[] = ["group", "address", "chain", "recommended_as", "profitable_on", "total_pnl_usd", "max_invested_usd", "still_trading", "styles", "notes"];
  const esc = (v: unknown) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  writeFileSync(`${OUT_DIR}/radar-wallets.csv`, [cols.join(","), ...radar.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n") + "\n");
  writeFileSync(`${OUT_DIR}/radar-addresses.txt`, radar.map((r) => r.address).join("\n") + "\n");
  writeFileSync(`${OUT_DIR}/radar-core.txt`, radar.filter((r) => !r.group.startsWith("5")).map((r) => r.address).join("\n") + "\n");
  const watch = watchlistFromRadar(radar);
  writeFileSync("./watchlist-radar.json", JSON.stringify({ type: "radar: all tickers combined", generatedAt: new Date().toISOString(), count: watch.length, wallets: watch }, null, 2));

  const groups = new Map<string, number>();
  for (const r of radar) groups.set(r.group, (groups.get(r.group) ?? 0) + 1);
  console.log(`\n${radar.length.toLocaleString()} wallets:`);
  for (const [g, n] of [...groups].sort()) console.log(`  ${g.padEnd(38)} ${n.toLocaleString()}`);
  const byChain = radar.reduce<Record<string, number>>((m, r) => ((m[r.chain] = (m[r.chain] ?? 0) + 1), m), {});
  console.log(`  by chain: ${Object.entries(byChain).map(([c, n]) => `${c} ${n.toLocaleString()}`).join(", ")}`);
  const top = radar.filter((r) => r.group.startsWith("1") || r.group.startsWith("2")).slice(0, 10);
  if (top.length) {
    console.log(`\n⭐ Top repeat winners:`);
    for (const r of top) console.log(`  ${r.address}  ${r.total_pnl_usd >= 0 ? "+" : "-"}${fmtUsd(Math.abs(r.total_pnl_usd))}  ${r.profitable_on.replace(/;/g, " + ")}${r.recommended_as ? `  (${r.recommended_as})` : ""}`);
  }
  console.log(`\nSaved:`);
  console.log(`  ${OUT_DIR}/radar-wallets.csv     — every wallet, strongest first`);
  console.log(`  ${OUT_DIR}/radar-addresses.txt   — all addresses`);
  console.log(`  ${OUT_DIR}/radar-core.txt        — groups 1–4 only`);
  console.log(`  ./watchlist-radar.json          — the alert bot follows these (big entries alert on ${fmtUsd(CONFIG.alertBulkMinBuyUsd)}+ buys only)`);
}

if (process.argv[1]?.includes("radar")) main();
