// Downloads referenced media from the live site into public/, keeping the
// original /wp-content/uploads/ paths (design: media path policy).
// Files over the Cloudflare Pages per-file limit are staged for R2 (eng review D5).

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep, posix } from 'node:path';

// Cloudflare Pages limits (free plan) at the time of writing; one place to change.
export const PAGES_LIMITS = Object.freeze({ maxFiles: 20_000, maxFileBytes: 25 * 1024 * 1024 });

export function safeMediaPath(path) {
  const normalized = posix.normalize(path);
  if (!normalized.startsWith('/wp-content/uploads/') || normalized.includes('\0') || normalized !== path) {
    throw new Error(`refusing unsafe media path: ${path}`);
  }
  return normalized;
}

function inside(root, rel) {
  const target = resolve(root, `.${rel}`);
  if (!target.startsWith(resolve(root) + sep)) throw new Error(`media path escapes ${root}: ${rel}`);
  return target;
}

export async function downloadMedia({
  paths, origin, publicDir, oversizeDir,
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  rateMs = 250,
  retries = 2,
  reuseDir, // an earlier run's public/: files found there are copied, not downloaded again
  concurrency = 1, // parallel downloads; a slow host answers each request in seconds, not milliseconds
  limits = PAGES_LIMITS,
  log = () => {},
}) {
  const downloaded = [];
  const oversized = [];
  const failed = [];
  const queue = [...paths];
  const worker = async () => {
    for (let raw = queue.shift(); raw !== undefined; raw = queue.shift()) await one(raw);
  };
  const one = async (raw) => {
    let path;
    try { path = safeMediaPath(raw); } catch (e) { failed.push({ path: raw, error: e.message }); return; }
    if (reuseDir) {
      const old = await readFile(inside(reuseDir, path)).catch(() => null);
      if (old?.length && old.length <= limits.maxFileBytes) {
        const file = inside(publicDir, path);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, old);
        downloaded.push({ path, bytes: old.length, file, reused: true });
        return;
      }
    }
    if (rateMs) await sleep(rateMs);
    let res, bytes, error;
    // The body is read inside the try: a slow host can time out mid-download, and that must retry, not crash.
    for (let attempt = 1; attempt <= retries + 1; attempt++) {
      try {
        res = await fetchImpl(new URL(encodeURI(path), origin), { headers: { 'user-agent': 'wp-exit-media/0.1' }, signal: AbortSignal.timeout(60_000) });
        if (res.ok) bytes = Buffer.from(await res.arrayBuffer());
        error = undefined;
        break;
      } catch (e) {
        error = `network: ${e.message}`;
        if (attempt <= retries) await sleep(1000 * 2 ** (attempt - 1));
      }
    }
    if (error) { failed.push({ path, error }); return; }
    if (!res.ok) { failed.push({ path, error: `HTTP ${res.status}` }); return; }
    const oversize = bytes.length > limits.maxFileBytes;
    const file = inside(oversize ? oversizeDir : publicDir, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
    (oversize ? oversized : downloaded).push({ path, bytes: bytes.length, file });
    log(`${oversize ? 'OVERSIZE ' : ''}${path} (${bytes.length} bytes)`);
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  const byPath = (a, b) => a.path.localeCompare(b.path); // workers finish out of order; keep output deterministic
  return { downloaded: downloaded.sort(byPath), oversized: oversized.sort(byPath), failed: failed.sort(byPath) };
}

