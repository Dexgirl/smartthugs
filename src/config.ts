export const CONFIG = {
  // Exclude buys within this many seconds of trading start — sniper/bundler territory
  sniperWindowSec: 90,
  // Only count buys within this many minutes of trading start as "early"
  maxEarlyWindowMin: 60,
  // Wallet must have existed at least this long before the buy, else it's
  // treated as a freshly funded/bundled wallet
  minWalletAgeSec: 600,
  // Wallets transacting faster than this many txs/day are dropped as bots
  maxTxsPerDay: 150,
  // Solana traders using Axiom/Photon etc. are busier — separate bot limit for Solana wallets
  solanaMaxTxsPerDay: 600, // was 500 until 18 Nov (real holders sat at 505–531; bot groups at 570–1,000+)
  // Solana: transactions per batched request when parsing via standard RPC
  solanaTxBatchSize: 10,
  // A wallet must qualify as an early buyer on at least this many winner tokens
  minAppearances: 3,
  // Courtesy delay between API calls, ms
  requestDelayMs: 250,
  // Give up on any single request after this long (then retry)
  requestTimeoutMs: 20000,
  // How many wallets to check at once on GoldRush (free tier allows 4 requests/sec)
  goldrushConcurrency: 5,
  // Free public EVM nodes (src/rpc.ts): min gap between calls per chain, and calls per batch request
  evmRpcIntervalMs: 120,
  evmRpcBatchSize: 20,
  // Wallet checks run this many at a time
  walletCheckConcurrency: 3,
  // If contract status can't be checked, treat an address as a pool/router when it sent the coin to
  // at least this many different wallets AND received it from at least this many
  venueGuessMinCounterparties: 20,
  // EVM: only senders that appear at least this many times get checked for being a pool/router/launchpad
  minFromCountForContractCheck: 3,
  // Cluster flag: two wallets are linked if they entered at least this many of the same tokens...
  clusterMinMatches: 2,
  // ...within this many seconds of each other
  clusterMaxGapSec: 90,

  // ---- Low-mcap / dip buyer finder ----
  // Market cap bands (USD) that count as a low-mcap / dip buy
  dipBandsUsd: [
    [3000, 5000],
    [10000, 40000],
    [40000, 50000],
    [50000, 100000],
  ] as [number, number][],
  // Extra bands for specific chains (added on top of dipBandsUsd)
  dipExtraBandsByChain: {
    robinhood: [[100000, 500000]],
    base: [[100000, 500000]],
    solana: [[100000, 500000]],
  } as Record<string, [number, number][]>,
  // Only count buys after the coin migrated to a DEX...
  dipAfterMigration: true,
  // ...and after its DexScreener profile was paid ("DEX paid"), if it has one
  dipAfterDexPaid: true,
  // A wallet must have a dip buy on at least this many different winners
  dipMinAppearances: 2,
  // GeckoTerminal keyless API allows ~10 calls/minute
  geckoDelayMs: 6500,
  // With a free CoinGecko Demo key (COINGECKO_API_KEY in .env): 30 calls/minute
  geckoDelayMsWithKey: 2200,
  // Pass 1: 15-minute candles over the whole life (1 call ≈ 10 days) — max calls per pool
  coarseCallsPerPool: 10,
  // Pass 2: 1-minute candles only near your bands (1 call ≈ 16 hours) — max calls per pool
  fineCallsPerPool: 30,
  // Pools charted per token (launch pool + most liquid ones)
  maxPoolsPerToken: 3,
  // Solana: max pages of 1,000 signatures to walk back per pool
  solanaMaxSigPages: 200,

  // ---- Wallet profiles (run inside dip-report, cached) ----
  // Keep only wallets with more buys than sells across their winners (accumulators / DCA)
  requireMoreBuysThanSells: true,
  // Keep only wallets profitable overall on their winners (sells + current holdings - cost)
  requireProfitable: true,
  // "Big wallet" tier (listed first): portfolio at least this much...
  bigWalletPortfolioUsd: 1000,
  // ...or an average buy at least this big (filters out micro-DCA bots)
  bigWalletAvgBuyUsd: 250,
  // Micro-buy bots: this many buys or more with an average buy under microBotMaxAvgUsd...
  microBotMinBuys: 50,
  microBotMaxAvgUsd: 20,
  // ...or more than this many buys on a single coin
  maxBuysPerCoin: 150,
  // Addresses holding more than this are exchanges / protocols / vaults, not traders
  maxPortfolioUsd: 50_000_000,
  // EVM portfolio (free path): skip tokens whose pools hold less than this (junk with made-up prices)...
  portfolioMinTokenLiquidityUsd: 1000,
  // ...and when liquidity is unknown, skip any single token valued above this
  portfolioUnverifiedTokenCapUsd: 100000,
  // Solana RPC: min gap between calls across all workers (keeps free tiers happy)
  solanaRpcIntervalMs: 110,
  // Optional hard cut-offs (0 = keep everyone, just rank them)
  minPortfolioUsd: 0,
  minInvestedUsd: 0,
  // Max pages of 1,000 txs read per wallet per coin (more = probably a bot)
  profileMaxSigPages: 3,
  // Wallets profiled at once (Helius free tier is rate-limited — keep low)
  profileConcurrency: 2,
  // Helius parse API: min gap between calls (free tier is tightly rate-limited)
  heliusParseIntervalMs: 900,

  // ---- Radar (npm run radar: all ticker reports combined) ----
  // Profitable on 2+ coins counts as a repeat winner once total profit reaches this
  radarRepeatMinUsd: 5000,
  // "Big entry": put at least this much into one coin...
  radarBigEntryUsd: 1000,
  // ...and is in profit on it, or still holding at least this much
  radarBigHoldingUsd: 500,

  // ---- Alert bot ----
  // Watchlist files to follow (re-read every cycle, so re-exporting updates the bot)
  alertWatchlists: ["./watchlist-dip.json", "./watchlist-coin-*.json", "./watchlist-radar.json"],
  // EVM chains to watch for every EVM wallet
  alertEvmChains: ["robinhood", "base"],
  // Chains read straight from a node (eth_getLogs) instead of the explorer — avoids explorer bot-blocking
  alertEvmViaRpc: ["base", "robinhood"],
  // Wallets per eth_getLogs request (public nodes cap how many addresses one filter can hold)
  alertLogTopicBatch: 200,
  // "Bulk" wallets (radar big entries): alert only on buys at least this big...
  alertBulkMinBuyUsd: 500,
  // ...and, where each wallet needs its own lookup (Solana), check them every this many cycles
  alertBulkEveryCycles: 6,
  // Crowd alert: this many different watched wallets buying the same coin...
  alertCrowdMin: 3,
  // ...within this many minutes
  alertCrowdWindowMin: 60,
  // Seconds between checks
  alertPollSeconds: 30,
  // Solana wallets are checked one request each, so they're checked less often than every round to keep the
  // free RPC credits alive (18 Nov: ~1M requests/day at every round). With 30s rounds: main ~2 min, big entries ~12 min
  alertSolanaEveryCycles: 4,
  alertSolanaBulkEveryCycles: 24,
  // Skip buys smaller than this (USD)
  alertMinBuyUsd: 20,
  // Alert on tokens with no price on GeckoTerminal (usually spam airdrops)
  alertUnpriced: false,
  // One alert per cluster per coin within this window
  alertClusterDedupMin: 30,
  // One alert per wallet per coin within this window (DCA buys)
  alertWalletDedupMin: 10,

  // ---- Single-coin tracker (npm run coin) ----
  // How many of the first buyers to list as "early buyers"
  coinEarlyCount: 100,
  // How many top-profit traders to list
  coinTopTraders: 50,
  // Ignore traders who put in less than this (USD) when ranking profit
  coinMinBuyUsd: 50,
  // Stop reading history after this many transfers (very busy coins)
  coinMaxTransfers: 300000,
  // Trading style labels. CONVICTION = sold at most this share of the coins they bought...
  convictionMaxSoldShare: 0.5,
  // ...and isn't a frequent seller: 3+ sells AND more than this many sells per buy counts as "trades in & out"
  convictionMaxSellsPerBuy: 0.34,
  // Recommended wallets must have made more buys than sells? Off since 18 Nov (Idarastar): profitable wallets
  // that sold in many pieces are let in too, as swing traders
  coinRequireMoreBuys: false,
  // "Still trading" = made a trade (any coin) within this many days. Wallets idle longer are left out
  coinActiveDays: 30,
  // Traded within this many days = ✅ (recent); between this and coinActiveDays = 🕐 (quiet, still kept)
  coinRecentDays: 3,
  // Solana coins: transactions read per run (progress is saved; run again to continue). --all reads everything
  coinSolanaBatchTxs: 50000,
  // Solana coins older than this many days are read in "sampled" mode: launch period + last few days +
  // top holders, then each candidate wallet's own history (exact profits without reading millions of txs)
  coinSolanaFullReadDays: 14,
  // Sampled mode: hours after launch read for early buyers, how many of them to profile...
  coinSolanaEarlyHours: 6,
  coinSolanaEarlyCandidates: 300,
  // ...never more than this many launch-period transactions (very busy launches)
  coinSolanaEarlyMaxTxs: 30000,
  // ...and days of recent trading read for active traders (at most coinSolanaRecentMaxTxs of the latest
  // transactions), how many of them to profile (by volume)
  // Revived coins (quiet launch, real run later): the first hour with at least this share of the busiest
  // hour's trading volume counts as "trading took off", and its first buyers are read too
  coinSolanaBreakoutVolumeShare: 0.05,
  coinSolanaRecentDays: 7,
  coinSolanaRecentMaxTxs: 15000,
  coinSolanaRecentCandidates: 150,
  // Sampled mode: a wallet with more transactions than this on one coin is a bot — skipped without reading them
  coinSolanaMaxWalletTxs: 500,
  // Multiplier on Solana retry waits (tests set this to 0)
  solanaRetryScale: 1,
  // Hours after launch charted minute-by-minute (for exact early entry prices)
  coinFineHours: 48,
};
