import { CONFIG } from "./config.js";
import { EvmChainConfig } from "./chains.js";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { isContractGoldRush, walletVerdictGoldRush, goldrushAvailable } from "./goldrush.js";
import { hasRpc, getCodeMany, blockAtTimeRpc, evmRpcBatch, nodeKeepsHistory, noteHistoryError, noteHistoryOk } from "./rpc.js";
import { QualifiedBuy } from "./types.js";
import { sleep, mapWithConcurrency } from "./util.js";

const MAX_PAGES_PER_TOKEN = 10;
const ZERO = "0x0000000000000000000000000000000000000000";

export type EvmTransfer = {
  from: string;
  to: string;
  timeStamp: string;
  hash: string;
  value?: string;
  tokenDecimal?: string;
  blockNumber?: string;
  logIndex?: string;
};

// Chains whose main explorer key ran out of credits this run — they use their free fallback instead
const outOfCredits = new Set<string>();
export const activeExplorer = (chain: EvmChainConfig) => (outOfCredits.has(chain.key) && chain.fallbackExplorer ? chain.fallbackExplorer : chain.explorer);

export async function explorerApiCall(chain: EvmChainConfig, params: Record<string, string>): Promise<any> {
  const ex = activeExplorer(chain);
  const qs = new URLSearchParams(params);
  if (ex.apiKeyEnv) qs.set("apikey", process.env[ex.apiKeyEnv] || "");
  if (ex.chainIdParam) qs.set(ex.chainIdParam, String(ex.chainId));
  const url = `${ex.apiBase}?${qs.toString()}`;

  for (let attempt = 0; attempt < 3; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(CONFIG.requestTimeoutMs) });
    } catch (err) {
      if (attempt === 2) {
        console.warn(`  ${chain.label} (${ex.name}) network error: ${(err as Error).message}`);
        return null;
      }
      await sleep(1500 * (attempt + 1));
      continue;
    }

    if (res.status === 429) {
      await sleep(1500 * (attempt + 1));
      continue;
    }
    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      // Paid key out of credits: switch to the chain's free explorer for the rest of the run
      if ((res.status === 402 || /out of credits/i.test(bodyText)) && chain.fallbackExplorer && !outOfCredits.has(chain.key)) {
        outOfCredits.add(chain.key);
        console.log(`  ${chain.label}: ${ex.name} key is out of credits — switching to ${chain.fallbackExplorer.name}`);
        return explorerApiCall(chain, params);
      }
      if (attempt < 2) {
        await sleep(1000 * (attempt + 1));
        continue;
      }
      console.warn(`  ${chain.label} (${ex.name}) API error ${res.status}: ${bodyText.slice(0, 200)}`);
      return null;
    }

    const data = await res.json().catch(() => null);
    if (data?.status === "0" && String(data.result || "").toLowerCase().includes("rate limit")) {
      await sleep(1500 * (attempt + 1));
      continue;
    }
    return data;
  }
  return null;
}

export async function getTokenTransfers(
  chain: EvmChainConfig,
  contract: string,
  untilTs?: number,
  blocks?: { start: number; end: number }
): Promise<EvmTransfer[]> {
  const all: EvmTransfer[] = [];
  for (let page = 1; page <= MAX_PAGES_PER_TOKEN; page++) {
    const params: Record<string, string> = {
      module: "account",
      action: "tokentx",
      contractaddress: contract,
      sort: "asc",
      page: String(page),
      offset: "1000",
    };
    if (blocks) {
      params.startblock = String(blocks.start);
      params.endblock = String(blocks.end);
    }
    const data = await explorerApiCall(chain, params);
    await sleep(CONFIG.requestDelayMs);

    if (data?.status === "0" && typeof data.result === "string") {
      const reason = `${data.message || ""} ${data.result}`.trim();
      if (!/no (transactions|records|token transfers) found/i.test(reason)) {
        console.warn(`  ${chain.label} (${chain.explorer.name}) says: ${reason.slice(0, 200)}`);
      }
      break;
    }

    const batch: EvmTransfer[] = Array.isArray(data?.result) ? data.result : [];
    if (batch.length === 0) break;
    all.push(...batch);
    if (batch.length < 1000) break;
    if (untilTs && Number(batch[batch.length - 1].timeStamp) > untilTs) break;
  }
  return all;
}

