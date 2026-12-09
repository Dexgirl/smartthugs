/**
 * Wallet alert bot — Telegram alerts when watched wallets buy.
 *   npm run alerts               run the bot (use pm2 to keep it running)
 *   npm run alerts -- --chat-id  print your Telegram chat id (message your bot first)
 *   npm run alerts -- --test     send a test alert
 */
import { config as loadEnv } from "dotenv";
import { readFileSync, writeFileSync, existsSync, readdirSync } from "fs";
import { dirname, basename, join } from "path";
import { CONFIG } from "./config.js";
import { EVM_CHAINS, isEvmChain } from "./chains.js";
import { explorerApiCall, blockAtTime } from "./evm.js";
import { getSignatures, getTransactionParsed } from "./helius.js";
import { GECKO_NETWORK, getTokenMarket } from "./gecko.js";
import { fmtUsd, sleep } from "./util.js";
import { evmRpc, hasRpc } from "./rpc.js";

loadEnv();

const STATE_FILE = "./alerts-state.json";
const ZERO = "0x0000000000000000000000000000000000000000";

// Tokens that are never "buys" (stables, wrapped native)
const IGNORE: Record<string, Set<string>> = {
  robinhood: new Set(["0x0bd7d308f8e1639fab988df18a8011f41eacad73"]), // WETH
  base: new Set([
    "0x4200000000000000000000000000000000000006", // WETH
    "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", // USDC
    "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2", // USDT
  ]),
  solana: new Set([
    "So11111111111111111111111111111111111111112", // wSOL
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
    "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
  ]),
};

const EXPLORER_TX: Record<string, string> = {
  robinhood: "https://robinhoodchain.blockscout.com/tx/",
  base: "https://basescan.org/tx/",
  ethereum: "https://etherscan.io/tx/",
  solana: "https://solscan.io/tx/",
};
const EXPLORER_ADDR: Record<string, string> = {
  robinhood: "https://robinhoodchain.blockscout.com/address/",
  base: "https://basescan.org/address/",
  ethereum: "https://etherscan.io/address/",
  solana: "https://solscan.io/account/",
};

type WatchWallet = {
  label: string;
  wallet: string;
  family: "solana" | "evm";
  tier?: string | null;
  style?: string | null;
  styleNote?: string | null;
  priority?: string | null;
  clusterId?: number | null;
  clusterSize?: number;
  hits?: number;
  pnlUsd?: number | null;
  portfolioUsd?: number | null;
};

type State = {
  evm: Record<string, number>; // chain:wallet → last block seen
  sol: Record<string, string>; // wallet → last signature seen
  sent: Record<string, number>; // dedupe key → unix ms
  // chain:token → which watched wallets bought it recently (for crowd alerts)
  crowd?: Record<string, { buyers: Record<string, { t: number; label: string; usd: number }>; alertedAt?: number }>;
};

export type Buy = { chain: string; wallet: string; token: string; amount: number; tx: string; ts: number };

export const loadState = (): State => (existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf-8")) : { evm: {}, sol: {}, sent: {}, crowd: {} });
const saveState = (s: State) => writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Expand simple wildcards like ./watchlist-coin-*.json */
function expandWatchlists(patterns: string[]): string[] {
  const files: string[] = [];
  for (const p of patterns) {
    if (!p.includes("*")) { files.push(p); continue; }
    const dir = dirname(p);
    const re = new RegExp("^" + basename(p).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
    try {
      for (const f of readdirSync(dir)) if (re.test(f)) files.push(join(dir, f));
    } catch {}
  }
  return files;
}

export function loadWatchlist(): WatchWallet[] {
  const out = new Map<string, WatchWallet>();
  for (const f of expandWatchlists(CONFIG.alertWatchlists)) {
    if (!existsSync(f)) continue;
    try {
      const data = JSON.parse(readFileSync(f, "utf-8"));
      for (const w of data.wallets ?? []) {
        const k = w.family === "evm" ? String(w.wallet).toLowerCase() : w.wallet;
        const prev = out.get(k);
        // the first file wins (per-ticker lists keep their labels); a radar repeat winner gets a ⭐ on top
        if (!prev) out.set(k, w);
        else if (String(w.label).startsWith("REPEAT") && !String(prev.label).includes("⭐")) prev.label = `${prev.label} ⭐`;
      }
    } catch (err) {
      console.warn(`Couldn't read ${f}: ${(err as Error).message}`);
    }
  }
  return [...out.values()];
}

// ---------------- Telegram ----------------
async function telegram(method: string, body: unknown): Promise<any> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN not set in .env");
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(CONFIG.requestTimeoutMs),
      });
      const json: any = await res.json().catch(() => null);
      if (json?.ok) return json.result;
      if (res.status === 429) {
        await sleep((json?.parameters?.retry_after ?? 3) * 1000);
        continue;
      }
      console.warn(`  Telegram ${method} error: ${json?.description ?? res.status}`);
      return null;
    } catch (err) {
      await sleep(2000);
    }
  }
  return null;
}

