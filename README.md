# SmartThugs 🐆

**An AI agent that finds Solana smart money, checks every coin they ape, and copy-trades them live with paper money, so you can see if following them actually pays before you risk a cent.**

- **Live app:** https://smartthugs.xyz (dashboard: https://smartthugs.xyz/app)
- **Demo video:** https://youtu.be/aPoVnntjNlw
- **Track:** Long Tail hackathon (Superteam Earn × CoinGecko API), AI Agents

> Simulated trades only. No private keys, no real orders. Not financial advice.

**Judges, 2-minute check:**
1. Open https://smartthugs.xyz/app: the agent's live paper account, every trade and every skipped signal with its reason.
2. Click **Check a coin**, paste any Solana CA (pump.fun coins work great) and get the verdict, chart and wallets to copy.
3. Run it yourself: [Run it yourself](#run-it-yourself) (Node 22 or Docker, three npm scripts).

---

## The problem

Everyone on CT says "just copy the smart wallets". But which wallets? Half the "top traders" on any memecoin are snipers, bundles, bots or the dev. And even a real winner can be a bad copy if you get in late and pay the slippage.

**Who it's for:** Solana memecoin traders who copy wallets from GMGN, Axiom or CT callouts and keep getting exit-liquidity'd.

SmartThugs answers one question for a memecoin trader: **"If I had copied these wallets, would I be up or rekt?"** It does it live, on chain, with real CoinGecko prices, and shows its receipts for every trade.

## What it does

1. **Finds them.** It builds a list of real smart-money wallets from on-chain data, ranked by profit, repeat wins and early entries. Snipers, bots, bundles and devs are left out.
2. **Checks them.** When a followed wallet buys, the agent checks the coin before it copies anything. The rug check, smart money and momentum checks all use CoinGecko on-chain data. If the coin looks bad, the agent skips it and logs why.
3. **Copies them.** If the coin passes, the agent opens a paper trade at the real CoinGecko on-chain price, plus modelled slippage and fees. It sells when the wallet sells, at take-profit or stop-loss, or after a set time.
4. **Shows the receipts.** The dashboard shows the paper balance, returns over time, every trade and every skipped signal with its reason. Every trade and every coin scorecard has a source line: the CoinGecko endpoint behind it, when it was fetched, and a Solscan link to the wallet's transaction (or the token).

Anyone can also paste any contract address into **Check a coin** and get:
- a scorecard with a panther mood: Looks bullish, Mid, Looks weak or Rug risk
- the price or market cap chart, as candles or a line
- **Wallets to copy:** up to 50 top-profit wallets, plus the first 50 *real* buyers after launch

## Why it's an agent (acts on its own, grounded in data)

SmartThugs runs by itself, 24/7, with no human in the loop. The live one has been running on a server since 7 Dec 2026.

| Step | What the agent does on its own |
|---|---|
| **Watch** | Holds a Solana websocket on each followed wallet and sees a buy or sell in about 1 second. |
| **Decide** | Scores the coin on CoinGecko on-chain data (rug check, smart money, momentum, liquidity, market cap) and applies its rules: min leader buy, lowest scorecard, min liquidity, max slippage, max open bags, cooldown. |
| **Act** | Opens a paper trade at the live CoinGecko on-chain price plus modelled slippage and fees, or skips it. |
| **Manage** | Rechecks open bags every 30s. Sells at take-profit or stop-loss, after the max hold time, or when the wallet it copied sells. |
| **Explain** | Writes every trade and every skip, with the numbers it used, to `agent-data/trades.jsonl` and `signals.jsonl`. The dashboard shows a source line on each one (endpoint, fetch time, Solscan tx) and the full numbers under "Where the numbers come from". |

## What the AI decides vs what the rules decide

Short version: **the AI never touches a price, a score or a trade.** Every number and every buy or sell comes from fixed rules in the code, run on CoinGecko and Solana data. The AI only writes words, and only in one place.

| Part | Decided by | How |
|---|---|---|
| Which wallets to follow | **Rules** | Ranked by profit, repeat wins and early entries from on-chain data. Snipers, bots, bundles and devs are filtered out by fixed thresholds. |
| What a wallet bought or sold | **Code** | Read straight from the Solana transaction's balance changes. |
| Coin scorecard (rug check, smart money, momentum, verdict) | **Rules** | Fixed thresholds on CoinGecko on-chain data (`src/analyze-ca.ts`, `scorecardOf`). The dashboard says "scored by fixed rules, not AI". |
| Copy it or skip it | **Rules** | The settings table below: min leader buy, lowest scorecard, min liquidity, max slippage, max open bags, cooldown. |
| Entry and exit prices | **CoinGecko** | Live on-chain token price, plus modelled slippage and fees. Never estimated by a model. |
| When to sell | **Rules** | Leader sells, take-profit, stop-loss or max hold time. |
| Wallets to copy lists | **Rules** | CoinGecko top traders, and early buyers read from the chain. |
| **AI deep dive** (coin page, optional, on click) | **AI** | Grok finds recent X posts about the coin. Claude writes what it is, the narrative, bull and bear case and catalysts. It's labelled "AI-written, can be wrong". |

Guard rails on the AI deep dive:
- The numbers in its header (price, market cap, liquidity, volume, scorecard) come from the code, not from the AI.
- The credibility checks are worked out by code. Only the product check comes from Claude.
- X posts and websites are treated as untrusted data. Every @handle it cites is checked against posts we actually read, and anything else is dropped.
- It is capped (30-minute cache, max 100 fresh reports a day) and never says buy or sell.
- It has no effect on the agent. The agent never reads it.

The live results are real paper trades, logged as they happen, never backfilled or edited.

## Limitations (read this first)

- **Paper trading only, not financial advice.** No private keys, no real orders, no real money. A good paper record does not mean you'd make money copying these wallets.
- **Fills are modelled, not real.** Slippage and fees are an estimate from trade size vs liquidity. A real swap on a thin pool can fill worse.
- **Prices are checked every 30 seconds.** A take-profit or stop-loss can trigger later, and at a different price, than it would with a live bot. Memecoins can move a lot in 30 seconds.
- **Copying has a delay.** The agent sees a wallet's trade about 1 second after the block (each trade shows its delay). The wallet always gets in first.
- **Filters are rules of thumb.** The sniper, bot, bundle and dev filters and the rug check catch common patterns, not every one. A coin can pass the scorecard and still rug.
- **The wallet list is ours.** It comes from coins we scanned, so it misses lots of good wallets, and past wins don't promise future ones.
- **Small sample.** The live account has run since 7 Dec 2026, which is not long enough to prove anything.
- **You trust our server for the history.** Trades are append-only log files on our server, with each wallet transaction checkable on Solscan. The log itself is not hash-chained yet.
- **Solana only for the agent.** Check a coin works on other chains, with less data.
- **The AI deep dive can be wrong,** and X posts about a coin can be paid shills.

## Built during the hackathon (from 1 Dec 2026)

SmartThugs is built on top of my older wallet tracker (`early-wallet-tracker`). The tracker is the groundwork: it reads a coin's history and scores the wallets that traded it (`src/index.ts`, `coin.ts`, `radar.ts`, `alerts.ts`, `export-wallets.ts`, `solana-history.ts`, `helius.ts`, `gecko.ts` and the files they use).

**Everything below is new and built for this hackathon:**

| What | Files |
|---|---|
| **Live copy-trading agent.** Follows the top 50 wallets over a Solana websocket, checks each buy, and paper trades at CoinGecko prices with slippage and fees. It logs every trade and skip with its reason. | `src/agent.ts` |
| **Coin scorecard + AI deep dive.** Paste any CA to get rug check, smart money, momentum, top traders and holders. The deep dive adds X posts and a bull/bear write-up. | `src/analyze-ca.ts`, `src/ca-report.ts` |
| **Early entry finder.** Finds the first 50 real buyers after launch. Snipers (under 90s), bundles, bots, the dev and buys under $5 are left out. Partial results stream in while it reads. | `src/early.ts` |
| **SmartThugs API.** Agent, trades, signals, settings, wallets, analyze, report and early endpoints. Every response carries an `attribution` field. | `src/api.ts` |
| **Website + dashboard.** The home page has a scroll story. The dashboard has the live agent recap with a mood card, red/green candle charts, Candles/Line and MCap/Price toggles, Wallets to copy (copy, copy all, GMGN links) and a light/dark theme. | `web/home.html`, `web/index.html`, `web/terms.html` |
| **Secure web server.** The browser never sees API keys. Settings can only be changed by an admin wallet that signs in with Phantom. Visitors are rate limited. | `src/dashboard.ts` |
| **Installable phone app (PWA).** Install it on Android and iPhone, with an offline page. Live data is never cached. | `web/manifest.webmanifest`, `web/sw.js`, `web/offline.html` |

## How the CoinGecko API is used

CoinGecko data drives the whole product. Every price, chart, score and wallet ranking you see starts with a CoinGecko call. Everything uses the CoinGecko API (Analyst plan, `pro-api.coingecko.com`, header `x-cg-pro-api-key`).

| Endpoint | Used for |
|---|---|
| `GET /onchain/simple/networks/solana/token_price/{addresses}` | The agent's paper-trade prices, market cap and liquidity, which set its slippage. Checked every 30s for open positions. |
| `GET /onchain/networks/{net}/tokens/{ca}?include=top_pools` | Coin stats: price, market cap, FDV, volume, liquidity and main pool. |
| `GET /onchain/networks/{net}/tokens/{ca}/info` | Rug check: mint and freeze authority, holders, top-10 share, honeypot flags. |
| `GET /onchain/networks/{net}/tokens/{ca}/top_traders` | **Wallets to copy → Top profit:** 50 top traders by realised PnL, with bots marked. |
| `GET /onchain/networks/{net}/tokens/{ca}/top_holders` | Holder concentration and smart-money holders. |
| `GET /onchain/networks/{net}/tokens/{ca}/trades` | The last 24h of trades: buy/sell pressure and smart money moving in or out. |
| `GET /onchain/networks/{net}/pools/{pool}/ohlcv/{tf}` | The coin chart (candles or line, price or market cap). |
| `GET /onchain/networks/{net}/tokens/{ca}/pools` | Launch time, used by the early entry finder (it uses the first pool's creation time). |
| `GET /onchain/search/pools` | Works out which chain a pasted 0x address is on. |
| `GET /coins/solana/market_chart` | SOL→USD history, so early buys paid in SOL get the right dollar value. |

**The rules I follow:**
- Responses are cached for at most 24h; most caches last 2 to 30 minutes.
- No keys in the code or the browser, and API calls happen server-side only.
- Rate limits are set per visitor, so nobody can drain the key.
- No CoinGecko data is committed to this repo: data folders are in `.gitignore`.
- Attribution is on every screen with data ("Data powered by CoinGecko", "On-chain data provided by GeckoTerminal", with the official logos and links). It also appears in every API response's `attribution` field. Coins CoinGecko doesn't list fall back to DexScreener, which is credited.

## How Solana is used

- **Live wallet watching:** the agent opens one Solana websocket (`logsSubscribe`) per followed wallet. It reads each new transaction (`getTransaction`) within seconds to see what the wallet bought or sold.
- **On-chain wallet research:** wallet scores and early buyers come from real Solana transactions. The early entry finder uses `getSignaturesForAddress` and Helius parsed transactions, 100 at a time. It finds the buyer (`feePayer`) and spots bundles: other wallets that get the coin and pay SOL in the same transaction.
- **Rug checks:** mint and freeze authority come from the token's on-chain info.
- **Sign in with a Solana wallet:** the admin signs a one-time message with Phantom (`signMessage`). The server checks the ed25519 signature against `ADMIN_WALLETS` before it lets anyone change the agent's settings. No transaction and no funds are involved.

## Screenshots

![SmartThugs home](docs/screenshots/home.png)

**The live agent:** paper balance, returns over time and the coins it aped, with the agent's mood up top.

![Live agent](docs/screenshots/agent.png)

**Check a coin:** the chart (MCap/Price, Candles/Line) and the verdict: panther mood plus rug check, smart money and momentum.

![Check a coin](docs/screenshots/coin.png)

**Wallets to copy, Early entry tab:** the first real buyers after launch, with snipers, bots, the dev and dust buys left out.

<img src="docs/screenshots/wallets.png" alt="Wallets to copy" width="360">

## How it works

```
Solana websocket ──▶ src/agent.ts ──▶ agent-data/ (state, trades.jsonl, signals.jsonl)
  (followed wallets)      │  checks each buy with src/analyze-ca.ts (CoinGecko)
                          │  prices each paper trade with CoinGecko token_price
                          ▼
                     src/api.ts  :8787  (reads agent-data, runs analyze / report / early)
                          ▲  x-api-key
                     src/dashboard.ts  :3000  (serves web/, proxies /api/*, Phantom admin sign-in)
                          ▲  HTTPS (Caddy)
                     browser / installed phone app
```

## Run it yourself

You need **Node 22+** and these keys in `.env` (copy `.env.example`):
- `COINGECKO_PRO_API_KEY`
- `HELIUS_API_KEY`
- `API_KEY`: any long random string
- `ADMIN_WALLETS`: your public Solana address (optional)

```bash
git clone https://github.com/Dexgirl/smartthugs.git
cd smartthugs
npm install
cp .env.example .env        # then open .env and fill in your keys
```

**1. Get some wallets to follow.** The agent follows `wallets.json`. Build it from any coins you like:
```bash
npm run coin -- <solana mint>          # reads the coin's buyers and scores them (repeat for a few coins)
npx tsx src/export-wallets.ts          # writes wallets.json
```
For a quick start you can skip this. Run `npm run agent` once: it creates `agent-settings.json` and stops because it has no wallets yet. Put a few Solana wallet addresses in `followWallets` in that file, then start it again.

**2. Start the three parts** (in three terminals, or with pm2):
```bash
npm run agent   # the live paper-trading agent   (= npx tsx src/agent.ts)
npm run api     # the API on :8787                (= npx tsx src/api.ts)
npm run web     # the website on http://localhost:3000 (= npx tsx src/dashboard.ts)
```
Or all three in one go: `npm run all`.

Open http://localhost:3000. **Check a coin** works right away. The live agent fills in as followed wallets trade.

Handy agent commands:
```bash
npx tsx src/agent.ts --status   # balance, open bags, last trades
npx tsx src/agent.ts --reset    # fresh paper account (the old one is backed up)
```

### With Docker

```bash
cp .env.example .env        # fill in your keys
docker compose up --build   # → http://localhost:3000
```
This runs the agent, API and website in one container. The agent's paper account and caches are kept in `./agent-data`, `./coin-data` and `./ca-analysis`. If `wallets.json` is in the folder when you build, it goes into the image.

### Agent settings

`agent-settings.json` is picked up while the agent runs. An admin can also change it from the dashboard after signing in with Phantom. Defaults:

| Setting | Default |
|---|---|
| Starting balance | $1,000 |
| Bet size | $50 |
| Max open bags | 8 |
| Ignore leader buys under | $100 |
| Lowest scorecard copied | Mid |
| Skipped | Rug risk |
| Min liquidity | $10k |
| Take profit | +100% |
| Stop loss | −35% |
| Max hold time | 48h |
| Copies the leader's sells | 25%+ |
| Fees | 1% swap fee + $0.05 network fee |
| Slippage | 0.5% base + size vs liquidity, max 15% |

## Credits

- Data powered by [CoinGecko](https://www.coingecko.com/en/api?utm_source=smartthugs) · On-chain data provided by [GeckoTerminal](https://www.geckoterminal.com/?utm_source=smartthugs)
- Some coins: data from [DexScreener](https://dexscreener.com)
- Solana RPC and parsed transactions by [Helius](https://helius.dev)
- Panther art and logo: SmartThugs

## Disclaimer

SmartThugs is a demo. All trades are simulated with paper money. Nothing here is financial advice. Market data belongs to CoinGecko and its sources; see [/terms](https://smartthugs.xyz/terms).
