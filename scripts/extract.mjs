#!/usr/bin/env node
// wp-exit step 1: build inventory.json from the WordPress export, plugin list,
// optional Redirection/Search Console exports, sitemaps and a polite crawl of
// the live site.
//
//   node scripts/extract.mjs --wxr export.xml --plugins plugins.json \
//     --url https://example.com [--redirection redirects.csv] [--gsc pages.csv] \
//     [--out .wp-exit-work] [--rate-ms 1000] [--max-pages 5000]
//
// Exit codes: 0 done, 2 done with crawl gaps (handoff blocked until resolved),
// 3 paused: blocked by a firewall or the site stopped answering (fix, then re-run to resume), 1 error.
//
// Client data stays in --out, which must live outside any committed repo path.

import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { parseWxr, INTERNAL_TYPES } from '../lib/wxr.mjs';
import { parsePluginList, parseRedirectionCsv, parseGscCsv, parseSitemap, SITEMAP_CANDIDATES } from '../lib/sources.mjs';
import { crawl, CrawlBlockedError, CrawlUnreachableError, newCheckpoint, USER_AGENT } from '../lib/crawl.mjs';

const SKIP_TYPES = INTERNAL_TYPES;
const SITEMAP_ATTEMPTS = 4;

async function writeJsonAtomic(path, data) {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n');
  await rename(tmp, path);
}

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

export async function collectSitemapUrls(origin, { fetchImpl = fetch, sleep, rateMs, log = () => {} }) {
  const found = new Set();
  const visited = new Set();
  const pending = SITEMAP_CANDIDATES.map((p) => new URL(p, origin).href);
  while (pending.length && visited.size < 200) {
    const url = pending.shift();
    if (visited.has(url)) continue;
    visited.add(url);
    // Slow WordPress hosts often take 10s+ to build a sitemap: retry timeouts, network errors, 429 and 5xx.
    let res;
    for (let attempt = 1; attempt <= SITEMAP_ATTEMPTS; attempt++) {
      await sleep(attempt === 1 ? rateMs : 2000 * 2 ** (attempt - 2));
      try {
        res = await fetchImpl(url, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(60_000) });
        if (res.status !== 429 && res.status < 500) break;
        log(`sitemap ${url}: HTTP ${res.status} (attempt ${attempt}/${SITEMAP_ATTEMPTS})`);
      } catch (e) {
        res = null;
        log(`sitemap ${url}: ${e.message} (attempt ${attempt}/${SITEMAP_ATTEMPTS})`);
      }
    }
    if (!res?.ok) continue;
    try {
      const { urls, sitemaps } = parseSitemap(await res.text());
      urls.forEach((u) => found.add(u));
      sitemaps.forEach((s) => pending.push(s));
    } catch (e) {
      log(`sitemap ${url}: unreadable (${e.message})`);
    }
  }
  return [...found];
}

// Pure: merges every URL source into one list keyed by URL on the live origin.
export function buildUrlSources({ origin, items, sitemapUrls = [], redirection = [], gscUrls = [] }) {
  const sources = new Map();
  const add = (u, source) => {
    let url;
    try { url = new URL(u, origin); } catch { return; }
    if (url.origin !== new URL(origin).origin) {
      // WXR links may carry a staging host; keep the path on the live origin.
      url = new URL(url.pathname + url.search, origin);
    }
    url.hash = '';
    const key = url.href;
    if (!sources.has(key)) sources.set(key, new Set());
    sources.get(key).add(source);
  };
  for (const it of items) {
    // Attachments are exported with status "inherit"; their pages are public URLs.
    const isPublic = it.status === 'publish' || (it.type === 'attachment' && it.status === 'inherit');
    if (isPublic && it.path && !SKIP_TYPES.has(it.type)) add(it.link, 'wxr');
  }
  sitemapUrls.forEach((u) => add(u, 'sitemap'));
  redirection.filter((r) => r.enabled && !r.regex).forEach((r) => add(r.source, 'redirection'));
  gscUrls.forEach((u) => add(u, 'gsc'));
  return sources;
}

// A checkpoint written before INTERNAL_TYPES existed still holds those URLs; matched by
// path so staging-host WXR links still match the live-origin checkpoint URLs.
export function pruneInternal(checkpoint, items) {
  const internal = new Set(items.filter((it) => SKIP_TYPES.has(it.type) && it.path).map((it) => it.path));
  const isInternal = (u) => { const x = new URL(u); return internal.has(x.pathname + x.search); };
  const before = checkpoint.queue.length + Object.keys(checkpoint.done).length;
  checkpoint.queue = checkpoint.queue.filter((u) => !isInternal(u));
  for (const u of Object.keys(checkpoint.done)) if (isInternal(u)) delete checkpoint.done[u];
  return before - checkpoint.queue.length - Object.keys(checkpoint.done).length;
}

