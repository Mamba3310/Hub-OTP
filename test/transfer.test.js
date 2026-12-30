import test from 'node:test';
import assert from 'node:assert/strict';
import { pullChunk, decodeB64, pullTooLarge, PULL_CHUNK } from '../shared/transfer.js';

test('pullChunk slices by offset and reports continuation', () => {
  const buf = Buffer.from('abcdefghij');
  const first = pullChunk(buf, 0, 4);
  assert.deepEqual({ offset: first.offset, nextOffset: first.nextOffset, more: first.more, chunkBytes: first.chunkBytes, total: first.total }, { offset: 0, nextOffset: 4, more: true, chunkBytes: 4, total: 10 });
  assert.equal(Buffer.from(first.dataB64, 'base64').toString(), 'abcd');
  const second = pullChunk(buf, 4, 4);
  assert.equal(Buffer.from(second.dataB64, 'base64').toString(), 'efgh');
  const last = pullChunk(buf, 8, 4);
  assert.equal(last.more, false);
  assert.equal(last.nextOffset, 10);
  assert.equal(Buffer.from(last.dataB64, 'base64').toString(), 'ij');
});

test('pullChunk handles empty files, out-of-range offsets and defaults', () => {
  const empty = pullChunk(Buffer.alloc(0), 0, 10);
  assert.equal(empty.more, false);
  assert.equal(empty.chunkBytes, 0);
  const past = pullChunk(Buffer.from('abc'), 50, 10);
  assert.equal(past.offset, 3);
  assert.equal(past.chunkBytes, 0);
  assert.equal(past.more, false);
  const big = Buffer.alloc(PULL_CHUNK + 5, 7);
  const d = pullChunk(big);
  assert.equal(d.chunkBytes, PULL_CHUNK);
  assert.equal(d.more, true);
});

test('chunked reassembly reconstructs the original bytes', () => {
  const src = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));
  const parts = [];
  let offset = 0;
  let guard = 0;
  while (guard++ < 100) {
    const c = pullChunk(src, offset, 777);
    parts.push(decodeB64(c.dataB64));
    if (!c.more) break;
    offset = c.nextOffset;
  }
  const out = Buffer.concat(parts.map((p) => Buffer.from(p)));
  assert.deepEqual(out, src);
});

test('pullTooLarge enforces the configured cap', () => {
  assert.equal(pullTooLarge(10, 5), true);
  assert.equal(pullTooLarge(5, 5), false);
  assert.equal(pullTooLarge(5, 0), false);
  assert.equal(pullTooLarge(5, undefined), false);
});
