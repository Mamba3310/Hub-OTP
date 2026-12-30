// LiveFace stage: camera -> MediaPipe landmarks -> mesh swap -> canvas; mic -> AudioWorklet voice chain.
import { OVAL, DEFAULT_SWAP, clamp, polyBBox, mapLandmarks, smoothPoints, convexHull, delaunay, indexTriangles, regionStats, makeColorMap, composeLayer, warpFace, paintMask, signedArea, LOCK_DEFAULTS, normalizeLock, applyFaceLock, faceFrame, faceLockGuide, isLockCustomized } from './faceswap.js';
import { VOICE_DEFAULTS, VOICE_GROUPS, normalizeVoice, chainSpecs, workletParams, estimateF0, estimateBrightness, sampleToVoice, sanitizePreset, allVoices, voicesInGroup } from './voicemod.js';
import { BACKDROPS, BACKDROP_GROUPS, MAX_CUSTOM_BGS, isImageBg, imageBgId, customBgKey, normalizeBg, bgLabel, blurDims, sanitizeCustomBg, addCustomBg, paintScene, backdropsInGroup } from './backdrop.js';
import { AMBIENCE, AMBIENCE_GROUPS, normalizeAmbience, ambienceInGroup, ambienceLabel, createAmbienceEngine } from './ambience.js';
import { ROUTING_DEFAULTS, normalizeRouting, listOutputs, pickCableOutput, delaySeconds, normalizeFallback, nextAdaptiveFps, nextSwapAlpha, formatDelay } from './routing.js';
import { MAX_IDENTITIES, cleanLookName, uniqueLookName, makeIdentity, addIdentity, removeIdentity, updateIdentity, findIdentity, identityPatch, describeIdentity, normalizeIdentity } from './identities.js';
import { createMediaStore } from './storage.js';
import { createClipRecorder, recorderAvailable, formatClipTime, formatClipSize, normalizeTrim, trimmedName, addClip, removeClip, mp4Supported } from './recorder.js';
import { drawQRCanvas } from './qr.js';
import { SOUNDBOARD, normalizeFx, createSoundboard, duckLevel } from './soundboard.js';
import { normalizeDuo, lockKeyFor, pickSecondFace, orderFaces, assignFaces } from './duo.js';
import { WIZARD_VERSION, WIZARD_STEPS, QUICK_FACES, QUICK_VOICES, QUICK_BACKGROUNDS, shouldShowWizard, clampWizardStep, nextWizardStep, prevWizardStep, isLastWizardStep, wizardChecklist, wizardSummary } from './wizard.js';
import { VIDEO_DEFAULTS, normalizeVideoSettings, isVideoFile, effectiveVideoGain, clampSeekMs, seekFraction, formatVideoTime, playbackAfterEnded, speedLabel } from './videosource.js';

const $ = (id) => document.getElementById(id);
const camEl = $('video');
let video = camEl;
const stage = $('stage');
const sctx = stage.getContext('2d', { alpha: false });

// ---------- constants ----------
// 15 women (preset1..15) + 15 men (preset16..30), AI-generated headshots.
const WOMEN_NAMES = ['Mei', 'Amara', 'Elena', 'Priya', 'Sofia', 'Noor', 'Chloe', 'Hannah', 'Lina', 'Zara', 'Keiko', 'Lucia', 'Grace', 'Nadia', 'Aisha'];
const MEN_NAMES = ['Daniel', 'Marcus', 'Arjun', 'Kenji', 'Liam', 'Omar', 'Mateo', 'Andre', 'Ethan', 'Ravi', 'Noah', 'Samir', 'Lucas', 'Jamal', 'Victor'];
const BUILTIN_FACES = [
  ...WOMEN_NAMES.map((name, i) => ({ id: 'preset' + (i + 1), name, tag: 'women', url: './presets/preset' + (i + 1) + '.png' })),
  ...MEN_NAMES.map((name, i) => ({ id: 'preset' + (i + 16), name, tag: 'men', url: './presets/preset' + (i + 16) + '.png' })),
];
const STORE_KEY = 'liveface.v1';
const VENDOR = './vendor/mediapipe/';
const isStageWindow = new URLSearchParams(location.search).get('stage') === '1';

// ---------- persistent state ----------
function loadStore() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY) || '{}') || {}; } catch { return {}; }
}
function saveStore() {
  const data = {
    swap: state.swap, mirror: state.mirror, bg: state.bg, blur: state.blur,
    // once IndexedDB is holding the photos, keep the localStorage payload small
    customBgs: state.mediaStored ? [] : state.customBgs,
    fps: state.fps, res: state.res,
    selectedFace: state.selectedFaceId, customFaces: state.mediaStored ? [] : state.customFaces,
    voice: { enabled: state.voice.enabled, settings: state.voice.settings, custom: state.voice.custom, selected: state.voice.selected },
    ambience: state.ambience,
    micId: state.micId,
    routing: state.routing,
    adaptive: state.adaptive,
    fallback: state.fallback,
    faceLocks: state.faceLocks,
    obs: state.obs,
    identities: state.identities,
    selectedLook: state.selectedLook,
    wizardVersion: state.wizardVersion,
    video: state.video,
    duo: state.duo,
    fx: state.fx,
    recFormat: state.recFormat,
  };
  try { localStorage.setItem(STORE_KEY, JSON.stringify(data)); } catch { /* quota */ }
}

const saved = loadStore();
const state = {
  swap: { ...DEFAULT_SWAP, ...(saved.swap || {}) },
  swapOn: true,
  mirror: saved.mirror !== false,
  bg: saved.bg || 'camera',
  blur: typeof saved.blur === 'number' && Number.isFinite(saved.blur) ? clamp(saved.blur, 0, 1) : 0.45,
  customBgs: (Array.isArray(saved.customBgs) ? saved.customBgs : []).map(sanitizeCustomBg).filter(Boolean).slice(0, MAX_CUSTOM_BGS),
  bgImages: new Map(),
  fps: Number(saved.fps) || 24,
  res: saved.res || '1280x720',
  selectedFaceId: saved.selectedFace || '',
  faceFilter: 'all',
  voiceFilter: 'all',
  bgFilter: 'all',
  ambGroup: 'all',
  ambience: normalizeAmbience(saved.ambience),
  routing: normalizeRouting(saved.routing),
  adaptive: saved.adaptive !== false,
  fallback: normalizeFallback(saved.fallback),
  obs: {
    host: (saved.obs && typeof saved.obs.host === 'string' && saved.obs.host) || '127.0.0.1',
    port: Number(saved.obs && saved.obs.port) || 4455,
    password: (saved.obs && typeof saved.obs.password === 'string') ? saved.obs.password : '',
  },
  outputs: [],
  sinkApplied: false,
  sinkError: '',
  runFps: Number(saved.fps) || 24,
  swapAlpha: 0,
  holdNorm: null,
  lastRenderAt: 0,
  shareStream: null,
  shareInfo: null,
  obsStatus: null,
  customFaces: Array.isArray(saved.customFaces) ? saved.customFaces.slice(0, 24) : [],
  faceLocks: (saved.faceLocks && typeof saved.faceLocks === 'object' && !Array.isArray(saved.faceLocks)) ? saved.faceLocks : {},
  slots: [],
  prepared: new Map(),
  source: null,
  latestNorm: null,
  smoothPts: null,
  lostFrames: 0,
  faceActive: false,
  trackLabel: '',
  micId: saved.micId || '',
  voice: {
    enabled: saved.voice ? saved.voice.enabled !== false : true,
    settings: normalizeVoice(saved.voice && saved.voice.settings),
    custom: (saved.voice && Array.isArray(saved.voice.custom) ? saved.voice.custom : []).map(sanitizePreset).filter(Boolean),
    selected: (saved.voice && saved.voice.selected) || 'natural',
  },
  cameraOn: false,
  renderCount: 0,
  fpsShown: 0,
  perf: { detect: 0, render: 0 },
  identities: (Array.isArray(saved.identities) ? saved.identities : []).map(normalizeIdentity).filter(Boolean).slice(0, MAX_IDENTITIES),
  selectedLook: typeof saved.selectedLook === 'string' ? saved.selectedLook : '',
  wizardVersion: Number(saved.wizardVersion) || 0,
  mediaMode: 'local',
  mediaStored: false,
  clip: null,
  wizardOpen: false,
  wizardStep: 0,
  video: normalizeVideoSettings(saved.video),
  videoName: '',
  videoOn: false,
  videoPaused: false,
  duo: normalizeDuo(saved.duo),
  duoSource: null,
  latestNorm2: null,
  holdNorm2: null,
  smoothPts2: null,
  lostFrames2: 0,
  faceActive2: false,
  swapAlpha2: 0,
  fx: normalizeFx(saved.fx),
  pttHeld: false,
  duckNow: 1,
  recFormat: saved.recFormat === 'mp4' ? 'mp4' : 'webm',
  clips: [],
  clipId: 0,
  trimBusy: false,
  micRms: 0,
  presenceSent: false,
  presenceTimer: 0,
  presenceWarned: false,
};
const media = createMediaStore();
state.bg = normalizeBg(state.bg, state.customBgs.map((b) => b.id));

// ---------- Hub session (embedded under /liveface/): role + capabilities ----------
// Standalone LiveFace has no session endpoint (404) and keeps full local control.
const hub = {
  mode: 'local', role: '', name: '', kind: '', grant: '',
  caps: { view: true, control: true, admin: true },
};
let urlToken = '';
try { urlToken = new URL(location.href).searchParams.get('token') || ''; } catch { /* sandboxed */ }

function hubHeaders(extra = {}) {
  return urlToken ? { ...extra, 'x-swift-token': urlToken } : { ...extra };
}

function applySessionJson(j) {
  hub.mode = 'hub'; hub.role = j.role || ''; hub.name = j.name || ''; hub.kind = j.kind || '';
  hub.grant = typeof j.grant === 'string' ? j.grant : '';
  hub.caps = { view: !!(j.caps && j.caps.view), control: !!(j.caps && j.caps.control), admin: !!(j.caps && j.caps.admin) };
  hub.access = j.livefaceAccess || null;
}

async function fetchSession() {
  try {
    const res = await fetch('./api/session', { cache: 'no-store', credentials: 'same-origin', headers: hubHeaders() });
    if (!res.ok) return { ok: false, status: res.status };
    const j = await res.json();
    if (!j || !j.ok) return { ok: false, status: res.status };
    return { ok: true, j };
  } catch { return { ok: false, status: 0 }; }
}

async function loadSession() {
  const r = await fetchSession();
  if (r.ok) { applySessionJson(r.j); return; }
  if (r.status === 401 || r.status === 403) {
    hub.mode = 'locked'; hub.error = 'sign in through Hub';
    hub.caps = { view: false, control: false, admin: false };
  }
  // standalone/local server: full control
}

// Hub Stage can be switched off for this token while the page is open (or before the model
// finishes loading). Poll ./api/session while it is off, and repair the stage — model +
// presence — the moment an admin turns Stage back on, without a manual reload.
let recoverTimer = 0;
function startRecover() {
  if (recoverTimer || hub.mode !== 'hub') return;
  recoverTimer = setInterval(() => { refreshSession({ auto: true }); }, 3000);
}
function stopRecover() {
  if (recoverTimer) { clearInterval(recoverTimer); recoverTimer = 0; }
}

async function refreshSession({ announce = false, auto = false } = {}) {
  if (hub.mode !== 'hub') return hub.caps.view;
  const wasOff = !hub.caps.view;
  const r = await fetchSession();
  if (!r.ok) return false;
  if (!(r.j.caps && r.j.caps.view)) {
    applySessionJson(r.j);
    applySessionUI();
    if (!modelsReady) markModelBlocked();
    startRecover();
    return false;
  }
  applySessionJson(r.j);
  stopRecover();
  state.presenceWarned = false;
  applySessionUI();
  if (wasOff) {
    if (!auto || announce) toast('LiveFace stage is back on — restoring', 2600);
    retryModels().catch(() => {});
    pushPresence(true);
  }
  return true;
}

// Clean stage address; under the Hub it carries a signed grant so OBS/CEF can authenticate.
function stageLink(extra = 'stage=1') {
  const u = new URL('./', location.href);
  u.search = '?' + extra;
  if (hub.mode === 'hub' && hub.grant) u.searchParams.set('grant', hub.grant);
  return u.toString();
}

function syncStageLinkUI() {
  const link = stageLink('stage=1');
  if (els['stage-link-in'] && els['stage-link-in'].value !== link) els['stage-link-in'].value = link;
  if (els['qr-box'] && !els['qr-box'].hidden && els['qr-stage']) {
    try { drawQRCanvas(els['qr-stage'], link); } catch { /* too long for QR */ }
  }
}

const OBS_CONTROL_IDS = ['btn-obs-setup', 'btn-obs-cam-on', 'btn-obs-cam-off', 'btn-obs-status', 'wiz-obs-setup', 'wiz-obs-cam'];
function applySessionUI() {
  const pill = els['st-role'];
  if (pill) {
    pill.hidden = false;
    if (hub.mode === 'hub') {
      if (!hub.caps.view) {
        pill.textContent = 'hub · stage off';
        pill.className = 'pill bad click';
        pill.title = 'LiveFace stage access is turned off for this token in the Hub console — click to check again';
      } else {
        pill.textContent = 'hub · ' + (hub.role || 'user') + (hub.name ? ' · ' + hub.name : '');
        pill.className = 'pill ' + (hub.caps.control ? 'ok' : 'warn');
        pill.title = 'LiveFace access follows your Hub role — ' + (hub.caps.control ? 'OBS control enabled' : 'view only, OBS needs Operator or Admin');
      }
    } else if (hub.mode === 'locked') {
      pill.textContent = 'hub · sign-in needed';
      pill.className = 'pill bad';
      pill.title = 'Reopen LiveFace from the Hub with your access token';
    } else {
      pill.hidden = true;
    }
  }
  for (const id of OBS_CONTROL_IDS) {
    const el = els[id];
    if (!el) continue;
    el.disabled = !hub.caps.control;
    el.title = hub.caps.control ? '' : 'Needs an Operator or Admin access token';
  }
  if (els['btn-obs-preset']) {
    els['btn-obs-preset'].title = !hub.caps.view ? 'Reopen LiveFace from the Hub first' : '';
  }
}

function obsDeniedMessage() {
  if (!hub.caps.view) return 'Hub session expired or stage access is off — reopen LiveFace from the Hub';
  return 'OBS control needs an Operator or Admin access token';
}

// ---------- Hub presence (shows "on LiveFace" + clean stage in the Hub fleet rail) ----------
function presenceFace() {
  const nameOf = (id) => { const s = slotList().find((x) => x.id === id); return s ? s.name : ''; };
  const primary = nameOf(state.selectedFaceId) || window.LiveFace && window.LiveFace.sourceName || '';
  if (state.duo.enabled) {
    const second = nameOf(state.duo.faceId);
    return [primary, second].filter(Boolean).join(' + ');
  }
  return primary;
}
async function pushPresence(active = true) {
  try {
    const res = await fetch('./api/presence', {
      method: 'POST', credentials: 'same-origin',
      headers: hubHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ active, stage: isStageWindow, cameraOn: state.cameraOn, face: presenceFace(), faces: state.duo.enabled ? 2 : 1 }),
    });
    if (res.status === 401 || res.status === 403) {
      if (hub.mode === 'hub') {
        const wasOn = hub.caps.view;
        hub.caps.view = false;
        hub.caps.control = false;
        applySessionUI();
        if (!modelsReady) markModelBlocked();
        if (wasOn && !state.presenceWarned) { state.presenceWarned = true; toast('LiveFace stage was turned off — turn Stage on under Operators in the Hub console; this page resumes by itself', 4600); }
        startRecover();
      }
      hub.presence = false;
      return;
    }
    if (res.ok) {
      state.presenceSent = true; hub.presence = true;
      if (hub.mode === 'hub' && !hub.caps.view) refreshSession({ announce: true });
    } else hub.presence = false;
  } catch { hub.presence = false; }
}
function startPresence() {
  if (state.presenceTimer) return;
  pushPresence(true);
  state.presenceTimer = setInterval(() => { pushPresence(true); }, 15000);
}
function stopPresence() {
  if (state.presenceTimer) { clearInterval(state.presenceTimer); state.presenceTimer = 0; }
  try {
    const body = new Blob([JSON.stringify({ active: false })], { type: 'application/json' });
    if (navigator.sendBeacon) navigator.sendBeacon('./api/presence', body);
    else fetch('./api/presence', { method: 'POST', credentials: 'same-origin', keepalive: true, headers: hubHeaders({ 'content-type': 'application/json' }), body: JSON.stringify({ active: false }) }).catch(() => {});
  } catch { /* ignore */ }
}
function nudgePresence() {
  if (state.presenceTimer) pushPresence(true);
}

// ---------- dom shortcuts ----------
const els = {};
for (const id of ['st-role', 'btn-cam', 'btn-swap', 'st-model', 'st-track', 'st-fps', 'btn-stage', 'btn-help', 'btn-help-close',
  'stage-empty', 'toast', 's-strength', 'v-strength', 's-feather', 'v-feather', 's-texture', 'v-texture',
  's-color', 'v-color', 's-smooth', 'v-smooth', 'faces', 'face-file', 'btn-snap', 'face-tip', 'face-filter', 'face-count',
  'btn-voice', 'meter-bar', 'sel-mic', 'voices', 'voice-name', 'btn-save-voice', 'voice-file', 'btn-reset-voice',
  'voice-sliders', 'sel-res', 'sel-fps', 'sel-bg', 'sel-mirror', 'btn-popout', 'btn-full', 'help', 'rail',
  'bg-grid', 'bg-file', 's-blur', 'v-blur', 'blur-wrap', 'bg-filter', 'voice-filter', 'voice-count',
  'btn-amb', 's-ambvol', 'v-ambvol', 'ambvol-wrap', 'amb-groups', 'amb-list',
  'sel-fallback', 'chk-adaptive', 'sel-out', 'btn-out-refresh', 'chk-autocable', 'chk-monitor',
  's-delay', 'v-delay', 'delay-wrap', 'st-out', 'btn-share', 'btn-share-stop', 'share-box', 'share-preview', 'share-info',
  'obs-host', 'obs-port', 'obs-pass', 'btn-obs-setup', 'btn-obs-cam-on', 'btn-obs-cam-off', 'btn-obs-status', 'btn-obs-preset', 'st-obs',
  'st-lock', 'lock-mode', 'lock-edit', 'lock-tip', 'btn-lock-reset', 's-lock-scale', 'v-lock-scale', 's-lock-stretch', 'v-lock-stretch',
  's-lock-x', 'v-lock-x', 's-lock-y', 'v-lock-y', 's-lock-rot', 'v-lock-rot', 'btn-lock-flip', 'btn-lock-all', 'lock-guide',
  'btn-rec', 'st-rec', 'btn-rec2', 'lnk-rec-dl', 'rec-box', 'rec-preview', 'rec-info',
  'look-name', 'btn-save-look', 'looks', 'look-count',
  'wizard', 'wiz-close', 'wiz-dots', 'wiz-count', 'wiz-title', 'wiz-blurb', 'wiz-cam', 'wiz-cam-state', 'wiz-checks',
  'wiz-faces', 'wiz-face-file', 'wiz-face-name', 'wiz-voices', 'wiz-bgs', 'wiz-obs-setup', 'wiz-obs-cam', 'wiz-obs-state',
  'wiz-share', 'wiz-rec', 'wiz-summary', 'wiz-skip', 'wiz-back', 'wiz-next', 'btn-help-wizard',
  'vid-state', 'vid-file', 'btn-vid-play', 'btn-vid-stop', 'vid-seek', 'vid-time', 'btn-vid-loop', 'btn-vid-mute',
  's-vidvol', 'v-vidvol', 'sel-vid-speed', 'vid-tip',
  'btn-duo', 'sel-face2', 'chk-ptt', 'btn-ptt', 'st-ptt', 'chk-duck', 's-duck', 'v-duck', 's-sfxvol', 'v-sfxvol', 'sb-pads',
  'stage-link-in', 'btn-stage-copy', 'btn-stage-open', 'btn-qr-toggle', 'qr-box', 'qr-stage', 'qr-note',
  'sel-rec-format', 'trim-box', 'trim-start', 'trim-end', 'trim-start-v', 'trim-end-v', 'btn-trim', 'trim-info',
  'clip-list', 'clip-count']) els[id] = $(id);

