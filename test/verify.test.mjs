import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { compareParity, checkGuard, pickSnapshot, JSONLD_TRANSFORM } from '../lib/seo-compare.mjs';
import { runStatic, runLive, runTransition, htmlFileFor, makeGetter } from '../scripts/verify.mjs';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/verify.mjs', import.meta.url));
const PROD = 'https://sunrise.test';

const snap = (over = {}) => ({
  title: 'About | Sunrise', description: 'Family plumbers.', canonical: `${PROD}/about/`,
  robots: 'index, follow', jsonldTypes: ['Organization', 'WebPage', 'WebSite'], ...over,
});
const ctx = { productionOrigin: PROD, path: '/about/' };

const pageHtml = ({ title = 'About | Sunrise', desc = 'Family plumbers.', canonical = `${PROD}/about/`, robots = 'index, follow',
  graph = ['Organization', 'WebPage', 'WebSite', 'BreadcrumbList'] } = {}) =>
  `<html><head><title>${title}</title><meta name="description" content="${desc}">` +
  (canonical ? `<link rel="canonical" href="${canonical}">` : '') +
  `<meta name="robots" content="${robots}">` +
  `<script type="application/ld+json">${JSON.stringify({ '@graph': graph.map((t) => ({ '@type': t })) })}</script></head><body></body></html>`;

describe('seo-compare', () => {
  test('parity passes on identical SEO; D6 transform allows added BreadcrumbList and removed SearchAction', () => {
    const expected = snap({ jsonldTypes: ['Organization', 'SearchAction', 'WebPage'] });
    const actual = snap({ jsonldTypes: ['BreadcrumbList', 'Organization', 'WebPage'] });
    assert.deepEqual(compareParity(expected, actual, ctx), []);
    assert.deepEqual([...JSONLD_TRANSFORM.removed], ['SearchAction']);
  });

  test('parity flags title, description, canonical, robots and type changes', () => {
    const errors = compareParity(snap(), snap({
      title: 'New', description: 'x', canonical: `${PROD}/other/`, robots: 'noindex', jsonldTypes: ['WebPage', 'FAQPage'],
    }), ctx);
    assert.equal(errors.length, 6);
    assert.ok(errors.some((e) => /missing: Organization, WebSite/.test(e)));
    assert.ok(errors.some((e) => /added: FAQPage/.test(e)));
    assert.deepEqual(compareParity(undefined, snap(), ctx), ['no baseline snapshot to compare against']);
  });

  test('parity: whitespace differences and relative canonicals are equal', () => {
    assert.deepEqual(compareParity(snap({ title: 'About  |\nSunrise' }), snap({ canonical: '/about/' }), ctx), []);
  });

  test('parity: missing snapshot canonical defaults to self', () => {
    assert.deepEqual(compareParity(snap({ canonical: null }), snap(), ctx), []);
  });

  test('guard allows intended edits but blocks regressions', () => {
    assert.deepEqual(checkGuard(snap(), snap({ title: 'Brand new title', description: 'Better copy' }), ctx), []);
    const errors = checkGuard(snap(), snap({ title: ' ', description: '', canonical: null, robots: 'noindex', jsonldTypes: ['WebPage'] }), ctx);
    assert.deepEqual(errors.map((e) => e.split(' ')[0]), ['title', 'meta', 'canonical', 'page', 'JSON-LD']);
    assert.deepEqual(checkGuard(snap({ description: null }), snap({ description: '' }), ctx), [], 'no description before, none now: fine');
  });

  test('guard keeps a custom canonical and an existing noindex', () => {
    const custom = snap({ canonical: `${PROD}/main-about/`, robots: 'noindex' });
    assert.deepEqual(checkGuard(custom, snap({ canonical: `${PROD}/main-about/`, robots: 'noindex' }), ctx), []);
  });

  test('pickSnapshot keeps only compared fields, sorted types', () => {
    assert.deepEqual(pickSnapshot({ title: 't', jsonldTypes: ['B', 'A'], og: {} }),
      { title: 't', description: null, canonical: null, robots: null, jsonldTypes: ['A', 'B'] });
  });
});