async function sendAlert(text: string, buttons: { text: string; url: string }[]) {
  return telegram("sendMessage", {
    chat_id: process.env.TELEGRAM_CHAT_ID,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: { inline_keyboard: [buttons] },
  });
}

// ---------------- detection: EVM ----------------
export async function pollEvm(chainKey: string, w: WatchWallet, state: State): Promise<Buy[]> {
  if (!isEvmChain(chainKey)) return [];
  const chain = EVM_CHAINS[chainKey];
  const key = `${chainKey}:${w.wallet.toLowerCase()}`;
  if (state.evm[key] === undefined) {
    const now = await blockAtTime(chain, Math.floor(Date.now() / 1000));
    if (now !== null) state.evm[key] = now; // start from now — no backfill
    return [];
  }
  const data = await explorerApiCall(chain, {
    module: "account",
    action: "tokentx",
    address: w.wallet,
    startblock: String(state.evm[key] + 1),
    sort: "asc",
    page: "1",
    offset: "200",
  });
  const rows: any[] = Array.isArray(data?.result) ? data.result : [];
  const me = w.wallet.toLowerCase();
  const byTxToken = new Map<string, Buy>();
  let maxBlock = state.evm[key];
  for (const r of rows) {
    maxBlock = Math.max(maxBlock, Number(r.blockNumber));
    const token = String(r.contractAddress).toLowerCase();
    if (String(r.to).toLowerCase() !== me || String(r.from).toLowerCase() === ZERO) continue;
    if (IGNORE[chainKey]?.has(token)) continue;
    const amount = Number(r.value) / 10 ** Number(r.tokenDecimal ?? 18);
    const k = `${r.hash}:${token}`;
    const prev = byTxToken.get(k);
    if (prev) prev.amount += amount;
    else byTxToken.set(k, { chain: chainKey, wallet: w.wallet, token, amount, tx: r.hash, ts: Number(r.timeStamp) });
  }
  state.evm[key] = maxBlock;
  return [...byTxToken.values()];
}

// ---------------- detection: EVM via node (eth_getLogs) ----------------
const LOG_CHUNK: Record<string, number> = { base: 2000, robinhood: 5000, ethereum: 1000 };
const CATCHUP_BLOCKS: Record<string, number> = { base: 3600, robinhood: 72000, ethereum: 600 }; // ~2h
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const decimalsCache = new Map<string, number>();
async function tokenDecimals(chain: string, token: string): Promise<number> {
  const k = `${chain}:${token}`;
  if (decimalsCache.has(k)) return decimalsCache.get(k)!;
  let d = 18;
  try {
    const r = await evmRpc(chain, "eth_call", [{ to: token, data: "0x313ce567" }, "latest"]);
    const n = parseInt(r, 16);
    if (Number.isFinite(n) && n >= 0 && n <= 36) d = n;
  } catch {}
  decimalsCache.set(k, d);
  return d;
}