let toastTimer = 0;
function toast(msg, ms = 2600) {
  els.toast.textContent = msg;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { els.toast.hidden = true; }, ms);
}

// ---------- model ----------
let vision = null;
let videoLandmarker = null;
let imageLandmarker = null;
let segmenter = null;
let segmenterFailed = false;
let modelsReady = false;

let modelsLoading = null;
function initModels() {
  if (modelsReady) return Promise.resolve();
  if (modelsLoading) return modelsLoading;
  modelsLoading = loadModels().finally(() => { modelsLoading = null; });
  return modelsLoading;
}

// Why did the model not load? Under the Hub a token whose Stage access is off gets 403 on
// every vendor file — a permission state, not a broken install, so it gets its own message.
async function classifyModelFailure() {
  try {
    const res = await fetch(VENDOR + 'face_landmarker.task', { method: 'HEAD', cache: 'no-store', credentials: 'same-origin', headers: hubHeaders() });
    if (res.status === 401 || res.status === 403) return 'stage';
  } catch { /* network error */ }
  try {
    const r = await fetchSession();
    if (r.ok && r.j.caps && !r.j.caps.view) return 'stage';
  } catch { /* standalone */ }
  return 'other';
}

function markModelBlocked() {
  if (!els['st-model']) return;
  els['st-model'].textContent = 'model blocked · stage off';
  els['st-model'].classList.remove('ok');
  els['st-model'].classList.add('bad', 'click');
  els['st-model'].title = 'Hub has LiveFace stage turned off for this token — turn Stage on under Operators in the Hub console. Retries automatically; click to check now.';
}

// Retry the model (pill click, or when Stage comes back on). Re-checks the Hub session first
// so a stage-off token gets a fresh permission answer before downloading 4 MB again.
async function retryModels() {
  if (modelsReady) return true;
  if (hub.mode === 'hub' && !hub.caps.view) {
    const on = await refreshSession({ announce: true });
    if (!on) { markModelBlocked(); applySessionUI(); toast('LiveFace stage is still off for this token — turn Stage on under Operators in the Hub console', 3600); return false; }
  }
  try { await initModels(); return true; } catch { return false; }
}

async function loadModels() {
  els['st-model'].classList.remove('bad', 'ok');
  els['st-model'].title = 'Click to reload the face model';
  els['st-model'].textContent = 'loading model…';
  try {
    const { FaceLandmarker, FilesetResolver } = await import('./vendor/mediapipe/vision_bundle.mjs');
    vision = await FilesetResolver.forVisionTasks(VENDOR + 'wasm');
    const opts = (mode) => ({
      baseOptions: { modelAssetPath: VENDOR + 'face_landmarker.task', delegate: 'GPU' },
      runningMode: mode, numFaces: 2,
      minFaceDetectionConfidence: 0.5, minFacePresenceConfidence: 0.5, minTrackingConfidence: 0.5,
    });
    const mk = async (mode) => {
      try { return await FaceLandmarker.createFromOptions(vision, opts(mode)); } catch (err) {
        console.warn('GPU landmarker failed, falling back to CPU', err);
        const o = opts(mode); o.baseOptions.delegate = 'CPU';
        return await FaceLandmarker.createFromOptions(vision, o);
      }
    };
    videoLandmarker = await mk('VIDEO');
    imageLandmarker = await mk('IMAGE');
    modelsReady = true;
    els['st-model'].textContent = 'model ready';
    els['st-model'].classList.remove('bad');
    els['st-model'].classList.add('ok');
  } catch (err) {
    console.error(err);
    let why = 'other';
    try { why = await classifyModelFailure(); } catch { /* ignore */ }
    els['st-model'].classList.remove('ok');
    els['st-model'].classList.add('bad', 'click');
    if (why === 'stage') {
      hub.caps.view = false; hub.caps.control = false;
      applySessionUI();
      markModelBlocked();
      toast('Hub stage access is off for this token — turn Stage on under Operators in the Hub console. This page retries by itself.', 5200);
      if (hub.mode === 'hub') startRecover();
    } else {
      els['st-model'].textContent = 'model failed — click to retry';
      els['st-model'].title = 'Face model failed to load — click to try again.';
      toast('Face model failed to load — check the vendor/mediapipe files, then click the model pill to retry.', 4200);
    }
    throw err;
  }
}

let segmenterStarting = false;
async function initSegmenter() {
  if (segmenter || segmenterFailed || segmenterStarting) return;
  segmenterStarting = true;
  try {
    const { ImageSegmenter } = await import('./vendor/mediapipe/vision_bundle.mjs');
    // CPU delegate: the 250 KB selfie model runs in a couple of ms and never hangs on GPU init.
    segmenter = await ImageSegmenter.createFromOptions(vision, {
      baseOptions: { modelAssetPath: VENDOR + 'selfie_segmenter.tflite', delegate: 'CPU' },
      runningMode: 'VIDEO', outputConfidenceMasks: true, outputCategoryMask: false,
    });
  } catch (err) {
    console.warn('segmenter unavailable', err);
    segmenterFailed = true;
  } finally {
    segmenterStarting = false;
  }
}

// ---------- canvases ----------
let layerCanvas, layerCtx, maskCanvas, maskCtx, tmpCanvas, tmpCtx, segMaskCanvas, maskTmpCanvas, maskTmpCtx;
function setupCanvases() {
  const [w, h] = state.res.split('x').map(Number);
  stage.width = w; stage.height = h;
  layerCanvas = document.createElement('canvas'); layerCanvas.width = w; layerCanvas.height = h; layerCtx = layerCanvas.getContext('2d');
  maskCanvas = document.createElement('canvas'); maskCanvas.width = w; maskCanvas.height = h; maskCtx = maskCanvas.getContext('2d');
  tmpCanvas = document.createElement('canvas'); tmpCanvas.width = w; tmpCanvas.height = h; tmpCtx = tmpCanvas.getContext('2d');
  maskTmpCanvas = document.createElement('canvas'); maskTmpCanvas.width = w; maskTmpCanvas.height = h; maskTmpCtx = maskTmpCanvas.getContext('2d');
  segMaskCanvas = document.createElement('canvas'); segMaskCanvas.width = 256; segMaskCanvas.height = 256;
  // fill canvas black so the stage never flashes white
  sctx.fillStyle = '#000'; sctx.fillRect(0, 0, w, h);
  state.smoothPts = null;
}

// ---------- source faces ----------
function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('image failed to load'));
    img.src = url;
  });
}

async function detectImage(canvas) {
  await initModels();
  const res = imageLandmarker.detect(canvas);
  return res && res.faceLandmarks && res.faceLandmarks[0] ? res.faceLandmarks[0] : null;
}

async function prepareSource(slot) {
  if (state.prepared.has(slot.id)) return state.prepared.get(slot.id);
  const img = slot.img || await loadImage(slot.url || slot.dataUrl);
  slot.img = img;
  const maxSide = 900;
  const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
  const scale = Math.min(1, maxSide / Math.max(iw, ih));
  const w = Math.max(1, Math.round(iw * scale)), h = Math.max(1, Math.round(ih * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const c = canvas.getContext('2d', { willReadFrequently: true });
  c.drawImage(img, 0, 0, w, h);
  const norm = await detectImage(canvas);
  if (!norm) throw new Error('No face found in that picture — use a clear, front-facing photo.');
  const pts = norm.map((p) => ({ x: p.x * w, y: p.y * h }));
  // drop sub-pixel source triangles: they cost a clip+draw each and never show
  const tris = indexTriangles(delaunay(pts).filter(([a, b, c]) => Math.abs(signedArea(pts[a], pts[b], pts[c])) > 1.5), pts);
  const hull = convexHull(OVAL.map((i) => pts[i]));
  const data = c.getImageData(0, 0, w, h);
  const stats = regionStats({ data: data.data, w, h, ox: 0, oy: 0 }, hull, 2);
  const prepared = { canvas, pts, tris, hull, stats };
  state.prepared.set(slot.id, prepared);
  return prepared;
}

function slotList() {
  const custom = state.customFaces.map((f) => ({ id: f.id, name: f.name, dataUrl: f.dataUrl, custom: true, tag: 'custom', img: f._img }));
  return BUILTIN_FACES.concat(custom);
}

function visibleSlotList() {
  const all = slotList();
  if (state.faceFilter === 'all') return all;
  if (state.faceFilter === 'custom') return all.filter((s) => s.custom);
  return all.filter((s) => s.tag === state.faceFilter || s.custom);
}

function renderFaceList() {
  const wrap = els.faces;
  wrap.textContent = '';
  if (els['face-count']) els['face-count'].textContent = slotList().length + ' models · 15 women / 15 men';
  for (const chip of els['face-filter'].querySelectorAll('.chip')) chip.classList.toggle('active', chip.dataset.g === state.faceFilter);
  for (const slot of visibleSlotList()) {
    const b = document.createElement('button');
    const fitted = isLockCustomized(state.faceLocks[slot.id]);
    b.className = 'face' + (slot.id === state.selectedFaceId ? ' active' : '') + (fitted ? ' fitted' : '');
    b.title = slot.name + (fitted ? ' — custom fit' : '');
    b.dataset.id = slot.id;
    const img = document.createElement('img');
    img.src = slot.dataUrl || slot.url;
    img.alt = slot.name;
    img.loading = 'lazy';
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = slot.name + (slot.tag === 'women' ? ' ♀' : slot.tag === 'men' ? ' ♂' : '');
    b.append(img, nm);
    if (slot.custom) {
      const del = document.createElement('span');
      del.className = 'del'; del.textContent = '×'; del.title = 'Remove face';
      del.onclick = (ev) => {
        ev.stopPropagation();
        state.customFaces = state.customFaces.filter((f) => f.id !== slot.id);
        state.prepared.delete(slot.id);
        delete state.faceLocks[slot.id];
        if (state.selectedFaceId === slot.id) { state.selectedFaceId = ''; state.source = null; syncLockUI(); }
        media.remove('faces', slot.id).catch(() => {});
        saveStore(); renderFaceList();
      };
      b.append(del);
    }
    b.onclick = () => selectFace(slot.id, b);
    wrap.append(b);
  }
}

async function selectFace(id, btn) {
  const slot = slotList().find((s) => s.id === id);
  if (!slot) return false;
  const prevId = window.LiveFace ? window.LiveFace.sourceId : '';
  try {
    if (btn) btn.classList.add('busy');
    state.selectedFaceId = id;
    renderFaceList();
    const prepared = await prepareSource(slot);
    state.source = prepared;
    state.smoothPts = null;
    window.LiveFace.sourceId = id; window.LiveFace.sourceName = slot.name;
    saveStore();
    syncLockUI();
    if (state.duo.enabled) {
      if (state.duo.faceId === id || !state.duo.faceId) { state.duo.faceId = pickSecondFace(slotList(), id, ''); saveStore(); }
      ensureDuoSource();
    }
    syncFxUI();
    nudgePresence();
    toast('Face: ' + slot.name);
    return true;
  } catch (err) {
    state.selectedFaceId = prevId || '';
    renderFaceList();
    toast(err.message || 'Could not use that face');
    console.warn(err);
    return false;
  } finally {
    const btnNow = els.faces.querySelector('[data-id="' + id + '"]');
    if (btnNow) btnNow.classList.remove('busy');
  }
}

function dataUrlToImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('bad image'));
    img.src = dataUrl;
  });
}

async function addCustomFaceFromCanvas(canvas, name) {
  const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
  const img = await dataUrlToImage(dataUrl);
  const id = 'u' + Date.now().toString(36);
  const entry = { id, name: name || 'My face', dataUrl };
  Object.defineProperty(entry, '_img', { value: img, enumerable: false });
  state.customFaces.unshift(entry);
  state.customFaces = state.customFaces.slice(0, 24);
  media.put('faces', { id, name: entry.name, dataUrl }).catch(() => {});
  saveStore();
  renderFaceList();
  await selectFace(id);
}

async function addFaceFromFile(file) {
  if (!file || !/^image\//.test(file.type)) { toast('Pick an image file (JPG/PNG/WEBP)'); return; }
  try {
    const url = URL.createObjectURL(file);
    const img = await loadImage(url);
    URL.revokeObjectURL(url);
    const max = 900;
    const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const base = (file.name || 'Photo').replace(/\.[a-z0-9]+$/i, '').slice(0, 20) || 'Photo';
    await addCustomFaceFromCanvas(c, base);
  } catch (err) {
    toast('Could not add that photo');
    console.warn(err);
  }
}

function snapFromCamera() {
  if (!state.cameraOn || !video.videoWidth) { toast('Start the camera first'); return; }
  const vw = video.videoWidth, vh = video.videoHeight;
  let sx = 0, sy = 0, sw = vw, sh = vh;
  if (state.latestNorm) {
    let minX = 1, minY = 1, maxX = 0, maxY = 0;
    for (const p of state.latestNorm) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y); }
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    const size = Math.max(maxX - minX, maxY - minY) * 1.7;
    sw = Math.min(vw, size * vw); sh = Math.min(vh, size * vh);
    // keep square source crop
    const side = Math.min(sw, sh);
    sw = sh = side;
    sx = clamp(cx * vw - side / 2, 0, vw - side);
    sy = clamp(cy * vh - side / 2, 0, vh - side);
  } else {
    const side = Math.min(vw, vh); sw = sh = side; sx = (vw - side) / 2; sy = (vh - side) / 2;
  }
  const c = document.createElement('canvas');
  c.width = 512; c.height = 512;
  c.getContext('2d').drawImage(video, sx, sy, sw, sh, 0, 0, 512, 512);
  addCustomFaceFromCanvas(c, 'Snap ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
}

// ---------- camera ----------
let videoStream = null;
let audioStream = null;

async function startCamera() {
  if (state.videoOn) { stopVideo(); }
  else if (state.cameraOn) { stopCamera(); return; }
  try {
    await initModels().catch(() => {});
    videoStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 }, facingMode: 'user' },
      audio: false,
    });
    video = camEl;
    camEl.srcObject = videoStream;
    await camEl.play();
    state.cameraOn = true;
    els['btn-cam'].textContent = 'Stop camera';
    els['btn-cam'].classList.add('stop');
    els['stage-empty'].hidden = true;
    await refreshMics();
    await startAudio();
    if (state.duo.enabled) ensureDuoSource();
    nudgePresence();
    toast('Camera on');
  } catch (err) {
    console.error(err);
    toast('Camera unavailable: ' + (err.message || err.name));
    stopCamera();
  }
}

function stopCamera() {
  if (clipRec && clipRec.isRecording()) stopRecording();
  if (videoStream) videoStream.getTracks().forEach((t) => t.stop());
  videoStream = null;
  if (audioStream) audioStream.getTracks().forEach((t) => t.stop());
  audioStream = null;
  if (audioSource) { try { audioSource.disconnect(); } catch {} audioSource = null; }
  state.cameraOn = false;
  state.latestNorm = null; state.smoothPts = null; state.faceActive = false;
  state.holdNorm = null; state.swapAlpha = 0; state.lastRenderAt = 0;
  state.latestNorm2 = null; state.holdNorm2 = null; state.smoothPts2 = null; state.faceActive2 = false; state.swapAlpha2 = 0;
  nudgePresence();
  els['btn-cam'].textContent = 'Start camera';
  els['btn-cam'].classList.remove('stop');
  els['stage-empty'].hidden = false;
  els['st-track'].textContent = 'no face';
  els['st-track'].className = 'pill';
  if (els['lock-guide']) els['lock-guide'].hidden = true;
}

// ---------- video file as live source ----------
const vidEl = document.createElement('video');
vidEl.playsInline = true;
vidEl.preload = 'auto';
let videoFileUrl = '';
let vidAudioSource = null;
let vidGain = null;
let vidSeeking = false;

function applyVideoAudio() {
  if (vidGain && audioCtx) vidGain.gain.setTargetAtTime(effectiveVideoGain(state.video), audioCtx.currentTime, 0.02);
  vidEl.loop = state.video.loop;
  vidEl.playbackRate = state.video.speed;
}

async function ensureVideoAudio() {
  await ensureAudioGraph();
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  if (!vidAudioSource) {
    vidAudioSource = audioCtx.createMediaElementSource(vidEl);
    vidGain = audioCtx.createGain();
    vidAudioSource.connect(vidGain);
    vidGain.connect(masterGain);
  }
  applyVideoAudio();
}

function updateVideoTimeUI() {
  if (!els['vid-seek']) return;
  const durMs = Number.isFinite(vidEl.duration) ? vidEl.duration * 1000 : 0;
  const curMs = clampSeekMs((vidEl.currentTime || 0) * 1000, durMs || Number.MAX_SAFE_INTEGER);
  if (!vidSeeking) els['vid-seek'].value = String(Math.round(seekFraction(curMs, durMs) * 1000));
  els['vid-time'].textContent = formatVideoTime(curMs) + ' / ' + formatVideoTime(durMs);
}

function syncVideoUI() {
  if (!els['vid-state']) return;
  const on = state.videoOn;
  els['vid-state'].textContent = on
    ? (state.videoPaused ? 'paused · ' : 'live · ') + state.videoName
    : 'play a clip as your camera';
  els['btn-vid-play'].textContent = !on ? 'Play' : (state.videoPaused ? 'Play' : 'Pause');
  els['btn-vid-play'].disabled = !on;
  els['btn-vid-stop'].disabled = !on;
  els['vid-seek'].disabled = !on;
  els['btn-vid-loop'].classList.toggle('active', state.video.loop);
  els['btn-vid-loop'].setAttribute('aria-pressed', state.video.loop ? 'true' : 'false');
  els['btn-vid-mute'].textContent = state.video.muted ? 'Video sound off' : 'Video sound on';
  els['btn-vid-mute'].classList.toggle('active', !state.video.muted);
  els['s-vidvol'].value = String(state.video.volume);
  els['v-vidvol'].textContent = Math.round(state.video.volume * 100) + '%';
  if (els['sel-vid-speed']) els['sel-vid-speed'].value = String(state.video.speed);
  if (on) updateVideoTimeUI();
  else { els['vid-seek'].value = '0'; els['vid-time'].textContent = '0:00 / 0:00'; }
}

function releaseVideoFile() {
  try { vidEl.pause(); } catch { /* ignore */ }
  video = camEl;
  if (videoFileUrl) { URL.revokeObjectURL(videoFileUrl); videoFileUrl = ''; }
  vidEl.removeAttribute('src');
  try { vidEl.load(); } catch { /* ignore */ }
  state.videoName = '';
  state.videoPaused = false;
}

