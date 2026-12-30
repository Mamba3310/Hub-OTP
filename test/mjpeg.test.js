import test from 'node:test';
import assert from 'node:assert/strict';
import { createJpegSplitter, jpegDimensions } from '../agent/mjpeg.js';

const jpeg = (body) => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from(body), Buffer.from([0xff, 0xd9])]);

test('splitter reassembles frames even when chunks split SOI/EOI markers', () => {
  const frames = [];
  const splitter = createJpegSplitter((f) => frames.push(f));
  const a = jpeg([1, 2, 3, 4]);
  const b = jpeg([5, 6, 7]);
  const all = Buffer.concat([Buffer.from([0x00, 0x11]), a, b]);
  // Drip-feed byte by byte.
  for (let i = 0; i < all.length; i++) splitter.push(all.subarray(i, i + 1));
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0], a);
  assert.deepEqual(frames[1], b);
});

test('jpegDimensions reads SOF0 height/width', () => {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
  const dim = jpegDimensions(Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([0xff, 0xd9])]));
  assert.deepEqual(dim, { width: 0x0320, height: 0x0258 });
  assert.deepEqual(jpegDimensions(Buffer.from([1, 2, 3])), { width: 0, height: 0 });
});
