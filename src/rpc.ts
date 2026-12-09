/**
 * Free public EVM nodes (no key, no credits). Used for:
 *  - contract checks (eth_getCode, batched)
 *  - wallet age / bot checks from tx counts at old blocks (only if the node keeps old state)
 *  - native balances
 *  - block-at-time lookups
 * Override any URL in .env: ROBINHOOD_RPC_URL, BASE_RPC_URL, ETHEREUM_RPC_URL
 */
import { CONFIG } from "./config.js";
import { sleep } from "./util.js";

export const EVM_RPC_URL: Record<string, () => string> = {
  base: () => process.env.BASE_RPC_URL || "https://mainnet.base.org",
  robinhood: () => process.env.ROBINHOOD_RPC_URL || "https://rpc.mainnet.chain.robinhood.com",
  ethereum: () => process.env.ETHEREUM_RPC_URL || "https://ethereum-rpc.publicnode.com",
};

// If a node fails several requests in a row, leave it alone for a while instead of grinding through retries
const downUntil: Record<string, number> = {};
const failStreak: Record<string, number> = {};
const NODE_PAUSE_MS = 10 * 60 * 1000;
export const hasRpc = (chain: string) => chain in EVM_RPC_URL && (downUntil[chain] ?? 0) < Date.now();
function nodeResult(chain: string, ok: boolean) {
  if (ok) {
    failStreak[chain] = 0;
    return;
  }
  failStreak[chain] = (failStreak[chain] ?? 0) + 1;
  if (failStreak[chain] >= 3 && (downUntil[chain] ?? 0) < Date.now()) {
    downUntil[chain] = Date.now() + NODE_PAUSE_MS;
    failStreak[chain] = 0;
    console.log(`  note: the free ${chain} node isn't answering — skipping it for 10 minutes`);
  }
}

// ---- pacing: one queue per chain so parallel workers don't trip the node's rate limit ----
const queue: Record<string, Promise<void>> = {};
function paced(chain: string): Promise<void> {
  const prev = queue[chain] ?? Promise.resolve();
  const next = prev.then(() => sleep(CONFIG.evmRpcIntervalMs)).then(() => undefined);
  queue[chain] = next;
  return prev;
}

async function post(chain: string, body: unknown): Promise<any> {
  if (!hasRpc(chain)) throw new Error(`${chain} node paused after repeated failures`);
  try {
    const json = await postOnce(chain, body);
    nodeResult(chain, true);
    return json;
  } catch (err) {
    nodeResult(chain, false);
    throw err;
  }
}

async function postOnce(chain: string, body: unknown): Promise<any> {
  for (let attempt = 0; attempt < 4; attempt++) {
    await paced(chain);
    try {
      const res = await fetch(EVM_RPC_URL[chain](), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(CONFIG.requestTimeoutMs),
      });
      if (res.status === 429 || res.status >= 500) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch {
        throw new Error(`${chain} node HTTP ${res.status}: ${text.slice(0, 120)}`);
      }
    } catch (err) {
      if (attempt === 3) throw err;
      await sleep(1500 * (attempt + 1));
    }
  }
  throw new Error(`${chain} node: rate-limited`);
}

/** One JSON-RPC call. Throws with the node's error message on failure. */
export async function evmRpc(chain: string, method: string, params: unknown[]): Promise<any> {
  if (!hasRpc(chain)) throw new Error(`no node configured for ${chain}`);
  const json = await post(chain, { jsonrpc: "2.0", id: 1, method, params });
  if (json?.error) throw new Error(json.error.message ?? JSON.stringify(json.error));
  if (!json || !("result" in json)) throw new Error(`${chain} node: empty reply`);
  return json.result;
}

export type RpcItem = { ok: true; result: any } | { ok: false; error: string };
const batchUnsupported = new Set<string>();

