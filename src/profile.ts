/**
 * Wallet profiles for the dip finder: every buy/sell a wallet made in each winner,
 * valued with the coin's price history, plus current portfolio value.
 */
import { PublicKey } from "@solana/web3.js";
import { CONFIG } from "./config.js";
import { EVM_CHAINS, isEvmChain } from "./chains.js";
import { explorerApiCall } from "./evm.js";
import { goldrushFetch, goldrushAvailable } from "./goldrush.js";
import { evmRpc, hasRpc } from "./rpc.js";
import { GECKO_NETWORK, getTokenPrices, getTokenPriceInfo } from "./gecko.js";
import { getSignatures, getTransactionParsed, rpcCall, SigInfo } from "./helius.js";
import { sleep } from "./util.js";
import { TokenTradeSummary } from "./types.js";

/** quoteSol / quoteUsd: what was paid (buy) or received (sell), in SOL and in USDC/USDT — Solana only */
export type Trade = { t: number; side: "buy" | "sell"; amount: number; quoteSol?: number; quoteUsd?: number };

const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const TOKEN_PROGRAMS = [
  new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), // SPL Token
  new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"), // Token-2022 (newer pump.fun coins)
];
const ZERO_EVM = "0x0000000000000000000000000000000000000000";

/** The wallet's token account(s) for this coin — every buy/sell touches it. */
function tokenAccounts(wallet: string, mint: string): string[] {
  try {
    const owner = new PublicKey(wallet);
    const m = new PublicKey(mint);
    return TOKEN_PROGRAMS.map(
      (prog) => PublicKey.findProgramAddressSync([owner.toBuffer(), prog.toBuffer(), m.toBuffer()], ATA_PROGRAM)[0].toBase58()
    );
  } catch {
    return [];
  }
}

const WSOL = "So11111111111111111111111111111111111111112";
const QUOTE_MINTS = [
  WSOL,
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
];

const uiAmt = (b: any) => Number(b?.uiTokenAmount?.uiAmountString ?? b?.uiTokenAmount?.uiAmount ?? 0) || 0;
const ownerBalance = (list: any[], owner: string, mint: string) =>
  (list ?? []).filter((b) => b?.owner === owner && b?.mint === mint).reduce((a, b) => a + uiAmt(b), 0);

/**
 * Classify one transaction for a wallet+coin using before/after balances.
 * buy = coin in while SOL/WSOL/USDC/USDT went out; sell = the reverse; anything else (plain transfers) = null.
 */
export function classifySolanaTx(tx: any, wallet: string, mint: string): Trade | null {
  if (!tx?.meta || tx.meta.err) return null;
  const pre = tx.meta.preTokenBalances ?? [];
  const post = tx.meta.postTokenBalances ?? [];
  const coinDelta = ownerBalance(post, wallet, mint) - ownerBalance(pre, wallet, mint);
  if (Math.abs(coinDelta) < 1e-12) return null;

  const keys: string[] = (tx.transaction?.message?.accountKeys ?? []).map((k: any) => (typeof k === "string" ? k : k?.pubkey));
  const idx = keys.indexOf(wallet);
  let solDelta = 0;
  if (idx >= 0) {
    const fee = idx === 0 ? Number(tx.meta.fee ?? 0) : 0;
    solDelta = (Number(tx.meta.postBalances?.[idx] ?? 0) - Number(tx.meta.preBalances?.[idx] ?? 0) + fee) / 1e9;
  }
  let quoteOut = solDelta < -0.0005;
  let quoteIn = solDelta > 0.0005;
  let solTotal = solDelta; // native SOL + wrapped SOL
  let usdTotal = 0; // USDC + USDT
  for (const q of QUOTE_MINTS) {
    const d = ownerBalance(post, wallet, q) - ownerBalance(pre, wallet, q);
    if (d < -1e-9) quoteOut = true;
    if (d > 1e-9) quoteIn = true;
    if (q === WSOL) solTotal += d;
    else usdTotal += d;
  }
  const t = Number(tx.blockTime ?? 0);
  if (coinDelta > 0 && quoteOut) return { t, side: "buy", amount: coinDelta, quoteSol: Math.max(0, -solTotal), quoteUsd: Math.max(0, -usdTotal) };
  if (coinDelta < 0 && quoteIn) return { t, side: "sell", amount: -coinDelta, quoteSol: Math.max(0, solTotal), quoteUsd: Math.max(0, usdTotal) };
  return null; // transfer in/out — not a trade
}

