// Clip recorder helpers: prefers VP9/opus WebM, falls back to VP8 or MP4, names and sizes the file.
export const WEBM_MIMES = [
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
];
export const MP4_MIMES = [
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/mp4;codecs=avc1,mp4a.40.2',
  'video/mp4;codecs=avc1',
  'video/mp4',
];
export const RECORDER_MIMES = [...WEBM_MIMES, ...MP4_MIMES];

export const MIN_BITRATE = 1200000;
export const MAX_BITRATE = 8000000;
export const MAX_CLIPS = 8;

export function pickRecorderMime(isSupported, format = 'webm') {
  if (typeof isSupported !== 'function') return '';
  const order = format === 'mp4' ? [...MP4_MIMES, ...WEBM_MIMES] : RECORDER_MIMES;
  for (const m of order) {
    try { if (isSupported(m)) return m; } catch { /* treat as unsupported */ }
  }
  return '';
}

export function mp4Supported(isSupported) {
  if (typeof isSupported !== 'function') return false;
  try { return MP4_MIMES.some((m) => isSupported(m)); } catch { return false; }
}

export function recorderAvailable(MediaRecorderImpl) {
  return typeof MediaRecorderImpl === 'function';
}

export function extensionForMime(mime) {
  return /^video\/mp4/i.test(String(mime || '')) ? 'mp4' : 'webm';
}

export function recordingName(date = new Date(), ext = 'webm') {
  const p = (n) => String(n).padStart(2, '0');
  const d = date instanceof Date ? date : new Date(date);
  const stamp = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  return 'liveface-' + stamp + '.' + (ext === 'mp4' ? 'mp4' : 'webm');
}

export function formatClipTime(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

// Clamp a trim selection to the clip duration and guarantee a minimum length when possible.
export function normalizeTrim({ startMs = 0, endMs = 0 } = {}, durationMs = 0, minMs = 300) {
  const dur = Math.max(0, Number(durationMs) || 0);
  if (!dur) return { startMs: 0, endMs: 0, durationMs: 0 };
  const min = Math.min(Math.max(1, Number(minMs) || 300), dur);
  let start = Math.max(0, Math.min(dur, Number(startMs) || 0));
  let end = Math.max(0, Math.min(dur, Number(endMs) || 0));
  if (!Number.isFinite(end) || end <= 0) end = dur;
  if (end - start < min) {
    end = Math.min(dur, start + min);
    start = Math.max(0, end - min);
  }
  return { startMs: Math.round(start), endMs: Math.round(end), durationMs: Math.round(end - start) };
}

export function trimmedName(name, ext = 'webm') {
  const base = String(name || 'liveface-clip').replace(/\.[a-z0-9]+$/i, '');
  return base + '-trim.' + (ext === 'mp4' ? 'mp4' : 'webm');
}

export function addClip(list, clip, max = MAX_CLIPS) {
  if (!clip || typeof clip.id !== 'string' || !clip.id) return Array.isArray(list) ? list.slice() : [];
  const rest = (Array.isArray(list) ? list : []).filter((c) => c && c.id !== clip.id);
  return [clip, ...rest].slice(0, Math.max(1, Number(max) || MAX_CLIPS));
}

export function removeClip(list, id) {
  return (Array.isArray(list) ? list : []).filter((c) => c && c.id !== id);
}

export function formatClipSize(bytes) {
  const b = Math.max(0, Number(bytes) || 0);
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return Math.round(b / 1024) + ' KB';
  return (b / (1024 * 1024)).toFixed(1) + ' MB';
}

// Rough size target: ~2.2 Mbps at 720p/24, scaled by pixels and frame rate, clamped 1.2–8 Mbps.
export function bitrateFor({ width = 1280, height = 720, fps = 24 } = {}) {
  const pixels = Math.max(1, +width || 1) * Math.max(1, +height || 1);
  const rate = Math.max(1, +fps || 1);
  const bps = 2200000 * (pixels / (1280 * 720)) * (0.65 + 0.35 * (rate / 24));
  return Math.round(Math.min(MAX_BITRATE, Math.max(MIN_BITRATE, bps)));
}

export function createClipRecorder({ MediaRecorderImpl, isSupported, now = () => Date.now(), onUpdate, onStop, onError, nameDate } = {}) {
  let rec = null;
  let state = 'idle';
  let startedAt = 0;
  let chunks = [];
  let mime = '';

  function isRecording() { return state === 'recording'; }
  function isBusy() { return state !== 'idle'; }
  function elapsed() { return state === 'idle' || !startedAt ? 0 : Math.max(0, now() - startedAt); }
  function chunkBytes() { return chunks.reduce((n, c) => n + (Number(c && c.size) || 0), 0); }

  function start(stream, opts = {}) {
    if (state !== 'idle') throw new Error('Recording is already running');
    if (typeof MediaRecorderImpl !== 'function') throw new Error('Recording needs Chrome or Edge');
    const chosen = pickRecorderMime(isSupported, opts.format || 'webm');
    const base = { videoBitsPerSecond: bitrateFor(opts), audioBitsPerSecond: 128000 };
    let r;
    try {
      r = chosen ? new MediaRecorderImpl(stream, { ...base, mimeType: chosen }) : new MediaRecorderImpl(stream, base);
    } catch (err) {
      // Some builds reject a codec string; fall back to the browser's own default.
      r = new MediaRecorderImpl(stream, base);
    }
    chunks = [];
    startedAt = now();
    mime = r.mimeType || chosen || 'video/webm';
    rec = r;
    state = 'recording';
    r.ondataavailable = (e) => {
      if (e && e.data && e.data.size > 0) {
        chunks.push(e.data);
        if (onUpdate) onUpdate({ recording: true, elapsedMs: elapsed(), size: chunkBytes() });
      }
    };
    r.onerror = (e) => {
      const err = (e && e.error) || new Error('Recorder failed');
      if (onError) onError(err);
      if (state === 'recording' && rec) {
        try { rec.stop(); } catch { /* ignore */ }
      }
    };
    r.onstop = () => {
      const durationMs = startedAt ? Math.max(0, now() - startedAt) : 0;
      const ext = extensionForMime(mime);
      const blob = new Blob(chunks, { type: String(mime).split(';')[0] || 'video/webm' });
      const info = {
        blob, mime, ext, durationMs, size: blob.size,
        name: recordingName(nameDate ? nameDate() : new Date(), ext),
      };
      chunks = []; rec = null; startedAt = 0; state = 'idle';
      if (onStop) onStop(info);
    };
    try { r.start(1000); } catch { r.start(); }
    return { mime, startedAt };
  }

  function stop() {
    if (state !== 'recording' || !rec) return false;
    state = 'stopping';
    try { rec.stop(); } catch {
      // A recorder that never started still has to release the UI.
      const handler = rec && rec.onstop;
      rec = null; state = 'idle'; startedAt = 0; chunks = [];
      if (handler) handler();
    }
    return true;
  }

  return { start, stop, isRecording, isBusy, elapsed, chunkBytes, get mime() { return mime; }, get state() { return state; } };
}
