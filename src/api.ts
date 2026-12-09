/**
 * Small web API for SmartThugs (front end / agent). Separate from the tracker: it only reads files.
 *
 *   npx tsx src/api.ts            → listens on port API_PORT (default 8787)
 *
 *   GET /analyze?ca=<CA>[&chain=base]   paste-a-CA analysis, any chain (see src/analyze-ca.ts)
 *   GET /analyze/<CA>                   same thing
 *   GET /report?ca=<CA>[&chain=base]    full coin report: chart, scorecard, credibility, team, narrative,
 *                                       bull/bear case, catalysts (X API + Claude; see src/ca-report.ts). Slower (10-40s)
 *   GET /early?ca=<solana mint>         first 50 wallets that bought after launch (src/early.ts). The first read of a
 *                                       coin can take a minute: answers 202 {status:"reading", partial} until it's ready
 *   GET /wallets[?limit=100&minScore=50] our Solana smart wallets (wallets.json from export-wallets.ts)
 *   GET /health                         is it up (and whether the trading agent is running)
 *
 *   Live demo trading agent (src/agent.ts, simulated money) — read from agent-data/:
 *   GET  /agent                         paper account: equity, cash, PnL, open positions, stats, equity history
 *   GET  /agent/trades[?limit=100]      latest paper trades, newest first, each with its reason and price source
 *   GET  /agent/signals[?limit=100]     latest signals from followed wallets: copied or skipped, and why
 *   GET  /agent/settings                the agent's settings (agent-settings.json)
 *   POST /agent/settings                change settings (JSON body with only the keys to change); needs API_KEY
 *
 * Every JSON response carries an "attribution" field (CoinGecko / GeckoTerminal / DexScreener credits).
 *
 * Optional .env settings: API_PORT, API_KEY (if set, callers must send it as the x-api-key header or ?key=),
 * API_CORS_ORIGIN (which website may call it from the browser; default any).
 * Each caller (IP) gets at most RATE_PER_MIN analyses and REPORT_RATE_PER_MIN reports a minute, so nobody can drain
 * the API credits (reports also have a daily cap and a 30-minute cache in src/ca-report.ts).
 */
import { createServer, type IncomingMessage, type ServerResponse } from "http";
import { readFileSync, writeFileSync, existsSync, statSync, openSync, readSync, closeSync, renameSync } from "fs";
import { config as loadEnv } from "dotenv";
import { analyzeCa, CaError } from "./analyze-ca.js";
import { buildReport } from "./ca-report.js";
import { earlyBuyers, earlyProgress, EarlyError } from "./early.js";

loadEnv();
const PORT = Number(process.env.API_PORT || 8787);
const API_KEY = process.env.API_KEY || "";
const ORIGIN = process.env.API_CORS_ORIGIN || "*";
const RATE_PER_MIN = 20;
const REPORT_RATE_PER_MIN = 5;
const WALLETS_FILE = "./wallets.json";
const AGENT_STATE = "./agent-data/state.json";
const AGENT_TRADES = "./agent-data/trades.jsonl";
const AGENT_SIGNALS = "./agent-data/signals.jsonl";
const AGENT_SETTINGS = "./agent-settings.json";

// Credits required by the CoinGecko API terms, sent with every response so every screen can show them
const ATTRIBUTION = {
  coingecko: { text: "Powered by CoinGecko", url: "https://www.coingecko.com/en/api" },
  geckoterminal: { text: "On-chain data provided by GeckoTerminal", url: "https://www.geckoterminal.com" },
  dexscreener: { text: "Some data provided by DexScreener (chains CoinGecko doesn't list)", url: "https://dexscreener.com" },
  solana: "Wallet activity read from Solana mainnet",
  disclaimer: "Data belongs to its providers. Agent trades are simulated with paper money. Nothing here is financial advice.",
};

/** The last `limit` lines of a .jsonl file, newest first (reads at most the last 2 MB) */
function tailJsonl(file: string, limit: number): any[] {
  if (!existsSync(file)) return [];
  const size = statSync(file).size;
  const len = Math.min(size, 2_000_000);
  const buf = Buffer.alloc(len);
  const fd = openSync(file, "r");
  readSync(fd, buf, 0, len, size - len);
  closeSync(fd);
  const lines = buf.toString("utf-8").split("\n").filter(Boolean);
  if (len < size) lines.shift(); // first line may be cut
  const out: any[] = [];
  for (const l of lines.slice(-limit).reverse()) {
    try {
      out.push(JSON.parse(l));
    } catch {}
  }
  return out;
}

