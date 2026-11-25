import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  stripBlockComments, parseShortcodeAttrs, replaceShortcodes, mainRegion, htmlToMarkdown,
  convertContent, collectMedia, rewriteMediaUrls, TODO_MARKER,
} from '../lib/content.mjs';
import { transformJsonld, siteNodes } from '../lib/jsonld.mjs';
import { topLevelTypes } from '../lib/seo-head.mjs';

describe('content', () => {
  test('strips Gutenberg block comments, keeps other comments', () => {
    assert.equal(stripBlockComments('<!-- wp:paragraph {"a":1} --><p>x</p><!-- /wp:paragraph --><!-- keep -->'), '<p>x</p><!-- keep -->');
  });

  test('parses shortcode attributes in all quoting styles', () => {
    assert.deepEqual(parseShortcodeAttrs(' id="5" title=\'Contact us\' size=large'), { id: '5', title: 'Contact us', size: 'large' });
  });

  test('maps form shortcodes, builds galleries, marks unknowns, ignores [1] footnotes', () => {
    const attachmentsById = new Map([['7', { attachmentUrl: 'https://s.test/wp-content/uploads/a.jpg', title: 'A "van"' }]]);
    const r = replaceShortcodes('[contact-form-7 id="5" title="x"] [gallery ids="7"] [slider id=2]hi[/slider] see [1]', { attachmentsById });
    assert.deepEqual(r.forms.map((f) => f.ref), ['contact-form-7:5']);
    assert.match(r.html, /data-wp-exit-form="contact-form-7:5"/);
    assert.match(r.html, /<div class="wp-gallery"><img src="https:\/\/s.test\/wp-content\/uploads\/a.jpg" alt="A &quot;van&quot;"/);
    assert.deepEqual(r.todos, ['[slider id=2]', '[/slider]']);
    assert.match(r.html, /see \[1\]$/);
  });

  test('a gallery with missing images becomes a TODO', () => {
    const r = replaceShortcodes('[gallery ids="1,2"]');
    assert.equal(r.todos.length, 1);
    assert.match(r.html, /gallery images not found/);
  });

  test('Markdown keeps tables, embeds, layout blocks and TODO markers', () => {
    const md = htmlToMarkdown(`<h2>Prices</h2><p>Call <strong>now</strong></p>
      <table><tr><td>Tap</td><td>$50</td></tr></table>
      <div class="wp-block-columns"><div>left</div><div>right</div></div>
      <!-- ${TODO_MARKER}: [slider] -->
      <ul><li>one</li></ul>`);
    assert.match(md, /^## Prices/);
    assert.match(md, /Call \*\*now\*\*/);
    assert.match(md, /<table>/);
    assert.match(md, /<div class="wp-block-columns">/);
    assert.match(md, /<!-- WP-EXIT TODO: \[slider\] -->/);
    assert.match(md, /^-\s+one$/m);
  });

  test('convertContent runs the full pipeline', () => {
    const r = convertContent('<!-- wp:paragraph --><p>Hi</p><!-- /wp:paragraph -->[wpforms id="9"]');
    assert.equal(r.forms[0].ref, 'wpforms:9');
    assert.match(r.markdown, /^Hi\n\n<div class="wp-exit-form"/);
  });

  test('mainRegion prefers the entry content and drops scripts and nav', () => {
    const html = '<body><nav>menu</nav><main><div class="entry-content"><p>Real</p><script>x()</script></div></main><footer class="site-footer">f</footer></body>';
    assert.equal(mainRegion(html), '<p>Real</p>');
    assert.equal(mainRegion('<body><p>Only body</p></body>'), '<p>Only body</p>');
  });

  test('collects own media (incl. srcset variants), reports hotlinks, rewrites to root-relative', () => {
    const own = ['old.test', 'staging.test'];
    const html = `<img src="https://old.test/wp-content/uploads/2020/01/van.jpg"
      srcset="https://old.test/wp-content/uploads/2020/01/van-300x200.jpg 300w, /wp-content/uploads/2020/01/van-1024x683.jpg 1024w">
      <a href="//staging.test/wp-content/uploads/menu%20card.pdf">menu</a>
      <img src="https://cdn.other.test/pic.png">`;
    const { paths, hotlinks } = collectMedia(html, own);
    assert.deepEqual(paths, ['/wp-content/uploads/2020/01/van-1024x683.jpg', '/wp-content/uploads/2020/01/van-300x200.jpg',
      '/wp-content/uploads/2020/01/van.jpg', '/wp-content/uploads/menu card.pdf']);
    assert.deepEqual(hotlinks, ['https://cdn.other.test/pic.png']);
    const rewritten = rewriteMediaUrls(html, own);
    assert.ok(!rewritten.includes('https://old.test/wp-content'));
    assert.ok(!rewritten.includes('//staging.test/wp-content'));
    assert.ok(rewritten.includes('https://cdn.other.test/pic.png'));
  });
});

describe('jsonld', () => {
  const yoast = [{ '@context': 'https://schema.org', '@graph': [
    { '@type': 'WebPage', name: 'About' },
    { '@type': 'WebSite', name: 'Sunrise', potentialAction: [{ '@type': 'SearchAction', target: '/?s={q}' }] },
    { '@type': ['Organization', 'Plumber'], name: 'Sunrise' },
    { '@type': 'SearchAction' },
  ] }];

  test('removes SearchAction everywhere, keeps everything else', () => {
    const out = transformJsonld(yoast);
    const json = JSON.stringify(out);
    assert.ok(!json.includes('SearchAction'));
    assert.ok(!json.includes('potentialAction'));
    assert.deepEqual(topLevelTypes(out), ['Organization', 'Plumber', 'WebPage', 'WebSite']);
    assert.ok(JSON.stringify(yoast).includes('SearchAction'), 'input not mutated');
  });

  test('drops blocks that were only a SearchAction', () => {
    assert.deepEqual(transformJsonld([{ '@type': 'SearchAction' }, { '@type': 'FAQPage' }]), [{ '@type': 'FAQPage' }]);
  });

  test('siteNodes picks organization/business/website nodes', () => {
    assert.deepEqual(siteNodes(yoast).map((n) => n.name), ['Sunrise', 'Sunrise']);
  });
});
