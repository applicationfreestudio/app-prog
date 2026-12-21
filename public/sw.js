// Service worker minimal : rend l'application installable, sans mise en cache (les données restent toujours à jour),
// et affiche les notifications envoyées par l'espace jeunes.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
// Options développeur (simulateur, v261214.5) : seules les pages ouvertes avec ?slow=… sont ralenties ;
// pour toutes les autres, le service worker ne touche à rien (le navigateur charge normalement).
const SLOW = { '3g': { kbps: 400, rtt: 400 }, '2g': { kbps: 150, rtt: 800 }, gprs: { kbps: 50, rtt: 1500 } };
const slowClients = new Map();
self.addEventListener('message', e => { const k = e.data && e.data.slow; if (e.source && e.source.id && SLOW[k]) slowClients.set(e.source.id, k); });
const wait = ms => new Promise(r => setTimeout(r, ms));
// les textes (page, code, données) voyagent compressés : on compte environ un tiers de leur taille
const ratio = t => /html|javascript|css|json|svg|text/.test(t || '') ? 0.3 : 1;
async function slowFetch(req, prof) {
  await wait(prof.rtt);
  const res = await fetch(req);
  if (!res.body || res.type === 'opaque') return res;
  const r = ratio(res.headers.get('content-type')), bps = prof.kbps * 1000 / 8;
  const rd = res.body.getReader();
  const body = new ReadableStream({
    async pull(c) {
      const { done, value } = await rd.read();
      if (done) { c.close(); return; }
      await wait(value.byteLength * r / bps * 1000);
      c.enqueue(value);
    },
    cancel() { rd.cancel(); },
  });
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (u.origin !== self.location.origin) return;
  let k = null;
  if (e.request.mode === 'navigate') { const m = u.searchParams.get('slow'); if (SLOW[m]) { k = m; if (e.resultingClientId) slowClients.set(e.resultingClientId, m); } }
  else if (e.clientId) k = slowClients.get(e.clientId) || null;
  if (!k) return;
  e.respondWith(slowFetch(e.request, SLOW[k]));
});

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
  // v261221.13 : l'appli sait que cette notification a été vue (paramètre retiré à l'arrivée)
  const u0 = new URL((e.notification.data && e.notification.data.url) || '/', self.location.origin);
  if (lid) u0.searchParams.set('ntl', lid);
  const url = u0.href;
  // v261221.18 : lien vers l'Espace famille (site extérieur) : ouvert à part, l'appli reste où elle est
  if (u0.pathname === '/famille') { e.waitUntil(self.clients.openWindow(u0.href)); return; }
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
