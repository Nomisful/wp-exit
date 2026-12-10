// Parsers for the other extract inputs: plugin list, Redirection plugin CSV,
// Search Console export and XML sitemaps.

import { XMLParser } from 'fast-xml-parser';

// Minimal RFC 4180 CSV: quoted fields, "" escapes, commas and newlines in quotes.
export function parseCsv(textInput) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const s = textInput.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (quoted) throw new Error('CSV ends inside a quoted field');
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((f) => f.trim() !== ''));
}

function withHeader(rows) {
  const [header, ...body] = rows;
  const names = (header || []).map((h) => h.trim().toLowerCase());
  return body.map((r) => Object.fromEntries(names.map((n, i) => [n, (r[i] ?? '').trim()])));
}

// Accepts `wp plugin list --format=json` output, or one plugin slug per line
// (optionally followed by a version), for freelancers without SSH access.
export function parsePluginList(input) {
  const trimmed = input.trim();
  if (trimmed.startsWith('[')) {
    return JSON.parse(trimmed).map((p) => ({
      slug: String(p.name ?? p.slug ?? '').trim(),
      status: String(p.status ?? 'active').trim(),
      version: String(p.version ?? '').trim(),
    })).filter((p) => p.slug);
  }
  if (/^###\s*wp-plugins-(active|inactive)\b/m.test(trimmed)) return parseSiteHealth(trimmed);
  return trimmed.split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => {
      const [slug, version = ''] = l.split(/\s+/);
      return { slug, status: 'active', version };
    });
}

export const slugify = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

// Tools → Site Health → Info → "Copy site info to clipboard". Lists plugins by
// display name ("Name: version: 1.2, author: …"), so slugs are derived from the
// name and the plugin map also matches entries by `names`.
function parseSiteHealth(text) {
  const plugins = [];
  let status = null;
  for (const raw of text.split(/\r?\n/)) {
    const section = /^###\s*wp-(plugins-active|plugins-inactive|mu-plugins)\b/.exec(raw.trim());
    if (raw.trim().startsWith('###')) {
      status = section ? { 'plugins-active': 'active', 'plugins-inactive': 'inactive', 'mu-plugins': 'must-use' }[section[1]] : null;
      continue;
    }
    if (!status) continue;
    const m = /^\s*(.+?):\s.*?\bversion:\s*([^,\s]+)/.exec(raw);
    if (m) plugins.push({ slug: slugify(m[1]), name: m[1].trim(), status, version: m[2] });
  }
  return plugins;
}

// Redirection plugin export (Tools → Redirection → Import/Export → CSV).
// Column names vary by version; we look them up by header name.
export function parseRedirectionCsv(input) {
  const records = withHeader(parseCsv(input));
  return records
    .map((r) => ({
      source: r.source || r['source url'] || r.url || '',
      target: r.target || r['target url'] || r.action_data || '',
      code: Number(r.code || r['http code'] || r.action_code || 301),
      regex: ['1', 'true', 'yes'].includes((r.regex || '').toLowerCase()),
      enabled: !['disabled', '0', 'false'].includes((r.status || r.enabled || 'enabled').toLowerCase()),
    }))
    .filter((r) => r.source);
}

// Search Console "Pages" export: the URL column is named "Top pages" or "Page".
export function parseGscCsv(input) {
  const rows = parseCsv(input);
  if (!rows.length) return [];
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = header.findIndex((h) => /page|url/.test(h));
  if (col === -1) throw new Error('Search Console CSV: no "Page" or "URL" column');
  return rows.slice(1).map((r) => (r[col] ?? '').trim()).filter((u) => /^https?:\/\//.test(u));
}

export function parseSitemap(xml) {
  const doc = new XMLParser({ ignoreAttributes: true, parseTagValue: false }).parse(xml);
  const list = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
  return {
    urls: list(doc?.urlset?.url).map((u) => String(u.loc ?? '').trim()).filter(Boolean),
    sitemaps: list(doc?.sitemapindex?.sitemap).map((s) => String(s.loc ?? '').trim()).filter(Boolean),
  };
}

// Common WordPress sitemap locations (core, Yoast, RankMath, legacy plugins).
export const SITEMAP_CANDIDATES = ['/wp-sitemap.xml', '/sitemap_index.xml', '/sitemap.xml'];