async function playVideoFile(file) {
  if (!isVideoFile(file)) { toast('Pick a video file (MP4, WebM, MOV)'); return false; }
  if (state.videoOn) stopVideo();
  else if (state.cameraOn) stopCamera();
  try {
    await initModels().catch(() => {});
    if (videoFileUrl) URL.revokeObjectURL(videoFileUrl);
    videoFileUrl = URL.createObjectURL(file);
    const name = (file.name || 'clip').replace(/\.[a-z0-9]+$/i, '').slice(0, 28) || 'clip';
    await new Promise((resolve, reject) => {
      const ok = () => { cleanup(); resolve(); };
      const bad = () => { cleanup(); reject(new Error('Could not decode that video')); };
      const cleanup = () => { vidEl.removeEventListener('loadedmetadata', ok); vidEl.removeEventListener('error', bad); };
      vidEl.addEventListener('loadedmetadata', ok);
      vidEl.addEventListener('error', bad);
      vidEl.src = videoFileUrl;
      vidEl.load();
    });
    vidEl.loop = state.video.loop;
    vidEl.playbackRate = state.video.speed;
    video = vidEl;
    state.videoName = name;
    state.videoOn = true;
    state.cameraOn = true;
    state.videoPaused = false;
    state.latestNorm = null; state.smoothPts = null; state.holdNorm = null; state.swapAlpha = 0;
    state.lostFrames = 0; state.faceActive = false; state.trackLabel = '';
    els['stage-empty'].hidden = true;
    await ensureVideoAudio();
    await vidEl.play();
    await refreshMics().catch(() => {});
    if (!audioStream) await startAudio();
    applyVideoAudio();
    updateVideoTimeUI();
    syncVideoUI();
    toast('Playing ' + name + ' as live video');
    return true;
  } catch (err) {
    console.warn(err);
    toast(err.message || 'Could not play that video');
    releaseVideoFile();
    state.videoOn = false; state.cameraOn = false;
    els['stage-empty'].hidden = false;
    syncVideoUI();
    return false;
  }
}

function toggleVideoPlay() {
  if (!state.videoOn) return;
  if (vidEl.paused || vidEl.ended) {
    if (vidEl.ended) vidEl.currentTime = 0;
    vidEl.play().then(() => { state.videoPaused = false; syncVideoUI(); }).catch(() => {});
  } else {
    vidEl.pause();
    state.videoPaused = true;
    syncVideoUI();
  }
}

function stopVideo() {
  if (!state.videoOn) return;
  releaseVideoFile();
  state.videoOn = false;
  stopCamera();
  syncVideoUI();
}

// ---------- audio / voice ----------
let audioCtx = null;
let audioGraphPromise = null;
let audioSource = null;
let workletNode = null;
let eqNodes = [];
let wetGain = null;
let masterGain = null;
let analyser = null;
let meterData = null;
let delayNode = null;
let mainOut = null;
let destNode = null;
let monitorCtx = null;
let monitorGain = null;
let monitorSource = null;
let inputGate = null;
let sfx = null;

async function refreshMics() {
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const mics = devs.filter((d) => d.kind === 'audioinput');
    const sel = els['sel-mic'];
    const cur = state.micId;
    sel.textContent = '';
    const def = document.createElement('option'); def.value = ''; def.textContent = mics.length ? 'Default mic' : 'No microphone found';
    sel.append(def);
    mics.forEach((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || 'Microphone ' + (i + 1);
      sel.append(o);
    });
    sel.value = mics.some((m) => m.deviceId === cur) ? cur : '';
  } catch { /* ignore */ }
}

async function refreshOutputs() {
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    const devs = await navigator.mediaDevices.enumerateDevices();
    const outs = listOutputs(devs);
    const prevSink = state.routing.sinkId;
    state.outputs = outs;
    // A saved cable that disappeared (unplugged / uninstalled) falls back to the system default.
    if (prevSink && outs.length && !outs.some((o) => o.deviceId === prevSink)) {
      state.routing.sinkId = '';
      state.sinkApplied = false;
      saveStore();
    }
    // Auto-pick: first virtual cable found wins when nothing is routed yet.
    if (!state.routing.sinkId && state.routing.autoCable) {
      const cable = pickCableOutput(devs, '');
      if (cable) {
        state.routing.sinkId = cable;
        state.sinkApplied = false;
        saveStore();
        const dev = outs.find((o) => o.deviceId === cable);
        toast('Voice → ' + (dev ? dev.label : 'virtual cable'));
      }
    }
    renderOutputSelect();
    await applySink();
    syncStudioUI();
  } catch { /* ignore */ }
}

function renderOutputSelect() {
  const sel = els['sel-out'];
  if (!sel) return;
  sel.textContent = '';
  const def = document.createElement('option');
  def.value = ''; def.textContent = 'System default';
  sel.append(def);
  state.outputs.forEach((o, i) => {
    const opt = document.createElement('option');
    opt.value = o.deviceId;
    opt.textContent = (o.virtual ? '⚡ ' : '') + (o.label || 'Output ' + (i + 1)) + (o.virtual ? '  (' + o.brand + ')' : '');
    sel.append(opt);
  });
  sel.value = state.outputs.some((o) => o.deviceId === state.routing.sinkId) ? state.routing.sinkId : '';
}

function applyDelayToGraph() {
  if (!delayNode || !audioCtx) return;
  try { delayNode.delayTime.setTargetAtTime(delaySeconds(state.routing.delayMs), audioCtx.currentTime, 0.02); } catch { delayNode.delayTime.value = delaySeconds(state.routing.delayMs); }
}

async function applySink() {
  state.sinkError = '';
  if (!audioCtx) { syncStudioUI(); return; }
  const id = state.routing.sinkId || '';
  if (typeof audioCtx.setSinkId !== 'function') {
    state.sinkApplied = false;
    if (id) state.sinkError = 'Device routing needs Chrome/Edge 110+';
    await syncMonitor();
    syncStudioUI();
    return;
  }
  try {
    await audioCtx.setSinkId(id);
    state.sinkApplied = true;
  } catch (err) {
    state.sinkApplied = false;
    state.sinkError = 'Could not open that output: ' + (err && err.message ? err.message : 'blocked');
  }
  if (audioCtx.state === 'suspended' && state.cameraOn) audioCtx.resume().catch(() => {});
  await syncMonitor();
  syncStudioUI();
}

// When the main audio goes to a cable, the monitor context plays the same mix on the default speakers.
async function syncMonitor() {
  if (!destNode) return;
  const want = !!state.routing.monitor && !!state.routing.sinkId && state.sinkApplied;
  if (!want) {
    if (monitorCtx && monitorCtx.state === 'running') { try { await monitorCtx.suspend(); } catch { /* ignore */ } }
    return;
  }
  try {
    if (!monitorCtx) {
      monitorCtx = new AudioContext({ latencyHint: 'interactive' });
      monitorGain = monitorCtx.createGain();
      monitorGain.gain.value = 0.9;
      monitorGain.connect(monitorCtx.destination);
      monitorSource = monitorCtx.createMediaStreamSource(destNode.stream);
      monitorSource.connect(monitorGain);
    }
    if (monitorCtx.state === 'suspended') await monitorCtx.resume();
  } catch (err) {
    console.warn('monitor unavailable', err);
  }
}

function outputStatusText() {
  const dev = state.outputs.find((o) => o.deviceId === state.routing.sinkId);
  if (!state.routing.sinkId) return 'Output: system default';
  if (state.sinkError) return state.sinkError;
  const name = dev ? dev.label : 'virtual cable';
  const monitor = state.routing.monitor && state.sinkApplied ? ' · monitor on' : '';
  return 'Output: ' + name + monitor;
}

function syncStudioUI() {
  if (els['sel-out']) els['sel-out'].value = state.outputs.some((o) => o.deviceId === state.routing.sinkId) ? state.routing.sinkId : '';
  if (els['chk-autocable']) els['chk-autocable'].checked = state.routing.autoCable;
  if (els['chk-monitor']) els['chk-monitor'].checked = state.routing.monitor;
  if (els['s-delay']) els['s-delay'].value = String(state.routing.delayMs);
  if (els['v-delay']) els['v-delay'].textContent = formatDelay(state.routing.delayMs);
  if (els['delay-wrap']) els['delay-wrap'].classList.toggle('off', !state.routing.sinkId);
  if (els['st-out']) els['st-out'].textContent = outputStatusText();
  if (els['btn-obs-preset']) {
    const baseUrl = stageLink('stage=1');
    els['btn-obs-preset'].href = './api/obs/preset?url=' + encodeURIComponent(baseUrl);
  }
  if (els['sel-fallback']) els['sel-fallback'].value = state.fallback;
  if (els['chk-adaptive']) els['chk-adaptive'].checked = state.adaptive;
  syncStageLinkUI();
}

function makeImpulse(ctx, seconds = 0.38) {
  const sr = ctx.sampleRate, len = Math.floor(sr * seconds);
  const buf = ctx.createBuffer(1, len, sr);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3.2);
  return buf;
}

async function ensureAudioGraph() {
  if (audioGraphPromise) return audioGraphPromise;
  audioGraphPromise = (async () => {
    if (!audioCtx) audioCtx = new AudioContext({ latencyHint: 'interactive' });
    await audioCtx.audioWorklet.addModule('./voice-worklet.js');
    workletNode = new AudioWorkletNode(audioCtx, 'voice-fx', {
      channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers',
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
    });
    const specs = chainSpecs(state.voice.settings, audioCtx.sampleRate);
    eqNodes = specs.map((spec) => {
      const b = audioCtx.createBiquadFilter();
      b.type = spec.type; b.frequency.value = spec.frequency; b.Q.value = spec.Q; b.gain.value = spec.gain;
      return b;
    });
    masterGain = audioCtx.createGain();
    masterGain.gain.value = 1;
    inputGate = audioCtx.createGain();
    inputGate.gain.value = state.fx.ptt ? 0.0001 : 1;
    inputGate.connect(workletNode);
    wetGain = audioCtx.createGain();
    wetGain.gain.value = 0;
    const convolver = audioCtx.createConvolver();
    convolver.buffer = makeImpulse(audioCtx);
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 1024;
    let node = workletNode;
    for (const eq of eqNodes) { node.connect(eq); node = eq; }
    node.connect(masterGain);
    node.connect(convolver);
    convolver.connect(wetGain);
    wetGain.connect(masterGain);
    // masterGain -> delay (lip-sync trim) -> main out (follows the chosen sink) ; tap for meter and local monitor
    delayNode = audioCtx.createDelay(1.0);
    delayNode.delayTime.value = delaySeconds(state.routing.delayMs);
    mainOut = audioCtx.createGain();
    mainOut.gain.value = 1;
    masterGain.connect(delayNode);
    delayNode.connect(mainOut);
    mainOut.connect(audioCtx.destination);
    masterGain.connect(analyser);
    destNode = audioCtx.createMediaStreamDestination();
    masterGain.connect(destNode);
    sfx = createSoundboard(audioCtx, { volume: state.fx.volume });
    sfx.connect(masterGain);
    sfx._dest = masterGain;
    if (ambEngine) ambEngine.connect(masterGain);
    meterData = new Uint8Array(analyser.fftSize);
    applyVoiceToGraph();
    if (state.ambience.enabled) ensureAmbience();
    applyDelayToGraph();
    applySink().catch(() => {});
  })();
  try { await audioGraphPromise; } catch (err) { audioGraphPromise = null; throw err; }
}

function applyVoiceToGraph() {
  if (!audioCtx || !workletNode) return;
  const active = state.voice.enabled;
  const eff = active ? state.voice.settings : normalizeVoice({ ...VOICE_DEFAULTS, tilt: 0, presence: 0, mix: 0, robot: 0, drive: 0 });
  workletNode.port.postMessage(workletParams(eff));
  const specs = chainSpecs(eff, audioCtx.sampleRate);
  eqNodes.forEach((b, i) => {
    const s = specs[i];
    b.type = s.type;
    b.frequency.setTargetAtTime(s.frequency, audioCtx.currentTime, 0.01);
    b.Q.setTargetAtTime(s.Q, audioCtx.currentTime, 0.01);
    b.gain.setTargetAtTime(s.gain, audioCtx.currentTime, 0.01);
  });
  if (wetGain) wetGain.gain.setTargetAtTime(active ? eff.room : 0, audioCtx.currentTime, 0.02);
}

function applyPttToGraph() {
  if (inputGate && audioCtx) {
    const closed = state.fx.ptt && !state.pttHeld;
    const target = closed ? 0.0001 : 1;
    try { inputGate.gain.setTargetAtTime(target, audioCtx.currentTime, 0.012); } catch { inputGate.gain.value = target; }
  }
  if (els['st-ptt']) {
    const closed = state.fx.ptt && !state.pttHeld;
    els['st-ptt'].textContent = closed ? 'muted · hold T' : (state.pttHeld ? 'talking' : (state.fx.ptt ? 'ready · hold T' : 'mic open'));
    els['st-ptt'].className = 'pill ' + (closed ? 'warn' : (state.pttHeld ? 'ok' : ''));
  }
  if (els['btn-ptt']) els['btn-ptt'].classList.toggle('on', !!state.pttHeld);
}

function setPttHeld(on) {
  const next = !!on;
  if (state.pttHeld === next) return;
  state.pttHeld = next;
  applyPttToGraph();
}

function ensureSfx() {
  if (!audioCtx) {
    audioCtx = new AudioContext({ latencyHint: 'interactive' });
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  }
  if (!sfx) sfx = createSoundboard(audioCtx, { volume: state.fx.volume });
  const dest = masterGain || audioCtx.destination;
  if (sfx._dest !== dest) { sfx.connect(dest); sfx._dest = dest; }
  return sfx;
}

function playSfx(id) {
  const meta = SOUNDBOARD.find((s) => s.id === id);
  if (!meta) return false;
  const eng = ensureSfx();
  const ok = eng.play(id);
  if (ok) toast('♪ ' + meta.name, 1200);
  return ok;
}

function syncFxUI() {
  if (els['chk-ptt']) els['chk-ptt'].checked = !!state.fx.ptt;
  if (els['chk-duck']) els['chk-duck'].checked = !!state.fx.duck;
  if (els['s-duck']) els['s-duck'].value = String(state.fx.duckDepth);
  if (els['v-duck']) els['v-duck'].textContent = Math.round(state.fx.duckDepth * 100) + '%';
  if (els['s-sfxvol']) els['s-sfxvol'].value = String(state.fx.volume);
  if (els['v-sfxvol']) els['v-sfxvol'].textContent = Math.round(state.fx.volume * 100) + '%';
  if (els['btn-duo']) {
    els['btn-duo'].textContent = state.duo.enabled ? 'Two faces: on' : 'Two faces: off';
    els['btn-duo'].classList.toggle('on', state.duo.enabled);
    els['btn-duo'].setAttribute('aria-pressed', String(state.duo.enabled));
  }
  if (els['sel-face2']) {
    const sel = els['sel-face2'];
    const slots = slotList();
    const cur = state.duo.faceId;
    if (!sel.options.length || sel.options.length !== slots.length) {
      sel.textContent = '';
      for (const s of slots) {
        const o = document.createElement('option'); o.value = s.id; o.textContent = s.name; sel.append(o);
      }
    }
    const pick = pickSecondFace(slots, state.selectedFaceId, cur);
    if (pick && pick !== cur) { state.duo.faceId = pick; saveStore(); }
    sel.value = state.duo.faceId;
    sel.disabled = !state.duo.enabled;
  }
  const pads = els['sb-pads'];
  if (pads && !pads.childElementCount) {
    SOUNDBOARD.forEach((s, i) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'sb-pad'; b.dataset.sfx = s.id;
      b.title = s.hint + ' (Shift+' + (i + 1) + ')';
      const key = document.createElement('em'); key.textContent = String(i + 1);
      const nm = document.createElement('b'); nm.textContent = s.name;
      const hint = document.createElement('span'); hint.textContent = s.hint;
      b.append(key, nm, hint);
      b.onclick = () => playSfx(s.id);
      pads.append(b);
    });
  }
  applyPttToGraph();
}

async function ensureDuoSource() {
  if (!state.duo.enabled) { state.duoSource = null; return; }
  const slots = slotList();
  const pick = pickSecondFace(slots, state.selectedFaceId, state.duo.faceId);
  if (!pick) return;
  state.duo.faceId = pick;
  const slot = slots.find((s) => s.id === pick);
  if (!slot) return;
  try {
    const prepared = await prepareSource(slot);
    if (state.duo.enabled && state.duo.faceId === pick) state.duoSource = prepared;
  } catch (err) {
    state.duoSource = null;
    toast('Second face failed: ' + (err && err.message ? err.message : 'no face'));
  }
}

async function startAudio() {
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
    if (audioStream) audioStream.getTracks().forEach((t) => t.stop());
    const constraints = {
      audio: {
        deviceId: state.micId ? { exact: state.micId } : undefined,
        echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1,
      },
      video: false,
    };
    try {
      audioStream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      if (state.micId) { state.micId = ''; els['sel-mic'].value = ''; }
      audioStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    }
    await ensureAudioGraph();
    if (audioCtx.state === 'suspended') await audioCtx.resume();
    if (audioSource) { try { audioSource.disconnect(); } catch {} }
    audioSource = audioCtx.createMediaStreamSource(audioStream);
    if (inputGate) audioSource.connect(inputGate);
    else audioSource.connect(workletNode);
    await refreshMics();
    await refreshOutputs();
    applyVoiceToGraph();
    applyDelayToGraph();
    applyPttToGraph();
  } catch (err) {
    console.warn('mic unavailable', err);
    toast('Microphone not available — face swap still works');
  }
}

// ---------- background sound (switchable ambience) ----------
let ambEngine = null;

function ensureAmbience() {
  if (!audioCtx) audioCtx = new AudioContext({ latencyHint: 'interactive' });
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  if (!ambEngine) ambEngine = createAmbienceEngine(audioCtx);
  ambEngine.connect(masterGain || audioCtx.destination);
  ambEngine.setVolume(state.ambience.volume);
  ambEngine.setSound(state.ambience.sound);
  ambEngine.setEnabled(state.ambience.enabled);
}

function syncAmbienceUI() {
  if (!els['btn-amb']) return;
  const on = state.ambience.enabled;
  els['btn-amb'].textContent = on ? 'Sound on · ' + ambienceLabel(state.ambience.sound) : 'Sound off';
  els['btn-amb'].classList.toggle('on', on);
  els['s-ambvol'].value = String(state.ambience.volume);
  els['v-ambvol'].textContent = Math.round(state.ambience.volume * 100) + '%';
  const gbar = els['amb-groups'];
  gbar.textContent = '';
  for (const g of AMBIENCE_GROUPS) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip' + (state.ambGroup === g.id ? ' active' : '');
    chip.dataset.ambg = g.id;
    const n = ambienceInGroup(g.id).length;
    chip.textContent = g.name + ' ' + n;
    chip.onclick = () => { state.ambGroup = g.id; syncAmbienceUI(); };
    gbar.append(chip);
  }
  const list = els['amb-list'];
  list.textContent = '';
  const off = document.createElement('button');
  off.type = 'button';
  off.className = 'chip' + (!on ? ' active' : '');
  off.dataset.amb = 'off';
  off.textContent = 'Off';
  off.onclick = () => { state.ambience.enabled = false; if (ambEngine) ambEngine.setEnabled(false); saveStore(); syncAmbienceUI(); };
  list.append(off);
  for (const a of ambienceInGroup(state.ambGroup)) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip' + (on && state.ambience.sound === a.id ? ' active' : '');
    chip.dataset.amb = a.id;
    chip.textContent = a.name;
    chip.title = a.hint;
    chip.onclick = () => {
      state.ambience.sound = a.id;
      state.ambience.enabled = true;
      ensureAmbience();
      saveStore();
      syncAmbienceUI();
      toast('Background sound: ' + a.name);
    };
    list.append(chip);
  }
}