function agentState() {
  if (!existsSync(AGENT_STATE)) return null;
  const st = JSON.parse(readFileSync(AGENT_STATE, "utf-8"));
  const open = (st.open ?? []).map((p: any) => {
    const valueUsd = p.tokens * p.lastPriceUsd;
    return { ...p, valueUsd: Math.round(valueUsd * 100) / 100, unrealizedPnlUsd: Math.round((valueUsd - p.costUsd) * 100) / 100, changePct: Math.round((p.lastPriceUsd / p.fillPriceUsd - 1) * 10000) / 100 };
  });
  const equity = st.cashUsd + open.reduce((s: number, p: any) => s + p.valueUsd, 0);
  const closed = (st.wins ?? 0) + (st.losses ?? 0);
  const ageSec = (Date.now() - Date.parse(st.updatedAt)) / 1000;
  return {
    ...st,
    open,
    equityUsd: Math.round(equity * 100) / 100,
    totalPnlUsd: Math.round((equity - st.startingBalanceUsd) * 100) / 100,
    totalPnlPct: Math.round((equity / st.startingBalanceUsd - 1) * 10000) / 100,
    winRatePct: closed ? Math.round(((st.wins ?? 0) / closed) * 1000) / 10 : null,
    running: ageSec < 120, // the agent saves at least every price check (30 s)
  };
}

/** Settings the dashboard may change, with allowed ranges. Anything else is refused. */
const SETTING_RULES: Record<string, { type: "number" | "boolean" | "string" | "wallets"; min?: number; max?: number; values?: string[] }> = {
  paused: { type: "boolean" },
  followTop: { type: "number", min: 0, max: 200 },
  minWalletScore: { type: "number", min: 0, max: 100 },
  followWallets: { type: "wallets" },
  ignoreWallets: { type: "wallets" },
  positionSizeUsd: { type: "number", min: 1, max: 100_000 },
  maxOpenPositions: { type: "number", min: 1, max: 50 },
  minLeaderBuyUsd: { type: "number", min: 0, max: 1_000_000 },
  minScorecard: { type: "string", values: ["weak", "mixed", "strong"] },
  minLiquidityUsd: { type: "number", min: 0, max: 100_000_000 },
  maxMarketCapUsd: { type: "number", min: 0, max: 1e12 },
  reentryCooldownMin: { type: "number", min: 0, max: 10_080 },
  takeProfitPct: { type: "number", min: 1, max: 10_000 },
  stopLossPct: { type: "number", min: -99, max: -1 },
  maxHoldHours: { type: "number", min: 0, max: 720 },
  copySells: { type: "boolean" },
  copySellMinPct: { type: "number", min: 1, max: 100 },
};
const SOL_ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
function checkSettings(body: any): { ok: true; changes: Record<string, unknown> } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Send a JSON object of settings to change" };
  const changes: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    const r = SETTING_RULES[k];
    if (!r) return { ok: false, error: `"${k}" can't be changed here` };
    if (r.type === "boolean" && typeof v !== "boolean") return { ok: false, error: `${k} must be true or false` };
    if (r.type === "number" && (typeof v !== "number" || !Number.isFinite(v) || v < r.min! || v > r.max!)) return { ok: false, error: `${k} must be a number from ${r.min} to ${r.max}` };
    if (r.type === "string" && !r.values!.includes(v as string)) return { ok: false, error: `${k} must be one of ${r.values!.join(", ")}` };
    if (r.type === "wallets" && (!Array.isArray(v) || v.length > 200 || !v.every((a) => typeof a === "string" && SOL_ADDR.test(a)))) return { ok: false, error: `${k} must be a list of up to 200 Solana addresses` };
    changes[k] = v;
  }
  return { ok: true, changes };
}

async function readBody(req: IncomingMessage, max = 20_000): Promise<string> {
  let s = "";
  for await (const chunk of req) {
    s += chunk;
    if (s.length > max) throw new Error("too big");
  }
  return s;
}

