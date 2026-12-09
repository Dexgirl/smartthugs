/* SmartThugs service worker: makes the site installable and opens fast.
 * Pages: network first (always fresh), saved copy when offline.
 * Fonts, logos, images: cache first. /api/ is never cached here (market data stays live and under 24h). */
const VERSION = "st-v1";
const SHELL = ["/", "/app", "/terms", "/offline.html", "/fonts/InterVariable.woff2", "/brand/app-icon-192.png", "/brand/smartthugs-dark-64.png",
  "/brand/coingecko-api.svg", "/brand/geckoterminal.svg", "/brand/coingecko-api-light.svg", "/brand/geckoterminal-light.svg", "/brand/bg-panther.jpg"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/")) return;
  if (req.mode === "navigate") {
    e.respondWith(
      fetch(req)
        .then((r) => { const copy = r.clone(); caches.open(VERSION).then((c) => c.put(url.pathname, copy)); return r; })
        .catch(async () => (await caches.match(url.pathname)) || (await caches.match("/offline.html")))
    );
    return;
  }
  if (/\.(woff2|svg|png|jpg|webp)$/.test(url.pathname)) {
    e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((r) => { if (r.ok) { const copy = r.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); } return r; })));
  }
});
