import { CONFIG } from "./config.js";
import { sleep } from "./util.js";

// Standard Solana calls go to SOLANA_RPC_URL (e.g. Alchemy) when set, otherwise Helius
const rpcUrl = () => process.env.SOLANA_RPC_URL || `https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}`;
export const rpcLabel = () => (process.env.SOLANA_RPC_URL ? "Solana RPC" : "Helius");
const parseUrl = () => `https://api.helius.xyz/v0/transactions?api-key=${process.env.HELIUS_API_KEY}`;

export type SigInfo = { signature: string; blockTime: number | null; err: unknown; slot?: number };

// Extra gap added between standard RPC calls after the provider rate-limits us; shrinks again as calls succeed
let slowdownMs = 0;
let slowdownNoted = 0;
function rateLimitedOnce() {
  slowdownMs = Math.min(2000, Math.max(200, Math.round(slowdownMs * 1.5)));
  if (Date.now() - slowdownNoted > 120000) {
    slowdownNoted = Date.now();
    console.log(`    (${rpcLabel()} is rate-limiting — slowing down for a bit)`);
  }
}
function succeededOnce() {
  slowdownMs = slowdownMs > 0 ? Math.max(0, Math.floor(slowdownMs * 0.9) - 5) : 0;
}

async function postJson(url: string, body: unknown, label: string, maxAttempts = 6): Promise<any> {
  let rateLimited = 0;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(CONFIG.requestTimeoutMs),
      });
    } catch (err) {
      // dropped connections usually mean we're pushing too hard — back off and try again
      if (attempt >= Math.min(maxAttempts, 4) - 1) {
        console.warn(`  ${label} network error: ${(err as Error).message}`);
        return null;
      }
      rateLimitedOnce();
      await sleep(Math.min(30000, 2000 * 2 ** attempt) * CONFIG.solanaRetryScale);
      continue;
    }
    if (res.status === 429) {
      rateLimited++;
      rateLimitedOnce();
      await sleep(Math.min(32000, 2000 * 2 ** attempt) * CONFIG.solanaRetryScale); // 2s, 4s, 8s, 16s, 32s
      continue;
    }
    if (!res.ok) {
      if (attempt < 2) {
        await sleep(1000 * (attempt + 1));
        continue;
      }
      const text = await res.text().catch(() => "");
      console.warn(`  ${label} error ${res.status}: ${text.slice(0, 200)}`);
      return null;
    }
    succeededOnce();
    return res.json().catch(() => null);
  }
  if (rateLimited) console.warn(`  ${label}: still rate-limited after ${rateLimited} retries — will retry next run`);
  return null;
}

// ---- standard RPC spread over every endpoint you give it ----
// SOLANA_RPC_URL, SOLANA_RPC_URL_2, SOLANA_RPC_URL_3 ... (or several comma-separated in SOLANA_RPC_URL), plus
// Helius RPC when HELIUS_API_KEY is set. Requests take turns; an endpoint that rate-limits rests briefly
// while the others carry on.
type Endpoint = { url: string; name: string; restUntil: number; strikes: number; used: number; note?: string };
let endpointList: Endpoint[] | null = null;
function endpoints(): Endpoint[] {
  if (endpointList) return endpointList;
  const urls: string[] = [];
  const source: string[] = []; // which .env line each URL came from
  const add = (v: string | undefined, from: string) => {
    for (const u of (v ?? "").split(",").map((x) => x.trim()).filter(Boolean))
      if (!urls.includes(u)) {
        urls.push(u);
        source.push(from);
      }
  };
  add(process.env.SOLANA_RPC_URL, "SOLANA_RPC_URL");
  for (let i = 2; i <= 9; i++) add(process.env[`SOLANA_RPC_URL_${i}`], `SOLANA_RPC_URL_${i}`);
  if (process.env.HELIUS_API_KEY) add(`https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}`, "HELIUS_API_KEY");
  const nameOf = (u: string) => {
    try {
      const host = new URL(u).hostname.replace(/^www\./, "");
      return host.includes("helius") ? "Helius" : host.split(".").slice(-2, -1)[0] || host;
    } catch {
      return "RPC";
    }
  };
  const names = urls.map(nameOf);
  // Same provider twice (e.g. two Alchemy keys): say which .env line, so a dead key is easy to find
  endpointList = urls.map((url, i) => ({
    url,
    name: names.filter((n) => n === names[i]).length > 1 ? `${names[i]} (${source[i]})` : names[i],
    restUntil: 0,
    strikes: 0,
    used: 0,
  }));
  if (endpointList.length > 1) console.log(`    Solana RPC: sharing requests across ${endpointList.map((e) => e.name).join(", ")}`);
  return endpointList;
}
/** How many endpoints can take a request right now (used to space requests out). */
export function readyEndpoints(): number {
  const now = Date.now();
  return Math.max(1, endpoints().filter((e) => e.restUntil <= now).length);
}
/** Requests answered per endpoint this run, e.g. "drpc 812, alchemy 401" */
export function endpointUsage(): string {
  return endpoints().map((e) => `${e.name} ${e.used}${e.note ? ` (${e.note})` : ""}`).join(", ");
}
const RATE_LIMIT_MSG = /rate limit|too many requests|max usage|credits|exceeded|capacity/i;
/** Monthly allowance used up (Alchemy: "Monthly capacity limit exceeded"; Helius: "max usage reached") */
const OUT_OF_CREDITS = /monthly|capacity limit|credits|max usage|quota/i;
function benchForHour(ep: Endpoint, why: string) {
  ep.restUntil = Date.now() + 3600 * 1000;
  if (ep.note !== why) console.log(`    ${ep.name} ${why} — not using it for an hour`);
  ep.note = why;
}
let turn = 0;

