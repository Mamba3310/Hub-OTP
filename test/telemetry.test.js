import test from 'node:test';
import assert from 'node:assert/strict';
import { createMeter, countFps, fmtBytes, fmtRate, fmtDuration, createFrameGate, fnv1aHex } from '../shared/telemetry.js';

test('createMeter computes a sliding-window byte rate and prunes old samples', () => {
  let now = 1000;
  const meter = createMeter({ windowMs: 4000, now: () => now });
  assert.equal(meter.rate(), 0);
  meter.push(1000, now);
  now = 2000; meter.push(1000, now);
  now = 3000; meter.push(2000, now);
  // samples span 2000ms, 4000 bytes over min(window=4000, span=2000) → 2000 B/s
  assert.equal(meter.rate(), 2000);
  assert.equal(meter.last().bytes, 2000);
  now = 9000; // all samples older than window
  assert.equal(meter.rate(), 0);
  assert.equal(meter.last(), null);
  meter.push(-5, now);
  meter.push(NaN, now);
  assert.equal(meter.rate(), 0);
});

test('countFps smooths frame timestamps', () => {
  const fps = countFps(1, 2000);
  assert.equal(fps(1000), 0);
  assert.equal(fps(1125), 8);
  assert.equal(fps(1250), 8);
  assert.equal(fps(1375), 8);
  assert.equal(fps(5000), 0); // idle gap flushes the window
  assert.equal(fps(5125), 8); // resumes cleanly
});

test('byte and rate formatters', () => {
  assert.equal(fmtBytes(0), '0 B');
  assert.equal(fmtBytes(999), '999 B');
  assert.equal(fmtBytes(1024), '1 KB');
  assert.equal(fmtBytes(1536), '1.5 KB');
  assert.equal(fmtBytes(1024 * 1024 * 2), '2 MB');
  assert.equal(fmtRate(0), '0 kbps');
  assert.equal(fmtRate(125000), '1 Mbps');
  assert.equal(fmtRate(100000), '800 kbps');
  assert.equal(fmtRate(437500), '3.5 Mbps');
});

test('duration formatter', () => {
  assert.equal(fmtDuration(0), '00:00');
  assert.equal(fmtDuration(65432), '01:05');
  assert.equal(fmtDuration(3661000), '1:01:01');
  assert.equal(fmtDuration(-5), '00:00');
});

test('createFrameGate skips identical frames but keepalives on a static screen', () => {
  let t = 0;
  const gate = createFrameGate({ keepAliveMs: 2500, now: () => t });
  assert.equal(gate.shouldSend('a', 0), true);
  t = 100; assert.equal(gate.shouldSend('a', t), false);
  t = 2499; assert.equal(gate.shouldSend('a', t), false);
  t = 2500; assert.equal(gate.shouldSend('a', t), true);
  t = 2600; assert.equal(gate.shouldSend('b', t), true);
  t = 2700; assert.equal(gate.shouldSend('b', t), false);
  gate.reset();
  assert.equal(gate.shouldSend('b', t), true);
});

test('fnv1aHex changes with content and length and is stable', () => {
  const a = Buffer.from([1, 2, 3]);
  const b = Buffer.from([1, 2, 4]);
  assert.equal(fnv1aHex(a), fnv1aHex(Buffer.from([1, 2, 3])));
  assert.notEqual(fnv1aHex(a), fnv1aHex(b));
  assert.match(fnv1aHex(a), /^[0-9a-f]{8}:3$/);
});
