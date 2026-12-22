// Point d'entrée du Worker : /api/* → API, le reste → fichiers statiques de public/
import { handleApi } from './api.js';

const SITE = 'https://app-prog.applicationfreestudio.workers.dev'; // adresse officielle (lien canonique)
// pages servies sous une vraie adresse (l'appli s'ouvre ensuite sur la page correspondante)
const SEO_PAGES = {
  '/programme': {
    title: 'Programme des activités — Espace jeunes de Selles-sur-Cher',
    desc: "Le programme de l'Espace jeunes de Selles-sur-Cher : activités, sorties, soirées, ateliers et vacances, jour par jour.",
  },
  '/infos': {
    title: 'Infos pratiques et horaires — Espace jeunes de Selles-sur-Cher',
    desc: "Horaires d'accueil, adresse, contacts et informations pratiques de l'Espace jeunes de Selles-sur-Cher, labellisé Info Jeunes Val de Cher Controis.",
  },
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      try { return await handleApi(request, env); }
      catch (e) { return new Response(JSON.stringify({ error: 'Erreur serveur' }), { status: 500, headers: { 'content-type': 'application/json' } }); }
    }
    // v261222.9 : favicon tiré du logo du créateur (même image que l'en-tête et l'icône de l'appli)
    if (url.pathname === '/favicon.ico' || url.pathname === '/favicon-192.png') {
      try { return await handleApi(new Request(new URL('/api/favicon', url.origin), { method: 'GET' }), env); } catch (e) {}
    }
    // fichier de validation Google (Search Console) : servi tel quel, sans la redirection automatique de « .html » vers l'adresse sans extension
    if (url.pathname === '/google13fa453256b72d41.html') {
      const r = await env.ASSETS.fetch(new Request(new URL('/google13fa453256b72d41', url.origin)));
      return new Response(await r.text(), { status: r.ok ? 200 : 404, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    // v261214.3 : vraies adresses pour le référencement : /programme et /infos servent l'appli avec un titre et une description propres
    const PAGE = SEO_PAGES[url.pathname.replace(/\/+$/, '')];
    if (PAGE) {
      if (url.pathname.endsWith('/')) return Response.redirect(url.origin + url.pathname.replace(/\/+$/, '') + url.search, 301);
      const r = await env.ASSETS.fetch(new Request(new URL('/', url.origin)));
      const abs = SITE + url.pathname.replace(/\/+$/, '');
      const meta = (sel, attr, v) => [sel, { element(e) { e.setAttribute(attr, v); } }];
      let rw = new HTMLRewriter()
        .on('title', { element(e) { e.setInnerContent(PAGE.title); } });
      for (const [sel, h] of [
        meta('meta[name="description"]', 'content', PAGE.desc),
        meta('link[rel="canonical"]', 'href', abs),
        meta('meta[property="og:url"]', 'content', abs),
        meta('meta[property="og:title"]', 'content', PAGE.title),
        meta('meta[property="og:description"]', 'content', PAGE.desc),
        meta('meta[name="twitter:title"]', 'content', PAGE.title),
        meta('meta[name="twitter:description"]', 'content', PAGE.desc),
      ]) rw = rw.on(sel, h);
      const res = rw.transform(r);
      const hd = new Headers(res.headers); hd.set('content-type', 'text/html; charset=utf-8'); hd.set('cache-control', 'public, max-age=0, must-revalidate');
      return new Response(res.body, { status: 200, headers: hd });
    }
    // v261221.18 : /famille → l'Espace famille (adresse réglée dans le créateur, sinon celle par défaut) ; utilisé par les notifications
    if (url.pathname.replace(/\/+$/, '') === '/famille') {
      let to = 'https://espacefamille.aiga.fr/index.html?dossier=11696191';
      try {
        const r = await env.DB.prepare("SELECT data FROM docs WHERE path = 'config/settings'").first();
        const info = ((r ? JSON.parse(r.data) : {}) || {}).info || {};
        if (info.resaUrl != null) { const v = String(info.resaUrl).trim(); to = !v ? '/' : /^https?:\/\//i.test(v) ? v : 'https://' + v; }
      } catch (e) {}
      return new Response(null, { status: 302, headers: { location: to, 'cache-control': 'no-store' } });
    }
    // adresse parlante : /espacejeunesdeselles (et ses variantes : majuscules, accents, tirets, « sur-cher ») → accueil de l'appli
    const slug = decodeURIComponent(url.pathname).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z]/g, '');
    if (/^espacesjeunes|^espacejeunes|^espacejeune/.test(slug) && /selles?(surcher)?$/.test(slug)) {
      return Response.redirect(url.origin + '/' + url.search, 302);
    }
    return env.ASSETS.fetch(request);
  },
};