// A migrated site on disk: baseline, edge rules, dist with pages, _redirects, _routes.json.
async function makeSite(dir, { routes = true, redirects, pages, edge, baselineEntries } = {}) {
  const dist = join(dir, 'dist');
  await mkdir(join(dist, 'about'), { recursive: true });
  await mkdir(join(dist, 'team'), { recursive: true });
  const files = pages ?? { 'index.html': pageHtml({ canonical: `${PROD}/`, graph: ['WebSite'] }),
    'about/index.html': pageHtml(), 'team/index.html': pageHtml({ canonical: `${PROD}/team/`, graph: ['WebPage'] }) };
  for (const [f, html] of Object.entries(files)) await writeFile(join(dist, f), html);
  await writeFile(join(dist, '_redirects'), redirects ?? '/old-about/ /about/ 301\n');
  const e = edge ?? { gone: ['/wp-admin/*', '/xmlrpc.php'], query: [{ param: 'p', values: { 12: '/about/' } }] };
  if (routes) {
    await writeFile(join(dist, '_routes.json'), JSON.stringify({
      version: 1, include: ['/', '/wp-admin', '/wp-admin/*', '/xmlrpc.php', '/xmlrpc.php/'], exclude: [],
    }));
  }
  await writeFile(join(dir, 'edge-rules.json'), JSON.stringify(e));
  await writeFile(join(dir, 'seo-baseline.json'), JSON.stringify({
    version: 1, productionOrigin: PROD,
    entries: baselineEntries ?? [
      { path: '/', outcome: 200, snapshot: snap({ title: 'About | Sunrise', canonical: `${PROD}/`, jsonldTypes: ['WebSite'] }), history: [] },
      { path: '/about/', outcome: 200, snapshot: snap(), history: [] },
      { path: '/team/', outcome: 200, snapshot: snap({ canonical: `${PROD}/team/`, jsonldTypes: ['WebPage'] }), history: [] },
      { path: '/old-about/', outcome: 301, target: '/about/', history: [] },
      { path: '/?p=12', outcome: 301, target: '/about/', history: [] },
      { path: '/xmlrpc.php', outcome: 410, history: [] },
    ],
  }));
  return { dist, baseline: join(dir, 'seo-baseline.json'), edge: join(dir, 'edge-rules.json') };
}

