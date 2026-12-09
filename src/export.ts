// Export saved repeat wallets into a clean watchlist for the alert bot. No API calls.
//   npm run export          → early-buyer wallets  → watchlist.json / watchlist.csv
//   npm run export -- dip   → low-mcap/dip wallets → watchlist-dip.json / watchlist-dip.csv
import { readFileSync, writeFileSync, existsSync } from "fs";
import { buildResults } from "./clusters.js";
import { WalletEntry } from "./types.js";

const dip = process.argv[2] === "dip";
let results: WalletEntry[];
if (dip) {
  if (!existsSync("./dip-results.json")) {
    console.error("No dip-results.json yet — run: npm run dip-report");
    process.exit(1);
  }
  results = JSON.parse(readFileSync("./dip-results.json", "utf-8")) as WalletEntry[];
} else {
  if (!existsSync("./wallet-appearances.json")) {
    console.error("No wallet-appearances.json yet — run a batch first.");
    process.exit(1);
  }
  results = buildResults(JSON.parse(readFileSync("./wallet-appearances.json", "utf-8")) as WalletEntry[]);
}

let independentCount = 0;
const tierCount = { big: 0, small: 0 };
const memberCount = new Map<number, number>();
const prefix = dip ? "DIP" : "IND";

const wallets = results.map((w) => {
  const chains = [...new Set(w.tokens.map((t) => t.chain))];
  let label: string;
  if (w.clusterId) {
    const n = (memberCount.get(w.clusterId) ?? 0) + 1;
    memberCount.set(w.clusterId, n);
    label = `${dip ? "DC" : "C"}${w.clusterId}-${n}`;
  } else if (dip && w.tier) {
    ++independentCount;
    label = w.tier === "big" ? `BIG-${++tierCount.big}` : `SML-${++tierCount.small}`;
  } else {
    label = `${prefix}-${++independentCount}`;
  }
  return {
    label,
    wallet: w.wallet,
    family: chains.includes("solana") ? "solana" : "evm",
    tier: w.tier ?? null,
    priority: w.tier === "big" ? "high" : w.tier === "small" ? "normal" : null,
    chains,
    hits: w.tokens.length,
    clusterId: w.clusterId ?? null,
    clusterSize: w.clusterSize ?? 1,
    portfolioUsd: w.profile?.portfolioUsd != null ? Math.round(w.profile.portfolioUsd) : null,
    pnlUsd: w.profile ? Math.round(w.profile.pnlUsd) : null,
    buys: w.profile?.buys ?? null,
    sells: w.profile?.sells ?? null,
    tokens: w.tokens.map((t) => ({
      chain: t.chain,
      token: t.mint,
      symbol: t.symbol ?? null,
      minutesAfterLaunch: t.minutesAfterLaunch,
      entryMcapUsd: t.entryMcapUsd ? Math.round(t.entryMcapUsd) : null,
      peakMultiple: t.peakMultiple ? Number(t.peakMultiple.toFixed(1)) : null,
    })),
  };
});

const base = dip ? "watchlist-dip" : "watchlist";
writeFileSync(
  `./${base}.json`,
  JSON.stringify({ type: dip ? "low-mcap/dip buyers" : "early buyers", generatedAt: new Date().toISOString(), count: wallets.length, wallets }, null, 2)
);
const csv = [
  "label,tier,wallet,family,chains,hits,cluster_id,cluster_size,portfolio_usd,pnl_usd,buys,sells",
  ...wallets.map((w) =>
    [w.label, w.tier ?? "", w.wallet, w.family, w.chains.join("|"), w.hits, w.clusterId ?? "", w.clusterSize, w.portfolioUsd ?? "", w.pnlUsd ?? "", w.buys ?? "", w.sells ?? ""].join(",")
  ),
].join("\n");
writeFileSync(`./${base}.csv`, csv + "\n");

const clusters = new Set(wallets.filter((w) => w.clusterId).map((w) => w.clusterId)).size;
console.log(`Exported ${wallets.length} wallets (${independentCount} independent, ${clusters} cluster(s)).`);
console.log(`Saved ${base}.json (for the bot) and ${base}.csv (open in Excel/Sheets).`);
