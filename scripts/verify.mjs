#!/usr/bin/env node
// wp-exit verify: proves no old URL or SEO signal was lost.
//
// Static (build gate, runs inside `npm run build`):
//   node scripts/verify.mjs --static dist --mode guard
// Live (preview or production URL):
//   node scripts/verify.mjs --target https://abc.site.pages.dev --mode parity
//   node scripts/verify.mjs --target https://example.com --mode guard \
//     --noncanonical-origin http://www.example.com --sample 20
// Shared hosting (a firewall blocks bursts of redirects): pace requests and allow slow pages
//   node scripts/verify.mjs --target https://example.com --mode guard --gap-ms 3000 --timeout-ms 300000
// Baseline integrity against main (eng review D3; CI checks out with fetch-depth 0):
//   node scripts/verify.mjs --against origin/main
//
// Modes can be combined. Exit code 1 on any failure.

import { readFile, access, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import {
  parseRedirects, validateEdgeRules, validateBaseline, checkRuleBacking, checkBaselineTransition,
  findRouteOverlaps, routeMatches, patternKind, samePath, stripTrailingSlash, MOVED, GONE, OK,
} from '../lib/rules.mjs';
import { extractSeo } from '../lib/seo-head.mjs';
import { compareParity, checkGuard, pickSnapshot } from '../lib/seo-compare.mjs';

const UA = 'wp-exit-verify/0.1';
const PROBE_SUFFIX = 'wp-exit-probe';

async function readText(path, fallback) {
  try { return await readFile(path, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw new Error(`${path}: ${e.message}`);
  }
}

const exists = (p) => access(p).then(() => true, () => false);
const isFile = (p) => stat(p).then((s) => s.isFile(), () => false);

export async function htmlFileFor(dist, path) {
  const clean = decodeURIComponent(path);
  const candidates = clean.endsWith('/')
    ? [join(dist, clean, 'index.html')]
    : [join(dist, `${clean}.html`), join(dist, clean, 'index.html'), ...(clean.endsWith('.html') ? [join(dist, clean)] : [])];
  for (const c of candidates) if (await exists(c)) return c;
  return null;
}

function compareSeo(mode, entry, seo, productionOrigin) {
  const ctx = { productionOrigin, path: entry.path };
  const actual = pickSnapshot(seo);
  return mode === 'parity' ? compareParity(entry.snapshot, actual, ctx) : checkGuard(entry.snapshot, actual, ctx);
}

export async function loadInputs({ baseline, edge }) {
  const b = JSON.parse(await readText(baseline));
  const e = JSON.parse(await readText(edge, '{"gone":[],"query":[]}'));
  const errors = [...validateBaseline(b), ...validateEdgeRules(e)];
  return { baseline: b, edge: e, errors };
}

// ---------------------------------------------------------------------------
// Static mode
// ---------------------------------------------------------------------------

export async function runStatic({ dist, baseline, edge, mode = 'guard' }) {
  const failures = [];
  const fail = (path, msg) => failures.push({ path, msg });
  const inputs = await loadInputs({ baseline, edge });
  inputs.errors.forEach((m) => fail('-', m));
  if (inputs.errors.length) return { failures, checked: 0 };
  const { baseline: b, edge: e } = inputs;

  const redirects = parseRedirects(await readText(join(dist, '_redirects'), ''));
  const routesText = await readText(join(dist, '_routes.json'), null);
  const needsRoutes = e.gone.length > 0 || e.query.length > 0;
  let routes = { version: 1, include: [], exclude: [] };
  if (routesText) routes = JSON.parse(routesText);
  else if (needsRoutes) fail('-', '_routes.json is missing but edge rules exist (the middleware would never run)');

  // D4: a _redirects source served by the Function is silently ignored by Cloudflare.
  for (const from of findRouteOverlaps(redirects, routes)) fail(from, '_redirects source is routed to the middleware and would be ignored');

  // D3 static half: every 301/410 entry backed by the right rule.
  checkRuleBacking(b, redirects, e).forEach((m) => fail(m.split(':')[0], m));

  for (const entry of b.entries) {
    if (entry.outcome === GONE) {
      const routed = entry.path.includes('?')
        ? routes.include.includes('/')
        : routes.include.some((r) => routeMatches(r, stripTrailingSlash(entry.path)) || routeMatches(r, entry.path));
      if (!routed) fail(entry.path, '410 entry is not routed to the middleware in _routes.json');
    }
    if (entry.outcome === MOVED && !/^https?:\/\//.test(entry.target)) {
      // A 301 to a file or page the build does not contain lands on a 404 (or a host's fallback page).
      const t = entry.target.split(/[?#]/)[0];
      if (!(await htmlFileFor(dist, t)) && !(await isFile(join(dist, decodeURIComponent(t))))) fail(entry.path, `redirect target ${t} is not in the build`);
    }
    if (entry.outcome !== OK) continue;
    if (entry.path.includes('?')) { fail(entry.path, '200 entries cannot carry a query string'); continue; }
    const file = await htmlFileFor(dist, entry.path);
    if (!file) { fail(entry.path, 'no built page for this URL'); continue; }
    compareSeo(mode, entry, extractSeo(await readText(file)), b.productionOrigin).forEach((m) => fail(entry.path, m));
  }
  return { failures, checked: b.entries.length };
}

// ---------------------------------------------------------------------------
// Live mode
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One shared request gate for the whole live run (main loop, 410 probes, non-canonical hops):
// requests start at least gapMs apart however many workers run, because shared hosts'
// firewalls block an IP that sends a burst of redirects. A dropped connection is retried
// once after a pause; an HTTP answer of any status is never retried.
export function makeGetter(fetchImpl, { gapMs = 0, timeoutMs = 15_000 } = {}) {
  // Slots are handed out one at a time and measured from the previous request's real start,
  // so a late wake-up can never squeeze two requests closer than gapMs.
  let queue = Promise.resolve();
  let last = -Infinity;
  const slot = () => (queue = queue.then(async () => {
    const wait = last + gapMs - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
  }));
  const once = async (url) => {
    if (gapMs) await slot();
    const res = await fetchImpl(url, { redirect: 'manual', headers: { 'user-agent': UA }, signal: AbortSignal.timeout(timeoutMs) });
    // Only HTML is read: status and headers decide media checks, and media bodies over a slow
    // route cost gigabytes. Cancel (not ignore) the rest: an unread body on a connection the
    // server closes crashes Node's fetch (undici).
    const type = res.headers.get('content-type');
    const html = !type || /text\/html/i.test(type);
    const body = html ? await res.text() : (await res.body?.cancel(), '');
    return { status: res.status, headers: res.headers, text: async () => body };
  };
  return async (url) => {
    try { return await once(url); } catch {
      await sleep(Math.max(gapMs, 1000));
      return once(url);
    }
  };
}

function locationPath(res, base) {
  const loc = res.headers.get('location');
  if (!loc) return null;
  const u = new URL(loc, base);
  return u.pathname + u.search;
}

async function pool(items, limit, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const item = items[i++]; await fn(item); }
  });
  await Promise.all(workers);
}

function slashVariant(path) {
  if (path === '/' || path.includes('?') || /\.[a-z0-9]{2,5}$/i.test(path)) return null;
  return path.endsWith('/') ? path.slice(0, -1) : `${path}/`;
}

export async function runLive({ target, baseline, edge, mode = 'guard', concurrency = 8, noncanonicalOrigin, sample = 20, fetchImpl = globalThis.fetch, gapMs = 0, timeoutMs = 15_000 }) {
  const failures = [];
  const fail = (path, msg) => failures.push({ path, msg });
  const inputs = await loadInputs({ baseline, edge });
  inputs.errors.forEach((m) => fail('-', m));
  if (inputs.errors.length) return { failures, checked: 0 };
  const { baseline: b, edge: e } = inputs;
  const origin = new URL(target).origin;
  let checked = 0;

  const get = makeGetter(fetchImpl, { gapMs, timeoutMs });
  const safeGet = async (path, url) => {
    try { return await get(url); } catch (err) { fail(path, `request failed: ${err.message}`); return null; }
  };

  await pool(b.entries, concurrency, async (entry) => {
    checked++;
    const res = await safeGet(entry.path, origin + entry.path);
    if (!res) return;

    if (entry.outcome === GONE) {
      if (res.status !== GONE) fail(entry.path, `expected 410, got ${res.status}`);
      return;
    }
    if (entry.outcome === MOVED) {
      if (res.status !== MOVED) { fail(entry.path, `expected 301, got ${res.status}`); return; }
      // External targets (R2 media, other hosts) are compared and fetched as full URLs.
      const external = /^https?:\/\//.test(entry.target);
      const raw = res.headers.get('location');
      const loc = external ? (raw && new URL(raw, origin + entry.path).href) : locationPath(res, origin + entry.path);
      const matches = loc && (external ? loc === new URL(entry.target).href : samePath(loc, entry.target));
      if (!matches) { fail(entry.path, `301 goes to ${loc}, expected ${entry.target}`); return; }
      const next = await safeGet(entry.path, external ? entry.target : origin + entry.target);
      if (next && next.status !== OK) fail(entry.path, `redirect target ${entry.target} returns ${next.status} (chains are not allowed)`);
      return;
    }

    if (res.status !== OK) { fail(entry.path, `expected 200, got ${res.status}`); return; }
    compareSeo(mode, entry, extractSeo(await res.text()), b.productionOrigin).forEach((m) => fail(entry.path, m));

    const alt = slashVariant(entry.path);
    if (alt) {
      const r = await safeGet(entry.path, origin + alt);
      if (r && !(r.status === OK || ((r.status === 308 || r.status === 301) && locationPath(r, origin + alt) === entry.path))) {
        fail(entry.path, `slash variant ${alt} returns ${r.status}${r.headers.get('location') ? ` -> ${r.headers.get('location')}` : ''}, expected one redirect to ${entry.path}`);
      }
    }
  });

  // D11 synthetic probes: unlisted URLs under exact and prefix gone patterns must be 410.
  for (const pattern of e.gone) {
    const kind = patternKind(pattern);
    if (kind === 'segment') continue; // IMPL-1: verified on expanded paths via the baseline
    const probe = kind === 'prefix' ? `${pattern.slice(0, -2)}/${PROBE_SUFFIX}` : pattern;
    const r = await safeGet(probe, origin + probe);
    checked++;
    if (r && r.status !== GONE) fail(probe, `gone pattern ${pattern}: probe returned ${r.status}, expected 410`);
  }

  // D10: non-canonical host/scheme reaches the page in at most 2 hops.
  if (noncanonicalOrigin) {
    const pages = b.entries.filter((x) => x.outcome === OK && !x.path.includes('?')).slice(0, sample);
    for (const entry of pages) {
      checked++;
      let url = new URL(entry.path, noncanonicalOrigin).href;
      let hops = 0;
      let res;
      while (true) {
        res = await safeGet(entry.path, url);
        if (!res || res.status < 300 || res.status >= 400) break;
        hops++;
        if (hops > 5) break;
        url = new URL(res.headers.get('location'), url).href;
      }
      if (!res) continue;
      if (res.status !== OK) fail(entry.path, `non-canonical request ended at ${res.status}`);
      else if (hops > 2) fail(entry.path, `non-canonical request took ${hops} hops (max 2)`);
    }
  }

  return { failures, checked };
}

// ---------------------------------------------------------------------------
// Baseline integrity against a git ref (D3)
// ---------------------------------------------------------------------------

export async function runTransition({ against, baseline, cwd = process.cwd() }) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const failures = [];
  let base;
  try {
    base = git('merge-base', 'HEAD', against).trim();
  } catch (e) {
    return { failures: [{ path: '-', msg: `cannot find merge-base with ${against} (CI needs fetch-depth: 0): ${e.stderr || e.message}` }], checked: 0 };
  }
  const rel = git('ls-files', '--full-name', baseline).trim() || baseline;
  let before;
  try {
    before = JSON.parse(git('show', `${base}:${rel}`));
  } catch {
    return { failures, checked: 0, notes: [`${rel} does not exist at ${against}; nothing to compare yet`] };
  }
  const after = JSON.parse(await readText(resolve(cwd, baseline)));
  checkBaselineTransition(before, after).forEach((m) => failures.push({ path: m.split(':')[0], msg: m }));
  return { failures, checked: before.entries.length };
}

