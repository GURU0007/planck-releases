// Planck.ai Service Worker Cache Purge & Self-Destruct
// Purges all legacy caches to prevent net::ERR_CACHE_MISS and stale service worker traps
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(keys.map((key) => caches.delete(key)));
    }).then(() => {
      return self.registration.unregister();
    }).then(() => {
      return self.clients.claim();
    })
  );
});

self.addEventListener('fetch', (event) => {
  // Pass-through: NEVER block or intercept network fetches
  return;
});