function pickVoice(id) {
  const all = allVoices(state.voice.custom);
  const v = all.find((x) => x.id === id) || all[0];
  state.voice.selected = v.id;
  state.voice.settings = normalizeVoice(v.settings);
  saveStore();
  syncVoiceUI();
  applyVoiceToGraph();
}

function renderVoiceFilter() {
  const bar = els['voice-filter'];
  if (!bar) return;
  bar.textContent = '';
  const all = allVoices(state.voice.custom);
  for (const g of VOICE_GROUPS) {
    const count = g.id === 'all' ? all.length : g.id === 'mine' ? all.filter((v) => v.custom).length : all.filter((v) => !v.custom && v.group === g.id).length;
    if (g.id === 'mine' && count === 0) continue;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip' + (state.voiceFilter === g.id ? ' active' : '');
    chip.dataset.vg = g.id;
    chip.textContent = g.name + ' ' + count;
    chip.onclick = () => { state.voiceFilter = g.id; renderVoices(); };
    bar.append(chip);
  }
}

function renderVoices() {
  const wrap = els.voices;
  wrap.textContent = '';
  renderVoiceFilter();
  const list = voicesInGroup(state.voice.custom, state.voiceFilter);
  if (els['voice-count']) els['voice-count'].textContent = list.length + (state.voiceFilter === 'all' ? ' voices' : ' shown');
  for (const v of list) {
    const b = document.createElement('button');
    b.className = 'voice' + (v.id === state.voice.selected ? ' active' : '') + (v.custom ? ' custom' : '');
    b.textContent = v.name;
    b.title = v.hint || '';
    b.onclick = () => pickVoice(v.id);
    wrap.append(b);
  }
}

function syncVoiceUI() {
  renderVoices();
  els['btn-voice'].textContent = state.voice.enabled ? 'Voice on' : 'Voice off';
  els['btn-voice'].classList.toggle('on', state.voice.enabled);
  for (const input of els['voice-sliders'].querySelectorAll('input[data-vk]')) {
    const k = input.dataset.vk;
    input.value = state.voice.settings[k];
    const em = input.parentElement.querySelector('em');
    if (em) em.textContent = formatVoiceValue(k, state.voice.settings[k]);
  }
}

function formatVoiceValue(k, val) {
  const n = Number(val);
  if (k === 'pitch') return (n > 0 ? '+' : '') + n.toFixed(1) + ' st';
  if (k === 'formant') return n.toFixed(2);
  if (k === 'tilt' || k === 'presence') return (n > 0 ? '+' : '') + n.toFixed(1) + ' dB';
  return n.toFixed(2).replace(/\.00$/, '');
}

function onVoiceSlider(k, value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return;
  state.voice.settings = normalizeVoice({ ...state.voice.settings, [k]: n });
  state.voice.selected = '';
  for (const chip of els.voices.children) chip.classList.remove('active');
  const em = els['voice-sliders'].querySelector('input[data-vk="' + k + '"]').parentElement.querySelector('em');
  if (em) em.textContent = formatVoiceValue(k, state.voice.settings[k]);
  applyVoiceToGraph();
  saveStore();
}

function saveCustomVoice() {
  const name = (els['voice-name'].value || '').trim();
  if (!name) { toast('Type a name for this voice first'); els['voice-name'].focus(); return; }
  const preset = sanitizePreset({ name, hint: 'custom · ' + formatVoiceValue('pitch', state.voice.settings.pitch), settings: state.voice.settings });
  if (!preset) return;
  preset.id = 'custom-' + Date.now().toString(36);
  state.voice.custom.unshift(preset);
  state.voice.custom = state.voice.custom.slice(0, 30);
  state.voice.selected = preset.id;
  els['voice-name'].value = '';
  saveStore(); syncVoiceUI();
  toast('Saved voice: ' + preset.name);
}

async function addVoiceFromSample(file) {
  if (!file) return;
  try {
    if (!audioCtx) audioCtx = new AudioContext();
    const ab = await file.arrayBuffer();
    const buf = await audioCtx.decodeAudioData(ab.slice(0));
    const ch = buf.getChannelData(0);
    // pick the loudest 1.5 s slice
    const win = Math.min(ch.length, Math.floor(buf.sampleRate * 1.5));
    let bestStart = 0, bestE = 0;
    const step = Math.max(1, Math.floor(win / 8));
    for (let s = 0; s + win <= ch.length; s += step) {
      let e = 0;
      for (let i = 0; i < win; i += 8) e += ch[s + i] * ch[s + i];
      if (e > bestE) { bestE = e; bestStart = s; }
    }
    const slice = ch.slice(bestStart, bestStart + win);
    const f0 = estimateF0(slice, buf.sampleRate);
    const zcr = estimateBrightness(slice);
    const name = (els['voice-name'].value || '').trim() || (file.name || 'Sample').replace(/\.[a-z0-9]+$/i, '').slice(0, 24) || 'Sample voice';
    const preset = sampleToVoice({ f0, zcr, name });
    if (!preset) { toast('Could not build a voice from that sample'); return; }
    preset.id = 'custom-' + Date.now().toString(36);
    state.voice.custom.unshift(preset);
    state.voice.custom = state.voice.custom.slice(0, 30);
    state.voice.selected = preset.id;
    state.voice.settings = normalizeVoice(preset.settings);
    els['voice-name'].value = '';
    saveStore(); syncVoiceUI(); applyVoiceToGraph();
    toast(f0 > 40 ? 'Voice added — measured ' + Math.round(f0) + ' Hz' : 'Voice added from sample');
  } catch (err) {
    console.warn(err);
    toast('Could not read that audio file');
  }
}

// ---------- frame pipeline ----------
let lastDetect = 0;
let lastRender = 0;
let lastMaskTs = 0;
let backdropMask = null; // { canvas, w, h }
let fpsWindowStart = performance.now();
let lastDuckAt = 0;

function drawCover(ctx, src, sw, sh, dw, dh, mirror) {
  const scale = Math.max(dw / sw, dh / sh);
  const w = sw * scale, h = sh * scale;
  const dx = (dw - w) / 2, dy = (dh - h) / 2;
  ctx.save();
  if (mirror) { ctx.translate(dw, 0); ctx.scale(-1, 1); }
  ctx.drawImage(src, dx, dy, w, h);
  ctx.restore();
}

function grabMask(now) {
  if (!segmenter || backdropMask && now - backdropMask.at < 120) return;
  const ts = Math.max(now, lastMaskTs + 1);
  lastMaskTs = ts;
  try {
    segmenter.segmentForVideo(video, ts, (result) => {
      try {
        let conf = null;
        const masks = result.confidenceMasks || [];
        if (masks.length >= 2) conf = masks[1].getAsFloat32Array();
        else if (masks.length === 1) conf = masks[0].getAsFloat32Array();
        if (!conf && result.categoryMask) {
          const cat = result.categoryMask.getAsUint8Array();
          conf = new Float32Array(cat.length);
          for (let i = 0; i < cat.length; i++) conf[i] = cat[i] > 0 ? 1 : 0;
        }
        if (!conf) return;
        const mw = masks.length ? masks[0].width : result.categoryMask.width;
        const mh = masks.length ? masks[0].height : result.categoryMask.height;
        if (segMaskCanvas.width !== mw || segMaskCanvas.height !== mh) { segMaskCanvas.width = mw; segMaskCanvas.height = mh; }
        const mctx = segMaskCanvas.getContext('2d');
        const img = mctx.createImageData(mw, mh);
        for (let i = 0; i < mw * mh; i++) {
          const a = Math.max(0, Math.min(1, conf[i])) * 255;
          img.data[i * 4] = 255; img.data[i * 4 + 1] = 255; img.data[i * 4 + 2] = 255; img.data[i * 4 + 3] = a;
        }
        mctx.putImageData(img, 0, 0);
        backdropMask = { canvas: segMaskCanvas, w: mw, h: mh, at: now };
      } catch (err) { /* keep last */ }
    });
  } catch (err) { if (!grabMask.warned) { grabMask.warned = true; console.warn('segmentForVideo failed', err); } }
}

let sceneCache = new Map();
let blurCanvas = null, blurCtx = null;

function sceneBitmap(id, W, H) {
  const key = id + ':' + W + 'x' + H;
  let c = sceneCache.get(key);
  if (!c) {
    c = document.createElement('canvas');
    c.width = W; c.height = H;
    paintScene(c.getContext('2d'), id, W, H);
    if (sceneCache.size > 8) sceneCache.clear();
    sceneCache.set(key, c);
  }
  return c;
}

function loadBgImage(bg) {
  const key = customBgKey(bg);
  const entry = state.customBgs.find((b) => b.id === key);
  if (!entry) return Promise.resolve(null);
  if (state.bgImages.has(key)) return Promise.resolve(state.bgImages.get(key));
  return dataUrlToImage(entry.dataUrl)
    .then((img) => { state.bgImages.set(key, img); return img; })
    .catch(() => null);
}

function drawBlurredRoom(W, H, vw, vh) {
  const dims = blurDims(W, H, state.blur);
  if (!blurCanvas || blurCanvas.width !== dims.w || blurCanvas.height !== dims.h) {
    blurCanvas = document.createElement('canvas');
    blurCanvas.width = dims.w; blurCanvas.height = dims.h;
    blurCtx = blurCanvas.getContext('2d');
  }
  blurCtx.clearRect(0, 0, dims.w, dims.h);
  drawCover(blurCtx, video, vw, vh, dims.w, dims.h, state.mirror);
  sctx.save();
  sctx.imageSmoothingEnabled = true;
  sctx.imageSmoothingQuality = 'high';
  sctx.drawImage(blurCanvas, 0, 0, W, H);
  sctx.restore();
}

function paintBackground(bg, W, H) {
  if (bg === 'green') { sctx.fillStyle = '#00b140'; sctx.fillRect(0, 0, W, H); return; }
  if (isImageBg(bg)) {
    const img = state.bgImages.get(customBgKey(bg));
    if (img && img.complete && img.naturalWidth) drawCover(sctx, img, img.naturalWidth, img.naturalHeight, W, H, false);
    else { sctx.fillStyle = '#101820'; sctx.fillRect(0, 0, W, H); loadBgImage(bg); }
    return;
  }
  if (BACKDROPS.some((b) => b.id === bg && b.kind === 'scene')) { sctx.drawImage(sceneBitmap(bg, W, H), 0, 0); return; }
  sctx.fillStyle = '#101820'; sctx.fillRect(0, 0, W, H);
}

function drawBackdrop(now) {
  const W = stage.width, H = stage.height;
  const vw = video.videoWidth, vh = video.videoHeight;
  const bg = state.bg;
  if (bg === 'camera') {
    drawCover(sctx, video, vw, vh, W, H, state.mirror);
    return;
  }
  if (bg === 'blur') {
    drawBlurredRoom(W, H, vw, vh);
    if (!segmenter) return;
  } else {
    if (!segmenter) {
      drawCover(sctx, video, vw, vh, W, H, state.mirror);
      return;
    }
    paintBackground(bg, W, H);
  }
  grabMask(now);
  tmpCtx.clearRect(0, 0, W, H);
  drawCover(tmpCtx, video, vw, vh, W, H, state.mirror);
  if (backdropMask) {
    // mask drew with same cover+mirror transform into a temp full-res canvas via drawCover
    maskTmpCtx.clearRect(0, 0, W, H);
    drawCover(maskTmpCtx, backdropMask.canvas, vw, vh, W, H, state.mirror);
    tmpCtx.save();
    tmpCtx.globalCompositeOperation = 'destination-in';
    tmpCtx.drawImage(maskTmpCanvas, 0, 0);
    tmpCtx.restore();
  }
  sctx.drawImage(tmpCanvas, 0, 0);
}

function drawSwappedFace(src, norm, active, alphaPrev, smoothPrev, lockKey, dt) {
  const W = stage.width, H = stage.height;
  if (!src || !state.swapOn || state.swap.strength <= 0.01) return { alpha: active ? 1 : 0, smooth: smoothPrev };
  if (!norm) return { alpha: 0, smooth: smoothPrev };
  const alpha = nextSwapAlpha(alphaPrev, active, dt, state.fallback);
  if (alpha <= 0.01) return { alpha, smooth: smoothPrev };
  const dst = mapLandmarks(norm, { vw: video.videoWidth, vh: video.videoHeight, cw: W, ch: H, mirror: state.mirror });
  const smooth = smoothPoints(smoothPrev, dst, state.swap.smoothing);
  const pts = applyFaceLock(smooth, normalizeLock(state.faceLocks[lockKey]));
  const hull = convexHull(OVAL.map((i) => pts[i]));
  const bb = polyBBox(hull, W, H);
  const bw = bb.x1 - bb.x0, bh = bb.y1 - bb.y0;
  if (bw < 8 || bh < 8) return { alpha, smooth };

  layerCtx.clearRect(0, 0, W, H);
  warpFace(layerCtx, src.canvas, src.tris, pts, state.swap.expand);

  const baseImg = sctx.getImageData(bb.x0, bb.y0, bw, bh);
  const layerImg = layerCtx.getImageData(bb.x0, bb.y0, bw, bh);
  const baseView = { data: baseImg.data, w: bw, h: bh, ox: bb.x0, oy: bb.y0 };
  const layerView = { data: layerImg.data, w: bw, h: bh, ox: bb.x0, oy: bb.y0 };
  const dstStats = regionStats(baseView, hull, 3);
  const map = makeColorMap(src.stats, dstStats, 1);
  composeLayer(layerView, baseView, hull, map, { texture: state.swap.texture, colorMatch: state.swap.colorMatch });
  layerCtx.putImageData(layerImg, bb.x0, bb.y0);

  paintMask(maskCtx, hull, W, H, state.swap.feather);
  layerCtx.save();
  layerCtx.globalCompositeOperation = 'destination-in';
  layerCtx.drawImage(maskCanvas, 0, 0);
  layerCtx.restore();
  sctx.save();
  sctx.globalAlpha = state.swap.strength * alpha;
  sctx.drawImage(layerCanvas, 0, 0);
  sctx.restore();
  return { alpha, smooth };
}

function renderFrame(now) {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return;
  drawBackdrop(now);
  updateLockGuide(state.latestNorm || state.holdNorm);
  const dt = state.lastRenderAt ? Math.max(0, Math.min(120, now - state.lastRenderAt)) : 16.7;
  state.lastRenderAt = now;
  const r1 = drawSwappedFace(state.source, state.latestNorm || state.holdNorm, state.faceActive, state.swapAlpha, state.smoothPts, currentLockKey(), dt);
  state.swapAlpha = r1.alpha;
  state.smoothPts = r1.smooth;
  if (state.duo.enabled && state.duoSource) {
    const r2 = drawSwappedFace(state.duoSource, state.latestNorm2 || state.holdNorm2, state.faceActive2, state.swapAlpha2, state.smoothPts2, lockKeyFor('second', state.duo.faceId), dt);
    state.swapAlpha2 = r2.alpha;
    state.smoothPts2 = r2.smooth;
  } else {
    state.swapAlpha2 = 0;
  }
}

function syncTrackLabel() {
  let label = 'no face', cls = 'warn';
  if (state.faceActive && state.duo.enabled && state.faceActive2) { label = '2 faces locked'; cls = 'ok'; }
  else if (state.faceActive) { label = state.duo.enabled ? 'face 1 locked' : 'face locked'; cls = 'ok'; }
  else if (state.duo.enabled && state.faceActive2) { label = 'face 2 locked'; cls = 'ok'; }
  if (state.trackLabel === label) return;
  state.trackLabel = label;
  if (els['st-track']) { els['st-track'].textContent = label; els['st-track'].className = 'pill ' + cls; }
}

function detectFace(now) {
  if (!videoLandmarker || !state.cameraOn) return;
  let res = null;
  try { res = videoLandmarker.detectForVideo(video, now); } catch (err) { return; }
  const ordered = orderFaces(res && res.faceLandmarks ? res.faceLandmarks : []);
  // Keep face identities stable when two people cross or one briefly hides behind the other.
  const assigned = assignFaces(ordered, state.latestNorm, state.latestNorm2, state.duo.enabled);
  const first = assigned.first;
  const second = assigned.second;
  if (first && first.length >= 400) {
    state.latestNorm = first;
    state.holdNorm = first;
    state.lostFrames = 0;
    state.faceActive = true;
  } else {
    state.lostFrames++;
    if (state.lostFrames > 10) {
      state.faceActive = false;
      state.latestNorm = null;
      // keep smoothPts + holdNorm so the swap can fade (or hold) instead of popping out
    }
  }
  if (state.duo.enabled) {
    if (second && second.length >= 400) {
      state.latestNorm2 = second;
      state.holdNorm2 = second;
      state.lostFrames2 = 0;
      state.faceActive2 = true;
    } else {
      state.lostFrames2++;
      if (state.lostFrames2 > 10) { state.faceActive2 = false; state.latestNorm2 = null; }
    }
  } else {
    state.faceActive2 = false;
    state.latestNorm2 = null;
    state.holdNorm2 = null;
    state.smoothPts2 = null;
  }
  syncTrackLabel();
}

function tick(now) {
  requestAnimationFrame(tick);
  if (state.cameraOn && !state.trimBusy) {
    if (state.adaptive) {
      const work = state.perf.detect + state.perf.render;
      state.runFps = nextAdaptiveFps({ current: state.runFps || state.fps, target: state.fps, frameMs: work });
    } else if (state.runFps !== state.fps) {
      state.runFps = state.fps;
    }
    const frameMs = 1000 / Math.max(1, state.runFps);
    if (now - lastDetect >= frameMs) {
      lastDetect = now;
      const t0 = performance.now();
      detectFace(now);
      state.perf.detect = state.perf.detect * 0.8 + (performance.now() - t0) * 0.2;
    }
    if (now - lastRender >= frameMs) {
      lastRender = now;
      const t0 = performance.now();
      renderFrame(now);
      state.perf.render = state.perf.render * 0.8 + (performance.now() - t0) * 0.2;
      state.renderCount++;
    }
  }
  // meter
  if (analyser && meterData && state.cameraOn && audioCtx && audioCtx.state === 'running') {
    analyser.getByteTimeDomainData(meterData);
    let sum = 0;
    for (let i = 0; i < meterData.length; i += 4) { const v = (meterData[i] - 128) / 128; sum += v * v; }
    const rms = Math.sqrt(sum / (meterData.length / 4));
    state.micRms = rms;
    const pct = Math.min(100, Math.round(rms * 320));
    els['meter-bar'].style.width = pct + '%';
  } else {
    state.micRms = 0;
    if (els['meter-bar']) els['meter-bar'].style.width = '0%';
  }
  // ambience auto-duck: quieter while you speak (or hold push-to-talk); time-based so low fps still ducks fast
  if (ambEngine) {
    const duckDt = lastDuckAt ? Math.max(0, Math.min(250, now - lastDuckAt)) : 16.7;
    lastDuckAt = now;
    const speaking = state.fx.ptt ? state.pttHeld : state.micRms > 0.045;
    const targetDuck = duckLevel(speaking && state.ambience.enabled, state.fx.duck, state.fx.duckDepth);
    state.duckNow += (targetDuck - state.duckNow) * (1 - Math.exp(-duckDt / 90));
    if (Math.abs(ambEngine.duck - state.duckNow) > 0.01) ambEngine.setDuck(state.duckNow);
  }
  if (now - fpsWindowStart >= 1000) {
    const fps = Math.round((state.renderCount * 1000) / (now - fpsWindowStart));
    state.fpsShown = fps;
    if (els['st-fps']) els['st-fps'].textContent = fps + ' fps' + (state.adaptive && state.runFps !== state.fps ? ' · auto ' + state.runFps : '');
    state.renderCount = 0;
    fpsWindowStart = now;
  }
  if (clipRec && clipRec.isRecording() && now - lastRecUi > 200) { lastRecUi = now; recUI(); }
  if (state.wizardOpen && now - lastWizSync > 350) { lastWizSync = now; syncWizardUI(); }
}

