// Console view model + reducer. Pure functions, shared by public/app.js and tests.
import { resolveScreens, normalizeMonitors } from './monitors.js';
import { DEFAULT_CAM_MODE, normalizeCamMode, isCamMode } from './cam.js';

export const FOCUS_MODES = ['split', 'cam', 'screen'];
export const FILTERS = ['all', 'online', 'offline'];
export const QUALITIES = {
  ultra: { label: 'ULTRA', fps: 25, jpeg: 95 },
  lan: { label: 'LAN', fps: 15, jpeg: 85 },
  wan: { label: 'WAN', fps: 6, jpeg: 55 },
  low: { label: 'LOW', fps: 3, jpeg: 35 },
};

export function initialState() {
  return {
    nodes: [],
    pending: [],
    selectedId: null,
    focus: 'split',
    order: ['cam', 'screen'],
    quality: 'lan',
    camMode: DEFAULT_CAM_MODE,
    camView: { mirror: false, fill: false, zoom: 100 },
    control: false,
    wallOpen: true,
    rightOpen: true,
    railOpen: true,
    want: { cam: true, screen: true },
    screens: 'all',
    search: '',
    filter: 'all',
  };
}

export function selectNode(state, id) {
  if (id === state.selectedId) return state;
  const exists = state.nodes.some((n) => n.id === id) || state.pending.some((n) => n.id === id);
  if (!exists) return state;
  return { ...state, selectedId: id };
}

export function setRoster(state, { nodes = [], pending = [] }) {
  const selectedId = state.selectedId && nodes.some((n) => n.id === state.selectedId)
    ? state.selectedId
    : (nodes[0] ? nodes[0].id : null);
  return { ...state, nodes, pending, selectedId };
}

export function setFocus(state, mode) {
  if (!FOCUS_MODES.includes(mode)) return state;
  return { ...state, focus: mode };
}

export function swapPanes(state) {
  return { ...state, order: [state.order[1], state.order[0]] };
}

export function setQuality(state, quality) {
  if (!QUALITIES[quality]) return state;
  return { ...state, quality };
}

export function setCamMode(state, mode) {
  if (!isCamMode(mode)) return state;
  const next = normalizeCamMode(mode);
  if (next === state.camMode) return state;
  return { ...state, camMode: next };
}

// Camera view prefs are console-only (no agent work): mirror, fill pane, digital zoom 1x–2x.
export function setCamView(state, patch) {
  if (!patch || typeof patch !== 'object') return state;
  const cur = state.camView || { mirror: false, fill: false, zoom: 100 };
  const next = {
    mirror: patch.mirror === undefined ? cur.mirror : !!patch.mirror,
    fill: patch.fill === undefined ? cur.fill : !!patch.fill,
    zoom: patch.zoom === undefined ? cur.zoom : Math.max(100, Math.min(200, Math.round(Number(patch.zoom) || 100))),
  };
  if (next.mirror === cur.mirror && next.fill === cur.fill && next.zoom === cur.zoom) return state;
  return { ...state, camView: next };
}

export function setWant(state, pane, on) {
  if (pane !== 'cam' && pane !== 'screen') return state;
  return { ...state, want: { ...state.want, [pane]: !!on } };
}

// One button: stop (or resume) both the camera and every remote screen at once.
export function setWantAll(state, on) {
  const value = !!on;
  if (!!state.want.cam === value && !!state.want.screen === value) return state;
  return { ...state, want: { cam: value, screen: value } };
}

// 'all' or an array of monitor indexes; invalid values fall back to 'all'.
export function setScreens(state, selection) {
  let next = 'all';
  if (Array.isArray(selection)) {
    const list = [...new Set(selection.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < 8))].sort((a, b) => a - b);
    next = list.length ? list.slice(0, 6) : 'all';
  }
  if (JSON.stringify(next) === JSON.stringify(state.screens)) return state;
  return { ...state, screens: next };
}

export function setSearch(state, query) {
  const next = String(query == null ? '' : query).slice(0, 64);
  if (next === state.search) return state;
  return { ...state, search: next };
}

export function setFilter(state, filter) {
  if (!FILTERS.includes(filter) || filter === state.filter) return state;
  return { ...state, filter };
}

// Rail/wall filtering: case-insensitive match over name, os, tags and note.
export function nodeMatches(node, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  const tags = Array.isArray(node.tags) ? node.tags.join(' ') : '';
  return [node.name, node.os, tags, node.note].some((s) => String(s || '').toLowerCase().includes(q));
}

export function visibleNodes(state) {
  const q = state.search || '';
  return state.nodes.filter((n) => {
    if (state.filter === 'online' && !n.online) return false;
    if (state.filter === 'offline' && n.online) return false;
    return nodeMatches(n, q);
  });
}

export function toggle(state, key) {
  if (!(key in state)) return state;
  return { ...state, [key]: !state[key] };
}

