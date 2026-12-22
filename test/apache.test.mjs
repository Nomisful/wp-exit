import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildHtaccess } from '../lib/apache.mjs';
import { matchEdge, GONE, MOVED } from '../lib/rules.mjs';

const edge = {
  gone: ['/wp-admin/*', '/xmlrpc.php', '/comments/feed/', '/*/feed/'],
  query: [{ param: 'p', values: { 12: '/about/', 13: null, 14: '/wp-content/uploads/a$1%20b.png' } }, { param: 's', target: '/' }],
};
const redirects = '# comment\n/old-about/ /about/ 301\n/caf%C3%A9/ /cafe/ 301\n/out/ https://example.org/x 302\n';
const ht = buildHtaccess({ redirects, edge, headers: '/*\n  X-Robots-Tag: noindex\n', domainCheck: true, notFound: true, noindex: true });

// Mod_rewrite emulation for what the generated file uses: per-directory patterns on the
// decoded path without its leading slash, QUERY_STRING conditions, first match wins.
function apply(pathAndQuery) {
  const u = new URL(pathAndQuery, 'https://x');
  const path = decodeURIComponent(u.pathname).slice(1);
  const qs = u.search.slice(1);
  let conds = [];
  for (const line of ht.split('\n')) {
    let m = line.match(/^RewriteCond %\{QUERY_STRING\} "(.*)"$/);
    if (m) { conds.push(new RegExp(m[1])); continue; }
    m = line.match(/^RewriteRule "?(.+?)"? (-|"[^"]*"|\S+) \[([^\]]+)\]$/);
    if (!m || m[1] === '^') { conds = []; continue; }
    const ok = new RegExp(m[1]).test(path) && conds.every((c) => c.test(qs));
    conds = [];
    if (!ok) continue;
    if (m[3].includes('G')) return { status: GONE };
    const r = m[3].match(/R=(\d+)/);
    if (r) return { status: Number(r[1]), location: m[2].replace(/^"|"$/g, '').replace(/\\([\\$%])/g, '$1') };
    return { rewrite: m[2] };
  }
  return null;
}

test('gone and query rules give the same outcome as matchEdge', () => {
  const paths = ['/wp-admin', '/wp-admin/', '/wp-admin/x/y.php', '/wp-administrator/', '/xmlrpc.php', '/xmlrpc.php/', '/comments/feed/',
    '/comments/feed', '/news/feed/', '/a/b/feed/', '/feed/', '/?p=12', '/?x=1&p=12', '/?p=123', '/?p=13', '/?p=14', '/?s=tap', '/about/?p=12', '/about/'];
  for (const p of paths) {
    const want = matchEdge(p, edge);
    const got = apply(p);
    if (!want) assert.equal(got, null, p);
    else assert.deepEqual(got, want.status === MOVED ? { status: MOVED, location: want.location } : { status: GONE }, p);
  }
});

test('_redirects become exact, slash-insensitive, encoded-path rules with their status', () => {
  assert.deepEqual(apply('/old-about/'), { status: 301, location: '/about/' });
  assert.deepEqual(apply('/old-about'), { status: 301, location: '/about/' });
  assert.equal(apply('/old-about/more/'), null);
  assert.deepEqual(apply('/caf%C3%A9/'), { status: 301, location: '/cafe/' });
  assert.deepEqual(apply('/out/'), { status: 302, location: 'https://example.org/x' });
  assert.match(ht, /RewriteRule \^\$ "\/wp-content\/uploads\/a\\\$1\\%20b\.png" \[R=301,L,NE,QSD\]/, '$ and % escaped in targets');
});

test('headers, HTTPS, 404 page, directory listing and the PHP domain checker', () => {
  assert.match(ht, /Header always set X-Robots-Tag "noindex"/);
  assert.match(ht, /Options -Indexes/);
  assert.match(ht, /ErrorDocument 404 \/404\.html/);
  assert.match(ht, /RewriteCond %\{HTTPS\} !=on[\s\S]*RewriteRule \^ https:\/\/%\{HTTP_HOST\}%\{REQUEST_URI\} \[R=301,L,NE\]/);
  assert.deepEqual(apply('/api/domain-check?domain=a.com'), { rewrite: 'api/domain-check.php' });
  assert.doesNotMatch(buildHtaccess({}), /domain-check|ErrorDocument|Header/);
});

test('rules Apache cannot express here are refused, not dropped', () => {
  assert.throws(() => buildHtaccess({ redirects: '/blog/* /news/:splat 301\n' }), /splat/);
  assert.throws(() => buildHtaccess({ headers: '/assets/*\n  Cache-Control: max-age=60\n' }), /no Apache translation/);
});

test('export: a staging noindex baked into _headers never reaches a live export', () => {
  const headers = '/*\n  X-Robots-Tag: noindex\n  X-Frame-Options: SAMEORIGIN\n';
  const live = buildHtaccess({ headers });
  assert.doesNotMatch(live, /noindex/i);
  assert.match(live, /Header always set X-Frame-Options "SAMEORIGIN"/, 'other headers kept');
  const staging = buildHtaccess({ headers, noindex: true });
  assert.equal(staging.match(/X-Robots-Tag "noindex"/g).length, 1, 'exactly one noindex for staging');
  assert.match(buildHtaccess({ noindex: true }), /Header always set X-Robots-Tag "noindex"/, 'flag works without _headers');
});

test('export: .user.ini left by WordPress security plugins is denied', () => {
  assert.match(buildHtaccess({}), /<Files "\.user\.ini">[\s\S]*Require all denied[\s\S]*Deny from all[\s\S]*<\/Files>/);
});

test('export: script drops noindex by default, adds it with --noindex, and lists placeholder forms', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wpx-apache-'));
  try {
    const site = join(root, 'site');
    await mkdir(join(site, 'dist', 'contact'), { recursive: true });
    await writeFile(join(site, 'dist', '_headers'), '/*\n  X-Robots-Tag: noindex\n');
    await writeFile(join(site, 'dist', 'index.html'), '<form action="/api/contact.php"></form>');
    await writeFile(join(site, 'dist', 'contact', 'index.html'), '<form action="https://formspree.io/f/FORMSPREE_FORM_ID"></form>');
    const script = fileURLToPath(new URL('../scripts/apache.mjs', import.meta.url));
    const run = (out, ...extra) => execFileSync(process.execPath, [script, '--site', site, '--out', join(root, out), ...extra], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    run('live');
    const live = await readFile(join(root, 'live', '.htaccess'), 'utf8');
    assert.doesNotMatch(live, /noindex/i);
    assert.ok(!existsSync(join(root, 'live', '_headers')), 'Cloudflare file not copied');
    run('staging', '--noindex');
    assert.match(await readFile(join(root, 'staging', '.htaccess'), 'utf8'), /X-Robots-Tag "noindex"/);
    const r = spawnSync(process.execPath, [script, '--site', site, '--out', join(root, 'warn')], { encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.match(r.stderr, /WARNING: 1 page\(s\)[\s\S]*\/contact\/index\.html/);
    assert.doesNotMatch(r.stderr, /\/index\.html\n[\s\S]*\/index\.html/, 'only the placeholder page is listed');
  } finally { await rm(root, { recursive: true, force: true }); }
});
