import { CONFIG } from "./config.js";
import { QualifiedBuy } from "./types.js";

const HELIUS_BASE = "https://api.helius.xyz/v0";
const MAX_PAGES_PER_TOKEN = 20;

type HeliusTx = {
  signature: string;
  timestamp: number; // unix seconds
  type: string;
  feePayer: string;
  tokenTransfers?: {
    fromUserAccount: string;
    toUserAccount: string;
    mint: string;
    tokenAmount: number;
  }[];
};

type Buy = {
  wallet: string;
  mint: string;
  timestamp: number;
  secondsAfterLaunch: number;
  signature: string;
};

async function sleep(ms: number) {
  return new Promise((res) => setTimeout(res, ms));
}

async function fetchAddressTransactions(address: string, before?: string): Promise<HeliusTx[]> {
  const apiKey = process.env.HELIUS_API_KEY;
  const url = `${HELIUS_BASE}/addresses/${address}/transactions?api-key=${apiKey}${
    before ? `&before=${before}` : ""
  }`;

  for (let attempt = 0; attempt < 3; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(CONFIG.requestTimeoutMs) });
    } catch (err) {
      if (attempt === 2) {
        console.warn(`  Helius network error for ${address}: ${(err as Error).message}`);
        return [];
      }
      await sleep(1500 * (attempt + 1));
      continue;
    }

    if (res.status === 429) {
      await sleep(1000 * (attempt + 1));
      continue;
    }
    if (!res.ok) {
      console.warn(`  Helius error ${res.status} for ${address}`);
      return [];
    }
    return (await res.json()) as HeliusTx[];
  }
  return [];
}

/** Pull a wallet/mint's full available tx history, oldest first, with a page cap. */
async function getFullHistory(address: string, maxPages: number): Promise<HeliusTx[]> {
  const all: HeliusTx[] = [];
  let before: string | undefined;

  for (let page = 0; page < maxPages; page++) {
    const batch = await fetchAddressTransactions(address, before);
    if (batch.length === 0) break;
    all.push(...batch);
    before = batch[batch.length - 1].signature;
    await sleep(CONFIG.requestDelayMs);
    if (batch.length < 100) break; // last page
  }

  return all.sort((a, b) => a.timestamp - b.timestamp); // oldest first
}

function extractBuys(txs: HeliusTx[], mint: string): Buy[] {
  const launchTimestamp = txs.length ? txs[0].timestamp : 0;
  const buys: Buy[] = [];
  const seenWallets = new Set<string>();

  for (const tx of txs) {
    if (!tx.tokenTransfers) continue;
    for (const tt of tx.tokenTransfers) {
      // Buyer = whoever paid the fee AND received the mint token.
      // Filters out pool/vault addresses that just relay tokens through.
      if (tt.mint === mint && tt.toUserAccount === tx.feePayer && tt.tokenAmount > 0) {
        if (seenWallets.has(tx.feePayer)) continue; // only first buy per wallet
        seenWallets.add(tx.feePayer);
        buys.push({
          wallet: tx.feePayer,
          mint,
          timestamp: tx.timestamp,
          secondsAfterLaunch: tx.timestamp - launchTimestamp,
          signature: tx.signature,
        });
      }
    }
  }
  return buys;
}

function filterByTiming(buys: Buy[]): Buy[] {
  const maxSec = CONFIG.maxEarlyWindowMin * 60;
  return buys.filter(
    (b) => b.secondsAfterLaunch >= CONFIG.sniperWindowSec && b.secondsAfterLaunch <= maxSec
  );
}

/** True if wallet looks freshly funded/bundled or bot-like around buyTimestamp. */
async function isLowQualityWallet(wallet: string, buyTimestamp: number): Promise<boolean> {
  const history = await getFullHistory(wallet, 3); // up to ~300 txs, enough for this check
  if (history.length === 0) return true; // no history at all = suspicious

  const earliestTx = history[0].timestamp;
  const walletAgeAtBuy = buyTimestamp - earliestTx;
  if (walletAgeAtBuy < CONFIG.minWalletAgeSec) return true; // fresh wallet = likely bundled

  const dayWindowStart = buyTimestamp - 86400;
  const txsInDay = history.filter(
    (t) => t.timestamp >= dayWindowStart && t.timestamp <= buyTimestamp
  ).length;
  if (txsInDay > CONFIG.maxTxsPerDay) return true; // bot-like frequency

  return false;
}

export async function getQualifiedEarlyBuyersSolana(
  mint: string,
  symbol?: string
): Promise<QualifiedBuy[]> {
  console.log(`\n[solana:${symbol || mint}] pulling history...`);
  const txs = await getFullHistory(mint, MAX_PAGES_PER_TOKEN);
  if (txs.length === 0) {
    console.log(`  no data returned, skipping`);
    return [];
  }

  const rawBuys = extractBuys(txs, mint);
  const timedBuys = filterByTiming(rawBuys);
  console.log(`  ${rawBuys.length} unique buyers found, ${timedBuys.length} in the early window`);

  const qualified: QualifiedBuy[] = [];

  let checked = 0;
  for (const buy of timedBuys) {
    if (++checked % 25 === 0) console.log(`  checked ${checked}/${timedBuys.length} wallets...`);
    const lowQuality = await isLowQualityWallet(buy.wallet, buy.timestamp);
    await sleep(CONFIG.requestDelayMs);
    if (!lowQuality) {
      qualified.push({
        wallet: buy.wallet,
        chain: "solana",
        mint,
        symbol,
        minutesAfterLaunch: Math.round(buy.secondsAfterLaunch / 60),
        secondsAfterLaunch: buy.secondsAfterLaunch,
        signature: buy.signature,
      });
    }
  }

  console.log(`  ${qualified.length} passed wallet-quality checks (not fresh/bundled/bot)`);
  return qualified;
}
