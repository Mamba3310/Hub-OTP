import test from 'node:test';
import assert from 'node:assert/strict';
import { DUO_DEFAULTS, normalizeDuo, lockKeyFor, pickSecondFace, orderFaces, assignFaces } from '../public/duo.js';

test('normalizeDuo keeps booleans/ids and clamps garbage', () => {
  assert.deepEqual(normalizeDuo(null), DUO_DEFAULTS);
  assert.deepEqual(normalizeDuo({ enabled: true, faceId: 'preset5' }), { enabled: true, faceId: 'preset5' });
  assert.deepEqual(normalizeDuo({ enabled: 'yes', faceId: 7 }), DUO_DEFAULTS);
  assert.equal(normalizeDuo({ faceId: 'x'.repeat(80) }).faceId.length, 48);
});

test('lock keys keep the second face fit separate from the primary', () => {
  assert.equal(lockKeyFor('first', 'preset1'), 'preset1');
  assert.equal(lockKeyFor('primary', ''), 'default');
  assert.equal(lockKeyFor('second', 'preset1'), '2:preset1');
  assert.equal(lockKeyFor('second', ''), '2:default');
});

test('pickSecondFace prefers a valid distinct face and falls back to another slot', () => {
  const slots = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.equal(pickSecondFace(slots, 'a', 'c'), 'c');
  assert.equal(pickSecondFace(slots, 'a', 'a'), 'b', 'never reuses the primary face');
  assert.equal(pickSecondFace(slots, 'a', 'missing'), 'b');
  assert.equal(pickSecondFace([{ id: 'only' }], 'only', ''), 'only');
  assert.equal(pickSecondFace([], 'a', ''), '');
  assert.equal(pickSecondFace(null, 'a', ''), '');
});

test('orderFaces sorts detections left to right and drops incomplete landmark sets', () => {
  const mk = (x) => Array.from({ length: 400 }, () => ({ x, y: 0.5 }));
  const left = mk(0.2), right = mk(0.8), bad = mk(0.5).slice(0, 10);
  const ordered = orderFaces([right, bad, left]);
  assert.equal(ordered.length, 2);
  assert.equal(ordered[0][0].x, 0.2);
  assert.equal(ordered[1][0].x, 0.8);
  assert.deepEqual(orderFaces(null), []);
});

test('assignFaces keeps identities across crossings and single-face frames', () => {
  const mk = (x) => Array.from({ length: 400 }, () => ({ x, y: 0.5 }));
  const a = mk(0.2), b = mk(0.8);
  // two faces, order matches previous
  let r = assignFaces([a, b], mk(0.19), mk(0.81), true);
  assert.equal(r.first[0].x, 0.2);
  assert.equal(r.second[0].x, 0.8);
  // crossed positions: identity follows the previous centres, not left/right
  r = assignFaces([a, b], mk(0.7), mk(0.3), true);
  assert.equal(r.first[0].x, 0.8, 'primary follows previous primary');
  assert.equal(r.second[0].x, 0.2, 'secondary follows previous secondary');
  // single visible face closer to the second person stays on the secondary slot
  r = assignFaces([mk(0.75)], mk(0.2), mk(0.8), true);
  assert.equal(r.first, null);
  assert.equal(r.second[0].x, 0.75);
  // single-face mode ignores duo assignment
  r = assignFaces([a, b], mk(0.2), mk(0.8), false);
  assert.equal(r.first[0].x, 0.2);
  assert.equal(r.second, null);
});