/**
 * One JSON-RPC request (single or batch). Starts at the next endpoint in turn; on a rate limit or dropped
 * connection that endpoint rests (longer each time) and the next one is tried at once. Backs off only when
 * every endpoint is busy. null = nothing answered.
 */
async function postRpc(body: unknown, label: string, maxRounds = 6): Promise<any> {
  const eps = endpoints();
  let limited = 0, dropped = 0;
  const rest = (ep: Endpoint) => {
    ep.strikes++;
    ep.restUntil = Date.now() + Math.min(30000, 500 * 2 ** Math.min(ep.strikes, 6)) * CONFIG.solanaRetryScale;
  };
  for (let round = 0; round < maxRounds; round++) {
    const start = turn++ % eps.length;
    let tried = 0;
    for (let k = 0; k < eps.length; k++) {
      const i = (start + k) % eps.length;
      const ep = eps[i];
      if (ep.restUntil > Date.now()) continue;
      tried++;
      let res: Response;
      try {
        res = await fetch(ep.url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(CONFIG.requestTimeoutMs),
        });
      } catch {
        dropped++;
        rest(ep);
        continue;
      }
      if (res.status === 429) {
        limited++;
        rest(ep);
        const text = await res.text().catch(() => "");
        if (OUT_OF_CREDITS.test(text)) benchForHour(ep, "out of monthly credits");
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        benchForHour(ep, `refused, ${res.status}`);
        continue;
      }
      if (!res.ok) {
        rest(ep);
        continue;
      }
      const json = await res.json().catch(() => null);
      if (json === null) {
        rest(ep);
        continue;
      }
      const errMsg = String(json?.error?.message ?? "");
      // batch refused: the main endpoint's answer goes back (callers then switch to one-by-one); others are skipped
      if (Array.isArray(body) && !Array.isArray(json) && !RATE_LIMIT_MSG.test(errMsg)) {
        if (i === 0) return json;
        continue;
      }
      if (json?.error && RATE_LIMIT_MSG.test(errMsg)) {
        limited++;
        rest(ep);
        if (OUT_OF_CREDITS.test(errMsg)) benchForHour(ep, "out of monthly credits");
        continue;
      }
      ep.strikes = 0;
      ep.used++;
      succeededOnce();
      return json;
    }
    // every endpoint is busy or resting: slow down overall and wait for the first one to be free
    rateLimitedOnce();
    const soonest = Math.min(...eps.map((e) => e.restUntil)) - Date.now();
    await sleep(Math.max(tried ? 0 : soonest, Math.min(32000, 1000 * 2 ** round)) * CONFIG.solanaRetryScale);
  }
  console.warn(`  ${label}: no answer after retries (${limited} rate-limited, ${dropped} dropped) — will retry later`);
  return null;
}

// If Helius parsing keeps failing (e.g. credits used up), stop trying for the rest of the run
let heliusParseDown = false;
let heliusParseFails = 0;
export const heliusParseAvailable = () => !heliusParseDown && !!process.env.HELIUS_API_KEY;

