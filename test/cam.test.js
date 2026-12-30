import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAM_MODES, CAM_MODE_ORDER, DEFAULT_CAM_MODE, isCamMode, normalizeCamMode,
  camModeRank, aggregateCamMode, resolveCamStream, createPacer, wantedStreamKeys,
  STREAM_BUDGETS, streamPacer, shouldSendFrame,
} from '../shared/cam.js';

test('camera modes are ordered from smooth to sharp and normalised safely', () => {
  assert.deepEqual(CAM_MODE_ORDER, ['smooth', 'balanced', 'hd', 'sharp']);
  assert.equal(DEFAULT_CAM_MODE, 'smooth');
  assert.equal(isCamMode('HD'), true);
  assert.equal(isCamMode('nope'), false);
  assert.equal(isCamMode(null), false);
  assert.equal(normalizeCamMode('BALANCED'), 'balanced');
  assert.equal(normalizeCamMode('bogus'), 'smooth');
  assert.equal(normalizeCamMode(undefined, 'hd'), 'hd');
  assert.ok(CAM_MODES.smooth.fps > CAM_MODES.sharp.fps, 'smooth favours frame rate');
  assert.ok(CAM_MODES.sharp.jpeg > CAM_MODES.smooth.jpeg, 'sharp favours detail');
  assert.ok(camModeRank('sharp') > camModeRank('smooth'));
});

test('aggregateCamMode takes the highest explicit mode and ignores junk', () => {
  assert.equal(aggregateCamMode([]), 'smooth');
  assert.equal(aggregateCamMode(['smooth', 'hd', 'balanced']), 'hd');
  assert.equal(aggregateCamMode(['bogus', null]), 'smooth');
  assert.equal(aggregateCamMode(['sharp', 'hd']), 'sharp');
});

test('resolveCamStream uses the mode profile and respects CLI caps', () => {
  const smooth = resolveCamStream({ mode: 'smooth', presetFps: 25, presetQuality: 'ultra' });
  assert.deepEqual(smooth, { mode: 'smooth', fps: 20, quality: 68, size: '854x480' });
  const hd = resolveCamStream({ mode: 'hd', presetFps: 3, presetQuality: 'low' });
  assert.deepEqual(hd, { mode: 'hd', fps: 12, quality: 86, size: '1280x720' });
  // Caps from --cam-fps / --cam-quality / --cam-size still win.
  const capped = resolveCamStream({ mode: 'sharp', maxFps: 6, maxQuality: 70, size: '640x360' });
  assert.deepEqual(capped, { mode: 'sharp', fps: 6, quality: 70, size: '640x360' });
  // No mode (old console/hub): legacy behaviour based on the screen preset.
  const legacy = resolveCamStream({ mode: null, presetFps: 15, presetQuality: 'lan', maxFps: 20, maxQuality: 82 });
  assert.deepEqual(legacy, { mode: null, fps: 15, quality: 82, size: '' });
  const legacyUltra = resolveCamStream({ mode: undefined, presetFps: 25, presetQuality: 'ultra', maxFps: 20, maxQuality: 82 });
  assert.equal(legacyUltra.fps, 20);
  assert.equal(legacyUltra.quality, 82);
});

test('wantedStreamKeys drops the camera when Stop all turns it off', () => {
  // Normal split view: camera + both monitors stay.
  assert.deepEqual([...wantedStreamKeys({ cam: true, screens: [0, 1] })].sort(), ['cam', 'screen:0', 'screen:1']);
  // Stop all: nothing is wanted, so the agent must stop every stream (camera included → LED off).
  assert.equal(wantedStreamKeys({ cam: false, screens: [] }).size, 0);
  // Screens only: camera must not be in the keep-set.
  assert.equal(wantedStreamKeys({ cam: false, screens: [1] }).has('cam'), false);
  // --cam off keeps the camera off even when a console asks for it.
  assert.equal(wantedStreamKeys({ cam: true, screens: [], camOff: true }).has('cam'), false);
  // Bogus monitor indexes are ignored.
  assert.deepEqual([...wantedStreamKeys({ cam: false, screens: ['x', -1, 2] })], ['screen:2']);
});

