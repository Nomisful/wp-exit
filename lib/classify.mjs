// Plugin classification (design: "Classification outcomes").
//
// Every plugin gets exactly one outcome. Out-of-scope aborts the run.
// Unknown plugins pause the run until the freelancer decides; decisions live
// in wp-exit.site.json and override the global map for this site only.

export const OUTCOMES = ['build-time', 'external-service', 'ai-skill', 'drop', 'out-of-scope'];
const DECISIONS = ['drop', 'manual', 'build-time', 'external-service', 'ai-skill'];

// Content types that only exist when an out-of-scope plugin was installed,
// even if the plugin list the freelancer pasted was incomplete.
const OUT_OF_SCOPE_TYPES = {
  product: 'WooCommerce products',
  shop_order: 'WooCommerce orders',
  download: 'Easy Digital Downloads',
  memberpressproduct: 'MemberPress',
  'sfwd-courses': 'LearnDash courses',
  course: 'LMS courses',
};

export function validatePluginMap(map) {
  const errors = [];
  if (map?.version !== 1 || typeof map.plugins !== 'object') return ['plugin map: expected { version: 1, plugins: {...} }'];
  for (const [slug, e] of Object.entries(map.plugins)) {
    if (!OUTCOMES.includes(e.outcome)) errors.push(`plugin map ${slug}: unknown outcome ${e.outcome}`);
    if ((e.outcome === 'drop' || e.outcome === 'out-of-scope') && !e.reason) errors.push(`plugin map ${slug}: ${e.outcome} needs a reason`);
    if (['build-time', 'external-service', 'ai-skill'].includes(e.outcome) && !e.target) errors.push(`plugin map ${slug}: ${e.outcome} needs a target`);
  }
  return errors;
}

// Parses "slug=decision[:target]" from the CLI.
export function parseDecision(spec, reason) {
  const m = /^([a-z0-9._-]+)=([a-z-]+)(?::(.+))?$/i.exec(spec.trim());
  if (!m) throw new Error(`bad decision "${spec}": use slug=drop|manual|build-time|external-service|ai-skill[:target]`);
  const [, slug, decision, target] = m;
  if (!DECISIONS.includes(decision)) throw new Error(`bad decision "${decision}" for ${slug}: use one of ${DECISIONS.join(', ')}`);
  if ((decision === 'drop' || decision === 'manual') && !reason) throw new Error(`${slug}=${decision} needs --reason`);
  if (['build-time', 'external-service', 'ai-skill'].includes(decision) && !target) {
    throw new Error(`${slug}=${decision} needs a target, e.g. ${slug}=${decision}:formspree`);
  }
  return { slug, decision: { outcome: decision, ...(target ? { target } : {}), ...(reason ? { reason } : {}) } };
}

export function classify(inventory, pluginMap, siteDecisions = { version: 1, plugins: {} }) {
  // Site Health lists plugins by display name; map entries may list theirs under `names`.
  const byName = new Map();
  for (const e of Object.values(pluginMap.plugins)) for (const n of e.names ?? []) byName.set(n.toLowerCase(), e);
  const plugins = inventory.plugins.map((p) => {
    const base = { slug: p.slug, version: p.version, status: p.status };
    const site = siteDecisions.plugins?.[p.slug];
    const found = pluginMap.plugins[p.slug] ?? (p.name ? byName.get(p.name.toLowerCase()) : undefined);
    const global = found && (({ names, ...rest }) => rest)(found);

    // Out-of-scope cannot be overridden in v1, even by a site decision.
    if (global?.outcome === 'out-of-scope') return { ...base, ...global, source: 'map' };
    if (p.status !== 'active' && p.status !== 'active-network' && p.status !== 'must-use') {
      return { ...base, outcome: 'drop', reason: `plugin is ${p.status}`, source: 'inactive' };
    }
    if (site) return { ...base, ...site, source: 'site' };
    if (global) return { ...base, ...global, source: 'map' };
    return { ...base, outcome: 'unknown', source: 'none' };
  });

  const outOfScope = plugins
    .filter((p) => p.outcome === 'out-of-scope')
    .map((p) => ({ what: `plugin ${p.slug}`, reason: p.reason }));
  const typeCounts = {};
  for (const it of inventory.items) if (OUT_OF_SCOPE_TYPES[it.type]) typeCounts[it.type] = (typeCounts[it.type] ?? 0) + 1;
  for (const [type, n] of Object.entries(typeCounts)) {
    outOfScope.push({ what: `${n} "${type}" item(s)`, reason: `${OUT_OF_SCOPE_TYPES[type]} are out of scope for v1` });
  }

  const builderPages = inventory.items
    .filter((it) => it.builder && it.status === 'publish')
    .map((it) => ({ id: it.id, path: it.path, builder: it.builder }));

  const counts = {};
  for (const p of plugins) counts[p.outcome] = (counts[p.outcome] ?? 0) + 1;

  return {
    version: 1,
    plugins,
    unknown: plugins.filter((p) => p.outcome === 'unknown').map((p) => p.slug),
    manual: plugins.filter((p) => p.outcome === 'manual').map((p) => ({ slug: p.slug, reason: p.reason })),
    outOfScope,
    builderPages,
    counts,
    status: outOfScope.length ? 'abort' : plugins.some((p) => p.outcome === 'unknown') ? 'paused' : 'ready',
  };
}