// ---------- saved looks (face + lock + voice + room in one click) ----------
function faceSlotById(id) { return slotList().find((s) => s.id === id) || null; }

function renderLooks() {
  const wrap = els.looks;
  if (!wrap) return;
  if (els['look-count']) els['look-count'].textContent = state.identities.length ? state.identities.length + ' saved' : 'none yet';
  wrap.textContent = '';
  if (!state.identities.length) {
    const empty = document.createElement('div');
    empty.className = 'tip';
    empty.textContent = 'No looks yet. Set the face, voice and room you like, type a name above and press Save current.';
    wrap.append(empty);
    return;
  }
  for (const look of state.identities) {
    const slot = faceSlotById(look.faceId);
    const card = document.createElement('div');
    card.className = 'look' + (look.id === state.selectedLook ? ' active' : '');
    card.dataset.look = look.id;
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    if (slot) { const img = document.createElement('img'); img.src = slot.dataUrl || slot.url; img.alt = slot.name; card.append(img); }
    else { const ph = document.createElement('span'); ph.className = 'thumb'; ph.textContent = '?'; card.append(ph); }
    const meta = document.createElement('div'); meta.className = 'meta';
    const nm = document.createElement('div'); nm.className = 'nm'; nm.textContent = look.name;
    const sub = document.createElement('div'); sub.className = 'sub';
    const customBg = look.bg.startsWith('img:') ? state.customBgs.find((b) => 'img:' + b.id === look.bg) : null;
    sub.textContent = describeIdentity(look, { faceName: slot ? slot.name : '', customVoices: state.voice.custom, customBgs: state.customBgs, bgName: customBg ? customBg.name : '' });
    meta.append(nm, sub);
    const upd = document.createElement('button'); upd.type = 'button'; upd.className = 'act'; upd.textContent = '↻'; upd.title = 'Overwrite with current settings';
    upd.onclick = (e) => { e.stopPropagation(); overwriteLook(look.id); };
    const del = document.createElement('button'); del.type = 'button'; del.className = 'act del'; del.textContent = '×'; del.title = 'Delete look';
    del.onclick = (e) => { e.stopPropagation(); deleteLook(look.id); };
    card.append(meta, upd, del);
    card.onclick = () => applyLook(look.id);
    card.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); applyLook(look.id); } };
    wrap.append(card);
  }
}

function saveCurrentLook() {
  const raw = els['look-name'] ? els['look-name'].value : '';
  const slot = faceSlotById(state.selectedFaceId);
  const name = uniqueLookName(state.identities, cleanLookName(raw || (slot ? slot.name : 'My look')));
  const look = makeIdentity(name, state);
  state.identities = addIdentity(state.identities, look);
  state.selectedLook = look.id;
  if (els['look-name']) els['look-name'].value = '';
  saveStore(); renderLooks();
  toast('Saved look: ' + look.name);
}

function overwriteLook(id) {
  if (!findIdentity(state.identities, id)) return;
  state.identities = updateIdentity(state.identities, id, state);
  state.selectedLook = id;
  saveStore(); renderLooks();
  toast('Updated look with current settings');
}

function deleteLook(id) {
  state.identities = removeIdentity(state.identities, id);
  if (state.selectedLook === id) state.selectedLook = '';
  saveStore(); renderLooks();
  toast('Deleted look');
}

async function applyLook(id) {
  const look = findIdentity(state.identities, id);
  if (!look) return false;
  const patch = identityPatch(look, state.customBgs.map((b) => b.id));
  if (!patch) return false;
  state.selectedLook = id;
  state.voice.enabled = patch.voice.enabled;
  state.voice.selected = patch.voice.selected;
  state.voice.settings = normalizeVoice(patch.voice.settings);
  syncVoiceUI(); applyVoiceToGraph();
  state.blur = patch.blur;
  state.ambience = normalizeAmbience(patch.ambience);
  ensureAmbience(); syncAmbienceUI();
  state.mirror = patch.mirror;
  if (els['sel-mirror']) els['sel-mirror'].value = state.mirror ? '1' : '0';
  state.swap = { ...state.swap, ...patch.swap };
  syncSwapUI();
  state.fallback = patch.fallback;
  if (els['sel-fallback']) els['sel-fallback'].value = state.fallback;
  if (patch.lock) state.faceLocks[patch.lockKey] = patch.lock;
  syncLockUI();
  setBackground(patch.bg);
  saveStore();
  renderLooks();
  if (patch.faceId) {
    const ok = await selectFace(patch.faceId);
    if (!ok) toast('Look applied — its face was removed, keeping the current face');
  }
  syncLockUI();
  toast('Look: ' + look.name);
  return true;
}

// ---------- clip recorder (clean stage canvas + processed voice) ----------
let clipRec = null;
let recDest = null;
let recStream = null;
let lastRecUi = 0;

function ensureRecDest() {
  if (!audioCtx || !mainOut) return null;
  if (!recDest) {
    recDest = audioCtx.createMediaStreamDestination();
    mainOut.connect(recDest);
  }
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return recDest;
}

function recUI() {
  const on = !!(clipRec && clipRec.isRecording());
  const time = on ? formatClipTime(clipRec.elapsed()) : '0:00';
  if (els['btn-rec']) {
    els['btn-rec'].textContent = on ? '■ Stop ' + time : '● Record';
    els['btn-rec'].classList.toggle('stop', on);
  }
  if (els['btn-rec2']) { els['btn-rec2'].textContent = on ? '■ Stop recording' : '● Record clip'; els['btn-rec2'].classList.toggle('stop', on); }
  if (els['wiz-rec']) els['wiz-rec'].textContent = on ? '■ Stop recording' : '● Record clip';
  if (els['st-rec']) { els['st-rec'].hidden = !on; if (on) els['st-rec'].textContent = 'REC ' + time; }
  if (state.wizardOpen && els.wizard && !els.wizard.hidden) syncWizardUI();
}

function stopRecStreams() {
  if (!recStream) return;
  for (const t of recStream.getVideoTracks()) { try { t.stop(); } catch { /* ignore */ } }
  recStream = null;
}

function triggerDownload(url, name) {
  try {
    const a = document.createElement('a');
    a.href = url; a.download = name; a.style.display = 'none';
    document.body.append(a); a.click(); a.remove();
  } catch { /* the Download link stays in Studio */ }
}

function setCurrentClip(rec, download = false) {
  if (!rec) return;
  state.clip = rec;
  if (els['lnk-rec-dl']) { els['lnk-rec-dl'].href = rec.url; els['lnk-rec-dl'].download = rec.name; els['lnk-rec-dl'].hidden = false; }
  if (els['rec-box']) els['rec-box'].hidden = false;
  if (els['rec-preview']) { els['rec-preview'].src = rec.url; els['rec-preview'].hidden = false; }
  if (els['rec-info']) els['rec-info'].textContent = 'Selected ' + rec.name + ' · ' + formatClipTime(rec.durationMs) + ' · ' + formatClipSize(rec.size);
  if (download) triggerDownload(rec.url, rec.name);
  syncTrimUI();
  renderClipList();
}

function pushClip(rec, download = true) {
  const before = state.clips.slice();
  state.clips = addClip(state.clips, rec, 6);
  for (const old of before) {
    if (!state.clips.some((c) => c.id === old.id) && old !== state.clip) { try { URL.revokeObjectURL(old.url); } catch { /* ignore */ } }
  }
  setCurrentClip(rec, download);
}

function renderClipList() {
  const list = els['clip-list'];
  if (!list) return;
  if (els['clip-count']) els['clip-count'].textContent = state.clips.length ? state.clips.length + ' saved' : 'none yet';
  list.textContent = '';
  if (!state.clips.length) {
    const empty = document.createElement('div'); empty.className = 'tip'; empty.textContent = 'No clips yet — press Record (R).';
    list.append(empty);
    return;
  }
  for (const c of state.clips) {
    const row = document.createElement('div');
    row.className = 'clip-row' + (state.clip && state.clip.id === c.id ? ' active' : '');
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'clip-pick';
    const nm = document.createElement('b'); nm.textContent = c.name;
    const meta = document.createElement('span'); meta.textContent = formatClipTime(c.durationMs) + ' · ' + formatClipSize(c.size) + ' · ' + (/\.mp4$/i.test(c.name) ? 'MP4' : 'WebM');
    btn.append(nm, meta);
    btn.onclick = () => setCurrentClip(c, false);
    const dl = document.createElement('a'); dl.className = 'mini-btn'; dl.href = c.url; dl.download = c.name; dl.textContent = '↓'; dl.title = 'Download';
    const del = document.createElement('button'); del.type = 'button'; del.className = 'mini-btn'; del.textContent = '×'; del.title = 'Remove from list';
    del.onclick = () => {
      const wasCurrent = state.clip && state.clip.id === c.id;
      state.clips = removeClip(state.clips, c.id);
      if (wasCurrent) { state.clip = null; if (els['rec-box']) els['rec-box'].hidden = true; if (els['lnk-rec-dl']) els['lnk-rec-dl'].hidden = true; if (els['rec-preview']) { els['rec-preview'].hidden = true; els['rec-preview'].removeAttribute('src'); } syncTrimUI(); }
      try { URL.revokeObjectURL(c.url); } catch { /* ignore */ }
      renderClipList();
    };
    row.append(btn, dl, del);
    list.append(row);
  }
}

function currentTrimRange() {
  const dur = state.clip ? Math.max(0, state.clip.durationMs || 0) : 0;
  const a = Number(els['trim-start'] && els['trim-start'].value);
  const b = Number(els['trim-end'] && els['trim-end'].value);
  return normalizeTrim({ startMs: (a / 1000) * dur, endMs: (b / 1000) * dur }, dur);
}

function syncTrimUI() {
  const has = !!(state.clip && state.clip.durationMs > 0);
  if (els['trim-box']) els['trim-box'].hidden = !has;
  if (els['trim-info']) els['trim-info'].textContent = has ? 'Clip ' + formatClipTime(state.clip.durationMs) : '';
  if (has) {
    const dur = state.clip.durationMs;
    if (els['trim-start']) els['trim-start'].value = '0';
    if (els['trim-end']) els['trim-end'].value = '1000';
    if (els['trim-start-v']) els['trim-start-v'].textContent = '0:00';
    if (els['trim-end-v']) els['trim-end-v'].textContent = formatClipTime(dur);
    if (els['btn-trim']) els['btn-trim'].textContent = 'Trim & save';
  }
}

function setTrimBusyUI(busy) {
  if (els['btn-trim']) { els['btn-trim'].disabled = !!busy; els['btn-trim'].textContent = busy ? 'Trimming…' : 'Trim & save'; }
}

function renderTrimmedClip(clip, range) {
  return new Promise((resolve, reject) => {
    const vid = document.createElement('video');
    vid.src = clip.url; vid.preload = 'auto'; vid.muted = true; vid.playsInline = true;
    vid.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:2px;height:2px;opacity:0;pointer-events:none';
    document.body.append(vid);
    const cleanup = (stream) => {
      try { if (stream) stream.getTracks().forEach((t) => { try { t.stop(); } catch { /* ignore */ } }); } catch { /* ignore */ }
      try { vid.pause(); vid.removeAttribute('src'); vid.load(); vid.remove(); } catch { /* ignore */ }
    };
    vid.onerror = () => { cleanup(); reject(new Error('could not open the clip')); };
    vid.onloadedmetadata = async () => {
      let stream = null;
      let audioSrc = null;
      let ownCtx = null;
      let iv = 0;
      let raf = 0;
      let settled = false;
      const dbg = { videoDuration: vid.duration, videoReady: vid.readyState, frames: 0, started: 0, saved: 0, error: '' };
      window.LiveFace.lastTrim = dbg;
      const clearLoops = () => { if (iv) { clearInterval(iv); iv = 0; } if (raf) { cancelAnimationFrame(raf); raf = 0; } };
      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        clearLoops();
        cleanup(stream);
        try { if (audioSrc) audioSrc.disconnect(); } catch { /* ignore */ }
        if (ownCtx) ownCtx.close().catch(() => {});
        fn(val);
      };
      try {
        const vDur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration * 1000 : (clip.durationMs || 0);
        const r = normalizeTrim(range, vDur);
        dbg.vDur = vDur; dbg.range = r;
        if (r.endMs <= r.startMs) throw new Error('trim range is empty');
        const W = stage.width, H = stage.height;
        const c = document.createElement('canvas'); c.width = W; c.height = H;
        const cx = c.getContext('2d');
        stream = new MediaStream();
        let captureTrack = null;
        if (c.captureStream) {
          for (const t of c.captureStream(24).getVideoTracks()) { captureTrack = t; stream.addTrack(t); }
        }
        let ac = audioCtx;
        if (!ac) { ac = new AudioContext({ latencyHint: 'interactive' }); ownCtx = ac; }
        if (ac.state === 'suspended') await ac.resume().catch(() => {});
        let audioBuf = null;
        try {
          const arr = await clip.blob.arrayBuffer();
          audioBuf = await new Promise((res, rej) => { try { const p = ac.decodeAudioData(arr.slice(0), res, rej); if (p && p.catch) p.catch(rej); } catch (e) { rej(e); } });
        } catch { audioBuf = null; }
        if (audioBuf) {
          const ad = ac.createMediaStreamDestination();
          audioSrc = ac.createBufferSource(); audioSrc.buffer = audioBuf;
          audioSrc.connect(ad);
          for (const t of ad.stream.getAudioTracks()) stream.addTrack(t);
        }
        const rec = createClipRecorder({
          MediaRecorderImpl: window.MediaRecorder,
          isSupported: window.MediaRecorder && MediaRecorder.isTypeSupported ? (t) => MediaRecorder.isTypeSupported(t) : null,
          onUpdate: (u) => { dbg.saved = u.size; },
          onStop: (info) => { dbg.stopped = true; dbg.size = info.size; dbg.mime = info.mime; finish(resolve, { ...info, durationMs: r.durationMs, name: trimmedName(clip.name, info.ext), trimmed: true }); },
          onError: (err) => { dbg.error = String(err && err.message || err); finish(reject, err); },
        });
        rec.start(stream, { width: W, height: H, fps: state.fps || 24, format: state.recFormat });
        dbg.started = 1;
        // Seek to the trim start when the browser supports it; otherwise start at 0 and skip forward.
        let startAt = r.startMs;
        let seeked = false;
        await new Promise((res) => {
          const done = () => { if (res.done) return; res.done = true; res(); };
          vid.onseeked = () => { seeked = true; done(); };
          try { vid.currentTime = r.startMs / 1000; } catch { done(); }
          setTimeout(done, 900);
        });
        if (!seeked || !Number.isFinite(vid.currentTime) || vid.currentTime * 1000 > r.endMs + 400) {
          startAt = 0;
          try { vid.currentTime = 0; } catch { /* ignore */ }
        }
        dbg.seeked = seeked; dbg.startAt = startAt;
        let frames = 0;
        let ending = false;
        let endedPlayback = false;
        let audioStarted = false;
        const startAudioAt = (offsetMs) => {
          if (!audioSrc || audioStarted) return;
          audioStarted = true;
          const off = Math.max(0, (offsetMs - startAt) / 1000);
          try { audioSrc.start(0, off, Math.max(0.05, (r.endMs - Math.max(offsetMs, startAt)) / 1000)); } catch { /* ignore */ }
        };
        const stopSoon = () => {
          if (ending || settled) return;
          ending = true;
          if (iv) { clearInterval(iv); iv = 0; }
          if (raf) { cancelAnimationFrame(raf); raf = 0; }
          // flush a few final frames before closing the recorder
          let extra = 0;
          const flush = () => {
            if (settled) return;
            if (vid.readyState >= 2) { try { cx.drawImage(vid, 0, 0, W, H); frames++; dbg.frames = frames; if (captureTrack && captureTrack.requestFrame) try { captureTrack.requestFrame(); } catch { /* ignore */ } } catch { /* ignore */ } }
            extra++;
            if (extra < 4) { setTimeout(flush, 60); return; }
            try { rec.stop(); } catch { finish(reject, new Error('could not finish the trim')); }
          };
          setTimeout(flush, 80);
        };
        const draw = () => {
          if (settled || ending) return;
          const tMs = Number.isFinite(vid.currentTime) ? vid.currentTime * 1000 : 0;
          dbg.t = tMs;
          if (tMs < startAt - 80) return;
          startAudioAt(tMs);
          if (vid.readyState >= 2) {
            try { cx.drawImage(vid, 0, 0, W, H); frames++; dbg.frames = frames; if (captureTrack && captureTrack.requestFrame) { try { captureTrack.requestFrame(); } catch { /* ignore */ } } } catch { /* ignore */ }
          }
          const done = endedPlayback || vid.ended || tMs >= r.endMs;
          if (done && frames >= 2) stopSoon();
        };
        vid.onended = () => { endedPlayback = true; dbg.endedPlayback = true; if (frames < 2 && vid.readyState >= 2) { try { cx.drawImage(vid, 0, 0, W, H); frames++; } catch { /* ignore */ } } stopSoon(); };
        iv = setInterval(draw, 33);
        const rafLoop = () => { if (settled || ending) return; draw(); raf = requestAnimationFrame(rafLoop); };
        raf = requestAnimationFrame(rafLoop);
        const playTry = vid.play();
        if (playTry && playTry.then) playTry.catch((e) => { dbg.playError = String(e && e.message || e); });
        startAudioAt(startAt);
      } catch (err) {
        cleanup(stream);
        clearLoops();
        reject(err);
      }
    };
  });
}

async function trimCurrentClip() {
  const clip = state.clip;
  if (!clip || !clip.blob) { toast('Record a clip first'); return; }
  if (state.trimBusy) return;
  if (!recorderAvailable(window.MediaRecorder)) { toast('Trimming needs Chrome or Edge'); return; }
  const range = currentTrimRange();
  if (range.durationMs < 100) { toast('Pick a longer trim range'); return; }
  state.trimBusy = true;
  setTrimBusyUI(true);
  try {
    const out = await renderTrimmedClip(clip, range);
    if (!out || !out.blob || !out.blob.size) { toast('Trim produced an empty clip — try a longer range'); return; }
    const rec = {
      id: 'clip' + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36),
      name: out.name, blob: out.blob, url: URL.createObjectURL(out.blob),
      durationMs: out.durationMs, size: out.blob.size, mime: out.mime, createdAt: Date.now(), trimmed: true,
    };
    pushClip(rec, true);
    toast('Trimmed clip ready: ' + formatClipTime(rec.durationMs));
  } catch (err) {
    toast('Trim failed: ' + (err && err.message ? err.message : err));
  } finally {
    state.trimBusy = false;
    setTrimBusyUI(false);
  }
}

