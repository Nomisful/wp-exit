#!/usr/bin/env node
// wp-exit step 2: classify every plugin into one outcome and write plan.json.
//
//   node scripts/classify.mjs [--work .wp-exit-work]
//   node scripts/classify.mjs --decide jetpack=drop --reason "stats only, replaced by analytics"
//   node scripts/classify.mjs --decide bookly-responsive-appointment-booking-tool=external-service:cal.com
//
// Decisions are saved to <work>/wp-exit.site.json (copied into the site repo by
// generate). They override the global plugin-map.json for this site only;
// promote them to plugin-map.json by PR.
//
// Exit codes: 0 ready, 5 paused on unknown plugins, 4 aborted (out of scope), 1 error.

import { readFile, writeFile, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { classify, parseDecision, validatePluginMap } from '../lib/classify.mjs';

const DEFAULT_MAP = fileURLToPath(new URL('../plugin-map.json', import.meta.url));

async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch (e) {
    if (e.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw new Error(`${path}: ${e.message}`);
  }
}

async function writeJsonAtomic(path, data) {
  await writeFile(`${path}.tmp`, JSON.stringify(data, null, 2) + '\n');
  await rename(`${path}.tmp`, path);
}

export async function runClassify({ work, map = DEFAULT_MAP, decide = [], reason }) {
  const dir = resolve(work);
  const inventory = await readJson(join(dir, 'inventory.json'));
  const pluginMap = await readJson(map);
  const mapErrors = validatePluginMap(pluginMap);
  if (mapErrors.length) throw new Error(mapErrors.join('\n'));

  const sitePath = join(dir, 'wp-exit.site.json');
  const site = await readJson(sitePath, { version: 1, plugins: {} });
  const known = new Set(inventory.plugins.map((p) => p.slug));
  for (const spec of decide) {
    const { slug, decision } = parseDecision(spec, reason);
    if (!known.has(slug)) throw new Error(`${slug} is not in this site's plugin list`);
    site.plugins[slug] = { ...decision, decidedAt: new Date().toISOString() };
  }
  if (decide.length) await writeJsonAtomic(sitePath, site);

  const plan = classify(inventory, pluginMap, site);
  await writeJsonAtomic(join(dir, 'plan.json'), plan);
  return plan;
}

function report(plan) {
  const lines = [`Plugins: ${Object.entries(plan.counts).map(([k, v]) => `${v} ${k}`).join(', ')}`];
  if (plan.builderPages.length) {
    lines.push(`Page-builder pages (content taken from the rendered HTML): ${plan.builderPages.map((p) => p.path).join(', ')}`);
  }
  if (plan.manual.length) lines.push(`Manual TODOs: ${plan.manual.map((m) => `${m.slug} (${m.reason})`).join('; ')}`);
  if (plan.status === 'abort') {
    lines.push('ABORTED: this site is out of scope for wp-exit v1:');
    plan.outOfScope.forEach((o) => lines.push(`  - ${o.what}: ${o.reason}`));
  } else if (plan.status === 'paused') {
    lines.push('PAUSED: decide what to do with each unknown plugin, then re-run:');
    plan.unknown.forEach((slug) => lines.push(
      `  ${slug}\n    node scripts/classify.mjs --decide ${slug}=drop --reason "why it is not needed"` +
      `\n    node scripts/classify.mjs --decide ${slug}=manual --reason "what you will do by hand"` +
      `\n    node scripts/classify.mjs --decide ${slug}=external-service:<service>`,
    ));
  } else {
    lines.push('READY: plan.json written.');
  }
  return lines.join('\n');
}

async function main() {
  const { values } = parseArgs({
    options: {
      work: { type: 'string', default: '.wp-exit-work' },
      map: { type: 'string', default: DEFAULT_MAP },
      decide: { type: 'string', multiple: true, default: [] },
      reason: { type: 'string' },
    },
  });
  try {
    const plan = await runClassify(values);
    console.error(report(plan));
    process.exit(plan.status === 'abort' ? 4 : plan.status === 'paused' ? 5 : 0);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
