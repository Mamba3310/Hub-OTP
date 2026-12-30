// Swift RMM console front-end: fleet wall, side-by-side cam + remote screen, control injection.
import {
  initialState, reduce, hydrateLayout, serializeLayout, watchRequest, selectedNode, contentPoint, contentBox,
  visibleNodes, FILTERS, QUALITIES, nodeScreens, visibleScreens,
} from '/shared/layout.js';
import { APP_NAME, APP_VERSION, decodeFrame, encodeFrame, compareVersions } from '/shared/protocol.js';
import { resolveScreens } from '/shared/monitors.js';
import { CAM_MODES, resolveCamStream } from '/shared/cam.js';
import { decodeB64 } from '/shared/transfer.js';
import { createMeter, fmtBytes, fmtRate, fmtDuration } from '/shared/telemetry.js';
import { can, ROLE_LABEL, operatorLink } from '/shared/roles.js';
import { livefaceLink, livefaceStageLink, livefaceCaps } from '/shared/liveface.js';
import { joinLink, preferLanOrigin, isLoopbackOrigin } from '/shared/join.js';
import {
  CHECK_DESIGNS, DEFAULT_DESIGN, CHECK_BACKGROUNDS, CHECK_BACKGROUND_CATS, CHECK_PRESETS, checkPresetStyle, DEFAULT_BACKGROUND, isBackgroundImage,
  normalizeBackgroundOpacity, renderBackgroundSvg, BANK_ROUTING, MAX_SAVED_ACCOUNTS, validateCheck, validateRouting,
  renderCheckSvg, checksToCsv, validateLicenseKey,
  normalizeCalibration, calibrationTransform, renderCalibrationGridSvg,
  normalizeAccountProfile, upsertAccountProfile, removeAccountProfile,
  renderCheckPdf, duplicateCheckPayload, exportProfilesJson, importProfilesJson,
  normalizePayee, upsertPayee, findPayee, payeesFromLog, filterCheckLog,
  batchCheckInputs, normalizeBatchCount, renderBatchPdf, renderBatchSheetHtml, BATCH_PER_PAGE,
  voidAndReissueLog, checkLogSummary, encryptProfiles, decryptProfiles, checksToQif, checksToLedgerCsv, MIN_PASSPHRASE,
} from '/shared/checks.js';
import { DASH_TABS, fleetSummary, fleetRows, filterFleetRows, rowsToCsv } from '/shared/fleet.js';
import {
  SENDER_PRESETS, MAX_WORKERS, normalizeSender, normalizeCampaign, validateCampaign, campaignStats, campaignSummary,
  parseRecipients, recipientsToText, renderMessage, campaignResultsCsv, sampleCampaignText, REAL_TRANSPORTS,
} from '/shared/campaigns.js';

const $ = (id) => document.getElementById(id);
const LAYOUT_KEY = 'swiftrmm.layout.v1';
const LEGACY_LAYOUT_KEY = 'rmm.layout.v1';
const NOTES_KEY = 'swiftrmm.notes.';
const TOKEN_KEY = 'swiftrmm.token';
// Last workspace the operator picked on the hub: 'rmm' or 'checks'.
const WORKSPACE_KEY = 'swiftrmm.workspace';

function safeGet(key) { try { return localStorage.getItem(key); } catch { return null; } }
function safeSet(key, val) { try { localStorage.setItem(key, val); } catch { /* storage blocked (sandboxed iframe) */ } }
function safeRemove(key) { try { localStorage.removeItem(key); } catch { /* storage blocked */ } }

let authToken = '';
let tokenFromUrl = false;
try {
  authToken = new URLSearchParams(location.search).get('token') || '';
  if (authToken) tokenFromUrl = true;
  else authToken = safeGet(TOKEN_KEY) || '';
} catch { authToken = ''; }
function apiHeaders() { return authToken ? { 'x-swift-token': authToken } : {}; }

let pendingNode = '';

let state = hydrateLayout(safeGet(LAYOUT_KEY) ?? safeGet(LEGACY_LAYOUT_KEY), initialState());
if (!state.want) state.want = { cam: true, screen: true };
if (!Array.isArray(state.nodes)) state.nodes = [];
const ui = {
  // Keyed by stream: 'cam' or 'screen:<monitorIndex>'. Multi-monitor adapters fill these lazily.
  frozen: {},
  frames: {},
  thumbs: new Map(),
  meters: {},
  stamps: {},
  screenPanes: new Map(),
  camRefs: null,
  chats: new Map(),
  audit: [],
  pendingCmds: new Map(),
  ws: null,
  wsState: 'off',
  retry: 0,
  pingMs: null,
  lastWatch: null,
  drag: null,
  composite: null,
  noteTimer: null,
  knownOnline: new Set(),
  publicUrl: '',
  lanUrls: [],
  serverVersion: APP_VERSION,
  role: 'admin',
  operatorName: 'owner',
  operators: null,
  opsLoaded: false,
  autoPair: true,
  liveface: [],
  livefaceVisible: true,
  locked: false,
  wsTimer: null,
  camPump: { busy: false, pending: null, shownUrl: null, timer: null },
  dashOpen: false,
  dashTab: 'all',
  dashSearch: '',
};
// Capability check for the signed-in console role (server enforces the same rules).
function canDo(capability) { return can(ui.role, capability); }
const rec = {};
const CAM = 'cam';
const screenKey = (m) => 'screen:' + m;
const isScreenKey = (key) => String(key || '').startsWith('screen:');
const monOfKey = (key) => isScreenKey(key) ? (parseInt(String(key).slice(7), 10) || 0) : 0;
function meterFor(key) { if (!ui.meters[key]) ui.meters[key] = createMeter({ windowMs: 4000 }); return ui.meters[key]; }
function stampsFor(key) { if (!ui.stamps[key]) ui.stamps[key] = []; return ui.stamps[key]; }
function camRefs() {
  if (ui.camRefs) return ui.camRefs;
  ui.camRefs = {
    key: CAM, idx: 0, isCam: true,
    pane: $('pane-cam'), view: $('cam-view'), img: $('cam-img'), empty: $('cam-empty'),
    live: $('cam-live'), rec: $('cam-rec'), res: $('cam-res'), fps: $('cam-fps'), rate: $('cam-rate'),
    title: $('cam-title'), node: $('cam-node'), freezeBtn: $('cam-freeze'), snapBtn: $('cam-snap'),
    recBtn: $('cam-rec-btn'), focusBtn: $('cam-focus'), badge: $('cam-mode-badge'),
  };
  return ui.camRefs;
}
function visibleScreenKeys() {
  return visibleScreens(state, nowSel()).map(screenKey);
}
function screenRefs() {
  return [...ui.screenPanes.values()].sort((a, b) => a.idx - b.idx);
}
function totalFps() {
  let f = fpsOf(CAM);
  for (const ref of ui.screenPanes.values()) f += fpsOf(ref.key);
  return f;
}

function saveLayout() { safeSet(LAYOUT_KEY, serializeLayout(state)); }
function dispatch(action) {
  const next = reduce(state, action);
  if (next === state) return;
  state = next;
  saveLayout();
  render();
  syncWatch();
}
function nowSel() { return selectedNode(state); }

// ---------------------------------------------------------------- Inline dialogs
// window.confirm/prompt are no-ops inside sandboxed frames, so ask in-page instead.
function askDialog(title, def, hasInput) {
  return new Promise((resolve) => {
    const back = $('ask'), form = $('ask-form'), input = $('ask-input'), ok = $('ask-ok'), cancel = $('ask-cancel');
    $('ask-msg').textContent = title;
    input.hidden = !hasInput;
    input.value = hasInput ? (def || '') : '';
    ok.textContent = hasInput ? 'OK' : 'Confirm';
    back.hidden = false;
    const done = (val) => {
      back.hidden = true;
      form.removeEventListener('submit', onSubmit);
      cancel.removeEventListener('click', onCancel);
      back.removeEventListener('click', onBack);
      document.removeEventListener('keydown', onKey, true);
      resolve(val);
    };
    const onSubmit = (e) => { e.preventDefault(); done(hasInput ? input.value : true); };
    const onCancel = () => done(hasInput ? null : false);
    const onBack = (e) => { if (e.target === back) onCancel(); };
    const onKey = (e) => { if (e.key === 'Escape' && !back.hidden) { e.stopPropagation(); onCancel(); } };
    form.addEventListener('submit', onSubmit);
    cancel.addEventListener('click', onCancel);
    back.addEventListener('click', onBack);
    document.addEventListener('keydown', onKey, true);
    if (hasInput) setTimeout(() => { input.focus(); input.select(); }, 0);
  });
}
const askText = (title, def = '') => askDialog(title, def, true);
const askConfirm = (title) => askDialog(title, '', false);

// ---------------------------------------------------------------- Preview mode
// Opened without the Swift RMM server (inline embed, file://): run one synthetic node so
// the console stays live instead of sitting on "reconnecting" forever.
const preview = { active: false, timer: null, canvases: null, boot: Date.now(), ui: { tray: true, banner: true } };

function makePreviewCanvas(w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  return { canvas, ctx: canvas.getContext('2d') };
}

function drawPreviewFrame(key, t) {
  const c = preview.canvases[key];
  const mon = monOfKey(key);
  const ctx = c.ctx, w = c.canvas.width, h = c.canvas.height;
  if (key === 'cam') {
    const g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, '#15324b'); g.addColorStop(1, '#06121d');
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = 'rgba(66,211,230,.20)';
    for (let i = 0; i < 3; i++) ctx.fillRect(26 + i * 96, 104 + (i % 2) * 16, 80, 54);
    ctx.fillStyle = '#24506f';
    ctx.beginPath(); ctx.arc(w * 0.62, h * 0.46, 26, 0, Math.PI * 2); ctx.fill();
    ctx.fillRect(w * 0.62 - 42, h * 0.56, 84, h);
    ctx.fillStyle = '#0d2032'; ctx.fillRect(0, h - 44, w, 44);
    const x = (t / 14) % w;
    ctx.fillStyle = 'rgba(66,211,230,.12)'; ctx.fillRect(x, 0, 2, h);
    ctx.fillStyle = '#3ddc97';
    ctx.beginPath(); ctx.arc(18, 20, 4, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#d8e7f3'; ctx.font = '600 13px monospace';
    ctx.fillText('CAM 01 · PREVIEW', 30, 25);
  } else {
    const g = ctx.createLinearGradient(0, 0, w, h);
    if (mon === 1) { g.addColorStop(0, '#3a2450'); g.addColorStop(1, '#a14f8e'); }
    else { g.addColorStop(0, '#0b3450'); g.addColorStop(1, '#1c8ea1'); }
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#0a1622'; ctx.fillRect(26, 30, w * 0.55, h * 0.62);
    ctx.fillStyle = '#42d3e6'; ctx.fillRect(26, 30, w * 0.55, 16);
    ctx.fillStyle = '#7b96ae'; ctx.font = '10px monospace';
    const lines = ['> swift-rmm agent --server ws://console:8787', '> screen ' + (mon + 1) + ' capture : 6 fps', '> input injector : armed', '> monitors       : 2'];
    lines.forEach((l, i) => ctx.fillText(l, 36, 66 + i * 16));
    ctx.fillStyle = '#0f2437'; ctx.fillRect(w * 0.5, h * 0.36, w * 0.44, h * 0.5);
    ctx.fillStyle = '#3ddc97'; ctx.fillRect(w * 0.5, h * 0.36, w * 0.44, 14);
    ctx.fillStyle = '#d8e7f3'; ctx.font = '600 12px monospace';
    ctx.fillText('REMOTE-PC · SCREEN ' + (mon + 1) + ' · PREVIEW', 34, h - 16);
    const cx = w * 0.56 + Math.sin(t / 18) * w * 0.16;
    const cy = h * 0.52 + Math.cos(t / 24) * h * 0.14;
    ctx.fillStyle = '#e8f5ff';
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + 10, cy + 10); ctx.lineTo(cx + 4, cy + 11); ctx.lineTo(cx, cy + 16); ctx.closePath(); ctx.fill();
  }
}

function pumpPreview() {
  const sel = nowSel();
  if (sel && sel.held) return;
  const t = Date.now() - preview.boot;
  const keys = [];
  if (state.want.cam) keys.push(CAM);
  for (const k of visibleScreenKeys()) keys.push(k);
  for (const key of keys) {
    if (ui.frozen[key]) continue;
    drawPreviewFrame(key, t);
    const c = preview.canvases[key];
    if (!c) continue;
    const isCam = key === CAM;
    c.canvas.toBlob((blob) => {
      if (!blob || !preview.active) return;
      blob.arrayBuffer().then((ab) => {
        if (!preview.active) return;
        try { handleBinary(encodeFrame({ k: isCam ? 'cam' : 'screen', m: isCam ? 0 : monOfKey(key), w: c.canvas.width, h: c.canvas.height }, new Uint8Array(ab)).buffer); } catch { /* ignore */ }
      });
    }, 'image/jpeg', 0.72);
  }
}

function previewCmdResult(msg) {
  const args = msg.args || {};
  let data = { status: 0, stdout: '', stderr: '' };
  if (msg.name === 'shell') data = { status: 0, stdout: 'PREVIEW> ' + String(args.command || '') + '\n(preview mode — start the server for a real shell)', stderr: '' };
  else if (msg.name === 'clipboard.get') data = { text: 'preview clipboard text' };
  else if (msg.name === 'launch') data = { launched: String(args.target || '') };
  else if (msg.name === 'file.pull') { const n = String(args.path || 'file.txt').split(/[\\/]/).pop(); data = { name: n, total: 22, offset: 0, nextOffset: 22, more: false, chunkBytes: 22, dataB64: btoa('preview file contents\n') }; }
  else if (msg.name === 'update') data = { started: true, version: APP_VERSION, from: APP_VERSION };
  else if (msg.name === 'ui') {
    if (typeof args.tray === 'boolean') preview.ui.tray = args.tray;
    if (typeof args.banner === 'boolean') preview.ui.banner = args.banner;
    data = { ui: { ...preview.ui, paused: false }, platform: 'win32' };
  }
  else if (msg.name === 'file.push') data = { path: 'received/' + String(args.name || 'file'), bytes: Math.round(String(args.dataB64 || '').length * 0.75) };
  else if (msg.name === 'sysinfo') data = { hostname: 'DEMO-PC', platform: 'win32', release: '10.0.22631', arch: 'x64', cpu: 'Demo Core i7-12700', cores: 12, totalMemMB: 32768, freeMemMB: 18200, uptimeSec: 38400, ips: ['192.168.1.24'], mac: '00:1a:2b:3c:4d:5e', tools: { ffmpeg: true } };
  else if (msg.name === 'devices') data = { ffmpeg: true, devices: 'Camera 0: Demo Webcam\nCamera 1: USB Capture' };
  return { ok: true, data };
}

function previewHold(node, on) {
  const nodes = state.nodes.map((n) => {
    if (n.id !== node.id) return n;
    const next = { ...n, held: !!on, online: !on, reconnecting: false };
    next.stats = { ...(n.stats || {}), fpsCam: 0, fpsScreen: 0, ui: { ...((n.stats && n.stats.ui) || {}), held: !!on, paused: !!on } };
    return next;
  });
  state = reduce(state, { type: 'roster', nodes, pending: state.pending });
  render();
  pushAudit({ ts: Date.now(), type: on ? 'node.hold' : 'node.resume', nodeId: node.id, nodeName: node.name, text: on ? node.name + ' disconnected by operator — cam + screen stopped (preview)' : node.name + ' reconnected by operator (preview)' });
}

function previewSend(msg) {
  if (msg.t === 'hold') {
    const n = state.nodes.find((x) => x.id === msg.nodeId);
    if (n) previewHold(n, !!msg.on);
  } else if (msg.t === 'chat') {
    addChat(msg.nodeId, { from: 'operator', text: msg.text, ts: Date.now() });
    setTimeout(() => addChat(msg.nodeId, { from: 'agent', text: '(preview) got: ' + msg.text, ts: Date.now() }), 380);
  } else if (msg.t === 'claim') {
    const id = 'preview-' + String(msg.code).toLowerCase();
    setTimeout(() => {
      const node = { id, name: 'NODE-' + String(msg.code).slice(0, 3), online: true, stats: { cpu: 11, mem: 38, uptime: 120 }, tags: [], note: '', mac: '00:1a:2b:3c:4d:5e' };
      const nodes = state.nodes.some((n) => n.id === id) ? state.nodes : [...state.nodes, node];
      state = reduce(state, { type: 'roster', nodes, pending: state.pending.filter((p) => p.id !== 'preview-2') });
      toast('Paired with node', 'ok');
      addChat(id, { from: 'sys', text: 'paired with console (preview)' });
      dispatch({ type: 'select', id });
    }, 250);
  } else if (msg.t === 'cmd') {
    setTimeout(() => {
      const meta = ui.pendingCmds.get(msg.id) || { kind: msg.name };
      ui.pendingCmds.delete(msg.id);
      const res = previewCmdResult(msg);
      handleCmdResult(meta, { ...res, id: msg.id });
    }, 220);
  } else if (msg.t === 'meta') {
    const nodes = state.nodes.map((n) => {
      if (n.id !== msg.nodeId) return n;
      const next = { ...n };
      if (typeof msg.name === 'string' && msg.name.trim()) next.name = msg.name.trim();
      if (Array.isArray(msg.tags)) next.tags = msg.tags;
      if (typeof msg.note === 'string') next.note = msg.note;
      return next;
    });
    state = reduce(state, { type: 'roster', nodes, pending: state.pending });
    render();
    pushAudit({ ts: Date.now(), type: 'node.meta', nodeId: msg.nodeId, text: 'node labels updated (preview)' });
  }
}

function startPreview() {
  if (preview.active) return;
  preview.active = true;
  // No hub behind an inline/file:// page: the "back to hub" links would go nowhere.
  for (const id of ['ws-hub', 'check-hub', 'cms-hub', 'ws-liveface', 'ws-leads']) { const el = $(id); if (el) el.hidden = true; }
  ui.livefaceVisible = true;
  ui.liveface = [{ key: 'op_preview', name: 'Preview Admin', role: 'admin', kind: 'operator', stage: false, cameraOn: true, face: 'Mei', faces: 1, since: Date.now() }];
  renderLivefaceRail();
  ui.serverVersion = APP_VERSION;
  ui.publicUrl = location.origin && location.origin !== 'null' ? location.origin : '';
  preview.canvases = { cam: makePreviewCanvas(480, 270), 'screen:0': makePreviewCanvas(640, 360), 'screen:1': makePreviewCanvas(640, 360) };
  ui.role = 'admin'; ui.operatorName = 'preview';
  ui.operators = [{ id: 'op_preview', name: 'Preview Admin', role: 'admin', prefix: 'srm_prev', createdAt: Date.now(), active: true, lastUsedAt: Date.now() }];
  ui.opsLoaded = true;
  setWs('demo', 'preview · no server');
  preview.started = Math.floor(Date.now() / 1000) - 4219;
  const nodes = [{
    id: 'preview-1', name: 'DEMO-PC', online: true, tags: ['office', 'win11'], note: '',
    monitors: [
      { index: 0, label: 'Screen 1', x: 0, y: 0, width: 1920, height: 1080, primary: true },
      { index: 1, label: 'Screen 2', x: 1920, y: 0, width: 2560, height: 1440, primary: false },
    ],
    mac: '00:1a:2b:3c:4d:5e', ips: ['192.168.1.24'], host: 'DESKTOP-DEMO', os: 'win32 10.0.22631', appVersion: APP_VERSION,
    stats: { cpu: 24, mem: 46, uptime: Math.round(Date.now() / 1000) - preview.started, fpsCam: 6, fpsScreen: 6, ui: { tray: true, banner: true, paused: false } },
  }];
  state = reduce(state, { type: 'roster', nodes, pending: [{ id: 'preview-2', name: 'OFFICE-PC' }] });
  render();
  pushAudit({ ts: Date.now(), type: 'node.online', nodeId: 'preview-1', nodeName: 'DEMO-PC', text: 'DEMO-PC connected (win32 preview)' });
  addChat('preview-1', { from: 'sys', text: 'preview mode — no Swift RMM server reachable' });
  addChat('preview-1', { from: 'sys', text: 'start it with: npm start → http://localhost:8787' });
  addChat('preview-1', { from: 'agent', text: 'agent connected (synthetic feed)', ts: Date.now() });
  render();
  pumpPreview();
  preview.timer = setInterval(pumpPreview, 160);
}

// ---------------------------------------------------------------- WebSocket
function setWs(stateName, label) {
  ui.wsState = stateName;
  $('ws-status').dataset.state = stateName;
  $('ws-label').textContent = label;
}
function lock(label) {
  ui.locked = true;
  setWs('off', label || 'locked · click to enter token');
}
function scheduleReconnect() {
  if (ui.locked) return;
  clearTimeout(ui.wsTimer);
  const delay = Math.min(8000, 500 * Math.pow(1.6, ui.retry++));
  ui.wsTimer = setTimeout(connect, delay);
}
function connect() {
  if (ui.locked) return;
  clearTimeout(ui.wsTimer);
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(proto + '//' + location.host + '/ws' + (authToken ? '?token=' + encodeURIComponent(authToken) : ''));
  ws.binaryType = 'arraybuffer';
  ui.ws = ws;
  setWs('retry', 'connecting');
  ws.addEventListener('open', () => {
    if (ui.ws !== ws) return;
    ui.retry = 0;
    setWs('on', 'connected');
    ws.send(JSON.stringify({ t: 'hello', role: 'console', name: 'console' }));
    ui.lastWatch = null;
    syncWatch();
    refreshAudit();
  });
  ws.addEventListener('message', (ev) => {
    if (typeof ev.data === 'string') {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      handleMessage(msg);
    } else if (ev.data instanceof ArrayBuffer) {
      handleBinary(ev.data);
    }
  });
  ws.addEventListener('close', () => {
    if (ui.ws !== ws) return; // superseded by a reconnect with a new token
    ui.lastWatch = null;
    if (ui.locked) { setWs('off', 'locked · click to enter token'); return; }
    setWs('off', 'reconnecting');
    // A rejected token closes the socket like a dropped link does; ask /api/health which it was.
    probeServer().then((p) => {
      if (ui.ws !== ws) return;
      if (p === 'auth') {
        lock();
        toast('Access token rejected — click the status dot to enter a new one', 'error');
        return;
      }
      scheduleReconnect();
    }).catch(() => scheduleReconnect());
  });
  ws.addEventListener('error', () => { /* close follows */ });
}
function send(msg) {
  if (preview.active) { previewSend(msg); return true; }
  if (ui.ws && ui.ws.readyState === 1) { ui.ws.send(JSON.stringify(msg)); return true; }
  return false;
}
function syncWatch() {
  if (!ui.ws || ui.ws.readyState !== 1) return;
  const node = nowSel();
  const prev = ui.lastWatch;
  const online = node && node.online;
  if (!online) {
    if (prev) { send({ t: 'release', nodeId: prev.nodeId }); ui.lastWatch = null; }
    return;
  }
  const req = watchRequest(state, node);
  if (prev && prev.nodeId !== req.nodeId) send({ t: 'release', nodeId: prev.nodeId });
  const key = JSON.stringify(req);
  if (prev && prev.key === key) return;
  send({ t: 'watch', nodeId: req.nodeId, cam: req.cam, screen: req.screen, screens: req.screens, fps: req.fps, quality: req.quality });
  ui.lastWatch = { ...req, key };
}

function handleMessage(msg) {
  switch (msg.t) {
    case 'roster': {
      const nextNodes = msg.nodes || [];
      const wasOnline = ui.knownOnline;
      // A node in its reconnect grace window still counts as "with us" — only a true offline fires the alert.
      const nowOnline = new Set(nextNodes.filter((n) => n.online || n.reconnecting).map((n) => n.id));
      for (const n of nextNodes) {
        if (wasOnline.has(n.id) && !n.online && !n.reconnecting) {
          addChat(n.id, { from: 'sys', text: n.name + ' went offline' });
          notify(n.name + ' went offline', 'Node ' + n.name + ' disconnected from the console.');
        }
      }
      ui.knownOnline = nowOnline;
      for (const n of nextNodes) {
        if (Array.isArray(n.chat) && n.chat.length) {
          const local = ui.chats.get(n.id) || [];
          if (n.chat.length >= local.length) ui.chats.set(n.id, n.chat.slice(-200));
        }
      }
      state = reduce(state, { type: 'roster', nodes: nextNodes, pending: msg.pending || [] });
      saveLayout();
      render();
      syncWatch();
      if (pendingNode) {
        const want = pendingNode;
        const hit = nextNodes.some((n) => n.id === want) || (msg.pending || []).some((p) => p.id === want);
        if (hit) { pendingNode = ''; dispatch({ type: 'select', id: want }); }
      }
      break;
    }
    case 'audit': {
      if (msg.entry) pushAudit(msg.entry);
      break;
    }
    case 'liveface': {
      ui.liveface = Array.isArray(msg.presence) ? msg.presence : [];
      renderLivefaceRail();
      break;
    }
    case 'you': {
      if (msg.role) ui.role = msg.role;
      if (msg.name) ui.operatorName = msg.name;
      renderControls();
      renderOperators();
      if (canDo('admin')) refreshOperators();
      break;
    }
    case 'claimed': {
      toast('Paired with node', 'ok');
      addChat(msg.nodeId, { from: 'sys', text: 'paired with console' });
      dispatch({ type: 'select', id: msg.nodeId });
      break;
    }
    case 'cmdResult': {
      const meta = ui.pendingCmds.get(msg.id) || { kind: 'cmd' };
      ui.pendingCmds.delete(msg.id);
      handleCmdResult(meta, msg);
      break;
    }
    case 'chat': {
      const nodeId = msg.nodeId || state.selectedId;
      addChat(nodeId, msg);
      break;
    }
    case 'pong': {
      if (msg.ts) ui.pingMs = Math.max(0, Date.now() - msg.ts);
      break;
    }
    case 'error': {
      if (msg.code === 'unauthorized') { lock(); break; }
      toast(msg.message || 'server error', 'error');
      addChat(state.selectedId, { from: 'sys', text: 'error: ' + (msg.message || '') });
      break;
    }
    default: break;
  }
}

