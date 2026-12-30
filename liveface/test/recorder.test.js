import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RECORDER_MIMES, MIN_BITRATE, MAX_BITRATE, pickRecorderMime, mp4Supported, recorderAvailable, extensionForMime, recordingName,
  formatClipTime, formatClipSize, bitrateFor, createClipRecorder, normalizeTrim, trimmedName, addClip, removeClip, MAX_CLIPS,
  WEBM_MIMES, MP4_MIMES,
} from '../public/recorder.js';

class FakeMediaRecorder {
  static instances = [];
  static throwOnMime = false;
  constructor(stream, opts = {}) {
    if (FakeMediaRecorder.throwOnMime && opts.mimeType) throw new Error('unsupported codec');
    this.stream = stream;
    this.opts = opts;
    this.mimeType = opts.mimeType || 'video/webm';
    this.ondataavailable = null;
    this.onstop = null;
    this.onerror = null;
    this.started = false;
    this.timeslice = null;
    this.stopped = false;
    FakeMediaRecorder.instances.push(this);
  }
  start(ms) { this.started = true; this.timeslice = ms; }
  stop() { this.stopped = true; if (this.onstop) this.onstop(); }
  emit(bytes) { if (this.ondataavailable) this.ondataavailable({ data: new Blob([new Uint8Array(bytes)]) }); }
}

test('pickRecorderMime prefers webm vp9+opus then falls back in order', () => {
  assert.equal(pickRecorderMime((m) => m === 'video/mp4'), 'video/mp4');
  assert.equal(pickRecorderMime((m) => m === 'video/webm;codecs=vp8,opus'), 'video/webm;codecs=vp8,opus');
  assert.equal(pickRecorderMime(() => true), RECORDER_MIMES[0]);
  assert.equal(pickRecorderMime(() => false), '');
  assert.equal(pickRecorderMime(null), '');
  assert.equal(pickRecorderMime(() => { throw new Error('nope'); }), '');
  assert.equal(recorderAvailable(FakeMediaRecorder), true);
  assert.equal(recorderAvailable(undefined), false);
});

test('file extension and timestamped names are stable', () => {
  assert.equal(extensionForMime('video/webm;codecs=vp9,opus'), 'webm');
  assert.equal(extensionForMime('video/mp4'), 'mp4');
  assert.equal(extensionForMime(''), 'webm');
  const d = new Date(2026, 11, 29, 14, 5, 9);
  assert.equal(recordingName(d), 'liveface-2026-12-29-140509.webm');
  assert.equal(recordingName(d, 'mp4'), 'liveface-2026-12-29-140509.mp4');
  assert.equal(recordingName(d.getTime(), 'mp4'), 'liveface-2026-12-29-140509.mp4');
});

test('clip time and size read naturally', () => {
  assert.equal(formatClipTime(0), '0:00');
  assert.equal(formatClipTime(999), '0:00');
  assert.equal(formatClipTime(65000), '1:05');
  assert.equal(formatClipTime(3600000), '60:00');
  assert.equal(formatClipTime(-5), '0:00');
  assert.equal(formatClipSize(500), '500 B');
  assert.equal(formatClipSize(2048), '2 KB');
  assert.equal(formatClipSize(5 * 1024 * 1024), '5.0 MB');
});

test('bitrateFor scales with resolution and fps and stays inside the clamp', () => {
  const base = bitrateFor({ width: 1280, height: 720, fps: 24 });
  assert.ok(base > 2000000 && base < 2400000, '720p24 around 2.2 Mbps, got ' + base);
  assert.ok(bitrateFor({ width: 1920, height: 1080, fps: 30 }) > base);
  assert.equal(bitrateFor({ width: 320, height: 180, fps: 5 }), MIN_BITRATE);
  assert.equal(bitrateFor({ width: 3840, height: 2160, fps: 60 }), MAX_BITRATE);
  assert.equal(bitrateFor(), base);
});

test('createClipRecorder records chunks and hands back a named blob on stop', () => {
  let t = 1000;
  const stops = [], updates = [];
  const rec = createClipRecorder({
    MediaRecorderImpl: FakeMediaRecorder,
    isSupported: (m) => m === 'video/webm;codecs=vp8,opus' || m === 'video/webm',
    now: () => t,
    nameDate: () => new Date(2026, 11, 29, 9, 8, 7),
    onUpdate: (u) => updates.push(u),
    onStop: (info) => stops.push(info),
  });
  assert.equal(rec.isRecording(), false);
  assert.equal(rec.stop(), false, 'stopping when idle is harmless');
  const res = rec.start({ id: 'stream' }, { width: 1280, height: 720, fps: 24 });
  assert.equal(res.mime, 'video/webm;codecs=vp8,opus');
  assert.equal(rec.isRecording(), true);
  assert.equal(rec.isBusy(), true);
  const inst = FakeMediaRecorder.instances.at(-1);
  assert.equal(inst.timeslice, 1000);
  assert.ok(inst.opts.videoBitsPerSecond >= MIN_BITRATE);
  assert.equal(inst.opts.audioBitsPerSecond, 128000);
  assert.throws(() => rec.start({ id: 'again' }), /already/i);

  inst.emit([1, 2, 3, 4]);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].size, 4);
  t = 4500;
  assert.equal(rec.elapsed(), 3500);
  inst.emit([5, 6]);
  t = 5250;
  assert.equal(rec.stop(), true);
  assert.equal(rec.isRecording(), false, 'stopping state no longer accepts a second stop');
  assert.equal(stops.length, 1);
  const info = stops[0];
  assert.equal(info.mime, 'video/webm;codecs=vp8,opus');
  assert.equal(info.ext, 'webm');
  assert.equal(info.name, 'liveface-2026-12-29-090807.webm');
  assert.equal(info.size, 6);
  assert.equal(info.durationMs, 4250);
  assert.equal(info.blob.size, 6);
  assert.equal(rec.state, 'idle');
  assert.equal(rec.elapsed(), 0);
});


