/**
 * Solana coin history for the single-coin tracker.
 * Reads every transaction that touches the coin, window by window from launch, and turns each one into
 * rows in the same shape the EVM tracker uses: [time, from, to, amount, signature], where buys come
 * from the pseudo-address "pool" and sells go to it. Progress is saved after every chunk, and each run
 * reads at most coinSolanaBatchTxs transactions (run again to continue).
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { CONFIG } from "./config.js";
import { PublicKey } from "@solana/web3.js";
import { getSignatures, getSignaturesInRange, getTransactionsParsed, rpcLabel, rpcCall, SigInfo } from "./helius.js";
import { classifySolanaTx } from "./profile.js";

export const SOL_VENUE = "pool";
export const SOL_EXTERNAL = "external";
/** [time, from, to, coin amount, signature, SOL paid/received, USDC+USDT paid/received] — last two on trades only */
export type Row = [number, string, string, number, string, number?, number?];
export type SolCache = {
  chain: "solana";
  token: string;
  coveredFrom: number;
  coveredUntil: number;
  complete: boolean;
  creator: string | null;
  txsRead: number;
  /** stopped on purpose (enough found / size cap) — later runs don't keep reading this file */
  capped?: boolean;
  transfers: Row[];
};

const QUOTE_MINTS = new Set([
  "So11111111111111111111111111111111111111112",
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
]);
const uiAmt = (b: any) => Number(b?.uiTokenAmount?.uiAmountString ?? b?.uiTokenAmount?.uiAmount ?? 0) || 0;
const fmtTime = (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ");

function signersOf(tx: any): Set<string> {
  const keys: any[] = tx?.transaction?.message?.accountKeys ?? [];
  const out = new Set<string>();
  keys.forEach((k, i) => {
    if (typeof k === "string") {
      // legacy encoding: signers are the first numRequiredSignatures keys
      if (i < Number(tx?.transaction?.message?.header?.numRequiredSignatures ?? 1)) out.add(k);
    } else if (k?.signer) out.add(k.pubkey);
  });
  return out;
}

/** Net change of `mint` per owner in this transaction. */
function ownerDeltas(tx: any, mint: string): Map<string, number> {
  const d = new Map<string, number>();
  for (const b of tx?.meta?.preTokenBalances ?? []) if (b?.mint === mint && b?.owner) d.set(b.owner, (d.get(b.owner) ?? 0) - uiAmt(b));
  for (const b of tx?.meta?.postTokenBalances ?? []) if (b?.mint === mint && b?.owner) d.set(b.owner, (d.get(b.owner) ?? 0) + uiAmt(b));
  return d;
}

/**
 * One transaction → rows. The trader is whoever signed it and had their coin balance change.
 * buy = coin in, SOL/USDC out → [t, pool, wallet]; sell = the reverse; anything else = a plain transfer.
 */
export function solanaRows(tx: any, sig: string, mint: string): Row[] {
  if (!tx?.meta || tx.meta.err) return [];
  const t = Number(tx.blockTime ?? 0);
  const deltas = ownerDeltas(tx, mint);
  const signers = signersOf(tx);
  const rows: Row[] = [];
  const eps = 1e-9;
  const receivers = [...deltas].filter(([o, v]) => v > eps && !signers.has(o));
  for (const [owner, delta] of deltas) {
    if (Math.abs(delta) <= eps || !signers.has(owner)) continue;
    const tr = classifySolanaTx(tx, owner, mint);
    if (tr?.side === "buy") rows.push([t, SOL_VENUE, owner, tr.amount, sig, tr.quoteSol ?? 0, tr.quoteUsd ?? 0]);
    else if (tr?.side === "sell") rows.push([t, owner, SOL_VENUE, tr.amount, sig, tr.quoteSol ?? 0, tr.quoteUsd ?? 0]);
    else if (delta < 0) {
      // sent to other wallet(s)
      let left = -delta;
      for (const [to, got] of receivers) {
        if (left <= eps) break;
        const amt = Math.min(left, got);
        rows.push([t, owner, to, amt, sig]);
        left -= amt;
      }
      if (left > eps) rows.push([t, owner, SOL_EXTERNAL, left, sig]);
    } else rows.push([t, SOL_EXTERNAL, owner, delta, sig]);
  }
  return rows;
}

/** The wallet that created the coin: fee payer of the transaction that initialised the mint. */
export function creatorOf(tx: any, mint: string): string | null {
  const ixs: any[] = [...(tx?.transaction?.message?.instructions ?? [])];
  for (const inner of tx?.meta?.innerInstructions ?? []) ixs.push(...(inner?.instructions ?? []));
  const created = ixs.some((ix) => /^initializeMint/i.test(String(ix?.parsed?.type ?? "")) && ix?.parsed?.info?.mint === mint);
  if (!created) return null;
  const k0 = tx?.transaction?.message?.accountKeys?.[0];
  return (typeof k0 === "string" ? k0 : k0?.pubkey) ?? null;
}

/** Did `wallet` sign a swap of any coin in this transaction? */
export function isSwapBy(tx: any, wallet: string): boolean {
  if (!tx?.meta || tx.meta.err || !signersOf(tx).has(wallet)) return false;
  const mints = new Set<string>();
  for (const b of [...(tx.meta.preTokenBalances ?? []), ...(tx.meta.postTokenBalances ?? [])]) {
    if (b?.owner === wallet && b?.mint && !QUOTE_MINTS.has(b.mint)) mints.add(b.mint);
  }
  for (const m of mints) if (classifySolanaTx(tx, wallet, m)) return true;
  return false;
}

/**
 * Time of the wallet's most recent swap (any coin), from its latest transactions.
 * number = found; null = no swap among its last 25 transactions; undefined = lookup failed.
 */
export async function lastSwapSolana(wallet: string): Promise<number | null | undefined> {
  const sigs = await getSignatures(wallet, undefined, 25);
  if (sigs === null) return undefined;
  const ok = sigs.filter((s) => !s.err).map((s) => s.signature);
  for (let i = 0; i < ok.length; i += 5) {
    const chunk = ok.slice(i, i + 5);
    const txs = await getTransactionsParsed(chunk);
    if (txs === null) return undefined;
    for (const sig of chunk) {
      const tx = txs.get(sig);
      if (tx && isSwapBy(tx, wallet)) return Number(tx.blockTime ?? 0) || null;
    }
  }
  return null;
}

type WindowSigs = { ok: true; sigs: SigInfo[] } | { ok: false; reason: string };

/** Signatures touching any of `addresses` in [a, b]; splits the window when a walk hits its cap. */
async function windowSigs(addresses: string[], a: number, b: number, depth = 0): Promise<WindowSigs> {
  const all = new Map<string, SigInfo & { order: number }>();
  let order = 0;
  for (const addr of addresses) {
    const r = await getSignaturesInRange(addr, a, b);
    if (r.failed) return { ok: false, reason: `the Solana node didn't answer for ${fmtTime(a)} → ${fmtTime(b)}` };
    // couldn't jump to that time AND the walk from today ran out — splitting would only repeat that walk
    if (!r.complete && !r.anchored) return { ok: false, reason: `couldn't jump back to ${fmtTime(b)} on the Solana node` };
    if (!r.complete) {
      if (b - a > 60 && depth < 12) {
        const mid = Math.floor((a + b) / 2);
        const left = await windowSigs(addresses, a, mid, depth + 1);
        if (!left.ok) return left;
        const right = await windowSigs(addresses, mid + 1, b, depth + 1);
        if (!right.ok) return right;
        return { ok: true, sigs: [...left.sigs, ...right.sigs] };
      }
      if (!r.sigs.length) return { ok: false, reason: `couldn't read signatures for ${addr.slice(0, 6)}…` };
    }
    // walks come newest-first; remember that order to break ties inside one slot
    for (const s of r.sigs) if (!s.err && s.blockTime && !all.has(s.signature)) all.set(s.signature, { ...s, order: order++ });
  }
  const sigs = [...all.values()].sort((x, y) => (x.blockTime ?? 0) - (y.blockTime ?? 0) || (x.slot ?? 0) - (y.slot ?? 0) || y.order - x.order);
  return { ok: true, sigs };
}

/**
 * Read the coin's transactions in [start, until] (until defaults to now), from where the cache stopped,
 * up to this run's batch limit. tag picks a separate cache file (e.g. "recent").
 * Saved to disk as it goes; failures are retried a few times before stopping.
 */
export async function loadSolanaHistory(
  dataDir: string,
  mint: string,
  addresses: string[],
  start: number,
  opts: {
    fresh: boolean;
    batchTxs: number;
    until?: number;
    tag?: string;
    quiet?: boolean;
    /** stop for good once this says there's enough (checked after every chunk) */
    stopWhen?: (cache: SolCache) => boolean;
    /** never read more than this many transactions into this file */
    maxTxs?: number;
    /** first window length (seconds); small for busy launches */
    firstWindowSec?: number;
  }
): Promise<SolCache> {
  mkdirSync(dataDir, { recursive: true });
  const file = opts.tag ? `${dataDir}/solana_${mint}_${opts.tag}.json` : `${dataDir}/solana_${mint}.json`;
  const blank = (): SolCache => ({ chain: "solana", token: mint, coveredFrom: start, coveredUntil: start - 1, complete: false, creator: null, txsRead: 0, transfers: [] });
  const cache: SolCache = !opts.fresh && existsSync(file) ? JSON.parse(readFileSync(file, "utf-8")) : blank();
  // a moving window (e.g. "last 7 days"): drop what fell out of it, skip any gap
  if (cache.coveredFrom < start) {
    cache.transfers = cache.transfers.filter((r) => r[0] >= start);
    cache.coveredFrom = start;
  }
  if (cache.coveredUntil < start - 1) cache.coveredUntil = start - 1;
  const save = () => writeFileSync(file, JSON.stringify(cache));
  const now = Math.floor(Date.now() / 1000) - 60;
  const end = Math.min(opts.until ?? now, now);
  if (cache.coveredUntil >= end - 120 || cache.capped) {
    cache.complete = true;
    return cache;
  }
  if (cache.txsRead && !opts.quiet) console.log(`  ${cache.txsRead.toLocaleString()} transactions read earlier — continuing from ${fmtTime(cache.coveredUntil + 1)}`);

  let readThisRun = 0;
  let from = cache.coveredUntil + 1;
  let window = opts.firstWindowSec ?? 6 * 3600; // grows through quiet periods, shrinks when busy
  const CHUNK = Math.max(1, Math.min(1000, opts.batchTxs));
  const retry = async <R>(what: string, fn: () => Promise<R | null>): Promise<R | null> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const r = await fn();
      if (r !== null) return r;
      if (attempt < 3) {
        const wait = [15, 45, 90][attempt];
        console.log(`    ${what} failed — waiting ${wait}s and trying again...`);
        await new Promise((res) => setTimeout(res, wait * 1000 * CONFIG.solanaRetryScale));
      }
    }
    return null;
  };
  while (from <= end) {
    if (readThisRun >= opts.batchTxs) {
      console.log(`  batch limit reached (${opts.batchTxs.toLocaleString()} transactions this run) — progress saved; run the same command again to continue`);
      break;
    }
    const to = Math.min(end, from + window - 1);
    const w = await retry("reading signatures", async () => {
      const r = await windowSigs(addresses, from, to);
      return r.ok ? r : null;
    });
    if (!w) {
      console.log(`  stopped at ${fmtTime(from)}: the Solana node isn't answering — progress saved, run the same command again to continue`);
      save();
      return cache;
    }
    const sigs = w.sigs; // oldest first, ties broken by slot
    let i = 0;
    let stopped = false;
    while (i < sigs.length) {
      // chunk ends on a change of second, so "covered until" never splits a second
      let j = Math.min(sigs.length, i + CHUNK);
      while (j < sigs.length && sigs[j].blockTime === sigs[j - 1].blockTime) j++;
      const chunk = sigs.slice(i, j);
      const txs = await retry("reading transactions", () => getTransactionsParsed(chunk.map((s) => s.signature)));
      if (txs === null) {
        console.log(`  ${rpcLabel()} lookups failing at ${fmtTime(chunk[0].blockTime ?? from)} — progress saved, run the same command again to continue`);
        save();
        return cache;
      }
      for (const s of chunk) {
        const tx = txs.get(s.signature);
        if (!tx) continue;
        if (!cache.creator) cache.creator = creatorOf(tx, mint);
        cache.transfers.push(...solanaRows(tx, s.signature, mint));
        cache.txsRead++;
      }
      readThisRun += chunk.length;
      cache.coveredUntil = chunk[chunk.length - 1].blockTime ?? cache.coveredUntil;
      save();
      i = j;
      if ((opts.stopWhen && opts.stopWhen(cache)) || (opts.maxTxs && cache.txsRead >= opts.maxTxs)) {
        cache.capped = true;
        cache.complete = true;
        save();
        if (!opts.quiet) console.log(`    read up to ${fmtTime(cache.coveredUntil)} — enough for this step  [total ${cache.txsRead.toLocaleString()}]`);
        return cache;
      }
      if (readThisRun >= opts.batchTxs && i < sigs.length) {
        stopped = true;
        break;
      }
    }
    if (stopped) continue; // loop top prints the batch message
    cache.coveredUntil = to;
    save();
    if (sigs.length && !opts.quiet) console.log(`    ${fmtTime(from).slice(5)} → ${fmtTime(to).slice(5)}: ${sigs.length.toLocaleString()} transactions  [total ${cache.txsRead.toLocaleString()}]`);
    if (sigs.length < 2000) window = Math.min(window * 2, 4 * 86400);
    else if (sigs.length > 20000) window = Math.max(Math.floor(window / 2), 1800);
    from = to + 1;
  }
  cache.complete = cache.coveredUntil >= end - 120;
  save();
  return cache;
}

