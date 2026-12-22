#!/usr/bin/env node
// wp-exit optional: package the built site for an Apache host (e.g. xneelo web hosting)
// instead of Cloudflare Pages.
//
//   node scripts/apache.mjs --site ../client-site --out ../client-site-apache [--noindex]
//
// --noindex: staging copy. Every response gets X-Robots-Tag: noindex. Without it, any
// noindex header in the build's _headers is dropped, so the live export is indexable.
// Pages whose forms still post to the FORMSPREE_FORM_ID placeholder are listed as a warning.
//
// Copies <site>/dist (built with `npm run build` first) without the Cloudflare-only files
// (_redirects, _routes.json, _headers) and macOS ._ files, and writes one .htaccess with
// the same redirects, 410s, query redirects and headers (lib/apache.mjs). If the site has
// the domain-check Function, a PHP version goes to api/domain-check.php. Upload the
// contents of --out to the host's web root. Verify with
//   node scripts/verify.mjs --target https://<host> --mode guard
import { readFile, writeFile, mkdir, copyFile, readdir, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { buildHtaccess } from '../lib/apache.mjs';

const { values: opts } = parseArgs({ options: { site: { type: 'string' }, out: { type: 'string' }, noindex: { type: 'boolean', default: false } } });
if (!opts.site || !opts.out) { console.error('usage: apache.mjs --site <site> --out <dir> [--noindex]'); process.exit(1); }
const SITE = resolve(opts.site);
const DIST = join(SITE, 'dist');
const OUT = resolve(opts.out);
if (OUT === DIST || OUT.startsWith(DIST + '/') || OUT === SITE) { console.error('--out must be a separate folder'); process.exit(1); }
const CLOUDFLARE_ONLY = new Set(['_redirects', '_routes.json', '_headers']);

const read = (p) => (existsSync(p) ? readFile(p, 'utf8') : '');
const domainCheck = existsSync(join(SITE, 'functions', 'api', 'domain-check.js'));
const htaccess = buildHtaccess({
  redirects: await read(join(DIST, '_redirects')),
  edge: existsSync(join(SITE, 'edge-rules.json')) ? JSON.parse(await read(join(SITE, 'edge-rules.json'))) : {},
  headers: await read(join(DIST, '_headers')),
  domainCheck,
  notFound: existsSync(join(DIST, '404.html')),
  noindex: opts.noindex,
});

let files = 0;
const placeholderPages = [];
async function copyTree(from, to, top) {
  for (const name of await readdir(from)) {
    if (name.startsWith('._') || name === '.DS_Store' || (top && CLOUDFLARE_ONLY.has(name))) continue;
    const s = join(from, name), d = join(to, name);
    if ((await stat(s)).isDirectory()) await copyTree(s, d, false);
    else {
      await mkdir(dirname(d), { recursive: true }); await copyFile(s, d); files++;
      if (name.endsWith('.html') && (await readFile(s, 'utf8')).includes('FORMSPREE_FORM_ID')) placeholderPages.push(s.slice(DIST.length) || '/');
    }
  }
}
await rm(OUT, { recursive: true, force: true });
await copyTree(DIST, OUT, true);
await writeFile(join(OUT, '.htaccess'), htaccess);
if (domainCheck) {
  await mkdir(join(OUT, 'api'), { recursive: true });
  await copyFile(fileURLToPath(new URL('../templates/apache/api/domain-check.php', import.meta.url)), join(OUT, 'api', 'domain-check.php'));
}
console.error(`apache: ${files} files, .htaccess ${htaccess.split('\n').length} lines${domainCheck ? ', api/domain-check.php' : ''}, ${opts.noindex ? 'noindex (staging)' : 'indexable (live)'} -> ${OUT}`);
if (placeholderPages.length) {
  console.error(`WARNING: ${placeholderPages.length} page(s) have forms that still post to the Formspree placeholder (set formspreeId in fidelity.json, or point them at your own mailer):`);
  for (const p of placeholderPages.slice(0, 20)) console.error(`  ${p}`);
}
