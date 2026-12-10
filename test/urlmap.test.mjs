import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildUrlMap, detectSlashPolicy, canonicalizer, PAGE_SIZE } from '../lib/urlmap.mjs';
import { checkRuleBacking, validateBaseline, validateEdgeRules, matchEdge, MOVED, OK } from '../lib/rules.mjs';

const snap = (title) => ({ title, description: `${title} desc`, canonical: null, robots: null, jsonldTypes: ['WebPage'] });
const item = (id, type, path, extra = {}) => ({
  id, type, path, link: `https://staging.test${path}`, status: 'publish', slug: path.replace(/\//g, '') || 'home',
  title: `T${id}`, content: `<p>c${id}</p>`, date: `2023-01-${String(id).padStart(2, '0')} 00:00:00`, modified: '', parent: '0',
  terms: [], builder: null, ...extra,
});
const url = (path, extra = {}) => ({ url: `https://old.test${path}`, path, status: 200, snapshot: snap(path), htmlFile: `html/${path.length}.html`, ...extra });

function fixture() {
  return {
    origin: 'https://old.test',
    site: { title: 'Sunrise' },
    items: [
      item('1', 'page', '/about/'),
      item('2', 'page', '/services/', { content: '', builder: 'elementor' }),
      item('3', 'post', '/leaky-tap/', { terms: [{ taxonomy: 'category', slug: 'diy', name: 'DIY' }] }),
      item('4', 'post', '/?p=4', { slug: 'plain-post' }),
      item('5', 'attachment', '/about/van/', { status: 'inherit', parent: '1', attachmentUrl: 'https://staging.test/wp-content/uploads/van.jpg' }),
      item('6', 'post', '/draft/', { status: 'draft' }),
    ],
    urls: [
      url('/'), url('/about/'), url('/services/'), url('/leaky-tap/'),
      url('/?p=4'),
      url('/about/van/'),
      url('/category/diy/'),
      url('/author/sam/'),
      url('/2023/01/'),
      url('/page/2/'),
      url('/old-about/', { status: 301, location: '/about-us/', snapshot: undefined }),
      url('/about-us/', { status: 301, location: '/about/', snapshot: undefined }),
      url('/about', { status: 301, location: '/about/', snapshot: undefined }),
      url('/feed/', { snapshot: undefined }),
      url('/mystery/'),
      url('/gone/', { status: 404, snapshot: undefined }),
      url('/blocked/', { gap: true, error: 'HTTP 403', snapshot: undefined }),
      url('/?s=taps', { status: 200 }),
    ],
    redirection: [
      { source: '/promo/', target: '/services/', code: 301, regex: false, enabled: true },
      { source: '/cat/(.*)', target: '/x/', code: 301, regex: true, enabled: true },
      { source: '/off/', target: '/x/', code: 301, regex: false, enabled: false },
    ],
  };
}

describe('slash policy', () => {
  test('follows the majority of published paths', () => {
    assert.equal(detectSlashPolicy([item('1', 'page', '/a/'), item('2', 'page', '/b/'), item('3', 'page', '/c')]), 'always');
    assert.equal(detectSlashPolicy([item('1', 'page', '/a'), item('2', 'page', '/b')]), 'never');
    const always = canonicalizer('always');
    assert.equal(always('/a'), '/a/');
    assert.equal(always('/file.pdf'), '/file.pdf');
    assert.equal(always('/?p=1'), '/?p=1');
    assert.equal(canonicalizer('never')('/a/'), '/a');
  });
});

describe('buildUrlMap', () => {
  const map = buildUrlMap(fixture());
  const pageByPath = Object.fromEntries(map.pages.map((p) => [p.path, p]));
  const entryByPath = Object.fromEntries(map.baseline.entries.map((e) => [e.path, e]));
  const redirectByFrom = Object.fromEntries(map.redirects.map((r) => [r.from, r.to]));

  test('builds home, pages, posts (plain permalinks get a pretty path), blog and live archives', () => {
    assert.equal(pageByPath['/'].kind, 'home');
    assert.equal(pageByPath['/about/'].source, 'wxr');
    assert.equal(pageByPath['/services/'].source, 'rendered');
    assert.equal(pageByPath['/plain-post/'].collection, 'posts');
    assert.equal(pageByPath['/blog/'].kind, 'blog');
    assert.deepEqual(pageByPath['/blog/'].postPaths, ['/plain-post/', '/leaky-tap/']);
    assert.equal(pageByPath['/category/diy/'].kind, 'archive');
    assert.deepEqual(pageByPath['/category/diy/'].postPaths, ['/leaky-tap/']);
    assert.equal(pageByPath['/draft/'], undefined);
  });

  test('redirects are flattened to their final canonical target', () => {
    assert.equal(redirectByFrom['/old-about/'], '/about/', 'old-about -> about-us -> about becomes one hop');
    assert.equal(redirectByFrom['/about-us/'], '/about/');
    assert.equal(redirectByFrom['/about'], undefined, 'slash variants are left to the host 308');
    assert.equal(redirectByFrom['/about/van/'], '/about/', 'attachment page -> parent');
    assert.equal(redirectByFrom['/author/sam/'], '/blog/');
    assert.equal(redirectByFrom['/2023/01/'], '/blog/');
    assert.equal(redirectByFrom['/page/2/'], '/blog/', 'only one blog page exists');
    assert.equal(redirectByFrom['/feed/'], '/rss.xml');
    assert.equal(redirectByFrom['/promo/'], '/services/');
    assert.equal(redirectByFrom['/off/'], undefined);
  });

  test('query URLs become edge rules with baseline entries', () => {
    assert.deepEqual(matchEdge('/?p=4', map.edge), { status: MOVED, location: '/plain-post/' });
    assert.deepEqual(matchEdge('/?p=5', map.edge), { status: MOVED, location: '/about/' }, 'attachment id -> parent page');
    assert.deepEqual(matchEdge('/?page_id=1', map.edge), { status: MOVED, location: '/about/' });
    assert.equal(matchEdge('/?p=6', map.edge), null, 'drafts are not exposed');
    assert.equal(entryByPath['/?p=4'].target, '/plain-post/');
    assert.equal(entryByPath['/?s=taps'].target, '/');
  });

  test('baseline: live pages are 200 with snapshots; 404s and gaps are left out', () => {
    assert.equal(entryByPath['/about/'].outcome, OK);
    assert.equal(entryByPath['/about/'].snapshot.title, '/about/');
    assert.equal(entryByPath['/category/diy/'].outcome, OK);
    assert.equal(entryByPath['/gone/'], undefined);
    assert.equal(entryByPath['/blocked/'], undefined);
    assert.ok(map.warnings.some((w) => /\/blocked\/: crawl gap/.test(w)));
  });

  test('unmapped live pages and regex rules become TODOs', () => {
    assert.deepEqual(map.todos.filter((t) => t.blocking).map((t) => t.path), ['/mystery/']);
    assert.ok(map.todos.some((t) => t.path === '/cat/(.*)' && !t.blocking));
  });

  test('invariant: output passes verify\'s own validation and rule-backing checks', () => {
    assert.deepEqual(validateBaseline(map.baseline), []);
    assert.deepEqual(validateEdgeRules(map.edge), []);
    assert.deepEqual(checkRuleBacking(map.baseline, map.redirects, map.edge), []);
  });

  test('paginates the blog and maps old root pagination', () => {
    const f = fixture();
    for (let i = 10; i < 10 + PAGE_SIZE + 2; i++) f.items.push(item(String(i), 'post', `/p${i}/`));
    const m = buildUrlMap(f);
    const blog = m.pages.filter((p) => p.kind === 'blog').map((p) => p.path);
    assert.deepEqual(blog, ['/blog/', '/blog/page/2/']);
    assert.equal(m.redirects.find((r) => r.from === '/page/2/').to, '/blog/page/2/');
  });

  test('reuses an empty WordPress posts page as the blog', () => {
    const f = fixture();
    f.items.push(item('20', 'page', '/news/', { content: '' }));
    f.urls.push(url('/news/'));
    const m = buildUrlMap(f);
    assert.equal(m.blogBase, '/news/');
    assert.equal(m.pages.find((p) => p.path === '/news/').kind, 'blog');
  });

  test('internal types never become pages; unknown custom types only when live', () => {
    const f = fixture();
    f.items.push(
      item('30', 'elementor_library', '/?elementor_library=hero'),
      item('31', 'popup', '/popup/newsletter/'),
      item('32', 'portfolio', '/portfolio/site-a/'),
      item('33', 'mystery_cpt', '/mystery-cpt/x/'),
    );
    f.urls.push(url('/portfolio/site-a/'), url('/popup/newsletter/'));
    const m = buildUrlMap(f);
    const paths = m.pages.map((p) => p.path);
    assert.ok(paths.includes('/portfolio/site-a/'), 'public custom type crawled live becomes a page');
    for (const p of ['/elementor_library=hero/', '/popup/newsletter/', '/mystery-cpt/x/']) assert.ok(!paths.includes(p), p);
    assert.equal(matchEdge('/?p=30', m.edge), null, 'internal ids are not exposed via ?p=');
    assert.equal(matchEdge('/?p=33', m.edge), null, 'unpublished-on-the-web custom types are not exposed');
  });

  test('a redirect loop in the old site is an error, not an infinite loop', () => {
    const f = fixture();
    f.urls.push(url('/a/', { status: 301, location: '/b/', snapshot: undefined }), url('/b/', { status: 301, location: '/a/', snapshot: undefined }));
    assert.throws(() => buildUrlMap(f), /redirect loop/);
  });
});