// ---------------------------------------------------------------------------

function print(label, { failures, checked, notes = [] }) {
  notes.forEach((n) => console.error(`note: ${n}`));
  if (!failures.length) { console.error(`${label}: OK (${checked} checked)`); return; }
  console.error(`${label}: ${failures.length} failure(s) in ${checked} checked`);
  for (const f of failures) console.error(`  FAIL ${f.path}  ${f.msg}`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      static: { type: 'string' },
      target: { type: 'string' },
      against: { type: 'string' },
      mode: { type: 'string', default: 'guard' },
      baseline: { type: 'string', default: 'seo-baseline.json' },
      edge: { type: 'string', default: 'edge-rules.json' },
      concurrency: { type: 'string', default: '8' },
      'gap-ms': { type: 'string', default: '0' },
      'timeout-ms': { type: 'string', default: '15000' },
      'noncanonical-origin': { type: 'string' },
      sample: { type: 'string', default: '20' },
    },
  });
  if (!['guard', 'parity'].includes(values.mode)) { console.error('--mode must be guard or parity'); process.exit(1); }
  if (!values.static && !values.target && !values.against) {
    console.error('Nothing to verify. Use --static <dist>, --target <url> and/or --against <ref>.');
    process.exit(1);
  }
  let failed = false;
  try {
    if (values.against) {
      const r = await runTransition({ against: values.against, baseline: values.baseline });
      print(`baseline vs ${values.against}`, r); failed ||= r.failures.length > 0;
    }
    if (values.static) {
      const r = await runStatic({ dist: resolve(values.static), baseline: values.baseline, edge: values.edge, mode: values.mode });
      print(`static ${values.mode}`, r); failed ||= r.failures.length > 0;
    }
    if (values.target) {
      const r = await runLive({
        target: values.target, baseline: values.baseline, edge: values.edge, mode: values.mode,
        concurrency: Number(values.concurrency), gapMs: Number(values['gap-ms']), timeoutMs: Number(values['timeout-ms']), noncanonicalOrigin: values['noncanonical-origin'], sample: Number(values.sample),
      });
      print(`live ${values.mode} ${values.target}`, r); failed ||= r.failures.length > 0;
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
