/**
 * SmartThugs dashboard server — the public demo website.
 *
 *   npx tsx src/dashboard.ts      → serves web/ on DASHBOARD_PORT (default 3000), on 127.0.0.1 only
 *                                   (Caddy in front gives it HTTPS; see the setup steps in the README)
 *   Pages: / = home page (web/home.html), /app = dashboard (web/index.html), /terms
 *
 * The browser never sees the API key or the API's address. It calls /api/... here, and this server forwards
 * only these calls to the SmartThugs API (API_URL, default http://127.0.0.1:8787) with API_KEY from .env:
 *
 *   GET  /api/health, /api/agent, /api/agent/trades, /api/agent/signals, /api/agent/settings
 *   GET  /api/wallets?limit=…           wallet leaderboard (at most 200)
 *   GET  /api/analyze?ca=…              paste-a-CA analysis (10 a minute per visitor)
 *   GET  /api/report?ca=…               full AI report (3 a minute per visitor)
 *   GET  /api/early?ca=…                first 50 buyers after launch, Solana (202 while the API is still reading)
 *   GET  /api/nonce                     a one-time message to sign with a Solana wallet
 *   POST /api/agent/settings            change the agent's settings: only a wallet listed in ADMIN_WALLETS,
 *                                       proven by signing the one-time message in Phantom (or any Solana wallet)
 *
 * .env: API_KEY, API_URL (optional), DASHBOARD_PORT (optional), DASHBOARD_HOST (optional, default 127.0.0.1),
 *       ADMIN_WALLETS (your Solana address(es), comma-separated, allowed to change settings)
 */
import { createServer, type IncomingMessage, type ServerResponse } from "http";
import { readFileSync, existsSync, statSync, createReadStream } from "fs";
import { join, normalize, extname } from "path";
import { randomBytes, createPublicKey, verify } from "crypto";
import { config as loadEnv } from "dotenv";

loadEnv();
const PORT = Number(process.env.DASHBOARD_PORT || 3000);
const HOST = process.env.DASHBOARD_HOST || "127.0.0.1";
const API_URL = (process.env.API_URL || "http://127.0.0.1:8787").replace(/\/$/, "");
const API_KEY = process.env.API_KEY || "";
const ADMINS = new Set((process.env.ADMIN_WALLETS || "").split(",").map((s) => s.trim()).filter(Boolean));
const WEB_DIR = normalize(join(process.cwd(), "web"));

// ---------------- rate limits (per visitor) ----------------
const hits = new Map<string, number[]>();
function allowed(key: string, perMin: number) {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= perMin) return false;
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 20_000) hits.clear();
  return true;
}
// Caddy runs on the same machine and sets x-forwarded-for; anything else connects directly
const ipOf = (req: IncomingMessage) => {
  const direct = req.socket.remoteAddress || "unknown";
  const local = direct === "127.0.0.1" || direct === "::1" || direct === "::ffff:127.0.0.1";
  return (local && String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim()) || direct;
};

// ---------------- responses ----------------
const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
  "content-security-policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self'; img-src 'self' https: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS });
  res.end(JSON.stringify(body));
}

// ---------------- forwarding to the API (short cache for the busy, cheap calls) ----------------
const cache = new Map<string, { at: number; status: number; body: string }>();
async function forward(res: ServerResponse, path: string, cacheMs = 0, init?: RequestInit) {
  const hit = cacheMs ? cache.get(path) : undefined;
  if (hit && Date.now() - hit.at < cacheMs) {
    res.writeHead(hit.status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS });
    return res.end(hit.body);
  }
  try {
    const r = await fetch(API_URL + path, {
      ...init,
      headers: { ...(init?.headers ?? {}), "x-api-key": API_KEY, accept: "application/json" },
      signal: AbortSignal.timeout(path.startsWith("/report") ? 90_000 : 30_000),
    });
    const body = await r.text();
    if (cacheMs && r.status === 200) {
      cache.set(path, { at: Date.now(), status: r.status, body });
      if (cache.size > 500) cache.clear();
    }
    res.writeHead(r.status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS });
    res.end(body);
  } catch {
    sendJson(res, 502, { error: "The SmartThugs API isn't answering — try again in a moment" });
  }
}

