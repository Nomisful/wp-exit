// SEO comparison rules for verify (eng review D6, design "verify.mjs").
//
// parity: migration time. The new page must match the WordPress snapshot.
// guard:  after handoff. Intended SEO edits are allowed; regressions are not.

// D6 transform list, applied before comparing JSON-LD top-level types.
// Printed in MIGRATION_REPORT so the freelancer can see what is expected to change.
export const JSONLD_TRANSFORM = Object.freeze({
  removed: Object.freeze(['SearchAction']), // WordPress site search is gone
  mayAdd: Object.freeze(['BreadcrumbList']), // generated at build time
});

export function pickSnapshot(seo) {
  return {
    title: seo.title ?? null,
    description: seo.description ?? null,
    canonical: seo.canonical ?? null,
    robots: seo.robots ?? null,
    jsonldTypes: [...(seo.jsonldTypes ?? [])].sort(),
  };
}

const flag = (robots, word) => new RegExp(`\\b${word}\\b`, 'i').test(robots || '');
const norm = (s) => (s ?? '').replace(/\s+/g, ' ').trim();

function absolute(url, origin) {
  if (!url) return null;
  try { return new URL(url, origin).href; } catch { return url; }
}

function expectedTypes(snapshot) {
  return (snapshot.jsonldTypes ?? []).filter((t) => !JSONLD_TRANSFORM.removed.includes(t));
}

export function compareParity(expected, actual, { productionOrigin, path }) {
  const errors = [];
  if (!expected) return ['no baseline snapshot to compare against'];

  if (norm(expected.title) !== norm(actual.title)) {
    errors.push(`title changed: ${JSON.stringify(expected.title)} -> ${JSON.stringify(actual.title)}`);
  }
  if (norm(expected.description) !== norm(actual.description)) {
    errors.push(`description changed: ${JSON.stringify(expected.description)} -> ${JSON.stringify(actual.description)}`);
  }

  const self = absolute(path, productionOrigin);
  const wantCanonical = absolute(expected.canonical, productionOrigin) ?? self;
  const gotCanonical = absolute(actual.canonical, productionOrigin);
  if (gotCanonical !== wantCanonical) errors.push(`canonical is ${gotCanonical ?? 'missing'}, expected ${wantCanonical}`);

  for (const word of ['noindex', 'nofollow']) {
    if (flag(expected.robots, word) !== flag(actual.robots, word)) {
      errors.push(`robots ${word} changed: ${JSON.stringify(expected.robots)} -> ${JSON.stringify(actual.robots)}`);
    }
  }

  const want = new Set(expectedTypes(expected));
  const got = new Set(actual.jsonldTypes ?? []);
  const missing = [...want].filter((t) => !got.has(t));
  const extra = [...got].filter((t) => !want.has(t) && !JSONLD_TRANSFORM.mayAdd.includes(t));
  if (missing.length) errors.push(`JSON-LD types missing: ${missing.join(', ')}`);
  if (extra.length) errors.push(`JSON-LD types added: ${extra.join(', ')}`);
  return errors;
}

export function checkGuard(expected, actual, { productionOrigin, path }) {
  const errors = [];
  if (!norm(actual.title)) errors.push('title is empty');
  // Only a regression if the page had a description before (many WordPress pages never did).
  if (!norm(actual.description) && norm(expected?.description)) errors.push('meta description was removed');

  const self = absolute(path, productionOrigin);
  const custom = absolute(expected?.canonical, productionOrigin);
  const got = absolute(actual.canonical, productionOrigin);
  if (got !== self && got !== custom) errors.push(`canonical is ${got ?? 'missing'}, expected ${self}`);

  if (flag(actual.robots, 'noindex') && !flag(expected?.robots, 'noindex')) errors.push('page became noindex');

  if (expected) {
    const got2 = new Set(actual.jsonldTypes ?? []);
    const missing = expectedTypes(expected).filter((t) => !got2.has(t));
    if (missing.length) errors.push(`JSON-LD types disappeared: ${missing.join(', ')}`);
  }
  return errors;
}