/** Block number at (or just before) a unix time. Explorer lookup first, then the free public node. */
const blockAtTimeCache = new Map<string, number | null>();
export async function blockAtTime(chain: EvmChainConfig, ts: number): Promise<number | null> {
  const ck = `${chain.key}:${ts}`;
  const hit = blockAtTimeCache.get(ck);
  if (hit !== undefined && hit !== null) return hit;
  const data = await explorerApiCall(chain, { module: "block", action: "getblocknobytime", timestamp: String(ts), closest: "before" });
  await sleep(CONFIG.requestDelayMs);
  const direct = Number(typeof data?.result === "object" ? data?.result?.blockNumber : data?.result);
  let out: number | null = Number.isFinite(direct) && direct > 0 ? direct : null;
  if (out === null) out = await blockAtTimeRpc(chain.key, ts);
  if (out !== null) blockAtTimeCache.set(ck, out);
  return out;
}

/** Explorer eth_getCode. true = contract, false = wallet, null = couldn't tell. */
async function isContractExplorer(chain: EvmChainConfig, address: string): Promise<boolean | null> {
  const data = await explorerApiCall(chain, { module: "proxy", action: "eth_getCode", address, tag: "latest" });
  await sleep(CONFIG.requestDelayMs);
  if (typeof data?.result !== "string") return null;
  const code = data.result.toLowerCase();
  if (code === "0x" || code === "0x0") return false;
  if (code.startsWith("0xef0100")) return false; // EIP-7702 delegated wallet = still a person
  return true;
}

const contractCache = new Map<string, boolean>();
let contractCacheFile: string | null = null;

/** Keep contract/wallet answers on disk between runs (they never change). */
export function useContractCacheFile(file: string) {
  contractCacheFile = file;
  if (existsSync(file)) {
    try {
      const saved = JSON.parse(readFileSync(file, "utf-8")) as Record<string, boolean>;
      for (const [k, v] of Object.entries(saved)) if (typeof v === "boolean") contractCache.set(k, v);
    } catch {}
  }
}
export function saveContractCache() {
  if (contractCacheFile) writeFileSync(contractCacheFile, JSON.stringify(Object.fromEntries(contractCache)));
}

/** true = contract, false = wallet, null = couldn't tell. Free public node first, then GoldRush, then the explorer. */
export async function isContractAddress(chain: EvmChainConfig, address: string): Promise<boolean | null> {
  return (await contractFlagsMany(chain, [address])).get(address.toLowerCase()) ?? null;
}

/** Contract check for many addresses at once (batched on the free node). Keys are lowercased. */
export async function contractFlagsMany(chain: EvmChainConfig, addresses: string[]): Promise<Map<string, boolean | null>> {
  const out = new Map<string, boolean | null>();
  const todo: string[] = [];
  for (const raw of addresses) {
    const a = raw.toLowerCase();
    const hit = contractCache.get(`${chain.key}:${a}`);
    if (hit !== undefined) out.set(a, hit);
    else if (!todo.includes(a)) todo.push(a);
  }
  if (todo.length && hasRpc(chain.key)) {
    const res = await getCodeMany(chain.key, todo);
    for (const [a, v] of res) if (v !== null) out.set(a, v);
  }
  const left = todo.filter((a) => !out.has(a));
  const concurrency = CONFIG.goldrushConcurrency;
  await mapWithConcurrency(left, concurrency, async (a) => {
    let v: boolean | null = null;
    if (chain.goldrushChainName && goldrushAvailable()) v = await isContractGoldRush(chain.goldrushChainName, a);
    if (v === null && chain.checkContracts) v = await isContractExplorer(chain, a);
    out.set(a, v);
  });
  for (const a of todo) {
    const v = out.get(a);
    if (v !== undefined && v !== null) contractCache.set(`${chain.key}:${a}`, v);
    if (!out.has(a)) out.set(a, null);
  }
  saveContractCache();
  return out;
}

/**
 * Which busy addresses are pools / routers / launchpads (the "venues" that buys come from and sells go to).
 * Contracts count; wallets don't. If the contract check can't answer, guess from behaviour:
 * a venue both sends the coin to many wallets and receives it from many.
 */
