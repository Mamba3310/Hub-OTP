// Live video source helpers: play a local clip through the stage like a live camera.

export const VIDEO_DEFAULTS = Object.freeze({ loop: true, muted: false, volume: 0.8, speed: 1 });
export const VIDEO_SPEED_MIN = 0.5;
export const VIDEO_SPEED_MAX = 2;
export const VIDEO_EXT = /\.(mp4|webm|m4v|mov|ogv)$/i;

const num = (v, fallback, min, max) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

// Settings saved across reloads; bad or missing fields fall back to defaults.
export function normalizeVideoSettings(patch) {
  const p = patch && typeof patch === 'object' ? patch : {};
  const rawSpeed = Number(p.speed);
  // snap speed to one of the picker steps so the <select> always matches the state
  const steps = [0.5, 0.75, 1, 1.25, 1.5, 2];
  const speed = steps.reduce((best, s) => (Math.abs(s - rawSpeed) < Math.abs(best - rawSpeed) ? s : best), 1);
  return {
    loop: typeof p.loop === 'boolean' ? p.loop : VIDEO_DEFAULTS.loop,
    muted: typeof p.muted === 'boolean' ? p.muted : VIDEO_DEFAULTS.muted,
    volume: Math.round(num(p.volume, VIDEO_DEFAULTS.volume, 0, 1) * 100) / 100,
    speed: Number.isFinite(rawSpeed) ? num(speed, VIDEO_DEFAULTS.speed, VIDEO_SPEED_MIN, VIDEO_SPEED_MAX) : VIDEO_DEFAULTS.speed,
  };
}

export function isVideoFile(file) {
  if (!file) return false;
  const type = typeof file.type === 'string' ? file.type : '';
  if (/^video\//i.test(type)) return true;
  return VIDEO_EXT.test(typeof file.name === 'string' ? file.name : '');
}

// Linear gain for the clip's own soundtrack; muted always wins.
export function effectiveVideoGain(settings) {
  const s = normalizeVideoSettings(settings);
  if (s.muted) return 0;
  return s.volume;
}

export function clampSeekMs(ms, durationMs) {
  const d = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  const v = Number.isFinite(ms) ? ms : 0;
  return Math.min(d, Math.max(0, v));
}

// Slider position 0..1 for the current time, 0 when the clip has no known duration yet.
export function seekFraction(currentMs, durationMs) {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0;
  return clampSeekMs(currentMs, durationMs) / durationMs;
}

export function formatVideoTime(ms) {
  const total = Math.floor(clampSeekMs(ms, Number.MAX_SAFE_INTEGER) / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = s < 10 ? '0' + s : String(s);
  if (h > 0) return h + ':' + (m < 10 ? '0' + m : m) + ':' + ss;
  return m + ':' + ss;
}

export function playbackAfterEnded(settings) {
  return normalizeVideoSettings(settings).loop ? 'replay' : 'stop';
}

export function speedLabel(speed) {
  const s = normalizeVideoSettings({ speed }).speed;
  return (Number.isInteger(s) ? String(s) : String(s)) + '×';
}