const hits = new Map<string, number[]>();
function allowed(ip: string, perMin = RATE_PER_MIN) {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= perMin) {
    hits.set(ip, recent);
    return false;
  }
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return true;
}

let walletsCache: { mtime: number; data: any } | null = null;
function wallets() {
  if (!existsSync(WALLETS_FILE)) return null;
  const mtime = statSync(WALLETS_FILE).mtimeMs;
  if (!walletsCache || walletsCache.mtime !== mtime) walletsCache = { mtime, data: JSON.parse(readFileSync(WALLETS_FILE, "utf-8")) };
  return walletsCache.data;
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": ORIGIN,
    "access-control-allow-headers": "content-type, x-api-key",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "cache-control": "no-store",
  });
  if (body === null) return res.end();
  res.end(JSON.stringify(body && typeof body === "object" && !Array.isArray(body) ? { ...body, attribution: ATTRIBUTION } : body));
}

const ipOf = (req: IncomingMessage) =>
  String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() || req.socket.remoteAddress || "unknown";

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "OPTIONS") return send(res, 204, null);
  const isSettingsPost = req.method === "POST" && url.pathname === "/agent/settings";
  if (req.method !== "GET" && !isSettingsPost) return send(res, 405, { error: "GET only (POST only for /agent/settings)" });
  if (url.pathname === "/" || url.pathname === "/health") {
    const ag = existsSync(AGENT_STATE) ? agentState() : null;
    return send(res, 200, {
      ok: true,
      agent: ag ? { running: ag.running, feedConnected: ag.feed?.connected ?? false, updatedAt: ag.updatedAt } : null,
      endpoints: ["/analyze?ca=<CA>&chain=<optional>", "/report?ca=<CA>&chain=<optional>", "/early?ca=<solana mint>", "/wallets?limit=&minScore=", "/agent", "/agent/trades?limit=", "/agent/signals?limit=", "/agent/settings", "/health"],
    });
  }
  if (API_KEY && req.headers["x-api-key"] !== API_KEY && url.searchParams.get("key") !== API_KEY) {
    return send(res, 401, { error: "Missing or wrong API key" });
  }

  // ---- live demo trading agent ----
  if (url.pathname === "/agent" || url.pathname === "/agent/") {
    const st = agentState();
    if (!st) return send(res, 404, { error: "The agent hasn't run yet — start it: npx tsx src/agent.ts" });
    return send(res, 200, st);
  }
  if (url.pathname === "/agent/trades" || url.pathname === "/agent/signals") {
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") || 100)));
    const file = url.pathname.endsWith("trades") ? AGENT_TRADES : AGENT_SIGNALS;
    const items = tailJsonl(file, limit);
    return send(res, 200, { count: items.length, items });
  }
  if (url.pathname === "/agent/settings") {
    if (!existsSync(AGENT_SETTINGS)) return send(res, 404, { error: "No agent-settings.json yet — start the agent once" });
    const current = JSON.parse(readFileSync(AGENT_SETTINGS, "utf-8"));
    if (req.method === "GET") return send(res, 200, { settings: current, editable: Object.keys(SETTING_RULES) });
    if (!API_KEY) return send(res, 403, { error: "Set API_KEY in .env to allow changing settings" });
    if (!allowed(`settings:${ipOf(req)}`, 10)) return send(res, 429, { error: "Too many changes — max 10 a minute" });
    let body: any;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return send(res, 400, { error: "Body must be JSON" });
    }
    const c = checkSettings(body);
    if (!c.ok) return send(res, 400, { error: c.error });
    const next = { ...current, ...c.changes };
    writeFileSync(AGENT_SETTINGS + ".tmp", JSON.stringify(next, null, 2) + "\n");
    renameSync(AGENT_SETTINGS + ".tmp", AGENT_SETTINGS); // the agent picks the change up on its own
    console.log(`${new Date().toISOString()} agent settings changed: ${Object.keys(c.changes).join(", ")}`);
    return send(res, 200, { ok: true, changed: Object.keys(c.changes), settings: next });
  }

  if (url.pathname === "/wallets") {
    const data = wallets();
    if (!data) return send(res, 404, { error: "wallets.json not found — run: npx tsx src/export-wallets.ts" });
    const limit = Number(url.searchParams.get("limit") || 0);
    const minScore = Number(url.searchParams.get("minScore") || 0);
    let list: any[] = data.wallets ?? [];
    if (minScore) list = list.filter((w) => (w.score ?? 0) >= minScore);
    if (limit > 0) list = list.slice(0, limit);
    return send(res, 200, { ...data, count: list.length, wallets: list });
  }

  const r = url.pathname.match(/^\/report(?:\/([^/]+))?\/?$/);
  if (r) {
    const ca = decodeURIComponent(r[1] ?? url.searchParams.get("ca") ?? "");
    if (!ca) return send(res, 400, { error: "Add ?ca=<contract address>" });
    if (!allowed(`report:${ipOf(req)}`, REPORT_RATE_PER_MIN)) return send(res, 429, { error: `Too many reports — max ${REPORT_RATE_PER_MIN} a minute` });
    const started = Date.now();
    try {
      const report = await buildReport(ca, url.searchParams.get("chain") || undefined);
      console.log(`${new Date().toISOString()} report ${ca} (${report.chain}) ${Date.now() - started}ms ~$${report.cost.estimatedUsd}`);
      return send(res, 200, report);
    } catch (e) {
      if (e instanceof CaError) return send(res, e.status, { error: e.message });
      console.error(`report ${ca} failed:`, e);
      return send(res, 502, { error: "Report failed — try again shortly" });
    }
  }

  if (url.pathname === "/early" || url.pathname === "/early/") {
    const ca = (url.searchParams.get("ca") ?? "").trim();
    if (!ca) return send(res, 400, { error: "Add ?ca=<solana mint>" });
    if (!allowed(`early:${ipOf(req)}`, RATE_PER_MIN)) return send(res, 429, { error: `Too many requests — max ${RATE_PER_MIN} a minute` });
    const job = earlyBuyers(ca);
    const waited = await Promise.race([job.then((r) => ({ r }), (e) => ({ e })), new Promise<null>((ok) => setTimeout(() => ok(null), 8_000))]);
    if (!waited) return send(res, 202, { status: "reading", note: "Reading the launch transactions — ask again in a few seconds", partial: earlyProgress(ca) });
    if ("r" in waited) return send(res, 200, waited.r);
    const e = waited.e;
    if (e instanceof EarlyError || e instanceof CaError) return send(res, (e as any).status, { error: (e as Error).message });
    console.error(`early ${ca} failed:`, e);
    return send(res, 502, { error: "Couldn't read the launch transactions — try again in a few minutes" });
  }

  const m = url.pathname.match(/^\/analyze(?:\/([^/]+))?\/?$/);
  if (m) {
    const ca = decodeURIComponent(m[1] ?? url.searchParams.get("ca") ?? "");
    if (!ca) return send(res, 400, { error: "Add ?ca=<contract address>" });
    if (!allowed(ipOf(req))) return send(res, 429, { error: `Too many requests — max ${RATE_PER_MIN} a minute` });
    const started = Date.now();
    try {
      const result = await analyzeCa(ca, url.searchParams.get("chain") || undefined);
      console.log(`${new Date().toISOString()} analyze ${ca} (${result.chain}) ${Date.now() - started}ms`);
      return send(res, 200, result);
    } catch (e) {
      if (e instanceof CaError) return send(res, e.status, { error: e.message });
      console.error(`analyze ${ca} failed:`, e);
      return send(res, 502, { error: "Analysis failed — try again shortly" });
    }
  }
  return send(res, 404, { error: "Not found" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`SmartThugs API on port ${PORT} — try /analyze?ca=<CA>`);
  if (!process.env.COINGECKO_PRO_API_KEY) console.log("  note: no COINGECKO_PRO_API_KEY in .env — coin stats only (no top traders / holders / trades)");
  if (!process.env.XAI_API_KEY && !process.env.X_BEARER_TOKEN) console.log("  note: no XAI_API_KEY — reports skip X posts, team and account checks");
  if (!process.env.ANTHROPIC_API_KEY) console.log("  note: no ANTHROPIC_API_KEY — reports skip the AI write-up");
  if (!API_KEY) console.log("  note: no API_KEY set — anyone who knows the address can call it (rate limited)");
});
