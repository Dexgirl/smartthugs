import { CONFIG } from "./config.js";
import { QualifiedBuy, WalletEntry } from "./types.js";
import { fmtUsd } from "./util.js";

function secs(t: QualifiedBuy): number {
  return t.secondsAfterLaunch ?? t.minutesAfterLaunch * 60;
}

/**
 * Repeat wallets, with cluster flags. Two wallets are linked when they entered at least
 * clusterMinMatches of the same tokens within clusterMaxGapSec of each other. Linked
 * wallets (and anything linked to them) form one cluster — likely one operator or insiders.
 */
export function buildResults(all: WalletEntry[], minAppearances: number = CONFIG.minAppearances): WalletEntry[] {
  const repeat = all
    .filter((w) => w.tokens.length >= minAppearances)
    .map((w) => ({ ...w, clusterId: undefined, clusterSize: undefined } as WalletEntry));

  const entryMaps = repeat.map((w) => new Map(w.tokens.map((t) => [`${t.chain}:${t.mint}`, secs(t)])));
  const parent = repeat.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));

  for (let i = 0; i < repeat.length; i++) {
    for (let j = i + 1; j < repeat.length; j++) {
      let matches = 0;
      for (const [token, s] of entryMaps[i]) {
        const other = entryMaps[j].get(token);
        if (other !== undefined && Math.abs(other - s) <= CONFIG.clusterMaxGapSec) matches++;
      }
      if (matches >= CONFIG.clusterMinMatches) parent[find(i)] = find(j);
    }
  }

  const groups = new Map<number, number[]>();
  repeat.forEach((_, i) => {
    const root = find(i);
    groups.set(root, [...(groups.get(root) ?? []), i]);
  });

  let nextId = 1;
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const id = nextId++;
    for (const i of members) {
      repeat[i].clusterId = id;
      repeat[i].clusterSize = members.length;
    }
  }

  // Independent wallets first (strongest signal), then clusters by size
  return repeat.sort((a, b) => {
    const ca = a.clusterSize ?? 0;
    const cb = b.clusterSize ?? 0;
    if (ca !== cb) return ca - cb;
    if ((a.clusterId ?? 0) !== (b.clusterId ?? 0)) return (a.clusterId ?? 0) - (b.clusterId ?? 0);
    return b.tokens.length - a.tokens.length;
  });
}

function short(addr: string): string {
  return addr.length > 14 ? `${addr.slice(0, 6)}...${addr.slice(-4)}` : addr;
}

function describe(t: QualifiedBuy): string {
  if (t.entryMcapUsd) {
    return `bought @ ${fmtUsd(t.entryMcapUsd)} mcap, +${t.minutesAfterLaunch}min after launch, went ${(t.peakMultiple ?? 1).toFixed(1)}x after`;
  }
  return `+${t.minutesAfterLaunch}min`;
}

export function printReport(results: WalletEntry[]) {
  const independent = results.filter((w) => !w.clusterId);
  const clustered = results.filter((w) => w.clusterId);
  const clusterIds = [...new Set(clustered.map((w) => w.clusterId!))];

  console.log(
    `\n=== ${results.length} repeat wallets: ${independent.length} independent, ${clustered.length} in ${clusterIds.length} cluster(s) ===`
  );

  console.log(`\nINDEPENDENT (strongest signal):`);
  if (independent.length === 0) console.log(`  none yet`);
  for (const w of independent) {
    console.log(`  ${w.wallet}  (${w.tokens.length} buys)`);
    for (const t of w.tokens) console.log(`     - [${t.chain}] ${t.symbol || t.mint}  ${describe(t)}`);
  }

  if (clusterIds.length) {
    console.log(`\nCLUSTERS (wallets moving together — likely one operator/insiders; count each as ONE signal):`);
    for (const id of clusterIds) {
      const members = clustered.filter((w) => w.clusterId === id);
      console.log(`  Cluster ${id} — ${members.length} wallets`);
      for (const w of members) {
        const entries = w.tokens
          .map((t) => `${t.symbol || short(t.mint)} ${t.entryMcapUsd ? `@${fmtUsd(t.entryMcapUsd)}` : `+${t.minutesAfterLaunch}m`}`)
          .join(", ");
        console.log(`     ${w.wallet}  [${w.tokens[0].chain}] ${entries}`);
      }
    }
  }
}