// ---------------------------------------------------------------- Frames
function applyThumb(nodeId, pane, frame, url) {
  const prev = ui.thumbs.get(nodeId);
  if (prev && prev.url && prev.url !== url) setTimeout(() => URL.revokeObjectURL(prev.url), 10000);
  const cur = ui.thumbs.get(nodeId) || {};
  cur[pane] = url;
  if (pane === 'screen' || !cur.thumb) cur.thumb = url;
  ui.thumbs.set(nodeId, cur);
  const tile = document.querySelector('.tile[data-id="' + nodeId.replace(/"/g, '') + '"]');
  if (tile) {
    const img = tile.querySelector('.thumb');
    const voidEl = tile.querySelector('.tile-void');
    if (img && img.getAttribute('src') !== url) img.src = url;
    if (img) img.hidden = false;
    if (voidEl) voidEl.hidden = true;
  }
}

function handleBinary(buf) {
  let frame;
  try { frame = decodeFrame(buf); } catch { return; }
  if (!frame || !frame.header || !frame.header.k) return;
  const header = frame.header;
  const isCam = header.k === 'cam';
  const mon = isCam ? 0 : (Number(header.m) || 0);
  const key = isCam ? CAM : screenKey(mon);
  const pane = isCam ? 'cam' : 'screen';
  const node = nowSel();
  if (!node) return;
  // Thumbnails relayed by the server for other nodes land in the wall cache, not the hero pane.
  if (header.thumb && header.nodeId && header.nodeId !== node.id) {
    const blobT = new Blob([frame.payload], { type: 'image/jpeg' });
    applyThumb(header.nodeId, pane, frame, URL.createObjectURL(blobT));
    return;
  }
  // Streams the operator stopped: drop any in-flight frame so it can't redraw a stopped pane.
  if ((isCam && !state.want.cam) || (!isCam && !state.want.screen)) return;
  stampsFor(key).push(performance.now());
  meterFor(key).push(frame.payload.byteLength);
  if (isCam) {
    // Coalesced camera render: one JPEG decode at a time, always the newest frame. Without this a
    // slow decode queues frames and the live cam plays seconds behind reality.
    const prevFrame = ui.frames[key];
    const keepUrl = prevFrame && prevFrame.nodeId === node.id ? prevFrame.url : '';
    ui.frames[key] = { url: keepUrl, w: frame.header.w, h: frame.header.h, ts: Date.now(), bytes: frame.payload.byteLength, nodeId: node.id };
    if (!ui.frozen[key] && camRefs()) {
      ui.camPump.pending = { payload: frame.payload, header: frame.header, nodeId: node.id };
      drainCamPump();
    }
    return;
  }
  const blob = new Blob([frame.payload], { type: 'image/jpeg' });
  const url = URL.createObjectURL(blob);
  const prev = ui.frames[key];
  ui.frames[key] = { url, w: frame.header.w, h: frame.header.h, ts: Date.now(), bytes: frame.payload.byteLength, nodeId: node.id };
  if (ui.frozen[key]) { URL.revokeObjectURL(url); if (prev) ui.frames[key] = prev; return; }
  const ref = isCam ? camRefs() : ui.screenPanes.get(mon);
  if (!ref) {
    // Monitor not currently displayed (deselected): keep the cached frame but skip DOM work.
    if (prev) setTimeout(() => URL.revokeObjectURL(prev.url), 5000);
    return;
  }
  ref.img.onload = () => {
    if (prev && prev.url !== url) setTimeout(() => URL.revokeObjectURL(prev.url), 15000);
    drawRecorder(key, ref.img);
  };
  ref.img.src = url;
  ref.img.hidden = false;
  ref.empty.hidden = true;
  ref.live.hidden = false;
  ref.res.textContent = frame.header.w && frame.header.h ? frame.header.w + '×' + frame.header.h : '--';
  ref.pane.classList.add('live-on');
  if (isCam || mon === 0) applyThumb(node.id, pane, frame, url);
}

function drainCamPump() {
  const p = ui.camPump;
  if (!state.want.cam) { p.pending = null; return; }
  if (p.busy || !p.pending) return;
  const ref = camRefs();
  if (!ref) { p.pending = null; return; }
  const next = p.pending;
  p.pending = null;
  const url = URL.createObjectURL(new Blob([next.payload], { type: 'image/jpeg' }));
  const prevUrl = p.shownUrl;
  p.shownUrl = url;
  const frame = ui.frames[CAM] || {};
  ui.frames[CAM] = { ...frame, url, w: next.header.w, h: next.header.h, bytes: next.payload.byteLength, nodeId: next.nodeId };
  const img = ref.img;
  p.busy = true;
  const done = () => {
    if (!p.busy) return;
    p.busy = false;
    clearTimeout(p.timer);
    p.timer = null;
    if (prevUrl && prevUrl !== url) setTimeout(() => URL.revokeObjectURL(prevUrl), 8000);
    try { drawRecorder(CAM, img); } catch { /* ignore */ }
    applyThumb(next.nodeId, 'cam', next.header, url);
    drainCamPump();
  };
  img.onload = done;
  img.onerror = done;
  if (img.getAttribute('src') !== url) img.src = url;
  img.hidden = false;
  ref.empty.hidden = true;
  ref.live.hidden = false;
  ref.pane.classList.add('live-on');
  if (next.header.w && next.header.h) ref.res.textContent = next.header.w + '×' + next.header.h;
  p.timer = setTimeout(done, 400);
}

function fpsOf(key) {
  const t = performance.now();
  const stamps = stampsFor(key);
  while (stamps.length && stamps[0] < t - 2000) stamps.shift();
  if (stamps.length < 2) return stamps.length ? 1 : 0;
  const span = Math.max(1, stamps[stamps.length - 1] - stamps[0]);
  return Math.round(((stamps.length - 1) * 1000) / span);
}

function drawRecorder(key, img) {
  const r = rec[key];
  if (!r || !r.active || !img.naturalWidth) return;
  if (r.canvas.width !== img.naturalWidth || r.canvas.height !== img.naturalHeight) {
    r.canvas.width = img.naturalWidth; r.canvas.height = img.naturalHeight;
  }
  r.ctx.drawImage(img, 0, 0, r.canvas.width, r.canvas.height);
}

function refFor(key) {
  if (key === CAM) return camRefs();
  return ui.screenPanes.get(monOfKey(key)) || null;
}

function toggleRec(key, ref) {
  const current = rec[key];
  const target = ref || refFor(key);
  if (current && current.active) {
    current.active = false;
    try { current.recorder.stop(); } catch { /* ignore */ }
    if (target) { target.recBtn.classList.remove('on'); target.rec.hidden = true; }
    return;
  }
  if (typeof MediaRecorder === 'undefined') { toast('MediaRecorder unsupported in this browser', 'error'); return; }
  const frame = ui.frames[key];
  const canvas = document.createElement('canvas');
  canvas.width = (frame && frame.w) || 1280; canvas.height = (frame && frame.h) || 720;
  const ctx = canvas.getContext('2d');
  const stream = canvas.captureStream(8);
  const types = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  const mime = types.find((t) => MediaRecorder.isTypeSupported(t)) || '';
  const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const chunks = [];
  recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  const label = key.replace(':', '-');
  recorder.onstop = () => {
    const blob = new Blob(chunks, { type: mime || 'video/webm' });
    const node = nowSel();
    downloadBlob(blob, (node ? node.name : 'node') + '-' + label + '-' + stamp() + '.webm');
    stream.getTracks().forEach((t) => t.stop());
  };
  rec[key] = { active: true, recorder, canvas, ctx, started: Date.now() };
  recorder.start(1000);
  if (target) { target.recBtn.classList.add('on'); target.rec.hidden = false; }
  toast('Recording ' + (key === CAM ? 'cam' : 'screen ' + (monOfKey(key) + 1)) + '…', 'ok');
}

function toggleFreeze(key) {
  ui.frozen[key] = !ui.frozen[key];
  const ref = refFor(key);
  if (!ref) return;
  if (!ui.frozen[key]) {
    const f = ui.frames[key];
    if (f) { ref.img.src = f.url; ref.img.hidden = false; ref.empty.hidden = true; }
  }
  ref.view.classList.toggle('frozen', !!ui.frozen[key]);
  ref.freezeBtn.classList.toggle('on', !!ui.frozen[key]);
}

function snapshot(key) {
  const frame = ui.frames[key];
  const label = key === CAM ? 'cam' : 'screen' + (monOfKey(key) + 1);
  if (!frame) { toast('No ' + (key === CAM ? 'cam' : 'screen ' + (monOfKey(key) + 1)) + ' frame to snapshot yet', 'error'); return; }
  fetch(frame.url).then((r) => r.blob()).then((blob) => {
    const node = nowSel();
    downloadBlob(blob, (node ? node.name : 'node') + '-' + label + '-' + stamp() + '.jpg');
  });
}
function stamp() { return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19); }
function downloadBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}

// ---------------------------------------------------------------- Rendering
function esc(s) { return String(s == null ? '' : s); }

function renderTopbar() {
  const nodes = state.nodes;
  const online = nodes.filter((n) => n.online).length;
  $('top-nodes').textContent = online + '/' + nodes.length;
  $('top-ping').textContent = ui.pingMs == null ? '--' : ui.pingMs + ' ms';
  const node = nowSel();
  const st = node && node.stats ? node.stats : {};
  const liveFps = totalFps();
  $('top-fps').textContent = node && node.online ? (liveFps || (st.fpsCam || 0) + (st.fpsScreen || 0)) + ' fps' : '--';
  $('top-cpu').textContent = node && node.online ? (st.cpu != null ? st.cpu + '%' : '--') : '--';
  $('top-mem').textContent = node && node.online ? (st.mem != null ? st.mem + '%' : '--') : '--';
  $('top-uptime').textContent = node && node.online ? fmtDuration((st.uptime || 0) * 1000) : '--:--';
  const who = $('who');
  if (who) {
    who.textContent = (ROLE_LABEL[ui.role] || ui.role || 'Admin').toUpperCase() + ' · ' + (ui.operatorName || 'owner');
    who.title = (ROLE_LABEL[ui.role] || ui.role) + ' access — ' + (ui.operatorName || 'owner');
  }
}

function renderRail() {
  const list = $('rail-list');
  list.textContent = '';
  const shown = visibleNodes(state);
  $('rail-count').textContent = shown.length === state.nodes.length ? String(state.nodes.length) : shown.length + '/' + state.nodes.length;
  for (const n of shown) {
    const btn = document.createElement('button');
    const reconnecting = !n.online && n.reconnecting;
    btn.className = 'node-item ' + (n.online ? 'online' : (reconnecting ? 'reconnecting' : 'offline')) + (n.id === state.selectedId ? ' active' : '');
    btn.dataset.id = n.id;
    const dot = document.createElement('i'); dot.className = 'ndot';
    const name = document.createElement('span'); name.className = 'node-name'; name.textContent = n.name;
    const sub = document.createElement('span'); sub.className = 'node-sub';
    sub.textContent = n.online ? ((n.stats && (n.stats.fpsCam || n.stats.fpsScreen)) ? ((n.stats.fpsCam || 0) + (n.stats.fpsScreen || 0)) + ' fps' : ((n.monitors && n.monitors.length > 1) ? n.monitors.length + ' screens' : 'online')) : (n.held ? 'stopped' : (reconnecting ? 'reconnecting…' : 'offline'));
    btn.append(dot, name, sub);
    const railStop = document.createElement('span');
    railStop.className = 'node-stop' + (n.held ? ' held' : '');
    railStop.dataset.holdId = n.id;
    railStop.setAttribute('role', 'button');
    railStop.title = n.held ? 'Reconnect ' + n.name : 'Stop cam + screen and disconnect ' + n.name;
    railStop.textContent = n.held ? 'GO' : 'STOP';
    btn.appendChild(railStop);
    if (Array.isArray(n.tags) && n.tags.length) {
      const tagRow = document.createElement('span'); tagRow.className = 'node-tags';
      for (const tag of n.tags.slice(0, 3)) {
        const chip = document.createElement('i'); chip.className = 'tag'; chip.textContent = tag;
        tagRow.appendChild(chip);
      }
      btn.append(tagRow);
    }
    list.appendChild(btn);
  }
  for (const f of FILTERS) {
    const fb = document.querySelector('#rail-filters [data-filter="' + f + '"]');
    if (fb) fb.classList.toggle('on', state.filter === f);
  }
  for (const p of state.pending) {
    const btn = document.createElement('button');
    btn.className = 'node-item pending';
    btn.dataset.id = p.id;
    btn.title = 'Click to pair ' + p.name;
    const dot = document.createElement('i'); dot.className = 'ndot';
    const name = document.createElement('span'); name.className = 'node-name'; name.textContent = p.name;
    const sub = document.createElement('span'); sub.className = 'node-sub'; sub.textContent = 'pair';
    btn.append(dot, name, sub);
    list.appendChild(btn);
  }
}

function renderLivefaceRail() {
  const box = $('rail-live');
  const list = $('rail-live-list');
  if (!box || !list) return;
  const entries = Array.isArray(ui.liveface) ? ui.liveface : [];
  box.hidden = !entries.length || !ui.livefaceVisible;
  const cnt = $('rail-live-count');
  if (cnt) cnt.textContent = String(entries.length);
  list.textContent = '';
  for (const e of entries) {
    const row = document.createElement('div');
    row.className = 'rail-live-item' + (e.stage ? ' stage' : '');
    const dot = document.createElement('i'); dot.className = 'lf-dot';
    const main = document.createElement('span'); main.className = 'lf-main';
    const nm = document.createElement('b'); nm.textContent = e.name || 'operator';
    const meta = document.createElement('span'); meta.className = 'lf-meta';
    const face = e.face ? ' · ' + e.face : '';
    meta.textContent = (e.stage ? 'clean stage' : (e.cameraOn ? 'on camera' : 'open')) + (e.faces > 1 ? ' · 2 faces' : '') + face;
    main.append(nm, meta);
    row.append(dot, main);
    if (canDo('admin') || canDo('view')) {
      const a = document.createElement('a');
      a.className = 'mini-btn lf-watch';
      a.target = '_blank'; a.rel = 'noopener';
      a.textContent = 'Watch';
      a.href = livefaceStageLink(location.origin, authToken);
      a.title = 'Open the clean LiveFace stage' + (e.name ? ' (' + e.name + ' is on)' : '');
      row.appendChild(a);
    }
    list.appendChild(row);
  }
}

function tileEl(n, opts) {
  const tile = document.createElement('button');
  tile.className = 'tile ' + opts.state + (n.id === state.selectedId ? ' active' : '');
  tile.dataset.id = n.id;
  tile.title = n.name + (opts.state === 'pending' ? ' — click to pair' : ' — ' + opts.state);
  const thumbOrVoid = () => {
    const img = document.createElement('img');
    img.className = 'thumb'; img.alt = ''; img.hidden = true;
    const voidEl = document.createElement('span'); voidEl.className = 'tile-void';
    const thumb = ui.thumbs.get(n.id);
    if (thumb && thumb.thumb) { img.src = thumb.thumb; img.hidden = false; voidEl.hidden = true; }
    return [voidEl, img];
  };
  const [voidEl, img] = thumbOrVoid();
  const top = document.createElement('span'); top.className = 'tile-top';
  const id = document.createElement('span'); id.className = 'tile-id';
  id.textContent = (n.name || 'NODE').split(/[\s_-]+/).map((w) => w.slice(0, 3)).join(' ').toUpperCase().slice(0, 10);
  const st = document.createElement('span'); st.className = 'tile-state';
  st.textContent = opts.state === 'online' ? (n.stats && n.stats.cpu != null ? 'CPU ' + n.stats.cpu + '%' : 'ONLINE') : (opts.state === 'reconnecting' ? 'RECONNECTING' : (opts.state === 'held' ? 'STOPPED' : opts.state.toUpperCase()));
  top.append(id, st);
  const foot = document.createElement('span'); foot.className = 'tile-foot';
  const name = document.createElement('span'); name.className = 'tile-name'; name.textContent = n.name;
  foot.appendChild(name);
  if (opts.state === 'pending') {
    const pair = document.createElement('span'); pair.className = 'tile-pair'; pair.textContent = 'click to pair';
    foot.appendChild(pair);
  } else {
    const fps = document.createElement('span'); fps.className = 'tile-fps';
    const stt = n.stats || {};
    fps.textContent = opts.state === 'online' ? ((stt.fpsCam || 0) + (stt.fpsScreen || 0)) + ' fps' : '--';
    foot.appendChild(fps);
    const stop = document.createElement('span');
    stop.className = 'tile-stop' + (n.held ? ' held' : '');
    stop.dataset.holdId = n.id;
    stop.setAttribute('role', 'button');
    stop.title = n.held ? 'Reconnect ' + n.name : 'Stop cam + screen and disconnect ' + n.name;
    stop.textContent = n.held ? 'GO' : 'STOP';
    foot.appendChild(stop);
  }
  tile.append(voidEl, img, top, foot);
  return tile;
}

function renderWall() {
  const wall = $('wall');
  wall.classList.toggle('folded', !state.wallOpen);
  wall.textContent = '';
  for (const n of state.nodes) {
    wall.appendChild(tileEl(n, { state: n.online ? 'online' : (n.held ? 'held' : (n.reconnecting ? 'reconnecting' : 'offline')) }));
  }
  for (const p of state.pending) {
    wall.appendChild(tileEl({ id: p.id, name: p.name, stats: {} }, { state: 'pending' }));
  }
  if (!state.nodes.length && !state.pending.length) {
    const hint = document.createElement('div');
    hint.className = 'empty';
    hint.innerHTML = '<p>No nodes yet</p><small>Start an agent on the remote PC — it shows up here to pair</small>';
    wall.appendChild(hint);
  }
}

// Build one screen pane (monitor index → article.pane). Wired once; reused across renders.
function buildScreenPane(mon, first) {
  const pane = document.createElement('article');
  pane.className = 'pane screen-pane';
  pane.dataset.pane = 'screen';
  pane.dataset.mon = String(mon.index);
  if (first) pane.id = 'pane-screen';
  const head = document.createElement('header'); head.className = 'pane-head';
  const title = document.createElement('span'); title.className = 'pane-title';
  const dot = document.createElement('i'); dot.className = 'dot';
  const tname = document.createElement('span');
  tname.textContent = mon.label && mon.label !== 'Screen 1' ? mon.label.toUpperCase() : 'PC SCREEN';
  title.append(dot, tname);
  const mk = (txt, cls) => { const s = document.createElement('span'); s.textContent = txt; if (cls) s.className = cls; return s; };
  const meta = document.createElement('span'); meta.className = 'pane-meta mono';
  const res = mk('--'); const fps = mk('0 fps'); const rate = mk('0 kbps'); const nodeEl = mk('no node');
  meta.append(res, mk('·', 'sep'), fps, mk('·', 'sep'), rate, mk('·', 'sep'), nodeEl);
  const tools = document.createElement('span'); tools.className = 'pane-tools';
  const mkBtn = (label, titleText) => {
    const b = document.createElement('button'); b.className = 'ibtn'; b.type = 'button';
    b.textContent = label; b.title = titleText; return b;
  };
  const freezeBtn = mkBtn('Freeze', 'Freeze pane');
  const snapBtn = mkBtn('Snap', 'Snapshot JPEG');
  const recBtn = mkBtn('Rec', 'Record WebM clip');
  const focusBtn = mkBtn('Focus', 'Focus screens (F)');
  tools.append(freezeBtn, snapBtn, recBtn, focusBtn);
  head.append(title, meta, tools);
  const view = document.createElement('div');
  view.className = 'viewport control-arm';
  view.tabIndex = 0;
  view.setAttribute('aria-label', 'Remote screen ' + (mon.index + 1) + '. Click to control when Control is armed.');
  const img = document.createElement('img'); img.alt = 'Remote screen ' + (mon.index + 1) + ' feed'; img.hidden = true;
  const empty = document.createElement('div'); empty.className = 'empty';
  const em = document.createElement('span'); em.className = 'empty-mark';
  const ep = document.createElement('p'); ep.textContent = 'No screen stream';
  const es = document.createElement('small'); es.textContent = 'Select an online node and enable Screen';
  empty.append(em, ep, es);
  const badges = document.createElement('div'); badges.className = 'badges';
  const live = document.createElement('span'); live.className = 'live'; live.textContent = 'LIVE'; live.hidden = true;
  const recEl = document.createElement('span'); recEl.className = 'rec'; recEl.textContent = 'REC'; recEl.hidden = true;
  const arm = document.createElement('span'); arm.className = 'arm'; arm.textContent = 'CONTROL ARMED'; arm.hidden = true;
  badges.append(live, recEl, arm);
  // Console-drawn pointer: a crisp arrow pinned to the remote spot the moment the mouse moves, so
  // the cursor stays visible and in step with the hand even when a frame (or the remote's own
  // captured cursor) lags behind. Fades out when the hand rests.
  const cursor = document.createElement('span');
  cursor.className = 'rcursor';
  cursor.hidden = true;
  cursor.setAttribute('aria-hidden', 'true');
  cursor.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="24"><path d="M4.5 2.5v17.2l4.6-4.3 2.9 6.3 3.1-1.4-2.9-6.2h6.1z" fill="#ffffff" stroke="#0a0f16" stroke-width="1.5" stroke-linejoin="round"/></svg>';
  view.append(img, empty, badges, cursor);
  pane.append(head, view);
  const ref = {
    key: screenKey(mon.index), idx: mon.index, isCam: false, mon, pane, view, img, empty, live, rec: recEl, arm,
    res, fps, rate, title: tname, node: nodeEl, freezeBtn, snapBtn, recBtn, focusBtn, cursor,
  };
  freezeBtn.addEventListener('click', () => toggleFreeze(ref.key));
  snapBtn.addEventListener('click', () => snapshot(ref.key));
  recBtn.addEventListener('click', () => toggleRec(ref.key, ref));
  focusBtn.addEventListener('click', () => dispatch({ type: 'focus', mode: state.focus === 'screen' ? 'split' : 'screen' }));
  wirePaneControl(ref);
  return ref;
}

// Keep the #screens grid in sync with the selected node's monitors and the console's screen selection.
function ensureScreenPanes(node) {
  const wrap = $('screens');
  if (!wrap) return;
  const monitors = nodeScreens(node);
  const shown = new Set(visibleScreens(state, node));
  if (!shown.size) shown.add(monitors[0].index); // Screen off: keep one pane as the "stream off" placeholder.
  for (const [idx, ref] of [...ui.screenPanes]) {
    if (!shown.has(idx)) { ref.pane.remove(); ui.screenPanes.delete(idx); }
  }
  let first = true;
  for (const mon of monitors) {
    if (!shown.has(mon.index)) continue;
    let ref = ui.screenPanes.get(mon.index);
    if (!ref) {
      ref = buildScreenPane(mon, first);
      ui.screenPanes.set(mon.index, ref);
      wrap.appendChild(ref.pane);
    }
    ref.mon = mon;
    ref.title.textContent = (monitors.length > 1 || (mon.label && mon.label !== 'Screen 1'))
      ? String(mon.label || ('Screen ' + (mon.index + 1))).toUpperCase()
      : 'PC SCREEN';
    ref.node.textContent = node ? node.name : 'no node';
    first = false;
  }
  const ordered = screenRefs();
  for (const ref of ordered) if (ref.pane.parentElement === wrap) wrap.appendChild(ref.pane);
  // The first visible screen pane keeps the legacy ids (#pane-screen, #screen-view, #screen-img).
  ordered.forEach((ref, i) => {
    if (i === 0) {
      ref.pane.id = 'pane-screen';
      ref.view.id = 'screen-view';
      ref.img.id = 'screen-img';
    } else {
      ref.pane.removeAttribute('id');
      ref.view.removeAttribute('id');
      ref.img.removeAttribute('id');
    }
  });
  wrap.dataset.count = String(ordered.length);
  const hero = $('hero');
  if (hero) hero.dataset.screens = String(ordered.length);
}

function renderPanes() {
  const hero = $('hero');
  hero.dataset.focus = state.focus === 'cam' || state.focus === 'screen' ? state.focus : 'split';
  hero.dataset.order = state.order[0] === 'screen' ? 'screen-cam' : 'cam-screen';
  const node = nowSel();
  const online = !!(node && node.online);
  ensureScreenPanes(node);

  const paint = (ref, isScreen) => {
    const key = ref.key;
    const frame = ui.frames[key];
    const sameNode = !!(node && frame && frame.nodeId === node.id);
    const wantOn = state.want[isScreen ? 'screen' : 'cam'];
    const fresh = !!(wantOn && frame && Date.now() - frame.ts < 4000 && online && sameNode);
    ref.pane.classList.toggle('live-on', fresh);
    if (frame && online && sameNode && wantOn) {
      if (ref.img.getAttribute('src') !== frame.url) ref.img.src = frame.url;
      ref.img.hidden = false;
      ref.empty.hidden = true;
    } else {
      ref.img.hidden = true;
      ref.empty.hidden = false;
      const allOff = !state.want.cam && !state.want.screen;
      ref.empty.querySelector('p').textContent = !node ? 'No node selected'
        : (node.held ? 'Disconnected' : (!node.online ? (node.reconnecting ? 'Reconnecting…' : 'Node offline')
          : (!wantOn ? (allOff ? 'Streams stopped' : (isScreen ? 'Screen stream off' : 'Cam stream off')) : 'Waiting for frames…')));
      ref.empty.querySelector('small').textContent = !node ? 'Pair an agent to begin'
        : (node.held ? 'Cam + PC screen stopped — click Reconnect to bring it back'
          : (!node.online ? (node.reconnecting ? 'Link dropped — resumes by itself when the agent is back' : 'Waiting for the agent to reconnect')
            : (wantOn ? 'Agent is starting capture' : (allOff ? 'Press Resume (or X) to start streaming again' : 'Enable it in the dock below'))));
    }
    ref.live.hidden = !fresh;
    ref.res.textContent = frame && online && sameNode ? (frame.w && frame.h ? frame.w + '×' + frame.h : '--') : '--';
    ref.fps.textContent = (online ? fpsOf(key) : 0) + ' fps';
    ref.rate.textContent = fmtRate(online ? meterFor(key).rate() : 0);
    if (ref.node) ref.node.textContent = node ? node.name : 'no node';
    ref.freezeBtn.classList.toggle('on', !!ui.frozen[key]);
    ref.view.classList.toggle('frozen', !!ui.frozen[key]);
    if (isScreen) {
      const armed = state.control && online && !!state.want.screen && canDo('control');
      ref.pane.classList.toggle('armed', armed);
      ref.view.classList.toggle('armed', armed);
      ref.arm.hidden = !armed;
      if (!armed && ref.cursor) { ref.cursor.hidden = true; ref.cursor.classList.remove('down'); }
    }
  };
  const cam = camRefs();
  cam.title.textContent = 'CAM';
  paint(cam, false);
  for (const ref of screenRefs()) paint(ref, true);
}

// Dock monitor picker: hidden for single-monitor PCs, All / per-screen for multi-monitor ones.
function renderScreenSelect(node) {
  const wrap = $('screens-wrap');
  const sel = $('sel-screens');
  if (!wrap || !sel) return;
  const monitors = nodeScreens(node);
  if (!node || monitors.length < 2) { wrap.hidden = true; sel.textContent = ''; return; }
  wrap.hidden = false;
  const cur = state.screens === 'all' ? 'all' : (Array.isArray(state.screens) && state.screens.length === 1 ? String(state.screens[0]) : 'all');
  sel.textContent = '';
  const all = document.createElement('option');
  all.value = 'all';
  all.textContent = 'All (' + monitors.length + ')';
  sel.appendChild(all);
  for (const m of monitors) {
    const opt = document.createElement('option');
    opt.value = String(m.index);
    opt.textContent = (m.label || ('Screen ' + (m.index + 1))) + (m.width && m.height ? ' · ' + m.width + '×' + m.height : '');
    sel.appendChild(opt);
  }
  sel.value = cur;
}

// Tray icon + consent banner toggles reported by the agent in stats.ui (older agents: both on).
function nodeUiPrefs(node) {
  const u = node && node.stats && node.stats.ui;
  return {
    tray: !u || u.tray !== false,
    banner: !u || u.banner !== false,
    paused: !!(u && u.paused),
  };
}

