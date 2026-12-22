import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeCleaner, assetPaths, cssRefs, hostRegex } from '../lib/fidelity.mjs';

const ORIGIN = 'https://example.co.za';
const PAGE = `<!DOCTYPE html><html><head>
<link rel="canonical" href="https://example.co.za/about/">
<link rel="stylesheet" href="https://example.co.za/wp-content/themes/t/style.css?ver=1">
<link rel="https://api.w.org/" href="https://example.co.za/wp-json/">
<script src="https://www.googletagmanager.com/gtag/js?id=G-X" id="gtag-js"></script>
<script id="gtag-js-after">gtag('config','G-X')</script>
<script type="speculationrules">{"prefetch":[{"where":{"not":{"href_matches":"/wp-admin/*"}}}]}</script>
<script type="application/ld+json">{"url":"https://example.co.za/about/"}</script>
<script>var ajax = "https:\\/\\/example.co.za\\/wp-admin\\/admin-ajax.php";</script>
</head><body>
<a href="https://www.example.co.za/contact/">Contact</a>
<form class="wpforms-form" id="wpforms-form-12" action="/about/" data-token="t">
  <input type="hidden" name="wpforms[id]" value="12">
  <div class="wpforms-field"><label class="wpforms-field-label">Email *</label><input name="wpforms[fields][2]"></div>
</form>
<form id="commentform" action="https://example.co.za/wp-comments-post.php"><input name="comment_post_ID" value="5"><textarea name="comment"></textarea></form>
<form action="/"><input name="s"><input type="hidden" name="post_type" value="x"></form>
<form id="ocwdc-domain-form"><input type="text"></form>
<div class="pum">popup</div>
</body></html>`;

test('clean: drops trackers and WP-only scripts, keeps SEO tags absolute, rewires forms', () => {
  const clean = makeCleaner({ origin: ORIGIN, formspreeId: 'abcdefg', contact: { phone: '+27110000000', messenger: 'https://m.me/x' }, domainRegisterUrl: '/order/', scripts: ['/consent.js', '/site.js'] });
  const { html, domainForm } = clean(PAGE, '/about/');
  assert.equal(domainForm, true);
  assert.doesNotMatch(html, /googletagmanager|gtag\(|speculationrules|api\.w\.org|class="pum"|wp-admin|wp-comments-post|data-token/);
  assert.match(html, /<link rel="canonical" href="https:\/\/example\.co\.za\/about\/">/);
  assert.match(html, /"url":"https:\/\/example\.co\.za\/about\/"/); // JSON-LD untouched
  assert.match(html, /href="\/wp-content\/themes\/t\/style\.css\?ver=1"/);
  assert.match(html, /href="\/contact\/"/); // www. host too
  assert.match(html, /var ajax = "\\\/api\\\/ajax";/); // JSON-escaped endpoint rewritten
  assert.equal((html.match(/action="https:\/\/formspree\.io\/f\/abcdefg"/g) || []).length, 2);
  assert.match(html, /name="Email"/);
  assert.doesNotMatch(html, /wpforms\[id\]|comment_post_ID/);
  assert.match(html, /name="_subject" value="Blog comment on \/about\/"/);
  assert.match(html, /action="\/search_gcse\/"[^>]*>|role="search"/);
  assert.match(html, /<input name="q">/);
  assert.match(html, /data-domain-check="" data-register-url="\/order\/"|data-register-url="\/order\/"/);
  assert.match(html, /id="wx-contact"[\s\S]*tel:\+27110000000/);
  assert.match(html, /<script src="\/consent\.js" defer><\/script>\n<script src="\/site\.js" defer><\/script>/);
});

test('clean: no contact config, no buttons; missing formspree ID leaves the visible placeholder', () => {
  const { html, domainForm } = makeCleaner({ origin: ORIGIN })('<html><body><form id="commentform"></form></body></html>', '/p/');
  assert.equal(domainForm, false);
  assert.doesNotMatch(html, /wx-contact/);
  assert.match(html, /formspree\.io\/f\/FORMSPREE_FORM_ID/);
});

test('clean: counts links that go nowhere without WordPress', () => {
  const page = '<html><body><a href="#">Chat</a><a>Bare</a><a href="#elementor-action%3Aaction%3Dpopup">Pop</a><a href="#top">Top</a><a href="/x/">X</a></body></html>';
  assert.equal(makeCleaner({ origin: ORIGIN })(page, '/').deadLinks, 3);
  assert.equal(makeCleaner({ origin: ORIGIN })('<html><body><a href="/y/">Y</a></body></html>', '/').deadLinks, 0);
});

test('assetPaths and cssRefs find same-site files, skip other hosts and url(#id)', () => {
  assert.deepEqual([...assetPaths('src="/wp-content/a.png" x:"\\/wp-includes\\/js\\/b.js?ver=2"')], ['/wp-content/a.png', '/wp-includes/js/b.js']);
  const refs = cssRefs(`@import "../base.css"; a{background:url('img/x%20y.png')} b{mask:url(#m)} c{background:url(https://cdn.other.com/z.png)} d{src:url(https://www.example.co.za/wp-content/f.woff2)}`,
    '/wp-content/themes/t/style.css', ORIGIN);
  assert.deepEqual([...refs].sort(), ['/wp-content/f.woff2', '/wp-content/themes/base.css', '/wp-content/themes/t/img/x y.png']);
});

test('hostRegex strips the site host from CSS, plain and protocol-relative', () => {
  assert.equal('url(https://example.co.za/a.png) url(//www.example.co.za/b.png) url(https://notexample.co.za.evil/c)'.replace(hostRegex(ORIGIN), ''),
    'url(/a.png) url(/b.png) url(https://notexample.co.za.evil/c)');
});
