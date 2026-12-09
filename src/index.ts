import { config as loadEnv } from "dotenv";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { EVM_CHAINS, isEvmChain } from "./chains.js";
import { getQualifiedEarlyBuyersSolana } from "./solana.js";
import { getQualifiedEarlyBuyersEvm } from "./evm.js";
import { buildResults, printReport } from "./clusters.js";
import { QualifiedBuy, WalletEntry } from "./types.js";

loadEnv();

const APPEARANCES_FILE = "./wallet-appearances.json";
const RESULTS_FILE = "./results.json";

type TokenInput = { chain: string; address: string; symbol?: string };

function loadTokens(path: string): TokenInput[] {
  if (!existsSync(path)) {
    console.error(`Missing ${path} — one line per token: CHAIN,ADDRESS,SYMBOL`);
    process.exit(1);
  }
  return readFileSync(path, "utf-8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => {
      const [chain, address, symbol] = l.split(",").map((s) => s.trim());
      return { chain: chain.toLowerCase(), address, symbol };
    });
}

function loadWalletMap(): Map<string, WalletEntry> {
  const map = new Map<string, WalletEntry>();
  if (existsSync(APPEARANCES_FILE)) {
    const saved = JSON.parse(readFileSync(APPEARANCES_FILE, "utf-8")) as WalletEntry[];
    for (const entry of saved) map.set(entry.wallet, { wallet: entry.wallet, tokens: entry.tokens });
    console.log(`Loaded ${map.size} wallets from previous batches (${APPEARANCES_FILE})`);
  }
  return map;
}

function saveProgress(walletMap: Map<string, WalletEntry>) {
  const all = [...walletMap.values()];
  writeFileSync(APPEARANCES_FILE, JSON.stringify(all, null, 2));
  writeFileSync(RESULTS_FILE, JSON.stringify(buildResults(all), null, 2));
}

async function main() {
  const tokensPath = process.argv[2] || "./tokens.txt";
  const tokens = loadTokens(tokensPath);
  console.log(`Loaded ${tokens.length} tokens from ${tokensPath}`);

  const walletMap = loadWalletMap();

  for (const { chain, address, symbol } of tokens) {
    let qualified: QualifiedBuy[] = [];

    try {
      if (chain === "solana") {
        if (!process.env.HELIUS_API_KEY) {
          console.warn(`Skipping ${symbol || address}: HELIUS_API_KEY not set`);
          continue;
        }
        qualified = await getQualifiedEarlyBuyersSolana(address, symbol);
      } else if (isEvmChain(chain)) {
        const chainConfig = EVM_CHAINS[chain];
        const needed = chainConfig.explorer.apiKeyEnv ? [chainConfig.explorer.apiKeyEnv] : [];
        const missing = needed.filter((k) => !process.env[k]);
        if (missing.length) {
          console.warn(`Skipping ${symbol || address}: ${missing.join(", ")} not set`);
          continue;
        }
        qualified = await getQualifiedEarlyBuyersEvm(chainConfig, address, symbol);
      } else {
        console.warn(
          `Unknown chain "${chain}" for ${address}, skipping. Supported: solana, ethereum, base, robinhood`
        );
        continue;
      }
    } catch (err) {
      console.warn(`  Failed on ${symbol || address} (${chain}), skipping it: ${(err as Error).message}`);
      continue;
    }

    for (const q of qualified) {
      const entry = walletMap.get(q.wallet) ?? { wallet: q.wallet, tokens: [] };
      const already = entry.tokens.some((t) => t.chain === q.chain && t.mint === q.mint);
      if (!already) entry.tokens.push(q);
      walletMap.set(q.wallet, entry);
    }

    saveProgress(walletMap);
  }

  const results = buildResults([...walletMap.values()]);
  printReport(results);
  console.log(`\nProgress saved to ${APPEARANCES_FILE} (all wallets) and ${RESULTS_FILE} (repeat wallets + cluster flags)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