function renderControls() {
  $('btn-cam').classList.toggle('on', state.want.cam);
  $('btn-screen').classList.toggle('on', state.want.screen);
  const btnStop = $('btn-stop');
  if (btnStop) {
    const stopped = !state.want.cam && !state.want.screen;
    btnStop.textContent = stopped ? 'Resume' : 'Stop all';
    btnStop.title = stopped ? 'Resume cam + screen streams' : 'Stop cam + screen (halts capture on the remote PC)';
    btnStop.classList.toggle('on', stopped);
    btnStop.classList.toggle('danger', stopped);
  }
  $('btn-split').classList.toggle('on', state.focus === 'split');
  $('btn-control').classList.toggle('on', state.control);
  $('btn-control').classList.toggle('danger', state.control);
  $('btn-wall').classList.toggle('on', state.wallOpen);
  $('btn-right').classList.toggle('on', state.rightOpen);
  $('sel-quality').value = state.quality;
  $('cam-focus').classList.toggle('on', state.focus === 'cam');
  const node = nowSel();
  $('dock-node').textContent = node
    ? node.name + ' · ' + (node.online ? 'online' : (node.held ? 'disconnected' : (node.reconnecting ? 'reconnecting…' : 'offline')))
      + (node.monitors && node.monitors.length > 1 ? ' · ' + node.monitors.length + ' screens' : '')
    : 'no node';
  renderScreenSelect(node);
  const dis = !node || !node.online;
  const canCmd = canDo('cmd');
  const canCtl = canDo('control');
  for (const b of document.querySelectorAll('#actions .act')) {
    if (b.dataset.cmd === 'wake') b.disabled = !node || !node.mac || !canCtl;
    else if (b.dataset.cmd === 'disconnect') {
      b.disabled = !node || !canCmd || (!node.online && !node.held);
      b.textContent = node && node.held ? 'Reconnect machine' : 'Disconnect machine';
      b.title = node && node.held ? 'Bring the agent back and resume cam + screen' : 'Stop cam + screen and disconnect this machine (one click)';
    } else b.disabled = dis || !canCmd;
  }
  const btnControl = $('btn-control');
  if (btnControl) {
    btnControl.disabled = !canCtl;
    btnControl.title = canCtl ? 'Arm remote mouse + keyboard' : 'Viewer access is watch-only';
  }
  $('shell-input').disabled = dis || !canCmd;
  const shellBtn = document.querySelector('#shell-form button[type="submit"]');
  if (shellBtn) shellBtn.disabled = dis || !canCmd;
  $('chat-input').disabled = dis || !canDo('chat');
  $('pair-code').disabled = !canDo('pair');
  $('pair-btn').disabled = !canDo('pair');
  $('pair-hint').textContent = canDo('pair')
    ? 'Click the pending node to pair it, or type the 6-character code the agent prints.'
    : 'Pairing needs operator access or higher.';
  $('shell-node').textContent = node ? node.name : '';
  $('notes-node').textContent = node ? node.name : '';
  $('tags-input').disabled = !node || !canDo('meta');
  $('btn-rename').disabled = !node || !canDo('meta');
  if ($('btn-update-all')) $('btn-update-all').disabled = !state.nodes.some((n) => n.online) || !canCmd;
  if ($('ver-server')) $('ver-server').textContent = 'server v' + (ui.serverVersion || APP_VERSION);
  if ($('public-url')) $('public-url').textContent = ui.publicUrl || '--';
  const upd = document.querySelector('#actions [data-cmd="update"]');
  if (upd) {
    upd.title = node && node.appVersion ? 'agent v' + node.appVersion + ' → server v' + (ui.serverVersion || APP_VERSION) : '';
    upd.textContent = node && node.appVersion && compareVersions(ui.serverVersion || APP_VERSION, node.appVersion) > 0 ? 'Update agent ↑' : 'Update agent';
  }
  const uip = nodeUiPrefs(node);
  const trayBtn = $('act-tray');
  if (trayBtn) {
    trayBtn.textContent = 'Tray icon: ' + (uip.tray ? 'on' : 'off');
    trayBtn.classList.toggle('on', uip.tray);
    trayBtn.title = uip.tray ? 'Tray icon is shown on the remote PC — click to hide it' : 'Tray icon is hidden on the remote PC — click to show it';
  }
  const bannerBtn = $('act-banner');
  if (bannerBtn) {
    bannerBtn.textContent = 'Consent banner: ' + (uip.banner ? 'on' : 'off');
    bannerBtn.classList.toggle('on', uip.banner);
    bannerBtn.title = uip.banner ? 'Consent banner is shown on the remote PC — click to hide it' : 'Consent banner is hidden on the remote PC — click to show it';
  }
}

function camTargetFps() {
  const q = QUALITIES[state.quality] || QUALITIES.lan;
  const mode = state.camMode || 'smooth';
  return resolveCamStream({ mode, presetFps: q.fps, presetQuality: state.quality }).fps;
}

// Camera-only view prefs (mirror, zoom, fill) are pure CSS on the console — no agent cost.
function applyCamPrefs() {
  const v = state.camView || { mirror: false, fill: false, zoom: 100 };
  const cam = camRefs();
  cam.pane.classList.toggle('cam-fill', !!v.fill);
  const z = Math.max(100, Math.min(200, Number(v.zoom) || 100)) / 100;
  const transform = (v.mirror ? 'scaleX(-1) ' : '') + 'scale(' + z + ')';
  cam.img.style.transform = transform;
  const dimg = $('dash-cam-img');
  if (dimg) dimg.style.transform = transform;
  const dview = $('dash-cam-view');
  if (dview) dview.classList.toggle('cam-fill', !!v.fill);
  const mode = state.camMode || 'smooth';
  const label = ((CAM_MODES[mode] || CAM_MODES.smooth).label || mode).toUpperCase();
  const sel = $('sel-cammode');
  if (sel && sel.value !== mode) sel.value = mode;
  for (const id of ['cam-mirror', 'dash-cam-mirror']) { const el = $(id); if (el) el.classList.toggle('on', !!v.mirror); }
  for (const id of ['cam-fill', 'dash-cam-fill']) { const el = $(id); if (el) el.classList.toggle('on', !!v.fill); }
  const range = $('cam-zoom');
  if (range && Number(range.value) !== v.zoom) range.value = String(v.zoom);
  const zv = $('cam-zoom-val');
  if (zv) zv.textContent = (v.zoom / 100).toFixed(1) + '×';
  if (cam.badge) cam.badge.textContent = label;
  const sideMode = $('cam-dash-mode'); if (sideMode) sideMode.textContent = label;
  const dashMode = $('dash-cam-mode'); if (dashMode) dashMode.textContent = label;
  const big = $('cam-big'); if (big) big.classList.toggle('on', state.focus === 'cam');
}

function camAge() {
  const f = ui.frames[CAM];
  const node = nowSel();
  if (!f || !node || f.nodeId !== node.id || !node.online) return '--';
  const ms = Math.max(0, Date.now() - f.ts);
  return ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s';
}

// Live camera telemetry for the camera card (side panel) and the fleet dashboard.
function renderCamDash() {
  const node = nowSel();
  const online = !!(node && node.online);
  const f = ui.frames[CAM];
  const same = !!(online && f && f.nodeId === node.id);
  const live = same ? fpsOf(CAM) : 0;
  const rate = same ? fmtRate(meterFor(CAM).rate()) : '0 kbps';
  const res = same && f.w && f.h ? f.w + '×' + f.h : '--';
  const age = same ? camAge() : '--';
  const st = (node && node.stats) || {};
  const drop = same ? (st.dropCam != null ? String(st.dropCam) : '0') : '--';
  const target = camTargetFps() + ' fps';
  const set = (id, val) => { const el = $(id); if (el && el.textContent !== val) el.textContent = val; };
  set('cs-fps', live + ' fps'); set('cs-rate', rate); set('cs-res', res); set('cs-age', age); set('cs-drop', drop); set('cs-target', target);
  set('dcs-fps', live + ' fps'); set('dcs-rate', rate); set('dcs-res', res); set('dcs-age', age); set('dcs-drop', drop); set('dcs-target', target);
  const dimg = $('dash-cam-img'), dempty = $('dash-cam-empty'), dlive = $('dash-cam-live');
  if (dimg) {
    if (same && f.url) {
      if (dimg.getAttribute('src') !== f.url) dimg.src = f.url;
      dimg.hidden = false; if (dempty) dempty.hidden = true; if (dlive) dlive.hidden = false;
    } else {
      dimg.hidden = true; if (dempty) dempty.hidden = false; if (dlive) dlive.hidden = true;
    }
  }
  const cn = $('dash-cam-node'); if (cn) cn.textContent = node ? node.name : 'no node';
}

function avgOf(list, key) {
  const vals = list.map((n) => n.stats && Number(n.stats[key])).filter((v) => Number.isFinite(v));
  if (!vals.length) return null;
  return Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
}

// Fleet dashboard: KPI row, live camera card and the endpoints table (one glance over the fleet).
function dashRowActions(tr, row) {
  const acts = document.createElement('div');
  acts.className = 'dash-acts';
  const btn = (label, act, title, disabled) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'dash-pick';
    b.dataset.dashAct = act;
    b.dataset.nodeId = row.id;
    b.textContent = label;
    b.title = title;
    if (disabled) b.disabled = true;
    acts.appendChild(b);
  };
  if (row.pending) {
    btn('Pair', 'pair', 'Pair this node', !canDo('pair'));
  } else {
    const online = row.status === 'online';
    const held = row.status === 'held' || !!row.held;
    btn(held ? 'Reconnect' : 'Stop', 'hold', held ? 'Reconnect this machine: agent links back and streams resume' : 'One click: stop this PC’s screen + cam and disconnect it', !canDo('cmd'));
    if (acts.lastChild) acts.lastChild.classList.add(held ? 'dash-go' : 'dash-danger');
    btn('Watch', 'watch', 'Select this node and open its live cam + screens', false);
    btn('Cmd', 'cmd', 'Run a shell command on this node', !online || !canDo('cmd'));
    btn('Restart', 'restart', 'Reboot this node', !online || !canDo('cmd'));
    btn('Wake', 'wake', row.mac ? 'Wake-on-LAN' : 'No MAC address yet', !row.mac || !canDo('control'));
  }
  const td = document.createElement('td');
  td.appendChild(acts);
  tr.appendChild(td);
}

// Fleet dashboard: health strip + KPIs, live camera card and the fleet table. Modelled on the
// reference operator console: status tabs with counts, search, CSV export and per-row actions.
function renderDash() {
  if (!ui.dashOpen) return;
  const nodes = state.nodes;
  const pending = state.pending;
  const rows = fleetRows(nodes, pending);
  const sum = fleetSummary(nodes, pending);
  const set = (id, val) => { const el = $(id); if (el && el.textContent !== val) el.textContent = val; };
  set('dk-online', sum.counts.online + '/' + nodes.length);
  set('dk-cam', sum.camLive + '/' + nodes.length);
  set('dk-screens', sum.screensLive + '/' + nodes.length);
  set('dk-fps', nowSel() && nowSel().online ? String(totalFps()) : '--');
  set('dk-cpu', sum.avgCpu == null ? '--' : sum.avgCpu + '%');
  set('dk-mem', sum.avgMem == null ? '--' : sum.avgMem + '%');
  set('dash-health-pct', sum.health + '%');
  set('dash-health-sub', sum.counts.online + ' of ' + nodes.length + ' hosts online · ' + sum.counts.pending + ' pending');
  const bar = $('dash-health-bar');
  if (bar) bar.style.width = sum.health + '%';
  for (const tab of DASH_TABS) set('dt-' + tab, String(sum.counts[tab] || 0));
  for (const b of document.querySelectorAll('#dash-tabs .dash-tab')) b.classList.toggle('on', b.dataset.tab === ui.dashTab);
  const upd = $('dash-updated'); if (upd) upd.textContent = 'updated ' + new Date().toTimeString().slice(0, 8);
  const body = $('dash-hosts');
  if (!body) return;
  body.textContent = '';
  const shown = filterFleetRows(rows, { tab: ui.dashTab, query: ui.dashSearch });
  set('dash-count', shown.length + ' of ' + rows.length + ' host' + (rows.length === 1 ? '' : 's'));
  const mk = (text) => { const td = document.createElement('td'); td.className = 'mono'; td.textContent = text; return td; };
  for (const r of shown) {
    const tr = document.createElement('tr');
    tr.className = r.status + (!r.pending && r.id === state.selectedId ? ' active' : '') + (r.pending ? ' pending-row' : '');
    if (!r.pending) tr.dataset.nodeId = r.id;
    const host = document.createElement('td');
    host.textContent = r.name;
    for (const tag of r.tags) {
      const t = document.createElement('span'); t.className = 'dash-tag'; t.textContent = tag;
      host.appendChild(t);
    }
    tr.appendChild(host);
    tr.appendChild(mk(r.ip || '--'));
    const osText = String(r.os || 'unknown').replace(/^win32/, 'Windows').replace(/^linux/, 'Linux').replace(/^darwin/, 'macOS');
    tr.appendChild(mk((r.agentVersion ? 'v' + r.agentVersion + ' · ' : '') + osText.slice(0, 26)));
    const status = document.createElement('td');
    const statusCls = r.status === 'online' ? 'dash-status-on' : (r.pending || r.status === 'reconnecting' || r.status === 'held') ? 'dash-status-warn' : 'dash-status-off';
    const span = document.createElement('span'); span.className = statusCls;
    span.textContent = r.pending ? 'PENDING' : r.status === 'online' ? 'ACTIVE' : r.status === 'held' ? 'STOPPED' : r.status.toUpperCase();
    status.appendChild(span);
    tr.appendChild(status);
    const streams = r.pending ? '--' : r.status === 'held' ? 'stopped' : (r.camFps > 0 ? r.camFps + ' fps cam' : 'cam off') + ' · ' + (r.screens ? r.screens + (r.screens > 1 ? ' screens' : ' screen') : 'no screen');
    tr.appendChild(mk(streams));
    const usage = r.cpu == null && r.mem == null ? '--' : (r.cpu == null ? '--' : r.cpu + '%') + ' / ' + (r.mem == null ? '--' : r.mem + '%');
    tr.appendChild(mk(usage));
    tr.appendChild(mk(r.pending ? 'waiting' : r.status === 'online' ? 'now' : r.ago));
    dashRowActions(tr, r);
    body.appendChild(tr);
  }
  if (!shown.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 8; td.className = 'dim';
    td.textContent = rows.length ? 'No hosts match this filter.' : 'No nodes yet — deploy an agent with the join link.';
    tr.appendChild(td); body.appendChild(tr);
  }
}

function toggleDash(open) {
  const el = $('dash');
  if (!el) return;
  ui.dashOpen = open === undefined ? !ui.dashOpen : !!open;
  el.hidden = !ui.dashOpen;
  if (ui.dashOpen) { renderCamDash(); renderDash(); }
}

function addChat(nodeId, msg) {
  if (!nodeId) return;
  const key = nodeId;
  if (!ui.chats.has(key)) ui.chats.set(key, []);
  const log = ui.chats.get(key);
  log.push(msg);
  if (log.length > 200) log.shift();
  if (nodeId === state.selectedId) renderChat();
}
function renderChat() {
  const logEl = $('chat-log');
  const log = ui.chats.get(state.selectedId) || [];
  logEl.textContent = '';
  for (const m of log) {
    const div = document.createElement('div');
    div.className = 'msg ' + (m.from === 'sys' ? 'sys' : m.from === 'agent' ? 'agent' : 'operator');
    if (m.from === 'sys') {
      div.textContent = m.text;
    } else {
      const who = document.createElement('span'); who.className = 'who';
      who.textContent = (m.from === 'agent' ? 'node' : (m.by || ui.operatorName || 'you')) + ' ' + new Date(m.ts || Date.now()).toTimeString().slice(0, 5);
      div.append(who, document.createTextNode(m.text));
    }
    logEl.appendChild(div);
  }
  logEl.scrollTop = logEl.scrollHeight;
}

function renderNotes() {
  const node = nowSel();
  const ta = $('notes');
  const tags = $('tags-input');
  if (!node) { ta.value = ''; ta.disabled = true; tags.value = ''; return; }
  ta.disabled = false;
  const local = safeGet(NOTES_KEY + node.id) || safeGet('rmm.notes.' + node.id) || '';
  const saved = typeof node.note === 'string' && node.note ? node.note : local;
  if (ta.dataset.nodeId !== node.id || (document.activeElement !== ta && ta.value !== saved)) {
    ta.dataset.nodeId = node.id;
    ta.value = saved;
  }
  if (tags.dataset.nodeId !== node.id || document.activeElement !== tags) {
    tags.dataset.nodeId = node.id;
    tags.value = Array.isArray(node.tags) ? node.tags.join(', ') : '';
  }
}

function renderAudit() {
  const el = $('audit-log');
  if (!el) return;
  el.textContent = '';
  const items = ui.audit.slice(-40).reverse();
  for (const e of items) {
    const row = document.createElement('div');
    row.className = 'audit-row ' + (e.type || '').replace(/[^a-z]/g, '');
    const ts = document.createElement('span'); ts.className = 'audit-ts mono';
    ts.textContent = new Date(e.ts || Date.now()).toTimeString().slice(0, 8);
    const txt = document.createElement('span'); txt.className = 'audit-text';
    txt.textContent = e.text || e.type || '';
    row.append(ts, txt);
    el.appendChild(row);
  }
  if (!items.length) {
    const empty = document.createElement('div'); empty.className = 'audit-row dim'; empty.textContent = 'no events yet';
    el.appendChild(empty);
  }
}

function pushAudit(entry) {
  if (!entry) return;
  ui.audit.push(entry);
  if (ui.audit.length > 500) ui.audit.shift();
  renderAudit();
}

function notify(title, body) {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  try { new Notification(title, { body }); } catch { /* ignore */ }
}

// ---------------------------------------------------------------- Operator access
function accessLink(token) {
  // Prefer the server's configured public URL (--public-url / proxy headers) over wherever the admin happens to be.
  let origin = ui.publicUrl || '';
  if (!origin) {
    try { origin = location.origin && location.origin !== 'null' ? location.origin : ''; } catch { origin = ''; }
  }
  return operatorLink(origin, token);
}

// Hub auto-update: a URL the running hub polls and switches to by itself (admin only).
function renderHubUpdate() {
  const box = $('hub-update');
  if (!box) return;
  const admin = canDo('admin');
  box.hidden = !admin;
  if (!admin) return;
  $('hub-ver').textContent = 'v' + (ui.serverVersion || APP_VERSION);
  const hu = ui.hubUpdate;
  const input = $('hub-url');
  if (hu && document.activeElement !== input && hu.url) input.value = hu.url;
  const stateEl = $('hub-upd-state');
  if (!hu) stateEl.textContent = '';
  else if (hu.error) stateEl.textContent = '· ' + hu.error;
  else if (!hu.url) stateEl.textContent = '· no URL set';
  else if (hu.newer) stateEl.textContent = '· update ' + (hu.latest || '') + ' ready, switching…';
  else stateEl.textContent = '· up to date' + (hu.latest ? ' (' + hu.latest + ')' : '') + ', checked every 2 min';
}

async function loadHubUpdate() {
  if (preview.active || !canDo('admin')) { renderHubUpdate(); return; }
  try {
    const r = await fetch('/api/update/hub', { headers: apiHeaders(), cache: 'no-store' });
    if (r.ok) {
      const j = await r.json();
      if (j && j.ok) ui.hubUpdate = { url: j.url || '', latest: j.latest || '', newer: !!j.newer, error: j.error || '' };
    }
  } catch { /* offline: keep whatever we had */ }
  renderHubUpdate();
}

async function saveHubUrl() {
  const input = $('hub-url');
  const value = input.value.trim();
  if (value && !/^https?:\/\//i.test(value)) { toast('Update URL must start with http:// or https://', 'error'); return; }
  if (preview.active) {
    ui.hubUpdate = { url: value, latest: APP_VERSION, newer: false, error: '' };
    renderHubUpdate();
    toast(value ? 'Auto-update URL saved (preview)' : 'Auto-update URL cleared (preview)', 'ok');
    return;
  }
  try {
    const r = await fetch('/api/update/hub', {
      method: 'POST', headers: { 'content-type': 'application/json', ...apiHeaders() },
      body: JSON.stringify({ url: value }),
    });
    const j = await r.json();
    if (!r.ok || !j.ok) { toast('Update check failed: ' + ((j && j.error) || ('HTTP ' + r.status)), 'error'); renderHubUpdate(); return; }
    ui.hubUpdate = { url: j.url || value, latest: j.latest || '', newer: !!j.newer, error: j.error || '' };
    renderHubUpdate();
    if (j.error) toast('Update URL saved, check said: ' + j.error, 'error');
    else if (j.newer) toast('Hub ' + j.latest + ' found — switching over…', 'ok');
    else if (j.latest) toast('Hub is up to date (' + j.latest + ')', 'ok');
    else toast(value ? 'Auto-update URL saved — checking every 2 min' : 'Auto-update URL cleared', 'ok');
  } catch (err) { toast('Update check failed: ' + (err && err.message || err), 'error'); }
}

function renderOperators() {
  const block = $('ops-block');
  if (!block) return;
  const admin = canDo('admin');
  const list = $('op-list');
  const hint = $('ops-hint');
  const ops = ui.operators || [];
  $('ops-count').textContent = admin && ui.opsLoaded ? String(ops.filter((o) => o.active !== false && !o.revokedAt).length) : '';
  $('op-form').hidden = !admin;
  list.textContent = '';
  if (!admin) {
    hint.textContent = 'Signed in as ' + (ROLE_LABEL[ui.role] || ui.role) + '. An admin creates and revokes access tokens.';
    renderHubUpdate();
    return;
  }
  for (const op of ops) {
    const active = op.active !== false && !op.revokedAt;
    const row = document.createElement('div');
    row.className = 'op-item' + (active ? '' : ' revoked');
    const name = document.createElement('span'); name.className = 'op-name'; name.textContent = op.name;
    const right = document.createElement('span'); right.className = 'op-actions';
    const role = document.createElement('span'); role.className = 'op-role ' + op.role; role.textContent = op.role;
    right.appendChild(role);
    if (active) {
      const caps = livefaceCaps(op.role, op.liveface);
      const mkLf = (key, label, on, title) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'mini-btn lf-toggle' + (on ? ' on' : '');
        b.dataset.lfOp = op.id; b.dataset.lfKey = key;
        b.textContent = label; b.title = title; b.setAttribute('aria-pressed', String(!!on));
        return b;
      };
      right.appendChild(mkLf('stage', 'Stage', caps.view, caps.view ? 'LiveFace stage allowed — click to turn off' : 'LiveFace stage blocked — click to turn on'));
      right.appendChild(mkLf('obs', 'OBS', caps.control, caps.control ? 'LiveFace OBS control allowed — click to turn off' : 'LiveFace OBS control blocked — click to turn on'));
    }
    if (active) {
      const rev = document.createElement('button'); rev.className = 'mini-btn'; rev.type = 'button';
      rev.dataset.revoke = op.id; rev.textContent = 'Revoke';
      right.appendChild(rev);
    }
    const meta = document.createElement('span'); meta.className = 'op-meta';
    const used = op.lastUsedAt ? 'used ' + new Date(op.lastUsedAt).toLocaleString()
      : (op.createdAt ? 'created ' + new Date(op.createdAt).toLocaleDateString() + ' · never used' : 'never used');
    meta.textContent = (op.prefix ? op.prefix + '…' : '') + ' · ' + (active ? used : 'revoked');
    row.append(name, right, meta);
    list.appendChild(row);
  }
  hint.textContent = ops.length ? '' : 'No operator tokens yet. Create one per person — each has its own role and can be revoked.';
  renderHubUpdate();
  renderAutoPair();
}

// Auto-pair switch (admin): new machines join the fleet without a click on Pending.
function renderAutoPair() {
  const row = $('auto-pair-row'), box = $('auto-pair');
  if (!row || !box) return;
  row.hidden = !canDo('admin');
  if (canDo('admin')) box.checked = ui.autoPair !== false;
}

async function saveAutoPair(on) {
  if (preview.active) {
    ui.autoPair = !!on;
    renderAutoPair();
    toast('Auto-pair ' + (on ? 'on' : 'off') + ' (preview)', 'ok');
    return;
  }
  try {
    const r = await fetch('/api/autopair', {
      method: 'POST', headers: { 'content-type': 'application/json', ...apiHeaders() },
      body: JSON.stringify({ on: !!on }),
    });
    const j = await r.json();
    if (!r.ok || !j.ok) { toast('Auto-pair failed: ' + ((j && j.error) || ('HTTP ' + r.status)), 'error'); renderAutoPair(); return; }
    ui.autoPair = !!j.autoPair;
    renderAutoPair();
    toast('Auto-pair new nodes ' + (ui.autoPair ? 'on — new machines join by themselves' : 'off — new machines wait under Pending'), 'ok');
  } catch (err) { toast('Auto-pair failed: ' + (err && err.message || err), 'error'); renderAutoPair(); }
}

async function refreshOperators() {
  if (preview.active || !canDo('admin')) { renderOperators(); return; }
  try {
    const r = await fetch('/api/operators', { headers: apiHeaders(), cache: 'no-store' });
    if (r.ok) {
      const j = await r.json();
      if (j && Array.isArray(j.operators)) { ui.operators = j.operators; ui.opsLoaded = true; }
      if (j && typeof j.autoPair === 'boolean') ui.autoPair = j.autoPair;
    }
    loadHubUpdate();
  } catch { /* offline: keep current list */ }
  renderOperators();
}

function showNewToken(token) {
  const box = $('op-new');
  if (!box) return;
  $('op-new-token').value = token.startsWith('srm_preview_') ? token : accessLink(token);
  box.hidden = false;
}

async function createOperatorAccess() {
  const nameInput = $('op-name'), roleInput = $('op-role');
  const name = nameInput.value.trim();
  const role = roleInput.value;
  if (!name) { toast('Enter a name for this operator', 'error'); return; }
  if (preview.active) {
    const suffix = Math.random().toString(36).slice(2, 10);
    const token = 'srm_preview_' + suffix;
    ui.operators = [...(ui.operators || []), { id: 'op_' + suffix, name, role, prefix: token.slice(0, 8), createdAt: Date.now(), active: true, lastUsedAt: 0 }];
    ui.opsLoaded = true;
    nameInput.value = '';
    showNewToken(token);
    pushAudit({ ts: Date.now(), type: 'operator.create', text: 'access created for ' + name + ' (' + role + ') (preview)' });
    renderOperators();
    return;
  }
  try {
    const r = await fetch('/api/operators', {
      method: 'POST', headers: { 'content-type': 'application/json', ...apiHeaders() },
      body: JSON.stringify({ name, role }),
    });
    const j = await r.json();
    if (!r.ok || !j.ok) { toast('Create failed: ' + ((j && j.error) || ('HTTP ' + r.status)), 'error'); return; }
    nameInput.value = '';
    if (j.operator) ui.operators = [...(ui.operators || []), j.operator];
    showNewToken(j.token);
    if (j.bootstrap && j.bootstrap.token) {
      authToken = j.bootstrap.token;
      safeSet(TOKEN_KEY, authToken);
      // The gate just closed on the open console socket too: reconnect as the new admin token.
      ui.locked = false;
      ui.retry = 0;
      if (ui.ws) { const old = ui.ws; ui.ws = null; try { old.close(); } catch { /* ignore */ } }
      connect();
      toast('Token gate is on — your admin token was saved in this browser', 'ok');
    } else {
      toast('Access created for ' + j.operator.name + ' (' + j.operator.role + ')', 'ok');
    }
    refreshOperators();
  } catch (err) { toast('Create failed: ' + (err && err.message || err), 'error'); }
}

