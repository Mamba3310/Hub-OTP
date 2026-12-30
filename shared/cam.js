// Camera live-view settings: per-mode capture profiles, hub aggregation and the
// adaptive frame pacer the agent uses to stay live on a busy link.

// Camera modes are independent of the screen quality preset: a webcam is small enough that
// motion smoothness matters more than raw resolution. 'smooth' favours frame rate,
// 'sharp' favours detail.
export const CAM_MODES = {
  smooth:   { label: 'Smooth',   fps: 20, jpeg: 68, size: '854x480' },
  balanced: { label: 'Balanced', fps: 15, jpeg: 78, size: '960x540' },
  hd:       { label: 'HD',       fps: 12, jpeg: 86, size: '1280x720' },
  sharp:    { label: 'Sharp',    fps: 8,  jpeg: 92, size: '1280x720' },
};
export const CAM_MODE_ORDER = ['smooth', 'balanced', 'hd', 'sharp'];
export const DEFAULT_CAM_MODE = 'smooth';

export function isCamMode(mode) {
  return typeof mode === 'string' && Object.prototype.hasOwnProperty.call(CAM_MODES, mode.toLowerCase());
}

export function normalizeCamMode(mode, fallback = DEFAULT_CAM_MODE) {
  const k = String(mode == null ? '' : mode).toLowerCase();
  return Object.prototype.hasOwnProperty.call(CAM_MODES, k) ? k : fallback;
}

export function camModeRank(mode) {
  const i = CAM_MODE_ORDER.indexOf(normalizeCamMode(mode));
  return i < 0 ? 1 : i + 1;
}

// Highest-ranked camera mode any watching console asked for wins (same rule as quality).
export function aggregateCamMode(modes) {
  let best = 0;
  for (const m of modes || []) {
    if (!isCamMode(m)) continue;
    best = Math.max(best, camModeRank(m));
  }
  return CAM_MODE_ORDER[best - 1] || DEFAULT_CAM_MODE;
}

// Resolve what the agent should actually capture for the camera.
// mode given  -> the mode profile, capped by CLI limits (maxFps / maxQuality / size override).
// mode absent -> legacy behaviour (preset quality/fps capped by CLI limits), so old consoles
// and old hubs behave exactly as before.
export function resolveCamStream({ mode, presetFps = 8, presetQuality = 'lan', maxFps = 30, maxQuality = 95, size = '' } = {}) {
  const jpegForPreset = (q) => {
    if (typeof q === 'number' && Number.isFinite(q)) return Math.max(20, Math.min(95, Math.round(q)));
    const P = { ultra: 95, lan: 85, wan: 55, low: 35 };
    const k = String(q || '').toLowerCase();
    return P[k] || P.lan;
  };
  const presetQ = jpegForPreset(presetQuality);
  const capFps = Math.max(1, Math.min(30, Number(maxFps) || 30));
  const capJpeg = Math.max(20, Math.min(96, Number(maxQuality) || 95));
  if (!isCamMode(mode)) {
    return {
      mode: null,
      fps: Math.max(1, Math.min(capFps, Number(presetFps) || 8)),
      quality: Math.min(presetQ, capJpeg),
      size: String(size || ''),
    };
  }
  const key = normalizeCamMode(mode);
  const p = CAM_MODES[key];
  return {
    mode: key,
    fps: Math.max(1, Math.min(capFps, p.fps)),
    quality: Math.min(p.jpeg, capJpeg),
    size: String(size || p.size),
  };
}

// Stream keys ('cam', 'screen:<index>') a watch request should keep alive. Used by the agent to
// stop streams a console turned off — including the camera (so its hardware LED releases).
export function wantedStreamKeys({ cam = false, screens = [], camOff = false } = {}) {
  const keys = new Set();
  if (cam && !camOff) keys.add('cam');
  for (const i of screens || []) {
    const n = Number(i);
    if (Number.isInteger(n) && n >= 0) keys.add('screen:' + n);
  }
  return keys;
}

// Per-stream send budget when the camera and the screens share one agent socket.
// A webcam frame is ~30 KB and is watched for motion; a ULTRA screen frame is 10-50x bigger.
// When the link backs up the screens must yield (pace down, then stop) so the camera keeps its
// frame rate and the click/press replies are not stuck behind a flood of screen JPEGs.
// maxBacklog is the shared socket queue above which that stream sends nothing at all.
export const STREAM_BUDGETS = {
  cam:    { maxBacklog: 768 * 1024, highBytes: 160 * 1024, stepMs: 8,  maxExtraMs: 60,  decayMs: 8 },
  screen: { maxBacklog: 320 * 1024, highBytes: 96 * 1024,  stepMs: 25, maxExtraMs: 320, decayMs: 8 },
};

// Pacer for one stream kind: same contract as createPacer, budget defaults picked per kind.
export function streamPacer(kind, targetFps, opts = {}) {
  const budget = STREAM_BUDGETS[kind === 'screen' ? 'screen' : 'cam'];
  return createPacer({ targetFps, ...budget, ...opts });
}

// Decide whether a freshly captured frame should go out now.
// Screens stop earlier than the camera on a busy socket (screen budget < cam budget), so a slow
// uplink degrades the screens' frame rate while the live cam and input stay responsive.
export function shouldSendFrame({ kind = 'cam', backlog = 0, pacer = null, now = Date.now(), budgets = STREAM_BUDGETS } = {}) {
  const b = budgets[kind === 'screen' ? 'screen' : 'cam'] || budgets.cam;
  if ((Number(backlog) || 0) > b.maxBacklog) return { keep: false, reason: 'backlog' };
  if (pacer && !pacer.check(backlog, now).keep) return { keep: false, reason: 'pace' };
  return { keep: true, reason: 'ok' };
}

// Adaptive frame pacer: sends every frame while the socket is clear, then stretches the
// minimum gap between frames as the send queue builds up (drops the oldest-queued frames
// before they add latency), and relaxes back once the link drains. Pure + injectable clock.
export function createPacer({ targetFps = 15, highBytes = 192 * 1024, stepMs = 15, maxExtraMs = 180, decayMs = 6, now = () => Date.now() } = {}) {
  const baseMs = 1000 / Math.max(1, Number(targetFps) || 15);
  let extraMs = 0;
  let lastAt = -Infinity;
  return {
    check(backlog = 0, t = now()) {
      if ((Number(backlog) || 0) > highBytes) extraMs = Math.min(maxExtraMs, extraMs + stepMs);
      else if (extraMs > 0) extraMs = Math.max(0, extraMs - decayMs);
      const gap = baseMs * 0.85 + extraMs;
      if (t - lastAt < gap) return { keep: false, extraMs };
      lastAt = t;
      return { keep: true, extraMs };
    },
    get extraMs() { return extraMs; },
    get effectiveFps() { return Math.round((1000 / (baseMs + extraMs)) * 10) / 10; },
    reset() { extraMs = 0; lastAt = -Infinity; },
  };
}