export async function classifyVenues(
  chain: EvmChainConfig,
  candidates: string[],
  recipientsOf: (a: string) => number,
  inboundOf: (a: string) => number
): Promise<{ venues: Set<string>; contracts: number; wallets: number; guessed: number }> {
  const flags = await contractFlagsMany(chain, candidates);
  const venues = new Set<string>();
  let contracts = 0, wallets = 0, guessed = 0;
  const min = CONFIG.venueGuessMinCounterparties;
  for (const a of candidates) {
    const f = flags.get(a.toLowerCase()) ?? null;
    if (f === true) {
      contracts++;
      venues.add(a);
    } else if (f === false) wallets++;
    else {
      guessed++;
      if (recipientsOf(a) >= min && inboundOf(a) >= min) venues.add(a);
    }
  }
  return { venues, contracts, wallets, guessed };
}

/**
 * A real buy = tokens sent FROM a pool/router/launchpad contract TO a non-contract.
 * Wallet-to-wallet sends (team distributions, transfers) and mints don't count.
 */
export function pickBuys(transfers: EvmTransfer[], contractSenders: Set<string>): EvmTransfer[] {
  return transfers.filter((t) => {
    const from = t.from?.toLowerCase();
    const to = t.to?.toLowerCase();
    if (!from || !to || from === ZERO || to === ZERO) return false;
    return contractSenders.has(from) && !contractSenders.has(to);
  });
}

// Explorer wallet checks: stop trying after several failures in a row with no success (saves a slow grind)
const explorerFails: Record<string, { fails: number; worked: boolean; off: boolean }> = {};
function explorerChecksOn(chain: EvmChainConfig) {
  return !(explorerFails[chain.key]?.off);
}
function explorerResult(chain: EvmChainConfig, ok: boolean) {
  const s = (explorerFails[chain.key] ??= { fails: 0, worked: false, off: false });
  if (ok) {
    s.fails = 0;
    s.worked = true;
  } else if (++s.fails >= 5 && !s.off) {
    s.off = true;
    console.log(`  note: ${chain.label} explorer failed 5 wallet-history lookups in a row — skipping it for the rest of this run`);
  }
}

/**
 * Earliest record of one kind for an address: txlist (its own transactions), tokentx (token transfers in/out),
 * txlistinternal (ETH moved to it by contracts, e.g. bridges). ok:false = lookup failed; ts:null = none.
 */
async function getFirstTimestamp(
  chain: EvmChainConfig,
  address: string,
  action: "txlist" | "tokentx" | "txlistinternal"
): Promise<{ ok: false } | { ok: true; ts: number | null }> {
  const data = await explorerApiCall(chain, { module: "account", action, address, sort: "asc", page: "1", offset: "1" });
  await sleep(CONFIG.requestDelayMs);
  const result = data?.result;
  if (!Array.isArray(result)) {
    const msg = `${data?.message ?? ""} ${typeof result === "string" ? result : ""}`;
    if (data?.status === "0" && /no (transactions|token transfers|internal transactions|records) found/i.test(msg)) return { ok: true, ts: null };
    return { ok: false };
  }
  if (result.length === 0) return { ok: true, ts: null };
  const ts = Number(result[0].timeStamp);
  return Number.isFinite(ts) && ts > 0 ? { ok: true, ts } : { ok: true, ts: null };
}

/** Transactions in the window before windowEnd, or null if the lookup failed. */
async function getTxCountInWindow(
  chain: EvmChainConfig,
  address: string,
  windowEnd: number,
  windowSec: number
): Promise<number | null> {
  const data = await explorerApiCall(chain, {
    module: "account",
    action: "txlist",
    address,
    sort: "desc",
    page: "1",
    offset: "1000",
  });
  await sleep(CONFIG.requestDelayMs);
  const result = data?.result;
  if (!Array.isArray(result)) return null;
  const windowStart = windowEnd - windowSec;
  return result.filter(
    (t: any) => Number(t.timeStamp) >= windowStart && Number(t.timeStamp) <= windowEnd
  ).length;
}

export type EvmVerdict = { low: boolean | null; reason: string };

export const FRESH_NO_ACTIVITY = "fresh (no activity found)";
export const FRESH_JUST_BEFORE = "fresh (first activity <10 min before the buy)";