function onClipDone(info) {
  if (!info || !info.size) { toast('Clip was empty — try again'); recUI(); return; }
  const rec = {
    id: 'clip' + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36),
    name: info.name, blob: info.blob, url: URL.createObjectURL(info.blob),
    durationMs: info.durationMs, size: info.size, mime: info.mime, createdAt: Date.now(),
  };
  pushClip(rec, true);
  toast('Clip ready: ' + info.name + ' (' + formatClipSize(info.size) + ')');
  recUI();
}

function startRecording() {
  if (clipRec && clipRec.isRecording()) { stopRecording(); return; }
  if (!state.cameraOn) { toast('Start the camera first'); return; }
  if (!recorderAvailable(window.MediaRecorder)) { toast('Recording needs Chrome or Edge'); return; }
  if (!stage.captureStream) { toast('This browser cannot capture the stage canvas'); return; }
  let stream;
  try {
    stream = new MediaStream();
    const canvasStream = stage.captureStream(Math.max(15, Math.min(30, state.fps || 24)));
    for (const t of canvasStream.getVideoTracks()) stream.addTrack(t);
    const dest = ensureRecDest();
    if (dest) for (const t of dest.stream.getAudioTracks()) stream.addTrack(t);
  } catch (err) {
    toast('Could not start recording: ' + (err && err.message ? err.message : 'no stream'));
    return;
  }
  clipRec = createClipRecorder({
    MediaRecorderImpl: window.MediaRecorder,
    isSupported: window.MediaRecorder && MediaRecorder.isTypeSupported ? (t) => MediaRecorder.isTypeSupported(t) : null,
    onStop: (info) => { stopRecStreams(); onClipDone(info); },
    onError: (err) => { toast('Recording stopped: ' + (err && err.message ? err.message : 'error')); stopRecStreams(); recUI(); },
  });
  try {
    const out = clipRec.start(stream, { width: stage.width, height: stage.height, fps: state.fps || 24, format: state.recFormat });
    recStream = stream;
    const actualExt = /\.mp4(?:$|;)/i.test(out.mime) ? 'mp4' : 'webm';
    toast('Recording ' + actualExt.toUpperCase() + ' (' + out.mime.split(';')[0] + ') — press R or Stop when done', 3400);
  } catch (err) {
    clipRec = null;
    stopRecStreams();
    toast(err && err.message ? err.message : 'Could not record');
    return;
  }
  recUI();
}

function stopRecording() {
  if (!clipRec) return;
  if (clipRec.stop()) toast('Saving clip…', 1200);
  recUI();
}

// ---------- first-run setup guide ----------
let lastWizSync = 0;
const WIZ_BG_LABELS = { camera: 'Real room', blur: 'Blur', green: 'Green screen', sunset: 'Sunset', 'of-startup': 'Startup office', 'pb-cafe': 'Coffee shop' };
let wizardBuilt = false;

function buildWizard() {
  if (wizardBuilt || !els.wizard) return;
  wizardBuilt = true;
  if (els['wiz-dots']) {
    els['wiz-dots'].textContent = '';
    WIZARD_STEPS.forEach((s, i) => { const d = document.createElement('i'); d.dataset.step = s.id; els['wiz-dots'].append(d); });
  }
  if (els['wiz-faces']) {
    els['wiz-faces'].textContent = '';
    for (const id of QUICK_FACES) {
      const f = BUILTIN_FACES.find((x) => x.id === id);
      if (!f) continue;
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'face'; b.dataset.wface = f.id; b.title = f.name;
      const img = document.createElement('img'); img.src = f.url; img.alt = f.name; img.loading = 'lazy';
      const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = f.name;
      b.append(img, nm);
      b.onclick = async () => { await selectFace(f.id); syncWizardUI(); };
      els['wiz-faces'].append(b);
    }
  }
  if (els['wiz-voices']) {
    els['wiz-voices'].textContent = '';
    const voices = allVoices([]);
    for (const id of QUICK_VOICES) {
      const v = voices.find((x) => x.id === id);
      if (!v) continue;
      const b = document.createElement('button'); b.type = 'button'; b.className = 'voice'; b.dataset.wvoice = v.id; b.textContent = v.name; b.title = v.hint || v.name;
      b.onclick = () => { pickVoice(v.id); syncWizardUI(); };
      els['wiz-voices'].append(b);
    }
  }
  if (els['wiz-bgs']) {
    els['wiz-bgs'].textContent = '';
    for (const id of QUICK_BACKGROUNDS) {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'chip'; b.dataset.wbg = id; b.textContent = WIZ_BG_LABELS[id] || id;
      b.onclick = () => { setBackground(id); syncWizardUI(); };
      els['wiz-bgs'].append(b);
    }
  }
}

function wizardContext() {
  const slot = faceSlotById(state.selectedFaceId);
  const voices = allVoices(state.voice.custom);
  const v = voices.find((x) => x.id === state.voice.selected);
  const customBg = state.bg.startsWith('img:') ? state.customBgs.find((b) => 'img:' + b.id === state.bg) : null;
  return {
    cameraOn: state.cameraOn, modelReady: modelsReady,
    faceId: state.selectedFaceId, faceName: slot ? slot.name : '',
    voiceId: state.voice.enabled ? state.voice.selected : '', voiceName: state.voice.enabled && v ? v.name : '',
    bg: state.bg, bgName: customBg ? customBg.name : bgLabel(state.bg, state.customBgs),
  };
}

function syncWizardUI() {
  if (!els.wizard || els.wizard.hidden) return;
  const step = clampWizardStep(state.wizardStep);
  const def = WIZARD_STEPS[step];
  if (els['wiz-title']) els['wiz-title'].textContent = def.title;
  if (els['wiz-blurb']) els['wiz-blurb'].textContent = def.blurb;
  if (els['wiz-count']) els['wiz-count'].textContent = (step + 1) + ' / ' + WIZARD_STEPS.length;
  if (els['wiz-dots']) [...els['wiz-dots'].children].forEach((d, i) => d.classList.toggle('on', i <= step));
  for (const pane of els.wizard.querySelectorAll('.wiz-step')) pane.hidden = Number(pane.dataset.step) !== step;
  if (els['wiz-back']) els['wiz-back'].disabled = step === 0;
  if (els['wiz-next']) els['wiz-next'].textContent = isLastWizardStep(step) ? 'Finish' : 'Next';
  if (els['wiz-cam']) els['wiz-cam'].textContent = state.cameraOn ? 'Stop camera' : 'Start camera';
  if (els['wiz-cam-state']) {
    els['wiz-cam-state'].textContent = state.cameraOn ? (modelsReady ? 'camera on · model ready' : 'camera on · model loading') : 'camera off';
    els['wiz-cam-state'].className = 'pill' + (state.cameraOn ? ' ok' : '');
  }
  const ctx = wizardContext();
  if (els['wiz-checks']) {
    els['wiz-checks'].textContent = '';
    for (const c of wizardChecklist(ctx)) {
      const p = document.createElement('span');
      p.className = 'wiz-check' + (c.ok ? ' ok' : '');
      p.dataset.check = c.id;
      p.textContent = (c.ok ? '✓ ' : '· ') + c.label + (c.value ? ': ' + c.value : '');
      els['wiz-checks'].append(p);
    }
  }
  if (els['wiz-face-name']) els['wiz-face-name'].textContent = ctx.faceName ? 'Face: ' + ctx.faceName : 'No face picked yet — click one above, or add your photo';
  for (const b of els['wiz-faces'] ? els['wiz-faces'].querySelectorAll('[data-wface]') : []) b.classList.toggle('active', b.dataset.wface === state.selectedFaceId);
  for (const b of els['wiz-voices'] ? els['wiz-voices'].querySelectorAll('[data-wvoice]') : []) b.classList.toggle('active', b.dataset.wvoice === state.voice.selected && state.voice.enabled);
  for (const b of els['wiz-bgs'] ? els['wiz-bgs'].querySelectorAll('[data-wbg]') : []) b.classList.toggle('active', b.dataset.wbg === state.bg);
  if (els['wiz-summary']) els['wiz-summary'].textContent = 'Now: ' + wizardSummary(ctx);
  if (els['wiz-obs-state'] && state.obsStatus) {
    const r = state.obsStatus;
    els['wiz-obs-state'].textContent = r.ok
      ? ('OBS ' + (r.obsVersion || '') + ' · scene ' + (r.scene || '—') + ' · virtual cam ' + (r.virtualCamera ? 'ON' : 'off'))
      : ('OBS: ' + (r.error || 'not reachable'));
  }
  if (els['wiz-rec']) els['wiz-rec'].textContent = clipRec && clipRec.isRecording() ? '■ Stop recording' : '● Record clip';
}

function openWizard(step = 0) {
  if (!els.wizard) return;
  buildWizard();
  state.wizardOpen = true;
  state.wizardStep = clampWizardStep(step);
  els.wizard.hidden = false;
  syncWizardUI();
}

function closeWizard() {
  if (!els.wizard) return;
  state.wizardOpen = false;
  els.wizard.hidden = true;
  if (state.wizardVersion !== WIZARD_VERSION) {
    state.wizardVersion = WIZARD_VERSION;
    saveStore();
  }
}

function wizardGo(step) {
  state.wizardStep = clampWizardStep(step);
  syncWizardUI();
}

// ---------- browser-call tab share (no OBS, no cable) ----------
let shareCleanBefore = false;

function setShareInfo(info) {
  state.shareInfo = info;
  if (els['share-info']) els['share-info'].textContent = info ? info.text : '';
  if (els['share-box']) els['share-box'].hidden = !info;
  if (els['btn-share-stop']) els['btn-share-stop'].classList.toggle('on', !!info);
}

async function startShare() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) { toast('Tab sharing needs Chrome or Edge on this computer'); return; }
  if (state.shareStream) stopShare();
  shareCleanBefore = document.body.classList.contains('clean');
  if (!shareCleanBefore) setClean(true);
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: 'browser', frameRate: { ideal: 30 } },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      preferCurrentTab: true, selfBrowserSurface: 'include', surfaceSwitching: 'exclude', systemAudio: 'exclude',
    });
    state.shareStream = stream;
    const vt = stream.getVideoTracks()[0];
    const at = stream.getAudioTracks()[0];
    if (vt) vt.onended = () => stopShare(true);
    if (els['share-preview']) { els['share-preview'].srcObject = stream; els['share-preview'].play().catch(() => {}); }
    const st = vt && vt.getSettings ? vt.getSettings() : {};
    const w = st.width || stage.width, h = st.height || stage.height;
    const text = at
      ? 'Sharing ' + w + '×' + h + ' video + tab audio. Press Esc for controls; in the call pick this tab again as the shared source.'
      : 'Sharing ' + w + '×' + h + ' video — no tab audio. Re-share and tick “Also share tab audio” to send the changed voice.';
    setShareInfo({ active: true, video: { w, h }, audio: !!at, text });
    toast(at ? 'Sharing this tab with sound' : 'Sharing video only — enable “Also share tab audio”');
  } catch (err) {
    if (!shareCleanBefore) setClean(false);
    if (err && err.name !== 'NotAllowedError' && err.name !== 'AbortError') toast('Share failed: ' + (err.message || err.name));
  }
}

function stopShare(restoreClean = true) {
  const stream = state.shareStream;
  if (stream) { stream.getTracks().forEach((t) => { try { t.stop(); } catch { /* ignore */ } }); }
  state.shareStream = null;
  if (els['share-preview']) els['share-preview'].srcObject = null;
  setShareInfo(null);
  if (restoreClean && !shareCleanBefore && document.body.classList.contains('clean')) setClean(false);
}

// ---------- OBS WebSocket (talked to through the local server) ----------
function updateObsUI(text, cls = '') {
  if (!els['st-obs']) return;
  els['st-obs'].textContent = text;
  els['st-obs'].className = 'pill' + (cls ? ' ' + cls : '');
  if (cls !== 'bad') els['st-obs'].title = '';
}

async function obsCall(action) {
  if (!hub.caps.control) {
    const msg = obsDeniedMessage();
    updateObsUI('OBS: ' + msg, 'bad');
    toast(msg, 4200);
    return { ok: false, error: msg };
  }
  const payload = {
    action,
    host: (els['obs-host'].value || '127.0.0.1').trim(),
    port: Number(els['obs-port'].value) || 4455,
    password: els['obs-pass'].value || '',
    url: stageLink('stage=1'),
  };
  state.obs = { host: payload.host, port: payload.port, password: payload.password };
  saveStore();
  const busy = action === 'status' ? 'checking…' : action === 'setup' ? 'setting up scene…' : action === 'cam-on' ? 'starting virtual cam…' : 'stopping virtual cam…';
  updateObsUI('OBS: ' + busy, 'warn');
  let r;
  try {
    const res = await fetch('./api/obs', { method: 'POST', credentials: 'same-origin', headers: hubHeaders({ 'content-type': 'application/json' }), body: JSON.stringify(payload) });
    r = await res.json().catch(() => ({}));
    if (res.status === 401) r = { ok: false, error: 'Hub session expired — reopen LiveFace from the Hub' };
    else if (res.status === 403) r = { ok: false, error: (r && r.error) || 'OBS control needs an Operator or Admin access token' };
    else if (!res.ok) r = { ok: false, error: (r && r.error) || 'OBS request failed (HTTP ' + res.status + ')' };
  } catch {
    r = { ok: false, error: 'Local server unreachable — is LiveFace still running?' };
  }
  state.obsStatus = r;
  if (r && r.auto) {
    // OBS's own config or a nearby port answered: keep the working values so the next click needs no setup.
    if (r.auto.port) { state.obs.port = r.auto.port; if (els['obs-port']) els['obs-port'].value = String(r.auto.port); }
    if (r.auto.password) { state.obs.password = r.auto.password; if (els['obs-pass']) els['obs-pass'].value = r.auto.password; }
    saveStore();
  }
  if (r && r.ok) {
    if (r.auto) toast('OBS found' + (r.auto.port ? ' on port ' + r.auto.port : '') + (r.auto.password ? ' · password read from OBS' : ''));
    if (action === 'status') {
      updateObsUI('OBS ' + (r.obsVersion || '') + ' · scene ' + (r.scene || '—') + ' · virtual cam ' + (r.virtualCamera ? 'ON' : 'off'), r.virtualCamera ? 'ok' : '');
    } else if (action === 'setup') {
      updateObsUI('OBS scene ready: ' + r.scene + ' ← ' + r.url + (r.fitted ? ' (fitted)' : ''), 'ok');
      toast('OBS scene set up — press Start Virtual Cam');
    } else {
      updateObsUI('OBS: virtual cam ' + (r.virtualCamera ? 'ON' : 'off'), r.virtualCamera ? 'ok' : '');
      toast(r.virtualCamera ? 'OBS Virtual Camera on' : 'OBS Virtual Camera off');
    }
  } else {
    const msg = (r && r.error) || 'OBS failed';
    updateObsUI('OBS: ' + msg, 'bad');
    if (els['st-obs']) els['st-obs'].title = msg + (r && r.diagnosis && r.diagnosis.configFound ? '\nOBS config: ' + r.diagnosis.configPath : '');
    toast(msg, 5200);
  }
  if (state.wizardOpen) syncWizardUI();
  return r;
}

// ---------- UI wiring ----------
const swapSyncs = [];
function syncSwapUI() { for (const sync of swapSyncs) sync(); }
function bindSwapSlider(key, inputEl, valEl, fmt, persist = true) {
  const sync = () => {
    inputEl.value = state.swap[key];
    valEl.textContent = fmt(state.swap[key]);
  };
  inputEl.addEventListener('input', () => {
    state.swap[key] = Number(inputEl.value);
    valEl.textContent = fmt(state.swap[key]);
    if (persist) saveStore();
  });
  swapSyncs.push(sync);
  sync();
}
bindSwapSlider('strength', els['s-strength'], els['v-strength'], (v) => Math.round(v * 100) + '%');
bindSwapSlider('feather', els['s-feather'], els['v-feather'], (v) => Math.round(v) + 'px');
bindSwapSlider('texture', els['s-texture'], els['v-texture'], (v) => Math.round(v * 100) + '%');
bindSwapSlider('colorMatch', els['s-color'], els['v-color'], (v) => Math.round(v * 100) + '%');
bindSwapSlider('smoothing', els['s-smooth'], els['v-smooth'], (v) => Math.round(v * 100) + '%');

