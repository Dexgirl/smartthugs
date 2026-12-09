/**
 * Low-mcap / dip buyer finder — step 2: analyze.
 *  1. Cross-reference every collected coin → wallets with in-band buys on dipMinAppearances+ winners
 *  2. Drop fresh / bot / contract wallets (cached)
 *  3. Profile the rest: every buy/sell in each winner, PnL, current portfolio (cached)
 *  4. Keep accumulators (more buys than sells) that are profitable; flag clusters; rank
 *   npm run dip-report
 */
import { config as loadEnv } from "dotenv";
import { readFileSync, writeFileSync, existsSync, readdirSync } from "fs";
import { CONFIG } from "./config.js";
import { EVM_CHAINS, isEvmChain } from "./chains.js";
import { solanaWalletVerdict, Verdict } from "./helius.js";
import { isContractAddress, walletVerdictEvm, useContractCacheFile } from "./evm.js";
import { buildResults } from "./clusters.js";
import { solanaTokenTrades, evmTokenTrades, summarizeTrades, portfolioUsd, lastTradeLookupError } from "./profile.js";
import { mapWithConcurrency, fmtUsd } from "./util.js";
import { WalletEntry, TokenTradeSummary, WalletProfile } from "./types.js";
import type { DipTokenFile } from "./dip-collect.js";

loadEnv();

const DIP_DIR = "./dip-data";
const CHECKS_FILE = `${DIP_DIR}/_wallet-checks.json`;
const TRADES_FILE = `${DIP_DIR}/_trade-summaries.json`;
const PORTFOLIO_FILE = `${DIP_DIR}/_portfolios.json`;

const readJson = <T>(f: string, fallback: T): T => (existsSync(f) ? (JSON.parse(readFileSync(f, "utf-8")) as T) : fallback);
const signed = (n: number) => `${n >= 0 ? "+" : "-"}${fmtUsd(Math.abs(n))}`;
const ago = (sec: number) => (sec < 3600 ? `${Math.round(sec / 60)}min` : sec < 172800 ? `${(sec / 3600).toFixed(1)}h` : `${(sec / 86400).toFixed(1)}d`);

async function qualityCheck(entry: WalletEntry): Promise<Verdict | null> {
  const first = [...entry.tokens].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))[0];
  const buyTs = first.timestamp ?? 0;
  if (first.chain === "solana") return solanaWalletVerdict(entry.wallet, first.signature, buyTs);
  if (!isEvmChain(first.chain)) return null;
  const chain = EVM_CHAINS[first.chain];
  if ((await isContractAddress(chain, entry.wallet)) === true) return { low: true, reason: "contract" };
  const v = await walletVerdictEvm(chain, entry.wallet, buyTs);
  // null = no source could answer: don't save it (re-checked next run), keep the wallet, mark it unverified
  return v.low === null ? null : { low: v.low, reason: v.reason };
}

// Verdicts saved by older versions when GoldRush failed (a failed lookup was wrongly read as "fresh")
const SUSPECT_EVM_VERDICTS = new Set(["fresh (no history found)", "fresh or bot"]);

