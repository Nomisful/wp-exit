// Polite crawler for the live WordPress site (eng review D9).
//
// - One request at a time, at most one per `rateMs` (default 1 req/s).
// - Retries timeouts, network errors, 5xx and 429 with exponential backoff,
//   honoring Retry-After (capped).
// - `blockThreshold` consecutive 403/429 responses pause the crawl with a
//   CrawlBlockedError telling the freelancer to allowlist the crawler. The
//   checkpoint is saved first, so a re-run resumes where it stopped.
// - Redirects are recorded, never followed: existing WordPress redirects are
//   part of what we migrate.
// - A URL without a definitive answer (403, exhausted 429/5xx/network) is a
//   gap. Gaps block handoff; they are never dropped silently.

import { extractSeo, extractLinks } from './seo-head.mjs';

export const USER_AGENT = 'wp-exit-crawler/0.1 (+site migration; contact the site owner)';
const MAX_RETRY_AFTER_MS = 60_000;
const SKIP_EXTENSIONS = /\.(jpe?g|png|gif|webp|svg|ico|pdf|zip|mp4|mov|webm|mp3|woff2?|ttf|css|js|xml|json|txt)$/i;

export class CrawlBlockedError extends Error {
  constructor(url, status, count) {
    super(
      `Crawl paused: ${count} consecutive ${status} responses (last: ${url}).\n` +
      `The site's security plugin or host firewall is blocking the crawler.\n` +
      `Ask the site owner to allowlist this User-Agent in Wordfence (Firewall → Allowlisted URLs/User Agents)\n` +
      `or the host WAF, then re-run extract to resume from the checkpoint:\n  ${USER_AGENT}`,
    );
    this.name = 'CrawlBlockedError';
    this.url = url;
  }
}

export class CrawlUnreachableError extends Error {
  constructor(url, count) {
    super(
      `Crawl paused: the site is not answering (no response for ${count} URLs in a row, last: ${url}).\n` +
      `It may be down, overloaded, or blocking this machine's IP. Check it in a browser and the\n` +
      `host's control panel; once it is back, re-run extract (a slower --rate-ms is kinder to shared hosting).`,
    );
    this.name = 'CrawlUnreachableError';
    this.url = url;
  }
}

export function retryAfterMs(header, now) {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.min(Math.max(seconds, 0) * 1000, MAX_RETRY_AFTER_MS);
  const at = Date.parse(header);
  if (Number.isNaN(at)) return null;
  return Math.min(Math.max(at - now, 0), MAX_RETRY_AFTER_MS);
}

const isRetryable = (status) => status === 429 || status >= 500;
const isBlock = (status) => status === 403 || status === 429;

export function newCheckpoint() {
  return { version: 1, done: {}, queue: [] };
}

export async function crawl({
  urls,
  origin,
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
  rateMs = 1000,
  retries = 3,
  baseBackoffMs = 1000,
  blockThreshold = 5,
  unreachableThreshold = 3,
  timeoutMs = 15_000,
  discover = true,
  maxPages = 5000,
  checkpoint = newCheckpoint(),
  onCheckpoint = async () => {},
  // Optional: persist page HTML (generate needs it for builder pages and the
  // homepage). Returns a reference stored as result.htmlFile.
  saveHtml = null,
  log = () => {},
}) {
  const siteOrigin = new URL(origin).origin;
  const normalize = (u) => {
    const url = new URL(u, siteOrigin);
    url.hash = '';
    return url.origin === siteOrigin ? url.href : null;
  };

  // On resume, earlier gaps get another try (the crawler may be allowlisted now).
  const retryFirst = [];
  for (const [u, r] of Object.entries(checkpoint.done)) {
    if (r.gap) { delete checkpoint.done[u]; retryFirst.push(u); }
  }

  const seen = new Set(Object.keys(checkpoint.done));
  const queue = [];
  const enqueue = (u) => {
    const n = normalize(u);
    if (!n || seen.has(n) || seen.size >= maxPages) return;
    seen.add(n);
    queue.push(n);
  };
  retryFirst.forEach(enqueue);
  checkpoint.queue.forEach(enqueue);
  urls.forEach(enqueue);

  let lastRequestAt = -Infinity;
  let consecutiveBlocks = 0;
  let consecutiveUnreachable = 0;

  const politeFetch = async (url) => {
    const wait = lastRequestAt + rateMs - now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = now();
    return fetchImpl(url, {
      redirect: 'manual',
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  };

  const saveCheckpoint = async () => {
    checkpoint.queue = [...queue];
    await onCheckpoint(checkpoint);
  };

  while (queue.length) {
    const url = queue[0];
    let result;
    for (let attempt = 1; ; attempt++) {
      let res, html;
      try {
        res = await politeFetch(url);
        // Read the body here: the timeout also covers it, and an abort mid-body must retry like any network error.
        if (res.status >= 200 && res.status < 300 && /html/i.test(res.headers.get('content-type') || '')) html = await res.text();
      } catch (err) {
        if (attempt > retries) { result = { gap: true, error: `network: ${err.name}: ${err.message}`, attempts: attempt }; break; }
        await sleep(baseBackoffMs * 2 ** (attempt - 1));
        continue;
      }

      if (isBlock(res.status)) consecutiveBlocks++;
      else consecutiveBlocks = 0;
      if (consecutiveBlocks >= blockThreshold) {
        await saveCheckpoint();
        throw new CrawlBlockedError(url, res.status, consecutiveBlocks);
      }

      if (isRetryable(res.status) && attempt <= retries) {
        const hinted = retryAfterMs(res.headers.get('retry-after'), now());
        await sleep(hinted ?? baseBackoffMs * 2 ** (attempt - 1));
        continue;
      }

      if (res.status === 403 || isRetryable(res.status)) {
        result = { gap: true, status: res.status, error: `HTTP ${res.status}`, attempts: attempt };
        break;
      }

      result = { status: res.status, attempts: attempt };
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (location) {
          const abs = new URL(location, url);
          result.location = abs.origin === siteOrigin ? abs.pathname + abs.search : abs.href;
        }
      } else if (html !== undefined) {
        result.snapshot = extractSeo(html);
        if (saveHtml) result.htmlFile = await saveHtml(url, html);
        if (discover) {
          for (const link of extractLinks(html, url)) {
            const path = new URL(link).pathname;
            if (!SKIP_EXTENSIONS.test(path) && !path.startsWith('/wp-admin') && !path.startsWith('/wp-json')) enqueue(link);
          }
        }
      }
      break;
    }

    // A server that stops answering entirely gets the same treatment as a firewall: pause, don't gap everything.
    if (result.gap && !result.status) {
      if (++consecutiveUnreachable >= unreachableThreshold) {
        await saveCheckpoint();
        throw new CrawlUnreachableError(url, consecutiveUnreachable);
      }
    } else {
      consecutiveUnreachable = 0;
    }

    queue.shift();
    checkpoint.done[url] = result;
    log(`${result.gap ? 'GAP ' : ''}${result.status ?? '---'} ${url}`);
    await saveCheckpoint();
  }

  const results = checkpoint.done;
  return {
    results,
    gaps: Object.entries(results).filter(([, r]) => r.gap).map(([u, r]) => ({ url: u, error: r.error })),
    capped: seen.size >= maxPages,
  };
}