/** One request per chain for every watched EVM wallet: ERC-20 Transfer logs sent TO them since the last check. */
export async function pollEvmChainRpc(chain: string, wallets: WatchWallet[], state: State): Promise<{ buy: Buy; w: WatchWallet }[]> {
  if (!wallets.length || !hasRpc(chain)) return [];
  const key = `rpc:${chain}`;
  const latest = parseInt(await evmRpc(chain, "eth_blockNumber", []), 16);
  if (state.evm[key] === undefined) {
    state.evm[key] = latest; // start from now — no backfill
    return [];
  }
  let from = state.evm[key] + 1;
  if (from > latest) return [];
  if (latest - from > CATCHUP_BLOCKS[chain]) {
    console.log(`  ${chain}: was offline a while — skipping to the last ~2h of blocks`);
    from = latest - CATCHUP_BLOCKS[chain];
  }
  const byTopic = new Map(wallets.map((w) => ["0x" + w.wallet.toLowerCase().slice(2).padStart(64, "0"), w] as [string, WatchWallet]));
  const topics = [...byTopic.keys()];
  const logs: any[] = [];
  for (let a = from; a <= latest; a += LOG_CHUNK[chain]) {
    const b = Math.min(latest, a + LOG_CHUNK[chain] - 1);
    // nodes cap how many addresses one filter can hold — ask in batches
    for (let i = 0; i < topics.length; i += CONFIG.alertLogTopicBatch) {
      const res = await evmRpc(chain, "eth_getLogs", [
        { fromBlock: "0x" + a.toString(16), toBlock: "0x" + b.toString(16), topics: [TRANSFER_TOPIC, null, topics.slice(i, i + CONFIG.alertLogTopicBatch)] },
      ]);
      logs.push(...(res ?? []));
    }
  }
  state.evm[key] = latest;

  const grouped = new Map<string, { w: WatchWallet; token: string; raw: bigint; tx: string }>();
  for (const log of logs) {
    if (!Array.isArray(log.topics) || log.topics.length !== 3) continue; // NFTs have 4 topics
    const token = String(log.address).toLowerCase();
    if (IGNORE[chain]?.has(token)) continue;
    if (/^0x0+$/.test(String(log.topics[1]))) continue; // mint / airdrop from nowhere
    const w = byTopic.get(String(log.topics[2]).toLowerCase());
    if (!w) continue;
    let raw = 0n;
    try { raw = BigInt(log.data && log.data !== "0x" ? log.data : "0x0"); } catch { continue; }
    const k = `${log.transactionHash}:${token}:${w.wallet}`;
    const g = grouped.get(k);
    if (g) g.raw += raw;
    else grouped.set(k, { w, token, raw, tx: log.transactionHash });
  }
  const out: { buy: Buy; w: WatchWallet }[] = [];
  for (const g of grouped.values()) {
    const dec = await tokenDecimals(chain, g.token);
    out.push({ w: g.w, buy: { chain, wallet: g.w.wallet, token: g.token, amount: Number(g.raw) / 10 ** dec, tx: g.tx, ts: Math.floor(Date.now() / 1000) } });
  }
  return out;
}

// ---------------- detection: Solana ----------------
const QUOTES = IGNORE.solana;
const ui = (b: any) => Number(b?.uiTokenAmount?.uiAmountString ?? b?.uiTokenAmount?.uiAmount ?? 0) || 0;

/** Every coin this wallet bought in a transaction (coin in, while SOL/USDC/USDT went out). */
export function solanaBuysInTx(tx: any, wallet: string): { token: string; amount: number }[] {
  if (!tx?.meta || tx.meta.err) return [];
  const pre = tx.meta.preTokenBalances ?? [];
  const post = tx.meta.postTokenBalances ?? [];
  const delta = new Map<string, number>();
  for (const b of post) if (b?.owner === wallet) delta.set(b.mint, (delta.get(b.mint) ?? 0) + ui(b));
  for (const b of pre) if (b?.owner === wallet) delta.set(b.mint, (delta.get(b.mint) ?? 0) - ui(b));
  const keys: string[] = (tx.transaction?.message?.accountKeys ?? []).map((k: any) => (typeof k === "string" ? k : k?.pubkey));
  const idx = keys.indexOf(wallet);
  let quoteOut = false;
  if (idx >= 0) {
    const fee = idx === 0 ? Number(tx.meta.fee ?? 0) : 0;
    quoteOut = (Number(tx.meta.postBalances?.[idx] ?? 0) - Number(tx.meta.preBalances?.[idx] ?? 0) + fee) / 1e9 < -0.0005;
  }
  for (const q of QUOTES) if ((delta.get(q) ?? 0) < -1e-9) quoteOut = true;
  if (!quoteOut) return [];
  return [...delta.entries()].filter(([m, d]) => d > 0 && !QUOTES.has(m)).map(([token, amount]) => ({ token, amount }));
}