/**
 * Wallet age = earliest of its own transactions, token transfers and internal ETH transfers.
 * Some wallets (gas-sponsored / relayed) never send transactions themselves, so the plain tx list
 * alone can look empty even for an active trader.
 */
async function walletVerdictExplorer(chain: EvmChainConfig, wallet: string, buyTimestamp: number): Promise<EvmVerdict> {
  let first: number | null = null;
  let answered = 0;
  for (const action of ["txlist", "tokentx", "txlistinternal"] as const) {
    const r = await getFirstTimestamp(chain, wallet, action);
    if (!r.ok) continue;
    answered++;
    if (r.ts !== null) first = first === null ? r.ts : Math.min(first, r.ts);
    if (first !== null && buyTimestamp - first >= CONFIG.minWalletAgeSec) break; // old enough — no need to look further
  }
  explorerResult(chain, answered > 0);
  const oldEnough = first !== null && buyTimestamp - first >= CONFIG.minWalletAgeSec;
  // Only call a wallet fresh when every source answered — a missing source could hold older activity
  if (!oldEnough && answered < 3) return { low: null, reason: "not checked" };
  if (first === null) return { low: true, reason: FRESH_NO_ACTIVITY };
  if (!oldEnough) return { low: true, reason: FRESH_JUST_BEFORE };
  const txsInDay = await getTxCountInWindow(chain, wallet, buyTimestamp, 86400);
  if (txsInDay !== null && txsInDay > CONFIG.maxTxsPerDay) return { low: true, reason: `bot (${txsInDay} tx in 24h)` };
  return { low: false, reason: "ok" };
}

/**
 * From the free node: tx count (nonce) and ETH balance at blocks around the buy.
 *  fresh = no transactions AND no ETH 10 min before the buy
 *  bot   = more than maxTxsPerDay transactions in the 24h before the buy, or that pace since
 * Needs a node that keeps old state; detected automatically.
 */
async function walletVerdictNode(chain: EvmChainConfig, wallet: string, buyTimestamp: number): Promise<EvmVerdict> {
  const unknown: EvmVerdict = { low: null, reason: "not checked" };
  const round = (t: number) => t - (t % 60);
  const bAge = await blockAtTime(chain, round(buyTimestamp - CONFIG.minWalletAgeSec));
  const bDay = await blockAtTime(chain, round(buyTimestamp - 86400));
  const bBuy = await blockAtTime(chain, round(buyTimestamp));
  if (bAge === null || bDay === null || bBuy === null) return unknown;
  const hex = (n: number) => "0x" + n.toString(16);
  const res = await evmRpcBatch(chain.key, [
    { method: "eth_getTransactionCount", params: [wallet, hex(bAge)] },
    { method: "eth_getBalance", params: [wallet, hex(bAge)] },
    { method: "eth_getTransactionCount", params: [wallet, hex(bDay)] },
    { method: "eth_getTransactionCount", params: [wallet, hex(bBuy)] },
    { method: "eth_getTransactionCount", params: [wallet, "latest"] },
  ]);
  for (const r of res) if (!r.ok) noteHistoryError(chain.key, r.error);
  if (res.some((r) => !r.ok)) return unknown;
  noteHistoryOk(chain.key);
  const [nAge, balAge, nDay, nBuy, nNow] = res.map((r) => BigInt((r as any).result ?? "0x0"));
  if (nAge === 0n && balAge === 0n) return { low: true, reason: "fresh (no activity 10 min before the buy)" };
  const inDay = Number(nBuy - nDay);
  if (inDay > CONFIG.maxTxsPerDay) return { low: true, reason: `bot (${inDay} tx in the 24h before the buy)` };
  const daysSince = Math.max(1, (Date.now() / 1000 - buyTimestamp) / 86400);
  const pace = Math.round(Number(nNow - nBuy) / daysSince);
  if (pace > CONFIG.maxTxsPerDay) return { low: true, reason: `bot (~${pace} tx/day since the buy)` };
  return { low: false, reason: "ok" };
}

/**
 * Fresh / bot check for one EVM wallet: GoldRush while it has credits, then the free node, then the explorer.
 * low: true = drop, false = clean, null = nothing could answer (keep the wallet, mark it unverified).
 */
