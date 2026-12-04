// GET /sw.js — the PWA service worker, served from a route so it works with the
// standalone server (which does not serve a public/ folder).
//
// Deliberately conservative for a money app:
//  • /api/* and every non-GET request always go straight to the network and are
//    never cached — balances, transfers and payouts are always live.
//  • Pages are network-first; only when the device is offline does a page
//    navigation get a small "You're offline" screen instead of the browser error.
//  • /_next/static/* files are content-hashed and immutable, so they are cached
//    to make the installed app open faster.

const SW_SOURCE = String.raw`
const VERSION = 'petros-v1';
const STATIC_CACHE = VERSION + '-static';

const OFFLINE_HTML = '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>PETROS — Offline</title><style>' +
  'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;' +
  'font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0f172a;color:#e2e8f0;padding:16px}' +
  '.c{max-width:360px;text-align:center}h1{font-size:22px;margin:0 0 8px;color:#fff}' +
  'p{margin:0 0 20px;line-height:1.5;color:#94a3b8}button{background:#3b82f6;color:#fff;border:0;' +
  'border-radius:8px;padding:10px 20px;font-size:15px;cursor:pointer}</style></head><body><div class="c">' +
  '<h1>You\'re offline</h1><p>PETROS needs an internet connection. Check your connection, then try again.</p>' +
  '<button onclick="location.reload()">Try again</button></div></body></html>';

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => !k.startsWith(VERSION)).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  if (url.pathname.startsWith('/_next/static/')) {
    event.respondWith((async () => {
      const cache = await caches.open(STATIC_CACHE);
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    })());
    return;
  }

  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        return await fetch(req);
      } catch (err) {
        return new Response(OFFLINE_HTML, {
          status: 503,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
    })());
  }
});
`;

export function GET() {
  return new Response(SW_SOURCE, {
    headers: {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Service-Worker-Allowed': '/',
    },
  });
}