describe('static mode', () => {
  let dir;
  before(async () => { dir = await mkdtemp(join(tmpdir(), 'wp-exit-verify-')); });
  after(async () => { await rm(dir, { recursive: true, force: true }); });

  test('passes a correct build in parity and guard mode', async () => {
    const site = await makeSite(join(dir, 'ok'));
    for (const mode of ['parity', 'guard']) {
      const r = await runStatic({ ...site, mode });
      assert.deepEqual(r.failures, [], mode);
      assert.equal(r.checked, 6);
    }
  });

  test('finds files for both slash forms and .html pages', async () => {
    const site = await makeSite(join(dir, 'files'));
    assert.match(await htmlFileFor(site.dist, '/about'), /about\/index\.html$/);
    assert.match(await htmlFileFor(site.dist, '/about/'), /about\/index\.html$/);
    assert.equal(await htmlFileFor(site.dist, '/nope/'), null);
  });

  test('catches missing pages, wrong redirects, SEO loss, unrouted 410s and D4 overlaps', async () => {
    const site = await makeSite(join(dir, 'bad'), {
      redirects: '/old-about/ /team/ 301\n/wp-admin/old /about/ 301\n',
      pages: { 'index.html': pageHtml({ canonical: `${PROD}/`, graph: ['WebSite'] }), 'about/index.html': pageHtml({ robots: 'noindex' }) },
      baselineEntries: undefined,
    });
    const b = JSON.parse(await (await import('node:fs/promises')).readFile(site.baseline, 'utf8'));
    b.entries.push({ path: '/gone-page/', outcome: 410, history: [] });
    await writeFile(site.baseline, JSON.stringify(b));
    await writeFile(site.edge, JSON.stringify({ gone: ['/wp-admin/*', '/xmlrpc.php', '/gone-page/'], query: [{ param: 'p', values: { 12: '/about/' } }] }));

    const { failures } = await runStatic({ ...site, mode: 'guard' });
    const msgs = failures.map((f) => `${f.path} ${f.msg}`).join('\n');
    assert.match(msgs, /\/wp-admin\/old _redirects source is routed to the middleware/);
    assert.match(msgs, /\/old-about\/: rule points to \/team\//);
    assert.match(msgs, /\/about\/ page became noindex/);
    assert.match(msgs, /\/team\/ no built page/);
    assert.match(msgs, /\/gone-page\/ 410 entry is not routed/);
  });

  test('a 301 to a file or page missing from the build fails; present ones and external targets pass', async () => {
    const site = await makeSite(join(dir, 'targets'), {
      redirects: '/old-about/ /about/ 301\n/logo-png/ /wp-content/uploads/logo.png 301\n/gone-png/ /wp-content/uploads/gone.png 301\n/big/ https://media.test/big.mp4 301\n',
    });
    await mkdir(join(site.dist, 'wp-content/uploads'), { recursive: true });
    await writeFile(join(site.dist, 'wp-content/uploads/logo.png'), 'x');
    const b = JSON.parse(await (await import('node:fs/promises')).readFile(site.baseline, 'utf8'));
    b.entries.push({ path: '/logo-png/', outcome: 301, target: '/wp-content/uploads/logo.png', history: [] },
      { path: '/gone-png/', outcome: 301, target: '/wp-content/uploads/gone.png', history: [] },
      { path: '/big/', outcome: 301, target: 'https://media.test/big.mp4', history: [] });
    await writeFile(site.baseline, JSON.stringify(b));
    const { failures } = await runStatic(site);
    assert.deepEqual(failures.map((f) => `${f.path} ${f.msg}`), ['/gone-png/ redirect target /wp-content/uploads/gone.png is not in the build']);
  });

  test('missing _routes.json with edge rules is a failure; invalid inputs stop early', async () => {
    const site = await makeSite(join(dir, 'noroutes'), { routes: false });
    const { failures } = await runStatic(site);
    assert.ok(failures.some((f) => /_routes.json is missing/.test(f.msg)));

    await writeFile(site.baseline, JSON.stringify({ version: 2, entries: [] }));
    const r = await runStatic(site);
    assert.equal(r.checked, 0);
    assert.match(r.failures[0].msg, /version must be 1/);
  });
});

describe('live mode', () => {
  let server;
  let hostRedirector;
  let origin;
  let dir;
  let site;
  const behavior = { aboutTitle: 'About | Sunrise', chain: false };

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'wp-exit-live-'));
    site = await makeSite(dir);
    // Emulates Cloudflare serving the migrated site.
    server = createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      const send = (status, body = '', headers = {}) => { res.writeHead(status, { 'content-type': 'text/html', ...headers }); res.end(body); };
      if (u.pathname === '/' && u.searchParams.get('p') === '12') return send(301, '', { location: '/about/' });
      if (u.pathname === '/xmlrpc.php' || u.pathname.startsWith('/wp-admin')) return send(410);
      if (u.pathname === '/old-about/') return send(301, '', { location: behavior.chain ? '/about-us/' : '/about/' });
      if (u.pathname === '/about-us/') return send(301, '', { location: '/about/' });
      if (u.pathname === '/about' || u.pathname === '/team') return send(308, '', { location: `${u.pathname}/` });
      if (u.pathname === '/') return send(200, pageHtml({ canonical: `${PROD}/`, graph: ['WebSite'] }));
      if (u.pathname === '/about/') return send(200, pageHtml({ title: behavior.aboutTitle }));
      if (u.pathname === '/team/') return send(200, pageHtml({ canonical: `${PROD}/team/`, graph: ['WebPage'] }));
      return send(404);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://127.0.0.1:${server.address().port}`;
    // Emulates the old "www" host: one hop straight to the canonical origin (D10).
    hostRedirector = createServer((req, res) => { res.writeHead(301, { location: origin + req.url }); res.end(); });
    await new Promise((r) => hostRedirector.listen(0, '127.0.0.1', r));
  });
  after(async () => { server?.close(); hostRedirector?.close(); await rm(dir, { recursive: true, force: true }); });

  test('parity passes: 200s, 301 targets, ?p= redirects, 410s, slash 308s, gone probes, host hop', async () => {
    const r = await runLive({ target: origin, baseline: site.baseline, edge: site.edge, mode: 'parity',
      noncanonicalOrigin: `http://127.0.0.1:${hostRedirector.address().port}`, sample: 3 });
    assert.deepEqual(r.failures, []);
    assert.equal(r.checked, 6 + 2 + 3);
  });

  test('fails on redirect chains and changed titles', async () => {
    behavior.chain = true;
    behavior.aboutTitle = 'Oops';
    try {
      const { failures } = await runLive({ target: origin, baseline: site.baseline, edge: site.edge, mode: 'parity' });
      const msgs = failures.map((f) => `${f.path} ${f.msg}`).join('\n');
      assert.match(msgs, /\/old-about\/ 301 goes to \/about-us\//);
      assert.match(msgs, /\/about\/ title changed/);
      assert.ok(!failures.some((f) => f.path === '/?p=12'), 'a 301 that lands on a 200 passes; the target page has its own entry');
    } finally {
      behavior.chain = false;
      behavior.aboutTitle = 'About | Sunrise';
    }
  });

  test('paces every request, probes and host hops included, across all workers (--gap-ms)', async () => {
    const starts = [];
    const fetchImpl = (url, opts) => { starts.push(Date.now()); return fetch(url, opts); };
    const r = await runLive({ target: origin, baseline: site.baseline, edge: site.edge, mode: 'parity', concurrency: 4, gapMs: 60,
      noncanonicalOrigin: `http://127.0.0.1:${hostRedirector.address().port}`, sample: 3, fetchImpl });
    assert.deepEqual(r.failures, []);
    assert.ok(starts.length > r.checked, 'slash variants, redirect targets and hops were requested too');
    const gaps = starts.slice(1).map((t, i) => t - starts[i]);
    assert.ok(Math.min(...gaps) >= 55, `smallest gap ${Math.min(...gaps)}ms`);
  });

  test('retries a dropped connection once, never an HTTP answer, and honours --timeout-ms', async () => {
    const seen = new Map();
    const flaky = (url, opts) => {
      const n = (seen.get(url) ?? 0) + 1; seen.set(url, n);
      if (n === 1) return Promise.reject(new TypeError('fetch failed'));
      return fetch(url, opts);
    };
    const ok = await runLive({ target: origin, baseline: site.baseline, edge: site.edge, mode: 'parity', fetchImpl: flaky });
    assert.deepEqual(ok.failures, []);
    assert.ok([...seen.values()].every((n) => n >= 2), 'every dropped URL was retried');

    let n = 0;
    const answer = await makeGetter(() => { n++; return Promise.resolve(new Response('busy', { status: 503 })); })('http://x/');
    assert.equal(answer.status, 503);
    assert.equal(n, 1, 'an HTTP answer is never retried');
    n = 0;
    await assert.rejects(makeGetter(() => { n++; return Promise.reject(new TypeError('fetch failed')); })('http://x/'));
    assert.equal(n, 2, 'a dropped connection is retried exactly once');

    const hang = (url, opts) => new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason)));
    const t0 = Date.now();
    const slow = await runLive({ target: origin, baseline: site.baseline, edge: site.edge, fetchImpl: hang, timeoutMs: 40 });
    assert.ok(slow.failures.length >= 6 && slow.failures.every((f) => /request failed/.test(f.msg)));
    assert.ok(Date.now() - t0 < 5000, 'timed out quickly instead of the 15 s default');
  });

  test('retries: non-HTML bodies are cancelled, not downloaded; HTML is read', async () => {
    let cancelled = false;
    const media = () => new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(1024)); }, cancel() { cancelled = true; } }),
      { status: 200, headers: { 'content-type': 'image/jpeg' } });
    const r = await makeGetter(media)('http://x/a.jpg');
    assert.equal(r.status, 200);
    assert.equal(await r.text(), '');
    assert.ok(cancelled);
    const page = await makeGetter(() => new Response('<title>T</title>', { headers: { 'content-type': 'text/html' } }))('http://x/');
    assert.equal(await page.text(), '<title>T</title>');
  });

  test('unreachable target is a failure, not a pass', async () => {
    const { failures } = await runLive({ target: 'http://127.0.0.1:1', baseline: site.baseline, edge: site.edge });
    assert.ok(failures.length >= 6);
    assert.ok(failures.every((f) => /request failed/.test(f.msg)));
  });
});

