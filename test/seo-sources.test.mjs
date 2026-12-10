import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { extractSeo, extractLinks, topLevelTypes } from '../lib/seo-head.mjs';
import { parseCsv, parsePluginList, parseRedirectionCsv, parseGscCsv, parseSitemap } from '../lib/sources.mjs';

const page = `<!doctype html><html><head>
<title> About Us | Sunrise Plumbing </title>
<meta name="description" content="Family plumbers in Springfield.">
<meta name="robots" content="index, follow">
<link rel="canonical" href="https://sunrise-plumbing.test/about/">
<meta property="og:title" content="About Us">
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[
  {"@type":"WebPage","name":"About"},
  {"@type":"WebSite","potentialAction":{"@type":"SearchAction"}},
  {"@type":["Organization","Plumber"]}]}</script>
<script type="application/ld+json">{"@type":"BreadcrumbList"}</script>
<script type="application/ld+json">{ broken json </script>
</head><body>
<a href="/services/">Services</a> <a href="https://sunrise-plumbing.test/about/#team">Team</a>
<a href="https://elsewhere.test/">Out</a> <a href="mailto:x@y.test">Mail</a> <a href="tel:123">Call</a>
</body></html>`;

describe('seo head', () => {
  test('reads title, description, robots, canonical, og', () => {
    const s = extractSeo(page);
    assert.equal(s.title, 'About Us | Sunrise Plumbing');
    assert.equal(s.description, 'Family plumbers in Springfield.');
    assert.equal(s.robots, 'index, follow');
    assert.equal(s.canonical, 'https://sunrise-plumbing.test/about/');
    assert.equal(s.og.title, 'About Us');
    assert.equal(s.og.image, null);
  });

  test('D6: top-level JSON-LD types only (SearchAction is nested, not counted)', () => {
    const s = extractSeo(page);
    assert.deepEqual(s.jsonldTypes, ['BreadcrumbList', 'Organization', 'Plumber', 'WebPage', 'WebSite']);
    assert.equal(s.jsonld.length, 2);
    assert.equal(s.invalidJsonld.length, 1, 'broken block is reported, not thrown');
  });

  test('empty page gives nulls, not errors', () => {
    const s = extractSeo('<html></html>');
    assert.equal(s.title, null);
    assert.deepEqual(s.jsonldTypes, []);
  });

  test('topLevelTypes handles arrays of blocks and junk', () => {
    assert.deepEqual(topLevelTypes([[{ '@type': 'A' }, null, 3], { '@graph': [{ '@type': 'B' }, {}] }]), ['A', 'B']);
  });

  test('links: same origin only, no fragments, no mailto/tel', () => {
    assert.deepEqual(extractLinks(page, 'https://sunrise-plumbing.test/about/').sort(), [
      'https://sunrise-plumbing.test/about/',
      'https://sunrise-plumbing.test/services/',
    ]);
  });
});

describe('sources', () => {
  test('CSV handles quotes, escaped quotes, commas and newlines in fields', () => {
    const rows = parseCsv('﻿a,b\r\n"x, y","say ""hi""\nthere"\n\n');
    assert.deepEqual(rows, [['a', 'b'], ['x, y', 'say "hi"\nthere']]);
    assert.throws(() => parseCsv('"open'), /quoted field/);
  });

  test('plugin list: wp-cli JSON and plain text', () => {
    assert.deepEqual(
      parsePluginList('[{"name":"wordpress-seo","status":"active","version":"22.0"},{"name":""}]'),
      [{ slug: 'wordpress-seo', status: 'active', version: '22.0' }],
    );
    assert.deepEqual(parsePluginList('# comment\ncontact-form-7 5.9\nredirection\n'), [
      { slug: 'contact-form-7', status: 'active', version: '5.9' },
      { slug: 'redirection', status: 'active', version: '' },
    ]);
  });

  test('plugin list: WordPress Site Health "Copy site info" text', () => {
    const text = [
      '### wp-active-theme ###', 'name: Phlox Pro Child', '',
      '### wp-plugins-active (3) ###', '',
      'All in One SEO: version: 5.0.6.2, author: All in One SEO Team, Auto-updates enabled',
      'Web Domain Checker: author: (undefined), version: 1.0.1, Auto-updates enabled',
      ' WP Google Search: version: 1.1.0, author: WebshopLogic, Auto-updates enabled',
      'Popup Builder - Create highly converting, mobile friendly marketing popups.: version: 4.4.6, author: X',
      '', '### wp-plugins-inactive (1) ###', '',
      'Wordfence Security: version: 9.2.1, author: Wordfence, Auto-updates enabled',
      '', '### wp-media ###', 'image_editor: WP_Image_Editor_GD',
    ].join('\n');
    assert.deepEqual(parsePluginList(text), [
      { slug: 'all-in-one-seo', name: 'All in One SEO', status: 'active', version: '5.0.6.2' },
      { slug: 'web-domain-checker', name: 'Web Domain Checker', status: 'active', version: '1.0.1' },
      { slug: 'wp-google-search', name: 'WP Google Search', status: 'active', version: '1.1.0' },
      { slug: 'popup-builder-create-highly-converting-mobile-friendly-marketing-popups', name: 'Popup Builder - Create highly converting, mobile friendly marketing popups.', status: 'active', version: '4.4.6' },
      { slug: 'wordfence-security', name: 'Wordfence Security', status: 'inactive', version: '9.2.1' },
    ]);
  });

  test('Redirection CSV by header name, including regex and disabled rows', () => {
    const csv = 'source,target,regex,code,type,hits,title,status\n/old/,/new/,0,301,url,5,,enabled\n/cat/(.*),/blog/$1,1,301,url,0,,enabled\n/off/,/x/,0,302,url,0,,disabled\n';
    const rules = parseRedirectionCsv(csv);
    assert.equal(rules.length, 3);
    assert.deepEqual(rules[0], { source: '/old/', target: '/new/', code: 301, regex: false, enabled: true });
    assert.equal(rules[1].regex, true);
    assert.equal(rules[2].enabled, false);
  });

  test('Search Console CSV finds the page column', () => {
    assert.deepEqual(parseGscCsv('Top pages,Clicks\nhttps://a.test/x/,4\nnot-a-url,1\n'), ['https://a.test/x/']);
    assert.throws(() => parseGscCsv('Query,Clicks\nfoo,1\n'), /no "Page"/);
  });

  test('sitemaps: urlset and sitemap index', () => {
    assert.deepEqual(parseSitemap('<urlset><url><loc>https://a.test/1</loc></url><url><loc>https://a.test/2</loc></url></urlset>').urls,
      ['https://a.test/1', 'https://a.test/2']);
    assert.deepEqual(parseSitemap('<sitemapindex><sitemap><loc>https://a.test/s1.xml</loc></sitemap></sitemapindex>').sitemaps,
      ['https://a.test/s1.xml']);
    assert.deepEqual(parseSitemap('<urlset><url><loc>https://a.test/only</loc></url></urlset>').urls, ['https://a.test/only']);
  });
});