export let lastTradeLookupError = "";

export async function solanaTokenTrades(wallet: string, mint: string): Promise<Trade[] | null> {
  lastTradeLookupError = "";
  const sigs = new Map<string, SigInfo>();
  for (const acct of tokenAccounts(wallet, mint)) {
    let before: string | undefined;
    for (let page = 0; page < CONFIG.profileMaxSigPages; page++) {
      const batch = await getSignatures(acct, before);
      if (batch === null) { lastTradeLookupError = "history lookup failed"; return null; }
      for (const s of batch) if (!s.err) sigs.set(s.signature, s);
      if (batch.length < 1000) break;
      before = batch[batch.length - 1].signature;
    }
  }
  const trades: Trade[] = [];
  for (const sig of sigs.keys()) {
    const r = await getTransactionParsed(sig);
    if (r.failed) { lastTradeLookupError = r.error ?? "transaction lookup failed"; return null; } // retry next run
    if (!r.tx) continue; // provider doesn't have this transaction — skip it rather than fail forever
    const tr = classifySolanaTx(r.tx, wallet, mint);
    if (tr) trades.push(tr);
  }
  return trades.sort((a, b) => a.t - b.t);
}

export async function evmTokenTrades(chainKey: string, wallet: string, token: string): Promise<Trade[] | null> {
  if (!isEvmChain(chainKey)) return null;
  const chain = EVM_CHAINS[chainKey];
  const w = wallet.toLowerCase();
  const trades: Trade[] = [];
  for (let page = 1; page <= CONFIG.profileMaxSigPages; page++) {
    const data = await explorerApiCall(chain, {
      module: "account",
      action: "tokentx",
      address: wallet,
      contractaddress: token,
      sort: "asc",
      page: String(page),
      offset: "1000",
    });
    await sleep(CONFIG.requestDelayMs);
    if (data === null) return page === 1 ? null : trades;
    const rows: any[] = Array.isArray(data?.result) ? data.result : [];
    for (const r of rows) {
      const decimals = Number(r.tokenDecimal ?? 18);
      const amount = Number(r.value) / 10 ** decimals;
      const from = String(r.from).toLowerCase();
      const to = String(r.to).toLowerCase();
      if (from === ZERO_EVM || !(amount > 0)) continue; // mints / airdrops
      if (to === w) trades.push({ t: Number(r.timeStamp), side: "buy", amount });
      else if (from === w) trades.push({ t: Number(r.timeStamp), side: "sell", amount });
    }
    if (rows.length < 1000) break;
  }
  return trades;
}

/** USD price at time t from a [t, price] series (last point at or before t). */
export function priceAt(series: [number, number][], t: number): number {
  if (!series.length) return 0;
  let lo = 0, hi = series.length - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid][0] <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return series[ans][1];
}

export function summarizeTrades(trades: Trade[], series: [number, number][], currentPrice: number): TokenTradeSummary {
  let buys = 0, sells = 0, boughtUsd = 0, soldUsd = 0, boughtAmt = 0, soldAmt = 0;
  for (const tr of trades) {
    const v = tr.amount * priceAt(series, tr.t);
    if (tr.side === "buy") { buys++; boughtUsd += v; boughtAmt += tr.amount; }
    else { sells++; soldUsd += v; soldAmt += tr.amount; }
  }
  const holdingUsd = Math.max(0, boughtAmt - soldAmt) * currentPrice;
  return { buys, sells, boughtUsd, soldUsd, holdingUsd, pnlUsd: soldUsd + holdingUsd - boughtUsd };
}

const GOLDRUSH_PORTFOLIO_CHAIN: Record<string, string> = {
  ethereum: "eth-mainnet",
  base: "base-mainnet",
  robinhood: "robinhood-mainnet",
};

