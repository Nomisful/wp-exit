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