export async function pollSolana(w: WatchWallet, state: State, limit = 25): Promise<Buy[]> {
  const last = state.sol[w.wallet];
  const latest = await getSignatures(w.wallet, undefined, limit);
  if (latest === null) return [];
  if (!last) {
    if (latest[0]) state.sol[w.wallet] = latest[0].signature; // start from now — no backfill
    return [];
  }
  const newer: typeof latest = [];
  for (const s of latest) {
    if (s.signature === last) break;
    newer.push(s);
  }
  const buys: Buy[] = [];
  for (const s of newer.reverse()) {
    if (s.err) continue;
    const r = await getTransactionParsed(s.signature);
    if (r.failed) break; // try again next cycle from here
    for (const b of solanaBuysInTx(r.tx, w.wallet)) {
      buys.push({ chain: "solana", wallet: w.wallet, token: b.token, amount: b.amount, tx: s.signature, ts: s.blockTime ?? 0 });
    }
    state.sol[w.wallet] = s.signature;
  }
  return buys;
}

// ---------------- alerting ----------------
const marketCache = new Map<string, { at: number; m: Awaited<ReturnType<typeof getTokenMarket>> }>();
async function market(chain: string, token: string) {
  const k = `${chain}:${token}`;
  const hit = marketCache.get(k);
  if (hit && Date.now() - hit.at < 120000) return hit.m;
  const m = await getTokenMarket(GECKO_NETWORK[chain], token);
  marketCache.set(k, { at: Date.now(), m });
  return m;
}

async function crowdCheck(b: Buy, w: WatchWallet, usd: number, sym: string, m: any, state: State): Promise<boolean> {
  const now = Date.now();
  const win = CONFIG.alertCrowdWindowMin * 60000;
  const crowd = (state.crowd ??= {});
  const k = `${b.chain}:${b.token}`;
  const c = (crowd[k] ??= { buyers: {} });
  for (const [wallet, x] of Object.entries(c.buyers)) if (now - x.t > win) delete c.buyers[wallet];
  const prev = c.buyers[b.wallet];
  c.buyers[b.wallet] = { t: now, label: w.label, usd: (prev && now - prev.t <= win ? prev.usd : 0) + usd };
  const buyers = Object.entries(c.buyers);
  if (buyers.length < CONFIG.alertCrowdMin || (c.alertedAt && now - c.alertedAt < win)) return false;
  const total = buyers.reduce((s, [, x]) => s + x.usd, 0);
  const list = buyers
    .sort((x, y) => y[1].usd - x[1].usd)
    .slice(0, 8)
    .map(([wallet, x]) => `• ${esc(x.label)} — ${fmtUsd(x.usd)} (<a href="${EXPLORER_ADDR[b.chain]}${wallet}">${short(wallet)}</a>)`);
  const text = [
    `👥 <b>${buyers.length} radar wallets</b> bought <b>$${sym}</b> on ${b.chain} in the last ${CONFIG.alertCrowdWindowMin} min — ${fmtUsd(total)} total`,
    `MC: ${m?.fdvUsd ? fmtUsd(m.fdvUsd) : "n/a"}`,
    ...list,
    buyers.length > 8 ? `…and ${buyers.length - 8} more` : "",
    `<code>${b.token}</code>`,
  ].filter(Boolean).join("\n");
  const sent = await sendAlert(text, [
    { text: "📈 DexScreener", url: `https://dexscreener.com/${b.chain}/${b.token}` },
    { text: "🔎 Tx", url: `${EXPLORER_TX[b.chain]}${b.tx}` },
  ]);
  if (sent) c.alertedAt = now;
  return !!sent;
}