test('MP4 format is preferred when asked and falls back to webm when unsupported', () => {
  assert.equal(pickRecorderMime(() => true, 'mp4'), MP4_MIMES[0]);
  assert.equal(pickRecorderMime((m) => m === 'video/webm;codecs=vp9,opus' || m === 'video/webm', 'mp4'), 'video/webm;codecs=vp9,opus');
  assert.equal(pickRecorderMime(() => true, 'webm'), WEBM_MIMES[0]);
  assert.equal(mp4Supported((m) => m === 'video/mp4'), true);
  assert.equal(mp4Supported((m) => m.startsWith('video/webm')), false);
  assert.equal(mp4Supported(null), false);
  FakeMediaRecorder.instances = [];
  const stops = [];
  const rec = createClipRecorder({ MediaRecorderImpl: FakeMediaRecorder, isSupported: (m) => m === 'video/mp4', onStop: (i) => stops.push(i) });
  const out = rec.start({ id: 's' }, { format: 'mp4' });
  assert.equal(out.mime, 'video/mp4');
  FakeMediaRecorder.instances.at(-1).emit([1, 2, 3]);
  rec.stop();
  assert.equal(stops[0].ext, 'mp4');
  assert.match(stops[0].name, /\.mp4$/);
});

test('normalizeTrim clamps to the clip and enforces the minimum length', () => {
  assert.deepEqual(normalizeTrim({ startMs: 1000, endMs: 4000 }, 10000), { startMs: 1000, endMs: 4000, durationMs: 3000 });
  assert.deepEqual(normalizeTrim({ startMs: -50, endMs: 99999 }, 10000), { startMs: 0, endMs: 10000, durationMs: 10000 });
  assert.deepEqual(normalizeTrim({ startMs: 9800, endMs: 10000 }, 10000, 500), { startMs: 9500, endMs: 10000, durationMs: 500 });
  assert.deepEqual(normalizeTrim({ startMs: 2000, endMs: 2100 }, 10000, 500), { startMs: 2000, endMs: 2500, durationMs: 500 });
  assert.deepEqual(normalizeTrim({ startMs: 0, endMs: 0 }, 0), { startMs: 0, endMs: 0, durationMs: 0 });
  assert.deepEqual(normalizeTrim({ startMs: 0, endMs: 100 }, 200, 500), { startMs: 0, endMs: 200, durationMs: 200 });
  assert.equal(trimmedName('liveface-2026-12-29-090807.webm', 'webm'), 'liveface-2026-12-29-090807-trim.webm');
  assert.equal(trimmedName('clip.mp4', 'mp4'), 'clip-trim.mp4');
  assert.equal(trimmedName('', 'webm'), 'liveface-clip-trim.webm');
});

test('clip list adds newest first, replaces ids, caps length and removes cleanly', () => {
  let list = [];
  for (let i = 0; i < MAX_CLIPS + 3; i++) list = addClip(list, { id: 'c' + i, name: 'clip ' + i });
  assert.equal(list.length, MAX_CLIPS);
  assert.equal(list[0].id, 'c' + (MAX_CLIPS + 2));
  assert.equal(list.some((c) => c.id === 'c0'), false);
  const replaced = addClip(list, { id: 'c' + (MAX_CLIPS + 2), name: 'updated' });
  assert.equal(replaced[0].name, 'updated');
  assert.equal(replaced.filter((c) => c.id === 'c' + (MAX_CLIPS + 2)).length, 1);
  assert.deepEqual(removeClip(replaced, 'c' + (MAX_CLIPS + 2)).some((c) => c.id === 'c' + (MAX_CLIPS + 2)), false);
  assert.deepEqual(addClip([], null), []);
  assert.deepEqual(addClip([], { name: 'no id' }), []);
});

test('createClipRecorder falls back when the browser rejects the codec string, and reports errors', () => {
  FakeMediaRecorder.instances = [];
  FakeMediaRecorder.throwOnMime = true;
  const stops = [], errors = [];
  const rec = createClipRecorder({
    MediaRecorderImpl: FakeMediaRecorder,
    isSupported: () => true,
    onStop: (i) => stops.push(i),
    onError: (e) => errors.push(e),
  });
  rec.start({ id: 's' });
  const inst = FakeMediaRecorder.instances.at(-1);
  assert.equal(inst.opts.mimeType, undefined, 'fell back to browser default options');
  assert.equal(inst.mimeType, 'video/webm');
  inst.emit([9, 9, 9]);
  inst.onerror({ error: new Error('disk full') });
  assert.equal(errors.length, 1);
  assert.equal(stops.length, 1);
  assert.equal(stops[0].ext, 'webm');
  FakeMediaRecorder.throwOnMime = false;

  const missing = createClipRecorder({ MediaRecorderImpl: undefined });
  assert.throws(() => missing.start({}), /Chrome or Edge/);
});