// ---------- face lock: Auto (just works) / Edit (fit to perfect) ----------
let lockSaveTimer = 0;
function queueLockSave() {
  clearTimeout(lockSaveTimer);
  lockSaveTimer = setTimeout(saveStore, 180);
}
function flushLockSave() { clearTimeout(lockSaveTimer); saveStore(); }
function currentLockKey() { return state.selectedFaceId || 'default'; }
function currentLock() { return normalizeLock(state.faceLocks[currentLockKey()]); }
function setLock(patch) {
  state.faceLocks[currentLockKey()] = normalizeLock({ ...currentLock(), ...patch });
  syncLockUI();
  queueLockSave();
}
function signed(v, digits = 0) { const r = Math.round(v * Math.pow(10, digits)) / Math.pow(10, digits); return (r > 0 ? '+' : '') + r; }
function resetLock(keys) {
  const patch = {};
  for (const k of (keys || ['dx', 'dy', 'scale', 'stretch', 'rot', 'flip'])) patch[k] = LOCK_DEFAULTS[k];
  setLock(patch);
  flushLockSave();
}
function syncLockUI() {
  const lock = currentLock();
  const editing = lock.mode === 'edit';
  if (els['lock-mode']) for (const chip of els['lock-mode'].querySelectorAll('.chip')) chip.classList.toggle('active', chip.dataset.lock === lock.mode);
  if (els['lock-edit']) els['lock-edit'].hidden = !editing;
  if (els['btn-lock-reset']) els['btn-lock-reset'].hidden = !editing;
  if (els['lock-tip']) els['lock-tip'].textContent = editing
    ? 'Drag to move · scroll or pinch to size · Shift = fine · arrows nudge · [ ] tilt · F flip · double-click resets. Saved for this face.'
    : 'Auto locks the swap to your face as it moves. Pick Edit for a dashed fit outline with size, height, move, tilt and flip.';
  if (els['st-lock']) {
    els['st-lock'].textContent = editing ? 'lock edit' : 'lock auto';
    els['st-lock'].className = 'pill' + (editing ? ' ok' : '');
  }
  stage.classList.toggle('lock-edit', editing);
  if (els['btn-lock-flip']) {
    els['btn-lock-flip'].classList.toggle('active', lock.flip);
    els['btn-lock-flip'].setAttribute('aria-pressed', lock.flip ? 'true' : 'false');
  }
  if (!editing && els['lock-guide']) els['lock-guide'].hidden = true;
  if (els['s-lock-scale']) {
    els['s-lock-scale'].value = lock.scale;
    els['v-lock-scale'].textContent = Math.round(lock.scale * 100) + '%';
    els['s-lock-stretch'].value = lock.stretch;
    els['v-lock-stretch'].textContent = Math.round(lock.stretch * 100) + '%';
    els['s-lock-x'].value = Math.round(lock.dx * 100);
    els['v-lock-x'].textContent = signed(lock.dx * 100) + '%';
    els['s-lock-y'].value = Math.round(lock.dy * 100);
    els['v-lock-y'].textContent = signed(lock.dy * 100) + '%';
    els['s-lock-rot'].value = Math.round(lock.rot);
    els['v-lock-rot'].textContent = signed(lock.rot) + '°';
  }
}
// Dashed fit outline over the stage while editing; hidden on the clean/OBS stage so it never leaks into a call.
function updateLockGuide(norm) {
  const g = els['lock-guide'];
  if (!g) return;
  const lock = currentLock();
  const W = stage.width, H = stage.height;
  const vw = video.videoWidth, vh = video.videoHeight;
  if (lock.mode !== 'edit' || !state.cameraOn || !norm || document.body.classList.contains('clean') || !vw || !vh) { g.hidden = true; return; }
  const dst = mapLandmarks(norm, { vw, vh, cw: W, ch: H, mirror: state.mirror });
  const fr = faceLockGuide(dst, lock);
  const wrap = g.parentElement;
  if (!wrap) { g.hidden = true; return; }
  const cr = stage.getBoundingClientRect();
  const wr = wrap.getBoundingClientRect();
  const k = cr.width / Math.max(1, W);
  if (!(k > 0) || !(cr.height > 0)) { g.hidden = true; return; }
  g.hidden = false;
  g.style.left = (cr.left - wr.left + fr.cx * k) + 'px';
  g.style.top = (cr.top - wr.top + fr.cy * k) + 'px';
  g.style.width = Math.max(4, fr.w * k) + 'px';
  g.style.height = Math.max(4, fr.h * k) + 'px';
  g.style.transform = 'translate(-50%, -50%) rotate(' + fr.rot + 'deg)';
  g.classList.toggle('flip', !!lock.flip);
}
function lockFaceWidthPx() {
  const pts = state.smoothPts;
  if (pts && pts[234] && pts[454]) {
    const w = Math.hypot(pts[454].x - pts[234].x, pts[454].y - pts[234].y);
    if (w > 20) return w;
  }
  if (pts) {
    let minX = Infinity, maxX = -Infinity;
    for (const i of OVAL) { const p = pts[i]; if (p) { if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x; } }
    if (maxX - minX > 20) return maxX - minX;
  }
  return Math.max(40, stage.width * 0.25);
}
// Stage gestures in Edit mode: drag = move, two-finger pinch = size, wheel = size, double-tap = reset.
const lockPointers = new Map();
let lockDrag = null;
let lockPinch = null;
let lastLockTap = 0, lastLockTapX = 0, lastLockTapY = 0;
stage.addEventListener('pointerdown', (e) => {
  if (currentLock().mode !== 'edit') return;
  const now = e.timeStamp || performance.now();
  if (lockPointers.size === 0 && now - lastLockTap < 450 && Math.hypot(e.clientX - lastLockTapX, e.clientY - lastLockTapY) < 14) {
    lastLockTap = 0;
    resetLock();
    toast('Face lock reset');
    return;
  }
  lastLockTap = now; lastLockTapX = e.clientX; lastLockTapY = e.clientY;
  lockPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  try { stage.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  if (lockPointers.size === 1) {
    lockDrag = { id: e.pointerId, x: e.clientX, y: e.clientY, lock: currentLock() };
    lockPinch = null;
  } else if (lockPointers.size === 2) {
    const pts = [...lockPointers.values()];
    lockPinch = { d: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1, scale: currentLock().scale };
    lockDrag = null;
  }
  e.preventDefault();
});
stage.addEventListener('pointermove', (e) => {
  if (!lockPointers.has(e.pointerId)) return;
  lockPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (lockPinch && lockPointers.size >= 2) {
    const pts = [...lockPointers.values()];
    const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1;
    setLock({ scale: lockPinch.scale * (d / lockPinch.d) });
    return;
  }
  if (!lockDrag || e.pointerId !== lockDrag.id) return;
  const rect = stage.getBoundingClientRect();
  const k = stage.width / Math.max(1, rect.width);
  const w = lockFaceWidthPx();
  const slow = e.shiftKey ? 0.25 : 1;
  setLock({
    dx: lockDrag.lock.dx + ((e.clientX - lockDrag.x) * k * slow) / w,
    dy: lockDrag.lock.dy + ((e.clientY - lockDrag.y) * k * slow) / w,
  });
});
function endLockPointer(e) {
  if (!lockPointers.has(e.pointerId)) return;
  lockPointers.delete(e.pointerId);
  if (lockPinch) {
    if (lockPointers.size < 2) {
      lockPinch = null;
      const rest = [...lockPointers.entries()][0];
      lockDrag = rest ? { id: rest[0], x: rest[1].x, y: rest[1].y, lock: currentLock() } : null;
    }
  } else if (lockDrag && e.pointerId === lockDrag.id) {
    lockDrag = null;
  }
  if (!lockPointers.size) flushLockSave();
}
stage.addEventListener('pointerup', endLockPointer);
stage.addEventListener('pointercancel', endLockPointer);
stage.addEventListener('wheel', (e) => {
  if (currentLock().mode !== 'edit') return;
  e.preventDefault();
  const delta = e.deltaY || e.deltaX || -1;
  const step = e.shiftKey ? 0.005 : 0.02;
  setLock({ scale: currentLock().scale + (delta < 0 ? step : -step) });
}, { passive: false });
window.addEventListener('pagehide', () => { flushLockSave(); stopPresence(); setPttHeld(false); });
window.addEventListener('keyup', (e) => { if (e.key === 't' || e.key === 'T') setPttHeld(false); });

els['btn-duo'].onclick = () => {
  state.duo.enabled = !state.duo.enabled;
  if (state.duo.enabled) {
    state.duo.faceId = pickSecondFace(slotList(), state.selectedFaceId, state.duo.faceId);
    ensureDuoSource();
  } else {
    state.duoSource = null; state.latestNorm2 = null; state.holdNorm2 = null; state.smoothPts2 = null; state.faceActive2 = false; state.swapAlpha2 = 0;
  }
  state.smoothPts2 = null;
  saveStore();
  syncFxUI();
  syncTrackLabel();
  nudgePresence();
  toast(state.duo.enabled ? 'Two-face swap on — pick who goes on the second face' : 'Two-face swap off');
};
els['sel-face2'].onchange = () => {
  state.duo.faceId = els['sel-face2'].value;
  saveStore();
  if (state.duo.enabled) ensureDuoSource();
  nudgePresence();
};
els['chk-ptt'].onchange = () => {
  state.fx.ptt = els['chk-ptt'].checked;
  saveStore();
  applyPttToGraph();
  toast(state.fx.ptt ? 'Push-to-talk on — hold T (or the button) to talk' : 'Push-to-talk off — mic always open');
};
const pttDown = (e) => { if (e && e.preventDefault) e.preventDefault(); setPttHeld(true); };
const pttUp = () => setPttHeld(false);
els['btn-ptt'].addEventListener('pointerdown', pttDown);
els['btn-ptt'].addEventListener('pointerup', pttUp);
els['btn-ptt'].addEventListener('pointerleave', pttUp);
els['btn-ptt'].addEventListener('pointercancel', pttUp);
window.addEventListener('blur', pttUp);
els['chk-duck'].onchange = () => { state.fx.duck = els['chk-duck'].checked; saveStore(); syncFxUI(); };
els['s-duck'].addEventListener('input', () => {
  state.fx.duckDepth = clamp(Number(els['s-duck'].value) || 0.55, 0.2, 0.95);
  els['v-duck'].textContent = Math.round(state.fx.duckDepth * 100) + '%';
  saveStore();
});
els['s-sfxvol'].addEventListener('input', () => {
  state.fx.volume = clamp(Number(els['s-sfxvol'].value) || 0, 0, 1);
  els['v-sfxvol'].textContent = Math.round(state.fx.volume * 100) + '%';
  if (sfx) sfx.setVolume(state.fx.volume);
  saveStore();
});
els['btn-stage-copy'].onclick = async () => {
  const text = stageLink('stage=1');
  try { await navigator.clipboard.writeText(text); toast('Stage link copied'); }
  catch {
    try { els['stage-link-in'].select(); document.execCommand('copy'); toast('Stage link copied'); }
    catch { toast('Select the link and copy it'); }
  }
};
els['btn-stage-open'].onclick = () => window.open(stageLink('stage=1'), '_blank', 'noopener');
els['btn-qr-toggle'].onclick = () => {
  const box = els['qr-box'];
  box.hidden = !box.hidden;
  els['btn-qr-toggle'].textContent = box.hidden ? 'Show QR' : 'Hide QR';
  if (!box.hidden) {
    const link = stageLink('stage=1');
    try {
      drawQRCanvas(els['qr-stage'], link);
      els['qr-note'].textContent = 'Scan to open the clean stage: ' + location.host + ' · signed session grant (expires after 12 h).';
    } catch (err) {
      els['qr-note'].textContent = 'Link is too long for a QR code — use Copy instead.';
    }
  }
};
els['sel-rec-format'].onchange = () => { state.recFormat = els['sel-rec-format'].value === 'mp4' ? 'mp4' : 'webm'; saveStore(); };
els['trim-start'].addEventListener('input', () => {
  const dur = state.clip ? state.clip.durationMs : 0;
  let a = Number(els['trim-start'].value), b = Number(els['trim-end'].value);
  if (a > b - 20) { a = Math.max(0, b - 20); els['trim-start'].value = String(a); }
  els['trim-start-v'].textContent = formatClipTime((a / 1000) * dur);
});
els['trim-end'].addEventListener('input', () => {
  const dur = state.clip ? state.clip.durationMs : 0;
  let a = Number(els['trim-start'].value), b = Number(els['trim-end'].value);
  if (b < a + 20) { b = Math.min(1000, a + 20); els['trim-end'].value = String(b); }
  els['trim-end-v'].textContent = formatClipTime((b / 1000) * dur);
});
els['btn-trim'].onclick = () => trimCurrentClip();

els['btn-cam'].onclick = () => startCamera();
els['btn-swap'].onclick = () => {
  state.swapOn = !state.swapOn;
  els['btn-swap'].textContent = state.swapOn ? 'Swapped' : 'Original';
  els['btn-swap'].classList.toggle('on', state.swapOn);
};
els['btn-snap'].onclick = snapFromCamera;
els['lock-mode'].onclick = (e) => {
  const chip = e.target.closest('.chip');
  if (!chip) return;
  setLock({ mode: chip.dataset.lock });
  if (chip.dataset.lock === 'edit') toast('Edit face lock — drag the stage, scroll to size, or use the sliders');
};
els['s-lock-scale'].addEventListener('input', () => setLock({ scale: Number(els['s-lock-scale'].value) }));
els['s-lock-stretch'].addEventListener('input', () => setLock({ stretch: Number(els['s-lock-stretch'].value) }));
els['s-lock-x'].addEventListener('input', () => setLock({ dx: Number(els['s-lock-x'].value) / 100 }));
els['s-lock-y'].addEventListener('input', () => setLock({ dy: Number(els['s-lock-y'].value) / 100 }));
els['s-lock-rot'].addEventListener('input', () => setLock({ rot: Number(els['s-lock-rot'].value) }));
for (const [id, key, field] of [['s-lock-scale', 'scale', 'Scale'], ['s-lock-stretch', 'stretch', 'Height'], ['s-lock-x', 'dx', 'Move X'], ['s-lock-y', 'dy', 'Move Y'], ['s-lock-rot', 'rot', 'Tilt']]) {
  const input = els[id];
  if (!input) continue;
  input.addEventListener('change', flushLockSave);
  input.addEventListener('dblclick', () => { resetLock([key]); toast(field + ' reset'); });
}
els['btn-lock-flip'].onclick = () => { setLock({ flip: !currentLock().flip }); toast(currentLock().flip ? 'Flip on' : 'Flip off'); };
els['btn-lock-reset'].onclick = () => { resetLock(); toast('Face lock reset'); };
els['btn-lock-all'].onclick = () => {
  const l = currentLock();
  const geom = normalizeLock({ mode: 'edit', dx: l.dx, dy: l.dy, scale: l.scale, stretch: l.stretch, rot: l.rot, flip: l.flip });
  const keys = new Set(['default', ...BUILTIN_FACES.map((f) => f.id), ...state.customFaces.map((f) => f.id)]);
  for (const key of keys) state.faceLocks[key] = { ...geom };
  flushLockSave();
  syncLockUI();
  renderFaceList();
  toast('Fit applied to all faces');
};
els['face-filter'].onclick = (e) => {
  const chip = e.target.closest('.chip');
  if (!chip) return;
  state.faceFilter = chip.dataset.g;
  renderFaceList();
};
els['btn-rec'].onclick = () => startRecording();
els['btn-rec2'].onclick = () => startRecording();
els['btn-save-look'].onclick = saveCurrentLook;
els['look-name'].addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveCurrentLook(); } });
els['btn-help-wizard'].onclick = () => { els.help.hidden = true; openWizard(0); };
els['wiz-close'].onclick = closeWizard;
els['wiz-skip'].onclick = closeWizard;
els['wiz-back'].onclick = () => wizardGo(prevWizardStep(state.wizardStep));
els['wiz-next'].onclick = () => { if (isLastWizardStep(state.wizardStep)) closeWizard(); else wizardGo(nextWizardStep(state.wizardStep)); };
els['wiz-cam'].onclick = async () => { await startCamera(); syncWizardUI(); };
els['wiz-face-file'].onchange = (e) => { const f = e.target.files && e.target.files[0]; if (f) addFaceFromFile(f).then(syncWizardUI); e.target.value = ''; };
els['wiz-obs-setup'].onclick = () => obsCall('setup');
els['wiz-obs-cam'].onclick = () => obsCall('cam-on');
els['wiz-share'].onclick = () => { startShare().then(syncWizardUI); };
els['wiz-rec'].onclick = () => { startRecording(); syncWizardUI(); };
els.wizard.addEventListener('click', (e) => { if (e.target === els.wizard) closeWizard(); });
for (const tab of document.querySelectorAll('.tab')) {
  tab.onclick = () => {
    for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t === tab);
    for (const p of ['face', 'voice', 'looks', 'fx', 'output', 'studio']) $('pane-' + p).hidden = tab.dataset.tab !== p;
    if (tab.dataset.tab === 'studio') syncStageLinkUI();
  };
}
els['face-file'].onchange = (e) => { const f = e.target.files && e.target.files[0]; if (f) addFaceFromFile(f); e.target.value = ''; };
els['face-tip'].parentElement.addEventListener('dragover', (e) => e.preventDefault());
els['face-tip'].parentElement.addEventListener('drop', (e) => {
  e.preventDefault();
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) addFaceFromFile(f);
});
window.addEventListener('paste', (e) => {
  const items = (e.clipboardData && e.clipboardData.items) || [];
  for (const it of items) if (it.kind === 'file' && /^image\//.test(it.type)) { addFaceFromFile(it.getAsFile()); break; }
});

els['btn-voice'].onclick = () => {
  state.voice.enabled = !state.voice.enabled;
  syncVoiceUI();
  applyVoiceToGraph();
  saveStore();
};
els['voice-file'].onchange = (e) => { const f = e.target.files && e.target.files[0]; if (f) addVoiceFromSample(f); e.target.value = ''; };
els['btn-save-voice'].onclick = saveCustomVoice;
els['btn-amb'].onclick = () => {
  state.ambience.enabled = !state.ambience.enabled;
  ensureAmbience();
  saveStore();
  syncAmbienceUI();
};
els['s-ambvol'].addEventListener('input', () => {
  state.ambience.volume = clamp(Number(els['s-ambvol'].value) || 0, 0, 1);
  els['v-ambvol'].textContent = Math.round(state.ambience.volume * 100) + '%';
  if (ambEngine) ambEngine.setVolume(state.ambience.volume);
  saveStore();
});
els['btn-reset-voice'].onclick = () => {
  state.voice.settings = normalizeVoice({ ...VOICE_DEFAULTS });
  state.voice.selected = 'natural';
  saveStore(); syncVoiceUI(); applyVoiceToGraph();
};
for (const input of els['voice-sliders'].querySelectorAll('input[data-vk]')) {
  input.addEventListener('input', () => onVoiceSlider(input.dataset.vk, input.value));
}
els['sel-mic'].onchange = async () => {
  state.micId = els['sel-mic'].value;
  saveStore();
  if (state.cameraOn) await startAudio();
};
if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
  navigator.mediaDevices.addEventListener('devicechange', () => { if (state.cameraOn) refreshMics(); refreshOutputs(); });
}

// studio: output sink, monitor, delay, share, OBS
els['sel-out'].onchange = async () => {
  state.routing.sinkId = els['sel-out'].value || '';
  state.sinkApplied = false;
  saveStore();
  await applySink();
};
els['btn-out-refresh'].onclick = () => refreshOutputs();
els['chk-autocable'].onchange = async () => {
  state.routing.autoCable = els['chk-autocable'].checked;
  saveStore();
  if (state.routing.autoCable && !state.routing.sinkId) await refreshOutputs();
  syncStudioUI();
};
els['chk-monitor'].onchange = async () => {
  state.routing.monitor = els['chk-monitor'].checked;
  saveStore();
  await syncMonitor();
  syncStudioUI();
};
els['s-delay'].addEventListener('input', () => {
  state.routing.delayMs = clamp(Math.round(Number(els['s-delay'].value) || 0), 0, 400);
  els['v-delay'].textContent = formatDelay(state.routing.delayMs);
  applyDelayToGraph();
  saveStore();
});
els['btn-share'].onclick = () => startShare();
els['btn-share-stop'].onclick = () => stopShare(true);
els['btn-obs-setup'].onclick = () => obsCall('setup');
els['btn-obs-status'].onclick = () => obsCall('status');
els['btn-obs-cam-on'].onclick = () => obsCall('cam-on');
els['btn-obs-cam-off'].onclick = () => obsCall('cam-off');
for (const id of ['obs-host', 'obs-port', 'obs-pass']) {
  els[id].addEventListener('change', () => {
    state.obs = { host: (els['obs-host'].value || '127.0.0.1').trim(), port: Number(els['obs-port'].value) || 4455, password: els['obs-pass'].value || '' };
    saveStore();
  });
}
els['sel-fallback'].onchange = () => { state.fallback = normalizeFallback(els['sel-fallback'].value); saveStore(); };
els['chk-adaptive'].onchange = () => { state.adaptive = els['chk-adaptive'].checked; saveStore(); };

els['sel-res'].onchange = () => {
  state.res = els['sel-res'].value;
  setupCanvases();
  saveStore();
};
els['sel-fps'].onchange = () => { state.fps = Number(els['sel-fps'].value) || 24; state.runFps = state.fps; saveStore(); };
function syncBgSelect() {
  const sel = els['sel-bg'];
  if (!sel) return;
  if (![...sel.options].some((o) => o.value === state.bg)) {
    const o = document.createElement('option');
    o.value = state.bg;
    o.textContent = state.bg;
    sel.append(o);
  }
  sel.value = state.bg;
}

function updateBlurUI() {
  if (els['blur-wrap']) els['blur-wrap'].classList.toggle('off', state.bg !== 'blur');
  if (els['s-blur']) els['s-blur'].value = String(state.blur);
  if (els['v-blur']) els['v-blur'].textContent = Math.round(state.blur * 100) + '%';
}