export async function handleBuy(b: Buy, w: WatchWallet, state: State): Promise<"sent" | "dedup" | "small" | "unpriced" | "failed"> {
  const now = Date.now();
  const walletKey = `w:${b.wallet}:${b.token}`;
  if (state.sent[walletKey] && now - state.sent[walletKey] < CONFIG.alertWalletDedupMin * 60000) return "dedup";
  const clusterKey = w.clusterId ? `c:${w.clusterId}:${b.token}` : null;
  if (clusterKey && state.sent[clusterKey] && now - state.sent[clusterKey] < CONFIG.alertClusterDedupMin * 60000) return "dedup";

  const m = await market(b.chain, b.token);
  const price = m?.priceUsd ?? 0;
  if (!(price > 0) && !CONFIG.alertUnpriced) return "unpriced";
  const usd = b.amount * price;
  if (price > 0 && usd < CONFIG.alertMinBuyUsd) return "small";
  const sym = esc(m?.symbol ?? short(b.token));

  // Crowd: several different watched wallets buying the same coin within the window = one combined alert
  const crowdSent = await crowdCheck(b, w, usd, sym, m, state);

  // Radar big-entry wallets only alert on their own for bigger buys
  if (w.priority === "bulk" && price > 0 && usd < CONFIG.alertBulkMinBuyUsd) return crowdSent ? "sent" : "small";

  const styleTag = w.style === "conviction" ? " · 💎 CONVICTION" : w.style === "swing" ? " · 🔁 SWING" : "";
  const badge =
    (w.clusterId
      ? `🟣 CLUSTER ${w.clusterId}`
      : w.priority === "bulk"
        ? "🐋 BIG ENTRY"
        : String(w.label).startsWith("REPEAT")
          ? "⭐ REPEAT WINNER"
          : w.tier === "big"
            ? "🟢 BIG"
            : "🔵 SMALL") + styleTag;
  const stats = [
    w.portfolioUsd != null ? `port ${fmtUsd(w.portfolioUsd)}` : null,
    w.hits ? `${w.hits} winners` : null,
    w.pnlUsd != null ? `PnL ${w.pnlUsd >= 0 ? "+" : "-"}${fmtUsd(Math.abs(w.pnlUsd))}` : null,
    w.styleNote ? esc(w.styleNote) : null,
  ].filter(Boolean).join(" · ");
  const text = [
    `${badge} <b>${esc(w.label)}</b> bought <b>${price > 0 ? fmtUsd(usd) : "?"}</b> of <b>$${sym}</b> on ${b.chain}`,
    `MC: ${m?.fdvUsd ? fmtUsd(m.fdvUsd) : "n/a"}${price > 0 ? ` · price $${price.toPrecision(4)}` : ""}`,
    `Wallet: <a href="${EXPLORER_ADDR[b.chain]}${b.wallet}">${short(b.wallet)}</a>${stats ? ` (${stats})` : ""}`,
    w.clusterId ? `<i>Cluster wallet — likely the same operator as ${Math.max(1, (w.clusterSize ?? 2) - 1)} other wallet(s); one signal.</i>` : "",
    `<code>${b.token}</code>`,
  ].filter(Boolean).join("\n");
  const sent = await sendAlert(text, [
    { text: "📈 DexScreener", url: `https://dexscreener.com/${b.chain}/${b.token}` },
    { text: "🔎 Tx", url: `${EXPLORER_TX[b.chain]}${b.tx}` },
  ]);
  if (!sent) return "failed"; // logged; not retried, to avoid duplicate alerts
  state.sent[walletKey] = now;
  if (clusterKey) state.sent[clusterKey] = now;
  return "sent";
}

let cycleNo = 0;
const spread = (wallet: string) => [...wallet].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7);