export async function walletVerdictEvm(chain: EvmChainConfig, wallet: string, buyTimestamp: number): Promise<EvmVerdict> {
  if (chain.goldrushChainName && goldrushAvailable()) {
    const v = await walletVerdictGoldRush(chain.goldrushChainName, wallet, buyTimestamp);
    if (v.low !== null) return v;
  }
  if (hasRpc(chain.key) && nodeKeepsHistory(chain.key) !== false) {
    const v = await walletVerdictNode(chain, wallet, buyTimestamp);
    if (v.low !== null) return v;
  }
  if (explorerChecksOn(chain)) {
    const v = await walletVerdictExplorer(chain, wallet, buyTimestamp);
    if (v.low !== null) return v;
  }
  return { low: null, reason: "not checked (no data source answered)" };
}

/**
 * Time of the wallet's latest activity: its own latest transaction, or its latest coin transfer in or out.
 * number = found; null = explorer answered but nothing sent by this wallet; undefined = lookup failed.
 */
export async function lastActivityEvm(chain: EvmChainConfig, wallet: string): Promise<number | null | undefined> {
  if (!explorerChecksOn(chain)) return undefined;
  const w = wallet.toLowerCase();
  let best: number | null = null;
  let answered = false;
  for (const action of ["txlist", "tokentx"] as const) {
    const data = await explorerApiCall(chain, { module: "account", action, address: wallet, sort: "desc", page: "1", offset: "20" });
    await sleep(CONFIG.requestDelayMs);
    const result = data?.result;
    if (Array.isArray(result)) {
      answered = true;
      // txlist: transactions this wallet sent. tokentx: any coin moving in or out (a buy lands as an
      // incoming transfer, and relayed wallets never send transactions themselves)
      const hit = action === "txlist" ? result.find((t: any) => String(t?.from ?? "").toLowerCase() === w) : result[0];
      const ts = Number(hit?.timeStamp) || 0;
      if (ts > 0) best = Math.max(best ?? 0, ts);
    } else if (data?.status === "0" && /no (transactions|token transfers|records) found/i.test(`${data?.message ?? ""} ${data?.result ?? ""}`)) {
      answered = true;
    }
  }
  explorerResult(chain, answered);
  return answered ? best : undefined;
}

/** Kept for older callers: true only when a check positively says fresh/bot. */
export async function isLowQualityWalletExplorer(chain: EvmChainConfig, wallet: string, buyTimestamp: number): Promise<boolean> {
  return (await walletVerdictExplorer(chain, wallet, buyTimestamp)).low === true;
}