function renderBgGrid() {
  const wrap = els['bg-grid'];
  if (!wrap) return;
  const filterBar = els['bg-filter'];
  if (filterBar) {
    filterBar.textContent = '';
    const groups = BACKDROP_GROUPS.concat([{ id: 'custom', name: 'Photos' }]);
    for (const g of groups) {
      const count = g.id === 'all' ? BACKDROPS.length + state.customBgs.length
        : g.id === 'custom' ? state.customBgs.length : backdropsInGroup(g.id).length;
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip' + (state.bgFilter === g.id ? ' active' : '');
      chip.dataset.bgf = g.id;
      chip.textContent = g.name + ' ' + count;
      chip.onclick = () => { state.bgFilter = g.id; renderBgGrid(); };
      filterBar.append(chip);
    }
  }
  wrap.textContent = '';
  const entries = backdropsInGroup(state.bgFilter).map((b) => ({ ...b }));
  if (state.bgFilter === 'all' || state.bgFilter === 'custom') {
    for (const c of state.customBgs) entries.push({ id: imageBgId(c.id), name: c.name, kind: 'custom', custom: c });
  }
  for (const bg of entries) {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'bg-tile' + (bg.id === state.bg ? ' active' : '');
    tile.dataset.bg = bg.id;
    tile.title = bg.name;
    if (bg.kind === 'scene') {
      const c = document.createElement('canvas');
      c.width = 160; c.height = 90;
      paintScene(c.getContext('2d'), bg.id, 160, 90);
      tile.append(c);
    } else if (bg.kind === 'solid') {
      const sw = document.createElement('span'); sw.className = 'sw'; sw.style.background = bg.color;
      tile.append(sw);
    } else if (bg.kind === 'camera' || bg.kind === 'blur') {
      const sw = document.createElement('span');
      sw.className = 'sw sw-room' + (bg.kind === 'blur' ? ' blurry' : '');
      tile.append(sw);
    } else if (bg.kind === 'custom' && bg.custom) {
      const img = document.createElement('img');
      img.src = bg.custom.dataUrl; img.alt = bg.custom.name; img.loading = 'lazy';
      tile.append(img);
    }
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = bg.name;
    tile.append(nm);
    if (bg.kind === 'custom') {
      const del = document.createElement('span');
      del.className = 'del'; del.textContent = '×'; del.title = 'Remove background';
      del.onclick = (ev) => {
        ev.stopPropagation();
        state.customBgs = state.customBgs.filter((b) => b.id !== bg.custom.id);
        state.bgImages.delete(bg.custom.id);
        media.remove('bgs', bg.custom.id).catch(() => {});
        if (state.bg === bg.id) state.bg = 'camera';
        setBackground(state.bg);
      };
      tile.append(del);
    }
    tile.onclick = () => setBackground(bg.id);
    wrap.append(tile);
  }
  syncBgSelect();
  updateBlurUI();
}

function setBackground(bg) {
  state.bg = normalizeBg(bg, state.customBgs.map((b) => b.id));
  saveStore();
  renderBgGrid();
  if (state.bg !== 'camera') initSegmenter();
  if (isImageBg(state.bg)) loadBgImage(state.bg);
}

function addBgFromFile(file) {
  if (!file || !/^image\//.test(file.type)) { toast('Pick an image file (JPG/PNG/WEBP)'); return; }
  const url = URL.createObjectURL(file);
  loadImage(url).then((img) => {
    URL.revokeObjectURL(url);
    const max = 1280;
    const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(img.naturalWidth * scale));
    c.height = Math.max(1, Math.round(img.naturalHeight * scale));
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const id = 'b' + Date.now().toString(36);
    const name = (file.name || 'Photo').replace(/\.[a-z0-9]+$/i, '').slice(0, 20) || 'Photo';
    const entry = { id, name, dataUrl: c.toDataURL('image/jpeg', 0.84) };
    const before = state.customBgs.length;
    state.customBgs = addCustomBg(state.customBgs, entry, MAX_CUSTOM_BGS);
    if (state.customBgs.length === before && !state.customBgs.some((b) => b.id === id)) {
      toast('Background shelf is full — remove one first');
      return;
    }
    media.put('bgs', entry).catch(() => {});
    saveStore();
    loadBgImage(imageBgId(id)).then(() => setBackground(imageBgId(id)));
    toast('Background: ' + name);
  }).catch((err) => {
    URL.revokeObjectURL(url);
    console.warn(err);
    toast('Could not use that picture as a background');
  });
}

els['sel-bg'].onchange = () => setBackground(els['sel-bg'].value);
els['bg-file'].onchange = (e) => { const f = e.target.files && e.target.files[0]; if (f) addBgFromFile(f); e.target.value = ''; };
els['s-blur'].addEventListener('input', () => {
  state.blur = clamp(Number(els['s-blur'].value) || 0, 0, 1);
  els['v-blur'].textContent = Math.round(state.blur * 100) + '%';
  saveStore();
});
els['sel-mirror'].onchange = () => { state.mirror = els['sel-mirror'].value === '1'; state.smoothPts = null; saveStore(); };

// ---------- video source controls ----------
els['vid-file'].onchange = (e) => { const f = e.target.files && e.target.files[0]; if (f) playVideoFile(f); e.target.value = ''; };
els['btn-vid-play'].onclick = () => toggleVideoPlay();
els['btn-vid-stop'].onclick = () => stopVideo();
els['btn-vid-loop'].onclick = () => { state.video.loop = !state.video.loop; applyVideoAudio(); saveStore(); syncVideoUI(); };
els['btn-vid-mute'].onclick = () => { state.video.muted = !state.video.muted; applyVideoAudio(); saveStore(); syncVideoUI(); };
els['s-vidvol'].addEventListener('input', () => {
  state.video.volume = Math.round(clamp(Number(els['s-vidvol'].value) || 0, 0, 1) * 100) / 100;
  applyVideoAudio();
  syncVideoUI();
});
els['s-vidvol'].addEventListener('change', () => saveStore());
els['sel-vid-speed'].onchange = () => {
  state.video = normalizeVideoSettings({ ...state.video, speed: Number(els['sel-vid-speed'].value) });
  applyVideoAudio();
  saveStore();
  syncVideoUI();
};
els['vid-seek'].addEventListener('input', () => {
  if (!state.videoOn || !Number.isFinite(vidEl.duration) || vidEl.duration <= 0) return;
  vidSeeking = true;
  const ms = (Number(els['vid-seek'].value) / 1000) * vidEl.duration * 1000;
  vidEl.currentTime = clampSeekMs(ms, vidEl.duration * 1000) / 1000;
  els['vid-time'].textContent = formatVideoTime(ms) + ' / ' + formatVideoTime(vidEl.duration * 1000);
});
els['vid-seek'].addEventListener('change', () => { vidSeeking = false; updateVideoTimeUI(); });
stage.addEventListener('dragover', (e) => { e.preventDefault(); });
stage.addEventListener('drop', (e) => {
  e.preventDefault();
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f && isVideoFile(f)) playVideoFile(f);
});
vidEl.addEventListener('timeupdate', () => { if (state.videoOn && !vidSeeking) updateVideoTimeUI(); });
vidEl.addEventListener('ended', () => {
  if (!state.videoOn) return;
  if (playbackAfterEnded(state.video) === 'replay') { vidEl.currentTime = 0; vidEl.play().catch(() => {}); }
  else { state.videoPaused = true; syncVideoUI(); }
});
// Show clip speed choices in the picker
for (const s of [0.5, 0.75, 1, 1.25, 1.5, 2]) {
  const o = document.createElement('option');
  o.value = String(s); o.textContent = speedLabel(s);
  els['sel-vid-speed'].append(o);
}

function setClean(on) {
  document.body.classList.toggle('clean', on);
  els['btn-stage'].textContent = on ? 'Show controls' : 'Clean stage';
}
els['btn-stage'].onclick = () => setClean(!document.body.classList.contains('clean'));
els['btn-popout'].onclick = () => {
  const w = window.open(stageLink('stage=1'), 'liveface-stage', 'width=1280,height=760');
  if (!w) toast('Allow pop-ups to open the clean window');
};
els['btn-full'].onclick = () => {
  const target = document.body.classList.contains('clean') ? stage : document.documentElement;
  if (document.fullscreenElement) document.exitFullscreen();
  else target.requestFullscreen && target.requestFullscreen();
};
els['btn-help'].onclick = () => { els.help.hidden = false; };
els['btn-help-close'].onclick = () => { els.help.hidden = true; };
els.help.addEventListener('click', (e) => { if (e.target === els.help) els.help.hidden = true; });
window.addEventListener('keydown', (e) => {
  if (e.target && e.target.matches && e.target.matches('input, select, textarea')) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (state.wizardOpen) { if (e.key === 'Escape') closeWizard(); return; }
  if (currentLock().mode === 'edit') {
    const lock = currentLock();
    const step = e.shiftKey ? 0.005 : 0.01;
    let handled = true;
    switch (e.key) {
      case 'ArrowLeft': setLock({ dx: lock.dx - step }); break;
      case 'ArrowRight': setLock({ dx: lock.dx + step }); break;
      case 'ArrowUp': setLock({ dy: lock.dy - step }); break;
      case 'ArrowDown': setLock({ dy: lock.dy + step }); break;
      case '+': case '=': setLock({ scale: lock.scale + 0.02 }); break;
      case '-': case '_': setLock({ scale: lock.scale - 0.02 }); break;
      case '[': setLock({ rot: lock.rot - 1 }); break;
      case ']': setLock({ rot: lock.rot + 1 }); break;
      case 'f': case 'F': setLock({ flip: !lock.flip }); break;
      case '0': resetLock(); toast('Face lock reset'); break;
      default: handled = false;
    }
    if (handled) { e.preventDefault(); return; }
  }
  if (e.shiftKey && /^Digit[1-8]$/.test(e.code)) {
    const idx = Number(e.code.slice(5)) - 1;
    if (SOUNDBOARD[idx]) { e.preventDefault(); playSfx(SOUNDBOARD[idx].id); }
  }
  if ((e.key === 't' || e.key === 'T') && !e.repeat) { e.preventDefault(); setPttHeld(true); }
  if (e.code === 'Space') { e.preventDefault(); els['btn-swap'].click(); }
  if (e.key === 'r' || e.key === 'R') { e.preventDefault(); startRecording(); }
  if (e.key === 'h' || e.key === 'H') setClean(!document.body.classList.contains('clean'));
  if (e.key === 'Escape') { els.help.hidden = true; if (document.body.classList.contains('clean')) setClean(false); }
});

// ---------- boot ----------
function applySavedUI() {
  els['sel-res'].value = state.res;
  els['sel-fps'].value = String(state.fps);
  renderBgGrid();
  els['sel-mirror'].value = state.mirror ? '1' : '0';
  els['obs-host'].value = state.obs.host;
  els['obs-port'].value = String(state.obs.port);
  els['obs-pass'].value = state.obs.password;
  syncVoiceUI();
  syncAmbienceUI();
  syncSwapUI();
  renderFaceList();
  renderLooks();
  syncLockUI();
  syncStudioUI();
  syncVideoUI();
  renderOutputSelect();
  refreshOutputs();
  syncFxUI();
  syncStageLinkUI();
  renderClipList();
  syncTrimUI();
  if (els['sel-rec-format']) {
    const ok = mp4Supported(window.MediaRecorder && MediaRecorder.isTypeSupported ? (t) => MediaRecorder.isTypeSupported(t) : null);
    const mp4Opt = els['sel-rec-format'].querySelector('option[value="mp4"]');
    if (mp4Opt) { mp4Opt.disabled = !ok; mp4Opt.textContent = ok ? 'MP4' : 'MP4 (not supported here)'; }
    if (!ok && state.recFormat === 'mp4') state.recFormat = 'webm';
    els['sel-rec-format'].value = state.recFormat;
  }
}

async function hydrateMedia() {
  try {
    await media.init();
    state.mediaMode = media.mode;
    const faces = await media.hydrate('faces', state.customFaces);
    state.customFaces = faces.entries.slice(0, 24);
    const bgs = await media.hydrate('bgs', state.customBgs);
    state.customBgs = bgs.entries.map(sanitizeCustomBg).filter(Boolean).slice(0, MAX_CUSTOM_BGS);
    state.mediaStored = media.usingIDB;
    if (faces.migrated || bgs.migrated || state.mediaStored) saveStore();
  } catch (err) {
    console.warn('media store unavailable, keeping photos in localStorage', err);
    state.mediaMode = 'local';
    state.mediaStored = false;
  }
}

async function boot() {
  await loadSession();
  applySessionUI();
  if (els['st-model']) els['st-model'].addEventListener('click', () => { if (!modelsReady) retryModels(); });
  if (els['st-role']) els['st-role'].addEventListener('click', () => { if (hub.mode === 'hub' && !hub.caps.view) refreshSession({ announce: true }); });
  await hydrateMedia();
  applySavedUI();
  setupCanvases();
  buildWizard();
  requestAnimationFrame(tick);
  if (isStageWindow) setClean(true);
  if (hub.mode === 'hub' && !hub.caps.view) {
    // The page shell loaded but Stage is off for this token: skip the 403 vendor downloads
    // and wait for the Hub to switch Stage back on.
    markModelBlocked();
    startRecover();
  } else {
    try { await initModels(); } catch { /* pill already shows the error */ }
  }
  if (state.selectedFaceId) {
    const slot = slotList().find((s) => s.id === state.selectedFaceId);
    if (slot) { try { await selectFace(slot.id); } catch { /* ignore */ } }
  }
  if (state.bg !== 'camera') initSegmenter();
  if (isImageBg(state.bg)) loadBgImage(state.bg);
  if (!isStageWindow && shouldShowWizard(saved)) openWizard(0);
  if (isStageWindow) {
    // auto-start where the browser allows it; otherwise one click on Start camera
    startCamera();
  }
  startPresence();
}

window.LiveFace = {
  state,
  selectFace,
  setBackground,
  addBgFromFile,
  pickVoice,
  setAmbience(id) {
    if (id === 'off') state.ambience.enabled = false;
    else if (AMBIENCE.some((a) => a.id === id)) { state.ambience.sound = id; state.ambience.enabled = true; }
    if (state.ambience.enabled || id === 'off') ensureAmbience();
    saveStore();
    syncAmbienceUI();
  },
  startCamera,
  stopCamera,
  playVideoFile,
  toggleVideoPlay,
  stopVideo,
  startShare,
  stopShare,
  obsCall,
  refreshOutputs,
  applyVoiceToGraph,
  addVoiceFromSample,
  prepareSource,
  openWizard,
  closeWizard,
  saveCurrentLook,
  applyLook,
  overwriteLook,
  deleteLook,
  startRecording,
  stopRecording,
  refreshSession,
  retryModels,
  trimCurrentClip,
  renderTrimmedClip,
  setCurrentClip,
  pushClip,
  mediaStore: media,
  sourceId: '',
  sourceName: '',
  getStatus() {
    return {
      cameraOn: state.cameraOn,
      faceActive: state.faceActive,
      source: window.LiveFace.sourceId,
      sourceName: window.LiveFace.sourceName,
      fps: state.fpsShown,
      voice: { enabled: state.voice.enabled, selected: state.voice.selected, pitch: state.voice.settings.pitch },
      canvas: { w: stage.width, h: stage.height },
      prepared: state.prepared.size,
      audio: audioCtx ? audioCtx.state : 'none',
      track: state.trackLabel,
      bg: state.bg,
      blur: Math.round(state.blur * 100) / 100,
      backgrounds: { custom: state.customBgs.length, presets: BACKDROPS.length - 3, bgFilter: state.bgFilter },
      ambience: { enabled: state.ambience.enabled, sound: state.ambience.sound, volume: state.ambience.volume, engine: !!ambEngine, active: !!(ambEngine && ambEngine.sound) },
      routing: {
        sinkId: state.routing.sinkId, sinkApplied: state.sinkApplied, sinkError: state.sinkError,
        autoCable: state.routing.autoCable, monitor: state.routing.monitor, delayMs: state.routing.delayMs,
        outputs: state.outputs.map((o) => ({ label: o.label, virtual: o.virtual, brand: o.brand, active: o.deviceId === state.routing.sinkId })),
        status: outputStatusText(),
        delayNode: !!delayNode, monitorContext: monitorCtx ? monitorCtx.state : 'none',
      },
      adaptive: { enabled: state.adaptive, cap: state.fps, runFps: state.runFps },
      fallback: state.fallback,
      lock: { ...currentLock(), key: currentLockKey() },
      swapAlpha: Math.round(state.swapAlpha * 100) / 100,
      share: state.shareInfo ? { ...state.shareInfo } : { active: false },
      obs: state.obsStatus ? { ...state.obsStatus } : null,
      voices: { shown: voicesInGroup(state.voice.custom, state.voiceFilter).length, filter: state.voiceFilter, presets: allVoices([]).length },
      seg: { ready: !!segmenter, failed: segmenterFailed, maskAge: backdropMask ? Math.round(performance.now() - backdropMask.at) : -1, mask: backdropMask ? backdropMask.w + 'x' + backdropMask.h : '' },
      perf: { detect: Math.round(state.perf.detect * 10) / 10, render: Math.round(state.perf.render * 10) / 10 },
      recording: !!(clipRec && clipRec.isRecording()),
      clip: state.clip ? { name: state.clip.name, size: state.clip.size, durationMs: state.clip.durationMs, mime: state.clip.mime } : null,
      looks: { count: state.identities.length, selected: state.selectedLook, active: state.identities.filter((i) => i.id === state.selectedLook).map((i) => i.name)[0] || '' },
      wizard: { open: !!state.wizardOpen, step: state.wizardStep, version: state.wizardVersion },
      storage: { mode: state.mediaMode, indexedDB: state.mediaStored, customFaces: state.customFaces.length, customBgs: state.customBgs.length },
      recordingReady: recorderAvailable(window.MediaRecorder),
      recFormat: state.recFormat,
      clips: { count: state.clips.length, selected: state.clip ? state.clip.name : '', trimBusy: !!state.trimBusy, list: state.clips.map((c) => ({ name: c.name, durationMs: c.durationMs, size: c.size })) },
      duo: { enabled: !!state.duo.enabled, faceId: state.duo.faceId || '', ready: !!state.duoSource, face2Active: !!state.faceActive2, swapAlpha2: Math.round(state.swapAlpha2 * 100) / 100 },
      fx: { ptt: !!state.fx.ptt, pttHeld: !!state.pttHeld, duck: !!state.fx.duck, duckDepth: state.fx.duckDepth, volume: state.fx.volume, engine: !!sfx, gate: !!inputGate, duckNow: Math.round(state.duckNow * 100) / 100 },
      presence: { started: !!state.presenceTimer, sent: !!state.presenceSent, hub: !!hub.presence, mode: hub.mode },
      stageLink: stageLink('stage=1'),
      video: {
        on: state.videoOn, name: state.videoName, paused: state.videoPaused,
        loop: state.video.loop, muted: state.video.muted, volume: state.video.volume, speed: state.video.speed,
        currentTime: state.videoOn ? Math.round((vidEl.currentTime || 0) * 100) / 100 : 0,
        duration: state.videoOn && Number.isFinite(vidEl.duration) ? Math.round(vidEl.duration * 100) / 100 : 0,
        videoWidth: state.videoOn ? vidEl.videoWidth : 0, videoHeight: state.videoOn ? vidEl.videoHeight : 0,
        audioNode: !!vidAudioSource, gain: effectiveVideoGain(state.video),
      },
    };
  },
};

boot();