async function copyNewToken() {
  const input = $('op-new-token');
  input.select();
  try { await navigator.clipboard.writeText(input.value); toast('Access link copied', 'ok'); }
  catch {
    try { document.execCommand('copy'); toast('Access link copied', 'ok'); }
    catch { toast('Select the link and copy it manually', 'ok'); }
  }
}

async function toggleOperatorLiveface(id, key) {
  const op = (ui.operators || []).find((o) => o.id === id);
  if (!op) return;
  const caps = livefaceCaps(op.role, op.liveface);
  const next = { stage: caps.view, obs: caps.control };
  next[key] = !caps[key === 'stage' ? 'view' : 'control'];
  if (preview.active) {
    const merged = { ...(op.liveface || {}), stage: next.stage, obs: next.obs };
    ui.operators = ui.operators.map((o) => (o.id === id ? { ...o, liveface: merged } : o));
    renderOperators();
    pushAudit({ ts: Date.now(), type: 'operator.liveface', text: 'LiveFace access for ' + op.name + ': stage ' + (next.stage ? 'on' : 'off') + ', OBS ' + (next.obs && livefaceCaps(op.role, null).control ? 'on' : 'off') + ' (preview)' });
    return;
  }
  try {
    const r = await fetch('/api/operators/liveface', {
      method: 'POST', headers: { 'content-type': 'application/json', ...apiHeaders() },
      body: JSON.stringify({ id, stage: next.stage, obs: next.obs }),
    });
    const j = await r.json();
    if (!r.ok || !j.ok) { toast('LiveFace access failed: ' + ((j && j.error) || ('HTTP ' + r.status)), 'error'); return; }
    if (j.operator) ui.operators = (ui.operators || []).map((o) => (o.id === id ? j.operator : o));
    renderOperators();
    toast('LiveFace for ' + op.name + ': stage ' + (j.caps && j.caps.view ? 'on' : 'off') + ', OBS ' + (j.caps && j.caps.control ? 'on' : 'off'), 'ok');
  } catch (err) { toast('LiveFace access failed: ' + (err && err.message || err), 'error'); }
}

async function revokeOperatorAccess(id) {
  const op = (ui.operators || []).find((o) => o.id === id);
  if (!op) return;
  if (!(await askConfirm('Revoke access for ' + op.name + ' (' + op.role + ')? Their token stops working immediately.'))) return;
  if (preview.active) {
    ui.operators = ui.operators.map((o) => (o.id === id ? { ...o, active: false, revokedAt: Date.now() } : o));
    renderOperators();
    pushAudit({ ts: Date.now(), type: 'operator.revoke', text: 'access revoked for ' + op.name + ' (preview)' });
    return;
  }
  try {
    const r = await fetch('/api/operators/revoke', {
      method: 'POST', headers: { 'content-type': 'application/json', ...apiHeaders() },
      body: JSON.stringify({ id }),
    });
    const j = await r.json();
    if (!r.ok || !j.ok) { toast('Revoke failed: ' + ((j && j.error) || ('HTTP ' + r.status)), 'error'); return; }
    toast('Access revoked for ' + op.name, 'ok');
    refreshOperators();
  } catch (err) { toast('Revoke failed: ' + (err && err.message || err), 'error'); }
}

function render() {
  const body = document.querySelector('.body');
  if (body) {
    body.classList.toggle('rail-folded', !state.railOpen);
    body.classList.toggle('right-folded', !state.rightOpen);
  }
  renderTopbar();
  renderRail();
  renderWall();
  renderPanes();
  renderControls();
  applyCamPrefs();
  renderCamDash();
  if (ui.dashOpen) renderDash();
  renderChat();
  renderNotes();
  renderAudit();
  renderOperators();
  renderWorkspace();
}

function tick() {
  const d = new Date();
  $('clock').textContent = d.toTimeString().slice(0, 8);
  renderTopbar();
  const offline = state.nodes.filter((n) => !n.online).length;
  document.title = (offline ? '(' + offline + ' offline) ' : '') + APP_NAME + ' // Fleet Console';
  const node = nowSel();
  const online = !!(node && node.online);
  for (const ref of [camRefs(), ...screenRefs()]) {
    const frame = ui.frames[ref.key];
    const wantOn = state.want[ref.key === CAM ? 'cam' : 'screen'];
    const fresh = !!(wantOn && frame && Date.now() - frame.ts < 4000 && online && frame.nodeId === (node && node.id));
    ref.fps.textContent = (online ? fpsOf(ref.key) : 0) + ' fps';
    ref.rate.textContent = fmtRate(online ? meterFor(ref.key).rate() : 0);
    ref.live.hidden = !fresh;
    ref.pane.classList.toggle('live-on', fresh);
  }
  if (node && node.online) {
    const fpsEl = document.querySelector('.tile.active .tile-fps');
    if (fpsEl) fpsEl.textContent = totalFps() + ' fps';
  }
  renderCamDash();
  if (ui.dashOpen) renderDash();
}

// One-button stop/resume: turns cam + every screen off together. The watch message with
// cam:false, screen:false makes the hub tell the agent to stop its ffmpeg capture processes.
// One-click per-machine disconnect: stop that PC's cam + screens and hold its link closed until resumed.
function holdNode(node, on) {
  if (!node) return;
  if (!canDo('cmd')) { toast('Your access cannot disconnect machines', 'error'); return; }
  if (preview.active) { previewHold(node, on); return; }
  if (!send({ t: 'hold', nodeId: node.id, on: !!on })) { toast('Not connected to server', 'error'); return; }
  if (on) {
    ui.camPump.pending = null;
    toast(node.name + ' disconnected — cam + screen stopped', 'ok');
  } else {
    toast('Reconnecting ' + node.name + '…', 'ok');
  }
}

function stopAllStreams() {
  const stopping = state.want.cam || state.want.screen;
  if (stopping) ui.camPump.pending = null;
  dispatch({ type: 'wantAll', on: !stopping });
  if (stopping) {
    if (state.control) dispatch({ type: 'toggle', key: 'control' });
    toast('Streams stopped — cam + screen capture halted', 'ok');
  } else {
    toast('Streams resumed', 'ok');
  }
}

function toast(text, kind) {
  const t = document.createElement('div');
  t.className = 'toast ' + (kind || '');
  t.textContent = text;
  $('toasts').appendChild(t);
  setTimeout(() => t.remove(), 4200);
}

// ---------------------------------------------------------------- Commands
let cmdSeq = 0;
function nextId() { return 'c' + Date.now().toString(36) + (++cmdSeq); }
function runCmd(name, cmdArgs, meta = {}) {
  if (!canDo('cmd')) { toast('Your access is ' + (ROLE_LABEL[ui.role] || ui.role) + ' — remote actions are disabled', 'error'); return; }
  const node = nowSel();
  if (!node || !node.online) { toast('No online node selected', 'error'); return; }
  const id = nextId();
  ui.pendingCmds.set(id, { kind: name, ...meta });
  if (!send({ t: 'cmd', nodeId: node.id, id, name, args: cmdArgs })) toast('Not connected to server', 'error');
}

function shellOut(line) {
  const out = $('shell-out');
  out.textContent += (out.textContent ? '\n' : '') + line;
  out.scrollTop = out.scrollHeight;
}

function handleCmdResult(meta, msg) {
  const node = nowSel();
  const label = meta.kind;
  if (meta.onResult) { meta.onResult(msg); return; }
  if (!msg.ok) {
    toast(label + ' failed: ' + (msg.error || 'unknown error'), 'error');
    addChat(node && node.id, { from: 'sys', text: label + ' failed: ' + (msg.error || '') });
    return;
  }
  const data = msg.data || {};
  if (label === 'shell') {
    const status = data.status === 0 || data.status === undefined ? '' : ' [exit ' + data.status + ']';
    shellOut('$ ' + meta.command);
    if (data.stdout) shellOut(data.stdout.trimEnd());
    if (data.stderr) shellOut(data.stderr.trimEnd());
    if (!data.stdout && !data.stderr) shellOut('(no output)' + status);
    else if (status) shellOut(status);
    addChat(node && node.id, { from: 'sys', text: 'shell: ' + meta.command + ' → exit ' + data.status });
  } else if (label === 'clipboard.get') {
    const text = data.text || '';
    shellOut('clipboard: ' + (text ? text.slice(0, 500) : '(empty)'));
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => toast('Remote clipboard copied here', 'ok')).catch(() => {});
    }
  } else if (label === 'clipboard.set') {
    toast('Clipboard pushed to node', 'ok');
  } else if (label === 'lock') { toast('Node locked', 'ok'); addChat(node && node.id, { from: 'sys', text: 'lock sent' }); }
  else if (label === 'reboot') { toast('Reboot scheduled on node', 'ok'); addChat(node && node.id, { from: 'sys', text: 'reboot sent' }); }
  else if (label === 'file.push') { toast('Saved on node: ' + data.path + ' (' + fmtBytes(data.bytes) + ')', 'ok'); }
  else if (label === 'file.pull') {
    const bin = atob(data.dataB64 || '');
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    downloadBlob(new Blob([bytes]), data.name || 'file.bin');
    toast('Pulled ' + (data.name || 'file') + ' (' + fmtBytes(data.bytes) + ')', 'ok');
  }
  else if (label === 'launch') { toast('Launched: ' + data.launched, 'ok'); }
  else if (label === 'sysinfo') {
    const lines = [
      'host      ' + (data.hostname || '?') + '  (' + (data.platform || '?') + ' ' + (data.release || '') + ' ' + (data.arch || '') + ')',
      'cpu       ' + (data.cpu || '?') + ' × ' + (data.cores || '?'),
      'memory    ' + (data.freeMemMB != null ? data.freeMemMB + ' MB free / ' + data.totalMemMB + ' MB' : '?'),
      'uptime    ' + fmtDuration((data.uptimeSec || 0) * 1000),
      'addresses ' + ((data.ips || []).join(', ') || '—'),
      'mac       ' + (data.mac || '—'),
      'tools     ' + Object.entries(data.tools || {}).map(([k, v]) => k + (v ? ' ✓' : ' ✗')).join('  '),
    ];
    shellOut('$ sysinfo'); lines.forEach(shellOut);
  }
  else if (label === 'devices') {
    shellOut('$ devices');
    shellOut(data.ffmpeg ? String(data.devices || '(no devices)') : String(data.devices || 'ffmpeg not found on node'));
  }
  else if (label === 'shutdown') { toast('Shutdown scheduled on node', 'ok'); addChat(node && node.id, { from: 'sys', text: 'shutdown sent' }); }
  else if (label === 'update') {
    const ver = data.version || ui.serverVersion || APP_VERSION;
    toast('Updating agent to v' + ver + ' — it restarts itself', 'ok');
    addChat(node && node.id, { from: 'sys', text: 'update to v' + ver + ' started' });
  }
  else if (label === 'ui') {
    const prefs = (data && data.ui) || null;
    const id = meta.nodeId || (node && node.id);
    if (prefs) {
      const nodes = state.nodes.map((n) => n.id !== id ? n : {
        ...n,
        stats: { ...(n.stats || {}), ui: { ...((n.stats && n.stats.ui) || {}), ...prefs } },
      });
      state = reduce(state, { type: 'roster', nodes, pending: state.pending });
    }
    const what = meta.uiKey === 'tray' ? 'Tray icon' : meta.uiKey === 'banner' ? 'Consent banner' : 'Agent UI';
    const on = prefs && meta.uiKey ? prefs[meta.uiKey] !== false : !!meta.uiValue;
    toast(what + (on ? ' on' : ' off') + (data && data.platform && data.platform !== 'win32' ? ' (saved; tray/banner windows are Windows-only)' : ''), 'ok');
    render();
  }
  else if (label === 'disconnect') { toast('Node disconnected', 'ok'); }
  else { toast(label + ' done', 'ok'); }
}

async function wakeNode(node) {
  if (!node || !node.mac) { toast('No MAC address for this node yet', 'error'); return; }
  try {
    const r = await fetch('/api/wake', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...apiHeaders() },
      body: JSON.stringify({ nodeId: node.id, mac: node.mac }),
    });
    const j = await r.json();
    if (j && j.ok) toast('Wake-on-LAN sent to ' + j.mac, 'ok');
    else toast('Wake failed: ' + ((j && j.error) || ('HTTP ' + r.status)), 'error');
  } catch {
    toast('Wake needs the Swift RMM server (not preview mode)', 'error');
  }
}

function snapshotBoth() {
  let any = false;
  const keys = [CAM, ...visibleScreenKeys()];
  for (const key of keys) if (ui.frames[key]) { snapshot(key); any = true; }
  if (!any) toast('No frames to snapshot yet', 'error');
}

function drawComposite(ctx, w, h) {
  ctx.fillStyle = '#040b12';
  ctx.fillRect(0, 0, w, h);
  const firstScreen = screenRefs()[0];
  const screenImg = firstScreen ? firstScreen.img : null;
  const monCount = screenRefs().length;
  const cells = [
    { img: camRefs().img, x: 0, y: 0, w: w / 2 - 4, h, label: 'CAM · ' + (nowSel() ? nowSel().name : '') },
    { img: screenImg, x: w / 2 + 4, y: 0, w: w / 2 - 4, h, label: (monCount > 1 ? 'PC SCREENS ×' + monCount : 'PC SCREEN') + ' · ' + (nowSel() ? nowSel().name : '') },
  ];
  for (const c of cells) {
    const img = c.img;
    ctx.fillStyle = '#0b1a29';
    ctx.fillRect(c.x, c.y, c.w, c.h);
    if (img && !img.hidden && img.complete && img.naturalWidth) {
      const scale = Math.min(c.w / img.naturalWidth, c.h / img.naturalHeight);
      const dw = img.naturalWidth * scale, dh = img.naturalHeight * scale;
      ctx.drawImage(img, c.x + (c.w - dw) / 2, c.y + (c.h - dh) / 2, dw, dh);
    }
    ctx.fillStyle = 'rgba(6,15,24,.82)';
    ctx.fillRect(c.x + 8, c.y + 8, 210, 20);
    ctx.fillStyle = '#42d3e6';
    ctx.font = '600 12px monospace';
    ctx.fillText(c.label, c.x + 14, c.y + 22);
  }
}

function toggleRecBoth() {
  const cur = ui.composite;
  if (cur && cur.active) {
    cur.active = false;
    try { cur.recorder.stop(); } catch { /* ignore */ }
    if (cur.timer) clearInterval(cur.timer);
    $('btn-rec-both').classList.remove('on');
    return;
  }
  if (typeof MediaRecorder === 'undefined') { toast('MediaRecorder unsupported in this browser', 'error'); return; }
  const canvas = document.createElement('canvas');
  canvas.width = 1280; canvas.height = 720;
  const ctx = canvas.getContext('2d');
  drawComposite(ctx, canvas.width, canvas.height);
  const stream = canvas.captureStream(8);
  const types = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  const mime = types.find((t) => MediaRecorder.isTypeSupported(t)) || '';
  const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const chunks = [];
  recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  recorder.onstop = () => {
    const blob = new Blob(chunks, { type: mime || 'video/webm' });
    const node = nowSel();
    downloadBlob(blob, (node ? node.name : 'node') + '-cam+screen-' + stamp() + '.webm');
    stream.getTracks().forEach((t) => t.stop());
  };
  const timer = setInterval(() => drawComposite(ctx, canvas.width, canvas.height), 125);
  ui.composite = { active: true, recorder, canvas, ctx, timer };
  recorder.start(1000);
  $('btn-rec-both').classList.add('on');
  toast('Recording cam + screen combined…', 'ok');
}

async function refreshAudit() {
  if (preview.active) return;
  try {
    const r = await fetch('/api/audit?limit=200', { headers: apiHeaders(), cache: 'no-store' });
    if (!r.ok) return;
    const j = await r.json();
    if (j && Array.isArray(j.entries)) { ui.audit = j.entries.slice(-500); renderAudit(); }
  } catch { /* ignore */ }
}

async function promptToken(reason) {
  const t = await askText(reason || 'Access token for this Swift RMM server:', authToken);
  if (!t) return false;
  authToken = t.trim();
  safeSet(TOKEN_KEY, authToken);
  return true;
}

async function doAction(cmd) {
  const node = nowSel();
  if (cmd === 'wake') {
    if (!canDo('control')) { toast('Your access cannot wake nodes', 'error'); return; }
    return wakeNode(node);
  }
  if (cmd === 'disconnect') {
    if (!node) return;
    if (!canDo('cmd')) { toast('Your access cannot disconnect machines', 'error'); return; }
    return holdNode(node, !node.held);
  }
  if (!node || !node.online) return;
  if (cmd === 'lock') return runCmd('lock');
  if (cmd === 'reboot') {
    if (!(await askConfirm('Reboot ' + node.name + ' now?'))) return;
    return runCmd('reboot');
  }
  if (cmd === 'clipboard.get') return runCmd('clipboard.get');
  if (cmd === 'clipboard.set') {
    let text = '';
    try { text = await navigator.clipboard.readText(); } catch { text = await askText('Text to put on ' + node.name + "'s clipboard:"); }
    if (text == null) return;
    return runCmd('clipboard.set', { text });
  }
  if (cmd === 'launch') {
    const target = await askText('URL or application to launch on ' + node.name + ':', 'https://');
    if (!target) return;
    return runCmd('launch', { target });
  }
  if (cmd === 'file.pull') {
    const p = await askText('Path of the file on ' + node.name + ' (chunked, up to 64 MB):');
    if (!p) return;
    return pullFile(p);
  }
  if (cmd === 'file.push') { $('file-push').click(); return; }
  if (cmd === 'sysinfo') return runCmd('sysinfo');
  if (cmd === 'devices') return runCmd('devices');
  if (cmd === 'shutdown') {
    if (!(await askConfirm('Shut down ' + node.name + ' now?'))) return;
    return runCmd('shutdown');
  }
  if (cmd === 'update') return runCmd('update', { version: ui.serverVersion || APP_VERSION });
  if (cmd === 'tray') {
    const next = !nodeUiPrefs(node).tray;
    return runCmd('ui', { tray: next }, { uiKey: 'tray', uiValue: next, nodeId: node.id });
  }
  if (cmd === 'banner') {
    const next = !nodeUiPrefs(node).banner;
    return runCmd('ui', { banner: next }, { uiKey: 'banner', uiValue: next, nodeId: node.id });
  }
}

// Pull in 256 KiB chunks: each cmdResult asks for the next offset until 'more' is false.
function pullFile(path, nameHint) {
  const node = nowSel();
  if (!node || !node.online) { toast('No online node selected', 'error'); return; }
  let name = nameHint || String(path).split(/[\\/]/).pop() || 'file.bin';
  const chunks = [];
  let total = 0;
  const ask = (offset) => {
    const id = nextId();
    ui.pendingCmds.set(id, {
      kind: 'file.pull',
      onResult: (msg) => {
        if (!msg || !msg.ok) { toast('Pull failed: ' + ((msg && msg.error) || 'unknown error'), 'error'); return; }
        const d = msg.data || {};
        if (d.name) name = d.name;
        if (d.total != null) total = d.total;
        if (d.dataB64) chunks.push(decodeB64(d.dataB64));
        if (d.more) { ask(d.nextOffset || offset + (d.chunkBytes || 0)); return; }
        const out = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
        let off = 0;
        for (const c of chunks) { out.set(c, off); off += c.length; }
        downloadBlob(new Blob([out]), name);
        toast('Pulled ' + name + ' (' + fmtBytes(out.length) + ')', 'ok');
      },
    });
    if (!send({ t: 'cmd', nodeId: node.id, id, name: 'file.pull', args: { path, offset } })) toast('Not connected to server', 'error');
  };
  toast('Pulling ' + name + (total ? ' (' + fmtBytes(total) + ')' : '') + '…');
  ask(0);
}

function updateAllAgents() {
  const online = state.nodes.filter((n) => n.online);
  if (!online.length) { toast('No online nodes to update', 'error'); return; }
  for (const n of online) {
    const id = nextId();
    ui.pendingCmds.set(id, { kind: 'update' });
    send({ t: 'cmd', nodeId: n.id, id, name: 'update', args: { version: ui.serverVersion || APP_VERSION } });
  }
  toast('Update sent to ' + online.length + ' agent' + (online.length === 1 ? '' : 's'), 'ok');
}

function joinBase() {
  const base = (ui.publicUrl || '').replace(/\/+$/, '') || (location.origin !== 'null' ? location.origin : '');
  if (preview.active) return base;
  return preferLanOrigin(base, ui.lanUrls);
}
// One link to open on the remote PC: /join has the Download button + PowerShell line.
function installCommand() {
  const base = joinBase();
  if (!base) return 'Start the hub, then share http://<hub>:8787/join?token=YOUR-SECRET';
  const name = nowSel() ? nowSel().name : '';
  return joinLink(base, authToken || '') + (name ? (authToken ? '&' : '?') + 'name=' + encodeURIComponent(name) : '');
}

async function copyInstallCommand() {
  const cmd = installCommand();
  const base = joinBase();
  const warn = !preview.active && isLoopbackOrigin(base)
    ? 'Hub is this PC only (localhost) — restart it without --host 127.0.0.1 or use Tailscale so a remote PC can reach it.'
    : 'Join link copied — open it on the remote PC (same Wi-Fi/network)';
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(cmd); toast(warn, isLoopbackOrigin(base) && !preview.active ? 'error' : 'ok'); return; }
  } catch { /* fall through to dialog */ }
  await askText('Send this link to the remote PC (open it in a browser there):', cmd);
}

// Cloudflare Worker source with this hub's reachable origin baked in (no cloudflared needed).
async function copyWorkerSource() {
  let src = '';
  try {
    const r = await fetch('/cloudflare-worker.js', { cache: 'no-store' });
    if (r.ok) src = await r.text();
  } catch { /* preview mode or offline */ }
  if (!src) { toast('Worker source needs the hub running (open the console from your hub address)', 'error'); return; }
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(src); toast('Cloudflare Worker copied — paste it in the Worker editor, then add a Route for your domain', 'ok'); return; }
  } catch { /* fall through to dialog */ }
  await askText('Paste this into a Cloudflare Worker (Edit code → Deploy), then add a Route <your-domain>/* to it:', src);
}

async function pushFile(file) {
  const node = nowSel();
  if (!node || !node.online) return;
  const CHUNK = 256 * 1024;
  const id = nextId();
  const total = Math.max(1, Math.ceil(file.size / CHUNK));
  toast('Pushing ' + file.name + ' (' + fmtBytes(file.size) + ')…');
  for (let i = 0; i < total; i++) {
    const slice = await file.slice(i * CHUNK, (i + 1) * CHUNK).arrayBuffer();
    const bytes = new Uint8Array(slice);
    let bin = '';
    for (let j = 0; j < bytes.length; j += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(j, j + 0x8000));
    const dataB64 = btoa(bin);
    ui.pendingCmds.set(id, { kind: 'file.push' });
    send({ t: 'cmd', nodeId: node.id, id, name: 'file.push', args: { name: file.name, dataB64, last: i === total - 1 } });
  }
}

