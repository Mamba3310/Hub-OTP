import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeQR, drawQRCanvas, qrCapacity } from '../public/qr.js';

test('encodeQR builds a valid-looking QR matrix with finder patterns and timing rows', () => {
  const qr = encodeQR('https://example.com/liveface/?stage=1');
  assert.ok(qr.version >= 1 && qr.version <= 40);
  assert.equal(qr.size, qr.version * 4 + 17);
  assert.equal(qr.modules.length, qr.size);
  for (const row of qr.modules) assert.equal(row.length, qr.size);
  // Finder centres at 3,3 / size-4,3 / 3,size-4: 1:3:1 pattern rings
  const finder = (cx, cy) => {
    assert.equal(qr.modules[cy][cx], true, 'finder centre dark');
    assert.equal(qr.modules[cy][cx - 1], true, 'finder centre 3x3 dark');
    assert.equal(qr.modules[cy][cx - 2], false, 'finder inner ring light');
    assert.equal(qr.modules[cy][cx - 3], true, 'finder outer ring dark');
    assert.equal(qr.modules[cy][cx - 4 >= 0 ? cx - 4 : cx + 4], false, 'finder separator light');
  };
  finder(3, 3);
  finder(qr.size - 4, 3);
  finder(3, qr.size - 4);
  for (let i = 8; i < qr.size - 8; i++) {
    assert.equal(qr.modules[6][i], i % 2 === 0, 'timing row alternates');
    assert.equal(qr.modules[i][6], i % 2 === 0, 'timing column alternates');
  }
});

test('encodeQR is deterministic, picks a bigger version for longer text and rejects oversize text', () => {
  const a = encodeQR('hello liveface');
  const b = encodeQR('hello liveface');
  assert.deepEqual(a.modules, b.modules);
  assert.equal(a.version, 1);
  assert.equal(a.size, 21);
  const longer = encodeQR('x'.repeat(120));
  assert.ok(longer.version > a.version);
  assert.ok(longer.size > a.size);
  assert.equal(qrCapacity(0), 0);
  assert.equal(qrCapacity(1), 16);
  assert.ok(qrCapacity(10) > qrCapacity(5));
  assert.throws(() => encodeQR('y'.repeat(4000)), /too long/);
});

test('format information is mirrored identically in both copies', () => {
  const qr = encodeQR('liveface');
  const size = qr.size;
  const m = qr.modules;
  const bitsA = [];
  for (let i = 0; i <= 5; i++) bitsA.push(m[i][8]);
  bitsA.push(m[7][8]);
  bitsA.push(m[8][8]);
  bitsA.push(m[8][7]);
  for (let i = 9; i < 15; i++) bitsA.push(m[8][14 - i]);
  const bitsB = [];
  for (let i = 0; i < 8; i++) bitsB.push(m[8][size - 1 - i]);
  for (let i = 8; i < 15; i++) bitsB.push(m[size - 15 + i][8]);
  assert.deepEqual(bitsA, bitsB, 'both format copies agree');
  assert.equal(m[size - 8][8], true, 'dark module set');
});

test('drawQRCanvas draws a quiet zone and dark modules onto a canvas', () => {
  const calls = [];
  const ctx = {
    fillStyle: '', fillRect(x, y, w, h) { calls.push({ x, y, w, h, fill: this.fillStyle }); },
  };
  const canvas = { width: 240, height: 240, getContext: () => ctx };
  const qr = drawQRCanvas(canvas, 'http://hub/liveface/?stage=1');
  assert.equal(canvas.width, canvas.height);
  assert.equal(calls[0].fill, '#ffffff', 'white background with quiet zone first');
  const dark = calls.filter((c) => c.fill === '#0b0e13');
  const moduleCount = qr.modules.flat().filter(Boolean).length;
  assert.equal(dark.length, moduleCount);
  const cell = canvas.width / (qr.size + 8);
  assert.equal(calls[0].x, 0);
  assert.ok(calls[0].w === canvas.width && calls[0].h === canvas.height);
  assert.ok(dark.every((c) => c.x >= cell * 4 && c.y >= cell * 4), 'quiet zone keeps modules off the edge');
});
