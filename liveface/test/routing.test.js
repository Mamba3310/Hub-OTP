import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ROUTING_DEFAULTS, FALLBACKS, FADE_MS, MIN_FPS, MAX_DELAY_MS, classifyOutput, listOutputs, pickCableOutput,
  outputLabel, normalizeRouting, delaySeconds, normalizeFallback, nextAdaptiveFps, nextSwapAlpha, formatDelay,
} from '../public/routing.js';

const dev = (deviceId, label, kind = 'audiooutput') => ({ deviceId, kind, label });

const DEVICES = [
  dev('default', 'Default - Speakers (Realtek Audio)'),
  dev('speakers', 'Speakers (Realtek Audio)'),
  dev('cable', 'CABLE Input (VB-Audio Virtual Cable)'),
  dev('vm', 'VoiceMeeter Input (VB-Audio VoiceMeeter VAIO)'),
  dev('bh', 'BlackHole 2ch'),
  dev('mic', 'Microphone (USB)', 'audioinput'),
  dev('weird', ''),
];

test('classifyOutput spots virtual cables and leaves speakers alone', () => {
  assert.deepEqual(classifyOutput(DEVICES[1]), { deviceId: 'speakers', label: 'Speakers (Realtek Audio)', virtual: false, brand: '', output: true });
  assert.equal(classifyOutput(DEVICES[2]).virtual, true);
  assert.equal(classifyOutput(DEVICES[2]).brand, 'VB-Cable');
  assert.equal(classifyOutput(DEVICES[3]).brand, 'VoiceMeeter');
  assert.equal(classifyOutput(DEVICES[4]).brand, 'BlackHole');
  assert.equal(classifyOutput(dev('x', 'OBS Virtual Audio')).virtual, true);
  assert.equal(classifyOutput(dev('y', 'Loopback Audio')).virtual, true);
  assert.equal(classifyOutput({ deviceId: 'z', kind: 'audiooutput' }).virtual, false);
  assert.equal(classifyOutput(null).virtual, false);
});

test('listOutputs keeps only outputs, dedupes, flags cables first and drops inputs', () => {
  const outs = listOutputs(DEVICES);
  assert.equal(outs.length, 6, 'mic + empty-id device excluded');
  assert.ok(outs.every((o) => o.deviceId !== 'mic' && o.deviceId));
  const firstReal = outs.findIndex((o) => !o.virtual);
  assert.ok(outs.slice(0, firstReal).every((o) => o.virtual), 'virtual cables sorted first');
  assert.ok(firstReal >= 3);
  assert.equal(listOutputs([dev('a', 'A'), dev('a', 'A')]).length, 1);
  assert.deepEqual(listOutputs(null), []);
});

test('pickCableOutput prefers the input side of the cable pair and respects a current virtual choice', () => {
  assert.equal(pickCableOutput(DEVICES, ''), 'cable');
  assert.equal(pickCableOutput(DEVICES, 'vm'), 'vm', 'keeps a working virtual choice');
  assert.equal(pickCableOutput(DEVICES, 'speakers'), 'cable', 'swaps a non-virtual choice for the cable');
  assert.equal(pickCableOutput([DEVICES[1], DEVICES[2]]), 'cable');
  assert.equal(pickCableOutput([dev('x', 'BlackHole 2ch')]), 'x');
  assert.equal(pickCableOutput([DEVICES[1]]), '', 'no cable -> no auto pick');
  assert.equal(pickCableOutput(null), '');
});