// Parse calls go out one at a time, spaced out, no matter how many wallets run in parallel
let parseQueue: Promise<unknown> = Promise.resolve();
let lastParse = 0;
function throttledParse(body: unknown): Promise<any> {
  const run = parseQueue.then(async () => {
    const wait = lastParse + CONFIG.heliusParseIntervalMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastParse = Date.now();
    return postJson(parseUrl(), body, "Helius parse", 3); // fail fast — collection falls back to the standard RPC
  });
  parseQueue = run.catch(() => undefined);
  return run;
}

// All standard Solana RPC calls share one pace, however many wallets run in parallel
let rpcQueue: Promise<unknown> = Promise.resolve();
let lastRpc = 0;
function paced<T>(fn: () => Promise<T>): Promise<T> {
  const run = rpcQueue.then(async () => {
    // spacing shrinks with every extra endpoint that's ready to take requests
    const wait = lastRpc + CONFIG.solanaRpcIntervalMs / readyEndpoints() + slowdownMs * CONFIG.solanaRetryScale - Date.now();
    if (wait > 0) await sleep(wait);
    lastRpc = Date.now();
  });
  rpcQueue = run.catch(() => undefined);
  return run.then(fn);
}

/** Raw call: failed = request or RPC error; otherwise result (which may legitimately be null). */
export async function rpcCallDetailed(method: string, params: unknown): Promise<{ failed: boolean; result: any; error?: string }> {
  const json = await paced(() => postRpc({ jsonrpc: "2.0", id: 1, method, params }, `${rpcLabel()} ${method}`));
  if (!json) return { failed: true, result: null, error: "no response" };
  if (json.error) return { failed: true, result: null, error: String(json.error?.message ?? JSON.stringify(json.error)).slice(0, 160) };
  return { failed: false, result: json.result ?? null };
}

// Highest Solana transaction version we ask providers to return. Starts at 0 and steps up
// automatically when a provider says "Transaction version (N) is not supported".
let txVersion = 0;
async function callWithTxVersion(method: string, makeParams: (v: number) => unknown) {
  for (let i = 0; i < 4; i++) {
    const r = await rpcCallDetailed(method, makeParams(txVersion));
    const m = r.failed && r.error ? /Transaction version \((\d+)\)/i.exec(r.error) : null;
    if (m && Number(m[1]) > txVersion) {
      txVersion = Number(m[1]);
      continue;
    }
    return r;
  }
  return rpcCallDetailed(method, makeParams(txVersion));
}

export async function rpcCall(method: string, params: unknown): Promise<any> {
  const r = await rpcCallDetailed(method, params);
  return r.failed ? null : r.result;
}

/** First non-skipped slot at or after `slot` with its block time. */
async function blockTimeFrom(slot: number): Promise<{ slot: number; time: number } | null> {
  for (let k = 0; k < 12; k++) {
    const t = await rpcCall("getBlockTime", [slot + k]);
    if (typeof t === "number") return { slot: slot + k, time: t };
  }
  return null;
}

/** Slot whose block time is within ~30s of ts (Solana slots are ~0.4s). */
async function findSlotNear(ts: number): Promise<number | null> {
  const cur = await rpcCall("getSlot", [{ commitment: "finalized" }]);
  if (typeof cur !== "number") return null;
  const curTime = (await blockTimeFrom(cur))?.time ?? Math.floor(Date.now() / 1000);
  let s = Math.floor(cur - (curTime - ts) / 0.4);
  for (let i = 0; i < 10; i++) {
    const bt = await blockTimeFrom(s);
    if (!bt) return null;
    const diff = ts - bt.time;
    if (Math.abs(diff) <= 30) return bt.slot;
    s = bt.slot + Math.round(diff / 0.4);
  }
  return s;
}

/** A transaction signature from a block at/just after ts — tried a few times, since rate limits make it flaky. */
async function anchorSignatureAt(ts: number): Promise<string | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const a = await anchorOnce(ts);
    if (a) return a;
    await sleep([5000, 15000, 30000][attempt] * CONFIG.solanaRetryScale);
  }
  return null;
}