// ---------------------------------------------------------------- Remote input
// Each screen pane sends normalized 0..1 coords + its monitor index (m), so clicks land on that monitor.
function sendInput(ev) {
  const node = nowSel();
  if (!node || !node.online || !state.control || !canDo('control')) return;
  send({ t: 'input', nodeId: node.id, ev });
}
function pointerNormFor(ref, evt) {
  const f = ui.frames[ref.key];
  if (!f || !f.w || !f.h) return null;
  return contentPoint(ref.img.getBoundingClientRect(), { width: f.w, height: f.h }, evt.clientX, evt.clientY);
}
function wirePaneControl(ref) {
  const view = ref.view;
  const m = ref.idx;
  // Pointer moves: send the leading move at once (no waiting for the next animation frame) and
  // coalesce the rest to one per frame, so the remote cursor starts moving with zero added delay
  // and still never floods the socket.
  const ghost = ref.cursor;
  let ghostIdle = 0;
  const placeGhost = (e, pressed) => {
    if (!ghost) return;
    const rect = view.getBoundingClientRect();
    const f = ui.frames[ref.key];
    const box = contentBox(rect, f && f.w && f.h ? { width: f.w, height: f.h } : null);
    let lx = e.clientX - rect.left, ly = e.clientY - rect.top;
    if (box) {
      // Keep the arrow on the remote picture: outside the letterbox bars there is no remote pixel.
      const cx = Math.min(box.left + box.width, Math.max(box.left, e.clientX));
      const cy = Math.min(box.top + box.height, Math.max(box.top, e.clientY));
      lx = cx - rect.left; ly = cy - rect.top;
    }
    ghost.style.transform = 'translate(' + Math.round(lx) + 'px,' + Math.round(ly) + 'px)';
    ghost.hidden = false;
    ghost.classList.remove('idle');
    ghost.classList.toggle('down', !!pressed);
    clearTimeout(ghostIdle);
    if (!pressed) ghostIdle = setTimeout(() => ghost.classList.add('idle'), 1400);
  };
  let moveRaf = 0;
  let movePt = null;
  let lastMoveAt = 0;
  const flushMove = () => {
    if (!movePt) return;
    const q = movePt;
    movePt = null;
    if (state.control) sendInput({ kind: 'move', x: q.x, y: q.y, m });
  };
  view.addEventListener('pointermove', (e) => {
    if (!state.control) return;
    placeGhost(e, ghost && ghost.classList.contains('down'));
    const p = pointerNormFor(ref, e);
    if (!p) return;
    movePt = p;
    const now = performance.now();
    if (now - lastMoveAt >= 14) {
      lastMoveAt = now;
      if (moveRaf) { cancelAnimationFrame(moveRaf); moveRaf = 0; }
      flushMove();
      return;
    }
    if (moveRaf) return;
    moveRaf = requestAnimationFrame(() => {
      moveRaf = 0;
      lastMoveAt = performance.now();
      flushMove();
    });
  });
  view.addEventListener('pointerleave', () => {
    if (!ghost) return;
    if (!ghost.classList.contains('down')) ghost.classList.add('idle');
  });
  view.addEventListener('pointerdown', (e) => {
    if (!state.control) return;
    placeGhost(e, true);
    if (moveRaf) { cancelAnimationFrame(moveRaf); moveRaf = 0; }
    movePt = null;
    view.focus();
    try { view.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    const p = pointerNormFor(ref, e);
    if (p) sendInput({ kind: 'down', x: p.x, y: p.y, button: e.button, m });
  });
  view.addEventListener('pointerup', (e) => {
    if (!state.control) return;
    if (ghost) {
      ghost.classList.remove('down');
      clearTimeout(ghostIdle);
      ghostIdle = setTimeout(() => ghost.classList.add('idle'), 1400);
    }
    const p = pointerNormFor(ref, e);
    if (p) sendInput({ kind: 'up', x: p.x, y: p.y, button: e.button, m });
  });
  view.addEventListener('contextmenu', (e) => { if (state.control) e.preventDefault(); });
  view.addEventListener('wheel', (e) => {
    if (!state.control) return;
    e.preventDefault();
    const steps = Math.max(-10, Math.min(10, Math.round(e.deltaY / -100) || (e.deltaY < 0 ? 1 : -1)));
    sendInput({ kind: 'wheel', delta: steps * 120, m });
  }, { passive: false });
  view.addEventListener('keydown', (e) => {
    if (!state.control) return;
    e.preventDefault();
    const printable = e.key.length === 1;
    const text = printable && !e.ctrlKey && !e.altKey && !e.metaKey ? e.key : undefined;
    sendInput({ kind: 'key', key: e.key, code: e.code, phase: 'down', text, m, mods: { shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey, meta: e.metaKey } });
  });
  view.addEventListener('keyup', (e) => {
    if (!state.control) return;
    e.preventDefault();
    sendInput({ kind: 'key', key: e.key, code: e.code, phase: 'up', m, mods: { shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey, meta: e.metaKey } });
  });
}

function pairNode(nodeId) {
  if (!nodeId) return;
  if (!canDo('pair')) { toast('Pairing needs operator access or higher', 'error'); return; }
  if (!send({ t: 'claim', nodeId })) { toast('Not connected to server', 'error'); return; }
}

// ---------------------------------------------------------------- Wiring
function wireEvents() {
  $('rail-list').addEventListener('click', (e) => {
    const railStop = e.target.closest('[data-hold-id]');
    if (railStop) {
      e.stopPropagation();
      const n = state.nodes.find((x) => x.id === railStop.dataset.holdId);
      if (n) holdNode(n, !n.held);
      return;
    }
    const item = e.target.closest('.node-item');
    if (!item) return;
    if (item.classList.contains('pending')) { pairNode(item.dataset.id); return; }
    dispatch({ type: 'select', id: item.dataset.id });
  });
  $('wall').addEventListener('click', (e) => {
    const tileStop = e.target.closest('[data-hold-id]');
    if (tileStop) {
      e.stopPropagation();
      const n = state.nodes.find((x) => x.id === tileStop.dataset.holdId);
      if (n) holdNode(n, !n.held);
      return;
    }
    const tile = e.target.closest('.tile');
    if (!tile) return;
    if (tile.classList.contains('pending')) { pairNode(tile.dataset.id); return; }
    dispatch({ type: 'select', id: tile.dataset.id });
  });
  $('pair-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (!canDo('pair')) { toast('Pairing needs operator access or higher', 'error'); return; }
    const input = $('pair-code');
    const code = input.value.trim().toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(code)) { toast('Enter the 6-character code from the agent terminal', 'error'); return; }
    if (!send({ t: 'claim', code })) { toast('Not connected to server', 'error'); return; }
    input.value = '';
  });
  $('btn-wall').addEventListener('click', () => dispatch({ type: 'toggle', key: 'wallOpen' }));
  $('btn-right').addEventListener('click', () => dispatch({ type: 'toggle', key: 'rightOpen' }));
  $('btn-cam').addEventListener('click', () => dispatch({ type: 'want', pane: 'cam', on: !state.want.cam }));
  $('btn-screen').addEventListener('click', () => dispatch({ type: 'want', pane: 'screen', on: !state.want.screen }));
  $('btn-stop').addEventListener('click', () => stopAllStreams());
  $('btn-split').addEventListener('click', () => dispatch({ type: 'focus', mode: 'split' }));
  $('btn-swap').addEventListener('click', () => dispatch({ type: 'swap' }));
  $('btn-fit').addEventListener('click', () => {
    for (const k of Object.keys(ui.frozen)) ui.frozen[k] = false;
    for (const ref of [camRefs(), ...screenRefs()]) {
      ref.view.classList.remove('frozen');
      ref.freezeBtn.classList.remove('on');
    }
    dispatch({ type: 'focus', mode: 'split' });
  });
  $('btn-control').addEventListener('click', () => {
    if (!canDo('control')) { toast('Your access is watch-only', 'error'); return; }
    dispatch({ type: 'toggle', key: 'control' });
    if (state.control) {
      const first = screenRefs()[0];
      if (first) first.view.focus();
      toast('Control armed: click a screen pane to drive mouse + keyboard', 'ok');
    }
  });
  $('sel-quality').addEventListener('change', (e) => dispatch({ type: 'quality', quality: e.target.value }));
  $('sel-screens').addEventListener('change', (e) => {
    const v = e.target.value;
    dispatch({ type: 'screens', screens: v === 'all' ? 'all' : [Number(v)] });
  });
  $('cam-focus').addEventListener('click', () => dispatch({ type: 'focus', mode: state.focus === 'cam' ? 'split' : 'cam' }));
  if ($('sel-cammode')) $('sel-cammode').addEventListener('change', (e) => {
    dispatch({ type: 'camMode', mode: e.target.value });
    toast('Camera mode: ' + String(e.target.value).toUpperCase() + ' — agent restarts the camera stream', 'ok');
  });
  for (const id of ['cam-mirror', 'dash-cam-mirror']) {
    const el = $(id); if (el) el.addEventListener('click', () => dispatch({ type: 'camView', patch: { mirror: !(state.camView && state.camView.mirror) } }));
  }
  for (const id of ['cam-fill', 'dash-cam-fill']) {
    const el = $(id); if (el) el.addEventListener('click', () => dispatch({ type: 'camView', patch: { fill: !(state.camView && state.camView.fill) } }));
  }
  if ($('cam-zoom')) $('cam-zoom').addEventListener('input', (e) => dispatch({ type: 'camView', patch: { zoom: Number(e.target.value) } }));
  if ($('cam-big')) $('cam-big').addEventListener('click', () => dispatch({ type: 'focus', mode: state.focus === 'cam' ? 'split' : 'cam' }));
  if ($('btn-dash')) $('btn-dash').addEventListener('click', () => toggleDash());
  if ($('dash-close')) $('dash-close').addEventListener('click', () => toggleDash(false));
  if ($('dash')) $('dash').addEventListener('click', (e) => { if (e.target === $('dash')) toggleDash(false); });
  if ($('dash-cam-focus')) $('dash-cam-focus').addEventListener('click', () => { toggleDash(false); dispatch({ type: 'focus', mode: 'cam' }); });
  if ($('dash-cam-snap')) $('dash-cam-snap').addEventListener('click', () => snapshot(CAM));
  if ($('dash-tabs')) $('dash-tabs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]');
    if (!b) return;
    ui.dashTab = b.dataset.tab || 'all';
    renderDash();
  });
  if ($('dash-search')) $('dash-search').addEventListener('input', (e) => { ui.dashSearch = e.target.value; renderDash(); });
  if ($('dash-csv')) $('dash-csv').addEventListener('click', () => {
    const rows = filterFleetRows(fleetRows(state.nodes, state.pending), { tab: ui.dashTab, query: ui.dashSearch });
    downloadBlob(new Blob([rowsToCsv(rows)], { type: 'text/csv' }), 'swift-rmm-fleet-' + stamp() + '.csv');
    toast('Exported ' + rows.length + ' host' + (rows.length === 1 ? '' : 's') + ' to CSV', 'ok');
  });
  if ($('dash-hosts')) $('dash-hosts').addEventListener('click', (e) => {
    const actBtn = e.target.closest('[data-dash-act]');
    if (actBtn) {
      e.stopPropagation();
      const id = actBtn.dataset.nodeId;
      const act = actBtn.dataset.dashAct;
      if (act === 'pair') { pairNode(id); return; }
      const node = state.nodes.find((n) => n.id === id);
      if (!node) return;
      dispatch({ type: 'select', id });
      if (act === 'watch') { toggleDash(false); return; }
      if (act === 'cmd') { toggleDash(false); if ($('shell-input')) $('shell-input').focus(); toast('Shell is ready on the right panel', 'ok'); return; }
      if (act === 'restart') { toggleDash(false); doAction('reboot'); return; }
      if (act === 'wake') { wakeNode(node); return; }
      if (act === 'hold') { holdNode(node, !node.held); return; }
      return;
    }
    const tr = e.target.closest('tr[data-node-id]');
    if (tr) dispatch({ type: 'select', id: tr.dataset.nodeId });
  });
  $('cam-freeze').addEventListener('click', () => toggleFreeze(CAM));
  $('cam-snap').addEventListener('click', () => snapshot(CAM));
  $('cam-rec-btn').addEventListener('click', () => toggleRec(CAM, camRefs()));
  $('actions').addEventListener('click', (e) => {
    const btn = e.target.closest('.act');
    if (btn) doAction(btn.dataset.cmd);
  });
  $('op-form').addEventListener('submit', (e) => { e.preventDefault(); createOperatorAccess(); });
  if ($('auto-pair')) $('auto-pair').addEventListener('change', (e) => saveAutoPair(e.target.checked));
  $('op-copy').addEventListener('click', () => copyNewToken());
  if ($('hub-check')) $('hub-check').addEventListener('click', () => saveHubUrl());
  if ($('hub-url')) $('hub-url').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveHubUrl(); } });
  $('op-done').addEventListener('click', () => { $('op-new').hidden = true; });
  $('op-list').addEventListener('click', (e) => {
    const lfBtn = e.target.closest('[data-lf-op]');
    if (lfBtn) { toggleOperatorLiveface(lfBtn.dataset.lfOp, lfBtn.dataset.lfKey); return; }
    const btn = e.target.closest('[data-revoke]');
    if (btn) revokeOperatorAccess(btn.dataset.revoke);
  });
  $('btn-update-all').addEventListener('click', () => updateAllAgents());
  $('btn-copy-install').addEventListener('click', () => copyInstallCommand());
  $('btn-copy-worker').addEventListener('click', () => copyWorkerSource());
  $('file-push').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) pushFile(f);
    e.target.value = '';
  });
  $('shell-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('shell-input');
    const command = input.value.trim();
    if (!command) return;
    input.value = '';
    runCmd('shell', { command }, { command });
  });
  $('chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('chat-input');
    const text = input.value.trim();
    const node = nowSel();
    if (!text || !node || !node.online) return;
    if (!send({ t: 'chat', nodeId: node.id, text })) { toast('Not connected', 'error'); return; }
    input.value = '';
  });
  $('notes').addEventListener('input', (e) => {
    const node = nowSel();
    if (!node) return;
    const note = e.target.value;
    safeSet(NOTES_KEY + node.id, note);
    clearTimeout(ui.noteTimer);
    ui.noteTimer = setTimeout(() => { if (node.online || preview.active) send({ t: 'meta', nodeId: node.id, note }); }, 500);
  });
  $('tags-input').addEventListener('change', (e) => {
    const node = nowSel();
    if (!node) return;
    const tags = e.target.value.split(',').map((t) => t.trim()).filter(Boolean).slice(0, 8);
    send({ t: 'meta', nodeId: node.id, tags });
  });
  $('btn-rename').addEventListener('click', async () => {
    const node = nowSel();
    if (!node) return;
    const name = await askText('Rename node ' + node.name + ':', node.name);
    if (!name || !name.trim()) return;
    send({ t: 'meta', nodeId: node.id, name: name.trim() });
  });
  $('node-search').addEventListener('input', (e) => dispatch({ type: 'search', query: e.target.value }));
  $('rail-filters').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-filter]');
    if (btn) dispatch({ type: 'filter', filter: btn.dataset.filter });
  });
  $('btn-help').addEventListener('click', () => toggleHelp());
  $('help-close').addEventListener('click', () => toggleHelp(false));
  $('btn-checks').addEventListener('click', () => toggleChecks());
  if ($('ws-rmm')) $('ws-rmm').addEventListener('click', () => { toggleChecks(false); toggleCampaigns(false); });
  if ($('ws-checks')) $('ws-checks').addEventListener('click', () => toggleChecks(true));
  if ($('ws-liveface')) $('ws-liveface').addEventListener('click', () => {
    if (!/^https?:$/.test(location.protocol)) { toast('LiveFace runs from the hub server', 'error'); return; }
    window.open(livefaceLink(location.origin, authToken), '_blank', 'noopener');
  });
  if ($('check-to-rmm')) $('check-to-rmm').addEventListener('click', () => toggleChecks(false));
  $('check-close').addEventListener('click', () => toggleChecks(false));
  $('checks').addEventListener('click', (e) => { if (e.target === $('checks')) toggleChecks(false); });
  wireChecks();
  wireCampaigns();
  $('btn-snap-both').addEventListener('click', () => snapshotBoth());
  $('btn-rec-both').addEventListener('click', () => toggleRecBoth());
  $('btn-audit-export').addEventListener('click', () => {
    downloadBlob(new Blob([JSON.stringify(ui.audit, null, 2)], { type: 'application/json' }), 'swift-rmm-audit-' + stamp() + '.json');
    toast('Audit log exported', 'ok');
  });
  $('btn-alerts').addEventListener('click', async () => {
    if (typeof Notification === 'undefined') { toast('Notifications unsupported in this browser', 'error'); return; }
    if (Notification.permission === 'granted') { toast('Desktop alerts are on', 'ok'); return; }
    const perm = await Notification.requestPermission();
    toast(perm === 'granted' ? 'Desktop alerts enabled' : 'Alerts blocked in browser settings', perm === 'granted' ? 'ok' : 'error');
  });
  $('ws-status').addEventListener('click', async () => {
    if (ui.ws && ui.ws.readyState === 1 && !ui.locked) return;
    if (!(await promptToken('Access token for this Swift RMM server:'))) return;
    const p = await probeServer();
    if (p === 'ok') { ui.locked = false; ui.retry = 0; connect(); }
    else toast('Token rejected', 'error');
  });
  window.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target && e.target.closest && e.target.closest('.viewport.control-arm')) return;
    const k = e.key.toLowerCase();
    if (k === 'w') dispatch({ type: 'toggle', key: 'wallOpen' });
    else if (k === 'p') dispatch({ type: 'toggle', key: 'rightOpen' });
    else if (k === 's') dispatch({ type: 'swap' });
    else if (k === 'f') dispatch({ type: 'focus', mode: state.focus === 'split' ? 'cam' : state.focus === 'cam' ? 'screen' : 'split' });
    else if (k === 'c') $('btn-control').click();
    else if (k === 'x') stopAllStreams();
    else if (k === 'd') toggleDash();
    else if (k === 'k') toggleChecks();
    else if (k === 'm') toggleCampaigns();
    else if (k === '?') toggleHelp();
    else if (k === '/') { e.preventDefault(); $('node-search').focus(); }
    else if (k === 'escape') {
      if (!$('dash').hidden) { toggleDash(false); return; }
      if (!$('campaigns').hidden) { toggleCampaigns(false); return; }
      if (!$('checks').hidden) { toggleChecks(false); return; }
      if (!$('help').hidden) { toggleHelp(false); return; }
      if (state.control) dispatch({ type: 'toggle', key: 'control' });
    }
  });
}

function toggleHelp(open) {
  const el = $('help');
  if (!el) return;
  el.hidden = open === undefined ? !el.hidden : !open;
}

// --------------------------------------------------------------- US check editor
const CHECK_LOG_KEY = 'swiftrmm.checks.v1';
let checkLog = (() => {
  try { const raw = JSON.parse(safeGet(CHECK_LOG_KEY) || '[]'); return Array.isArray(raw) ? raw : []; } catch { return []; }
})();
let checkSigData = '';
let checkSigInk = false;
const CHECK_LICENSE_KEY = 'swiftrmm.check.license.v1';
let checkLicense = (() => {
  const v = validateLicenseKey(safeGet(CHECK_LICENSE_KEY) || '');
  return v.ok ? v.key : '';
})();
const CHECK_PROFILES_KEY = 'swiftrmm.check.profiles.v1';
const CHECK_CAL_KEY = 'swiftrmm.check.cal.v1';
let checkProfiles = (() => {
  try {
    const raw = JSON.parse(safeGet(CHECK_PROFILES_KEY) || '[]');
    return Array.isArray(raw) ? raw.map(normalizeAccountProfile).filter((p) => p.name) : [];
  } catch { return []; }
})();
const CHECK_PROFILES_ENC_KEY = 'swiftrmm.check.profiles.enc.v1';
let checkProfilesPass = '';
let checkProfilesEncrypted = false;
let checkProfilesLocked = false;
let checkProfilesLockedCount = 0;
(() => {
  const blob = safeGet(CHECK_PROFILES_ENC_KEY) || '';
  if (!blob) return;
  checkProfilesEncrypted = true;
  if (!checkProfiles.length) checkProfilesLocked = true;
})();
let checkProfileId = '';
let checkCal = normalizeCalibration((() => {
  try { return JSON.parse(safeGet(CHECK_CAL_KEY) || '{}'); } catch { return {}; }
})());
const CHECK_BG_LIB_KEY = 'swiftrmm.check.bg.lib.v1';
const CHECK_BG_SEL_KEY = 'swiftrmm.check.bg.sel.v1';
const MAX_BG_IMAGES = 24;
let checkBgLib = (() => {
  try {
    const raw = JSON.parse(safeGet(CHECK_BG_LIB_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter((x) => x && x.id && isBackgroundImage(x.image)) : [];
  } catch { return []; }
})();
const checkBgSaved = (() => {
  try { return JSON.parse(safeGet(CHECK_BG_SEL_KEY) || '{}') || {}; } catch { return {}; }
})();
let checkBgId = CHECK_BACKGROUNDS[checkBgSaved.id] ? checkBgSaved.id : DEFAULT_BACKGROUND;
if (String(checkBgSaved.id || '').indexOf('custom:') === 0 && checkBgLib.some((x) => 'custom:' + x.id === checkBgSaved.id)) checkBgId = checkBgSaved.id;
let checkBgOpacity = normalizeBackgroundOpacity(checkBgSaved.o);
const CHECK_PAYEES_KEY = 'swiftrmm.check.payees.v1';
let checkPayees = (() => {
  try {
    const raw = JSON.parse(safeGet(CHECK_PAYEES_KEY) || '[]');
    const list = Array.isArray(raw) ? raw.map(normalizePayee).filter((p) => p.name) : [];
    return list.length ? list : payeesFromLog(checkLog);
  } catch { return payeesFromLog(checkLog); }
})();
let checkLogEditIndex = -1;
let checkRegQuery = '';

function todayIso() {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

function readCheckInput() {
  return {
    bankName: $('chk-bank').value,
    bankAddress: $('chk-bank-addr').value,
    routing: $('chk-routing').value,
    account: $('chk-account').value,
    checkNumber: $('chk-number').value,
    date: $('chk-date').value,
    amount: $('chk-amount').value,
    payee: $('chk-payee').value,
    payeeAddress: $('chk-payee-addr') ? $('chk-payee-addr').value : '',
    fractionalPrefix: $('chk-frac-prefix') ? $('chk-frac-prefix').value : '',
    voucher: Boolean($('chk-voucher') && $('chk-voucher').checked),
    memo: $('chk-memo').value,
    signature: $('chk-signer').value,
    mobileDeposit: Boolean($('chk-mobile-deposit') && $('chk-mobile-deposit').checked),
    void: Boolean($('chk-void') && $('chk-void').checked),
    nonNegotiable: Boolean($('chk-nonneg') && $('chk-nonneg').checked),
    microprint: !$('chk-microprint') || $('chk-microprint').checked,
    jointSignature: Boolean($('chk-joint') && $('chk-joint').checked),
    cosigner: $('chk-cosigner') ? $('chk-cosigner').value : '',
  };
}

function checkBgPayload() {
  const op = normalizeBackgroundOpacity(checkBgOpacity);
  if (checkBgId.indexOf('custom:') === 0) {
    const item = checkBgLib.find((x) => 'custom:' + x.id === checkBgId);
    return item ? { backgroundImage: item.image, backgroundOpacity: op } : { background: 'plain', backgroundOpacity: op };
  }
  return { background: checkBgId, backgroundOpacity: op };
}

function checkRenderOpts(design, sig) {
  return { design, signatureImage: sig, licensed: Boolean(checkLicense), ...checkBgPayload() };
}

function currentCheck() {
  const res = validateCheck(readCheckInput());
  const design = ($('chk-design') && $('chk-design').value) || DEFAULT_DESIGN;
  return { res, design, sig: checkSigInk ? checkSigData : '' };
}

function refreshLicenseState() {
  const el = $('chk-license-state');
  if (!el) return;
  if (checkLicense) {
    const kind = checkLicense.indexOf('SWCK2-') === 0 ? 'signed' : 'legacy';
    el.textContent = 'Licensed · ' + kind + ' · ' + checkLicense.slice(-4);
    el.dataset.ok = 'true';
  } else {
    el.textContent = 'Unlicensed · preview stamped';
    el.dataset.ok = 'false';
  }
}

function refreshCheck() {
  if (!$('check-paper')) return currentCheck();
  const { res, design, sig } = currentCheck();
  const paperEl = $('check-paper');
  paperEl.innerHTML = renderCheckSvg(res, checkRenderOpts(design, sig));
  paperEl.classList.toggle('ck-voucher', Boolean(res.check.voucher));
  paperEl.style.setProperty('--ck-ox', checkCal.x.toFixed(2) + 'in');
  paperEl.style.setProperty('--ck-oy', checkCal.y.toFixed(2) + 'in');
  const calHint = $('chk-cal-hint');
  if (calHint) calHint.textContent = calibrationTransform(checkCal).label + ' · print only';
  refreshLicenseState();
  const rv = validateRouting($('chk-routing').value);
  const hint = $('chk-route-hint');
  const rawRouting = $('chk-routing').value.trim();
  if (!rawRouting) {
    hint.textContent = 'ABA checksum + Federal Reserve district';
    hint.removeAttribute('data-ok');
  } else if (rv.ok) {
    hint.textContent = rv.district.name + (rv.bank ? ' · ' + rv.bank : '');
    hint.dataset.ok = 'true';
  } else {
    hint.textContent = rv.error;
    hint.dataset.ok = 'false';
  }
  if ($('chk-frac')) $('chk-frac').value = res.check.fractional || '';
  if ($('chk-warn')) $('chk-warn').textContent = res.warnings && res.warnings.length ? res.warnings.map((w) => w.message).join(' · ') : '';
  const words = $('chk-words');
  if (res.check.amountWords) { words.textContent = res.check.amountWords + ' dollars'; words.dataset.ok = 'true'; }
  else { words.textContent = 'Amount in words appears here'; words.removeAttribute('data-ok'); }
  const status = $('check-status');
  status.textContent = res.ok ? 'ready' : res.errors.length + ' field' + (res.errors.length === 1 ? '' : 's') + ' to fix';
  status.dataset.ok = String(res.ok);
  $('chk-errors').textContent = res.errors.length ? res.errors.map((e) => e.message).join(' · ') : '';
  return { res, design, sig };
}

function persistCheckLog() {
  try { safeSet(CHECK_LOG_KEY, JSON.stringify(checkLog)); } catch { /* storage blocked */ }
}

function renderCheckLog() {
  const box = $('check-log');
  if (!box) return;
  box.textContent = '';
  if (!checkLog.length) return;
  const recent = checkLog.slice(-6).reverse();
  recent.forEach((entry, idx) => {
    const row = document.createElement('div');
    row.className = 'chk-log-row';
    const label = document.createElement('span');
    label.textContent = '#' + entry.checkNumber + ' · ' + (entry.dateDisplay || entry.date) + ' · ' + entry.payee + ' · $' + entry.amountNumeric;
    const del = document.createElement('button');
    del.type = 'button'; del.title = 'Remove from log'; del.textContent = '×';
    const at = checkLog.length - 1 - idx;
    del.addEventListener('click', () => {
      checkLog.splice(at, 1);
      if (checkLogEditIndex === at) { checkLogEditIndex = -1; setEditMode(false); }
      else if (checkLogEditIndex > at) checkLogEditIndex--;
      persistCheckLog(); renderCheckLog(); renderRegister();
    });
    row.append(label, del);
    box.appendChild(row);
  });
}

function persistPayees() {
  try { safeSet(CHECK_PAYEES_KEY, JSON.stringify(checkPayees)); } catch { /* storage blocked */ }
}

function renderPayeeBook() {
  const dl = $('chk-payees');
  if (dl) {
    dl.textContent = '';
    for (const p of checkPayees) {
      const o = document.createElement('option');
      o.value = p.name;
      if (p.address) o.label = p.address;
      dl.appendChild(o);
    }
  }
  const sel = $('chk-payee-book');
  if (!sel) return;
  sel.textContent = '';
  const none = document.createElement('option');
  none.value = '';
  none.textContent = checkPayees.length ? '— Payee book (' + checkPayees.length + ') —' : '— No saved payees yet —';
  sel.appendChild(none);
  for (const p of checkPayees) {
    const o = document.createElement('option');
    o.value = p.name;
    o.textContent = p.name + (p.address ? ' · ' + p.address : '');
    sel.appendChild(o);
  }
  sel.value = '';
}

function setEditMode(on) {
  const save = $('check-save');
  if (save) save.textContent = on ? 'Update check' : 'Log check';
  const cancel = $('check-cancel-edit');
  if (cancel) cancel.hidden = !on;
}

function renderRegister() {
  const body = $('chk-reg-body');
  if (!body) return;
  body.textContent = '';
  const rows = filterCheckLog(checkLog, checkRegQuery);
  const count = $('chk-reg-count');
  if (count) count.textContent = rows.length + ' of ' + checkLog.length + ' check' + (checkLog.length === 1 ? '' : 's');
  const totals = $('chk-reg-totals');
  if (totals) { const sum = checkLogSummary(rows); totals.textContent = '$' + sum.activeTotal + ' posted · ' + sum.voided + ' void'; }
  const empty = $('chk-reg-empty');
  if (empty) empty.hidden = rows.length > 0;
  rows.slice().reverse().forEach((entry) => {
    const at = checkLog.indexOf(entry);
    const tr = document.createElement('tr');
    if (at === checkLogEditIndex) tr.className = 'editing';
    const cells = [
      '#' + (entry.checkNumber || '—'), entry.dateDisplay || entry.date || '', entry.payee || '',
      '$' + (entry.amountNumeric || '0.00'), entry.memo || '',
      entry.void ? ('VOID' + (entry.reissuedAs ? ' → #' + entry.reissuedAs : '')) : (entry.mobileDeposit ? 'Mobile' : 'Posted'),
    ];
    for (const value of cells) {
      const td = document.createElement('td');
      td.textContent = value;
      tr.appendChild(td);
    }
    const acts = document.createElement('td');
    acts.className = 'chk-reg-acts';
    const mkBtn = (label, title, fn, cls) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mini-btn' + (cls ? ' ' + cls : '');
      b.textContent = label; b.title = title;
      b.addEventListener('click', fn);
      return b;
    };
    if (!entry.void) acts.append(
      mkBtn('Void+reissue', 'Void this check and issue replacement #+1 dated today', () => {
        const r = voidAndReissueLog(checkLog, checkLog.indexOf(entry), todayIso());
        if (!r.ok) { toast(r.error, 'error'); return; }
        checkLog = r.log;
        checkLogEditIndex = -1; setEditMode(false);
        persistCheckLog(); renderCheckLog(); renderRegister();
        toast('Check #' + r.voided.checkNumber + ' voided · reissued as #' + r.replacement.checkNumber, 'ok');
      }, 'chk-reg-void')
    );
    acts.append(
      mkBtn('Edit', 'Load into the form to edit', () => {
        if (at < 0) return;
        checkLogEditIndex = at;
        applyCheckPayload(entry);
        setEditMode(true);
        refreshCheck(); renderRegister(); renderCheckLog();
        toast('Editing check #' + entry.checkNumber + ' — Update to save', 'ok');
      }),
      mkBtn('PDF', 'Download this check as PDF', async () => {
        const res = validateCheck(entry);
        if (!res.ok) { toast('Cannot render #' + entry.checkNumber + ': ' + res.errors[0].message, 'error'); return; }
        const jpeg = await sigToJpeg(checkSigInk ? checkSigData : '');
        const pdf = renderCheckPdf(res, { design: $('chk-design').value || DEFAULT_DESIGN, signatureJpeg: jpeg, licensed: Boolean(checkLicense), ...checkBgPayload() });
        downloadBlob(latin1Blob(pdf, 'application/pdf'), 'check-' + (entry.checkNumber || 'draft') + '.pdf');
        toast('Check #' + entry.checkNumber + ' PDF downloaded', 'ok');
      }),
      mkBtn('×', 'Delete from register', () => {
        if (at < 0) return;
        checkLog.splice(at, 1);
        if (checkLogEditIndex === at) { checkLogEditIndex = -1; setEditMode(false); }
        else if (checkLogEditIndex > at) checkLogEditIndex--;
        persistCheckLog(); renderCheckLog(); renderRegister();
        toast('Check removed from register', 'ok');
      }, 'chk-reg-del')
    );
    tr.appendChild(acts);
    body.appendChild(tr);
  });
}

function batchChecksFromForm() {
  const count = normalizeBatchCount($('chk-batch-count') ? $('chk-batch-count').value : 3);
  const inputs = batchCheckInputs(readCheckInput(), count);
  return inputs.map((raw) => {
    const res = validateCheck(raw);
    if (res.check) res.check.voucher = false; // 3-up sheets print the check body only
    return res;
  });
}

function drawCheckPng(res, design, sig) {
  return new Promise((resolve, reject) => {
    const svg = renderCheckSvg(res, checkRenderOpts(design, sig));
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 2400; canvas.height = 1100;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(url);
        canvas.toBlob((png) => png ? resolve(png) : reject(new Error('toBlob failed')), 'image/png');
      } catch (err) { URL.revokeObjectURL(url); reject(err); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('SVG image failed to load')); };
    img.src = url;
  });
}

