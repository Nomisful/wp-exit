import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadMedia } from '../lib/media.mjs';

test('downloadMedia: a timeout mid-body retries; persistent failure is reported, not thrown', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wpx-media-'));
  try {
    const calls = {};
    const fetchImpl = async (url) => {
      const p = new URL(url).pathname;
      calls[p] = (calls[p] ?? 0) + 1;
      const res = new Response('img', { status: 200 });
      if (p.endsWith('slow.jpg') && calls[p] === 1 || p.endsWith('dead.jpg')) {
        res.arrayBuffer = async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };
      }
      return res;
    };
    const r = await downloadMedia({
      paths: ['/wp-content/uploads/slow.jpg', '/wp-content/uploads/dead.jpg'],
      origin: 'https://s.test', publicDir: join(dir, 'public'), oversizeDir: join(dir, 'r2'),
      fetchImpl, sleep: async () => {}, rateMs: 0,
    });
    assert.deepEqual(r.downloaded.map((d) => d.path), ['/wp-content/uploads/slow.jpg']);
    assert.equal(await readFile(join(dir, 'public/wp-content/uploads/slow.jpg'), 'utf8'), 'img');
    assert.equal(r.failed.length, 1);
    assert.match(r.failed[0].error, /timeout/);
    assert.equal(calls['/wp-content/uploads/dead.jpg'], 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('downloadMedia: reuseDir copies files an earlier run already has; only missing ones are fetched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wpx-media-'));
  try {
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(join(dir, 'old/wp-content/uploads'), { recursive: true });
    await writeFile(join(dir, 'old/wp-content/uploads/have.jpg'), 'cached');
    await writeFile(join(dir, 'old/wp-content/uploads/empty.jpg'), '');
    const fetched = [];
    const fetchImpl = async (url) => { fetched.push(new URL(url).pathname); return new Response('fresh', { status: 200 }); };
    const r = await downloadMedia({
      paths: ['/wp-content/uploads/have.jpg', '/wp-content/uploads/empty.jpg', '/wp-content/uploads/new.jpg'],
      origin: 'https://s.test', publicDir: join(dir, 'public'), oversizeDir: join(dir, 'r2'),
      reuseDir: join(dir, 'old'), fetchImpl, sleep: async () => {}, rateMs: 0,
    });
    assert.deepEqual(fetched, ['/wp-content/uploads/empty.jpg', '/wp-content/uploads/new.jpg']);
    assert.equal(await readFile(join(dir, 'public/wp-content/uploads/have.jpg'), 'utf8'), 'cached');
    assert.equal(r.downloaded.length, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('downloadMedia: concurrency runs downloads in parallel and keeps results sorted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wpx-media-'));
  try {
    let inFlight = 0, peak = 0;
    const fetchImpl = async () => {
      inFlight++; peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return new Response('x', { status: 200 });
    };
    const paths = ['d', 'c', 'b', 'a', 'e', 'f'].map((n) => `/wp-content/uploads/${n}.jpg`);
    const r = await downloadMedia({ paths, origin: 'https://s.test', publicDir: join(dir, 'p'), oversizeDir: join(dir, 'r'), fetchImpl, rateMs: 0, concurrency: 3 });
    assert.equal(peak, 3);
    assert.deepEqual(r.downloaded.map((d) => d.path), [...paths].sort());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
