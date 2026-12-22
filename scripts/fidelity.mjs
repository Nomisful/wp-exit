#!/usr/bin/env node
// wp-exit optional step 3b: make the generated site look and behave like the WordPress original.
//
//   node scripts/fidelity.mjs --work .wp-exit-work --out ../client-site [--config site.json] [--concurrency 6]
//
// generate turns page-builder pages into Markdown in a plain theme. For a faithful
// copy this keeps each crawled page's rendered HTML as src/snapshots/<path>.html
// (the starter route renders a snapshot when one exists), strips what needed
// WordPress (lib/fidelity.mjs), downloads every CSS/JS/font/image the pages use,
// and adds a consent banner, form handling and floating contact buttons.
// Re-runnable: run it again after every `generate`. Assets are cached in
// <work>/assets, so they download once.
//
// --config (default <work>/fidelity.json, optional) is the site owner's file; keep it
// out of the wp-exit repo. All keys optional:
//   formspreeId       Formspree form ID for contact/comment forms (placeholder until set)
//   trackers          { ga4, googleTag, gtm, metaPixel, adsense, clarity } loaded only after consent
//   cookiePolicy      path linked from the consent banner, e.g. "/cookie-policy/"
//   contact           { label, messenger, phone, phoneLabel } floating chat/call buttons
//   domainRegisterUrl link shown when the domain checker finds a free name
//   extraPages        live paths the crawl never reached (e.g. author archives), fetched once
//   extraRedirects    { "/from/": "/to/" } redirects WordPress answers that the export lacks
//   dropGenerated     files under src/content that generate wrote but WordPress does not serve
//   siteAssets        a folder copied over the site last (owner's own overrides)
//
// Writes <work>/fidelity-report.json. Exit codes: 0 done (unavailable assets are
// reported, not fatal: some are dead on WordPress too), 1 error.

import { readFile, writeFile, mkdir, copyFile, readdir, stat, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { makeCleaner, assetPaths, cssRefs, hostRegex } from '../lib/fidelity.mjs';
import { USER_AGENT } from '../lib/crawl.mjs';

const TEMPLATE = fileURLToPath(new URL('../templates/fidelity/', import.meta.url));
const { values: opts } = parseArgs({ options: {
  work: { type: 'string', default: '.wp-exit-work' }, out: { type: 'string' }, config: { type: 'string' },
  concurrency: { type: 'string', default: '6' },
} });
if (!opts.out) { console.error('usage: fidelity.mjs --work <dir> --out <site> [--config <file>]'); process.exit(1); }
const WORK = resolve(opts.work);
const SITE = resolve(opts.out);
const CACHE = join(WORK, 'assets');
const configFile = opts.config ? resolve(opts.config) : join(WORK, 'fidelity.json');
const config = existsSync(configFile) ? JSON.parse(await readFile(configFile, 'utf8')) : {};
const inventory = JSON.parse(await readFile(join(WORK, 'inventory.json'), 'utf8'));
const ORIGIN = new URL(inventory.origin).origin;
const log = (m) => console.error(m);

async function fetchAsset(path) {
  const cached = join(CACHE, path);
  if (existsSync(cached) && (await stat(cached)).size > 0) return { path, ok: true };
  const pub = join(SITE, 'public', path); // e.g. media generate already downloaded
  if (existsSync(pub) && (await stat(pub)).size > 0) { await mkdir(dirname(cached), { recursive: true }); await copyFile(pub, cached); return { path, ok: true }; }
  let lastErr = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      // Slow hosts serve large images at a few KB/s, hence the long timeout.
      const res = await fetch(ORIGIN + encodeURI(path), { headers: { 'user-agent': 'wp-exit-media/0.1' }, signal: AbortSignal.timeout(300_000) });
      if (res.status === 404 || res.status === 410) return { path, ok: false, error: `HTTP ${res.status}` };
      if (!res.ok) { lastErr = `HTTP ${res.status}`; await new Promise((r) => setTimeout(r, 2000 * attempt)); continue; }
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length > 25 * 1024 * 1024) return { path, ok: false, error: `too large for Pages (${bytes.length} bytes)` };
      await mkdir(dirname(cached), { recursive: true });
      await writeFile(cached, bytes);
      return { path, ok: true, fresh: true };
    } catch (e) { lastErr = `network: ${e.message}`; await new Promise((r) => setTimeout(r, 2000 * attempt)); }
  }
  return { path, ok: false, error: lastErr };
}

async function pool(items, n, fn) {
  const queue = [...items];
  const results = [];
  await Promise.all(Array.from({ length: n }, async () => {
    for (let it = queue.shift(); it !== undefined; it = queue.shift()) results.push(await fn(it));
  }));
  return results;
}

async function copyTree(from, to) {
  for (const name of await readdir(from)) {
    if (name.startsWith('._')) continue; // macOS resource forks on external drives
    const s = join(from, name), d = join(to, name);
    if ((await stat(s)).isDirectory()) await copyTree(s, d);
    else { await mkdir(dirname(d), { recursive: true }); await copyFile(s, d); }
  }
}

