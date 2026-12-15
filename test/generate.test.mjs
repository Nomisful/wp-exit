import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGenerate, markdownFile, contentFileName } from '../scripts/generate.mjs';
import { parseRedirects, checkRuleBacking, validateBaseline, findRouteOverlaps } from '../lib/rules.mjs';
import { safeMediaPath } from '../lib/media.mjs';

const frontmatterOf = (text) => JSON.parse(text.split('\n---\n')[0].replace(/^---\n/, ''));

describe('helpers', () => {
  test('content file names are stable and safe', () => {
    assert.equal(contentFileName('/'), 'index.md');
    assert.equal(contentFileName('/about/'), 'about.md');
    assert.equal(contentFileName('/services/plumbing/'), 'services--plumbing.md');
    assert.equal(contentFileName('/a b?c/'), 'a--b--c.md');
  });

  test('frontmatter is JSON (valid YAML) and round-trips', () => {
    const text = markdownFile({ title: 'Say "hi": yes', path: '/x/' }, 'Body');
    assert.deepEqual(frontmatterOf(text), { title: 'Say "hi": yes', path: '/x/' });
    assert.match(text, /\n---\n\nBody$/);
  });

  test('media paths must stay inside uploads', () => {
    assert.equal(safeMediaPath('/wp-content/uploads/a.jpg'), '/wp-content/uploads/a.jpg');
    assert.throws(() => safeMediaPath('/wp-content/uploads/../../etc/passwd'), /unsafe/);
    assert.throws(() => safeMediaPath('/etc/passwd'), /unsafe/);
  });
});

