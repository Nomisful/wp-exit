import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { runExtract, buildUrlSources, collectSitemapUrls, pruneInternal } from '../scripts/extract.mjs';

const run = promisify(execFile);
const fixture = fileURLToPath(new URL('./fixtures/sample-wxr.xml', import.meta.url));
const script = fileURLToPath(new URL('../scripts/extract.mjs', import.meta.url));

// A fake "live WordPress site": sitemaps, pages, one redirect, one firewalled page.
const page = (title, body = '') =>
  `<html><head><title>${title}</title><meta name="description" content="${title} desc"></head><body>${body}</body></html>`;
const routes = {
  '/wp-sitemap.xml': [200, 'application/xml', '<sitemapindex><sitemap><loc>ORIGIN/wp-sitemap-posts-page-1.xml</loc></sitemap></sitemapindex>'],
  '/wp-sitemap-posts-page-1.xml': [200, 'application/xml', '<urlset><url><loc>ORIGIN/about/</loc></url><url><loc>ORIGIN/leaky-tap/</loc></url></urlset>'],
  '/about/': [200, 'text/html', page('About', '<a href="/contact/">Contact</a>')],
  '/contact/': [200, 'text/html', page('Contact')],
  '/leaky-tap/': [200, 'text/html', page('Leaky tap')],
  '/about/van/': [200, 'text/html', page('Van')],
  '/services/': [403, 'text/html', 'Blocked by Wordfence'],
};