// ---------------- Solana sign-in (wallet signs a one-time message) ----------------
const nonces = new Map<string, number>(); // nonce → expiry
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58Decode(s: string): Buffer | null {
  let n = 0n;
  for (const c of s) {
    const i = B58.indexOf(c);
    if (i < 0) return null;
    n = n * 58n + BigInt(i);
  }
  const hex = n.toString(16);
  const bytes = Buffer.from(hex.length % 2 ? "0" + hex : hex, "hex");
  const zeros = s.match(/^1*/)![0].length;
  return Buffer.concat([Buffer.alloc(zeros), n === 0n ? Buffer.alloc(0) : bytes]);
}
/** true when `signatureB64` is `wallet`'s ed25519 signature of `message` */
function validSignature(wallet: string, message: string, signatureB64: string): boolean {
  try {
    const pub = base58Decode(wallet);
    const sig = Buffer.from(signatureB64, "base64");
    if (!pub || pub.length !== 32 || sig.length !== 64) return false;
    const key = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), pub]), format: "der", type: "spki" });
    return verify(null, Buffer.from(message, "utf-8"), key, sig);
  } catch {
    return false;
  }
}
function newNonce() {
  const now = Date.now();
  for (const [n, exp] of nonces) if (exp < now) nonces.delete(n);
  const nonce = randomBytes(16).toString("hex");
  nonces.set(nonce, now + 5 * 60_000);
  return nonce;
}
const signMessage = (nonce: string, host: string) =>
  `SmartThugs: change the demo agent's settings\nSite: ${host}\nNonce: ${nonce}\nThis signature only proves you own this wallet. It costs nothing and can't move funds.`;

async function readBody(req: IncomingMessage, max = 20_000): Promise<string> {
  let s = "";
  for await (const chunk of req) {
    s += chunk;
    if (s.length > max) throw new Error("too big");
  }
  return s;
}

// ---------------- static files (web/) ----------------
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".mp4": "video/mp4",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};
const PAGES: Record<string, string> = { "/": "home.html", "/app": "index.html", "/dashboard": "index.html", "/terms": "terms.html" };
function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string) {
  const rel = PAGES[pathname] ?? pathname.replace(/^\/+/, "");
  const file = normalize(join(WEB_DIR, rel));
  if (!file.startsWith(WEB_DIR + "/") || !existsSync(file) || !statSync(file).isFile()) {
    // unknown paths go to the app, which shows its own "not found"
    const index = join(WEB_DIR, "index.html");
    if (!existsSync(index)) return sendJson(res, 404, { error: "web/index.html is missing" });
    res.writeHead(404, { "content-type": TYPES[".html"], ...SECURITY_HEADERS });
    return res.end(readFileSync(index));
  }
  const type = TYPES[extname(file)] ?? "application/octet-stream";
  const cacheControl = /\.(woff2|svg|png|jpg|mp4)$/.test(file) ? "public, max-age=86400" : /(\.html|sw\.js|\.webmanifest)$/.test(file) ? "no-cache" : "public, max-age=300";
  const size = statSync(file).size;
  // byte ranges, so the background video plays on Safari / iPhone
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || start > end) {
      res.writeHead(416, { "content-range": `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, { "content-type": type, "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${size}`, "accept-ranges": "bytes", "cache-control": cacheControl, ...SECURITY_HEADERS });
    return createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { "content-type": type, "content-length": size, "accept-ranges": "bytes", "cache-control": cacheControl, ...SECURITY_HEADERS });
  if (req.method === "HEAD") return res.end();
  createReadStream(file).pipe(res);
}