describe('runGenerate', () => {
  let server;
  let origin;
  let root;
  let work;

  const html = (title, main, extraHead = '') =>
    `<html><head><title>${title}</title>${extraHead}</head><body><nav>menu</nav><main><div class="entry-content">${main}</div></main></body></html>`;

  async function makeWork(dir, { planStatus = 'ready' } = {}) {
    await mkdir(join(dir, 'html'), { recursive: true });
    const files = {
      'html/home.html': html('Sunrise Plumbing', '<h2>Welcome</h2><p><img src="ORIGIN/wp-content/uploads/2020/01/van.jpg"></p>',
        '<script type="application/ld+json">{"@graph":[{"@type":"WebSite","potentialAction":{"@type":"SearchAction"}},{"@type":"Plumber","name":"Sunrise"}]}</script>'),
      'html/services.html': html('Services', '<p>Elementor built <a href="https://staging.test/about/">about</a></p><p><a href="/wp-content/uploads/big.mp4">video</a></p>'),
    };
    for (const [f, h] of Object.entries(files)) await writeFile(join(dir, f), h.replaceAll('ORIGIN', origin));
    const snap = (title, extra = {}) => ({ title, description: `${title} desc`, canonical: `${origin}/`, robots: null,
      og: { image: `${origin}/wp-content/uploads/2020/01/van.jpg` }, jsonld: [], jsonldTypes: [], ...extra });
    const inventory = {
      version: 1, origin,
      site: { title: 'Sunrise Plumbing', baseSiteUrl: 'https://staging.test', language: 'en-US' },
      items: [
        { id: '1', type: 'page', status: 'publish', slug: 'about', title: 'About', path: '/about/', link: 'https://staging.test/about/',
          content: '<!-- wp:paragraph --><p>Since 1998. <img src="https://staging.test/wp-content/uploads/2020/01/van-300x200.jpg"></p><!-- /wp:paragraph -->',
          date: '2020-01-01 00:00:00', modified: '', parent: '0', menuOrder: 1, author: 'Sam', terms: [], builder: null, comments: [] },
        { id: '2', type: 'page', status: 'publish', slug: 'services', title: 'Services', path: '/services/', link: 'https://staging.test/services/',
          content: '', date: '2020-01-02 00:00:00', modified: '', parent: '0', menuOrder: 2, author: 'Sam', terms: [], builder: 'elementor', comments: [] },
        { id: '3', type: 'post', status: 'publish', slug: 'leaky-tap', title: 'Leaky Tap', path: '/leaky-tap/', link: 'https://staging.test/leaky-tap/',
          content: '<p>Turn it off.</p>[contact-form-7 id="5"][slider id=1]', date: '2023-03-01 00:00:00', modified: '2023-03-02 00:00:00',
          parent: '0', menuOrder: 0, author: 'Sam', terms: [], builder: null,
          comments: [{ id: '100', parent: '0', author: 'Jo', date: '2023-03-05 12:00:00', content: 'Thanks' }] },
        { id: '6', type: 'attachment', status: 'inherit', slug: 'logo-png', title: 'logo', path: '/logo-png/', link: 'https://staging.test/logo-png/',
          content: '', date: '2020-02-01 00:00:00', modified: '', parent: '0', menuOrder: 0, author: 'Sam', terms: [], builder: null, comments: [],
          attachmentUrl: 'https://staging.test/wp-content/uploads/2020/02/logo.png' },
      ],
      urls: [
        { url: `${origin}/`, path: '/', status: 200, snapshot: snap('Sunrise Plumbing', { jsonld: [{ '@graph': [{ '@type': 'WebSite', potentialAction: { '@type': 'SearchAction' } }, { '@type': 'Plumber', name: 'Sunrise' }] }], jsonldTypes: ['Plumber', 'WebSite'] }), htmlFile: 'html/home.html', sources: ['sitemap'] },
        { url: `${origin}/about/`, path: '/about/', status: 200, snapshot: snap('About | Sunrise', { canonical: `${origin}/about/` }), sources: ['wxr'] },
        { url: `${origin}/services/`, path: '/services/', status: 200, snapshot: snap('Services | Sunrise', { canonical: `${origin}/services/` }), htmlFile: 'html/services.html', sources: ['wxr'] },
        { url: `${origin}/leaky-tap/`, path: '/leaky-tap/', status: 200, snapshot: snap('Leaky Tap | Sunrise', { canonical: `${origin}/leaky-tap/` }), sources: ['wxr'] },
        { url: `${origin}/old/`, path: '/old/', status: 301, location: '/about/', sources: ['redirection'] },
        { url: `${origin}/logo-png/`, path: '/logo-png/', status: 200, snapshot: snap('logo'), sources: ['wxr'] },
      ],
      redirection: [],
      plugins: [{ slug: 'contact-form-7', status: 'active', version: '5' }],
      crawl: { gaps: [] },
    };
    await writeFile(join(dir, 'inventory.json'), JSON.stringify(inventory));
    await writeFile(join(dir, 'plan.json'), JSON.stringify({ status: planStatus, plugins: [{ slug: 'contact-form-7', outcome: 'external-service', target: 'formspree' }], builderPages: [] }));
    await writeFile(join(dir, 'wp-exit.site.json'), JSON.stringify({ version: 1, plugins: {} }));
  }

  before(async () => {
    server = createServer((req, res) => {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (path === '/wp-content/uploads/2020/01/van.jpg') { res.writeHead(200); return res.end(Buffer.alloc(100, 1)); }
      if (path === '/wp-content/uploads/2020/01/van-300x200.jpg') { res.writeHead(200); return res.end(Buffer.alloc(50, 2)); }
      if (path === '/wp-content/uploads/2020/02/logo.png') { res.writeHead(200); return res.end(Buffer.alloc(30, 4)); }
      if (path === '/wp-content/uploads/big.mp4') { res.writeHead(200); return res.end(Buffer.alloc(5000, 3)); }
      res.writeHead(404); res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://127.0.0.1:${server.address().port}`;
    root = await mkdtemp(join(tmpdir(), 'wp-exit-gen-'));
    work = join(root, 'work');
    await makeWork(work);
  });
  after(async () => {
    server?.close();
    if (process.env.WP_EXIT_KEEP) console.error(`kept generated output in ${root}`);
    else await rm(root, { recursive: true, force: true });
  });

  const gen = (out, extra = {}) => runGenerate({ work, out, mediaRateMs: 0, mediaLimits: { maxFiles: 20000, maxFileBytes: 1000 }, ...extra }, { log: () => {} });

  test('refuses oversized media without an R2 base, listing the files', async () => {
    await assert.rejects(gen(join(root, 'site-no-r2')), /exceed 1000 bytes[\s\S]*\/wp-content\/uploads\/big\.mp4 \(5000 bytes\)/);
  });

  test('generates a consistent site', async () => {
    const out = join(root, 'site');
    const r = await gen(out, { r2PublicBase: 'https://media.sunrise.test/', r2Bucket: 'sunrise-media' });

    // Template + vendored checker.
    for (const f of ['package.json', 'astro.config.mjs', '.gitignore', 'functions/_middleware.js', 'lib/rules.mjs',
      'lib/seo-head.mjs', 'lib/seo-compare.mjs', 'scripts/verify.mjs', 'src/site.json', 'edge-rules.json', 'seo-baseline.json',
      'wp-exit.site.json', 'public/_redirects', 'public/_routes.json']) {
      await readFile(join(out, f));
    }
    assert.match(await readFile(join(out, 'astro.config.mjs'), 'utf8'), /trailingSlash: "always"[\s\S]*format: "directory"/);

    // Content.
    const about = await readFile(join(out, 'src/content/pages/about.md'), 'utf8');
    assert.equal(frontmatterOf(about).seo.title, 'About | Sunrise');
    assert.deepEqual(frontmatterOf(about).jsonld, [], 'migrated page without JSON-LD stays without it');
    assert.match(about, /Since 1998\. !\[\]\(\/wp-content\/uploads\/2020\/01\/van-300x200\.jpg\)/);
    assert.ok(!about.includes('wp:paragraph'));

    const services = await readFile(join(out, 'src/content/pages/services.md'), 'utf8');
    assert.equal(frontmatterOf(services).source, 'rendered');
    assert.match(services, /\[about\]\(\/about\/\)/, 'staging link made root-relative');
    assert.ok(!services.includes('menu'), 'nav stripped from rendered content');

    const home = frontmatterOf(await readFile(join(out, 'src/content/pages/index.md'), 'utf8'));
    assert.equal(home.kind, 'home');
    assert.ok(!JSON.stringify(home.jsonld).includes('SearchAction'), 'D6 transform applied');
    assert.equal(home.seo.og.image, `${origin}/wp-content/uploads/2020/01/van.jpg`, 'og:image stays absolute');

    const post = await readFile(join(out, 'src/content/posts/leaky-tap.md'), 'utf8');
    assert.equal(frontmatterOf(post).comments[0].author, 'Jo');
    assert.match(post, /data-wp-exit-form="contact-form-7:5"/);
    assert.match(post, /<!-- WP-EXIT TODO: \[slider id=1\] -->/);

    const blog = frontmatterOf(await readFile(join(out, 'src/content/archives/blog.md'), 'utf8'));
    assert.deepEqual(blog.postPaths, ['/leaky-tap/']);

    // Media: small files downloaded to original paths, big one staged for R2 with a 301.
    assert.equal((await readFile(join(out, 'public/wp-content/uploads/2020/01/van.jpg'))).length, 100);
    await readFile(join(out, 'public/wp-content/uploads/2020/01/van-300x200.jpg'));
    await assert.rejects(readFile(join(out, 'public/wp-content/uploads/big.mp4')));
    // A file only a redirect points at (attachment page, ?p=6) ships too.
    assert.equal((await readFile(join(out, 'public/wp-content/uploads/2020/02/logo.png'))).length, 30);
    assert.equal((await readFile(join(work, 'r2-staging/wp-content/uploads/big.mp4'))).length, 5000);
    assert.equal(r.r2[0].url, 'https://media.sunrise.test/wp-content/uploads/big.mp4');
    assert.match(r.r2[0].command, /wrangler r2 object put sunrise-media\/wp-content\/uploads\/big\.mp4/);

    // Rules are consistent with the checker.
    const redirects = parseRedirects(await readFile(join(out, 'public/_redirects'), 'utf8'));
    const baseline = JSON.parse(await readFile(join(out, 'seo-baseline.json'), 'utf8'));
    const edge = JSON.parse(await readFile(join(out, 'edge-rules.json'), 'utf8'));
    const routes = JSON.parse(await readFile(join(out, 'public/_routes.json'), 'utf8'));
    assert.ok(redirects.some((x) => x.from === '/old/' && x.to === '/about/'));
    assert.ok(redirects.some((x) => x.from === '/wp-content/uploads/big.mp4'));
    const big = baseline.entries.find((e) => e.path === '/wp-content/uploads/big.mp4');
    assert.deepEqual(big && { outcome: big.outcome, target: big.target },
      { outcome: 301, target: 'https://media.sunrise.test/wp-content/uploads/big.mp4' }, 'D5: R2 redirect is a protected baseline entry');
    assert.deepEqual(validateBaseline(baseline), []);
    assert.deepEqual(checkRuleBacking(baseline, redirects, edge), []);
    assert.deepEqual(findRouteOverlaps(redirects, routes), []);

    // Report.
    assert.deepEqual(r.blockingTodos.map((t) => t.msg).sort(), ['unknown shortcode [slider id=1]', 'wire form contact-form-7:5 to Formspree']);
    assert.deepEqual(r.forms, [{ page: '/leaky-tap/', ref: 'contact-form-7:5' }]);
    const saved = JSON.parse(await readFile(join(work, 'generate-report.json'), 'utf8'));
    assert.equal(saved.counts.posts, 1);
    const site = JSON.parse(await readFile(join(out, 'src/site.json'), 'utf8'));
    assert.deepEqual(site.nav.map((n) => n.path), ['/about/', '/services/', '/blog/']);
    assert.deepEqual(site.siteNodes.map((n) => n['@type']), ['WebSite', 'Plumber']);
    assert.ok(!(await readdir(out)).includes('gitignore.txt'));
  });

  test('refuses a non-empty output dir unless forced, and output inside the repo', async () => {
    const busy = join(root, 'busy');
    await mkdir(busy, { recursive: true });
    await writeFile(join(busy, 'notes.txt'), 'x');
    await assert.rejects(gen(busy), /not empty/);
    await assert.rejects(gen(fileURLToPath(new URL('../tmp-out', import.meta.url))), /outside the wp-exit repo/);
  });

  test('refuses to wipe a folder that is not a previous wp-exit site', async () => {
    const precious = join(root, 'not-a-site');
    await mkdir(precious, { recursive: true });
    await writeFile(join(precious, 'thesis.docx'), 'irreplaceable');
    await assert.rejects(gen(precious, { force: true, r2PublicBase: 'https://m.test' }), /not a previous wp-exit site/);
    assert.equal(await readFile(join(precious, 'thesis.docx'), 'utf8'), 'irreplaceable');
    // A previous wp-exit output can be regenerated with --force.
    await gen(join(root, 'site'), { force: true, r2PublicBase: 'https://m.test' });
  });

  test('refuses to run until classify is ready', async () => {
    const w2 = join(root, 'work-paused');
    await makeWork(w2, { planStatus: 'paused' });
    await assert.rejects(runGenerate({ work: w2, out: join(root, 'site-paused') }), /status is "paused"/);
  });
});