/** USD prices from Jupiter's free price API (50 ids per call). null if the API failed. */
// Jupiter's free price API allows roughly one call a second; parallel portfolio checks used to trip it,
// and one refused chunk threw the whole portfolio away ("port n/a"). Calls are now paced and queued.
let jupQueue: Promise<unknown> = Promise.resolve();
let jupLast = 0;
function jupFetch(ids: string): Promise<any | null> {
  const run = async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const wait = jupLast + 1100 - Date.now();
      if (wait > 0) await sleep(wait);
      jupLast = Date.now();
      try {
        const res = await fetch(`https://lite-api.jup.ag/price/v3?ids=${ids}`, { signal: AbortSignal.timeout(CONFIG.requestTimeoutMs) });
        if (res.ok) return await res.json();
        await sleep(res.status === 429 ? 5000 * (attempt + 1) : 1500 * (attempt + 1));
      } catch {
        await sleep(1500 * (attempt + 1));
      }
    }
    return null;
  };
  const p = jupQueue.then(run, run);
  jupQueue = p.catch(() => null);
  return p;
}

/** Prices for these mints. failed = how many chunks of 50 couldn't be fetched (their tokens are unpriced). */
async function jupiterPricesPartial(mints: string[]): Promise<{ prices: Map<string, number>; failed: number; firstFailed: boolean }> {
  const prices = new Map<string, number>();
  let failed = 0;
  let firstFailed = false;
  for (let i = 0; i < mints.length; i += 50) {
    const chunk = mints.slice(i, i + 50);
    const json = await jupFetch(chunk.join(","));
    if (json === null) {
      failed++;
      if (i === 0) firstFailed = true;
      continue;
    }
    for (const m of chunk) {
      const p = Number(json?.[m]?.usdPrice ?? json?.data?.[m]?.price ?? 0);
      if (p > 0) prices.set(m, p);
    }
  }
  return { prices, failed, firstFailed };
}

async function jupiterPrices(mints: string[]): Promise<Map<string, number> | null> {
  const r = await jupiterPricesPartial(mints);
  return r.failed ? null : r.prices;
}

/** Current SOL price (Jupiter). null if unavailable. */
export async function solUsdNow(): Promise<number | null> {
  const p = await jupiterPrices([WSOL]);
  return p?.get(WSOL) ?? null;
}

/** Current wallet value in USD (tokens with known prices + native coin). null if unavailable. */
export async function portfolioUsd(chain: string, wallet: string): Promise<number | null> {
  return (await portfolioUsdDetailed(chain, wallet)).usd;
}

/** partial = some holdings couldn't be priced/read, so the real value is probably higher. */
/** excludeToken: leave this coin out (the caller already knows its value from the full trade history). */
export async function portfolioUsdDetailed(
  chain: string,
  wallet: string,
  excludeToken?: string
): Promise<{ usd: number | null; partial: boolean; source: string }> {
  if (chain !== "solana") return portfolioEvm(chain, wallet, excludeToken?.toLowerCase());
  const sol = await portfolioSolana(wallet);
  return { usd: sol?.usd ?? null, partial: sol?.partial ?? false, source: "solana rpc" };
}

async function portfolioSolana(wallet: string): Promise<{ usd: number; partial: boolean } | null> {
  const lamports = await rpcCall("getBalance", [wallet]);
  if (lamports === null) return null;
  const holdings = new Map<string, number>();
  let partial = false;
  const programs = TOKEN_PROGRAMS.map((p) => p.toBase58());
  for (const [i, programId] of programs.entries()) {
    const res = await rpcCall("getTokenAccountsByOwner", [wallet, { programId }, { encoding: "jsonParsed" }]);
    if (res === null) {
      if (i === 0) return null; // the main token program holds almost everything
      partial = true; // Token-2022 list missing: value is a lower bound
      continue;
    }
    for (const acc of res?.value ?? []) {
      const info = acc?.account?.data?.parsed?.info;
      const amt = Number(info?.tokenAmount?.uiAmountString ?? info?.tokenAmount?.uiAmount ?? 0);
      if (info?.mint && amt > 0) holdings.set(info.mint, (holdings.get(info.mint) ?? 0) + amt);
    }
  }
  const all = [WSOL, ...[...holdings.keys()].filter((m) => m !== WSOL)];
  if (all.length > 200) partial = true;
  const r = await jupiterPricesPartial(all.slice(0, 200));
  if (r.firstFailed) return null; // no SOL price
  if (r.failed) partial = true;
  const sol = (Number(lamports?.value ?? lamports) / 1e9) * (r.prices.get(WSOL) ?? 0);
  let tokens = 0;
  for (const [m, amt] of holdings) tokens += amt * (r.prices.get(m) ?? 0);
  return { usd: sol + tokens, partial };
}