/** Real buys only: tokens sent from a pool/router/launchpad contract to a wallet. */
export async function findBuys(chain: EvmChainConfig, transfers: EvmTransfer[]): Promise<EvmTransfer[]> {
  const fromCounts = new Map<string, number>();
  const recipients = new Map<string, Set<string>>();
  const inbound = new Map<string, Set<string>>();
  for (const t of transfers) {
    const f = t.from?.toLowerCase();
    const to = t.to?.toLowerCase();
    if (!f || !to || f === ZERO) continue;
    fromCounts.set(f, (fromCounts.get(f) ?? 0) + 1);
    const r = recipients.get(f) ?? new Set<string>();
    if (r.size < 200) r.add(to);
    recipients.set(f, r);
    const i = inbound.get(to) ?? new Set<string>();
    if (i.size < 200) i.add(f);
    inbound.set(to, i);
  }
  const frequentFroms = [...fromCounts.entries()]
    .filter(([, n]) => n >= CONFIG.minFromCountForContractCheck)
    .map(([f]) => f);

  console.log(`  checking ${frequentFroms.length} frequent senders for pools/routers/launchpads...`);
  const { venues: contractSenders, contracts, guessed } = await classifyVenues(
    chain,
    frequentFroms,
    (a) => recipients.get(a)?.size ?? 0,
    (a) => inbound.get(a)?.size ?? 0
  );
  console.log(`  ${contracts} of them are contracts${guessed ? ` (${guessed} couldn't be checked — judged by behaviour)` : ""}`);

  // Distributors (airdrop / multisend contracts) send to many wallets but take almost nothing back in.
  // Real pools and routers also receive the coin from sellers.
  const sentToWallets = new Map<string, Set<string>>();
  const inboundFromWallets = new Map<string, Set<string>>();
  for (const t of transfers) {
    const from = t.from?.toLowerCase();
    const to = t.to?.toLowerCase();
    if (!from || !to) continue;
    if (contractSenders.has(from) && !contractSenders.has(to)) {
      if (!sentToWallets.has(from)) sentToWallets.set(from, new Set());
      sentToWallets.get(from)!.add(to);
    }
    if (contractSenders.has(to) && !contractSenders.has(from) && from !== ZERO) {
      if (!inboundFromWallets.has(to)) inboundFromWallets.set(to, new Set());
      inboundFromWallets.get(to)!.add(from);
    }
  }
  const distributors = [...contractSenders].filter(
    (c) => (sentToWallets.get(c)?.size ?? 0) >= 100 && (inboundFromWallets.get(c)?.size ?? 0) < 3
  );
  for (const d of distributors) {
    contractSenders.delete(d);
    console.log(`  excluded ${d}: sent to ${sentToWallets.get(d)!.size} wallets but received from only ${inboundFromWallets.get(d)?.size ?? 0} — likely airdrop/distribution`);
  }
  return pickBuys(transfers, contractSenders);
}

export async function getQualifiedEarlyBuyersEvm(
  chain: EvmChainConfig,
  contract: string,
  symbol?: string
): Promise<QualifiedBuy[]> {
  const checkSource = chain.goldrushChainName && goldrushAvailable() ? "GoldRush, then free node/explorer" : `free node + ${activeExplorer(chain).name}`;
  const concurrency = CONFIG.walletCheckConcurrency;
  console.log(
    `\n[${chain.key}:${symbol || contract}] pulling transfers (${chain.explorer.name}), wallet checks (${checkSource})...`
  );
  const transfers = await getTokenTransfers(chain, contract);
  if (transfers.length === 0) {
    console.log(`  no data returned, skipping`);
    return [];
  }

  const buys = await findBuys(chain, transfers);

  if (buys.length === 0) {
    console.log(`  no buys found (nothing sent from a pool/router/launchpad), skipping`);
    return [];
  }

  // 2) Trading start = first real buy (not the mint, which can be hours or days earlier)
  const launchTimestamp = Number(buys[0].timeStamp);
  console.log(
    `  ${buys.length} buy transfers (of ${transfers.length} total); trading started ${new Date(
      launchTimestamp * 1000
    ).toISOString()}`
  );

  const maxSec = CONFIG.maxEarlyWindowMin * 60;
  const seenWallets = new Set<string>();
  const candidates: { wallet: string; timestamp: number; secondsAfterLaunch: number; signature: string }[] = [];

  for (const t of buys) {
    const wallet = t.to.toLowerCase();
    if (seenWallets.has(wallet)) continue;
    const timestamp = Number(t.timeStamp);
    const secondsAfterLaunch = timestamp - launchTimestamp;
    if (secondsAfterLaunch > maxSec) break; // buys are in time order
    seenWallets.add(wallet); // first buy only — a sniper's later buys don't sneak in
    if (secondsAfterLaunch < CONFIG.sniperWindowSec) continue;
    candidates.push({ wallet, timestamp, secondsAfterLaunch, signature: t.hash });
  }

  console.log(`  ${candidates.length} candidates in the early window (checking ${concurrency} at a time)`);

  let checked = 0;
  const results = await mapWithConcurrency(candidates, concurrency, async (c): Promise<QualifiedBuy | null> => {
    try {
      if ((await isContractAddress(chain, c.wallet)) === true) return null;

      // Only drop on a positive fresh/bot answer — a failed lookup never hides a wallet
      if ((await walletVerdictEvm(chain, c.wallet, c.timestamp)).low === true) return null;

      return {
        wallet: c.wallet,
        chain: chain.key,
        mint: contract,
        symbol,
        minutesAfterLaunch: Math.round(c.secondsAfterLaunch / 60),
        secondsAfterLaunch: c.secondsAfterLaunch,
        signature: c.signature,
      };
    } finally {
      if (++checked % 25 === 0) console.log(`  checked ${checked}/${candidates.length} wallets...`);
    }
  });

  const qualified = results.filter((r): r is QualifiedBuy => r !== null);
  console.log(`  ${qualified.length} passed wallet-quality checks (not fresh/bundled/bot)`);
  return qualified;
}