function persistProfiles() {
  if (checkProfilesPass) {
    const pass = checkProfilesPass;
    encryptProfiles(checkProfiles, pass).then((r) => {
      if (!r.ok) { toast(r.error, 'error'); refreshProfileLockState(); return; }
      safeSet(CHECK_PROFILES_ENC_KEY, r.blob);
      safeRemove(CHECK_PROFILES_KEY);
      checkProfilesEncrypted = true;
      refreshProfileLockState();
    });
    return;
  }
  try { safeSet(CHECK_PROFILES_KEY, JSON.stringify(checkProfiles)); } catch { /* storage blocked */ }
}

function refreshProfileLockState() {
  const el = $('chk-profile-lock-state');
  if (!el) return;
  if (checkProfilesLocked) el.textContent = '🔒 Encrypted' + (checkProfilesLockedCount ? ' · ' + checkProfilesLockedCount + ' account' + (checkProfilesLockedCount === 1 ? '' : 's') : '') + ' — enter passphrase + Unlock';
  else if (checkProfilesEncrypted) el.textContent = 'Unlocked · encrypted in browser';
  else el.textContent = 'Not encrypted';
}

function renderProfileSelect() {
  const sel = $('chk-profile');
  if (!sel) return;
  sel.textContent = '';
  const none = document.createElement('option');
  none.value = '';
  if (checkProfilesLocked) {
    none.textContent = '🔒 Locked — enter passphrase + Unlock';
    sel.appendChild(none);
    sel.value = '';
    refreshProfileLockState();
    return;
  }
  none.textContent = '— Unsaved (current fields) —';
  sel.appendChild(none);
  for (const p of checkProfiles) {
    const opt = document.createElement('option');
    opt.value = p.id; opt.textContent = p.name;
    sel.appendChild(opt);
  }
  sel.value = checkProfiles.some((p) => p.id === checkProfileId) ? checkProfileId : '';
  refreshProfileLockState();
}

function placeSignatureData(dataUrl, done) {
  const pad = $('chk-sig-pad');
  const ctx = pad && pad.getContext ? pad.getContext('2d') : null;
  if (!ctx) { if (done) done(false); return; }
  const img = new Image();
  img.onload = () => {
    if (!img.width || !img.height) { if (done) done(false); return; }
    ctx.clearRect(0, 0, pad.width, pad.height);
    const m = 12;
    const s = Math.min((pad.width - m * 2) / img.width, (pad.height - m * 2) / img.height);
    const w = img.width * s, h = img.height * s;
    ctx.drawImage(img, (pad.width - w) / 2, (pad.height - h) / 2, w, h);
    checkSigInk = true; checkSigData = pad.toDataURL('image/png');
    if (done) done(true);
  };
  img.onerror = () => { if (done) done(false); };
  img.src = dataUrl;
}

function profileFromForm(nextCheckNumber) {
  const ip = readCheckInput();
  return {
    id: checkProfileId || undefined,
    name: $('chk-profile-name') ? $('chk-profile-name').value.trim() : '',
    bankName: ip.bankName, bankAddress: ip.bankAddress, routing: ip.routing, account: ip.account,
    design: $('chk-design') ? $('chk-design').value : DEFAULT_DESIGN,
    background: checkBgId, backgroundOpacity: checkBgOpacity, signature: ip.signature,
    signatureImage: checkSigInk ? checkSigData : '',
    mobileDeposit: ip.mobileDeposit,
    nextCheckNumber,
  };
}

function applyProfile(id) {
  const p = checkProfiles.find((x) => x.id === id);
  if (!p) { checkProfileId = ''; return; }
  checkProfileId = p.id;
  $('chk-profile-name').value = p.name;
  $('chk-bank').value = p.bankName;
  $('chk-bank-addr').value = p.bankAddress;
  $('chk-routing').value = p.routing;
  $('chk-account').value = p.account;
  $('chk-design').value = p.design;
  $('chk-signer').value = p.signature;
  if ($('chk-mobile-deposit')) $('chk-mobile-deposit').checked = p.mobileDeposit;
  if (p.nextCheckNumber) $('chk-number').value = p.nextCheckNumber;
  const pad = $('chk-sig-pad');
  const ctx = pad && pad.getContext ? pad.getContext('2d') : null;
  if (ctx) ctx.clearRect(0, 0, pad.width, pad.height);
  checkSigInk = false; checkSigData = '';
  if (p.signatureImage) placeSignatureData(p.signatureImage, (ok) => { if (ok) refreshCheck(); });
  const pbg = p.background;
  checkBgId = CHECK_BACKGROUNDS[pbg] || (String(pbg || '').indexOf('custom:') === 0 && checkBgLib.some((x) => 'custom:' + x.id === pbg)) ? pbg : DEFAULT_BACKGROUND;
  checkBgOpacity = normalizeBackgroundOpacity(p.backgroundOpacity);
  if ($('chk-bg-opacity')) $('chk-bg-opacity').value = String(Math.round(checkBgOpacity * 100));
  if ($('chk-bg-op-val')) $('chk-bg-op-val').textContent = Math.round(checkBgOpacity * 100) + '%';
  renderBgGallery();
  refreshCheck();
}

function sigToJpeg(dataUrl) {
  return new Promise((resolve) => {
    if (!dataUrl) { resolve(''); return; }
    const img = new Image();
    img.onload = () => {
      try {
        const cv = document.createElement('canvas');
        cv.width = img.width || 1; cv.height = img.height || 1;
        const cx = cv.getContext('2d');
        cx.fillStyle = '#fff'; cx.fillRect(0, 0, cv.width, cv.height);
        cx.drawImage(img, 0, 0);
        resolve(cv.toDataURL('image/jpeg', 0.9).split(',')[1] || '');
      } catch { resolve(''); }
    };
    img.onerror = () => resolve('');
    img.src = dataUrl;
  });
}

function latin1Blob(str, type) {
  const bytes = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) bytes[i] = str.charCodeAt(i) & 255;
  return new Blob([bytes], { type });
}

function applyCheckPayload(p) {
  const set = (id, v) => { if ($(id)) $(id).value = v == null ? '' : String(v); };
  const chk = (id, v) => { if ($(id)) $(id).checked = Boolean(v); };
  set('chk-bank', p.bankName); set('chk-bank-addr', p.bankAddress);
  set('chk-routing', p.routing); set('chk-account', p.account);
  set('chk-number', p.checkNumber); set('chk-date', p.date);
  set('chk-amount', p.amount); set('chk-payee', p.payee);
  set('chk-payee-addr', p.payeeAddress); set('chk-memo', p.memo);
  set('chk-signer', p.signature); set('chk-cosigner', p.cosigner);
  set('chk-frac-prefix', p.fractionalPrefix);
  chk('chk-mobile-deposit', p.mobileDeposit); chk('chk-void', p.void);
  chk('chk-nonneg', p.nonNegotiable); chk('chk-microprint', p.microprint !== false);
  chk('chk-joint', p.jointSignature); chk('chk-voucher', p.voucher);
}

// Background library: built-in paper patterns + imported images (base64 data URLs in localStorage).
function persistBgLib() {
  try { safeSet(CHECK_BG_LIB_KEY, JSON.stringify(checkBgLib)); return true; } catch { return false; }
}
function persistBgSel() {
  safeSet(CHECK_BG_SEL_KEY, JSON.stringify({ id: checkBgId, o: checkBgOpacity }));
}
function importBgFile(file) {
  return new Promise((resolve) => {
    if (!file || !/^image\/(png|jpeg|webp)$/.test(file.type || '')) { resolve(''); return; }
    if (file.size > 8 * 1024 * 1024) { resolve(''); return; }
    const reader = new FileReader();
    reader.onload = () => { const url = String(reader.result || ''); resolve(isBackgroundImage(url) ? url : ''); };
    reader.onerror = () => resolve('');
    reader.readAsDataURL(file);
  });
}
function renderBgGallery() {
  const grid = $('chk-bg-grid');
  if (!grid) return;
  grid.textContent = '';
  const addTile = (id, label, image) => {
    const tile = document.createElement('div');
    tile.className = 'chk-bg-tile' + (checkBgId === id ? ' sel' : '');
    const pick = document.createElement('button');
    pick.type = 'button'; pick.className = 'chk-bg-pick'; pick.dataset.bg = id;
    pick.title = label; pick.setAttribute('aria-label', 'Use background: ' + label);
    if (image) {
      const img = document.createElement('img'); img.src = image; img.alt = ''; pick.appendChild(img);
    } else {
      const sw = document.createElement('span'); sw.className = 'chk-bg-swatch'; sw.innerHTML = renderBackgroundSvg(id, 1); pick.appendChild(sw);
    }
    const name = document.createElement('span'); name.className = 'chk-bg-name'; name.textContent = label;
    tile.append(pick, name);
    if (id.indexOf('custom:') === 0) {
      const del = document.createElement('button');
      del.type = 'button'; del.className = 'chk-bg-del'; del.dataset.del = id.slice('custom:'.length);
      del.title = 'Remove ' + label; del.setAttribute('aria-label', 'Remove ' + label); del.textContent = '×';
      tile.appendChild(del);
    }
    grid.appendChild(tile);
  };
  const head = (text) => { const h = document.createElement('div'); h.className = 'chk-bg-head'; h.textContent = text; grid.appendChild(h); };
  for (const [cat, title] of Object.entries(CHECK_BACKGROUND_CATS)) {
    const items = Object.entries(CHECK_BACKGROUNDS).filter(([, def]) => (def.cat || 'classic') === cat);
    if (!items.length) continue;
    head(title);
    for (const [id, def] of items) addTile(id, def.label || id, '');
  }
  if (checkBgLib.length) {
    head('Imported');
    for (const item of checkBgLib) addTile('custom:' + item.id, item.name || 'Custom', item.image);
  }
}

function wireChecks() {
  const designSel = $('chk-design');
  if (!designSel || designSel.dataset.wired) { if (designSel) refreshCheck(); return; }
  designSel.dataset.wired = '1';
  for (const [id, d] of Object.entries(CHECK_DESIGNS)) {
    const opt = document.createElement('option');
    opt.value = id; opt.textContent = d.label;
    designSel.appendChild(opt);
  }
  designSel.value = DEFAULT_DESIGN;
  const bgGrid = $('chk-bg-grid');
  if (bgGrid) {
    bgGrid.addEventListener('click', (e) => {
      const t = e.target && e.target.closest ? e.target.closest('[data-bg],[data-del]') : null;
      if (!t) return;
      if (t.dataset.del) {
        checkBgLib = checkBgLib.filter((y) => y.id !== t.dataset.del);
        persistBgLib();
        if (checkBgId === 'custom:' + t.dataset.del) checkBgId = DEFAULT_BACKGROUND;
        persistBgSel(); renderBgGallery(); refreshCheck();
        return;
      }
      const id = t.dataset.bg;
      if (id.indexOf('custom:') === 0 && !checkBgLib.some((y) => 'custom:' + y.id === id)) return;
      checkBgId = id;
      persistBgSel(); renderBgGallery(); refreshCheck();
    });
    renderBgGallery();
  }
  for (const btn of Array.from(document.querySelectorAll('[data-bg-preset]'))) {
    btn.addEventListener('click', () => {
      const st = checkPresetStyle(btn.dataset.bgPreset);
      if (designSel) designSel.value = st.design;
      checkBgId = st.background;
      checkBgOpacity = st.backgroundOpacity;
      if ($('chk-bg-opacity')) $('chk-bg-opacity').value = String(Math.round(checkBgOpacity * 100));
      if ($('chk-bg-op-val')) $('chk-bg-op-val').textContent = Math.round(checkBgOpacity * 100) + '%';
      persistBgSel(); renderBgGallery(); refreshCheck();
      const label = (CHECK_PRESETS[btn.dataset.bgPreset] && CHECK_PRESETS[btn.dataset.bgPreset].label) || btn.textContent || 'Preset';
      toast(label + ' applied', 'ok');
    });
  }
  const bgRange = $('chk-bg-opacity');
  const bgVal = $('chk-bg-op-val');
  if (bgRange) {
    bgRange.value = String(Math.round(checkBgOpacity * 100));
    if (bgVal) bgVal.textContent = bgRange.value + '%';
    bgRange.addEventListener('input', () => {
      checkBgOpacity = normalizeBackgroundOpacity(Number(bgRange.value) / 100);
      if (bgVal) bgVal.textContent = Math.round(checkBgOpacity * 100) + '%';
      persistBgSel(); refreshCheck();
    });
  }
  const bgFile = $('chk-bg-file');
  if (bgFile) {
    bgFile.addEventListener('change', async () => {
      let added = 0, skipped = 0, full = false;
      for (const f of Array.from(bgFile.files || [])) {
        if (checkBgLib.length >= MAX_BG_IMAGES) { full = true; break; }
        const image = await importBgFile(f);
        if (!image) { skipped++; continue; }
        const item = { id: 'b' + Date.now().toString(36) + added, name: String(f.name || 'Background').replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9 _-]/g, '').slice(0, 24) || 'Background', image };
        checkBgLib.push(item);
        if (!persistBgLib()) { checkBgLib.pop(); full = true; break; }
        checkBgId = 'custom:' + item.id;
        added++;
      }
      bgFile.value = '';
      persistBgSel(); renderBgGallery(); refreshCheck();
      if (added) toast(added + ' background' + (added === 1 ? '' : 's') + ' imported', 'ok');
      if (full) toast('Limit ' + MAX_BG_IMAGES + ' images or browser storage full', 'error');
      else if (skipped) toast(skipped + ' skipped (PNG, JPG or WebP under 8 MB)', 'error');
    });
  }
  const dl = $('chk-banks');
  if (dl) {
    for (const b of BANK_ROUTING) {
      const opt = document.createElement('option');
      opt.value = b.bank;
      opt.label = b.routing + ' — ' + b.city;
      dl.appendChild(opt);
    }
  }
  if (!$('chk-date').value) $('chk-date').value = todayIso();
  if (!$('chk-number').value) $('chk-number').value = '1001';

  $('check-form').addEventListener('input', (e) => {
    if (e.target && e.target.id === 'chk-bank') {
      const preset = BANK_ROUTING.find((b) => b.bank === e.target.value.trim());
      if (preset && !$('chk-routing').value.trim()) $('chk-routing').value = preset.routing;
      if (preset && !$('chk-bank-addr').value.trim()) $('chk-bank-addr').value = preset.city;
    }
    if (e.target && e.target.id === 'chk-payee') {
      const hit = findPayee(checkPayees, e.target.value);
      const addr = $('chk-payee-addr');
      if (hit && hit.address && addr && !addr.value.trim()) addr.value = hit.address;
    }
    refreshCheck();
  });
  designSel.addEventListener('change', refreshCheck);

  // Signature pad
  const pad = $('chk-sig-pad');
  const ctx = pad && pad.getContext ? pad.getContext('2d') : null;
  let drawing = false;
  function padPoint(e) {
    const r = pad.getBoundingClientRect();
    return { x: (e.clientX - r.left) * (pad.width / r.width), y: (e.clientY - r.top) * (pad.height / r.height) };
  }
  function padBegin(e) {
    if (!ctx) return;
    drawing = true;
    if (pad.setPointerCapture) { try { pad.setPointerCapture(e.pointerId); } catch { /* ignore */ } }
    const p = padPoint(e);
    ctx.strokeStyle = '#1b2330'; ctx.lineWidth = 3.4; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.beginPath(); ctx.moveTo(p.x, p.y);
    e.preventDefault();
  }
  function padMove(e) {
    if (!drawing || !ctx) return;
    const p = padPoint(e);
    ctx.lineTo(p.x, p.y); ctx.stroke();
    checkSigInk = true; checkSigData = pad.toDataURL('image/png');
    e.preventDefault();
  }
  function padEnd() {
    if (!drawing) return;
    drawing = false;
    if (checkSigInk) refreshCheck();
  }
  if (pad) {
    pad.addEventListener('pointerdown', padBegin);
    pad.addEventListener('pointermove', padMove);
    pad.addEventListener('pointerup', padEnd);
    pad.addEventListener('pointercancel', padEnd);
    pad.addEventListener('pointerleave', padEnd);
  }
  $('chk-sig-clear').addEventListener('click', () => {
    if (ctx) ctx.clearRect(0, 0, pad.width, pad.height);
    checkSigInk = false; checkSigData = '';
    const file = $('chk-sig-file');
    if (file) file.value = '';
    refreshCheck();
  });
  const sigFile = $('chk-sig-file');
  if (sigFile) {
    sigFile.addEventListener('change', () => {
      const f = sigFile.files && sigFile.files[0];
      if (!f) return;
      if (!/^image\/(png|jpeg|webp)$/.test(f.type)) { toast('Signature must be a PNG, JPG or WebP image', 'error'); sigFile.value = ''; return; }
      if (f.size > 2 * 1024 * 1024) { toast('Signature image must be 2 MB or less', 'error'); sigFile.value = ''; return; }
      const reader = new FileReader();
      reader.onload = () => {
        placeSignatureData(String(reader.result), (ok) => {
          if (ok) { refreshCheck(); toast('Signature image uploaded', 'ok'); }
          else { toast('Could not read that image', 'error'); sigFile.value = ''; }
        });
      };
      reader.onerror = () => { toast('Could not read that file', 'error'); sigFile.value = ''; };
      reader.readAsDataURL(f);
    });
  }
  const mobile = $('chk-mobile-deposit');
  if (mobile) mobile.addEventListener('change', refreshCheck);

  for (const id of ['chk-void', 'chk-nonneg', 'chk-microprint', 'chk-joint']) {
    const el = $(id);
    if (el) el.addEventListener('change', refreshCheck);
  }

  // Saved accounts
  const profSel = $('chk-profile');
  if (profSel) profSel.addEventListener('change', () => applyProfile(profSel.value));
  const profSave = $('chk-profile-save');
  if (profSave) profSave.addEventListener('click', () => {
    if (checkProfilesLocked) { toast('Unlock saved accounts first', 'error'); return; }
    const name = $('chk-profile-name').value.trim();
    if (!name) { toast('Name the account first', 'error'); $('chk-profile-name').focus(); return; }
    const profile = profileFromForm($('chk-number').value);
    const normalized = normalizeAccountProfile(profile);
    const next = upsertAccountProfile(checkProfiles, profile);
    if (next.length === checkProfiles.length && !checkProfiles.some((x) => x.id === normalized.id)) {
      toast('Account limit reached (' + MAX_SAVED_ACCOUNTS + ') — delete one first', 'error');
      return;
    }
    checkProfiles = next;
    checkProfileId = normalized.id;
    persistProfiles();
    renderProfileSelect();
    toast('Saved account "' + normalized.name + '"', 'ok');
  });
  const profDel = $('chk-profile-delete');
  if (profDel) profDel.addEventListener('click', () => {
    if (checkProfilesLocked) { toast('Unlock saved accounts first', 'error'); return; }
    if (!checkProfileId) { toast('Pick a saved account to delete', 'error'); return; }
    checkProfiles = removeAccountProfile(checkProfiles, checkProfileId);
    checkProfileId = '';
    $('chk-profile-name').value = '';
    persistProfiles();
    renderProfileSelect();
    toast('Saved account deleted', 'ok');
  });
  const profExp = $('chk-profile-export');
  if (profExp) profExp.addEventListener('click', () => {
    if (checkProfilesLocked) { toast('Unlock saved accounts first', 'error'); return; }
    if (!checkProfiles.length) { toast('No saved accounts to export', 'error'); return; }
    downloadBlob(new Blob([exportProfilesJson(checkProfiles)], { type: 'application/json' }), 'swift-rmm-check-accounts-' + stamp() + '.json');
    toast('Exported ' + checkProfiles.length + ' saved account' + (checkProfiles.length === 1 ? '' : 's'), 'ok');
  });
  const profImpBtn = $('chk-profile-import');
  const profImpFile = $('chk-profile-import-file');
  if (profImpBtn && profImpFile) {
    profImpBtn.addEventListener('click', () => { if (checkProfilesLocked) { toast('Unlock saved accounts first', 'error'); return; } profImpFile.value = ''; profImpFile.click(); });
    profImpFile.addEventListener('change', () => {
      const f = profImpFile.files && profImpFile.files[0];
      if (!f) return;
      if (f.size > 2 * 1024 * 1024) { toast('Backup file must be 2 MB or less', 'error'); return; }
      const reader = new FileReader();
      reader.onload = () => {
        const r = importProfilesJson(String(reader.result), checkProfiles);
        if (!r.ok) { toast(r.error, 'error'); return; }
        checkProfiles = r.profiles;
        persistProfiles();
        renderProfileSelect();
        toast('Imported ' + r.added + ' new, ' + r.updated + ' updated' + (r.skipped ? ', ' + r.skipped + ' skipped' : ''), 'ok');
      };
      reader.onerror = () => toast('Could not read that file', 'error');
      reader.readAsText(f);
    });
  }
  const profLock = $('chk-profile-lock');
  if (profLock) profLock.addEventListener('click', async () => {
    if (checkProfilesLocked) { toast('Already locked — Unlock first to change the passphrase', 'error'); return; }
    const passInput = $('chk-profile-pass');
    const pass = passInput ? passInput.value : '';
    if (pass.length < MIN_PASSPHRASE) { toast('Passphrase must be at least ' + MIN_PASSPHRASE + ' characters', 'error'); return; }
    if (!checkProfiles.length) { toast('No saved accounts to encrypt', 'error'); return; }
    const count = checkProfiles.length;
    const r = await encryptProfiles(checkProfiles, pass);
    if (!r.ok) { toast(r.error, 'error'); return; }
    safeSet(CHECK_PROFILES_ENC_KEY, r.blob);
    safeRemove(CHECK_PROFILES_KEY);
    checkProfilesPass = '';
    checkProfiles = [];
    checkProfileId = '';
    checkProfilesEncrypted = true;
    checkProfilesLocked = true;
    checkProfilesLockedCount = count;
    if (passInput) passInput.value = '';
    renderProfileSelect(); refreshProfileLockState();
    toast('Saved accounts locked & encrypted (' + count + ' account' + (count === 1 ? '' : 's') + ')', 'ok');
  });
  const profUnlock = $('chk-profile-unlock');
  if (profUnlock) profUnlock.addEventListener('click', async () => {
    const passInput = $('chk-profile-pass');
    const pass = passInput ? passInput.value : '';
    const blob = safeGet(CHECK_PROFILES_ENC_KEY) || '';
    if (!blob) { toast('No encrypted accounts stored — use Lock & encrypt first', 'error'); return; }
    if (!checkProfilesLocked && checkProfiles.length) { toast('Saved accounts are already unlocked', 'ok'); return; }
    const r = await decryptProfiles(blob, pass);
    if (!r.ok) { toast(r.error, 'error'); return; }
    checkProfiles = r.profiles;
    checkProfilesPass = pass;
    checkProfilesLocked = false;
    checkProfilesEncrypted = true;
    checkProfilesLockedCount = 0;
    if (passInput) passInput.value = '';
    renderProfileSelect(); refreshProfileLockState();
    toast('Unlocked ' + r.profiles.length + ' saved account' + (r.profiles.length === 1 ? '' : 's'), 'ok');
  });
  renderProfileSelect();

  // Payee book: select fills payee + address; typing a known payee fills a blank address.
  renderPayeeBook();
  const payeeBook = $('chk-payee-book');
  if (payeeBook) payeeBook.addEventListener('change', () => {
    const p = findPayee(checkPayees, payeeBook.value);
    if (!p) return;
    if ($('chk-payee')) $('chk-payee').value = p.name;
    if ($('chk-payee-addr')) $('chk-payee-addr').value = p.address;
    payeeBook.value = '';
    refreshCheck();
  });

  // Editable check register
  const regPanel = $('chk-register');
  const toggleRegister = (open) => {
    if (!regPanel) return;
    regPanel.hidden = open === undefined ? !regPanel.hidden : !open;
    if (!regPanel.hidden) renderRegister();
  };
  if ($('check-register')) $('check-register').addEventListener('click', () => toggleRegister());
  if ($('chk-reg-close')) $('chk-reg-close').addEventListener('click', () => toggleRegister(false));
  if ($('chk-reg-search')) $('chk-reg-search').addEventListener('input', (e) => { checkRegQuery = e.target.value; renderRegister(); });
  const regRowsShown = () => filterCheckLog(checkLog, checkRegQuery);
  if ($('chk-reg-qif')) $('chk-reg-qif').addEventListener('click', () => {
    const rows = regRowsShown().filter((r) => !(r && r.void));
    if (!rows.length) { toast('No posted checks to export', 'error'); return; }
    downloadBlob(new Blob([checksToQif(rows)], { type: 'application/x-qif;charset=utf-8' }), 'checks-' + stamp() + '.qif');
    toast('QIF exported (' + rows.length + ' check' + (rows.length === 1 ? '' : 's') + ')', 'ok');
  });
  if ($('chk-reg-ledger')) $('chk-reg-ledger').addEventListener('click', () => {
    const rows = regRowsShown().filter((r) => !(r && r.void));
    if (!rows.length) { toast('No posted checks to export', 'error'); return; }
    downloadBlob(new Blob([checksToLedgerCsv(rows)], { type: 'text/csv;charset=utf-8' }), 'checks-ledger-' + stamp() + '.csv');
    toast('Ledger CSV exported (' + rows.length + ' check' + (rows.length === 1 ? '' : 's') + ')', 'ok');
  });
  if ($('check-cancel-edit')) $('check-cancel-edit').addEventListener('click', () => {
    checkLogEditIndex = -1;
    setEditMode(false);
    renderRegister();
    toast('Edit cancelled', 'ok');
  });

  // Batch 3-up sheet (print + PDF)
  const batchSummary = (n) => n + ' check' + (n === 1 ? '' : 's') + ' · ' + Math.ceil(n / BATCH_PER_PAGE) + ' letter page' + (Math.ceil(n / BATCH_PER_PAGE) === 1 ? '' : 's');
  const batchPrint = $('check-batch-print');
  if (batchPrint) batchPrint.addEventListener('click', () => {
    const results = batchChecksFromForm();
    const bad = results.find((r) => !r.ok);
    if (bad) { toast('Fix ' + bad.errors[0].message + ' before printing the batch', 'error'); return; }
    const { design, sig } = currentCheck();
    const view = $('chk-batch-view');
    if (view) view.innerHTML = renderBatchSheetHtml(results, checkRenderOpts(design, sig));
    const el = $('checks');
    el.classList.remove('ck-print-grid');
    el.classList.add('ck-print-batch');
    const clear = () => el.classList.remove('ck-print-batch');
    window.addEventListener('afterprint', clear, { once: true });
    window.print();
    setTimeout(clear, 1500);
    toast(batchSummary(results.length), 'ok');
  });
  const batchPdf = $('check-batch-pdf');
  if (batchPdf) batchPdf.addEventListener('click', async () => {
    const results = batchChecksFromForm();
    const bad = results.find((r) => !r.ok);
    if (bad) { toast('Fix ' + bad.errors[0].message + ' before downloading the batch', 'error'); return; }
    const { design, sig } = currentCheck();
    const jpeg = await sigToJpeg(sig);
    const pdf = renderBatchPdf(results, { design, signatureJpeg: jpeg, licensed: Boolean(checkLicense), ...checkBgPayload() });
    downloadBlob(latin1Blob(pdf, 'application/pdf'), 'checks-batch-' + (results[0].check.checkNumber || 'draft') + '.pdf');
    toast(batchSummary(results.length) + ' PDF downloaded', 'ok');
  });
  renderRegister();

  // Print calibration
  const calX = $('chk-cal-x');
  const calY = $('chk-cal-y');
  const syncCal = () => {
    checkCal = normalizeCalibration({ x: calX ? calX.value : 0, y: calY ? calY.value : 0 });
    if (calX) calX.value = String(checkCal.x);
    if (calY) calY.value = String(checkCal.y);
    try { safeSet(CHECK_CAL_KEY, JSON.stringify(checkCal)); } catch { /* storage blocked */ }
    const gv = $('chk-grid-view');
    if (gv) gv.innerHTML = renderCalibrationGridSvg(checkCal);
    refreshCheck();
  };
  if (calX) { calX.value = String(checkCal.x); calX.addEventListener('change', syncCal); }
  if (calY) { calY.value = String(checkCal.y); calY.addEventListener('change', syncCal); }
  const gridView = $('chk-grid-view');
  if (gridView) gridView.innerHTML = renderCalibrationGridSvg(checkCal);
  const gridBtn = $('chk-cal-grid');
  if (gridBtn) gridBtn.addEventListener('click', () => {
    const el = $('checks');
    el.classList.add('ck-print-grid');
    const clear = () => el.classList.remove('ck-print-grid');
    window.addEventListener('afterprint', clear, { once: true });
    window.print();
    setTimeout(clear, 1500);
    toast('Test grid in print — measure the red outline and crosshair', 'ok');
  });

  const licInput = $('chk-license-key');
  const applyLicense = () => {
    const v = validateLicenseKey(licInput ? licInput.value : '');
    if (!v.ok) {
      toast(v.error, 'error');
      refreshLicenseState();
      return;
    }
    checkLicense = v.key;
    safeSet(CHECK_LICENSE_KEY, v.key);
    if (licInput) licInput.value = v.key;
    refreshCheck();
    toast('License activated', 'ok');
  };
  if (licInput) {
    if (checkLicense) licInput.value = checkLicense;
    licInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyLicense(); } });
  }
  $('chk-license-apply').addEventListener('click', applyLicense);

  $('check-save').addEventListener('click', () => {
    const { res } = refreshCheck();
    if (!res.ok) { toast('Fix ' + res.errors.length + ' field' + (res.errors.length === 1 ? '' : 's') + ' first: ' + res.errors[0].message, 'error'); return; }
    const editing = checkLogEditIndex >= 0 && checkLogEditIndex < checkLog.length;
    if (editing) {
      checkLog[checkLogEditIndex] = Object.assign({}, res.check);
    } else {
      checkLog.push(Object.assign({}, res.check));
      if (checkLog.length > 200) checkLog = checkLog.slice(-200);
    }
    persistCheckLog(); renderCheckLog(); renderRegister();
    checkPayees = upsertPayee(checkPayees, { name: res.check.payee, address: res.check.payeeAddress });
    persistPayees(); renderPayeeBook();
    if (editing) {
      checkLogEditIndex = -1;
      setEditMode(false);
      refreshCheck();
      renderRegister();
      toast('Check #' + res.check.checkNumber + ' updated · $' + res.check.amountNumeric, 'ok');
      return;
    }
    const next = parseInt(res.check.checkNumber, 10);
    if (Number.isFinite(next)) $('chk-number').value = String(next + 1).padStart(res.check.checkNumber.length, '0');
    if (checkProfileId) {
      checkProfiles = upsertAccountProfile(checkProfiles, profileFromForm($('chk-number').value));
      persistProfiles();
      renderProfileSelect();
    }
    refreshCheck();
    toast('Check #' + res.check.checkNumber + ' logged · $' + res.check.amountNumeric, 'ok');
  });
  $('check-print').addEventListener('click', () => {
    const el = $('checks');
    if (el) el.classList.remove('ck-print-grid');
    refreshCheck();
    window.print();
  });
  $('check-svg').addEventListener('click', () => {
    const { res, design, sig } = refreshCheck();
    const svg = renderCheckSvg(res, checkRenderOpts(design, sig));
    downloadBlob(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }), 'check-' + (res.check.checkNumber || 'draft') + '.svg');
    toast('Check SVG downloaded', 'ok');
  });
  $('check-pdf').addEventListener('click', async () => {
    const { res, design, sig } = refreshCheck();
    if (!res.ok) { toast('Fix ' + res.errors.length + ' field' + (res.errors.length === 1 ? '' : 's') + ' before download', 'error'); return; }
    const jpeg = await sigToJpeg(sig);
    const pdf = renderCheckPdf(res, { design, signatureJpeg: jpeg, licensed: Boolean(checkLicense), ...checkBgPayload() });
    downloadBlob(latin1Blob(pdf, 'application/pdf'), 'check-' + (res.check.checkNumber || 'draft') + '.pdf');
    toast('Check PDF downloaded', 'ok');
  });
  $('check-dup').addEventListener('click', () => {
    const last = checkLog[checkLog.length - 1];
    if (!last) { toast('Log a check first — then duplicate it', 'error'); return; }
    applyCheckPayload(duplicateCheckPayload(last, todayIso()));
    refreshCheck();
    toast('Copied check #' + last.checkNumber + ' as a new check', 'ok');
  });
  $('check-png').addEventListener('click', async () => {
    const { res, design, sig } = refreshCheck();
    if (!res.ok) { toast('Fix ' + res.errors.length + ' field' + (res.errors.length === 1 ? '' : 's') + ' before download', 'error'); return; }
    try {
      const png = await drawCheckPng(res, design, sig);
      downloadBlob(png, 'check-' + (res.check.checkNumber || 'draft') + '.png');
      toast('Check PNG downloaded', 'ok');
    } catch { toast('PNG export failed — use Download SVG', 'error'); }
  });
  $('check-micr').addEventListener('click', async () => {
    const { res } = refreshCheck();
    if (!res.check.micr) { toast('MICR needs a valid routing, account and check number', 'error'); return; }
    try { await navigator.clipboard.writeText(res.check.micr); toast('MICR line copied', 'ok'); }
    catch { $('chk-errors').textContent = res.check.micr; toast('Copy blocked — MICR shown under the form', 'error'); }
  });
  $('check-csv').addEventListener('click', () => {
    const { res } = refreshCheck();
    const rows = checkLog.length ? checkLog : (res.ok ? [res.check] : []);
    if (!rows.length) { toast('Log a valid check first', 'error'); return; }
    downloadBlob(new Blob([checksToCsv(rows)], { type: 'text/csv;charset=utf-8' }), 'positive-pay-' + stamp() + '.csv');
    toast('CSV exported (' + rows.length + ' check' + (rows.length === 1 ? '' : 's') + ')', 'ok');
  });
  renderCheckLog();
  refreshCheck();
}