export async function runExtract(opts, deps = {}) {
  const {
    fetchImpl = globalThis.fetch,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = () => Date.now(),
    log = (m) => console.error(m),
  } = deps;
  const origin = new URL(opts.url).origin;
  const outDir = resolve(opts.out);
  await mkdir(outDir, { recursive: true });

  const wxr = parseWxr(await readFile(opts.wxr, 'utf8'));
  const plugins = parsePluginList(await readFile(opts.plugins, 'utf8'));
  const redirection = opts.redirection ? parseRedirectionCsv(await readFile(opts.redirection, 'utf8')) : [];
  const gscUrls = opts.gsc ? parseGscCsv(await readFile(opts.gsc, 'utf8')) : [];
  const rateMs = Number(opts.rateMs);

  log(`WXR: ${wxr.items.length} items, ${plugins.length} plugins, ${redirection.length} redirection rules`);
  const sitemapUrls = await collectSitemapUrls(origin, { fetchImpl, sleep, rateMs, log });
  log(`Sitemaps: ${sitemapUrls.length} URLs`);

  const sources = buildUrlSources({ origin, items: wxr.items, sitemapUrls, redirection, gscUrls });

  const checkpointPath = join(outDir, 'crawl-checkpoint.json');
  const checkpoint = (await readJson(checkpointPath)) ?? newCheckpoint();
  const pruned = pruneInternal(checkpoint, wxr.items);
  if (pruned) log(`Checkpoint: dropped ${pruned} internal-type URLs saved by an older run`);
  const resumed = Object.keys(checkpoint.done).length > 0;
  if (resumed) log(`Resuming crawl: ${Object.keys(checkpoint.done).length} URLs already done`);

  const htmlDir = join(outDir, 'html');
  await mkdir(htmlDir, { recursive: true });
  const saveHtml = async (url, html) => {
    const name = `${createHash('sha1').update(url).digest('hex').slice(0, 16)}.html`;
    await writeFile(join(htmlDir, name), html);
    return `html/${name}`;
  };

  const { results, gaps, capped } = await crawl({
    urls: [...sources.keys()],
    origin,
    fetchImpl, sleep, now,
    rateMs,
    maxPages: Number(opts.maxPages),
    checkpoint,
    onCheckpoint: (cp) => writeJsonAtomic(checkpointPath, cp),
    saveHtml,
    log,
  });

  const urls = Object.entries(results).map(([url, r]) => {
    const u = new URL(url);
    return { url, path: u.pathname + u.search, sources: [...(sources.get(url) ?? ['discovered'])].sort(), ...r };
  }).sort((a, b) => a.path.localeCompare(b.path));

  const inventory = {
    version: 1,
    generatedAt: new Date(now()).toISOString(),
    origin,
    site: wxr.site,
    authors: wxr.authors,
    items: wxr.items.filter((it) => !SKIP_TYPES.has(it.type)),
    plugins,
    redirection,
    urls,
    crawl: { pages: urls.length, gaps, capped },
  };
  await writeJsonAtomic(join(outDir, 'inventory.json'), inventory);
  return inventory;
}

async function main() {
  const { values } = parseArgs({
    options: {
      wxr: { type: 'string' },
      plugins: { type: 'string' },
      url: { type: 'string' },
      redirection: { type: 'string' },
      gsc: { type: 'string' },
      out: { type: 'string', default: '.wp-exit-work' },
      'rate-ms': { type: 'string', default: '1000' },
      'max-pages': { type: 'string', default: '5000' },
    },
  });
  for (const req of ['wxr', 'plugins', 'url']) {
    if (!values[req]) {
      console.error(`Missing --${req}. Usage: node scripts/extract.mjs --wxr export.xml --plugins plugins.json --url https://example.com`);
      process.exit(1);
    }
  }
  try {
    const inv = await runExtract({ ...values, rateMs: values['rate-ms'], maxPages: values['max-pages'] });
    console.error(`inventory.json: ${inv.urls.length} URLs, ${inv.items.length} items, ${inv.crawl.gaps.length} gaps`);
    if (inv.crawl.capped) console.error(`Warning: stopped at --max-pages ${values['max-pages']}; raise it and re-run.`);
    if (inv.crawl.gaps.length) {
      console.error('Crawl gaps (these block handoff until retried or marked 410):');
      inv.crawl.gaps.forEach((g) => console.error(`  ${g.url}  ${g.error}`));
      process.exit(2);
    }
  } catch (e) {
    if (e instanceof CrawlBlockedError || e instanceof CrawlUnreachableError) {
      console.error(e.message);
      process.exit(3);
    }
    console.error(e.stack || e.message);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
