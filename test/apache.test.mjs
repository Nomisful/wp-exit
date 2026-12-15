import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildHtaccess } from '../lib/apache.mjs';
import { matchEdge, GONE, MOVED } from '../lib/rules.mjs';

const edge = {
  gone: ['/wp-admin/*', '/xmlrpc.php', '/comments/feed/', '/*/feed/'],
  query: [{ param: 'p', values: { 12: '/about/', 13: null, 14: '/wp-content/uploads/a$1%20b.png' } }, { param: 's', target: '/' }],
};
const redirects = '# comment\n/old-about/ /about/ 301\n/caf%C3%A9/ /cafe/ 301\n/out/ https://example.org/x 302\n';
const ht = buildHtaccess({ redirects, edge, headers: '/*\n  X-Robots-Tag: noindex\n', domainCheck: true, notFound: true });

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
