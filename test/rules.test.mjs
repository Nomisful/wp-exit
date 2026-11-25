import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRedirects, serializeRedirects, patternKind, matchGonePattern,
  validateEdgeRules, matchEdge, buildRoutes, findRouteOverlaps,
  validateBaseline, checkBaselineTransition, checkRuleBacking, applyRedirect,
  MOVED, GONE, OK,
} from '../lib/rules.mjs';

const edge = {
  gone: ['/wp-admin/*', '/xmlrpc.php', '/*/feed/'],
  query: [
    { param: 'p', values: { 12: '/about/', 13: null } },
    { param: 'page_id', values: { 7: '/contact/' } },
    { param: 's', target: '/' },
  ],
};

describe('_redirects', () => {
  test('parses rules, skips comments and blanks, defaults status to 302 like Cloudflare', () => {
    const rules = parseRedirects('# c\n\n/old/ /new/ 301\n/a /b\n');
    assert.deepEqual(rules.map(({ from, to, status }) => ({ from, to, status })), [
      { from: '/old/', to: '/new/', status: 301 },
      { from: '/a', to: '/b', status: 302 },
    ]);
  });

  test('rejects malformed lines with the line number', () => {
    assert.throws(() => parseRedirects('/ok /fine 301\n/only-one\n'), /line 2/);
    assert.throws(() => parseRedirects('/a /b nope'), /status is not a number/);
  });

  test('round-trips through serialize', () => {
    const rules = [{ from: '/old/', to: '/new/', status: 301 }];
    const out = parseRedirects(serializeRedirects(rules));
    assert.equal(out[0].to, '/new/');
    assert.equal(out[0].status, 301);
  });

  test('serialize refuses a source without a leading slash', () => {
    assert.throws(() => serializeRedirects([{ from: 'old', to: '/new/' }]), /must be a path/);
  });
});

describe('gone patterns (D11)', () => {
  test('classifies exact, prefix and segment patterns', () => {
    assert.equal(patternKind('/xmlrpc.php'), 'exact');
    assert.equal(patternKind('/wp-admin/*'), 'prefix');
    assert.equal(patternKind('/*/feed/'), 'segment');
    assert.throws(() => patternKind('/wp-*'), /whole path segment/);
    assert.throws(() => patternKind('wp-admin'), /must be a path/);
  });

  test('exact ignores the trailing slash', () => {
    assert.ok(matchGonePattern('/xmlrpc.php', '/xmlrpc.php/'));
    assert.ok(!matchGonePattern('/xmlrpc.php', '/xmlrpc.php/x'));
  });

  test('prefix matches the base and everything below, not siblings', () => {
    for (const p of ['/wp-admin', '/wp-admin/', '/wp-admin/x', '/wp-admin/a/b.php']) {
      assert.ok(matchGonePattern('/wp-admin/*', p), p);
    }
    assert.ok(!matchGonePattern('/wp-admin/*', '/wp-admins'));
  });

  test('segment * matches exactly one non-empty segment', () => {
    assert.ok(matchGonePattern('/*/feed/', '/hello-world/feed/'));
    assert.ok(matchGonePattern('/*/feed/', '/hello-world/feed'));
    assert.ok(!matchGonePattern('/*/feed/', '/feed/'));
    assert.ok(!matchGonePattern('/*/feed/', '/2024/01/post/feed/'));
  });
});

describe('edge rules', () => {
  test('valid rules have no errors', () => {
    assert.deepEqual(validateEdgeRules(edge), []);
  });

  test('reports each problem', () => {
    const errors = validateEdgeRules({
      gone: ['no-slash'],
      query: [{ param: 'p' }, { param: 's', target: 'x' }, { param: 'p', values: { 1: 'bad' } }],
    });
    assert.equal(errors.length, 4);
  });

  test('query rules apply on "/" only, with values, null (410) and fixed targets', () => {
    assert.deepEqual(matchEdge('/?p=12', edge), { status: MOVED, location: '/about/' });
    assert.deepEqual(matchEdge('/?p=13', edge), { status: GONE });
    assert.deepEqual(matchEdge('/?page_id=7', edge), { status: MOVED, location: '/contact/' });
    assert.deepEqual(matchEdge('/?s=shoes', edge), { status: MOVED, location: '/' });
    assert.equal(matchEdge('/?p=999', edge), null, 'unknown id passes through');
    assert.equal(matchEdge('/blog/?p=12', edge), null, 'query rules only on /');
  });

  test('gone paths return 410, everything else passes through', () => {
    assert.deepEqual(matchEdge('/wp-admin/options.php', edge), { status: GONE });
    assert.deepEqual(matchEdge('/xmlrpc.php', edge), { status: GONE });
    assert.deepEqual(matchEdge('/post/feed/', edge), { status: GONE });
    assert.equal(matchEdge('/about/', edge), null);
    assert.equal(matchEdge('/', edge), null);
  });

  test('query rules win over gone rules', () => {
    const rules = { gone: ['/'], query: [{ param: 's', target: '/search-gone/' }] };
    assert.equal(matchEdge('/?s=x', rules).status, MOVED);
    assert.equal(matchEdge('/', rules).status, GONE);
  });
});

