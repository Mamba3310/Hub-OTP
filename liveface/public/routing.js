// LiveFace call-routing helpers (pure, shared by browser and node tests):
// virtual-cable detection, output picking, audio delay, adaptive fps and tracking-drop fade.

export const ROUTING_DEFAULTS = { sinkId: '', autoCable: true, monitor: true, delayMs: 0 };

export const FALLBACKS = [
  { id: 'fade', name: 'Fade to camera', hint: 'swap fades out smoothly when the face is lost' },
  { id: 'hold', name: 'Hold last swap', hint: 'keeps the last swapped frame position until the face is back' },
  { id: 'cut', name: 'Cut to camera', hint: 'drops straight back to the raw camera' },
];

export const FADE_MS = 240;
export const MIN_FPS = 12;
export const MAX_DELAY_MS = 400;

// Match order matters: the most specific cable names come first.
export const VIRTUAL_CABLE_PATTERNS = [
  { brand: 'VoiceMeeter', re: /voicemeeter/i },
  { brand: 'BlackHole', re: /blackhole/i },
  { brand: 'Soundflower', re: /soundflower/i },
  { brand: 'Loopback', re: /loopback audio/i },
  { brand: 'Wave Link', re: /wave link/i },
  { brand: 'OBS', re: /obs.*virtual|virtual.*obs/i },
  { brand: 'VB-Cable', re: /\bCABLE[ -]?(Input|Output|A|B)?\b|\bVB-?Cable\b/i },
  { brand: 'Virtual audio', re: /virtual (audio|cable|mic|speaker|sound)/i },
];

// Rank order for auto-pick: the sink side apps should write into wins.
const CABLE_PRIORITY = [
  /\bCABLE Input\b/i,
  /VoiceMeeter (Input|Aux)/i,
  /BlackHole 2ch/i,
  /\bCABLE (A|B|Output)\b/i,
  /\bInput\b/i,
];
function cableRank(label) {
  for (let i = 0; i < CABLE_PRIORITY.length; i++) if (CABLE_PRIORITY[i].test(label)) return i;
  return CABLE_PRIORITY.length;
}

export function classifyOutput(device = {}) {
  if (!device || typeof device !== 'object') device = {};
  const label = String(device.label || device.name || '').trim();
  const deviceId = String(device.deviceId || '');
  const output = !device.kind || device.kind === 'audiooutput';
  for (const p of VIRTUAL_CABLE_PATTERNS) {
    if (p.re.test(label)) return { deviceId, label, virtual: true, brand: p.brand, output };
  }
  return { deviceId, label, virtual: false, brand: '', output };
}

// Audio outputs with virtual cables first (and flagged), default device excluded.
export function listOutputs(devices = []) {
  const seen = new Set();
  const out = [];
  for (const d of Array.isArray(devices) ? devices : []) {
    if (!d || (d.kind && d.kind !== 'audiooutput')) continue;
    const c = classifyOutput(d);
    if (!c.deviceId || seen.has(c.deviceId)) continue;
    seen.add(c.deviceId);
    out.push(c);
  }
  return out.sort((a, b) => (Number(b.virtual) - Number(a.virtual)) || (cableRank(a.label) - cableRank(b.label)) || a.label.localeCompare(b.label));
}

export function pickCableOutput(devices = [], currentId = '') {
  const outs = listOutputs(devices);
  if (currentId) {
    const cur = outs.find((o) => o.deviceId === currentId && o.virtual);
    if (cur) return cur.deviceId;
  }
  // listOutputs already puts the cable's "Input" side first.
  const virtual = outs.filter((o) => o.virtual);
  return virtual.length ? virtual[0].deviceId : '';
}

export function outputLabel(device) {
  if (!device) return 'System default';
  return device.label || 'Output device';
}

export function normalizeRouting(input = {}) {
  const out = { ...ROUTING_DEFAULTS };
  if (!input || typeof input !== 'object') return out;
  if (typeof input.sinkId === 'string') out.sinkId = input.sinkId.slice(0, 200);
  if (typeof input.autoCable === 'boolean') out.autoCable = input.autoCable;
  if (typeof input.monitor === 'boolean') out.monitor = input.monitor;
  const ms = Number(input.delayMs);
  if (Number.isFinite(ms)) out.delayMs = Math.min(MAX_DELAY_MS, Math.max(0, Math.round(ms)));
  return out;
}

export function delaySeconds(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return 0;
  return Math.min(MAX_DELAY_MS, Math.max(0, Math.round(n))) / 1000;
}

export function normalizeFallback(id) {
  return FALLBACKS.some((f) => f.id === id) ? id : 'fade';
}

// Adaptive fps: drop the run rate when frames cost more than the budget, climb back when there is headroom.
export function nextAdaptiveFps({ current, target, frameMs, min = MIN_FPS } = {}) {
  const tgt = Math.max(1, Math.round(Number(target) || 24));
  const lo = Math.min(min, tgt);
  let cur = Math.round(Number(current) || tgt);
  cur = Math.min(tgt, Math.max(lo, cur));
  const ms = Number(frameMs);
  if (!Number.isFinite(ms) || ms <= 0) return cur;
  const budget = 1000 / cur;
  if (ms > budget * 0.9) return Math.max(lo, Math.floor(cur * 0.8));
  if (ms < budget * 0.45 && cur < tgt) return Math.min(tgt, cur + 2);
  return cur;
}

// Tracking-drop transition: 1 = full swap, 0 = raw camera.
export function nextSwapAlpha(current, faceActive, dtMs, fallback = 'fade') {
  const cur = Math.min(1, Math.max(0, Number(current) || 0));
  const mode = normalizeFallback(fallback);
  if (mode === 'cut') return faceActive ? 1 : 0;
  if (mode === 'hold') return faceActive ? 1 : cur;
  const step = Math.max(0, Number(dtMs) || 0) / FADE_MS;
  return faceActive ? Math.min(1, cur + step) : Math.max(0, cur - step);
}

export function formatDelay(ms) {
  const n = Math.round(Number(ms) || 0);
  return n > 0 ? n + ' ms' : 'off';
}