async function main() {
  if (!existsSync(DIP_DIR)) {
    console.error(`No ${DIP_DIR}/ yet — run: npm run dip -- tokens.txt`);
    process.exit(1);
  }

  // ---- 1. cross-reference ----
  const tokenFiles = new Map<string, DipTokenFile>();
  const walletMap = new Map<string, WalletEntry>();
  for (const f of readdirSync(DIP_DIR).filter((f) => f.endsWith(".json") && !f.startsWith("_"))) {
    const data = JSON.parse(readFileSync(`${DIP_DIR}/${f}`, "utf-8")) as DipTokenFile;
    tokenFiles.set(`${data.chain}:${data.token}`, data);
    for (const b of data.buys) {
      const entry = walletMap.get(b.wallet) ?? { wallet: b.wallet, tokens: [] };
      if (!entry.tokens.some((t) => t.chain === data.chain && t.mint === data.token)) {
        entry.tokens.push({
          wallet: b.wallet,
          chain: data.chain,
          mint: data.token,
          symbol: data.symbol,
          minutesAfterLaunch: Math.round(b.secondsAfterLaunch / 60),
          secondsAfterLaunch: b.secondsAfterLaunch,
          signature: b.signature,
          entryMcapUsd: b.entryMcapUsd,
          band: b.band,
          peakMultiple: b.peakMultiple,
          timestamp: b.timestamp,
        });
      }
      walletMap.set(b.wallet, entry);
    }
  }
  const candidates = [...walletMap.values()].filter((w) => w.tokens.length >= CONFIG.dipMinAppearances);
  const solCount = candidates.filter((w) => w.tokens[0].chain === "solana").length;
  console.log(
    `${tokenFiles.size} coins collected, ${walletMap.size} wallets bought inside your bands, ${candidates.length} did it on ${CONFIG.dipMinAppearances}+ winners (${solCount} Solana, ${candidates.length - solCount} EVM)`
  );

  // ---- 2. fresh / bot / contract ----
  type Check = boolean | Verdict; // old runs stored plain booleans
  const checks = readJson<Record<string, Check>>(CHECKS_FILE, {});
  useContractCacheFile(`${DIP_DIR}/_contracts.json`);
  let purged = 0;
  for (const w of candidates) {
    const c = checks[w.wallet];
    if (w.tokens[0].chain !== "solana" && typeof c === "object" && c?.low && SUSPECT_EVM_VERDICTS.has(c.reason)) {
      delete checks[w.wallet];
      purged++;
    }
  }
  if (purged) console.log(`Re-checking ${purged} EVM wallet(s) marked "fresh" by an older version (could have been a failed lookup)`);
  const isLow = (c: Check | undefined) => (typeof c === "boolean" ? c : c?.low) === true;
  const reasonOf = (c: Check | undefined) => (typeof c === "boolean" ? (c ? "dropped (older run, no reason saved)" : "ok") : c?.reason ?? "?");
  // Re-check Solana wallets dropped as bots under an older, stricter limit
  let rechecks = 0;
  for (const w of candidates) {
    const c = checks[w.wallet];
    if (w.tokens[0].chain !== "solana" || typeof c === "boolean" || !c?.low) continue;
    const m = /^bot \((\d+)(\+?) tx in 24h/.exec(c.reason);
    if (m && !m[2] && Number(m[1]) <= CONFIG.solanaMaxTxsPerDay) {
      delete checks[w.wallet];
      rechecks++;
    }
  }
  if (rechecks) console.log(`Re-checking ${rechecks} Solana wallet(s) under the new bot limit (${CONFIG.solanaMaxTxsPerDay} tx/day)`);
  const toCheck = candidates.filter((w) => !(w.wallet in checks));
  if (toCheck.length) console.log(`Checking ${toCheck.length} wallets for fresh / bot / contract...`);
  let done = 0;
  const unverified = new Set<string>();
  await mapWithConcurrency(toCheck, CONFIG.profileConcurrency, async (w) => {
    const v = await qualityCheck(w);
    if (v !== null) checks[w.wallet] = v;
    else if (w.tokens[0].chain !== "solana") unverified.add(w.wallet);
    if (++done % 25 === 0) console.log(`  checked ${done}/${toCheck.length}...`);
  });
  writeFileSync(CHECKS_FILE, JSON.stringify(checks, null, 2));
  const dropped = candidates.filter((w) => isLow(checks[w.wallet]));
  const clean = candidates.filter((w) => !isLow(checks[w.wallet]));
  const breakdown = new Map<string, number>();
  for (const w of dropped) {
    const key = `${w.tokens[0].chain === "solana" ? "Solana" : "EVM"} ${reasonOf(checks[w.wallet]).split(" (")[0]}`;
    breakdown.set(key, (breakdown.get(key) ?? 0) + 1);
  }
  const bd = [...breakdown.entries()].map(([k, n]) => `${n} ${k}`).join(", ");
  console.log(`${dropped.length} dropped${bd ? ` (${bd})` : ""} → ${clean.length} to profile`);
  if (unverified.size) console.log(`  ${unverified.size} EVM wallet(s) couldn't be checked for fresh/bot right now — kept, marked "unverified"`);
  if (process.argv.includes("--show-dropped")) {
    console.log(`\nDropped wallets:`);
    for (const w of dropped) console.log(`  [${w.tokens[0].chain}] ${w.wallet}  ${reasonOf(checks[w.wallet])}`);
    console.log("");
  }

  // ---- 3. profiles ----
  const tradeCache = readJson<Record<string, TokenTradeSummary>>(TRADES_FILE, {});
  const portCache = readJson<Record<string, { usd: number | null; at: number }>>(PORTFOLIO_FILE, {});
  const now = Date.now();
  let profiled = 0;
  const failedByChain: Record<string, number> = {};
  const failedLines: string[] = [];
  await mapWithConcurrency(clean, CONFIG.profileConcurrency, async (w) => {
    const perToken: Record<string, TokenTradeSummary> = {};
    for (const t of w.tokens) {
      const key = `${t.chain}:${t.mint}`;
      const cacheKey = `${w.wallet}|${key}`;
      if (!tradeCache[cacheKey]) {
        const file = tokenFiles.get(key);
        if (!file?.priceSeries) continue;
        const trades = t.chain === "solana" ? await solanaTokenTrades(w.wallet, t.mint) : await evmTokenTrades(t.chain, w.wallet, t.mint);
        if (trades === null) {
          failedByChain[t.chain] = (failedByChain[t.chain] ?? 0) + 1;
          failedLines.push(`    [${t.chain}] ${w.wallet} on ${t.symbol || t.mint}: ${t.chain === "solana" ? lastTradeLookupError || "lookup failed" : "explorer lookup failed"}`);
          continue;
        }
        tradeCache[cacheKey] = summarizeTrades(trades, file.priceSeries, file.currentPriceUsd);
      }
      perToken[key] = tradeCache[cacheKey];
    }
    const pc = portCache[w.wallet];
    if (!pc || pc.usd === null || now - pc.at > 24 * 3600 * 1000) {
      const usd = await portfolioUsd(w.tokens[0].chain, w.wallet);
      if (usd !== null) portCache[w.wallet] = { usd, at: now };
      else if (!pc) portCache[w.wallet] = { usd: null, at: 0 }; // retry next run
    }
    const s = Object.values(perToken);
    w.profile = {
      portfolioUsd: portCache[w.wallet].usd,
      buys: s.reduce((a, x) => a + x.buys, 0),
      sells: s.reduce((a, x) => a + x.sells, 0),
      pnlUsd: s.reduce((a, x) => a + x.pnlUsd, 0),
      investedUsd: s.reduce((a, x) => a + x.boughtUsd, 0),
      winners: s.filter((x) => x.pnlUsd > 0).length,
      perToken,
      checkedAt: new Date().toISOString(),
    } as WalletProfile;
    if (++profiled % 10 === 0) {
      console.log(`  profiled ${profiled}/${clean.length} wallets...`);
      writeFileSync(TRADES_FILE, JSON.stringify(tradeCache));
      writeFileSync(PORTFOLIO_FILE, JSON.stringify(portCache));
    }
  });
  writeFileSync(TRADES_FILE, JSON.stringify(tradeCache));
  writeFileSync(PORTFOLIO_FILE, JSON.stringify(portCache));
  const failedTotal = Object.values(failedByChain).reduce((a, b) => a + b, 0);
  if (failedTotal) {
    const parts = Object.entries(failedByChain).map(([c, n]) => `${c} ${n}`).join(", ");
    console.log(`  ${failedTotal} coin lookups failed (${parts}) — run dip-report again to retry them; wallets with missing coins may be filtered out unfairly until then`);
    for (const l of failedLines) console.log(l);
  }

  // ---- 4. your filters ----
  let kept = clean.filter((w) => w.profile);
  const before = kept.length;
  if (CONFIG.requireMoreBuysThanSells) kept = kept.filter((w) => w.profile!.buys > w.profile!.sells);
  const afterAccum = kept.length;
  if (CONFIG.requireProfitable) kept = kept.filter((w) => w.profile!.pnlUsd > 0);
  const afterProfit = kept.length;

  // Micro-buy bots and protocol-sized addresses
  const behaviourDrops: string[] = [];
  kept = kept.filter((w) => {
    const p = w.profile!;
    const avgBuy = p.investedUsd / Math.max(1, p.buys);
    const maxPerCoin = Math.max(0, ...Object.values(p.perToken).map((x) => x.buys));
    let why = "";
    if (p.buys >= CONFIG.microBotMinBuys && avgBuy < CONFIG.microBotMaxAvgUsd) why = `micro-buy bot (${p.buys} buys, avg ${fmtUsd(avgBuy)})`;
    else if (maxPerCoin > CONFIG.maxBuysPerCoin) why = `bot (${maxPerCoin} buys on one coin)`;
    else if ((p.portfolioUsd ?? 0) > CONFIG.maxPortfolioUsd) why = `protocol/exchange-sized (holds ${fmtUsd(p.portfolioUsd!)})`;
    if (why) behaviourDrops.push(`  [${w.tokens[0].chain}] ${w.wallet}  ${why}`);
    return !why;
  });
  const afterBehaviour = kept.length;
  if (CONFIG.minInvestedUsd > 0) kept = kept.filter((w) => w.profile!.investedUsd >= CONFIG.minInvestedUsd);
  if (CONFIG.minPortfolioUsd > 0) kept = kept.filter((w) => (w.profile!.portfolioUsd ?? 0) >= CONFIG.minPortfolioUsd);
  console.log(
    `Filters: ${before} profiled → ${afterAccum} buy more than they sell → ${afterProfit} profitable → ${afterBehaviour} not bots/protocols → ${kept.length} kept`
  );
  if (behaviourDrops.length && process.argv.includes("--show-dropped")) {
    console.log(`\nDropped at profile stage:`);
    for (const line of behaviourDrops) console.log(line);
  }

  // Tiers: bigger funds first, small wallets kept as gem-finders
  for (const w of kept) {
    const p = w.profile!;
    const avgBuy = p.investedUsd / Math.max(1, p.buys);
    w.tier = (p.portfolioUsd ?? 0) >= CONFIG.bigWalletPortfolioUsd || avgBuy >= CONFIG.bigWalletAvgBuyUsd ? "big" : "small";
  }
  const bySize = (a: WalletEntry, b: WalletEntry) =>
    (b.profile!.portfolioUsd ?? -1) - (a.profile!.portfolioUsd ?? -1) ||
    b.tokens.length - a.tokens.length ||
    b.profile!.pnlUsd - a.profile!.pnlUsd;

  const results = buildResults(kept, CONFIG.dipMinAppearances);
  for (const r of results) r.tier = kept.find((k) => k.wallet === r.wallet)?.tier;
  const independent = results.filter((w) => !w.clusterId);
  const big = independent.filter((w) => w.tier === "big").sort(bySize);
  const small = independent.filter((w) => w.tier === "small").sort(bySize);
  const clustered = results.filter((w) => w.clusterId);
  const ordered = [...big, ...small, ...clustered];
  writeFileSync("./dip-results.json", JSON.stringify(ordered, null, 2));

  // ---- report ----
  const line = (w: WalletEntry, label: string) => {
    const p = w.profile!;
    console.log(
      `\n${label} ${w.wallet}\n   port ${p.portfolioUsd === null ? "n/a" : fmtUsd(p.portfolioUsd)} | ${w.tokens.length} winners | PnL ${signed(p.pnlUsd)} on ${fmtUsd(p.investedUsd)} in | ${p.buys} buys / ${p.sells} sells | avg buy ${fmtUsd(p.investedUsd / Math.max(1, p.buys))}${unverified.has(w.wallet) ? "  ⚠ unverified (fresh/bot check unavailable)" : ""}`
    );
    for (const t of w.tokens) {
      const s = p.perToken[`${t.chain}:${t.mint}`];
      const trades = s ? ` | ${s.buys} buys / ${s.sells} sells | PnL ${signed(s.pnlUsd)}` : " | trades n/a";
      console.log(
        `     - [${t.chain}] ${t.symbol || t.mint}: bought @ ${fmtUsd(t.entryMcapUsd ?? 0)} (${t.band}), ${ago(t.secondsAfterLaunch ?? 0)} after launch, went ${(t.peakMultiple ?? 1).toFixed(1)}x${trades}`
      );
    }
  };
  console.log(
    `\n=== ${ordered.length} wallets: ${big.length} big, ${small.length} small, ${clustered.length} in clusters ===`
  );
  console.log(
    `\nBIG WALLETS — priority (portfolio ≥ ${fmtUsd(CONFIG.bigWalletPortfolioUsd)} or average buy ≥ ${fmtUsd(CONFIG.bigWalletAvgBuyUsd)}):`
  );
  if (!big.length) console.log(`  none yet`);
  big.forEach((w, i) => line(w, `BIG-${i + 1}`));
  console.log(`\nSMALL WALLETS — good picks, smaller size:`);
  if (!small.length) console.log(`  none yet`);
  small.forEach((w, i) => line(w, `SML-${i + 1}`));
  if (clustered.length) {
    console.log(`\nCLUSTERS (moving together — likely one operator/insiders; count each as ONE signal):`);
    for (const id of [...new Set(clustered.map((w) => w.clusterId!))]) {
      console.log(`\n  Cluster ${id}:`);
      clustered.filter((w) => w.clusterId === id).forEach((w) => line(w, `  C${id} [${w.tier}]`));
    }
  }
  console.log(`\nSaved to dip-results.json`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
