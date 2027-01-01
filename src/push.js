// Notifications (Web Push) : abonnements des appareils, clés VAPID, envoi chiffré (RFC 8291, aes128gcm) depuis le Worker.
// Pas de bibliothèque : tout passe par WebCrypto.

// colonnes ajoutées après coup (sans effet si elles existent déjà)
export async function pushMigrate(env) {
  for (const c of ['seen', 'opened']) {
    try { await env.DB.prepare(`ALTER TABLE push_log ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0`).run(); } catch (e) {}
  }
  // v261221.12 : notification affichée dans l'historique public (oui par défaut)
  try { await env.DB.prepare('ALTER TABLE push_log ADD COLUMN pub INTEGER NOT NULL DEFAULT 1').run(); } catch (e) {}
}
export const PUSH_SQL = [
  'CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, topics TEXT NOT NULL, created TEXT NOT NULL, seen TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS push_log (id TEXT PRIMARY KEY, at TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, url TEXT NOT NULL, topics TEXT NOT NULL, total INTEGER NOT NULL, ok INTEGER NOT NULL, gone INTEGER NOT NULL, done INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS push_cfg (k TEXT PRIMARY KEY, v TEXT NOT NULL)',
];
const TOPIC_RE = /^[a-z0-9-]{1,30}$/; // thèmes réglés par le créateur
const BATCH = 40; // envois par appel (limite de sous-requêtes d'un Worker)

const JSONH = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: JSONH });
const bad = (m, s = 400) => json({ error: m }, s);

// ---- base64url ----
const enc = new TextEncoder();
export function b64u(buf) {
  const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = ''; for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function unb64u(str) {
  const s = atob(String(str).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(str).length + 3) % 4));
  const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u;
}
const cat = (...a) => { const n = a.reduce((x, y) => x + y.length, 0), o = new Uint8Array(n); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}

// ---- Clés VAPID (créées une fois, gardées en base) ----
export async function vapid(env) {
  const r = await env.DB.prepare("SELECT v FROM push_cfg WHERE k = 'vapid'").first();
  if (r) return JSON.parse(r.v);
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pub = b64u(await crypto.subtle.exportKey('raw', kp.publicKey));
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const v = { pub, jwk };
  await env.DB.prepare("INSERT OR IGNORE INTO push_cfg (k, v) VALUES ('vapid', ?1)").bind(JSON.stringify(v)).run();
  const again = await env.DB.prepare("SELECT v FROM push_cfg WHERE k = 'vapid'").first();
  return JSON.parse(again.v);
}
export async function vapidHeader(v, endpoint, sub) {
  const aud = new URL(endpoint).origin;
  const h = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const c = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub })));
  const key = await crypto.subtle.importKey('jwk', v.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(h + '.' + c));
  return `vapid t=${h}.${c}.${b64u(sig)}, k=${v.pub}`;
}