test('outputLabel and routing normalization clamp saved garbage', () => {
  assert.equal(outputLabel(null), 'System default');
  assert.equal(outputLabel({ label: 'CABLE Input' }), 'CABLE Input');
  assert.equal(outputLabel({ label: '' }), 'Output device');
  assert.deepEqual(normalizeRouting(null), ROUTING_DEFAULTS);
  assert.deepEqual(normalizeRouting({ sinkId: 'abc', autoCable: false, monitor: false, delayMs: 120 }), { sinkId: 'abc', autoCable: false, monitor: false, delayMs: 120 });
  const out = normalizeRouting({ sinkId: 'x'.repeat(500), autoCable: 'no', monitor: 0, delayMs: 9999 });
  assert.equal(out.sinkId.length, 200);
  assert.equal(out.autoCable, true);
  assert.equal(out.monitor, true);
  assert.equal(out.delayMs, MAX_DELAY_MS);
  assert.equal(normalizeRouting({ delayMs: -50 }).delayMs, 0);
  assert.equal(normalizeRouting({ delayMs: 123.4 }).delayMs, 123);
  assert.equal(normalizeRouting({ delayMs: 'NaN' }).delayMs, 0);
});

test('delaySeconds converts ms to clamped seconds', () => {
  assert.equal(delaySeconds(0), 0);
  assert.equal(delaySeconds(150), 0.15);
  assert.equal(delaySeconds(9999), MAX_DELAY_MS / 1000);
  assert.equal(delaySeconds(-30), 0);
  assert.equal(delaySeconds('x'), 0);
  assert.equal(formatDelay(0), 'off');
  assert.equal(formatDelay(120), '120 ms');
});

test('nextAdaptiveFps eases down on slow frames and climbs back on spare headroom', () => {
  // 30 fps target: budget 33.3ms, dropping threshold > 30ms
  assert.equal(nextAdaptiveFps({ current: 30, target: 30, frameMs: 40 }), 24);
  assert.equal(nextAdaptiveFps({ current: 24, target: 30, frameMs: 45 }), 19);
  // fast frames climb by 2, never past the cap
  assert.equal(nextAdaptiveFps({ current: 20, target: 30, frameMs: 5 }), 22);
  assert.equal(nextAdaptiveFps({ current: 29, target: 30, frameMs: 1 }), 30);
  // mid-load holds steady
  assert.equal(nextAdaptiveFps({ current: 24, target: 30, frameMs: 28 }), 24);
  // never goes under MIN_FPS or over target
  assert.equal(nextAdaptiveFps({ current: 14, target: 30, frameMs: 200 }), MIN_FPS);
  assert.equal(nextAdaptiveFps({ current: 50, target: 24, frameMs: 5 }), 24);
  assert.equal(nextAdaptiveFps({ current: 30, target: 30, frameMs: 0 }), 30);
  assert.equal(nextAdaptiveFps({ current: 30, target: 30, frameMs: NaN }), 30);
  // a target lower than the floor just stays at the target
  assert.equal(nextAdaptiveFps({ current: 10, target: 10, frameMs: 500 }), 10);
});

test('nextSwapAlpha fades on tracking loss, holds, or cuts', () => {
  assert.equal(FALLBACKS.length, 3);
  assert.equal(normalizeFallback('hold'), 'hold');
  assert.equal(normalizeFallback('nope'), 'fade');
  // fade mode: rises to 1 and falls to 0 over ~FADE_MS
  assert.ok(nextSwapAlpha(0, true, 60, 'fade') > 0);
  assert.equal(nextSwapAlpha(0.5, true, FADE_MS, 'fade'), 1);
  assert.equal(nextSwapAlpha(1, false, FADE_MS, 'fade'), 0);
  assert.equal(nextSwapAlpha(0.9, false, 0, 'fade'), 0.9);
  assert.equal(nextSwapAlpha(2, true, 10, 'fade'), 1, 'clamped');
  assert.equal(nextSwapAlpha(-1, false, 10, 'fade'), 0);
  // hold mode keeps the last alpha when the face goes away
  assert.equal(nextSwapAlpha(1, false, 500, 'hold'), 1);
  assert.equal(nextSwapAlpha(0, false, 500, 'hold'), 0);
  assert.equal(nextSwapAlpha(0.4, true, 50, 'hold'), 1);
  // cut mode snaps
  assert.equal(nextSwapAlpha(0.2, false, 1, 'cut'), 0);
  assert.equal(nextSwapAlpha(0.2, true, 1, 'cut'), 1);
  // unknown fallback falls back to fade
  assert.equal(nextSwapAlpha(1, false, FADE_MS, 'bogus'), 0);
});