/** Several calls in one request (falls back to one-by-one if the node refuses batches). Results keep input order. */
export async function evmRpcBatch(chain: string, calls: { method: string; params: unknown[] }[]): Promise<RpcItem[]> {
  const one = async (c: { method: string; params: unknown[] }): Promise<RpcItem> => {
    try {
      return { ok: true, result: await evmRpc(chain, c.method, c.params) };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  };
  if (!calls.length) return [];
  if (calls.length === 1 || batchUnsupported.has(chain)) {
    const out: RpcItem[] = [];
    for (const c of calls) out.push(await one(c));
    return out;
  }
  const out: RpcItem[] = [];
  for (let i = 0; i < calls.length; i += CONFIG.evmRpcBatchSize) {
    const chunk = calls.slice(i, i + CONFIG.evmRpcBatchSize);
    let reply: any;
    try {
      reply = await post(chain, chunk.map((c, j) => ({ jsonrpc: "2.0", id: j, method: c.method, params: c.params })));
    } catch (err) {
      reply = null;
    }
    if (!Array.isArray(reply)) {
      // Node said no to batching (or the request failed) — do this chunk one by one
      if (reply && !Array.isArray(reply)) batchUnsupported.add(chain);
      for (const c of chunk) out.push(await one(c));
      continue;
    }
    const byId = new Map<number, any>(reply.map((r: any) => [Number(r?.id), r]));
    for (let j = 0; j < chunk.length; j++) {
      const r = byId.get(j);
      if (r && "result" in r && !r.error) out.push({ ok: true, result: r.result });
      else if (r?.error && /batch|too many|limit/i.test(String(r.error.message ?? ""))) out.push(await one(chunk[j]));
      else out.push({ ok: false, error: String(r?.error?.message ?? "no reply") });
    }
  }
  return out;
}

/** Contract bytecode → contract? EIP-7702 delegated wallets (0xef0100…) are still people. */
export function codeIsContract(code: unknown): boolean | null {
  if (typeof code !== "string") return null;
  const c = code.toLowerCase();
  if (c === "0x" || c === "0x0" || c === "") return false;
  if (c.startsWith("0xef0100")) return false;
  return true;
}

/** true = contract, false = wallet, null = node didn't answer. */
export async function getCodeMany(chain: string, addresses: string[]): Promise<Map<string, boolean | null>> {
  const out = new Map<string, boolean | null>();
  if (!hasRpc(chain)) {
    for (const a of addresses) out.set(a, null);
    return out;
  }
  const res = await evmRpcBatch(chain, addresses.map((a) => ({ method: "eth_getCode", params: [a, "latest"] })));
  addresses.forEach((a, i) => out.set(a, res[i].ok ? codeIsContract((res[i] as any).result) : null));
  return out;
}

// ---- old-state support: some public nodes only keep recent state ----
const NO_HISTORY = /missing trie|historical state|state.*not available|pruned|header not found|archive|state histor|unknown block|block not found|not supported/i;
const historyState: Record<string, boolean | undefined> = {};
/** undefined = not tested yet, false = node can't answer questions about old blocks */
export const nodeKeepsHistory = (chain: string) => historyState[chain];
export function noteHistoryError(chain: string, error: string) {
  if (NO_HISTORY.test(error) && historyState[chain] !== false) {
    historyState[chain] = false;
    console.log(`  note: the free ${chain} node doesn't keep old state — wallet age/bot checks will use the explorer instead`);
  }
}
export function noteHistoryOk(chain: string) {
  if (historyState[chain] === undefined) historyState[chain] = true;
}

// ---- block at time (binary search, narrowed by every block seen so far) ----
type Pt = { n: number; t: number };
const known: Record<string, Pt[]> = {};
const blockTimeCache = new Map<string, number | null>();

async function blockTs(chain: string, n: number): Promise<number | null> {
  try {
    const b = await evmRpc(chain, "eth_getBlockByNumber", ["0x" + n.toString(16), false]);
    const t = b ? parseInt(b.timestamp, 16) : NaN;
    if (!Number.isFinite(t)) return null;
    const list = (known[chain] ??= []);
    list.push({ n, t });
    return t;
  } catch {
    return null;
  }
}

/** Highest block with timestamp <= ts, from the node. null if the node didn't answer. */
export async function blockAtTimeRpc(chain: string, ts: number): Promise<number | null> {
  if (!hasRpc(chain)) return null;
  const ck = `${chain}:${ts}`;
  if (blockTimeCache.has(ck)) return blockTimeCache.get(ck)!;
  const list = (known[chain] ??= []);
  if (!list.some((p) => p.n === 0)) {
    const t0 = await blockTs(chain, 0);
    if (t0 === null) {
      const t1 = await blockTs(chain, 1);
      if (t1 === null) return null;
    }
  }
  let latest: number;
  try {
    latest = parseInt(await evmRpc(chain, "eth_blockNumber", []), 16);
  } catch {
    return null;
  }
  if (!list.some((p) => p.n === latest) && (await blockTs(chain, latest)) === null) return null;

  // Bracket: lo has t <= ts, hi has t > ts
  const below = list.filter((p) => p.t <= ts).sort((a, b) => b.n - a.n)[0];
  const above = list.filter((p) => p.t > ts).sort((a, b) => a.n - b.n)[0];
  if (!below) return null; // before genesis
  if (!above) {
    blockTimeCache.set(ck, latest);
    return latest; // after the latest block
  }
  let lo = below, hi = above, step = 0;
  while (hi.n - lo.n > 1) {
    // alternate interpolation (fast on steady chains) and bisection (guaranteed progress)
    let mid =
      step++ % 2 === 0 && hi.t > lo.t
        ? lo.n + Math.round(((ts - lo.t) * (hi.n - lo.n)) / (hi.t - lo.t))
        : Math.floor((lo.n + hi.n) / 2);
    mid = Math.min(hi.n - 1, Math.max(lo.n + 1, mid));
    const t = await blockTs(chain, mid);
    if (t === null) return null;
    if (t <= ts) lo = { n: mid, t };
    else hi = { n: mid, t };
    if (step > 80) break;
  }
  blockTimeCache.set(ck, lo.n);
  return lo.n;
}