// ---- Chiffrement du message (RFC 8291) ----
export async function encrypt(p256dh, authSecret, payload) {
  const ua = unb64u(p256dh), auth = unb64u(authSecret);
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const prkKey = await hmac(auth, shared);
  const ikm = await hmac(prkKey, cat(enc.encode('WebPush: info\0'), ua, asPub, new Uint8Array([1])));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, cat(enc.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, cat(enc.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);
  const k = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, k, cat(enc.encode(payload), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}

async function sendOne(v, sub, row, payload) {
  const body = await encrypt(row.p256dh, row.auth, payload);
  const r = await fetch(row.endpoint, { method: 'POST', body, headers: {
    'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'normal',
    Authorization: await vapidHeader(v, row.endpoint, sub) } });
  return r.status;
}

const okEndpoint = e => typeof e === 'string' && e.length < 1000 && /^https:\/\/[^\s]+$/.test(e);
const cleanTopics = t => Array.isArray(t) ? [...new Set(t.filter(x => typeof x === 'string' && TOPIC_RE.test(x)))].slice(0, 30) : [];

// ---- Routes publiques : /api/push/key, /api/push/sub, /api/push/unsub ----
export async function pushPublic(request, env, seg) {
  if (seg[0] !== 'push') return null;
  const m = request.method, a = seg[1];
  if (a === 'key' && m === 'GET') return json({ key: (await vapid(env)).pub });
  if (a === 'sub' && m === 'POST') {
    const b = await request.json().catch(() => ({}));
    const s = b.sub || {}, k = s.keys || {};
    if (!okEndpoint(s.endpoint) || typeof k.p256dh !== 'string' || typeof k.auth !== 'string' || k.p256dh.length > 200 || k.auth.length > 100) return bad('Abonnement invalide.');
    const now = new Date().toISOString(), t = JSON.stringify(cleanTopics(b.topics));
    await env.DB.prepare('INSERT INTO push_subs (endpoint, p256dh, auth, topics, created, seen) VALUES (?1, ?2, ?3, ?4, ?5, ?5) ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, topics = excluded.topics, seen = excluded.seen')
      .bind(s.endpoint, k.p256dh, k.auth, t, now).run();
    return json({ ok: true });
  }
  // accusés anonymes : notification affichée (seen) ou touchée (open)
  if (a === 'ack' && m === 'POST') {
    const b = await request.json().catch(() => ({}));
    if (typeof b.id === 'string' && /^[0-9a-f-]{36}$/.test(b.id) && (b.k === 'seen' || b.k === 'open'))
      await env.DB.prepare(`UPDATE push_log SET ${b.k === 'seen' ? 'seen = seen + 1' : 'opened = opened + 1'} WHERE id = ?1`).bind(b.id).run();
    return json({ ok: true });
  }
  // v261221.12 : historique public des notifications envoyées (celles cochées « affichée sur l'espace public »)
  if (a === 'hist' && m === 'GET') {
    const { results } = await env.DB.prepare("SELECT id, at, title, body, url FROM push_log WHERE pub = 1 AND topics <> 'refus' AND total > 0 ORDER BY at DESC LIMIT 30").all();
    return json({ logs: results });
  }
  // v270101.8 : inscription terminée sur un téléphone → notification aux appareils de l'équipe abonnés
  // (thème « insc » : nouvelle inscription, rendez-vous choisi ou dossier téléchargé à distance)
  if (a === 'insc' && m === 'POST') {
    const b = await request.json().catch(() => ({}));
    const kind = b.k === 'rdv' ? 'rdv' : b.k === 'dist' ? 'dist' : null;
    if (!kind) return bad('Type inconnu.');
    const clean = x => String(x || '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim();
    const txt = clean(b.txt).slice(0, 230); // aucune information personnelle : date du rendez-vous et activités seulement
    // garde-fou : 30 notifications d'inscription par heure au plus
    const hr = new Date().toISOString().slice(0, 13);
    const rl = await env.DB.prepare("SELECT v FROM push_cfg WHERE k = 'insc_rl'").first();
    let cnt = { h: hr, n: 0 }; try { const o = rl ? JSON.parse(rl.v) : null; if (o && o.h === hr) cnt = o; } catch (e) {}
    if (cnt.n >= 30) return json({ ok: false, limited: true });
    cnt.n++;
    await env.DB.prepare("INSERT INTO push_cfg (k, v) VALUES ('insc_rl', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(cnt)).run();
    const topic = 'insc', title = kind === 'rdv' ? 'Nouveau rendez-vous d\'inscription' : 'Nouvelle inscription à distance';
    const body = txt;
    const { results } = await env.DB.prepare('SELECT endpoint, p256dh, auth FROM push_subs WHERE topics LIKE ?1 LIMIT 40').bind('%"' + topic + '"%').all();
    const id = crypto.randomUUID();
    // journal du créateur : jamais dans l'historique public
    await env.DB.prepare('INSERT INTO push_log (id, at, title, body, url, topics, total, ok, gone, done, pub) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, 0, 0, 0)')
      .bind(id, new Date().toISOString(), title, txt, '/', JSON.stringify([topic]), results.length).run();
    if (!results.length) return json({ ok: true, sent: 0 });
    const v = await vapid(env);
    const sr = await env.DB.prepare("SELECT data FROM docs WHERE path = 'config/settings'").first();
    const info = ((sr ? JSON.parse(sr.data) : {}) || {}).info || {};
    const mail = ((info.contact || {}).mail || (info.contact || {}).email || '').trim();
    const subj = /^[^\s@]+@[^\s@]+$/.test(mail) ? 'mailto:' + mail : new URL(request.url).origin;
    const payload = JSON.stringify({ title, body, url: '/', tag: 'ej-insc-' + id, lid: id });
    const st = await Promise.all(results.map(r => sendOne(v, subj, r, payload).catch(() => 0)));
    const gone = results.filter((r, i) => st[i] === 404 || st[i] === 410), ok = st.filter(x => x >= 200 && x < 300).length;
    const q = [env.DB.prepare('UPDATE push_log SET ok = ?2, gone = ?3, done = ?4 WHERE id = ?1').bind(id, ok, gone.length, results.length)];
    for (const g of gone) q.push(env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?1').bind(g.endpoint));
    await env.DB.batch(q);
    return json({ ok: true, sent: ok });
  }
  if (a === 'unsub' && m === 'POST') {
    const b = await request.json().catch(() => ({}));
    if (okEndpoint(b.endpoint)) await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?1').bind(b.endpoint).run();
    return json({ ok: true });
  }
  return null;
}

// ---- Mot de passe de diffusion (secret Cloudflare PUSH_PASS) ----
// PUSH_PASS contient seulement l'empreinte « pbkdf2$<itérations>$<sel>$<empreinte> » (base64url), générée dans l'éditeur :
// le mot de passe lui-même n'est jamais stocké. Saisi à chaque envoi. 5 erreurs → envois bloqués 15 minutes.
const PP_MAX = 5, PP_LOCK = 15 * 60 * 1000;
function ppParse(v) { const m = /^pbkdf2\$(\d{3,7})\$([A-Za-z0-9_-]{16,})\$([A-Za-z0-9_-]{40,})$/.exec(String(v || '').trim()); return m ? { it: +m[1], salt: unb64u(m[2]), hash: unb64u(m[3]) } : null; }
async function ppDerive(pass, salt, it) {
  const k = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: it }, k, 256));
}
async function ppState(env) { const r = await env.DB.prepare("SELECT v FROM push_cfg WHERE k = 'pp_fail'").first(); try { return r ? JSON.parse(r.v) : { n: 0, until: 0 }; } catch (e) { return { n: 0, until: 0 }; } }
const ppSave = (env, st) => env.DB.prepare("INSERT INTO push_cfg (k, v) VALUES ('pp_fail', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(st)).run();
// renvoie null si l'envoi est autorisé, sinon la réponse d'erreur
async function ppGate(env, pass, title) {
  if (!env.PUSH_PASS) return null; // pas encore de mot de passe défini : comme avant
  const ref = ppParse(env.PUSH_PASS);
  if (!ref) return bad('Le secret PUSH_PASS est mal formé : colle l\'empreinte générée dans l\'éditeur.', 503);
  const st = await ppState(env), now = Date.now();
  if (st.until > now) return bad('Trop d\'essais : envois bloqués jusqu\'à ' + new Date(st.until).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' }) + '.', 429);
  const got = typeof pass === 'string' && pass.length ? await ppDerive(pass, ref.salt, ref.it) : new Uint8Array(32);
  let d = got.length ^ ref.hash.length; for (let i = 0; i < Math.min(got.length, ref.hash.length); i++) d |= got[i] ^ ref.hash[i];
  if (d === 0) { if (st.n || st.until) await ppSave(env, { n: 0, until: 0 }); return null; }
  const n = (st.until && st.until <= now ? 0 : st.n) + 1, locked = n >= PP_MAX;
  await ppSave(env, { n: locked ? 0 : n, until: locked ? now + PP_LOCK : 0 });
  // trace dans le journal des notifications
  await env.DB.prepare('INSERT INTO push_log (id, at, title, body, url, topics, total, ok, gone, done) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, 0, 0, 0)')
    .bind(crypto.randomUUID(), new Date().toISOString(), String(title || '').slice(0, 80), locked ? 'Mot de passe incorrect — envois bloqués 15 minutes' : 'Mot de passe incorrect', '/', 'refus').run();
  return bad(locked ? 'Mot de passe incorrect. Trop d\'essais : envois bloqués 15 minutes.' : 'Mot de passe incorrect (' + (PP_MAX - n) + ' essai' + (PP_MAX - n > 1 ? 's' : '') + ' restant' + (PP_MAX - n > 1 ? 's' : '') + ').', 403);
}

// ---- Routes administrateur : /api/push/stats, /api/push/send ----
export async function pushAdmin(request, env, seg) {
  if (seg[0] !== 'push') return null;
  const m = request.method, a = seg[1];
  if (a === 'stats' && m === 'GET') {
    const { results } = await env.DB.prepare('SELECT topics FROM push_subs').all();
    const logs = (await env.DB.prepare('SELECT id, at, title, body, url, topics, total, ok, gone, done FROM push_log ORDER BY at DESC LIMIT 10').all()).results;
    return json({ subs: results.map(r => JSON.parse(r.topics)), logs: logs.filter(l => l.topics !== 'refus'), passReq: !!env.PUSH_PASS, passOk: !env.PUSH_PASS || !!ppParse(env.PUSH_PASS) });
  }
  if (a === 'log' && m === 'GET') {
    const off = Math.max(0, +new URL(request.url).searchParams.get('offset') || 0);
    const { results } = await env.DB.prepare('SELECT id, at, title, body, url, topics, total, ok, gone, done, seen, opened, pub FROM push_log ORDER BY at DESC LIMIT 51 OFFSET ?1').bind(off).all();
    return json({ logs: results.slice(0, 50), more: results.length > 50 });
  }
  // v261221.12 : afficher ou non une notification dans l'historique public
  if (a === 'pub' && m === 'POST') {
    const b = await request.json().catch(() => ({}));
    if (typeof b.id !== 'string' || !/^[0-9a-f-]{36}$/.test(b.id)) return bad('Notification inconnue.');
    await env.DB.prepare('UPDATE push_log SET pub = ?2 WHERE id = ?1').bind(b.id, b.pub ? 1 : 0).run();
    return json({ ok: true });
  }
  // v270101.11 : supprimer une notification du journal (et donc de l'historique public)
  if (a === 'del' && m === 'POST') {
    const b = await request.json().catch(() => ({}));
    if (typeof b.id !== 'string' || !/^[0-9a-f-]{36}$/.test(b.id)) return bad('Notification inconnue.');
    await env.DB.prepare('DELETE FROM push_log WHERE id = ?1').bind(b.id).run();
    return json({ ok: true });
  }
  if (a === 'send' && m === 'POST') {
    const b = await request.json().catch(() => ({}));
    const title = String(b.title || '').trim().slice(0, 80), body = String(b.body || '').trim().slice(0, 240), url = String(b.url || '/').slice(0, 200);
    if (!title) return bad('Titre manquant.');
    if (!url.startsWith('/')) return bad('Lien invalide.');
    const v = await vapid(env);
    const sr = await env.DB.prepare("SELECT data FROM docs WHERE path = 'config/settings'").first();
    const info = ((sr ? JSON.parse(sr.data) : {}) || {}).info || {};
    const mail = ((info.contact || {}).mail || (info.contact || {}).email || '').trim();
    const subj = /^[^\s@]+@[^\s@]+$/.test(mail) ? 'mailto:' + mail : new URL(request.url).origin;
    let id = typeof b.id === 'string' && /^[0-9a-f-]{36}$/.test(b.id) ? b.id : null;
    const mk = lid => JSON.stringify({ title, body, url, tag: 'ej-' + (lid || Date.now()), lid: lid || undefined });
    const payload = mk(null);
    // test : un seul appareil (celui de l'éditeur)
    if (b.test) {
      if (!okEndpoint(b.endpoint)) return bad('Cet appareil n\'est pas abonné.');
      const row = await env.DB.prepare('SELECT endpoint, p256dh, auth FROM push_subs WHERE endpoint = ?1').bind(b.endpoint).first();
      if (!row) return bad('Cet appareil n\'est pas abonné.');
      const st = await sendOne(v, subj, row, payload).catch(() => 0);
      if (st === 404 || st === 410) await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?1').bind(row.endpoint).run();
      return json({ ok: st >= 200 && st < 300, status: st });
    }
    { const g = await ppGate(env, b.pass, title); if (g) return g; }
    const topics = b.all ? [] : cleanTopics(b.topics);
    if (!b.all && !topics.length) return bad('Choisis au moins un thème.');
    const where = b.all ? '' : ' WHERE ' + topics.map((_, i) => `topics LIKE ?${i + 1}`).join(' OR ');
    const args = topics.map(t => '%"' + t + '"%');
    let offset = Math.max(0, +b.offset || 0);
    if (!id) {
      const tot = await env.DB.prepare('SELECT COUNT(*) AS n FROM push_subs' + where).bind(...args).first();
      id = crypto.randomUUID();
      await env.DB.prepare('INSERT INTO push_log (id, at, title, body, url, topics, total, ok, gone, done) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, 0, 0)')
        .bind(id, new Date().toISOString(), title, body, url, b.all ? 'all' : JSON.stringify(topics), tot.n).run();
      offset = 0;
    }
    const { results } = await env.DB.prepare('SELECT endpoint, p256dh, auth FROM push_subs' + where + ' ORDER BY created, endpoint LIMIT ' + BATCH + ' OFFSET ' + offset).bind(...args).all();
    const st = await Promise.all(results.map(r => sendOne(v, subj, r, mk(id)).catch(() => 0)));
    const gone = results.filter((r, i) => st[i] === 404 || st[i] === 410);
    const ok = st.filter(x => x >= 200 && x < 300).length;
    const q = [env.DB.prepare('UPDATE push_log SET ok = ok + ?2, gone = gone + ?3, done = done + ?4 WHERE id = ?1').bind(id, ok, gone.length, results.length)];
    for (const g of gone) q.push(env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?1').bind(g.endpoint));
    await env.DB.batch(q);
    // les abonnements supprimés décalent la liste : on avance du nombre restant
    const next = results.length < BATCH ? null : offset + results.length - gone.length;
    return json({ id, next, sent: results.length, ok, gone: gone.length });
  }
  return null;
}
