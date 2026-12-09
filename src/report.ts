// Re-print results (with cluster flags) from saved data, no API calls.
import { readFileSync, writeFileSync, existsSync } from "fs";
import { buildResults, printReport } from "./clusters.js";
import { WalletEntry } from "./types.js";

const APPEARANCES_FILE = "./wallet-appearances.json";
if (!existsSync(APPEARANCES_FILE)) {
  console.error(`No ${APPEARANCES_FILE} yet — run a batch first.`);
  process.exit(1);
}
const all = JSON.parse(readFileSync(APPEARANCES_FILE, "utf-8")) as WalletEntry[];
const results = buildResults(all);
writeFileSync("./results.json", JSON.stringify(results, null, 2));
printReport(results);
console.log(`\nSaved to results.json`);