// ---------------- latest trading (sampled mode) ----------------
/**
 * The coin's most recent transactions, newest first, back to `since` or until maxTxs — whichever comes first.
 * Saved and reused for 6 hours.
 */
export async function loadRecentSolana(
  dataDir: string,
  mint: string,
  addresses: string[],
  since: number,
  maxTxs: number,
  fresh: boolean
): Promise<{ rows: Row[]; oldest: number; txs: number } | null> {
  mkdirSync(dataDir, { recursive: true });
  const file = `${dataDir}/solana_${mint}_latest.json`;
  if (!fresh && existsSync(file)) {
    const c = JSON.parse(readFileSync(file, "utf-8"));
    if (Date.now() - c.at < 6 * 3600 * 1000) {
      console.log(`    reusing the ${c.txs.toLocaleString()} latest transactions read ${Math.round((Date.now() - c.at) / 60000)} min ago`);
      return c;
    }
  }
  const per = Math.ceil(maxTxs / Math.max(1, addresses.length));
  const sigs = new Map<string, number>();
  for (const addr of addresses) {
    let before: string | undefined;
    let got = 0;
    while (got < per) {
      const batch = await getSignatures(addr, before, Math.min(1000, per - got));
      if (batch === null) {
        if (!sigs.size) return null;
        break;
      }
      for (const x of batch) if (!x.err && x.blockTime && x.blockTime >= since) sigs.set(x.signature, x.blockTime);
      got += batch.length;
      const last = batch[batch.length - 1];
      if (!last || batch.length < Math.min(1000, per - got + batch.length) || (last.blockTime ?? 0) < since) break;
      before = last.signature;
    }
  }
  const list = [...sigs.entries()].sort((a, b) => a[1] - b[1]);
  const rows: Row[] = [];
  for (let i = 0; i < list.length; i += 1000) {
    const chunk = list.slice(i, i + 1000).map(([sig]) => sig);
    let txs = await getTransactionsParsed(chunk);
    for (let attempt = 0; txs === null && attempt < 3; attempt++) {
      const wait = [15, 45, 90][attempt];
      console.log(`    reading transactions failed — waiting ${wait}s and trying again...`);
      await new Promise((res) => setTimeout(res, wait * 1000 * CONFIG.solanaRetryScale));
      txs = await getTransactionsParsed(chunk);
    }
    if (txs === null) break; // use what we have
    for (const sig of chunk) {
      const tx = txs.get(sig);
      if (tx) rows.push(...solanaRows(tx, sig, mint));
    }
  }
  const out = { at: Date.now(), rows, oldest: list[0]?.[1] ?? since, txs: list.length };
  writeFileSync(file, JSON.stringify(out));
  return out;
}