// --------------------------------------------------------------- Max Sender campaigns
const CAMPAIGNS_KEY = 'swiftrmm.campaigns.v1';
const CMS_SUPP_KEY = 'swiftrmm.campaigns.supp.v1';
const LEADS_HANDOFF_KEY = 'swiftrmm.leads.handoff';
const cms = {
  list: [], activeId: '', detail: null, parsed: null, preset: 'max',
  lastField: 'cms-body-input', busy: false, pollTimer: null, pollBusy: false,
  local: false, localList: [], supp: [],
};
function cmsLocalSuppLoad() {
  try { const arr = JSON.parse(safeGet(CMS_SUPP_KEY) || '[]'); cms.supp = Array.isArray(arr) ? arr : []; } catch { cms.supp = []; }
  cmsRenderSupp();
}
function cmsRenderSupp() {
  const count = $('cms-supp-count');
  if (count) count.textContent = String(cms.supp.length);
  const box = $('cms-supp-emails');
  if (box && document.activeElement !== box) box.value = cms.supp.map((x) => x.email || x).join('\n');
}
function cmsToLocalInput(ms) {
  if (!ms) return '';
  const d = new Date(Number(ms));
  if (isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}
function cmsFromLocalInput(v) {
  if (!v) return 0;
  const t = new Date(v).getTime();
  return Number.isFinite(t) && t > 0 ? t : 0;
}
function cmsSuppressedLocal(email) {
  const key = String(email || '').trim().toLowerCase();
  return cms.supp.some((x) => String((x && x.email) || x || '').trim().toLowerCase() === key);
}
async function cmsLoadSuppression() {
  if (cms.local) { cmsLocalSuppLoad(); return; }
  try {
    const j = await cmsFetchJson('/api/campaigns/suppression');
    cms.supp = Array.isArray(j.suppressed) ? j.suppressed : [];
    cmsRenderSupp();
  } catch { /* next open */ }
}
async function cmsSaveSuppression() {
  const box = $('cms-supp-emails');
  const emails = String((box && box.value) || '').split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  if (cms.local) {
    cms.supp = emails.map((email) => ({ email: email.toLowerCase(), at: Date.now(), reason: 'manual' }));
    safeSet(CMS_SUPP_KEY, JSON.stringify(cms.supp));
    cmsRenderSupp();
    toast('Suppression list saved (' + cms.supp.length + ')', 'ok');
    return;
  }
  try {
    const j = await cmsFetchJson('/api/campaigns/suppression', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ emails }),
    });
    cms.supp = Array.isArray(j.suppressed) ? j.suppressed : [];
    cmsRenderSupp();
    toast('Suppression list saved (' + cms.supp.length + ')', 'ok');
  } catch (e) { toast(e.message || 'Could not save suppression list', 'error'); }
}
function cmsConsumeLeadsHandoff() {
  let raw = '';
  try { raw = safeGet(LEADS_HANDOFF_KEY) || ''; } catch { raw = ''; }
  if (!raw) return;
  safeRemove(LEADS_HANDOFF_KEY);
  let data;
  try { data = JSON.parse(raw); } catch { return; }
  if (!data || !data.csv || (data.at && Date.now() - data.at > 30 * 60 * 1000)) return;
  cms.activeId = '';
  cms.detail = null;
  cmsSetForm({ sender: SENDER_PRESETS.max, transport: 'sandbox', name: data.name || ('Lead Gen blast · ' + new Date().toLocaleDateString()), recipients: parseRecipients(data.csv).recipients });
  cmsRenderList();
  cmsRenderDetail();
  const n = (cms.parsed && cms.parsed.recipients.length) || 0;
  toast(n + ' lead' + (n === 1 ? '' : 's') + ' loaded from Lead Gen — write the message and hit MAX SEND', 'ok');
}
const cmsLocalTimers = new Map();

function cmsEl(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}
function cmsVal(id) { const el = $(id); return el ? el.value : ''; }
function cmsInt(id, fallback) { const n = Number(cmsVal(id)); return Number.isFinite(n) ? n : fallback; }

function cmsLocalLoad() {
  let arr = [];
  try { const raw = JSON.parse(safeGet(CAMPAIGNS_KEY) || '[]'); if (Array.isArray(raw)) arr = raw; } catch { arr = []; }
  cms.localList = arr;
}
function cmsLocalPersist() { safeSet(CAMPAIGNS_KEY, JSON.stringify(cms.localList)); }
function cmsLocalFind(id) { return cms.localList.find((c) => c.id === id) || null; }
function cmsLocalGet(id) {
  const c = cmsLocalFind(id);
  if (!c) return null;
  return { ...c, stats: campaignStats(c) };
}
function cmsLocalListSummary() {
  return cms.localList.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map(campaignSummary);
}
function cmsLocalId() { return 'cmp_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function cmsLocalSave(input) {
  const norm = normalizeCampaign(input);
  let c = norm.id ? cmsLocalFind(norm.id) : null;
  if (c && c.status === 'sending') throw new Error('Pause the campaign before editing');
  const now = Date.now();
  if (!c) {
    c = { id: norm.id || cmsLocalId(), createdAt: now, log: [] };
    while (cmsLocalFind(c.id)) c.id = cmsLocalId();
    cms.localList.unshift(c);
  }
  Object.assign(c, {
    name: norm.name, fromName: norm.fromName, fromEmail: norm.fromEmail, replyTo: norm.replyTo,
    subject: norm.subject, body: norm.body, transport: norm.transport, webhookUrl: norm.webhookUrl,
    provider: norm.provider, scheduleAt: norm.scheduleAt, domainLimit: norm.domainLimit, appendUnsub: norm.appendUnsub,
    sender: normalizeSender(norm.sender),
    recipients: norm.recipients.map((r) => ({ ...r, status: 'queued', attempts: 0, error: '', sentAt: 0 })),
    status: 'draft', startedAt: 0, finishedAt: 0, updatedAt: now, log: [],
  });
  cmsLocalPersist();
  return c;
}
function cmsLocalLog(c, to, status, detail) {
  c.log.push({ at: Date.now(), to: to || '', status, detail: detail || '' });
  if (c.log.length > 400) c.log.splice(0, c.log.length - 400);
}
function cmsLocalPump(c) {
  if (!c || c.status !== 'sending') return;
  if (cmsLocalTimers.has(c.id)) return;
  const tick = () => {
    cmsLocalTimers.delete(c.id);
    if (c.status !== 'sending') return;
    const queued = c.recipients.filter((r) => r.status === 'queued');
    if (!queued.length) {
      if (!c.recipients.some((r) => r.status === 'sending')) {
        c.status = 'done';
        c.finishedAt = Date.now();
        c.updatedAt = c.finishedAt;
        const s = campaignStats(c, c.finishedAt);
        cmsLocalLog(c, '', 'done', s.sent + ' sent · ' + s.failed + ' failed');
        cmsLocalPersist();
      } else {
        cmsLocalTimers.set(c.id, setTimeout(tick, 30));
      }
      return;
    }
    const cap = Math.max(1, Number(c.sender.workers) || 1);
    const active = c.recipients.filter((r) => r.status === 'sending').length;
    const take = queued.slice(0, Math.max(0, Math.min(cap - active, c.sender.batchSize || queued.length)));
    for (const rec of take) {
      rec.status = 'sending';
      rec.attempts = (rec.attempts || 0) + 1;
      setTimeout(() => {
        const fail = c.transport === 'webhook' && !/^https?:\/\//i.test(c.webhookUrl || '');
        if (cmsSuppressedLocal(rec.email)) { rec.status = 'skipped'; rec.error = 'suppressed (unsubscribed)'; rec.errorKind = 'suppressed'; }
        else if (REAL_TRANSPORTS.includes(c.transport)) { rec.status = 'failed'; rec.error = c.transport + ' needs the hub server — download Setup or send from the live hub'; rec.errorKind = 'soft'; }
        else if (fail) { rec.status = 'failed'; rec.error = 'webhook URL missing'; rec.errorKind = 'soft'; }
        else { rec.status = 'sent'; rec.sentAt = Date.now(); rec.error = ''; rec.errorKind = ''; }
        c.updatedAt = Date.now();
        cmsLocalLog(c, rec.email, rec.status, rec.status === 'sent' ? (c.transport === 'webhook' ? 'webhook 2xx' : 'sandbox') : rec.error);
        cmsLocalPersist();
      }, 25 + Math.random() * 55);
    }
    cmsLocalTimers.set(c.id, setTimeout(tick, Math.max(30, Number(c.sender.delayMs) || 0) + 35));
  };
  tick();
}
function cmsLocalStart(id, sender) {
  const c = cmsLocalFind(id);
  if (!c) throw new Error('Campaign not found');
  if (sender) c.sender = normalizeSender(sender);
  if (c.status === 'paused') {
    c.status = 'sending'; c.updatedAt = Date.now();
    cmsLocalLog(c, '', 'resumed', 'workers back on the queue');
    cmsLocalPersist(); cmsLocalPump(c); return;
  }
  if (c.status === 'sending') return;
  const check = validateCampaign({ ...c, recipients: c.recipients });
  if (!check.ok) throw new Error(check.errors[0].message);
  if (!c.recipients.some((r) => r.status === 'queued')) {
    if (c.recipients.some((r) => r.status === 'failed')) {
      for (const r of c.recipients) if (r.status === 'failed') { r.status = 'queued'; r.attempts = 0; r.error = ''; }
    } else throw new Error('No queued recipients — add a new list or duplicate the campaign');
  }
  if (c.scheduleAt && c.scheduleAt > Date.now() + 500) {
    c.status = 'scheduled'; c.updatedAt = Date.now();
    cmsLocalLog(c, '', 'scheduled', 'starts ' + new Date(c.scheduleAt).toISOString());
    cmsLocalPersist();
    cmsLocalTimers.set(c.id, setTimeout(() => {
      cmsLocalTimers.delete(c.id);
      if (c.status !== 'scheduled') return;
      c.scheduleAt = 0; c.status = 'draft';
      try { cmsLocalStart(c.id); } catch { /* show on next tick */ }
    }, Math.max(0, c.scheduleAt - Date.now())));
    return;
  }
  if (!c.startedAt) c.startedAt = Date.now();
  c.status = 'sending'; c.finishedAt = 0; c.updatedAt = Date.now();
  cmsLocalLog(c, '', 'start', 'MAX SENDER packet: ' + c.sender.workers + ' workers · batch ' + c.sender.batchSize + ' · delay ' + c.sender.delayMs + 'ms · ' + c.transport);
  cmsLocalPersist();
  cmsLocalPump(c);
}
function cmsLocalAction(action, id) {
  const c = cmsLocalFind(id);
  if (!c) throw new Error('Campaign not found');
  const t = cmsLocalTimers.get(id);
  if (action === 'pause') {
    if (c.status === 'scheduled') {
      if (t) { clearTimeout(t); cmsLocalTimers.delete(id); }
      c.status = 'draft'; c.updatedAt = Date.now();
      cmsLocalLog(c, '', 'paused', 'schedule cancelled');
      cmsLocalPersist();
    } else if (c.status === 'sending') {
      c.status = 'paused'; c.updatedAt = Date.now();
      if (t) { clearTimeout(t); cmsLocalTimers.delete(id); }
      cmsLocalLog(c, '', 'paused', 'queue paused; in-flight sends finish');
      cmsLocalPersist();
    }
  } else if (action === 'resume') {
    if (c.status === 'paused') {
      c.status = 'sending'; c.updatedAt = Date.now();
      cmsLocalLog(c, '', 'resumed', 'workers back on the queue');
      cmsLocalPersist(); cmsLocalPump(c);
    }
  } else if (action === 'retry') {
    if (c.status !== 'sending') {
      let n = 0;
      for (const r of c.recipients) if (r.status === 'failed') { r.status = 'queued'; r.attempts = 0; r.error = ''; r.sentAt = 0; n++; }
      if (n) {
        c.status = 'sending'; if (!c.startedAt) c.startedAt = Date.now(); c.finishedAt = 0; c.updatedAt = Date.now();
        cmsLocalLog(c, '', 'retry', n + ' failed recipient' + (n === 1 ? '' : 's') + ' requeued');
        cmsLocalPersist(); cmsLocalPump(c);
      }
    }
  } else if (action === 'cancel') {
    if (c.status === 'sending' || c.status === 'paused' || c.status === 'draft') {
      if (t) { clearTimeout(t); cmsLocalTimers.delete(id); }
      for (const r of c.recipients) if (r.status === 'queued') r.status = 'skipped';
      c.status = 'cancelled'; c.finishedAt = Date.now(); c.updatedAt = c.finishedAt;
      cmsLocalLog(c, '', 'cancelled', 'queued recipients skipped');
      cmsLocalPersist();
    }
  } else if (action === 'delete') {
    if (c.status === 'sending') throw new Error('Pause or stop the campaign before deleting it');
    if (t) { clearTimeout(t); cmsLocalTimers.delete(id); }
    cms.localList = cms.localList.filter((x) => x.id !== id);
    cmsLocalPersist();
  }
}

async function cmsFetchJson(url, options = {}) {
  const { headers: extraHeaders = {}, ...rest } = options;
  let r;
  try { r = await fetch(url, { ...rest, cache: 'no-store', headers: { ...apiHeaders(), ...extraHeaders } }); }
  catch { const err = new Error('Hub offline'); err.network = true; throw err; }
  let j = null;
  try { j = await r.json(); } catch { j = null; }
  if (!r.ok || !j || j.ok === false) {
    const msg = (j && (j.error || (j.errors && j.errors[0] && j.errors[0].message))) || ('HTTP ' + r.status);
    const err = new Error(msg);
    err.status = r.status;
    throw err;
  }
  return j;
}

function cmsCollect() {
  return {
    id: cms.activeId || undefined,
    name: cmsVal('cms-name'),
    fromName: cmsVal('cms-from-name'),
    fromEmail: cmsVal('cms-from-email'),
    replyTo: cmsVal('cms-reply-to'),
    subject: cmsVal('cms-subject'),
    body: cmsVal('cms-body-input'),
    transport: cmsVal('cms-transport') || 'sandbox',
    webhookUrl: cmsVal('cms-webhook'),
    provider: {
      apiKey: cmsVal('cms-apikey'),
      smtpHost: cmsVal('cms-smtp-host'),
      smtpPort: cmsInt('cms-smtp-port', 587),
      smtpSecure: cmsVal('cms-smtp-secure') === '1',
      smtpUser: cmsVal('cms-smtp-user'),
      smtpPass: cmsVal('cms-smtp-pass'),
      mailgunDomain: cmsVal('cms-mailgun-domain'),
    },
    scheduleAt: cmsFromLocalInput(cmsVal('cms-schedule')),
    domainLimit: cmsInt('cms-domain-limit', 0),
    recipientsText: cmsVal('cms-audience'),
    sender: normalizeSender({ preset: cms.preset, workers: cmsInt('cms-workers', undefined), batchSize: cmsInt('cms-batch', undefined), delayMs: cmsInt('cms-delay', undefined) }),
  };
}

function cmsRefreshSenderUi() {
  const s = normalizeSender({ preset: cms.preset, workers: cmsInt('cms-workers', undefined), batchSize: cmsInt('cms-batch', undefined), delayMs: cmsInt('cms-delay', undefined) });
  const p = SENDER_PRESETS[cms.preset] || SENDER_PRESETS.max;
  const exact = s.workers === p.workers && s.batchSize === p.batchSize && s.delayMs === p.delayMs;
  const blurb = $('cms-max-blurb');
  if (blurb) blurb.textContent = exact ? p.blurb : (s.workers + ' workers · batch ' + s.batchSize + ' · delay ' + s.delayMs + 'ms · custom');
  const send = $('cms-send');
  if (send) send.textContent = '⚡ ' + (exact && cms.preset === 'max' ? 'MAX SEND' : 'START ' + (exact ? p.label : 'CAMPAIGN'));
  for (const b of document.querySelectorAll('#cms-presets .cms-preset')) {
    b.classList.toggle('on', exact && b.dataset.preset === cms.preset);
  }
}

function cmsApplyPreset(id, fill) {
  const p = SENDER_PRESETS[id];
  if (!p) return;
  cms.preset = id;
  if (fill !== false) {
    if ($('cms-workers')) $('cms-workers').value = p.workers;
    if ($('cms-batch')) $('cms-batch').value = p.batchSize;
    if ($('cms-delay')) $('cms-delay').value = p.delayMs;
  }
  cmsRefreshSenderUi();
}
function cmsToggleTransport() {
  const t = cmsVal('cms-transport') || 'sandbox';
  const wrap = $('cms-webhook-wrap');
  if (wrap) wrap.hidden = t !== 'webhook';
  const smtp = $('cms-smtp-wrap');
  if (smtp) smtp.hidden = t !== 'smtp';
  const key = $('cms-apikey-wrap');
  if (key) key.hidden = !(t === 'resend' || t === 'sendgrid' || t === 'mailgun');
  const mg = $('cms-mailgun-wrap');
  if (mg) mg.hidden = t !== 'mailgun';
}

function cmsSetIssues(errors) {
  const host = $('cms-issues');
  if (!host) return;
  host.textContent = '';
  const lines = [];
  if (cms.parsed && cms.parsed.invalid && cms.parsed.invalid.length) {
    for (const it of cms.parsed.invalid.slice(0, 3)) lines.push('line ' + it.line + ': ' + it.value + ' — ' + it.reason);
    if (cms.parsed.invalid.length > 3) lines.push('+ ' + (cms.parsed.invalid.length - 3) + ' more invalid rows');
  }
  for (const e of errors || []) lines.push(typeof e === 'string' ? e : (e.message || e.field || ''));
  for (const text of lines) host.appendChild(cmsEl('div', 'cms-issue', text));
}

function cmsUpdatePreview() {
  const rec = (cms.parsed && cms.parsed.recipients[0]) || {
    email: 'first@recipient.example', name: 'First Recipient', first_name: 'there', last_name: 'Recipient', company: 'Northstar', fields: {},
  };
  const msg = renderMessage({ subject: cmsVal('cms-subject'), body: cmsVal('cms-body-input'), fromName: cmsVal('cms-from-name'), fromEmail: cmsVal('cms-from-email') }, rec);
  if ($('cms-preview-to')) $('cms-preview-to').textContent = rec.email + (rec.name ? ' · ' + rec.name : '');
  if ($('cms-preview-subject')) $('cms-preview-subject').textContent = msg.subject || '(no subject)';
  if ($('cms-preview-body')) $('cms-preview-body').textContent = msg.body || '(no message)';
}

