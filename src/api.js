// API de l'application « le Programme » — Cloudflare Worker + D1.
// Liaisons attendues : D1 « DB », secret « APP_TOKEN ».
import SEED from './seed.js';
import { ACCES_SQL, accesPublic, accesAdmin, delegue } from './acces.js';
import { PUSH_SQL, pushPublic, pushAdmin, pushMigrate } from './push.js';

const JSONH = { 'content-type': 'application/json; charset=utf-8' };
const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), { status, headers: { ...JSONH, ...extra } });
const bad = (msg, status = 400) => json({ error: msg }, status);

// Chemins autorisés : config/settings, config/library, drafts/AAAA-MM-JJ, public/AAAA-MM-JJ
const OK_PATH = /^(config\/(settings|library)|(drafts|public)\/\d{4}-\d{2}-\d{2})$/;

let ready = null;
async function init(env) {
  if (!ready) ready = (async () => {
    await env.DB.batch([
      env.DB.prepare('CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS images (id TEXT PRIMARY KEY, type TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL)'),
      env.DB.prepare(ACCES_SQL),
      ...PUSH_SQL.map(q => env.DB.prepare(q)),
    ]);
    await pushMigrate(env);
    const now = new Date().toISOString();
    await env.DB.batch(Object.entries(SEED).map(([p, d]) =>
      env.DB.prepare('INSERT OR IGNORE INTO docs (path, data, updated_at) VALUES (?1, ?2, ?3)').bind(p, JSON.stringify(d), now)));
  })().catch(e => { ready = null; throw e; });
  return ready;
}

// ---- Accès administrateur : en-tête "Authorization: Bearer <APP_TOKEN>" (comme App Budget) ----
function safeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0;
}
function isAdmin(req, env) {
  const h = req.headers.get('authorization') || '';
  return !!env.APP_TOKEN && h.startsWith('Bearer ') && safeEq(h.slice(7), env.APP_TOKEN);
}

async function allDocs(env, prefixes) {
  const { results } = await env.DB.prepare('SELECT path, data FROM docs').all();
  const out = { settings: null, library: null, drafts: {}, public: {} };
  for (const r of results) {
    const d = JSON.parse(r.data);
    if (r.path === 'config/settings') out.settings = d;
    else if (r.path === 'config/library') out.library = d;
    else { const [c, k] = r.path.split('/'); if (out[c]) out[c][k] = d; }
  }
  if (prefixes) for (const k of Object.keys(out)) if (!prefixes.includes(k)) delete out[k];
  return out;
}