// ---------------- per-wallet history (sampled mode for old/busy coins) ----------------
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const TOKEN_CLASSIC = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

/** Which token program the coin uses (pump.fun's newer coins are Token-2022). null = unknown (check both). */
export async function mintProgram(mint: string): Promise<string | null> {
  const r = await rpcCall("getAccountInfo", [mint, { encoding: "jsonParsed" }]);
  const owner = r?.value?.owner;
  return owner === TOKEN_2022 || owner === TOKEN_CLASSIC ? owner : null;
}

function walletTokenAccounts(wallet: string, mint: string, program: string | null): string[] {
  try {
    const owner = new PublicKey(wallet);
    const m = new PublicKey(mint);
    return (program ? [program] : [TOKEN_CLASSIC, TOKEN_2022]).map(
      (prog) => PublicKey.findProgramAddressSync([owner.toBuffer(), new PublicKey(prog).toBuffer(), m.toBuffer()], new PublicKey(ATA_PROGRAM))[0].toBase58()
    );
  } catch {
    return [];
  }
}

/**
 * Every trade/transfer of this coin by one wallet, from its own token account's history.
 * null = lookups failed (try again later). capped = more history than we read (a bot, almost always).
 */
export async function solanaWalletRows(
  wallet: string,
  mint: string,
  program: string | null
): Promise<{ rows: Row[]; capped: boolean; skipped?: boolean } | null> {
  const sigs = new Map<string, number>();
  const max = CONFIG.coinSolanaMaxWalletTxs;
  let seen = 0;
  for (const acct of walletTokenAccounts(wallet, mint, program)) {
    // one look at how busy the wallet is on this coin: more than `max` transactions = a bot, skip reading them
    const batch = await getSignatures(acct, undefined, Math.min(1000, max + 1));
    if (batch === null) return null;
    seen += batch.length;
    if (seen > max) return { rows: [], capped: true, skipped: true };
    for (const s of batch) if (!s.err && s.blockTime) sigs.set(s.signature, s.blockTime);
  }
  const list = [...sigs.entries()].sort((a, b) => a[1] - b[1]).map(([sig]) => sig);
  const txs = list.length ? await getTransactionsParsed(list) : new Map<string, any>();
  if (txs === null) return null;
  const rows: Row[] = [];
  for (const sig of list) {
    const tx = txs.get(sig);
    if (!tx) continue;
    for (const r of solanaRows(tx, sig, mint)) if (r[1] === wallet || r[2] === wallet) rows.push(r);
  }
  return { rows, capped: false };
}

/** Owners of the biggest token accounts, minus pools/programs (addresses that aren't real wallets). */
export async function topHolderWallets(mint: string): Promise<string[]> {
  const largest = await rpcCall("getTokenLargestAccounts", [mint]);
  const accounts: string[] = (largest?.value ?? []).map((a: any) => a?.address).filter(Boolean);
  if (!accounts.length) return [];
  const infos = await rpcCall("getMultipleAccounts", [accounts, { encoding: "jsonParsed" }]);
  const owners = new Set<string>();
  for (const info of infos?.value ?? []) {
    const owner = info?.data?.parsed?.info?.owner;
    if (!owner) continue;
    try {
      if (PublicKey.isOnCurve(new PublicKey(owner).toBytes())) owners.add(owner); // PDAs (pool vaults) are off-curve
    } catch {}
  }
  return [...owners];
}
