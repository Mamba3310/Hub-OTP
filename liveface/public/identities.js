// Saved looks: face + lock + voice + room + ambience + swap sliders bundled under one name.
import { DEFAULT_SWAP, clamp, normalizeLock } from './faceswap.js';
import { normalizeVoice, allVoices } from './voicemod.js';
import { normalizeBg, bgLabel } from './backdrop.js';
import { normalizeAmbience } from './ambience.js';
import { normalizeFallback } from './routing.js';

export const MAX_IDENTITIES = 24;
export const LOOK_NAME_MAX = 28;

export function cleanLookName(raw) {
  const s = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim().slice(0, LOOK_NAME_MAX);
  return s || 'My look';
}

export function uniqueLookName(list, base) {
  const names = new Set((Array.isArray(list) ? list : []).map((i) => i && i.name).filter(Boolean));
  const root = cleanLookName(base);
  if (!names.has(root)) return root;
  for (let n = 2; n < 999; n++) {
    const suffix = ' ' + n;
    const name = (root.slice(0, LOOK_NAME_MAX - suffix.length).trim() + suffix);
    if (!names.has(name)) return name;
  }
  return root;
}

function normalizeSwap(input) {
  const out = { ...DEFAULT_SWAP };
  if (input && typeof input === 'object') {
    for (const k of Object.keys(DEFAULT_SWAP)) {
      const v = +input[k];
      if (Number.isFinite(v)) out[k] = v;
    }
  }
  out.strength = clamp(out.strength, 0, 1);
  out.feather = clamp(out.feather, 2, 36);
  out.colorMatch = clamp(out.colorMatch, 0, 1);
  out.texture = clamp(out.texture, 0, 1);
  out.smoothing = clamp(out.smoothing, 0, 0.95);
  out.expand = clamp(out.expand, 1, 1.2);
  return out;
}

// Snapshot of the current live settings; the face lock is keyed by the selected face, same as the stage.
export function captureLook(state = {}) {
  const faceId = typeof state.selectedFaceId === 'string' ? state.selectedFaceId : '';
  const lockKey = faceId || 'default';
  const locks = state.faceLocks && typeof state.faceLocks === 'object' ? state.faceLocks : {};
  return {
    faceId,
    lock: normalizeLock(locks[lockKey]),
    voice: {
      enabled: !(state.voice && state.voice.enabled === false),
      selected: (state.voice && typeof state.voice.selected === 'string' && state.voice.selected) || 'natural',
      settings: normalizeVoice(state.voice && state.voice.settings),
    },
    bg: typeof state.bg === 'string' && state.bg ? state.bg : 'camera',
    blur: Number.isFinite(+state.blur) ? clamp(+state.blur, 0, 1) : 0.45,
    ambience: normalizeAmbience(state.ambience),
    mirror: state.mirror !== false,
    swap: normalizeSwap(state.swap),
    fallback: normalizeFallback(state.fallback),
  };
}

export function normalizeIdentity(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id) return null;
  const look = { ...captureLook(raw), lock: normalizeLock(raw.lock) };
  const created = Number(raw.createdAt);
  const updated = Number(raw.updatedAt);
  return {
    id: raw.id.slice(0, 48),
    name: cleanLookName(raw.name),
    createdAt: Number.isFinite(created) && created > 0 ? created : 0,
    updatedAt: Number.isFinite(updated) && updated > 0 ? updated : (Number.isFinite(created) && created > 0 ? created : 0),
    ...look,
    faceId: typeof raw.faceId === 'string' ? raw.faceId.slice(0, 48) : look.faceId,
  };
}

export function makeIdentity(name, state, opts = {}) {
  const now = Number.isFinite(+opts.now) ? +opts.now : Date.now();
  return normalizeIdentity({
    id: opts.id || ('look-' + now.toString(36) + Math.random().toString(36).slice(2, 6)),
    name: cleanLookName(name),
    createdAt: now,
    updatedAt: now,
    ...captureLook(state),
  });
}

export function addIdentity(list, identity) {
  const clean = normalizeIdentity(identity);
  if (!clean) return Array.isArray(list) ? list.slice() : [];
  const rest = (Array.isArray(list) ? list : []).filter((i) => i && i.id !== clean.id);
  return [clean, ...rest].slice(0, MAX_IDENTITIES);
}

export function removeIdentity(list, id) {
  return (Array.isArray(list) ? list : []).filter((i) => i && i.id !== id);
}

export function renameIdentity(list, id, name) {
  return (Array.isArray(list) ? list : []).map((i) => (i && i.id === id ? { ...i, name: cleanLookName(name) } : i));
}

// Re-capture the live settings into an existing saved look, keeping its id, name and createdAt.
export function updateIdentity(list, id, state, now = Date.now()) {
  return (Array.isArray(list) ? list : []).map((i) => {
    if (!i || i.id !== id) return i;
    const next = normalizeIdentity({ ...captureLook(state), id: i.id, name: i.name, createdAt: i.createdAt, updatedAt: now });
    return next || i;
  });
}

export function findIdentity(list, id) {
  return (Array.isArray(list) ? list : []).find((i) => i && i.id === id) || null;
}

// The fields an identity overwrites on the stage state when applied.
export function identityPatch(identity, customBgIds = []) {
  const id = normalizeIdentity(identity);
  if (!id) return null;
  return {
    faceId: id.faceId,
    lockKey: id.faceId || 'default',
    lock: id.lock,
    voice: { enabled: id.voice.enabled, selected: id.voice.selected, settings: { ...id.voice.settings } },
    bg: normalizeBg(id.bg, customBgIds),
    blur: id.blur,
    ambience: { ...id.ambience },
    mirror: id.mirror,
    swap: { ...id.swap },
    fallback: id.fallback,
  };
}

// One-line card subtitle: face · voice · room.
export function describeIdentity(identity, opts = {}) {
  const id = normalizeIdentity(identity);
  if (!id) return '';
  const voices = allVoices(Array.isArray(opts.customVoices) ? opts.customVoices : []);
  const v = voices.find((x) => x.id === id.voice.selected);
  const face = opts.faceName || id.faceId || 'No face';
  const bg = bgLabel(id.bg, Array.isArray(opts.customBgs) ? opts.customBgs : []);
  // bgLabel returns the raw id for unknown images; show the saved custom name when given
  const bgName = id.bg.startsWith('img:') && opts.bgName ? opts.bgName : bg;
  return [face, v ? v.name : id.voice.selected || 'Custom voice', bgName].join(' · ');
}
