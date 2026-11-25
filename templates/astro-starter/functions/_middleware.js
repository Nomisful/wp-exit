// Cloudflare Pages middleware (eng review D4, D11). Runs ONLY on the paths
// listed in public/_routes.json, so the static _redirects rules keep working
// everywhere else. Uses the same matcher verify.mjs tests against.
import { matchEdge } from '../lib/rules.mjs';
import rules from '../edge-rules.json';

export async function onRequest({ request, next }) {
  const url = new URL(request.url);
  const hit = matchEdge(url.pathname + url.search, rules);
  if (!hit) return next();
  if (hit.status === 410) {
    return new Response('Gone', { status: 410, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
  return Response.redirect(new URL(hit.location, url).href, 301);
}
