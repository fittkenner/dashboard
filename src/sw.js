// Offline copy of the dashboard: network first, the last saved copy when offline.
const CACHE = "creator-dashboard-v1";
self.addEventListener("install", e => e.waitUntil(self.skipWaiting()));
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", e => {
  const r = e.request;
  if (r.method !== "GET" || r.mode !== "navigate" || new URL(r.url).origin !== self.location.origin) return;
  const key = new URL("./", self.registration.scope).href;
  e.respondWith(fetch(r).then(resp => {
    if (resp.ok && !resp.redirected) { const copy = resp.clone(); caches.open(CACHE).then(c => c.put(key, copy)); }
    return resp;
  }).catch(async () => (await caches.match(key)) || Response.error()));
});