export async function cycle(state: State) {
  const wallets = loadWatchlist();
  cycleNo++;
  let buys = 0, sent = 0;
  const log = (w: WatchWallet, chain: string, token: string, r: string) =>
    console.log(`  ${new Date().toISOString().slice(11, 19)} ${w.label} ${chain} ${short(token)} → ${r}`);

  // EVM chains read from a node: one request per chain covers every EVM wallet
  const evmWallets = wallets.filter((w) => w.family === "evm");
  const nodeDown = new Set<string>();
  for (const chain of CONFIG.alertEvmChains.filter((c) => CONFIG.alertEvmViaRpc.includes(c))) {
    try {
      for (const { buy, w } of await pollEvmChainRpc(chain, evmWallets, state)) {
        buys++;
        const r = await handleBuy(buy, w, state);
        if (r === "sent") sent++;
        log(w, chain, buy.token, r);
      }
    } catch (err) {
      nodeDown.add(chain);
      console.warn(`  ${chain} (node): ${(err as Error).message} — checking main wallets through the explorer this round`);
    }
  }

  // Everything else per wallet (explorer for EVM, RPC for Solana). Radar big-entry ("bulk") wallets are
  // spread over several rounds so a cycle stays quick; they never fall back to the explorer.
  for (const w of wallets) {
    const bulk = w.priority === "bulk";
    const sol = w.family === "solana";
    const every = sol ? (bulk ? CONFIG.alertSolanaBulkEveryCycles : CONFIG.alertSolanaEveryCycles) : bulk ? CONFIG.alertBulkEveryCycles : 1;
    if (every > 1 && (spread(w.wallet) + cycleNo) % every !== 0) continue;
    const chains =
      w.family === "solana"
        ? ["solana"]
        : CONFIG.alertEvmChains.filter((c) => !CONFIG.alertEvmViaRpc.includes(c) || (nodeDown.has(c) && !bulk));
    for (const chain of chains) {
      try {
        const found = chain === "solana" ? await pollSolana(w, state, bulk ? 50 : 25) : await pollEvm(chain, w, state);
        for (const b of found) {
          buys++;
          const r = await handleBuy(b, w, state);
          if (r === "sent") sent++;
          log(w, chain, b.token, r);
        }
      } catch (err) {
        console.warn(`  ${w.label} ${chain}: ${(err as Error).message}`);
      }
    }
  }
  // forget old dedupe entries
  const cutoff = Date.now() - 24 * 3600 * 1000;
  for (const [k, t] of Object.entries(state.sent)) if (t < cutoff) delete state.sent[k];
  for (const [k, c] of Object.entries(state.crowd ?? {})) {
    if (Object.values(c.buyers).every((x) => x.t < cutoff) && (!c.alertedAt || c.alertedAt < cutoff)) delete state.crowd![k];
  }
  saveState(state);
  return { wallets: wallets.length, buys, sent };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--chat-id")) {
    const updates = await telegram("getUpdates", {});
    const chats = new Map<number, string>();
    for (const u of updates ?? []) {
      const c = u.message?.chat ?? u.channel_post?.chat;
      if (c) chats.set(c.id, c.title ?? c.username ?? c.first_name ?? "");
    }
    if (!chats.size) console.log("No messages found. Send any message to your bot in Telegram, then run this again.");
    for (const [id, name] of chats) console.log(`chat id: ${id}   (${name})`);
    return;
  }
  if (!process.env.TELEGRAM_CHAT_ID) throw new Error("TELEGRAM_CHAT_ID not set in .env — run: npm run alerts -- --chat-id");
  if (args.includes("--test")) {
    const ok = await sendAlert("✅ <b>Wallet alerts connected.</b>\nYou'll get a message here when a watched wallet buys.", [
      { text: "DexScreener", url: "https://dexscreener.com" },
    ]);
    console.log(ok ? "Test alert sent — check Telegram." : "Test alert failed — check the token and chat id.");
    return;
  }

  const state = loadState();
  const all = loadWatchlist();
  const bulkN = all.filter((w) => w.priority === "bulk").length;
  const solN = all.filter((w) => w.family === "solana").length;
  const mins = (cycles: number) => `~${Math.max(1, Math.round((cycles * CONFIG.alertPollSeconds) / 60))} min`;
  const solNote = solN ? ` Solana (${solN.toLocaleString()}): checked every ${mins(CONFIG.alertSolanaEveryCycles)}, big entries every ${mins(CONFIG.alertSolanaBulkEveryCycles)}.` : "";
  console.log(`Wallet alerts running — checking every ${CONFIG.alertPollSeconds}s.${solNote} Watching: ${CONFIG.alertWatchlists.join(", ")}`);
  await sendAlert(`🟢 <b>Wallet alerts started</b> — watching ${all.length.toLocaleString()} wallets${bulkN ? ` (${(all.length - bulkN).toLocaleString()} main, ${bulkN.toLocaleString()} big entries: ${fmtUsd(CONFIG.alertBulkMinBuyUsd)}+ buys only)` : ""}.${solNote}`, [
    { text: "DexScreener", url: "https://dexscreener.com" },
  ]);
  for (;;) {
    const started = Date.now();
    const r = await cycle(state);
    console.log(`${new Date().toISOString().slice(0, 19)} checked ${r.wallets} wallets — ${r.buys} buys, ${r.sent} alerts`);
    const wait = CONFIG.alertPollSeconds * 1000 - (Date.now() - started);
    if (wait > 0) await sleep(wait);
  }
}

const isMain = process.argv[1]?.includes("alerts");
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