async function anchorOnce(ts: number): Promise<string | null> {
  const slot = await findSlotNear(ts + 45);
  if (slot === null) return null;
  for (let k = 0; k < 12; k++) {
    const r = await callWithTxVersion("getBlock", (v) => [
      slot + k,
      { transactionDetails: "signatures", rewards: false, maxSupportedTransactionVersion: v, commitment: "finalized" },
    ]);
    const blk = r.failed ? null : r.result;
    const sigs: string[] = blk?.signatures ?? [];
    if (sigs.length) return sigs[sigs.length - 1];
  }
  return null;
}

export async function getSignatures(address: string, before?: string, limit = 1000): Promise<SigInfo[] | null> {
  const opts: Record<string, unknown> = { limit };
  if (before) opts.before = before;
  const json = await paced(() =>
    postRpc({ jsonrpc: "2.0", id: 1, method: "getSignaturesForAddress", params: [address, opts] }, `${rpcLabel()} getSignaturesForAddress`)
  );
  return Array.isArray(json?.result) ? json.result : null;
}

async function walkBack(
  address: string,
  stopAt: number,
  before: string | undefined
): Promise<{ sigs: SigInfo[]; complete: boolean; pages: number; failed?: boolean }> {
  const out: SigInfo[] = [];
  for (let page = 0; page < CONFIG.solanaMaxSigPages; page++) {
    const batch = await getSignatures(address, before);
    if (batch === null) return { sigs: out, complete: false, pages: page, failed: true }; // lookup failed — not "nothing there"
    if (batch.length === 0) return { sigs: out, complete: true, pages: page };
    for (const s of batch) if (s.blockTime && s.blockTime >= stopAt) out.push(s);
    const last = batch[batch.length - 1];
    if (batch.length < 1000 || (last.blockTime && last.blockTime < stopAt)) return { sigs: out, complete: true, pages: page + 1 };
    before = last.signature;
    if (page > 0 && page % 20 === 0) console.log(`      walked ${(page + 1) * 1000} transactions back...`);
  }
  return { sigs: out, complete: false, pages: CONFIG.solanaMaxSigPages };
}

/**
 * Signatures for `address` with blockTime in [start, end]. Jumps straight to `end` using a block anchor,
 * so busy pools don't have to be walked from today. Walks from today only for recent windows — for an old
 * window that would mean walking through everything since, so a failed jump is reported instead.
 * failed = lookups didn't answer (try again later).
 */
export async function getSignaturesInRange(
  address: string,
  start: number,
  end: number
): Promise<{ sigs: SigInfo[]; complete: boolean; anchored: boolean; failed?: boolean }> {
  const within = (r: { sigs: SigInfo[] }) => r.sigs.filter((x) => (x.blockTime ?? 0) <= end);
  const anchor = await anchorSignatureAt(end);
  if (anchor) {
    const r = await walkBack(address, start, anchor);
    return { sigs: within(r), complete: r.complete, anchored: true, failed: r.failed };
  }
  if (Date.now() / 1000 - end > 2 * 86400) return { sigs: [], complete: false, anchored: false, failed: true };
  const r = await walkBack(address, start, undefined);
  return { sigs: within(r), complete: r.complete, anchored: false, failed: r.failed };
}

/**
 * Parse signatures with Helius enhanced API, 100 per call.
 * Returns null when Helius is unavailable (so callers can fall back) or, in strict mode, if any batch fails.
 */
export async function parseTransactions(signatures: string[], strict = false): Promise<any[] | null> {
  if (!heliusParseAvailable()) return null;
  const out: any[] = [];
  let failed = 0;
  for (let i = 0; i < signatures.length; i += 100) {
    if (heliusParseDown) return null;
    const chunk = signatures.slice(i, i + 100);
    const json = await throttledParse({ transactions: chunk });
    if (Array.isArray(json)) {
      out.push(...json);
      heliusParseFails = 0;
    } else {
      failed++;
      if (++heliusParseFails >= 1) {
        heliusParseDown = true;
        console.log(`    Helius parsing unavailable — switching to ${rpcLabel()} for the rest of this run`);
        return null;
      }
    }
    if (i > 0 && i % 2000 === 0) console.log(`    parsed ${i}/${signatures.length}...`);
  }
  if (failed && (strict || out.length === 0)) return null;
  if (failed) console.log(`    warning: ${failed} parse batch(es) failed — some buys may be missing`);
  return out;
}

export type Verdict = { low: boolean; reason: string };

