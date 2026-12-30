import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeMac, buildWolPacket } from '../shared/net.js';

test('normalizeMac accepts common formats and rejects garbage', () => {
  assert.equal(normalizeMac('00:1A:2B:3C:4D:5E'), '00:1a:2b:3c:4d:5e');
  assert.equal(normalizeMac('00-1a-2b-3c-4d-5e'), '00:1a:2b:3c:4d:5e');
  assert.equal(normalizeMac('001a2b3c4d5e'), '00:1a:2b:3c:4d:5e');
  assert.equal(normalizeMac('00:1a:2b'), null);
  assert.equal(normalizeMac(null), null);
  assert.equal(normalizeMac('zz:zz:zz:zz:zz:zz'), null);
});

test('buildWolPacket produces the 102-byte magic packet', () => {
  const packet = buildWolPacket('00-1A-2B-3C-4D-5E');
  assert.equal(packet.length, 102);
  assert.deepEqual(Array.from(packet.subarray(0, 6)), [255, 255, 255, 255, 255, 255]);
  const mac = [0x00, 0x1a, 0x2b, 0x3c, 0x4d, 0x5e];
  for (let i = 0; i < 16; i++) {
    assert.deepEqual(Array.from(packet.subarray(6 + i * 6, 12 + i * 6)), mac);
  }
  assert.equal(buildWolPacket('nope'), null);
});