let server;
let origin;
let work;

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/old-page/') {
      res.writeHead(301, { location: '/about/' });
      return res.end();
    }
    const r = routes[path];
    if (!r) { res.writeHead(404); return res.end(); }
    res.writeHead(r[0], { 'content-type': r[1] });
    res.end(r[2].replaceAll('ORIGIN', origin));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${server.address().port}`;
  work = await mkdtemp(join(tmpdir(), 'wp-exit-extract-'));
  await writeFile(join(work, 'plugins.json'), JSON.stringify([{ name: 'wordpress-seo', status: 'active', version: '22.0' }]));
  await writeFile(join(work, 'redirects.csv'), 'source,target,regex,code,status\n/old-page/,/about/,0,301,enabled\n/cat/(.*),/x/,1,301,enabled\n');
});

after(async () => {
  server?.close();
  if (work) await rm(work, { recursive: true, force: true });
});

test('buildUrlSources maps staging WXR links onto the live origin and merges sources', () => {
  const sources = buildUrlSources({
    origin: 'https://live.test',
    items: [
      { status: 'publish', type: 'page', path: '/about/', link: 'https://staging.test/about/' },
      { status: 'draft', type: 'post', path: '/?p=9', link: 'https://staging.test/?p=9' },
      { status: 'publish', type: 'nav_menu_item', path: '/x/', link: 'https://staging.test/x/' },
      { status: 'publish', type: 'elementor_library', path: '/?elementor_library=hero', link: 'https://staging.test/?elementor_library=hero' },
      { status: 'publish', type: 'popup', path: '/popup/p/', link: 'https://staging.test/popup/p/' },
    ],
    sitemapUrls: ['https://live.test/about/'],
    redirection: [{ source: '/old/', enabled: true, regex: false }, { source: '/r/(.*)', enabled: true, regex: true }],
    gscUrls: ['https://live.test/old/'],
  });
  assert.deepEqual([...sources.keys()].sort(), ['https://live.test/about/', 'https://live.test/old/']);
  assert.deepEqual([...sources.get('https://live.test/about/')].sort(), ['sitemap', 'wxr']);
  assert.deepEqual([...sources.get('https://live.test/old/')].sort(), ['gsc', 'redirection']);
});

test('runExtract: full inventory from WXR + sitemaps + Redirection + crawl', async () => {
  const out = join(work, 'out-api');
  const inv = await runExtract(
    { wxr: fixture, plugins: join(work, 'plugins.json'), redirection: join(work, 'redirects.csv'), url: origin, out, rateMs: 0, maxPages: 100 },
    { log: () => {} },
  );
  const byPath = Object.fromEntries(inv.urls.map((u) => [u.path, u]));

  assert.equal(byPath['/about/'].snapshot.title, 'About');
  assert.match(await readFile(join(out, byPath['/about/'].htmlFile), 'utf8'), /<title>About<\/title>/);
  assert.deepEqual(byPath['/about/'].sources, ['sitemap', 'wxr']);
  assert.deepEqual(byPath['/contact/'].sources, ['discovered']);
  assert.equal(byPath['/old-page/'].status, 301);
  assert.equal(byPath['/old-page/'].location, '/about/');
  assert.equal(byPath['/about/van/'].status, 200, 'attachment page crawled');
  assert.equal(byPath['/?p=14'], undefined, 'drafts are not crawled');

  assert.deepEqual(inv.crawl.gaps.map((g) => new URL(g.url).pathname), ['/services/']);
  assert.ok(!inv.items.some((i) => i.type === 'nav_menu_item'));
  assert.equal(inv.plugins[0].slug, 'wordpress-seo');

  const written = await readFile(join(out, 'inventory.json'), 'utf8');
  for (const secret of ['owner-secret@', 'jo-private@', '203.0.113.9']) assert.ok(!written.includes(secret), `leaked ${secret}`);
  const cp = JSON.parse(await readFile(join(out, 'crawl-checkpoint.json'), 'utf8'));
  assert.equal(cp.queue.length, 0);
});

test('CLI exits 2 when there are crawl gaps and 1 on missing args', async () => {
  const args = [script, '--wxr', fixture, '--plugins', join(work, 'plugins.json'), '--url', origin,
    '--out', join(work, 'out-cli'), '--rate-ms', '0'];
  await assert.rejects(run(process.execPath, args), (e) => e.code === 2 && /\/services\/\s+HTTP 403/.test(e.stderr));
  await assert.rejects(run(process.execPath, [script]), (e) => e.code === 1 && /Missing --wxr/.test(e.stderr));
});

test('sitemaps: retries a slow or failing server instead of giving up', async () => {
  const calls = {};
  const fetchImpl = async (url) => {
    calls[url] = (calls[url] ?? 0) + 1;
    if (url.endsWith('/wp-sitemap.xml')) {
      if (calls[url] === 1) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      if (calls[url] === 2) return new Response('busy', { status: 503 });
      return new Response('<urlset><url><loc>https://s.test/a/</loc></url></urlset>', { status: 200 });
    }
    return new Response('', { status: 404 });
  };
  const sleeps = [];
  const urls = await collectSitemapUrls('https://s.test', { fetchImpl, sleep: async (ms) => { sleeps.push(ms); }, rateMs: 0 });
  assert.deepEqual(urls, ['https://s.test/a/']);
  assert.equal(calls['https://s.test/wp-sitemap.xml'], 3);
  assert.equal(calls['https://s.test/sitemap.xml'], 1, '404 is a definite answer: not retried');
});

test('resume: drops internal-type URLs left in an older checkpoint', () => {
  const checkpoint = {
    version: 1,
    queue: ['https://s.test/?elementor_library=hero', 'https://s.test/about/', 'https://s.test/popup/p/'],
    done: { 'https://s.test/?elementor_library=kit': { status: 200 }, 'https://s.test/': { status: 200 } },
  };
  const items = [
    { type: 'elementor_library', path: '/?elementor_library=hero' },
    { type: 'elementor_library', path: '/?elementor_library=kit' },
    { type: 'popup', path: '/popup/p/' },
    { type: 'page', path: '/about/' },
  ];
  assert.equal(pruneInternal(checkpoint, items), 3);
  assert.deepEqual(checkpoint.queue, ['https://s.test/about/']);
  assert.deepEqual(Object.keys(checkpoint.done), ['https://s.test/']);
});
