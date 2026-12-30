import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_IDENTITIES, LOOK_NAME_MAX, cleanLookName, uniqueLookName, captureLook, normalizeIdentity, makeIdentity,
  addIdentity, removeIdentity, renameIdentity, updateIdentity, findIdentity, identityPatch, describeIdentity,
} from '../public/identities.js';
import { LOCK_DEFAULTS } from '../public/faceswap.js';

function sampleState() {
  return {
    selectedFaceId: 'preset7',
    faceLocks: { preset7: { mode: 'edit', dx: 0.1, dy: -0.05, scale: 1.2, stretch: 1.1, rot: 6, flip: true } },
    voice: { enabled: true, selected: 'us-f-valley', settings: { pitch: 4.5, formant: 1.18, gain: 1.1 } },
    bg: 'sunset', blur: 0.3,
    ambience: { enabled: true, sound: 'rain', volume: 0.5 },
    mirror: false,
    swap: { strength: 0.8, feather: 20, texture: 0.5, colorMatch: 0.7, smoothing: 0.4, expand: 1.03 },
    fallback: 'hold',
  };
}

test('captureLook snapshots the lock for the selected face and sane defaults when empty', () => {
  const look = captureLook(sampleState());
  assert.equal(look.faceId, 'preset7');
  assert.equal(look.lock.mode, 'edit');
  assert.equal(look.lock.scale, 1.2);
  assert.equal(look.lock.flip, true);
  assert.equal(look.voice.selected, 'us-f-valley');
  assert.equal(look.voice.settings.pitch, 4.5);
  assert.equal(look.bg, 'sunset');
  assert.equal(look.ambience.sound, 'rain');
  assert.equal(look.mirror, false);
  assert.equal(look.swap.strength, 0.8);
  assert.equal(look.fallback, 'hold');

  const bare = captureLook({});
  assert.equal(bare.faceId, '');
  assert.deepEqual(bare.lock, LOCK_DEFAULTS);
  assert.equal(bare.voice.enabled, true);
  assert.equal(bare.voice.selected, 'natural');
  assert.equal(bare.bg, 'camera');
  assert.equal(bare.mirror, true);
  assert.equal(bare.fallback, 'fade');
});

test('cleanLookName, normalizeIdentity and makeIdentity sanitize bad input', () => {
  assert.equal(cleanLookName('   Night   girl  '), 'Night girl');
  assert.equal(cleanLookName(''), 'My look');
  assert.equal(cleanLookName(null), 'My look');
  assert.equal(cleanLookName('x'.repeat(100)).length, LOOK_NAME_MAX);
  assert.equal(normalizeIdentity(null), null);
  assert.equal(normalizeIdentity({ name: 'no id' }), null);
  assert.equal(normalizeIdentity({ id: '', name: 'empty' }), null);

  const made = makeIdentity('  Office guy ', sampleState(), { id: 'look-a', now: 1700000000000 });
  assert.equal(made.id, 'look-a');
  assert.equal(made.name, 'Office guy');
  assert.equal(made.createdAt, 1700000000000);
  assert.equal(made.updatedAt, 1700000000000);
  assert.equal(made.faceId, 'preset7');
  assert.equal(made.bg, 'sunset');
});

