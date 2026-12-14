// Point d'entrée du Worker : /api/* → API, le reste → fichiers statiques de public/
import { handleApi } from './api.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      try { return await handleApi(request, env); }
      catch (e) { return new Response(JSON.stringify({ error: 'Erreur serveur' }), { status: 500, headers: { 'content-type': 'application/json' } }); }
    }
    // fichier de validation Google (Search Console) : servi tel quel, sans la redirection automatique de « .html » vers l'adresse sans extension
    if (url.pathname === '/google13fa453256b72d41.html') {
      const r = await env.ASSETS.fetch(new Request(new URL('/google13fa453256b72d41', url.origin)));
      return new Response(await r.text(), { status: r.ok ? 200 : 404, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    // adresse parlante : /espacejeunesdeselles (et ses variantes : majuscules, accents, tirets, « sur-cher ») → accueil de l'appli
    const slug = decodeURIComponent(url.pathname).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z]/g, '');
    if (/^espacesjeunes|^espacejeunes|^espacejeune/.test(slug) && /selles?(surcher)?$/.test(slug)) {
      return Response.redirect(url.origin + '/' + url.search, 302);
    }
    return env.ASSETS.fetch(request);
  },
};
