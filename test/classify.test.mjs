import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { classify, parseDecision, validatePluginMap } from '../lib/classify.mjs';
import { runClassify } from '../scripts/classify.mjs';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/classify.mjs', import.meta.url));
const realMap = JSON.parse(await readFile(new URL('../plugin-map.json', import.meta.url), 'utf8'));

const inventory = (plugins, items = []) => ({ plugins, items });
const p = (slug, status = 'active') => ({ slug, status, version: '1.0' });

describe('plugin-map.json', () => {
  test('the shipped map is valid', () => {
    assert.deepEqual(validatePluginMap(realMap), []);
  });

  test('validation catches missing reasons, targets and bad outcomes', () => {
    const errors = validatePluginMap({ version: 1, plugins: {
      a: { outcome: 'drop' }, b: { outcome: 'external-service' }, c: { outcome: 'teleport' },
    } });
    assert.equal(errors.length, 3);
    assert.match(validatePluginMap({})[0], /expected/);
  });
});

describe('classify', () => {
  test('ready: every plugin gets exactly one outcome from the map', () => {
    const plan = classify(inventory([p('wordpress-seo'), p('contact-form-7'), p('wordfence')]), realMap);
    assert.equal(plan.status, 'ready');
    assert.deepEqual(plan.plugins.map((x) => `${x.slug}:${x.outcome}`),
      ['wordpress-seo:build-time', 'contact-form-7:external-service', 'wordfence:drop']);
    assert.deepEqual(plan.counts, { 'build-time': 1, 'external-service': 1, drop: 1 });
  });

  test('Site Health plugins match the map by display name', () => {
    const plan = classify(inventory([
      { slug: 'all-in-one-seo', name: 'All in One SEO', status: 'active', version: '5' },
      { slug: 'contact-form-7', name: 'Contact Form 7', status: 'active', version: '6' },
    ]), realMap);
    assert.deepEqual(plan.plugins.map((x) => `${x.slug}:${x.outcome}`), ['all-in-one-seo:build-time', 'contact-form-7:external-service']);
  });

  test('inactive and drop-in plugins are dropped with a reason, never unknown', () => {
    const plan = classify(inventory([p('mystery', 'inactive'), p('advanced-cache.php', 'dropin')]), realMap);
    assert.equal(plan.status, 'ready');
    assert.deepEqual(plan.plugins.map((x) => x.reason), ['plugin is inactive', 'plugin is dropin']);
  });

  test('unknown active plugins pause the run', () => {
    const plan = classify(inventory([p('jetpack'), p('wordpress-seo')]), realMap);
    assert.equal(plan.status, 'paused');
    assert.deepEqual(plan.unknown, ['jetpack']);
  });

  test('site decisions resolve unknowns; manual becomes a TODO', () => {
    const site = { version: 1, plugins: {
      jetpack: { outcome: 'manual', reason: 'recreate stats in analytics' },
      bookly: { outcome: 'external-service', target: 'cal.com' },
    } };
    const plan = classify(inventory([p('jetpack'), p('bookly')]), realMap, site);
    assert.equal(plan.status, 'ready');
    assert.deepEqual(plan.manual, [{ slug: 'jetpack', reason: 'recreate stats in analytics' }]);
    assert.equal(plan.plugins[1].source, 'site');
  });

  test('out-of-scope plugins abort, even if a site decision tries to override', () => {
    const site = { version: 1, plugins: { woocommerce: { outcome: 'drop', reason: 'nah' } } };
    const plan = classify(inventory([p('woocommerce')]), realMap, site);
    assert.equal(plan.status, 'abort');
    assert.match(plan.outOfScope[0].reason, /E-commerce/);
  });

  test('out-of-scope content types abort even when the plugin list is incomplete', () => {
    const plan = classify(inventory([p('wordpress-seo')], [{ type: 'product' }, { type: 'product' }, { type: 'page' }]), realMap);
    assert.equal(plan.status, 'abort');
    assert.equal(plan.outOfScope[0].what, '2 "product" item(s)');
  });

  test('lists published page-builder pages', () => {
    const plan = classify(inventory([], [
      { id: '1', path: '/a/', builder: 'elementor', status: 'publish' },
      { id: '2', path: '/b/', builder: 'divi', status: 'draft' },
      { id: '3', path: '/c/', builder: null, status: 'publish' },
    ]), realMap);
    assert.deepEqual(plan.builderPages, [{ id: '1', path: '/a/', builder: 'elementor' }]);
  });
});

describe('parseDecision', () => {
  test('accepts drop/manual with reason and mapped outcomes with target', () => {
    assert.deepEqual(parseDecision('jetpack=drop', 'unused'), { slug: 'jetpack', decision: { outcome: 'drop', reason: 'unused' } });
    assert.deepEqual(parseDecision('bookly=external-service:cal.com'),
      { slug: 'bookly', decision: { outcome: 'external-service', target: 'cal.com' } });
  });

  test('rejects bad syntax, unknown decisions, missing reason or target', () => {
    assert.throws(() => parseDecision('jetpack'), /bad decision/);
    assert.throws(() => parseDecision('jetpack=out-of-scope'), /use one of/);
    assert.throws(() => parseDecision('jetpack=drop'), /needs --reason/);
    assert.throws(() => parseDecision('jetpack=ai-skill'), /needs a target/);
  });
});

describe('CLI', () => {
  let work;
  before(async () => {
    work = await mkdtemp(join(tmpdir(), 'wp-exit-classify-'));
    await writeFile(join(work, 'inventory.json'), JSON.stringify(inventory([p('wordpress-seo'), p('jetpack')], [])));
  });
  after(async () => { if (work) await rm(work, { recursive: true, force: true }); });

  test('pauses (exit 5) with copy-paste commands, then resolves after --decide', async () => {
    await assert.rejects(run(process.execPath, [script, '--work', work]),
      (e) => e.code === 5 && /--decide jetpack=drop/.test(e.stderr));

    const { stderr } = await run(process.execPath, [script, '--work', work, '--decide', 'jetpack=drop', '--reason', 'stats only']);
    assert.match(stderr, /READY/);
    const site = JSON.parse(await readFile(join(work, 'wp-exit.site.json'), 'utf8'));
    assert.equal(site.plugins.jetpack.reason, 'stats only');
    const plan = JSON.parse(await readFile(join(work, 'plan.json'), 'utf8'));
    assert.equal(plan.status, 'ready');
  });

  test('refuses decisions for plugins the site does not have', async () => {
    await assert.rejects(runClassify({ work, decide: ['ghost=drop'], reason: 'x' }), /not in this site's plugin list/);
  });

  test('aborts (exit 4) on out-of-scope', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wp-exit-classify-oos-'));
    await writeFile(join(dir, 'inventory.json'), JSON.stringify(inventory([p('woocommerce')], [])));
    await assert.rejects(run(process.execPath, [script, '--work', dir]), (e) => e.code === 4 && /ABORTED/.test(e.stderr));
    await rm(dir, { recursive: true, force: true });
  });
});