/**
 * Wallet quality from its history before the buy. Fresh = no activity more than minWalletAgeSec before the buy;
 * bot = more than maxTxsPerDay in the 24h before the buy. null = couldn't check (retried next run).
 */
export async function solanaWalletVerdict(wallet: string, buySignature: string, buyTs: number): Promise<Verdict | null> {
  let older = await getSignatures(wallet, buySignature);
  if (older === null) return null;

  if (older.length === 0) {
    // Some providers return nothing for "before this signature" — re-read history from the newest end instead
    const walked: SigInfo[] = [];
    let before: string | undefined;
    let complete = false;
    for (let page = 0; page < 5; page++) {
      const batch = await getSignatures(wallet, before);
      if (batch === null) return null;
      walked.push(...batch);
      const last = batch[batch.length - 1];
      if (batch.length < 1000) { complete = true; break; }
      if (last?.blockTime && last.blockTime < buyTs - 86400) break;
      before = last.signature;
    }
    older = walked.filter((s) => s.blockTime && s.blockTime < buyTs);
    const reachedPast = walked.some((s) => s.blockTime && s.blockTime <= buyTs - CONFIG.minWalletAgeSec);
    if (!reachedPast && !complete) return { low: false, reason: "unverified (very active wallet)" };
  }

  const hasOldTx = older.some((s) => s.blockTime && s.blockTime <= buyTs - CONFIG.minWalletAgeSec);
  if (!hasOldTx) return { low: true, reason: "fresh (no activity before the buy)" };
  const inDay = older.filter((s) => s.blockTime && s.blockTime >= buyTs - 86400).length;
  if (inDay > CONFIG.solanaMaxTxsPerDay) return { low: true, reason: `bot (${inDay}${inDay >= 1000 ? "+" : ""} tx in 24h before buy)` };
  return { low: false, reason: "ok" };
}

/** Back-compat wrapper: true = low quality. */
export async function solanaWalletLowQuality(wallet: string, buySignature: string, buyTs: number): Promise<boolean | null> {
  const v = await solanaWalletVerdict(wallet, buySignature, buyTs);
  return v === null ? null : v.low;
}

/** Full transaction with balances. failed = call/RPC error (retry later); tx null + !failed = provider doesn't have it. */
export async function getTransactionParsed(signature: string): Promise<{ failed: boolean; tx: any; error?: string }> {
  const r = await callWithTxVersion("getTransaction", (v) => [
    signature,
    { encoding: "jsonParsed", maxSupportedTransactionVersion: v, commitment: "confirmed" },
  ]);
  return { failed: r.failed, tx: r.result, error: r.error };
}

let batchSupported: boolean | null = null;

/** Many transactions via the standard RPC (batched when the provider allows). null if lookups failed. */
export async function getTransactionsParsed(signatures: string[]): Promise<Map<string, any> | null> {
  const out = new Map<string, any>();
  const size = Math.max(1, CONFIG.solanaTxBatchSize);
  for (let i = 0; i < signatures.length; i += size) {
    const chunk = signatures.slice(i, i + size);
    let done = false;
    if (batchSupported !== false && chunk.length > 1) {
      const body = chunk.map((sig, j) => ({
        jsonrpc: "2.0",
        id: j,
        method: "getTransaction",
        params: [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: txVersion, commitment: "confirmed" }],
      }));
      const json = await paced(() => postRpc(body, `${rpcLabel()} getTransaction batch`));
      if (Array.isArray(json)) {
        batchSupported = true;
        for (const item of json) {
          const sig = chunk[Number(item?.id)];
          if (!sig) continue;
          if (item.error) {
            const r = await getTransactionParsed(sig); // handles "version not supported" etc.
            if (r.failed) return null;
            out.set(sig, r.tx);
          } else out.set(sig, item.result ?? null);
        }
        done = true;
      } else if (batchSupported === null) {
        batchSupported = false;
        console.log(`    ${rpcLabel()} doesn't accept batched requests — fetching one by one (slower)`);
      } else {
        return null;
      }
    }
    if (!done) {
      for (const sig of chunk) {
        const r = await getTransactionParsed(sig);
        if (r.failed) return null;
        out.set(sig, r.tx);
      }
    }
    if (i > 0 && i % 1000 < size) console.log(`    read ${i}/${signatures.length} transactions...`);
  }
  return out;
}
