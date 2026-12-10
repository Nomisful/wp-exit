// Decides what every old WordPress URL becomes (design: "WordPress URL classes").
//
// Pure: takes inventory.json (+ classify plan) and returns the pages to build,
// the _redirects rules, edge rules, the SEO baseline and any TODOs. Every
// redirect is flattened to its final target and written in the site's
// canonical slash form, so no old URL is more than one hop from its page.

import { MOVED, GONE, OK, stripTrailingSlash } from './rules.mjs';
import { pickSnapshot } from './seo-compare.mjs';
import { INTERNAL_TYPES } from './wxr.mjs';

export const PAGE_SIZE = 10;
export const DEFAULT_GONE = ['/wp-admin/*', '/wp-login.php', '/xmlrpc.php', '/comments/feed/', '/*/feed/'];
const BLOG_CANDIDATES = ['/blog/', '/news/', '/articles/', '/journal/'];
const RSS_PATH = '/rss.xml';
const FILE_EXT = /\.[a-z0-9]{2,5}$/i;
const DATE_ARCHIVE = /^\/\d{4}(\/\d{2}(\/\d{2})?)?\/?$/;

export function detectSlashPolicy(items) {
  const paths = items
    .filter((it) => it.status === 'publish' && it.path && !it.path.includes('?') && it.path !== '/')
    .map((it) => it.path);
  const withSlash = paths.filter((p) => p.endsWith('/')).length;
  return withSlash >= paths.length - withSlash ? 'always' : 'never';
}

export function canonicalizer(policy) {
  return (path) => {
    if (!path || path === '/' || path.includes('?') || FILE_EXT.test(stripTrailingSlash(path))) return path;
    return policy === 'always' ? (path.endsWith('/') ? path : `${path}/`) : stripTrailingSlash(path);
  };
}

const pathOnly = (p) => p.split('?')[0];