const WETH_BASE = "0x4200000000000000000000000000000000000006";
let ethUsdCache: number | null | undefined;
async function ethUsd(): Promise<number | null> {
  if (ethUsdCache !== undefined) return ethUsdCache;
  const p = await getTokenPrices("base", [WETH_BASE]);
  ethUsdCache = p?.get(WETH_BASE) ?? null;
  return ethUsdCache;
}

async function portfolioEvm(chain: string, wallet: string, excludeToken?: string): Promise<{ usd: number | null; partial: boolean; source: string }> {
  // 1) GoldRush balances (priced, spam-filtered) while it has credits
  const gr = GOLDRUSH_PORTFOLIO_CHAIN[chain];
  if (gr && goldrushAvailable()) {
    const json = await goldrushFetch(`https://api.covalenthq.com/v1/${gr}/address/${wallet}/balances_v2/?no-spam=true`);
    await sleep(CONFIG.requestDelayMs);
    const items: any[] | undefined = json?.data?.items;
    if (Array.isArray(items)) {
      const kept = items.filter((it) => String(it?.contract_address ?? "").toLowerCase() !== excludeToken);
      return { usd: kept.reduce((sum, it) => sum + (Number(it?.quote) || 0), 0), partial: false, source: "goldrush" };
    }
  }
  // 2) Free: ETH balance from the public node + token balances from the explorer, priced on GeckoTerminal
  let ethAmt: number | null = null;
  if (hasRpc(chain)) {
    try {
      ethAmt = Number(BigInt(await evmRpc(chain, "eth_getBalance", [wallet, "latest"]))) / 1e18;
    } catch {}
  }
  const px = ethAmt !== null && ethAmt > 0 ? await ethUsd() : 0;
  let tokensUsd: number | null = null;
  if (isEvmChain(chain) && EVM_CHAINS[chain].explorer.name.startsWith("Blockscout")) {
    const data = await explorerApiCall(EVM_CHAINS[chain], { module: "account", action: "tokenlist", address: wallet });
    await sleep(CONFIG.requestDelayMs);
    if (Array.isArray(data?.result)) {
      const holdings: { addr: string; amt: number }[] = [];
      for (const t of data.result) {
        const type = String(t?.type ?? "ERC-20").toUpperCase().replace("_", "-");
        if (type !== "ERC-20" || !t?.contractAddress) continue;
        if (String(t.contractAddress).toLowerCase() === excludeToken) continue;
        let raw = 0n;
        try { raw = BigInt(String(t.balance ?? "0")); } catch { continue; }
        if (raw <= 0n) continue;
        holdings.push({ addr: String(t.contractAddress).toLowerCase(), amt: Number(raw) / 10 ** Number(t.decimals || 18) });
      }
      const priced = holdings.length ? await getTokenPriceInfo(GECKO_NETWORK[chain], holdings.slice(0, 60).map((h) => h.addr)) : new Map();
      if (priced) {
        // A bag is only worth what its pools could pay out: cap each token at its total liquidity,
        // and ignore tokens with almost no liquidity (junk/airdrop coins with made-up prices)
        tokensUsd = 0;
        for (const h of holdings) {
          const p = priced.get(h.addr);
          if (!p) continue;
          let v = h.amt * p.price;
          if (p.reserveUsd !== null) {
            if (p.reserveUsd < CONFIG.portfolioMinTokenLiquidityUsd) continue;
            v = Math.min(v, p.reserveUsd);
          } else if (v > CONFIG.portfolioUnverifiedTokenCapUsd) continue;
          tokensUsd += v;
        }
      }
    } else if (data?.status === "0" && /no token/i.test(`${data?.message ?? ""} ${data?.result ?? ""}`)) {
      tokensUsd = 0;
    }
  }
  if (ethAmt === null && tokensUsd === null) return { usd: null, partial: false, source: "none" };
  const usd = (ethAmt ?? 0) * (px ?? 0) + (tokensUsd ?? 0);
  return { usd, partial: ethAmt === null || px === null || tokensUsd === null, source: "free node + explorer" };
}
