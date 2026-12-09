import { CONFIG } from "./config.js";

const GOLDRUSH_BASE = "https://api.covalenthq.com/v1";
const GOLDRUSH_RPC = "https://rpc.goldrushdata.com/v1";

type GoldRushTxItem = { block_signed_at: string };

async function sleep(ms: number) {
  return new Promise((res) => setTimeout(res, ms));
}

function timestampOf(item: { block_signed_at: string }): number {
  return Math.floor(new Date(item.block_signed_at).getTime() / 1000);
}

// Once GoldRush says the key is out of credits (or invalid), stop calling it for the rest of the run.
let disabledReason: string | null = null;
export function goldrushAvailable(): boolean {
  return !!process.env.GOLDRUSH_API_KEY && disabledReason === null;
}
function disable(reason: string) {
  if (disabledReason !== null) return;
  disabledReason = reason;
  console.log(`  GoldRush: ${reason} — switching to free sources for the rest of this run`);
}

/** Parsed JSON, or null if the call failed (never confuse a failure with "no data"). */
export async function goldrushFetch(url: string, init: RequestInit = {}): Promise<any> {
  if (!goldrushAvailable()) return null;
  const apiKey = process.env.GOLDRUSH_API_KEY || "";
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!goldrushAvailable()) return null;
    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        headers: { ...(init.headers || {}), Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(CONFIG.requestTimeoutMs),
      });
    } catch (err) {
      if (attempt === 2) {
        console.warn(`  GoldRush network error: ${(err as Error).message}`);
        return null;
      }
      await sleep(1500 * (attempt + 1));
      continue;
    }

    if (res.status === 402) {
      disable("credits used up (402)");
      return null;
    }
    if (res.status === 401 || res.status === 403) {
      disable(`key rejected (${res.status}) — check GOLDRUSH_API_KEY in .env`);
      return null;
    }
    if (res.status === 429) {
      await sleep(1500 * (attempt + 1));
      continue;
    }
    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      if (/credit limit|out of credits|insufficient credits/i.test(bodyText)) {
        disable("credits used up");
        return null;
      }
      if (attempt < 2) {
        await sleep(1000 * (attempt + 1));
        continue;
      }
      console.warn(`  GoldRush API error ${res.status}: ${bodyText.slice(0, 200)}`);
      return null;
    }
    const json = await res.json().catch(() => null);
    if (json?.error === true && /credit/i.test(String(json?.error_message ?? ""))) {
      disable("credits used up");
      return null;
    }
    return json;
  }
  return null;
}

/** data object, or null if the call failed */
async function goldrushApiCall(path: string, params: Record<string, string> = {}): Promise<any> {
  const qs = new URLSearchParams(params);
  const json = await goldrushFetch(`${GOLDRUSH_BASE}${path}${qs.toString() ? `?${qs.toString()}` : ""}`);
  if (json === null || json?.error === true) return null;
  return json?.data ?? null;
}

/** True if the address is a contract (pool, router, launchpad). Smart-wallet EOAs (EIP-7702) count as wallets. null = unknown. */
export async function isContractGoldRush(chainName: string, address: string): Promise<boolean | null> {
  const json = await goldrushFetch(`${GOLDRUSH_RPC}/${chainName}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [address, "latest"] }),
  });
  await sleep(CONFIG.requestDelayMs);
  if (typeof json?.result !== "string") return null; // unknown
  const code = json.result.toLowerCase();
  if (code === "0x" || code === "0x0") return false;
  if (code.startsWith("0xef0100")) return false; // EIP-7702 delegated wallet = still a person
  return true;
}

/** ok:false = lookup failed. ok:true with ts:null = the wallet genuinely has no history. */
async function getFirstTxTimestamp(chainName: string, wallet: string): Promise<{ ok: false } | { ok: true; ts: number | null }> {
  const data = await goldrushApiCall(`/${chainName}/bulk/transactions/${wallet}/`);
  await sleep(CONFIG.requestDelayMs);
  if (data === null || !Array.isArray(data?.items)) return { ok: false };
  const items: GoldRushTxItem[] = data.items;
  if (items.length === 0) return { ok: true, ts: null };
  return { ok: true, ts: Math.min(...items.map(timestampOf)) };
}

/** Bot check based on how fast the wallet's most recent transactions came in. Returns tx/day pace if bot-like. */
async function botPace(chainName: string, wallet: string, buyTimestamp: number): Promise<number | null> {
  const data = await goldrushApiCall(`/${chainName}/address/${wallet}/transactions_v3/`, {
    "no-logs": "true",
  });
  await sleep(CONFIG.requestDelayMs);
  const items: GoldRushTxItem[] = data?.items ?? [];
  if (items.length === 0) return null;
  const times = items.map(timestampOf);

  const inWindow = times.filter((ts) => ts >= buyTimestamp - 86400 && ts <= buyTimestamp).length;
  if (inWindow > CONFIG.maxTxsPerDay) return inWindow;

  if (items.length >= 50) {
    const spanDays = Math.max((Math.max(...times) - Math.min(...times)) / 86400, 1 / 24);
    const pace = items.length / spanDays;
    if (pace > CONFIG.maxTxsPerDay) return Math.round(pace);
  }
  return null;
}

/** low: true = drop, false = clean, null = couldn't check (GoldRush failed or out of credits). */
export async function walletVerdictGoldRush(
  chainName: string,
  wallet: string,
  buyTimestamp: number
): Promise<{ low: boolean | null; reason: string }> {
  const first = await getFirstTxTimestamp(chainName, wallet);
  if (!first.ok) return { low: null, reason: "not checked (GoldRush unavailable)" };
  if (first.ts === null) return { low: true, reason: "fresh (no activity found)" };
  if (buyTimestamp - first.ts < CONFIG.minWalletAgeSec) return { low: true, reason: "fresh (first activity <10 min before the buy)" };
  const pace = await botPace(chainName, wallet, buyTimestamp);
  if (pace !== null) return { low: true, reason: `bot (~${pace} tx/day)` };
  return { low: false, reason: "ok" };
}