export function reduce(state, action) {
  switch (action && action.type) {
    case 'roster': return setRoster(state, action);
    case 'select': return selectNode(state, action.id);
    case 'focus': return setFocus(state, action.mode);
    case 'swap': return swapPanes(state);
    case 'quality': return setQuality(state, action.quality);
    case 'camMode': return setCamMode(state, action.mode);
    case 'camView': return setCamView(state, action.patch);
    case 'want': return setWant(state, action.pane, action.on);
    case 'wantAll': return setWantAll(state, action.on);
    case 'screens': return setScreens(state, action.screens);
    case 'toggle': return toggle(state, action.key);
    case 'search': return setSearch(state, action.query);
    case 'filter': return setFilter(state, action.filter);
    default: return state;
  }
}

// Screen indexes to show + request for a node: every monitor for 'all', else the picked subset.
export function nodeScreens(node) {
  return normalizeMonitors(node && node.monitors ? node.monitors : undefined);
}
export function visibleScreens(state, node) {
  if (!state.want.screen) return [];
  return resolveScreens(state.screens, nodeScreens(node));
}

// What the console asks the server/agent to stream for this state.
export function watchRequest(state, node = selectedNode(state)) {
  const q = QUALITIES[state.quality] || QUALITIES.lan;
  const screens = state.want.screen ? resolveScreens(state.screens, nodeScreens(node)) : [];
  return {
    nodeId: state.selectedId, cam: state.want.cam, screen: state.want.screen,
    screens, fps: q.fps, quality: state.quality, camMode: normalizeCamMode(state.camMode),
  };
}

export function selectedNode(state) {
  return state.nodes.find((n) => n.id === state.selectedId) || null;
}

// Persist only the parts the operator expects to keep across reloads.
export function serializeLayout(state) {
  return JSON.stringify({
    focus: state.focus, order: state.order, quality: state.quality,
    wallOpen: state.wallOpen, rightOpen: state.rightOpen, railOpen: state.railOpen, want: state.want,
    selectedId: state.selectedId, filter: state.filter, screens: state.screens,
    camMode: state.camMode, camView: state.camView,
  });
}

export function hydrateLayout(saved, base = initialState()) {
  let raw;
  try { raw = typeof saved === 'string' ? JSON.parse(saved) : saved; } catch { return base; }
  if (!raw || typeof raw !== 'object') return base;
  const next = { ...base };
  if (FOCUS_MODES.includes(raw.focus)) next.focus = raw.focus;
  if (Array.isArray(raw.order) && raw.order.length === 2 && raw.order.includes('cam') && raw.order.includes('screen')) next.order = raw.order;
  if (QUALITIES[raw.quality]) next.quality = raw.quality;
  if (isCamMode(raw.camMode)) next.camMode = normalizeCamMode(raw.camMode);
  if (raw.camView && typeof raw.camView === 'object') {
    next.camView = setCamView({ ...next, camView: { mirror: false, fill: false, zoom: 100 } }, raw.camView).camView;
  }
  if (typeof raw.wallOpen === 'boolean') next.wallOpen = raw.wallOpen;
  if (typeof raw.rightOpen === 'boolean') next.rightOpen = raw.rightOpen;
  if (typeof raw.railOpen === 'boolean') next.railOpen = raw.railOpen;
  if (raw.want && typeof raw.want === 'object') next.want = { cam: raw.want.cam !== false, screen: raw.want.screen !== false };
  if (typeof raw.selectedId === 'string') next.selectedId = raw.selectedId;
  if (FILTERS.includes(raw.filter)) next.filter = raw.filter;
  if (raw.screens === 'all' || Array.isArray(raw.screens)) next.screens = setScreens({ ...next, screens: null }, raw.screens).screens;
  return next;
}

// Box of the picture inside an <img> with object-fit: contain, in client coords (letterbox removed).
export function contentBox(rect, natural) {
  const rw = rect && rect.width, rh = rect && rect.height;
  if (!rw || !rh || !natural || !natural.width || !natural.height) return null;
  const scale = Math.min(rw / natural.width, rh / natural.height);
  const dw = natural.width * scale, dh = natural.height * scale;
  return { left: rect.left + (rw - dw) / 2, top: rect.top + (rh - dh) / 2, width: dw, height: dh };
}

// Map a pointer position inside an <img> with object-fit: contain to normalized 0..1 remote coords.
export function contentPoint(rect, natural, clientX, clientY) {
  const box = contentBox(rect, natural);
  const rw = rect && rect.width, rh = rect && rect.height;
  if (!box || !rw || !rh) return null;
  const x = (clientX - box.left) / box.width, y = (clientY - box.top) / box.height;
  if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  return { x: Math.round(x * 10000) / 10000, y: Math.round(y * 10000) / 10000 };
}
