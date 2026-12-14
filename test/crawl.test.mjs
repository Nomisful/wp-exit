import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { crawl, CrawlBlockedError, CrawlUnreachableError, retryAfterMs, newCheckpoint, USER_AGENT } from '../lib/crawl.mjs';

const ORIGIN = 'https://site.test';
const html = (body, head = '') => `<html><head>${head}</head><body>${body}</body></html>`;

// Fake clock + scripted fetch. `routes` maps URL -> list of responses served in order
// (the last one repeats). A response is { status, body?, headers? } or 'network'.
function harness(routes) {
  let t = 0;
  const sleeps = [];
  const requests = [];
  const served = new Map();
  return {
    requests, sleeps,
    now: () => t,
    sleep: async (ms) => { sleeps.push(ms); t += ms; },
    fetchImpl: async (url, init) => {
      requests.push({ url, at: t, init });
      const script = routes[url] ?? [{ status: 404 }];
      const i = served.get(url) ?? 0;
      served.set(url, i + 1);
      const r = script[Math.min(i, script.length - 1)];
      if (r === 'network') throw new TypeError('fetch failed');
      if (r === 'body-timeout') {
        const res = new Response(null, { status: 200, headers: { 'content-type': 'text/html' } });
        res.text = async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };
        return res;
      }
      return new Response(r.body ?? null, {
        status: r.status,
        headers: { 'content-type': 'text/html', ...(r.headers ?? {}) },
      });
    },
  };
}

const run = (h, opts) => crawl({ origin: ORIGIN, fetchImpl: h.fetchImpl, sleep: h.sleep, now: h.now, baseBackoffMs: 100, ...opts });