let VER_CACHE = null; // une valeur par instance : chaque déploiement repart d'instances neuves
export async function handleApi(request, env) {
  const seg = new URL(request.url).pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean);
  const route = seg[0] || '';
  const m = request.method;
  // v261213.2 : numéro de la version en ligne de l'application (lu dans la page servie), pour la mise à jour côté utilisateurs
  if (route === 'version' && m === 'GET') {
    if (!VER_CACHE) {
      try { const r = await env.ASSETS.fetch(new Request(new URL('/', request.url))); const h = await r.text(); VER_CACHE = (h.match(/const APP_VERSION='([^']+)'/) || [])[1] || ''; } catch (_) { VER_CACHE = ''; }
    }
    return json({ v: VER_CACHE }, 200, { 'cache-control': 'no-store' });
  }
  if (route !== 'health') {
    if (!env.DB) return bad('Base D1 non liée (liaison « DB » manquante dans Cloudflare).', 500);
    await init(env);
  }

  // ----- Public -----
  if (route === 'public' && m === 'GET') {
    const d = await allDocs(env, ['settings', 'public', 'library']);
    const s = d.settings || {};
    // cartes types utilisées par les journées en ligne (le site les affiche à jour, sans republier)
    const used = new Set(JSON.stringify(d.public).match(/"templateId":"[^"]+"/g) || []);
    const lib = ((d.library || {}).items || []).filter(x => used.has('"templateId":"' + x.id + '"'));
    return json({ library: lib, days: d.public, settings: { info: s.info || {}, periods: s.periods || [], tarifs: s.tarifs || [] } }, 200, { 'cache-control': 'no-cache' });
  }
  // ----- Application installable : manifeste et icônes (générées depuis le logo par l'éditeur, sinon icônes par défaut) -----
  // v261222.9 : favicon (onglets, favoris, Google) = le logo réglé dans le créateur, sinon le favicon par défaut
  if (route === 'favicon' && m === 'GET') {
    const sr = await env.DB.prepare("SELECT data FROM docs WHERE path = 'config/settings'").first();const info = ((sr ? JSON.parse(sr.data) : {}) || {}).info || {};
    if (info.logo) {
      const r = await serveImg(env, info.logo);
      if (r.status === 200) { const h = new Headers(r.headers); h.set('cache-control', 'public, max-age=3600'); return new Response(r.body, { status: 200, headers: h }); }
    }
    return env.ASSETS.fetch(new Request(new URL('/favicon-192.png', request.url)));
  }
  if ((route === 'manifest' || route === 'appicon') && m === 'GET') {
    const sr = await env.DB.prepare("SELECT data FROM docs WHERE path = 'config/settings'").first();const info = ((sr ? JSON.parse(sr.data) : {}) || {}).info || {};const ai = info.appIcons || {};
    if (route === 'appicon') {
      const size = ['180', '192', '512'].includes(seg[1]) ? seg[1] : '192';
      if (ai[size] && ai.src === info.logo) {
        const r = await serveImg(env, ai[size]);
        if (r.status === 200) return r;
      }
      return env.ASSETS.fetch(new Request(new URL('/icons/icon-' + size + '.png', request.url)));
    }
    const name = (info.name || 'Espace jeunes').trim(), th = ((info.theme || {}).color) || '#700000';
    const man = { name, short_name: name, lang: 'fr', start_url: '/', scope: '/', display: 'standalone', orientation: 'portrait',
      background_color: '#F5F4F1', theme_color: '#F5F4F1', description: 'Programme des activités : ' + name,
      icons: [{ src: '/api/appicon/192', sizes: '192x192', type: 'image/png', purpose: 'any' }, { src: '/api/appicon/512', sizes: '512x512', type: 'image/png', purpose: 'any' }, { src: '/api/appicon/512', sizes: '512x512', type: 'image/png', purpose: 'maskable' }] };
    return new Response(JSON.stringify(man), { headers: { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'no-cache' } });
  }
  if (route === 'img' && m === 'GET' && seg[1]) return serveImg(env, seg[1]);
  // fichiers à télécharger (page « les informations ») : stockés dans R2, servis en téléchargement
  if (route === 'file' && m === 'GET' && seg[1]) return serveFile(env, seg[1], seg[2]);
  if (route === 'health') {
    // diagnostic : noms des variables présentes (jamais leurs valeurs)
    return json({ app: 'app-prog', ok: true, db: !!env.DB, token: !!env.APP_TOKEN, variables: Object.keys(env).filter(k => !['ASSETS', 'DB'].includes(k)) }, 200, { 'cache-control': 'no-store' });
  }

  // ----- Utilisateurs externes -----
  // v261231.9 : effacement de toutes les données de l'appareil (stockage, cookies, cache du navigateur et des images)
  if (route === 'wipe' && m === 'POST') return new Response(null, { status: 204, headers: { 'Clear-Site-Data': '"cache", "cookies", "storage"', 'cache-control': 'no-store' } });
  if (route === 'push' && ['key', 'sub', 'unsub', 'ack', 'hist', 'insc'].includes(seg[1])) {
    const pp = await pushPublic(request, env, seg);
    if (pp) return pp;
  }
  if (!isAdmin(request, env)) {
    const pa = await accesPublic(request, env, seg);
    if (pa) return pa;
    // Droit « brouillons » : consulter le calendrier non publié (lecture seule)
    if (route === 'brouillons' && m === 'GET') {
      const d = await delegue(request, env);
      if (!d || d.status !== 'active' || !d.droits.includes('brouillons')) return bad('Accès non autorisé.', 403);
      await env.DB.prepare('UPDATE acces SET last = ?2 WHERE id = ?1').bind(d.id, new Date().toISOString()).run();
      const a = await allDocs(env, ['settings', 'drafts', 'public', 'library']);
      const s = a.settings || {};
      return json({ library: (a.library || {}).items || [], drafts: a.drafts, public: a.public, settings: { info: s.info || {}, periods: s.periods || [], tarifs: s.tarifs || [] } }, 200, { 'cache-control': 'no-store' });
    }
  }

  // ----- Administrateur (APP_TOKEN) -----
  if (!env.APP_TOKEN) return bad('Secret APP_TOKEN non défini dans Cloudflare.', 503);
  if (!isAdmin(request, env)) return bad('Jeton non reconnu.', 401);
  const aa = await accesAdmin(request, env, seg);
  if (aa) return aa;
  const pu = await pushAdmin(request, env, seg);
  if (pu) return pu;

  if (route === 'me' && m === 'GET') return json({ ok: true });
  if (route === 'all' && m === 'GET') return json(await allDocs(env), 200, { 'cache-control': 'no-store' });
  if (route === 'doc' && m === 'PUT') {
    const { path, data } = await request.json().catch(() => ({}));
    if (typeof path !== 'string' || !OK_PATH.test(path)) return bad('Chemin invalide.');
    if (data === null) {
      await env.DB.prepare('DELETE FROM docs WHERE path = ?1').bind(path).run();
    } else {
      if (typeof data !== 'object' || Array.isArray(data)) return bad('Document invalide.');
      const txt = JSON.stringify(data);
      if (txt.length > 900000) return bad('Document trop volumineux.', 413);
      await env.DB.prepare('INSERT INTO docs (path, data, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(path) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at')
        .bind(path, txt, new Date().toISOString()).run();
    }
    return json({ ok: true });
  }
  if (route === 'img' && m === 'POST') {
    const { type, data } = await request.json().catch(() => ({}));
    if (!/^image\/(jpeg|png|webp|gif)$/.test(type || '') || typeof data !== 'string') return bad('Image invalide.');
    if (data.length > 1400000) return bad('Image trop lourde (1 Mo maximum après réduction).', 413);
    // même image déjà enregistrée : on renvoie son identifiant au lieu d'en créer une copie
    const same = await env.DB.prepare('SELECT id FROM images WHERE type = ?1 AND length(data) = ?2 AND data = ?3 ORDER BY created_at LIMIT 1').bind(type, data.length, data).first();
    if (same) return json({ id: same.id, existing: true });
    const id = crypto.randomUUID();
    await env.DB.prepare('INSERT INTO images (id, type, data, created_at) VALUES (?1, ?2, ?3, ?4)').bind(id, type, data, new Date().toISOString()).run();
    return json({ id });
  }
  // doublons d'images (même contenu) : { idDoublon: idOriginal }
  // dépôt d'un fichier (corps brut, nom dans l'en-tête x-name) : 25 Mo maximum
  if (route === 'file' && m === 'POST') {
    if (!env.IMG) return bad('Stockage R2 non lié (liaison « IMG »).', 500);
    const len = +(request.headers.get('content-length') || 0);
    if (len > FILE_MAX) return bad('Fichier trop lourd (25 Mo maximum).', 413);
    const buf = await request.arrayBuffer();
    if (!buf.byteLength) return bad('Fichier vide.');
    if (buf.byteLength > FILE_MAX) return bad('Fichier trop lourd (25 Mo maximum).', 413);
    let name = 'fichier';
    try { name = decodeURIComponent(request.headers.get('x-name') || 'fichier'); } catch (e) {}
    name = name.replace(/[\u0000-\u001f\\/]/g, ' ').trim().slice(0, 180) || 'fichier';
    const type = (request.headers.get('content-type') || 'application/octet-stream').slice(0, 120);
    const id = 'f-' + crypto.randomUUID();
    await env.IMG.put('files/' + id, buf, { httpMetadata: { contentType: type }, customMetadata: { name } });
    return json({ id, name, size: buf.byteLength, type });
  }
  // suppression d'un fichier : refusée s'il est encore cité dans les réglages enregistrés
  if (route === 'file' && m === 'DELETE' && seg[1]) {
    const id = seg[1];
    if (!FILE_ID.test(id)) return bad('Identifiant invalide.');
    const used = await env.DB.prepare('SELECT path FROM docs WHERE data LIKE ?1 LIMIT 1').bind('%' + id + '%').first();
    if (used) return bad('Fichier utilisé : suppression impossible.', 409);
    if (env.IMG) await env.IMG.delete('files/' + id);
    return json({ ok: true });
  }
  if (route === 'imgdups' && m === 'GET') {
    const { results } = await env.DB.prepare('SELECT i.id AS id, (SELECT j.id FROM images j WHERE j.type = i.type AND length(j.data) = length(i.data) AND j.data = i.data ORDER BY j.created_at, j.id LIMIT 1) AS orig FROM images i').all();
    const map = {};
    for (const r of results) if (r.orig && r.orig !== r.id) map[r.id] = r.orig;
    return json(map, 200, { 'cache-control': 'no-store' });
  }
  if (route === 'img' && m === 'DELETE' && seg[1]) {
    const id = seg[1];
    // refus si l'image est encore utilisée quelque part (hors liste des images personnelles)
    const { results } = await env.DB.prepare('SELECT path, data FROM docs WHERE data LIKE ?1').bind('%' + id + '%').all();
    for (const r of results) {
      if (r.path !== 'config/settings') return bad('Image utilisée : suppression impossible.', 409);
      const st = JSON.parse(r.data); if (st.info) delete st.info.myImgs;
      if (JSON.stringify(st).includes(id)) return bad('Image utilisée : suppression impossible.', 409);
    }
    await env.DB.prepare('DELETE FROM images WHERE id = ?1').bind(id).run();
    if (env.IMG) { try { await env.IMG.delete(id); } catch (e) {} }
    return json({ ok: true });
  }
  if (route === 'backup' && m === 'GET') {
    const { results } = await env.DB.prepare('SELECT path, data, updated_at FROM docs ORDER BY path').all();
    const body = { app: 'le-programme', exportedAt: new Date().toISOString(), docs: results.map(r => ({ path: r.path, updated_at: r.updated_at, data: JSON.parse(r.data) })) };
    const name = 'sauvegarde-programme-' + new Date().toISOString().slice(0, 10) + '.json';
    return new Response(JSON.stringify(body, null, 1), { headers: { ...JSONH, 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'no-store' } });
  }
  if (route === 'restore' && m === 'POST') {
    const b = await request.json().catch(() => null);
    if (!b || b.app !== 'le-programme' || !Array.isArray(b.docs)) return bad('Fichier de sauvegarde non reconnu.');
    const docs = b.docs.filter(d => OK_PATH.test(d.path) && d.data && typeof d.data === 'object');
    const now = new Date().toISOString();
    await env.DB.batch([env.DB.prepare('DELETE FROM docs'),
      ...docs.map(d => env.DB.prepare('INSERT INTO docs (path, data, updated_at) VALUES (?1, ?2, ?3)').bind(d.path, JSON.stringify(d.data), now))]);
    return json({ ok: true, restored: docs.length });
  }
  return bad('Route inconnue.', 404);
}

// ----- Images : copie dans R2 (servie sans calcul), la base D1 reste la référence -----
// Première demande d'une image : décodage depuis D1 puis copie dans R2 ; ensuite, lecture directe dans R2.
function b64ToBytes(b64) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(b64);
  const s = atob(b64), n = s.length, u = new Uint8Array(n);
  for (let i = 0; i < n; i++) u[i] = s.charCodeAt(i);
  return u;
}
async function serveImg(env, id) {
  const H = t => ({ 'content-type': t || 'application/octet-stream', 'cache-control': 'public, max-age=31536000, immutable' });
  if (env.IMG) {
    try { const o = await env.IMG.get(id); if (o) return new Response(o.body, { headers: H(o.httpMetadata && o.httpMetadata.contentType) }); } catch (e) {}
  }
  const r = await env.DB.prepare('SELECT type, data FROM images WHERE id = ?1').bind(id).first();
  if (!r) return new Response('Introuvable', { status: 404 });
  const bin = b64ToBytes(r.data);
  if (env.IMG) { try { await env.IMG.put(id, bin, { httpMetadata: { contentType: r.type } }); } catch (e) {} }
  return new Response(bin, { headers: H(r.type) });
}

// ----- Fichiers à télécharger : servis depuis R2, toujours en pièce jointe -----
const FILE_MAX = 25 * 1024 * 1024;
const FILE_ID = /^f-[0-9a-f-]{36}$/;
async function serveFile(env, id, nameSeg) {
  if (!FILE_ID.test(id) || !env.IMG) return new Response('Introuvable', { status: 404 });
  const o = await env.IMG.get('files/' + id);
  if (!o) return new Response('Introuvable', { status: 404 });
  let name = (o.customMetadata && o.customMetadata.name) || 'fichier';
  if (nameSeg) { try { name = decodeURIComponent(nameSeg); } catch (e) {} }
  name = name.replace(/[\u0000-\u001f\\/"]/g, ' ').trim().slice(0, 180) || 'fichier';
  const ascii = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]/g, '_');
  return new Response(o.body, { headers: {
    'content-type': (o.httpMetadata && o.httpMetadata.contentType) || 'application/octet-stream',
    'content-disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    'x-content-type-options': 'nosniff', 'cache-control': 'public, max-age=86400' } });
}