describe('baseline integrity against main (D3)', () => {
  let repo;
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  const writeBaseline = (entries) => writeFile(join(repo, 'seo-baseline.json'), JSON.stringify({ version: 1, productionOrigin: PROD, entries }));

  before(async () => {
    repo = await mkdtemp(join(tmpdir(), 'wp-exit-git-'));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@wp-exit.invalid');
    git('config', 'user.name', 'wp-exit test');
    await writeBaseline([{ path: '/about/', outcome: 200, history: [] }, { path: '/team/', outcome: 200, history: [] }]);
    git('add', '.'); git('commit', '-q', '-m', 'baseline');
    git('checkout', '-q', '-b', 'edit');
  });
  after(async () => { await rm(repo, { recursive: true, force: true }); });

  test('a two-commit PR that deletes a row is still caught (compares to merge-base, not HEAD~1)', async () => {
    await writeBaseline([{ path: '/about/', outcome: 200, history: [] }]);
    git('commit', '-qam', 'sneaky delete');
    await writeFile(join(repo, 'README.md'), 'harmless');
    git('add', '.'); git('commit', '-qm', 'harmless');
    const r = await runTransition({ against: 'main', baseline: 'seo-baseline.json', cwd: repo });
    assert.match(r.failures[0].msg, /\/team\/: removed/);
  });

  test('a recorded 200 -> 301 passes', async () => {
    await writeBaseline([
      { path: '/about/', outcome: 200, history: [] },
      { path: '/team/', outcome: 301, target: '/about/', history: [{ from: 200, to: 301, reason: 'merged' }] },
    ]);
    git('commit', '-qam', 'redirect team');
    const r = await runTransition({ against: 'main', baseline: 'seo-baseline.json', cwd: repo });
    assert.deepEqual(r.failures, []);
  });

  test('unknown ref fails with the fetch-depth hint; missing file at base is a note', async () => {
    const bad = await runTransition({ against: 'nope', baseline: 'seo-baseline.json', cwd: repo });
    assert.match(bad.failures[0].msg, /fetch-depth: 0/);
    const r = await runTransition({ against: 'main', baseline: 'other.json', cwd: repo }).catch((e) => ({ err: e }));
    assert.ok(r.notes?.[0]?.includes('does not exist') || r.err, 'new baseline file is not compared');
  });
});

