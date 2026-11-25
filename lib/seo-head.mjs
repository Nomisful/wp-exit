// Reads the SEO-relevant parts of a rendered page. Used by extract (to build
// the baseline snapshot from the live WordPress site) and by verify (to read
// the new site), so both sides are measured the same way.

import { parse } from 'node-html-parser';

const attr = (el, name) => el?.getAttribute(name)?.trim() || null;

// Eng review D6: parity compares top-level types only — each @graph node's
// @type plus the @type of standalone blocks.
export function topLevelTypes(blocks) {
  const types = new Set();
  const add = (t) => asList(t).forEach((x) => typeof x === 'string' && types.add(x));
  for (const block of blocks) {
    for (const node of asList(block)) {
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node['@graph'])) node['@graph'].forEach((n) => add(n?.['@type']));
      else add(node['@type']);
    }
  }
  return [...types].sort();
}

function asList(v) {
  return v === undefined || v === null ? [] : Array.isArray(v) ? v : [v];
}

export function extractSeo(html) {
  const root = parse(html, { blockTextElements: { script: true, style: false } });
  const meta = (selector) => attr(root.querySelector(selector), 'content');

  const jsonld = [];
  const invalidJsonld = [];
  for (const s of root.querySelectorAll('script[type="application/ld+json"]')) {
    const raw = s.rawText.trim();
    if (!raw) continue;
    try {
      jsonld.push(JSON.parse(raw));
    } catch {
      invalidJsonld.push(raw.slice(0, 200));
    }
  }

  return {
    title: root.querySelector('title')?.text.trim() || null,
    description: meta('meta[name="description"]'),
    canonical: attr(root.querySelector('link[rel="canonical"]'), 'href'),
    robots: meta('meta[name="robots"]'),
    og: {
      title: meta('meta[property="og:title"]'),
      description: meta('meta[property="og:description"]'),
      image: meta('meta[property="og:image"]'),
      type: meta('meta[property="og:type"]'),
      url: meta('meta[property="og:url"]'),
    },
    jsonld,
    jsonldTypes: topLevelTypes(jsonld),
    invalidJsonld,
  };
}

// Same-origin links on a page, absolute, without #fragments.
export function extractLinks(html, pageUrl) {
  const root = parse(html);
  const origin = new URL(pageUrl).origin;
  const out = new Set();
  for (const a of root.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href');
    if (!href || href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('javascript:')) continue;
    try {
      const u = new URL(href, pageUrl);
      if (u.origin !== origin) continue;
      u.hash = '';
      out.add(u.href);
    } catch { /* ignore malformed hrefs */ }
  }
  return [...out];
}
