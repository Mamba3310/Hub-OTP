// Pure telemetry helpers: rate meters, byte/duration formatting. Shared by console + tests.

export function createMeter({ windowMs = 5000, now = () => Date.now() } = {}) {
  const samples = [];
  return {
    push(bytes, ts = now()) {
      if (!Number.isFinite(bytes) || bytes < 0) return;
      samples.push({ bytes, ts });
      const cutoff = ts - windowMs;
      while (samples.length && samples[0].ts < cutoff) samples.shift();
    },
    rate(ts = now()) {
      if (!samples.length) return 0;
      const cutoff = ts - windowMs;
      let sum = 0;
      for (const s of samples) if (s.ts >= cutoff) sum += s.bytes;
      const span = Math.min(windowMs, Math.max(1, ts - samples[0].ts));
      return Math.round((sum * 1000) / span);
    },
    last(ts = now()) {
      const cutoff = ts - windowMs;
      for (let i = samples.length - 1; i >= 0; i--) if (samples[i].ts >= cutoff) return samples[i];
      return null;
    },
    reset() { samples.length = 0; },
  };
}

export function countFps(ts, nowWindowMs = 2000) {
  // Closure helper: call with each frame timestamp, returns smoothed fps.
  const stamps = [];
  return (t) => {
    stamps.push(t);
    const cutoff = t - nowWindowMs;
    while (stamps.length && stamps[0] < cutoff) stamps.shift();
    if (stamps.length < 2) return 0;
    const span = Math.max(1, stamps[stamps.length - 1] - stamps[0]);
    return Math.round(((stamps.length - 1) * 1000) / span);
  };
}

export function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  const shown = v >= 100 || i === 0 || v % 1 === 0 ? Math.round(v) : v.toFixed(1);
  return shown + ' ' + units[i];
}

export function fmtRate(bytesPerSec) {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 kbps';
  const kbps = (bytesPerSec * 8) / 1000;
  if (kbps >= 1000) {
    const mbps = kbps / 1000;
    return (mbps % 1 === 0 ? String(mbps) : mbps.toFixed(1)) + ' Mbps';
  }
  return Math.round(kbps) + ' kbps';
}

export function fmtDuration(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (x) => String(x).padStart(2, '0');
  return h > 0 ? h + ':' + pad(m) + ':' + pad(s) : pad(m) + ':' + pad(s);
}

// Send gate for video frames: skip frames identical to the last one, but resend every keepAliveMs
// so the receiver's "live" dot and thumbnail stay fresh on a static screen.
export function createFrameGate({ keepAliveMs = 2500, now = () => Date.now() } = {}) {
  let lastHash = null;
  let lastSent = 0;
  return {
    shouldSend(hash, t = now()) {
      if (hash === lastHash && t - lastSent < keepAliveMs) return false;
      lastHash = hash;
      lastSent = t;
      return true;
    },
    reset() { lastHash = null; lastSent = 0; },
  };
}

// Cheap 32-bit FNV-1a hash of a byte buffer, hex string (fast, no crypto import).
export function fnv1aHex(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0') + ':' + bytes.length;
}