test('CLI: exit 1 with FAIL lines, exit 0 when clean', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wp-exit-verify-cli-'));
  const site = await makeSite(dir);
  const ok = await run(process.execPath, [script, '--static', site.dist, '--baseline', site.baseline, '--edge', site.edge]);
  assert.match(ok.stderr, /static guard: OK \(6 checked\)/);
  await writeFile(join(site.dist, '_redirects'), '/old-about/ /team/ 301\n');
  await assert.rejects(run(process.execPath, [script, '--static', site.dist, '--baseline', site.baseline, '--edge', site.edge]),
    (e) => e.code === 1 && /FAIL \/old-about\//.test(e.stderr));
  await assert.rejects(run(process.execPath, [script, '--static', site.dist, '--mode', 'strict']), (e) => e.code === 1);
  await rm(dir, { recursive: true, force: true });
});

test('live verify handles absolute (external) 301 targets, like R2 media', async () => {
  const cdn = createServer((req, res) => { res.writeHead(req.url === '/wp-content/uploads/big.mp4' ? 200 : 404); res.end(); });
  await new Promise((r) => cdn.listen(0, '127.0.0.1', r));
  const cdnOrigin = `http://127.0.0.1:${cdn.address().port}`;
  let location = `${cdnOrigin}/wp-content/uploads/big.mp4`;
  const site = createServer((req, res) => {
    if (req.url === '/wp-content/uploads/big.mp4') { res.writeHead(301, { location }); return res.end(); }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const dir = await mkdtemp(join(tmpdir(), 'wp-exit-abs-'));
  try {
    const baseline = join(dir, 'seo-baseline.json');
    const edge = join(dir, 'edge-rules.json');
    await writeFile(edge, JSON.stringify({ gone: [], query: [] }));
    await writeFile(baseline, JSON.stringify({ version: 1, productionOrigin: PROD, entries: [
      { path: '/wp-content/uploads/big.mp4', outcome: 301, target: `${cdnOrigin}/wp-content/uploads/big.mp4`, history: [] },
    ] }));
    const target = `http://127.0.0.1:${site.address().port}`;
    assert.deepEqual((await runLive({ target, baseline, edge })).failures, []);

    location = `${cdnOrigin}/wp-content/uploads/other.mp4`;
    const { failures } = await runLive({ target, baseline, edge });
    assert.match(failures[0]?.msg ?? '', /301 goes to .*other\.mp4/);
  } finally {
    cdn.close(); site.close();
    await rm(dir, { recursive: true, force: true });
  }
});