test('uniqueLookName appends numbers and addIdentity keeps newest first, caps and dedupes', () => {
  const a = makeIdentity('Night', sampleState(), { id: 'look-a', now: 1 });
  const b = makeIdentity('Night', sampleState(), { id: 'look-b', now: 2 });
  let list = addIdentity([], a);
  assert.equal(uniqueLookName(list, 'Night'), 'Night 2');
  list = addIdentity(list, b);
  assert.deepEqual(list.map((i) => i.id), ['look-b', 'look-a']);
  assert.equal(uniqueLookName(list, 'Night'), 'Night 2');
  list = addIdentity(list, makeIdentity('Night 2', sampleState(), { id: 'look-b2', now: 2.5 }));
  assert.equal(uniqueLookName(list, 'Night'), 'Night 3');
  list = removeIdentity(list, 'look-b2');
  const longBase = 'y'.repeat(LOOK_NAME_MAX);
  list = addIdentity(list, makeIdentity(longBase, sampleState(), { id: 'look-c', now: 3 }));
  assert.equal(uniqueLookName(list, longBase), 'y'.repeat(LOOK_NAME_MAX - 2) + ' 2');
  assert.equal(uniqueLookName(list, longBase).length, LOOK_NAME_MAX);
  // re-adding the same id replaces in place instead of duplicating
  list = addIdentity(list, makeIdentity('Renamed', sampleState(), { id: 'look-a', now: 4 }));
  assert.equal(list.filter((i) => i.id === 'look-a').length, 1);
  assert.equal(list[0].name, 'Renamed');
  // cap
  let big = [];
  for (let i = 0; i < MAX_IDENTITIES + 5; i++) big = addIdentity(big, makeIdentity('L' + i, sampleState(), { id: 'id' + i, now: i }));
  assert.equal(big.length, MAX_IDENTITIES);
});

test('remove, rename, find and update keep identity metadata intact', () => {
  let list = addIdentity([], makeIdentity('One', sampleState(), { id: 'a', now: 100 }));
  list = addIdentity(list, makeIdentity('Two', sampleState(), { id: 'b', now: 200 }));
  assert.equal(findIdentity(list, 'b').name, 'Two');
  list = renameIdentity(list, 'a', '  First  ');
  assert.equal(findIdentity(list, 'a').name, 'First');
  const changed = sampleState();
  changed.bg = 'office';
  changed.voice.selected = 'deep';
  list = updateIdentity(list, 'a', changed, 500);
  const a = findIdentity(list, 'a');
  assert.equal(a.name, 'First');
  assert.equal(a.createdAt, 100);
  assert.equal(a.updatedAt, 500);
  assert.equal(a.bg, 'office');
  assert.equal(a.voice.selected, 'deep');
  list = removeIdentity(list, 'a');
  assert.deepEqual(list.map((i) => i.id), ['b']);
});

test('identityPatch normalizes the background and restores every stage field', () => {
  const id = makeIdentity('Look', sampleState(), { id: 'x', now: 1 });
  const patch = identityPatch(id, []);
  assert.equal(patch.faceId, 'preset7');
  assert.equal(patch.lockKey, 'preset7');
  assert.equal(patch.lock.scale, 1.2);
  assert.equal(patch.bg, 'sunset');
  assert.equal(patch.voice.enabled, true);
  assert.equal(patch.voice.settings.pitch, 4.5);
  assert.equal(patch.ambience.sound, 'rain');
  assert.equal(patch.mirror, false);
  assert.equal(patch.swap.feather, 20);
  assert.equal(patch.fallback, 'hold');
  // cloned, not shared with the saved record
  patch.voice.settings.pitch = -12;
  assert.equal(id.voice.settings.pitch, 4.5);

  const custom = { ...sampleState(), bg: 'img:b1' };
  assert.equal(identityPatch(makeIdentity('C', custom, { id: 'c' }), ['b1']).bg, 'img:b1');
  assert.equal(identityPatch(makeIdentity('C', custom, { id: 'c' }), ['other']).bg, 'camera');
  assert.equal(identityPatch(null), null);
});

test('describeIdentity reads face, voice and room names for the card subtitle', () => {
  const id = makeIdentity('Look', sampleState(), { id: 'x', now: 1 });
  assert.equal(describeIdentity(id, { faceName: 'Hannah' }), 'Hannah · Valley Girl · Sunset');
  const dark = { ...sampleState(), bg: 'img:b9', voice: { enabled: true, selected: 'my-voice', settings: {} } };
  const line = describeIdentity(makeIdentity('D', dark, { id: 'd' }), { faceName: 'Me', customVoices: [{ id: 'my-voice', name: 'Gravel' }], customBgs: [{ id: 'b9', name: 'Kitchen photo' }], bgName: 'Kitchen photo' });
  assert.equal(line, 'Me · Gravel · Kitchen photo');
  assert.equal(describeIdentity(null), '');
});