describe('_routes.json (D4)', () => {
  test('routes "/" for query rules, exact paths with both slash forms, prefixes with base', () => {
    const { routes } = buildRoutes({ gone: ['/wp-admin/*', '/xmlrpc.php'], query: [{ param: 's', target: '/' }] });
    assert.deepEqual(routes.include, ['/', '/wp-admin', '/wp-admin/*', '/xmlrpc.php', '/xmlrpc.php/']);
    assert.deepEqual(routes.exclude, []);
  });

  test('segment patterns expand against known paths and warn', () => {
    const { routes, warnings } = buildRoutes(
      { gone: ['/*/feed/'], query: [] },
      { knownPaths: ['/a/feed/', '/b/feed/', '/a/'] },
    );
    assert.deepEqual(routes.include, ['/a/feed/', '/b/feed/']);
    assert.match(warnings[0], /expanded to 2/);
    assert.match(buildRoutes({ gone: ['/*/feed/'], query: [] }).warnings[0], /matched no known paths/);
  });

  test('fails past the Cloudflare rule limit', () => {
    const gone = Array.from({ length: 60 }, (_, i) => `/gone-${i}`);
    assert.throws(() => buildRoutes({ gone, query: [] }), /Cloudflare allows 100/);
  });

  test('finds _redirects sources the Function would swallow', () => {
    const { routes } = buildRoutes(edge);
    const overlaps = findRouteOverlaps([
      { from: '/wp-admin/old', to: '/', status: 301 },
      { from: '/about-us/', to: '/about/', status: 301 },
      { from: '/', to: '/home/', status: 301 },
    ], routes);
    assert.deepEqual(overlaps, ['/wp-admin/old', '/']);
  });
});

const baseline = () => ({
  version: 1,
  productionOrigin: 'https://example.com',
  entries: [
    { path: '/about/', outcome: OK, snapshot: { title: 'About' }, history: [] },
    { path: '/team/', outcome: OK, history: [] },
    { path: '/old-about/', outcome: MOVED, target: '/about/', history: [] },
    { path: '/?p=12', outcome: MOVED, target: '/about/', history: [] },
  ],
});

