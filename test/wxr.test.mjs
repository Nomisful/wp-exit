import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseWxr, pathOf, detectBuilder } from '../lib/wxr.mjs';

const xml = await readFile(new URL('./fixtures/sample-wxr.xml', import.meta.url), 'utf8');
const wxr = parseWxr(xml);
const byId = Object.fromEntries(wxr.items.map((i) => [i.id, i]));

test('reads site info and every item', () => {
  assert.equal(wxr.site.title, 'Sunrise Plumbing');
  assert.equal(wxr.site.wxrVersion, '1.2');
  assert.equal(wxr.items.length, 6);
});

test('maps page fields, path and whitelisted SEO meta', () => {
  const about = byId['10'];
  assert.equal(about.type, 'page');
  assert.equal(about.status, 'publish');
  assert.equal(about.path, '/about/');
  assert.equal(about.author, 'Sam Rivera');
  assert.equal(about.meta._yoast_wpseo_metadesc, 'Family plumbers in Springfield.');
  assert.equal(about.meta._edit_lock, undefined, 'non-whitelisted meta is dropped');
  assert.match(about.content, /Family plumbers since 1998/);
});

test('keeps terms with taxonomy', () => {
  assert.deepEqual(byId['11'].terms.map((t) => `${t.taxonomy}:${t.slug}`), ['category:diy', 'post_tag:taps']);
});

test('keeps only approved regular comments, without email, IP or URL', () => {
  const { comments } = byId['11'];
  assert.equal(comments.length, 1);
  assert.deepEqual(Object.keys(comments[0]).sort(), ['author', 'content', 'date', 'id', 'parent']);
  assert.equal(comments[0].author, 'Jo');
});

test('no personal data anywhere in the parsed output', () => {
  const out = JSON.stringify(wxr);
  for (const secret of ['owner-secret@', 'jo-private@', 'spam@mail', '203.0.113.9', 'jo-spam-link']) {
    assert.ok(!out.includes(secret), `leaked ${secret}`);
  }
  assert.deepEqual(wxr.authors, [{ displayName: 'Sam Rivera' }]);
});

test('detects page builders', () => {
  assert.equal(byId['12'].builder, 'elementor');
  assert.equal(byId['10'].builder, null);
  assert.equal(detectBuilder({ _et_pb_use_builder: 'on' }, ''), 'divi');
  assert.equal(detectBuilder({}, '[vc_row][/vc_row]'), 'wpbakery');
});

test('attachments keep their file URL', () => {
  assert.equal(byId['13'].attachmentUrl, 'https://staging.sunrise-plumbing.test/wp-content/uploads/2020/01/van.jpg');
});

test('pathOf keeps query strings and tolerates junk', () => {
  assert.equal(pathOf('https://x.test/?p=14'), '/?p=14');
  assert.equal(pathOf('not a url'), null);
  assert.equal(pathOf(''), null);
});

test('rejects files that are not WordPress exports', () => {
  assert.throws(() => parseWxr('<html></html>'), /missing <rss><channel>/);
  assert.throws(() => parseWxr('<rss><channel><title>x</title></channel></rss>'), /wxr_version/);
});
