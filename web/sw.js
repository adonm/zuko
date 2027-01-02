const CACHE_NAME = 'zuko-pwa-p2p-v7';
const SHELL_ASSETS = [
  './', './index.html', './app.css', './app.js', './desktop_input.js', './media_player.js', './p2p_client.js', './session_crypto.js', './tiles.js',
  './vendor/p2p.js', './vt_wasm.js', './zuko_vt.wasm', './manifest.json', './icon.svg', './icon-192.png', './icon-512.png',
];

self.addEventListener('install', (e) => {
  const scope = self.registration.scope;
  e.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(SHELL_ASSETS.map((u) => new URL(u, scope).href))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    try {
      const resp = await fetch(req);
      if (resp && resp.ok && resp.type === 'basic') cache.put(req, resp.clone()).catch(() => {});
      return resp;
    } catch {
      const hit = (await cache.match(req)) || (req.mode === 'navigate' && await cache.match(new URL('./index.html', self.registration.scope).href));
      if (hit) return hit;
      throw new Error('offline');
    }
  })());
});
