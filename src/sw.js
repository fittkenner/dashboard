// Offline copy of the dashboard: network first, the last saved copy when offline.
const CACHE = "creator-dashboard-v2";
self.addEventListener("install", e => e.waitUntil(self.skipWaiting()));
self.addEventListener("activate", e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener("fetch", e => {
  const r = e.request;
  if (r.method !== "GET" || r.mode !== "navigate" || new URL(r.url).origin !== self.location.origin) return;
  const key = new URL("./", self.registration.scope).href;
  e.respondWith(fetch(r).then(resp => {
    if (resp.ok && !resp.redirected) { const copy = resp.clone(); caches.open(CACHE).then(c => c.put(key, copy)); }
    return resp;
  }).catch(async () => (await caches.match(key)) || Response.error()));
});

// Phone alerts (Settings → Alerts on this device): the Studio sends them encrypted; only this device can read them
self.addEventListener("push", e => {
  let m = {};
  try { m = e.data ? e.data.json() : {}; } catch { m = { body: e.data && e.data.text() }; }
  const icon = new URL("icon-192.png?v=turquoise", self.registration.scope).href;
  e.waitUntil(self.registration.showNotification(m.title || "Dashboard", { body: m.body || "", icon, badge: icon, tag: m.tag || m.key || undefined, data: { url: m.url || "./" } }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || "./", self.registration.scope).href, scope = self.registration.scope;
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
    const open = list.find(c => c.url.startsWith(scope));
    if (open) { open.focus(); if (url.startsWith(scope)) open.navigate?.(url).catch(() => {}); return; }
    return self.clients.openWindow(url);
  }));
});