// ---------- pages ----------
const attachmentPaths = new Set(inventory.items.filter((i) => i.type === 'attachment').map((i) => { const u = new URL(i.link); return u.pathname + u.search; }));
const pages = inventory.urls.filter((u) => u.status === 200 && u.htmlFile && !u.path.includes('?') && !attachmentPaths.has(u.path));
for (const path of config.extraPages ?? []) {
  const htmlFile = `html/extra-${path.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '')}.html`;
  if (!existsSync(join(WORK, htmlFile))) {
    const res = await fetch(ORIGIN + path, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(300_000) });
    if (!res.ok) throw new Error(`extra page ${path}: HTTP ${res.status}`);
    await mkdir(join(WORK, 'html'), { recursive: true });
    await writeFile(join(WORK, htmlFile), await res.text());
  }
  if (!pages.some((u) => u.path === path)) pages.push({ path, status: 200, htmlFile });
}
log(`fidelity: ${pages.length} pages`);

for (const f of config.dropGenerated ?? []) await rm(join(SITE, 'src', 'content', f), { force: true });
if (Object.keys(config.extraRedirects ?? {}).length) {
  const rf = join(SITE, 'public', '_redirects');
  let r = await readFile(rf, 'utf8');
  for (const [from, to] of Object.entries(config.extraRedirects)) if (!r.split('\n').some((l) => l.startsWith(from + ' '))) r += `${from} ${to} 301\n`;
  await writeFile(rf, r);
}

const trackers = Object.fromEntries(Object.entries(config.trackers ?? {}).filter(([, v]) => v));
const consent = Object.keys(trackers).length > 0;
const clean = makeCleaner({
  origin: ORIGIN, formspreeId: config.formspreeId, contact: config.contact, domainRegisterUrl: config.domainRegisterUrl,
  scripts: [...(consent ? ['/consent.js'] : []), '/site.js'],
});
const snapDir = join(SITE, 'src', 'snapshots');
await rm(snapDir, { recursive: true, force: true }); // no stale snapshot outlives its page
const wanted = new Set();
let domainForm = false;
const deadLinks = [];
for (const u of pages) {
  const r = clean(await readFile(join(WORK, u.htmlFile), 'utf8'), u.path);
  domainForm ||= r.domainForm;
  if (r.deadLinks) deadLinks.push({ path: u.path, count: r.deadLinks });
  const key = u.path === '/' ? 'index' : u.path.replace(/^\/+|\/+$/g, '');
  const file = join(snapDir, `${key}.html`);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, r.html);
  for (const p of assetPaths(r.html)) wanted.add(p);
}

// ---------- assets: pages' files, then CSS url()/@import until nothing new appears ----------
const failed = [];
const done = new Set();
const concurrency = Number(opts.concurrency);
for (let todo = [...wanted]; todo.length;) {
  todo.forEach((p) => done.add(p));
  log(`fidelity: fetching ${todo.length} assets`);
  const results = await pool(todo, concurrency, async (p) => {
    const r = await fetchAsset(p);
    if (r.fresh) log(`  + ${p}`);
    return r;
  });
  const next = new Set();
  for (const r of results) {
    if (!r.ok) { failed.push(r); continue; }
    if (r.path.endsWith('.css')) for (const ref of cssRefs(await readFile(join(CACHE, r.path), 'utf8'), r.path, ORIGIN)) if (!done.has(ref)) next.add(ref);
  }
  todo = [...next];
}
const HOST = hostRegex(ORIGIN);
for (const p of done) {
  const src = join(CACHE, p);
  if (!existsSync(src)) continue;
  await mkdir(dirname(join(SITE, 'public', p)), { recursive: true });
  // Absolute site URLs in CSS would keep loading from WordPress until cutover.
  if (p.endsWith('.css')) await writeFile(join(SITE, 'public', p), (await readFile(src, 'utf8')).replace(HOST, ''));
  else await copyFile(src, join(SITE, 'public', p));
}

// ---------- site scripts ----------
await copyFile(join(TEMPLATE, 'public', 'site.js'), join(SITE, 'public', 'site.js'));
if (consent) {
  const js = (await readFile(join(TEMPLATE, 'public', 'consent.js'), 'utf8'))
    .replace('__TRACKERS__', JSON.stringify(trackers))
    .replace('__POLICY__', JSON.stringify(config.cookiePolicy ?? ''));
  await writeFile(join(SITE, 'public', 'consent.js'), js);
}
if (domainForm) {
  await copyTree(join(TEMPLATE, 'functions'), join(SITE, 'functions'));
  // Pages only runs Functions on paths listed in _routes.json; without this /api/domain-check is a static 404.
  const rf = join(SITE, 'public', '_routes.json');
  const routes = existsSync(rf) ? JSON.parse(await readFile(rf, 'utf8')) : { version: 1, include: [], exclude: [] };
  if (!routes.include.includes('/api/*')) {
    routes.include = [...routes.include, '/api/*'].sort();
    await writeFile(rf, JSON.stringify(routes, null, 2) + '\n');
  }
}
if (config.siteAssets) await copyTree(resolve(dirname(configFile), config.siteAssets), SITE);

await writeFile(join(WORK, 'fidelity-report.json'), JSON.stringify({ pages: pages.length, assets: done.size, failed, deadLinks }, null, 2));
log(`fidelity: ${pages.length} pages, ${done.size} assets, ${failed.length} not available`);
for (const f of failed) log(`  ! ${f.path}: ${f.error}`);
if (deadLinks.length) log(`fidelity: ${deadLinks.reduce((n, d) => n + d.count, 0)} link(s) on ${deadLinks.length} page(s) go nowhere without WordPress ("#", empty, Elementor popups); see deadLinks in fidelity-report.json`);
