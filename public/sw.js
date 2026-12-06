// Service worker minimal : rend l'application installable, sans mise en cache (les données restent toujours à jour),
// et affiche les notifications envoyées par l'espace jeunes.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { title: e.data ? e.data.text() : '' }; }
  const title = d.title || 'Espace jeunes';
  const ack = k => d.lid ? fetch('/api/push/ack', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: d.lid, k }) }).catch(() => {}) : null;
  e.waitUntil(Promise.all([ack('seen'), self.registration.showNotification(title, {
    body: d.body || '', tag: d.tag || undefined, icon: '/api/appicon/192', badge: '/api/appicon/192',
    data: { url: d.url || '/', lid: d.lid || null },
  })]));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const lid = e.notification.data && e.notification.data.lid;
  if (lid) e.waitUntil(fetch('/api/push/ack', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: lid, k: 'open' }) }).catch(() => {}));
  const url = new URL((e.notification.data && e.notification.data.url) || '/', self.location.origin).href;
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      if (new URL(c.url).origin === self.location.origin && 'focus' in c) {
        try { await c.navigate(url); } catch (_) {}
        return c.focus();
      }
    }
    return self.clients.openWindow(url);
  })());
});