test('createPacer keeps target fps on a clear link', () => {
  const p = createPacer({ targetFps: 20, now: () => 0 });
  assert.equal(p.check(0, 1000).keep, true);
  assert.equal(p.check(0, 1010).keep, false, 'too soon after last frame');
  assert.equal(p.check(0, 1050).keep, true);
  assert.equal(p.extraMs, 0);
  assert.equal(p.effectiveFps, 20);
});

test('the camera keeps its frame rate while screens yield on a busy shared socket', () => {
  // Screens give up the socket earlier than the camera (smaller hard cap, bigger pacing stretch).
  assert.ok(STREAM_BUDGETS.screen.maxBacklog < STREAM_BUDGETS.cam.maxBacklog);
  assert.ok(STREAM_BUDGETS.screen.maxExtraMs > STREAM_BUDGETS.cam.maxExtraMs);
  // Backlog between the two caps: screen frames are dropped, camera frames still go out.
  const backed = STREAM_BUDGETS.screen.maxBacklog + 100 * 1024;
  assert.ok(backed < STREAM_BUDGETS.cam.maxBacklog);
  const cam = streamPacer('cam', 20);
  const screen = streamPacer('screen', 25);
  assert.equal(shouldSendFrame({ kind: 'screen', backlog: backed, pacer: screen, now: 1000 }).keep, false);
  assert.equal(shouldSendFrame({ kind: 'screen', backlog: backed, pacer: screen, now: 1000 }).reason, 'backlog');
  assert.equal(shouldSendFrame({ kind: 'cam', backlog: backed, pacer: cam, now: 1000 }).keep, true);
  // Over the camera cap everything stops until the socket drains.
  assert.equal(shouldSendFrame({ kind: 'cam', backlog: STREAM_BUDGETS.cam.maxBacklog + 1, pacer: cam, now: 1000 }).keep, false);
});

test('streamPacer: screens slow to a few fps under load, the camera stays above ~10 fps', () => {
  const cam = streamPacer('cam', 20);
  const screen = streamPacer('screen', 25);
  // Feed a hot backlog every 50 ms for a while: the camera still accepts most frames.
  let camKept = 0;
  for (let t = 0; t < 2000; t += 50) {
    if (shouldSendFrame({ kind: 'cam', backlog: 200 * 1024, pacer: cam, now: t }).keep) camKept++;
  }
  assert.ok(camKept >= 12, 'camera keeps >= 12 frames in 2 s while screens are paced (got ' + camKept + ')');
  // With the same hot backlog the screen pacer stretches far past its base 40 ms gap.
  screen.check(200 * 1024, 0);
  for (let t = 50; t < 800; t += 50) screen.check(200 * 1024, t);
  assert.ok(screen.extraMs >= 100, 'screen gap grows under backlog (extraMs=' + screen.extraMs + ')');
  assert.ok(screen.effectiveFps < 8, 'screen effective fps drops under backlog (' + screen.effectiveFps + ')');
  // Once the link drains the screen pacer relaxes back to its target.
  for (let t = 800; t < 5000; t += 50) screen.check(1000, t);
  assert.equal(screen.extraMs, 0);
});

test('createPacer stretches the gap under backlog and relaxes once the link drains', () => {
  const p = createPacer({ targetFps: 20, highBytes: 1000, stepMs: 40, maxExtraMs: 200, decayMs: 20 });
  p.check(5000, 0); // high backlog, kept at t=0
  assert.equal(p.extraMs, 40);
  // At the normal 50 ms cadence the frame is now too early: it must be dropped to stay live.
  assert.equal(p.check(0, 50).keep, false);
  assert.equal(p.extraMs, 20, 'clear link starts relaxing');
  // Extra eventually returns to zero and normal cadence resumes.
  for (let t = 100; t < 2000; t += 100) p.check(0, t);
  assert.equal(p.extraMs, 0);
  assert.equal(p.check(0, 2000).keep, true);
  p.reset();
  assert.equal(p.extraMs, 0);
});