describe('crawl', () => {
  test('a timeout while reading the body is retried, not thrown', async () => {
    const h = harness({ [`${ORIGIN}/slow/`]: ['body-timeout', { status: 200, body: html('', '<title>Slow</title>') }] });
    const { results } = await run(h, { urls: [`${ORIGIN}/slow/`], discover: false });
    assert.equal(results[`${ORIGIN}/slow/`].status, 200);
    assert.equal(results[`${ORIGIN}/slow/`].attempts, 2);
  });

  test('snapshots HTML pages, sends the UA, never follows redirects', async () => {
    const h = harness({
      [`${ORIGIN}/a/`]: [{ status: 200, body: html('', '<title>A</title>') }],
      [`${ORIGIN}/old/`]: [{ status: 301, headers: { location: '/a/' } }],
    });
    const { results, gaps } = await run(h, { urls: [`${ORIGIN}/a/`, `${ORIGIN}/old/`], discover: false });
    assert.equal(results[`${ORIGIN}/a/`].snapshot.title, 'A');
    assert.deepEqual(results[`${ORIGIN}/old/`], { status: 301, attempts: 1, location: '/a/' });
    assert.equal(h.requests[0].init.redirect, 'manual');
    assert.equal(h.requests[0].init.headers['user-agent'], USER_AGENT);
    assert.deepEqual(gaps, []);
  });

  test('D9: at most one request per rateMs', async () => {
    const urls = [1, 2, 3].map((i) => `${ORIGIN}/p${i}/`);
    const h = harness(Object.fromEntries(urls.map((u) => [u, [{ status: 200, body: html('') }]])));
    await run(h, { urls, rateMs: 1000, discover: false });
    const gaps = h.requests.slice(1).map((r, i) => r.at - h.requests[i].at);
    assert.ok(gaps.every((g) => g >= 1000), `gaps ${gaps}`);
  });

  test('D9: retries 5xx with exponential backoff, then succeeds', async () => {
    const u = `${ORIGIN}/flaky/`;
    const h = harness({ [u]: [{ status: 503 }, { status: 502 }, { status: 200, body: html('') }] });
    const { results } = await run(h, { urls: [u], rateMs: 0, discover: false });
    assert.equal(results[u].status, 200);
    assert.equal(results[u].attempts, 3);
    assert.deepEqual(h.sleeps.filter((s) => s >= 100), [100, 200]);
  });

  test('D9: honors Retry-After on 429', async () => {
    const u = `${ORIGIN}/slow/`;
    const h = harness({ [u]: [{ status: 429, headers: { 'retry-after': '7' } }, { status: 200, body: html('') }] });
    await run(h, { urls: [u], rateMs: 0, discover: false });
    assert.ok(h.sleeps.includes(7000));
  });

  test('D9: exhausted retries and single 403s become gaps, not silent drops', async () => {
    const down = `${ORIGIN}/down/`;
    const blocked = `${ORIGIN}/blocked/`;
    const offline = `${ORIGIN}/offline/`;
    const h = harness({ [down]: [{ status: 500 }], [blocked]: [{ status: 403 }], [offline]: ['network'] });
    const { gaps, results } = await run(h, { urls: [down, blocked, offline], rateMs: 0, retries: 2, discover: false });
    assert.deepEqual(gaps.map((g) => g.url).sort(), [blocked, down, offline].sort());
    assert.equal(results[down].attempts, 3);
    assert.equal(results[blocked].attempts, 1, '403 is not retried');
    assert.match(results[offline].error, /network/);
  });

  test('404 and 410 are facts, not gaps', async () => {
    const u = `${ORIGIN}/missing/`;
    const h = harness({ [u]: [{ status: 404 }] });
    const { gaps, results } = await run(h, { urls: [u], rateMs: 0, discover: false });
    assert.deepEqual(gaps, []);
    assert.equal(results[u].status, 404);
  });

  test('D9: a run of 403/429 pauses with allowlist instructions and saves the checkpoint', async () => {
    const urls = [1, 2, 3, 4, 5, 6].map((i) => `${ORIGIN}/w${i}/`);
    const h = harness(Object.fromEntries(urls.map((u) => [u, [{ status: 403 }]])));
    const saved = [];
    await assert.rejects(
      run(h, { urls, rateMs: 0, blockThreshold: 3, discover: false, onCheckpoint: async (cp) => saved.push(structuredClone(cp)) }),
      (err) => err instanceof CrawlBlockedError && /allowlist/.test(err.message) && err.message.includes(USER_AGENT),
    );
    const last = saved.at(-1);
    assert.equal(Object.keys(last.done).length, 2, 'two URLs finished before the pause');
    assert.equal(last.queue[0], urls[2], 'the blocked URL is first in line on resume');
  });

  test('a server that stops answering pauses the crawl instead of marking everything a gap', async () => {
    const urls = [1, 2, 3, 4, 5, 6].map((i) => `${ORIGIN}/n${i}/`);
    const h = harness({ [urls[0]]: [{ status: 200, body: html('') }], ...Object.fromEntries(urls.slice(1).map((u) => [u, ['network']])) });
    const saved = [];
    await assert.rejects(
      run(h, { urls, rateMs: 0, retries: 1, unreachableThreshold: 3, discover: false, onCheckpoint: async (cp) => saved.push(structuredClone(cp)) }),
      (err) => err instanceof CrawlUnreachableError && /not answering/.test(err.message),
    );
    const last = saved.at(-1);
    assert.equal(Object.values(last.done).filter((r) => r.gap).length, 2, 'only the failures before the pause are recorded');
    assert.equal(last.queue[0], urls[3], 'the URL that tripped the pause is first in line on resume');
  });

  test('one flaky URL among good ones does not pause the crawl', async () => {
    const urls = [1, 2, 3].map((i) => `${ORIGIN}/f${i}/`);
    const h = harness({ [urls[0]]: ['network'], [urls[1]]: [{ status: 200, body: html('') }], [urls[2]]: ['network'] });
    const { gaps } = await run(h, { urls, rateMs: 0, retries: 0, unreachableThreshold: 2, discover: false });
    assert.equal(gaps.length, 2);
  });

  test('resume: skips finished URLs and retries earlier gaps first', async () => {
    const ok = `${ORIGIN}/ok/`;
    const gap = `${ORIGIN}/gap/`;
    const next = `${ORIGIN}/next/`;
    const checkpoint = newCheckpoint();
    checkpoint.done[ok] = { status: 200, attempts: 1 };
    checkpoint.done[gap] = { gap: true, status: 403, error: 'HTTP 403', attempts: 1 };
    checkpoint.queue = [next];
    const h = harness({ [gap]: [{ status: 200, body: html('') }], [next]: [{ status: 200, body: html('') }] });
    const { results, gaps } = await run(h, { urls: [ok], rateMs: 0, discover: false, checkpoint });
    assert.deepEqual(h.requests.map((r) => r.url), [gap, next]);
    assert.equal(results[gap].status, 200);
    assert.deepEqual(gaps, []);
  });

  test('discovery: same-origin pages only, skips assets and wp-admin, respects maxPages', async () => {
    const home = `${ORIGIN}/`;
    const body = html(`<a href="/about/">a</a><a href="/logo.png">img</a><a href="/wp-admin/">admin</a>
      <a href="https://other.test/x">x</a><a href="/wp-json/wp/v2">api</a><a href="/about/#top">dup</a>`);
    const h = harness({ [home]: [{ status: 200, body }], [`${ORIGIN}/about/`]: [{ status: 200, body: html('') }] });
    const { results } = await run(h, { urls: [home], rateMs: 0 });
    assert.deepEqual(Object.keys(results).sort(), [home, `${ORIGIN}/about/`]);

    const capped = await run(harness({ [home]: [{ status: 200, body }] }), { urls: [home], rateMs: 0, maxPages: 1 });
    assert.equal(capped.capped, true);
    assert.deepEqual(Object.keys(capped.results), [home]);
  });

  test('retryAfterMs parses seconds and dates, caps at 60s', () => {
    assert.equal(retryAfterMs('3', 0), 3000);
    assert.equal(retryAfterMs('9999', 0), 60_000);
    assert.equal(retryAfterMs(new Date(5000).toUTCString(), 0), 5000);
    assert.equal(retryAfterMs('soon', 0), null);
    assert.equal(retryAfterMs(null, 0), null);
  });
});
