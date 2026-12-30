import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VIDEO_DEFAULTS, normalizeVideoSettings, isVideoFile, effectiveVideoGain,
  clampSeekMs, seekFraction, formatVideoTime, playbackAfterEnded, speedLabel,
} from '../public/videosource.js';

test('normalizeVideoSettings fills defaults and clamps bad values', () => {
  assert.deepEqual(normalizeVideoSettings(undefined), { ...VIDEO_DEFAULTS });
  assert.deepEqual(normalizeVideoSettings({}), { ...VIDEO_DEFAULTS });
  assert.deepEqual(normalizeVideoSettings({ loop: false, muted: true, volume: 0.35, speed: 1.5 }), { loop: false, muted: true, volume: 0.35, speed: 1.5 });
  assert.equal(normalizeVideoSettings({ volume: 9 }).volume, 1);
  assert.equal(normalizeVideoSettings({ volume: -3 }).volume, 0);
  assert.equal(normalizeVideoSettings({ volume: 'loud' }).volume, VIDEO_DEFAULTS.volume);
  assert.equal(normalizeVideoSettings({ speed: 0.1 }).speed, 0.5);
  assert.equal(normalizeVideoSettings({ speed: 99 }).speed, 2);
  assert.equal(normalizeVideoSettings({ speed: 1.31 }).speed, 1.25, 'snaps to nearest picker step');
  assert.equal(normalizeVideoSettings({ loop: 'yes' }).loop, true);
  // combined: mute + custom volume keeps volume but gain is zero
  const s = normalizeVideoSettings({ muted: true, volume: 0.5 });
  assert.equal(s.volume, 0.5);
  assert.equal(effectiveVideoGain(s), 0);
});

test('isVideoFile accepts video mime types and extensions, rejects images/audio/nothing', () => {
  assert.equal(isVideoFile({ type: 'video/mp4', name: 'a' }), true);
  assert.equal(isVideoFile({ type: 'video/webm', name: 'clip' }), true);
  assert.equal(isVideoFile({ type: '', name: 'clip.MOV' }), true);
  assert.equal(isVideoFile({ type: 'application/octet-stream', name: 'walk.webm' }), true);
  assert.equal(isVideoFile({ type: 'image/png', name: 'face.png' }), false);
  assert.equal(isVideoFile({ type: 'audio/mpeg', name: 'voice.mp3' }), false);
  assert.equal(isVideoFile({ type: 'text/plain', name: 'notes.mp4.txt' }), false);
  assert.equal(isVideoFile(null), false);
});

test('effectiveVideoGain follows volume and mute', () => {
  assert.equal(effectiveVideoGain({ volume: 0.6, muted: false }), 0.6);
  assert.equal(effectiveVideoGain({ volume: 0, muted: false }), 0);
  assert.equal(effectiveVideoGain({ volume: 1, muted: true }), 0);
  assert.equal(effectiveVideoGain(undefined), VIDEO_DEFAULTS.volume);
});

test('seek clamping and slider fraction handle unknown duration', () => {
  assert.equal(clampSeekMs(-100, 5000), 0);
  assert.equal(clampSeekMs(2500, 5000), 2500);
  assert.equal(clampSeekMs(9000, 5000), 5000);
  assert.equal(clampSeekMs(NaN, 5000), 0);
  assert.equal(clampSeekMs(1000, NaN), 0);
  assert.equal(seekFraction(2500, 5000), 0.5);
  assert.equal(seekFraction(1000, 0), 0);
  assert.equal(seekFraction(9000, 5000), 1);
  assert.equal(seekFraction(-5, 5000), 0);
});

test('formatVideoTime renders m:ss and h:mm:ss', () => {
  assert.equal(formatVideoTime(0), '0:00');
  assert.equal(formatVideoTime(9000), '0:09');
  assert.equal(formatVideoTime(65000), '1:05');
  assert.equal(formatVideoTime(3661000), '1:01:01');
  assert.equal(formatVideoTime(NaN), '0:00');
});

test('playbackAfterEnded replays with loop on, stops with loop off', () => {
  assert.equal(playbackAfterEnded({ loop: true }), 'replay');
  assert.equal(playbackAfterEnded({ loop: false }), 'stop');
  assert.equal(playbackAfterEnded(undefined), 'replay');
});

test('speedLabel formats both whole and fractional speeds', () => {
  assert.equal(speedLabel(1), '1×');
  assert.equal(speedLabel(1.25), '1.25×');
  assert.equal(speedLabel(2), '2×');
});