export function buildUrlMap(inventory, { productionOrigin = inventory.origin } = {}) {
  const todos = [];
  const warnings = [];
  const urlByPath = new Map(inventory.urls.map((u) => [u.path, u]));
  const liveHtml = (path) => {
    const u = path && (urlByPath.get(path) ?? urlByPath.get(stripTrailingSlash(path)) ?? urlByPath.get(`${stripTrailingSlash(path)}/`));
    return Boolean(u?.snapshot && u.status >= 200 && u.status < 300);
  };
  // Pages and posts are content. Internal types never are. Any other custom type
  // (a portfolio, say) only when its URL was crawled as a live HTML page.
  const isContentType = (it) => it.type === 'page' || it.type === 'post' ||
    (it.type !== 'attachment' && !INTERNAL_TYPES.has(it.type) && liveHtml(it.path));
  const items = inventory.items;
  const byId = new Map(items.map((it) => [it.id, it]));
  const published = items.filter((it) => it.status === 'publish' && isContentType(it));
  const policy = detectSlashPolicy(published);
  const canon = canonicalizer(policy);

  // New path for a published item. Plain permalinks (?p=14) get a pretty path.
  const newPathOf = (it) => {
    if (!it.path) return null;
    if (it.path.includes('?')) return canon(`/${it.slug || it.id}/`);
    return canon(it.path);
  };

  // Blog listing: reuse an empty WordPress "posts page", else /blog/.
  const posts = published.filter((it) => it.type === 'post').sort((a, b) => b.date.localeCompare(a.date));
  const withSlash = (path) => (path.endsWith('/') ? path : `${path}/`);
  const emptyPostsPage = published.find((it) => it.type === 'page' && it.path && !it.path.includes('?') &&
    !it.content.trim() && !it.builder && BLOG_CANDIDATES.includes(withSlash(it.path)));
  const takenPaths = new Set(published.map(newPathOf));
  let blogBase = null;
  if (posts.length) {
    blogBase = emptyPostsPage ? newPathOf(emptyPostsPage) : BLOG_CANDIDATES.map(canon).find((p) => !takenPaths.has(p)) ?? canon('/posts-archive/');
  }
  const blogPages = blogBase ? Math.max(1, Math.ceil(posts.length / PAGE_SIZE)) : 0;
  const blogPagePath = (n) => (n <= 1 ? blogBase : canon(`${stripTrailingSlash(blogBase)}/page/${n}/`));

  const snapshotFor = (oldPath) => {
    const u = urlByPath.get(oldPath) ?? urlByPath.get(canon(oldPath)) ?? urlByPath.get(stripTrailingSlash(oldPath));
    return u?.snapshot ? { snapshot: u.snapshot, htmlFile: u.htmlFile, url: u } : { url: u };
  };

  // ---- pages to build ----
  const pages = [];
  const pagePaths = new Set();
  const addPage = (page) => { pages.push(page); pagePaths.add(page.path); };

  const home = snapshotFor('/');
  addPage({ kind: 'home', collection: 'pages', path: '/', title: inventory.site.title, htmlFile: home.htmlFile, snapshot: home.snapshot });
  if (!home.htmlFile) todos.push({ path: '/', blocking: true, msg: 'homepage was not crawled; its content must be written by hand' });

  for (const it of published) {
    const path = newPathOf(it);
    if (!path || path === '/' || (emptyPostsPage && it === emptyPostsPage)) continue;
    const s = snapshotFor(it.path);
    addPage({
      kind: it.type === 'post' ? 'post' : 'page',
      collection: it.type === 'post' ? 'posts' : 'pages',
      path, item: it, title: it.title, htmlFile: s.htmlFile, snapshot: s.snapshot,
      source: it.builder || !it.content.trim() ? 'rendered' : 'wxr',
    });
    if (!s.snapshot) warnings.push(`${path}: no crawled SEO snapshot; title/description come from the export`);
    if ((it.builder || !it.content.trim()) && !s.htmlFile) {
      todos.push({ path, blocking: true, msg: `${it.builder ?? 'empty'} page has no crawled HTML to take content from` });
    }
  }

  for (let n = 1; n <= blogPages; n++) {
    const s = snapshotFor(n === 1 ? (emptyPostsPage?.path ?? blogBase) : blogPagePath(n));
    addPage({
      kind: 'blog', collection: 'archives', path: blogPagePath(n), title: n === 1 ? 'Blog' : `Blog, page ${n}`,
      postPaths: posts.slice((n - 1) * PAGE_SIZE, n * PAGE_SIZE).map(newPathOf), page: n, pages: blogPages,
      snapshot: s.snapshot,
    });
  }

  // Taxonomy archives that were live (e.g. /category/diy/) stay as list pages.
  const termPosts = new Map();
  for (const p of posts) for (const t of p.terms) {
    const key = `${t.taxonomy}:${t.slug}`;
    if (!termPosts.has(key)) termPosts.set(key, { term: t, paths: [] });
    termPosts.get(key).paths.push(newPathOf(p));
  }
  const archiveFor = (path) => {
    const segs = stripTrailingSlash(pathOnly(path)).split('/').filter(Boolean);
    if (segs.length !== 2) return null;
    for (const { term, paths } of termPosts.values()) if (term.slug === segs[1]) return { term, paths };
    return null;
  };

  // ---- redirects, baseline ----
  const redirectTo = new Map(); // from (as requested) -> target
  const addRedirect = (from, to, why) => {
    if (from === to || stripTrailingSlash(from) === stripTrailingSlash(to)) return; // slash variants: host 308s
    if (pagePaths.has(from) || pagePaths.has(canon(from))) { warnings.push(`${from}: ${why} skipped, a page lives here`); return; }
    redirectTo.set(from, to);
  };

  const attachmentTarget = (att) => {
    const parent = byId.get(att.parent);
    if (parent && parent.status === 'publish' && isContentType(parent)) return newPathOf(parent);
    if (att.attachmentUrl) { try { return new URL(att.attachmentUrl).pathname; } catch { /* fall through */ } }
    return blogBase ?? '/';
  };
  const attachmentByPath = new Map(items.filter((it) => it.type === 'attachment' && it.path).map((it) => [canon(it.path), it]));

  const query = { p: {}, page_id: {} };
  for (const it of items) {
    if (!it.id) continue;
    if (it.type === 'attachment') query.p[it.id] = attachmentTarget(it);
    else if (it.status === 'publish' && isContentType(it)) {
      (it.type === 'page' ? query.page_id : query.p)[it.id] = newPathOf(it);
      if (it.type === 'page') query.p[it.id] = newPathOf(it);
    }
  }

  const entries = [];
  const pendingOutcome = []; // { path, outcome, target?, snapshot? }

  for (const u of inventory.urls) {
    const p = u.path;
    if (u.gap) { warnings.push(`${p}: crawl gap (${u.error}); resolve before handoff`); continue; }
    if (u.status === 404 || u.status === 410) continue;

    if (p.includes('?')) {
      const params = new URLSearchParams(p.split('?')[1]);
      if (pathOnly(p) === '/' && params.has('s')) { pendingOutcome.push({ path: p, outcome: MOVED, target: '/' }); continue; }
      const id = params.get('p') ?? params.get('page_id');
      const target = id && (params.has('page_id') ? query.page_id[id] : query.p[id]);
      if (pathOnly(p) === '/' && target) { pendingOutcome.push({ path: p, outcome: MOVED, target }); continue; }
      if (u.status >= 200 && u.status < 300 && u.snapshot) todos.push({ path: p, blocking: true, msg: 'live URL with a query string has no mapping' });
      continue;
    }

    if (u.status >= 300 && u.status < 400) {
      if (u.location) addRedirect(p, u.location, 'existing WordPress redirect');
      continue;
    }
    if (u.status < 200 || u.status >= 300) continue;

    if (!u.snapshot) {
      if (p === '/feed/' || p === '/feed') addRedirect(p, RSS_PATH, 'site feed');
      continue; // non-HTML files (feeds, xml, media) are not SEO pages
    }
    if (pagePaths.has(canon(p)) || pagePaths.has(p)) {
      pendingOutcome.push({ path: p, outcome: OK, snapshot: pickSnapshot(u.snapshot), page: canon(p) });
      continue;
    }
    const att = attachmentByPath.get(canon(p));
    if (att) { addRedirect(p, attachmentTarget(att), 'attachment page'); continue; }
    const archive = archiveFor(p);
    if (archive) {
      addPage({ kind: 'archive', collection: 'archives', path: canon(p), title: archive.term.name, postPaths: archive.paths, snapshot: u.snapshot });
      pendingOutcome.push({ path: p, outcome: OK, snapshot: pickSnapshot(u.snapshot), page: canon(p) });
      continue;
    }
    if (/^\/author\//.test(p) || DATE_ARCHIVE.test(p)) { addRedirect(p, blogBase ?? '/', 'author/date archive'); continue; }
    const rootPage = /^\/page\/(\d+)\/?$/.exec(p);
    if (rootPage) { const n = Number(rootPage[1]); addRedirect(p, n <= blogPages ? blogPagePath(n) : (blogBase ?? '/'), 'pagination'); continue; }
    todos.push({ path: p, blocking: true, msg: 'live page has no new page; map it with add-redirect or mark it 410' });
  }

  for (const r of inventory.redirection ?? []) {
    if (!r.enabled) continue;
    if (r.regex) { todos.push({ path: r.source, blocking: false, msg: 'regex Redirection rule is not migrated; recreate it by hand if still needed' }); continue; }
    if (![301, 302, 307, 308].includes(r.code)) continue;
    addRedirect(r.source, r.target, 'Redirection plugin rule');
  }

  // ---- flatten every redirect to its final target ----
  const resolveTarget = (to) => {
    const seen = new Set();
    let current = to;
    for (;;) {
      if (/^https?:\/\//.test(current)) {
        const u = new URL(current);
        if (u.origin !== new URL(inventory.origin).origin) return current; // external stays absolute
        current = u.pathname + u.search;
      }
      const next = redirectTo.get(current) ?? redirectTo.get(canon(current)) ?? redirectTo.get(stripTrailingSlash(current));
      if (next === undefined) return current.includes('?') || FILE_EXT.test(current) ? current : canon(current);
      if (seen.has(current)) throw new Error(`redirect loop in the old site involving ${current}`);
      seen.add(current);
      current = next;
    }
  };

  const redirects = [];
  for (const [from, to] of redirectTo) {
    const final = resolveTarget(to);
    if (stripTrailingSlash(final) === stripTrailingSlash(from)) continue;
    redirects.push({ from, to: final, status: MOVED });
    if (!inventory.urls.some((u) => u.path === from && u.gap)) pendingOutcome.push({ path: from, outcome: MOVED, target: final });
  }
  redirects.sort((a, b) => a.from.localeCompare(b.from));

  const seenEntry = new Set();
  for (const e of pendingOutcome) {
    if (seenEntry.has(e.path)) continue;
    seenEntry.add(e.path);
    const entry = { path: e.path, outcome: e.outcome, history: [] };
    if (e.outcome === MOVED) entry.target = e.target.includes('?') ? e.target : resolveTarget(e.target);
    if (e.snapshot) entry.snapshot = e.snapshot;
    entries.push(entry);
  }
  entries.sort((a, b) => a.path.localeCompare(b.path));

  const edge = {
    gone: [...DEFAULT_GONE],
    query: [
      { param: 'p', values: Object.fromEntries(Object.entries(query.p).filter(([, t]) => t).map(([id, t]) => [id, resolveTarget(t)])) },
      { param: 'page_id', values: Object.fromEntries(Object.entries(query.page_id).filter(([, t]) => t).map(([id, t]) => [id, resolveTarget(t)])) },
      { param: 's', target: '/' },
    ],
  };

  return {
    policy,
    blogBase,
    pages,
    redirects,
    edge,
    baseline: { version: 1, productionOrigin, entries },
    todos,
    warnings,
  };
}