describe('baseline', () => {
  test('valid baseline has no errors; bad entries are reported', () => {
    assert.deepEqual(validateBaseline(baseline()), []);
    const bad = { version: 1, entries: [
      { path: '/a', outcome: 301, history: [] },
      { path: '/a', outcome: 200, target: '/x', history: [] },
      { path: 'b', outcome: 404 },
    ] };
    assert.equal(validateBaseline(bad).length, 6);
  });

  test('D3: removal, disallowed transitions and missing history are rejected', () => {
    const base = baseline();
    const removed = baseline();
    removed.entries.pop();
    assert.match(checkBaselineTransition(base, removed)[0], /removed/);

    const noHistory = baseline();
    noHistory.entries[0].outcome = GONE;
    assert.match(checkBaselineTransition(base, noHistory)[0], /without a new history record/);

    const revived = baseline();
    revived.entries[2] = { ...revived.entries[2], outcome: OK, target: undefined,
      history: [{ from: MOVED, to: OK }] };
    assert.match(checkBaselineTransition(base, revived)[0], /301 -> 200 is not allowed/);
  });

  test('D3: new entries and recorded transitions pass', () => {
    const base = baseline();
    const head = baseline();
    head.entries.push({ path: '/new/', outcome: OK, history: [] });
    head.entries[1].outcome = MOVED;
    head.entries[1].target = '/about/';
    head.entries[1].history.push({ from: OK, to: MOVED });
    assert.deepEqual(checkBaselineTransition(base, head), []);
  });

  test('rule backing: 301 target, 410 gone match, query entries', () => {
    const redirects = [{ from: '/old-about', to: '/about/', status: 301 }];
    assert.deepEqual(checkRuleBacking(baseline(), redirects, edge), []);

    const wrongTarget = [{ from: '/old-about/', to: '/team/', status: 301 }];
    assert.match(checkRuleBacking(baseline(), wrongTarget, edge)[0], /points to \/team\//);
    assert.match(checkRuleBacking(baseline(), [], edge)[0], /no _redirects rule/);
    assert.match(checkRuleBacking(baseline(), [{ ...redirects[0], status: 302 }], edge)[0], /302/);

    const b = baseline();
    b.entries.push({ path: '/gone-page/', outcome: GONE, history: [] });
    assert.match(checkRuleBacking(b, redirects, edge)[0], /not matched by gone/);
  });
});

describe('applyRedirect (D8)', () => {
  const state = () => ({
    redirects: [{ from: '/old-about/', to: '/about/', status: MOVED }],
    edge: structuredClone(edge),
    baseline: baseline(),
  });
  const move = (s, from, to) => applyRedirect(s, { from, to, reason: 'rename', date: '2026-09-30' });

  test('rename flattens existing chains, query rules and baseline 301s', () => {
    const next = move(state(), '/about/', '/team/');
    assert.deepEqual(next.redirects.map((r) => `${r.from}>${r.to}`), ['/old-about/>/team/', '/about/>/team/']);
    assert.equal(next.edge.query[0].values[12], '/team/');
    const byPath = Object.fromEntries(next.baseline.entries.map((e) => [e.path, e]));
    assert.equal(byPath['/about/'].outcome, MOVED);
    assert.equal(byPath['/about/'].target, '/team/');
    assert.equal(byPath['/old-about/'].target, '/team/');
    assert.equal(byPath['/?p=12'].target, '/team/');
    assert.equal(byPath['/old-about/'].history.at(-1).reason, 'rename');
  });

  test('result passes the D3 transition check and rule backing', () => {
    const before = state();
    const after = move(before, '/about/', '/team/');
    assert.deepEqual(checkBaselineTransition(before.baseline, after.baseline), []);
    assert.deepEqual(checkRuleBacking(after.baseline, after.redirects, after.edge), []);
  });

  test('removal to 410 cascades to everything that pointed at the page', () => {
    const before = state();
    const after = move(before, '/about/', null);
    assert.deepEqual(after.redirects, []);
    assert.ok(after.edge.gone.includes('/about/'));
    assert.ok(after.edge.gone.includes('/old-about/'));
    assert.equal(after.edge.query[0].values[12], null);
    for (const p of ['/about/', '/old-about/', '/?p=12']) {
      assert.equal(after.baseline.entries.find((e) => e.path === p).outcome, GONE, p);
    }
    assert.deepEqual(checkBaselineTransition(before.baseline, after.baseline), []);
    assert.deepEqual(checkRuleBacking(after.baseline, after.redirects, after.edge), []);
  });

  test('targets that are already redirected resolve to their final page', () => {
    const s = state();
    s.redirects.push({ from: '/team/', to: '/people/', status: MOVED });
    const next = move(s, '/about/', '/team/');
    assert.equal(next.redirects.find((r) => r.from === '/about/').to, '/people/');
  });

  test('refuses self-redirects, loops and missing reasons', () => {
    assert.throws(() => move(state(), '/about/', '/about'), /itself/);
    assert.throws(() => move(state(), '/about/', '/old-about/'), /loop/);
    assert.throws(() => applyRedirect(state(), { from: '/a/', to: '/b/' }), /reason/);
  });

  test('never mutates the input state', () => {
    const s = state();
    const snapshot = structuredClone(s);
    move(s, '/about/', '/team/');
    assert.deepEqual(s, snapshot);
  });

  test('a page missing from the baseline is added with history', () => {
    const next = move(state(), '/brand-new/', '/team/');
    const e = next.baseline.entries.find((x) => x.path === '/brand-new/');
    assert.equal(e.outcome, MOVED);
    assert.equal(e.history.length, 1);
  });
});