// ---------------- routes ----------------
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const p = url.pathname;
  const ip = ipOf(req);

  if (!p.startsWith("/api/")) {
    if (req.method !== "GET" && req.method !== "HEAD") return sendJson(res, 405, { error: "GET only" });
    return serveStatic(req, res, p);
  }
  if (!allowed(`all:${ip}`, 240)) return sendJson(res, 429, { error: "Slow down a little — too many requests" });

  if (req.method === "GET") {
    if (p === "/api/health") return forward(res, "/health", 5_000);
    if (p === "/api/agent") return forward(res, "/agent", 3_000);
    if (p === "/api/agent/trades" || p === "/api/agent/signals") {
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 50)));
      return forward(res, `${p.slice(4)}?limit=${limit}`, 3_000);
    }
    if (p === "/api/agent/settings") return forward(res, "/agent/settings", 3_000);
    if (p === "/api/wallets") {
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 100)));
      const minScore = Math.max(0, Number(url.searchParams.get("minScore") || 0));
      return forward(res, `/wallets?limit=${limit}&minScore=${minScore}`, 60_000);
    }
    if (p === "/api/analyze" || p === "/api/report") {
      const ca = (url.searchParams.get("ca") || "").trim();
      const chain = (url.searchParams.get("chain") || "").trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9:_.\-]{9,199}$/.test(ca)) return sendJson(res, 400, { error: "Paste a valid contract address" });
      if (chain && !/^[a-z0-9_-]{2,30}$/.test(chain)) return sendJson(res, 400, { error: "Unknown chain" });
      const isReport = p === "/api/report";
      if (!allowed(`${isReport ? "report" : "analyze"}:${ip}`, isReport ? 3 : 10))
        return sendJson(res, 429, { error: isReport ? "Max 3 full reports a minute — try again shortly" : "Max 10 analyses a minute — try again shortly" });
      const q = `ca=${encodeURIComponent(ca)}${chain ? `&chain=${encodeURIComponent(chain)}` : ""}`;
      return forward(res, `${p.slice(4)}?${q}`, isReport ? 0 : 60_000);
    }
    if (p === "/api/early") {
      const ca = (url.searchParams.get("ca") || "").trim();
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(ca)) return sendJson(res, 400, { error: "Early entry wallets are Solana-only for now" });
      if (!allowed(`early:${ip}`, 30)) return sendJson(res, 429, { error: "Slow down a little — try again shortly" });
      return forward(res, `/early?ca=${encodeURIComponent(ca)}`, 60_000);
    }
    if (p === "/api/nonce") {
      if (!allowed(`nonce:${ip}`, 10)) return sendJson(res, 429, { error: "Too many sign-in attempts" });
      const nonce = newNonce();
      return sendJson(res, 200, { nonce, message: signMessage(nonce, String(req.headers.host ?? "")), adminsSet: ADMINS.size > 0 });
    }
  }

  if (req.method === "POST" && p === "/api/agent/settings") {
    if (!allowed(`settings:${ip}`, 10)) return sendJson(res, 429, { error: "Too many changes — max 10 a minute" });
    let body: any;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: "Body must be JSON" });
    }
    const { wallet, message, signature, nonce, settings } = body ?? {};
    if (typeof wallet !== "string" || typeof message !== "string" || typeof signature !== "string" || typeof nonce !== "string")
      return sendJson(res, 400, { error: "Connect your wallet and sign first" });
    const exp = nonces.get(nonce);
    if (!exp || exp < Date.now() || message !== signMessage(nonce, String(req.headers.host ?? "")))
      return sendJson(res, 401, { error: "That sign-in expired — sign again" });
    if (!validSignature(wallet, message, signature)) return sendJson(res, 401, { error: "The signature doesn't match this wallet" });
    nonces.delete(nonce); // one use only
    if (!ADMINS.has(wallet)) return sendJson(res, 403, { error: "Only the owner's wallet can change the demo agent. You can still watch everything live." });
    console.log(`${new Date().toISOString()} settings change by ${wallet.slice(0, 4)}…${wallet.slice(-4)}: ${Object.keys(settings ?? {}).join(", ")}`);
    cache.delete("/agent/settings");
    return forward(res, "/agent/settings", 0, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(settings ?? {}) });
  }

  return sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, HOST, () => {
  console.log(`SmartThugs dashboard on http://${HOST}:${PORT} → API ${API_URL}`);
  if (!API_KEY) console.log("  note: no API_KEY in .env — the API must then be open (not recommended on a public server)");
  if (!ADMINS.size) console.log("  note: no ADMIN_WALLETS in .env — nobody can change the agent's settings from the website");
  if (!existsSync(join(WEB_DIR, "index.html"))) console.log("  note: web/index.html is missing — add the dashboard page");
});