function cmsUpdateAudience() {
  cms.parsed = parseRecipients(cmsVal('cms-audience'));
  const hint = $('cms-audience-hint');
  const raw = cmsVal('cms-audience').trim();
  if (hint) {
    if (!raw) { hint.textContent = 'email,name,company — one per line or CSV'; hint.removeAttribute('data-ok'); }
    else {
      hint.textContent = cms.parsed.recipients.length + ' valid' +
        (cms.parsed.duplicates ? ' · ' + cms.parsed.duplicates + ' duplicate' + (cms.parsed.duplicates === 1 ? '' : 's') : '') +
        (cms.parsed.invalid.length ? ' · ' + cms.parsed.invalid.length + ' invalid' : '');
      hint.dataset.ok = cms.parsed.recipients.length ? 'true' : 'false';
    }
  }
  cmsSetIssues();
  cmsUpdatePreview();
  cmsRenderDetail();
}

function cmsSetForm(c) {
  const v = c || {};
  if ($('cms-name')) $('cms-name').value = v.name || '';
  if ($('cms-from-name')) $('cms-from-name').value = v.fromName || '';
  if ($('cms-from-email')) $('cms-from-email').value = v.fromEmail || '';
  if ($('cms-subject')) $('cms-subject').value = v.subject || '';
  if ($('cms-body-input')) $('cms-body-input').value = v.body || '';
  if ($('cms-transport')) $('cms-transport').value = v.transport || 'sandbox';
  if ($('cms-webhook')) $('cms-webhook').value = v.webhookUrl || '';
  if ($('cms-reply-to')) $('cms-reply-to').value = v.replyTo || '';
  const pv = v.provider || {};
  if ($('cms-apikey')) $('cms-apikey').value = pv.apiKey || '';
  if ($('cms-smtp-host')) $('cms-smtp-host').value = pv.smtpHost || '';
  if ($('cms-smtp-port')) $('cms-smtp-port').value = pv.smtpPort || 587;
  if ($('cms-smtp-secure')) $('cms-smtp-secure').value = pv.smtpSecure ? '1' : '0';
  if ($('cms-smtp-user')) $('cms-smtp-user').value = pv.smtpUser || '';
  if ($('cms-smtp-pass')) $('cms-smtp-pass').value = pv.smtpPass || '';
  if ($('cms-mailgun-domain')) $('cms-mailgun-domain').value = pv.mailgunDomain || '';
  if ($('cms-schedule')) $('cms-schedule').value = cmsToLocalInput(v.scheduleAt || 0);
  if ($('cms-domain-limit')) $('cms-domain-limit').value = v.domainLimit || 0;
  if ($('cms-audience')) $('cms-audience').value = recipientsToText(v.recipients || []);
  const s = normalizeSender(v.sender || {});
  cms.preset = SENDER_PRESETS[s.preset] ? s.preset : 'max';
  if ($('cms-workers')) $('cms-workers').value = s.workers;
  if ($('cms-batch')) $('cms-batch').value = s.batchSize;
  if ($('cms-delay')) $('cms-delay').value = s.delayMs;
  cmsToggleTransport();
  cmsRefreshSenderUi();
  cms.parsed = parseRecipients(cmsVal('cms-audience'));
  const hint = $('cms-audience-hint');
  if (hint) {
    const raw = cmsVal('cms-audience').trim();
    if (!raw) { hint.textContent = 'email,name,company — one per line or CSV'; hint.removeAttribute('data-ok'); }
    else {
      hint.textContent = cms.parsed.recipients.length + ' valid' +
        (cms.parsed.duplicates ? ' · ' + cms.parsed.duplicates + ' duplicate' + (cms.parsed.duplicates === 1 ? '' : 's') : '') +
        (cms.parsed.invalid.length ? ' · ' + cms.parsed.invalid.length + ' invalid' : '');
      hint.dataset.ok = cms.parsed.recipients.length ? 'true' : 'false';
    }
  }
  cmsSetIssues();
  cmsUpdatePreview();
}

function cmsNew(quiet) {
  cms.activeId = '';
  cms.detail = null;
  cms.preset = 'max';
  cmsSetForm({ sender: SENDER_PRESETS.max, transport: 'sandbox' });
  cmsRenderList();
  cmsRenderDetail();
  if (!quiet && $('cms-name')) $('cms-name').focus();
}

function cmsRenderList() {
  const host = $('cms-list');
  if (!host) return;
  host.textContent = '';
  if (!cms.list.length) {
    host.appendChild(cmsEl('p', 'cms-empty', 'No campaigns yet — write one and hit MAX SEND.'));
  } else {
    for (const item of cms.list) {
      const btn = cmsEl('button', 'cms-item' + (item.id === cms.activeId ? ' active' : '') + (item.status === 'sending' ? ' sending' : ''));
      btn.type = 'button';
      btn.dataset.id = item.id;
      const top = cmsEl('div', 'cms-item-top');
      top.append(cmsEl('span', 'cms-item-name', item.name || 'Untitled campaign'), cmsEl('span', 'cms-item-state ' + item.status, item.status));
      const meta = cmsEl('div', 'cms-item-meta mono', (item.stats ? item.stats.sent + '/' + item.stats.total + ' sent · ' + item.stats.percent + '%' : 'draft'));
      btn.append(top, meta);
      host.appendChild(btn);
    }
  }
  const hint = $('cms-list-hint');
  if (hint) hint.textContent = cms.list.length + ' campaign' + (cms.list.length === 1 ? '' : 's') + (cms.local ? ' · browser storage' : ' · stored on hub');
}

function cmsRenderQueue() {
  const host = $('cms-recipients');
  if (!host) return;
  host.textContent = '';
  const detail = cms.activeId ? cms.detail : null;
  const rows = detail && Array.isArray(detail.recipients)
    ? detail.recipients
    : ((cms.parsed && cms.parsed.recipients) ? cms.parsed.recipients.map((r) => ({ ...r, status: 'queued' })) : []);
  const count = $('cms-queue-count');
  if (count) count.textContent = String(rows.length);
  if (!rows.length) { host.appendChild(cmsEl('p', 'cms-empty', 'Recipients appear here as soon as the list parses.')); return; }
  const frag = document.createDocumentFragment();
  for (const r of rows.slice(0, 140)) {
    const status = r.status || 'queued';
    const row = cmsEl('div', 'cms-rcpt ' + status);
    const label = r.email + (status === 'failed' && r.error ? ' · ' + r.error : '');
    row.append(cmsEl('i', 'cms-dot'), cmsEl('span', 'cms-rcpt-email', label), cmsEl('span', 'cms-rcpt-status', status));
    frag.appendChild(row);
  }
  if (rows.length > 140) frag.appendChild(cmsEl('p', 'cms-hint', '+ ' + (rows.length - 140) + ' more — export CSV for the full ledger'));
  host.appendChild(frag);
}

function cmsRenderLog() {
  const host = $('cms-log');
  if (!host) return;
  host.textContent = '';
  const logs = cms.detail && Array.isArray(cms.detail.log) ? cms.detail.log.slice(-90).reverse() : [];
  const count = $('cms-log-count');
  if (count) count.textContent = String(logs.length);
  if (!logs.length) { host.appendChild(cmsEl('p', 'cms-empty', 'Start a send to watch each delivery land here.')); return; }
  const frag = document.createDocumentFragment();
  for (const entry of logs) {
    const row = cmsEl('div', 'cms-log-row ' + (entry.status || ''));
    row.append(
      cmsEl('span', 'cms-log-ts mono', new Date(entry.at || Date.now()).toTimeString().slice(0, 8)),
      cmsEl('span', 'cms-log-to mono', entry.to || entry.status || ''),
      cmsEl('span', 'cms-log-detail', entry.detail || ''),
    );
    frag.appendChild(row);
  }
  host.appendChild(frag);
}

function cmsRenderDetail() {
  if (!$('cms-status')) return;
  const useDetail = !!(cms.activeId && cms.detail);
  const draftRecs = (cms.parsed && cms.parsed.recipients ? cms.parsed.recipients : []).map(() => ({ status: 'queued' }));
  const s = useDetail && cms.detail.stats ? cms.detail.stats : campaignStats({ status: 'draft', recipients: draftRecs });
  const status = useDetail ? (cms.detail.status || 'draft') : 'draft';
  const set = (id, val) => { const el = $(id); if (el && el.textContent !== String(val)) el.textContent = String(val); };
  set('cms-k-total', s.total);
  set('cms-k-sent', s.sent);
  set('cms-k-queued', s.queued + s.sending);
  set('cms-k-failed', s.failed ? s.failed + (s.bounced ? ' · ' + s.bounced + ' bounce' : '') : 0);
  set('cms-k-rate', s.rate ? (Math.round(s.rate * 10) / 10) + '/s' : '0/s');
  set('cms-k-pct', s.percent + '%');
  const bar = $('cms-progress-bar');
  if (bar) bar.style.width = Math.max(0, Math.min(100, s.percent)) + '%';
  const badge = $('cms-status');
  badge.textContent = status;
  badge.dataset.state = status;
  let eta = 'ready';
  if (status === 'sending') eta = s.etaSecs ? '~' + s.etaSecs + 's left' : 'sending…';
  else if (status === 'paused') eta = 'paused · ' + (s.queued + s.sending) + ' queued';
  else if (status === 'done') eta = 'done · ' + s.sent + ' sent' + (s.failed ? ' · ' + s.failed + ' failed' : '');
  else if (status === 'cancelled') eta = 'stopped · ' + s.sent + ' sent';
  else if (s.total) eta = s.total + ' queued · ready to launch';
  set('cms-eta', eta);

  const send = $('cms-send');
  if (send) send.disabled = cms.busy || status === 'sending';
  const pause = $('cms-pause'); if (pause) pause.disabled = status !== 'sending';
  const resume = $('cms-resume'); if (resume) resume.disabled = status !== 'paused';
  const retry = $('cms-retry'); if (retry) retry.disabled = status === 'sending' || s.failed === 0;
  const cancel = $('cms-cancel'); if (cancel) cancel.disabled = !(status === 'sending' || status === 'paused');
  const del = $('cms-delete'); if (del) del.disabled = status === 'sending' || !cms.activeId;
  cmsRenderQueue();
  cmsRenderLog();
}

async function cmsLoadDetail(id, fillForm = true) {
  if (cms.local) {
    const c = cmsLocalGet(id);
    if (!c) throw new Error('Campaign not found');
    cms.activeId = id;
    cms.detail = c;
    if (fillForm) cmsSetForm(c);
    return c;
  }
  const j = await cmsFetchJson('/api/campaigns/' + encodeURIComponent(id));
  cms.activeId = id;
  cms.detail = j.campaign;
  if (fillForm) cmsSetForm(j.campaign);
  return j.campaign;
}

async function cmsLoadAll() {
  cms.local = preview.active || !/^https?:$/.test(location.protocol);
  await cmsLoadSuppression();
  if (!cms.local) {
    try {
      const j = await cmsFetchJson('/api/campaigns');
      cms.list = j.campaigns || [];
    } catch (e) {
      if (e.network) cms.local = true;
      else if (e.status !== 401) toast(e.message || 'Could not load campaigns', 'error');
    }
  }
  if (cms.local) {
    cmsLocalLoad();
    cms.list = cmsLocalListSummary();
  }
  if (cms.activeId && cms.list.some((c) => c.id === cms.activeId)) {
    try { await cmsLoadDetail(cms.activeId, false); } catch { cms.activeId = ''; cms.detail = null; }
  } else if (cms.activeId) {
    cms.activeId = '';
    cms.detail = null;
  }
  if (!cms.activeId && cms.list.length) {
    try { await cmsLoadDetail(cms.list[0].id, true); } catch { cmsNew(true); }
  } else if (!cms.activeId) {
    cmsNew(true);
  }
  cmsConsumeLeadsHandoff();
  cmsRenderList();
  cmsRenderDetail();
}

async function cmsSave(showToast = true) {
  if (cms.busy) return null;
  cms.busy = true;
  try {
    const payload = cmsCollect();
    let c;
    if (cms.local) {
      const saved = cmsLocalSave(payload);
      c = cmsLocalGet(saved.id);
    } else {
      const j = await cmsFetchJson('/api/campaigns', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      c = j.campaign;
    }
    cms.activeId = c.id;
    cms.detail = c;
    const sum = campaignSummary(c);
    const idx = cms.list.findIndex((x) => x.id === c.id);
    if (idx >= 0) cms.list[idx] = sum; else cms.list.unshift(sum);
    cmsRenderList();
    cmsRenderDetail();
    if (showToast) toast(cms.local ? 'Campaign saved in this browser' : 'Campaign saved', 'ok');
    return c;
  } catch (e) {
    toast(e.message || 'Save failed', 'error');
    return null;
  } finally {
    cms.busy = false;
    cmsRenderDetail();
  }
}

async function cmsStart() {
  if (cms.busy) return;
  const payload = cmsCollect();
  const check = validateCampaign(payload);
  if (!check.ok) {
    cmsSetIssues(check.errors);
    toast(check.errors[0].message, 'error');
    return;
  }
  const saved = await cmsSave(false);
  if (!saved) return;
  cms.busy = true;
  try {
    let c;
    if (cms.local) {
      cmsLocalStart(saved.id, payload.sender);
      c = cmsLocalGet(saved.id);
    } else {
      const j = await cmsFetchJson('/api/campaigns/' + encodeURIComponent(saved.id) + '/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sender: payload.sender }),
      });
      c = j.campaign;
    }
    cms.detail = c;
    const sum = campaignSummary(c);
    const idx = cms.list.findIndex((x) => x.id === c.id);
    if (idx >= 0) cms.list[idx] = sum;
    cmsRenderList();
    cmsRenderDetail();
    toast((payload.sender.preset === 'max' ? 'MAX SENDER running' : 'Campaign started') + ' — ' + c.stats.queued + ' queued', 'ok');
  } catch (e) {
    toast(e.message || 'Start failed', 'error');
  } finally {
    cms.busy = false;
    cmsRenderDetail();
  }
}

async function cmsAction(action) {
  if (!cms.activeId) { toast('Save the campaign first', 'error'); return; }
  try {
    if (cms.local) {
      cmsLocalAction(action, cms.activeId);
      cms.detail = cmsLocalGet(cms.activeId);
      cms.list = cmsLocalListSummary();
    } else {
      const j = await cmsFetchJson('/api/campaigns/' + encodeURIComponent(cms.activeId) + '/' + action, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      cms.detail = j.campaign;
      try {
        const list = await cmsFetchJson('/api/campaigns');
        cms.list = list.campaigns || [];
      } catch { /* detail still fresh */ }
      if (action === 'delete') { cms.activeId = ''; cms.detail = null; }
    }
    if (action === 'delete' && cms.local) {
      cms.activeId = ''; cms.detail = null;
      cms.list = cmsLocalListSummary();
    }
    if (cms.activeId) {
      if (cms.local) cms.detail = cmsLocalGet(cms.activeId);
      try { await cmsLoadDetail(cms.activeId, false); } catch { /* keep detail */ }
    } else {
      cmsRenderList();
      if (cms.list.length) { try { await cmsLoadDetail(cms.list[0].id, true); } catch { cmsNew(true); } } else cmsNew(true);
    }
    cmsRenderList();
    cmsRenderDetail();
    const labels = { pause: 'Campaign paused', resume: 'Campaign resumed', retry: 'Failed recipients requeued', cancel: 'Campaign stopped', delete: 'Campaign deleted' };
    toast(labels[action] || 'Done', 'ok');
  } catch (e) {
    toast(e.message || 'Action failed', 'error');
  }
}

async function cmsPollTick() {
  const el = $('campaigns');
  if (!el || el.hidden || cms.pollBusy) return;
  cms.pollBusy = true;
  try {
    if (cms.local) {
      if (cms.activeId) {
        const d = cmsLocalGet(cms.activeId);
        if (d) cms.detail = d;
      }
      cms.list = cmsLocalListSummary();
      cmsRenderList();
      cmsRenderDetail();
      return;
    }
    if (cms.activeId) {
      try {
        const j = await cmsFetchJson('/api/campaigns/' + encodeURIComponent(cms.activeId));
        cms.detail = j.campaign;
      } catch (e) {
        if (e.status === 404) { cms.activeId = ''; cms.detail = null; }
      }
      cmsRenderDetail();
    }
    try {
      const j = await cmsFetchJson('/api/campaigns');
      cms.list = j.campaigns || [];
      cmsRenderList();
    } catch { /* next tick */ }
  } finally {
    cms.pollBusy = false;
  }
}

function cmsStartPolling() {
  if (cms.pollTimer) return;
  cms.pollTimer = setInterval(cmsPollTick, cms.local ? 350 : 550);
}
function cmsStopPolling() {
  if (cms.pollTimer) { clearInterval(cms.pollTimer); cms.pollTimer = null; }
}

function wireCampaigns() {
  if (!$('campaigns')) return;
  const form = $('cms-form');
  if (form) {
    form.addEventListener('submit', (e) => { e.preventDefault(); cmsSave(); });
    form.addEventListener('input', (e) => {
      const id = e.target && e.target.id;
      if (id === 'cms-audience') cmsUpdateAudience();
      else if (id === 'cms-subject' || id === 'cms-body-input' || id === 'cms-from-name' || id === 'cms-from-email') cmsUpdatePreview();
    });
    form.addEventListener('focusin', (e) => {
      if (e.target && (e.target.id === 'cms-subject' || e.target.id === 'cms-body-input')) cms.lastField = e.target.id;
    });
  }
  const transport = $('cms-transport');
  if (transport) transport.addEventListener('change', cmsToggleTransport);
  for (const id of ['cms-workers', 'cms-batch', 'cms-delay']) {
    const el = $(id);
    if (el) el.addEventListener('input', cmsRefreshSenderUi);
  }
  const presets = $('cms-presets');
  if (presets) presets.addEventListener('click', (e) => {
    const b = e.target.closest('[data-preset]');
    if (b) cmsApplyPreset(b.dataset.preset, true);
  });
  const tokens = $('cms-tokens');
  if (tokens) tokens.addEventListener('click', (e) => {
    const b = e.target.closest('[data-token]');
    if (!b) return;
    const target = $(cms.lastField === 'cms-subject' ? 'cms-subject' : 'cms-body-input');
    if (!target) return;
    const start = typeof target.selectionStart === 'number' ? target.selectionStart : target.value.length;
    const end = typeof target.selectionEnd === 'number' ? target.selectionEnd : start;
    const token = b.dataset.token || '';
    target.value = target.value.slice(0, start) + token + target.value.slice(end);
    target.focus();
    try { target.setSelectionRange(start + token.length, start + token.length); } catch { /* ignore */ }
    cmsUpdatePreview();
  });
  const on = (id, ev, fn) => { const el = $(id); if (el) el.addEventListener(ev, fn); };
  on('cms-save', 'click', () => cmsSave());
  on('cms-send', 'click', () => cmsStart());
  on('cms-new', 'click', () => cmsNew());
  on('cms-pause', 'click', () => cmsAction('pause'));
  on('cms-resume', 'click', () => cmsAction('resume'));
  on('cms-retry', 'click', () => cmsAction('retry'));
  on('cms-cancel', 'click', () => cmsAction('cancel'));
  on('cms-close', 'click', () => toggleCampaigns(false));
  on('cms-to-rmm', 'click', () => toggleCampaigns(false));
  on('cms-to-checks', 'click', () => toggleChecks(true));
  const back = $('campaigns');
  if (back) back.addEventListener('click', (e) => { if (e.target === back) toggleCampaigns(false); });
  on('cms-sample', 'click', () => {
    const sample = sampleCampaignText();
    if ($('cms-name')) $('cms-name').value = sample.name;
    if ($('cms-from-name')) $('cms-from-name').value = sample.fromName;
    if ($('cms-from-email')) $('cms-from-email').value = sample.fromEmail;
    if ($('cms-subject')) $('cms-subject').value = sample.subject;
    if ($('cms-body-input')) $('cms-body-input').value = sample.body;
    if ($('cms-audience')) $('cms-audience').value = sample.recipientsText;
    cms.preset = 'max';
    const p = SENDER_PRESETS.max;
    if ($('cms-workers')) $('cms-workers').value = p.workers;
    if ($('cms-batch')) $('cms-batch').value = p.batchSize;
    if ($('cms-delay')) $('cms-delay').value = p.delayMs;
    cmsRefreshSenderUi();
    cmsUpdateAudience();
    toast('Sample campaign loaded — hit MAX SEND', 'ok');
  });
  on('cms-clear', 'click', () => {
    cmsSetForm({ sender: SENDER_PRESETS.max, transport: 'sandbox' });
    cmsUpdateAudience();
  });
  on('cms-supp-save', 'click', () => cmsSaveSuppression());
  on('cms-delete', 'click', async () => {
    if (!cms.activeId) return;
    const ok = await askConfirm('Delete campaign "' + (cmsVal('cms-name') || 'untitled') + '" and its send history?');
    if (ok) cmsAction('delete');
  });
  on('cms-export', 'click', () => {
    const rows = cms.detail && Array.isArray(cms.detail.recipients) ? cms.detail.recipients
      : ((cms.parsed && cms.parsed.recipients) ? cms.parsed.recipients.map((r) => ({ ...r, status: 'queued' })) : []);
    if (!rows.length) { toast('No recipients to export yet', 'error'); return; }
    const csv = campaignResultsCsv({ recipients: rows });
    downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), 'max-sender-' + stamp() + '.csv');
    toast('Exported ' + rows.length + ' recipient' + (rows.length === 1 ? '' : 's') + ' to CSV', 'ok');
  });
  const list = $('cms-list');
  if (list) list.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-id]');
    if (!b) return;
    try {
      await cmsLoadDetail(b.dataset.id, true);
      cmsRenderList();
      cmsRenderDetail();
    } catch (err) { toast(err.message || 'Could not open campaign', 'error'); }
  });
  if ($('ws-campaigns')) $('ws-campaigns').addEventListener('click', () => toggleCampaigns(true));
  if ($('btn-campaigns')) $('btn-campaigns').addEventListener('click', () => toggleCampaigns());
}

// Workspace chooser inside the console: RMM console, Check builder or Max Sender (same hub, one click apart).
function setWorkspace(name) {
  if (name !== 'rmm' && name !== 'checks' && name !== 'campaigns') return;
  safeSet(WORKSPACE_KEY, name);
  renderWorkspace();
}
function renderWorkspace() {
  const checksEl = $('checks'), cmsEl = $('campaigns');
  const checksOpen = !!(checksEl && !checksEl.hidden);
  const campaignsOpen = !!(cmsEl && !cmsEl.hidden);
  const active = campaignsOpen ? 'campaigns' : checksOpen ? 'checks' : 'rmm';
  for (const [id, key] of [['ws-rmm', 'rmm'], ['ws-checks', 'checks'], ['ws-campaigns', 'campaigns']]) {
    const el = $(id);
    if (!el) continue;
    el.classList.toggle('on', active === key);
    el.setAttribute('aria-pressed', String(active === key));
  }
}

function toggleChecks(open) {
  const el = $('checks');
  if (!el) return;
  el.hidden = open === undefined ? !el.hidden : !open;
  if (!el.hidden) {
    const c = $('campaigns');
    if (c) { c.hidden = true; cmsStopPolling(); }
  }
  setWorkspace(el.hidden ? 'rmm' : 'checks');
  if (!el.hidden) refreshCheck();
}

function toggleCampaigns(open) {
  const el = $('campaigns');
  if (!el) return;
  const nextOpen = open === undefined ? el.hidden : !!open;
  el.hidden = !nextOpen;
  if (nextOpen) {
    const checksEl = $('checks');
    if (checksEl) checksEl.hidden = true;
    setWorkspace('campaigns');
    cmsLoadAll().then(() => cmsStartPolling()).catch(() => cmsStartPolling());
  } else {
    cmsStopPolling();
    const checksEl = $('checks');
    setWorkspace(checksEl && !checksEl.hidden ? 'checks' : 'rmm');
  }
}


async function probeServer() {
  try {
    const r = await fetch('/api/health', { cache: 'no-store', headers: apiHeaders() });
    if (!r.ok) return 'none';
    const j = await r.json();
    if (!j || !j.ok) return 'none';
    if (j.auth === 'required') return 'auth';
    if (j.version) ui.serverVersion = j.version;
    if (j.publicUrl) ui.publicUrl = j.publicUrl;
    if (Array.isArray(j.lanUrls)) ui.lanUrls = j.lanUrls;
    if (j.role) ui.role = j.role;
    if (j.operator) ui.operatorName = j.operator;
    if ($('ws-liveface')) $('ws-liveface').hidden = j.liveface === false;
    if ($('ws-leads')) { $('ws-leads').hidden = j.leads === false; if (authToken) $('ws-leads').href = '/leads' + (tokenFromUrl ? '?token=' + encodeURIComponent(authToken) : ''); }
    ui.livefaceVisible = j.liveface !== false;
    renderLivefaceRail();
    return 'ok';
  } catch { return 'none'; }
}

// Remember a token that arrived in the link and take it out of the address bar / history.
function adoptUrlToken() {
  if (!tokenFromUrl || !authToken) return;
  safeSet(TOKEN_KEY, authToken);
  try {
    const u = new URL(location.href);
    u.searchParams.delete('token');
    history.replaceState(null, '', u.pathname + u.search + u.hash);
  } catch { /* sandboxed frame or file:// — the token is still kept for this session */ }
}

// Landing page deep links: /console?open=checks|dash and ?node=<id> from the dashboard rows.
async function adoptUrlView() {
  let u;
  try { u = new URL(location.href); } catch { return; }
  const open = (u.searchParams.get('open') || '').toLowerCase();
  const hash = (u.hash || '').replace(/^#/, '').toLowerCase();
  const node = u.searchParams.get('node') || '';
  if (node) pendingNode = node;
  if (open === 'campaigns' || open === 'maxsender' || open === 'max-sender' || open === 'sender' || hash === 'campaigns' || hash === 'max-sender') toggleCampaigns(true);
  else if (open === 'checks' || hash === 'checks' || hash === 'check-builder') toggleChecks(true);
  else if (open === 'rmm') { toggleChecks(false); toggleCampaigns(false); setWorkspace('rmm'); }
  else if (open === 'dash' || open === 'dashboard' || hash === 'dash' || hash === 'dashboard') toggleDash(true);
  if (open || hash || node) {
    u.searchParams.delete('open');
    u.searchParams.delete('node');
    if (hash === 'checks' || hash === 'check-builder' || hash === 'dash' || hash === 'dashboard' || hash === 'rmm' || hash === 'campaigns' || hash === 'max-sender') u.hash = '';
    try { history.replaceState(null, '', u.pathname + (u.search ? u.search : '') + u.hash); } catch { /* ignore */ }
  }
}

async function boot() {
  wireEvents();
  render();
  adoptUrlToken();
  adoptUrlView();
  setInterval(tick, 500);
  setInterval(() => send({ t: 'ping', ts: Date.now() }), 5000);
  // Keep the Operators list ("used …") fresh for an admin who leaves the console open.
  setInterval(() => {
    if (!preview.active && !ui.locked && canDo('admin') && ui.ws && ui.ws.readyState === 1) refreshOperators();
  }, 30000);
  let probe = await probeServer();
  if (probe === 'auth') setWs('off', 'waiting for token');
  while (probe === 'auth') {
    if (!(await promptToken('This Swift RMM server needs an access token:'))) {
      lock();
      return;
    }
    probe = await probeServer();
    if (probe === 'auth') toast('Token rejected', 'error');
  }
  if (probe === 'ok') connect();
  else startPreview();
}

boot();
