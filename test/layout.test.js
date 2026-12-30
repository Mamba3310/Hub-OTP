import test from 'node:test';
import assert from 'node:assert/strict';
import {
  initialState, reduce, selectNode, setRoster, setFocus, swapPanes, setQuality, setWant, setWantAll,
  watchRequest, selectedNode, serializeLayout, hydrateLayout, contentPoint, contentBox, QUALITIES, FOCUS_MODES,
  setScreens, visibleScreens, nodeScreens,
  setSearch, setFilter, visibleNodes, nodeMatches,
  setCamMode, setCamView,
} from '../shared/layout.js';
import { CAM_MODES } from '../shared/cam.js';
import { QUALITY_PRESETS } from '../shared/protocol.js';

const node = (id, extra = {}) => ({ id, name: id.toUpperCase(), online: true, claimed: true, stats: {}, ...extra });

test('setRoster auto-selects the first node and keeps a valid selection', () => {
  let s = initialState();
  s = setRoster(s, { nodes: [node('a'), node('b')], pending: [] });
  assert.equal(s.selectedId, 'a');
  s = selectNode(s, 'b');
  assert.equal(s.selectedId, 'b');
  assert.equal(selectNode(s, 'missing'), s);
  s = setRoster(s, { nodes: [node('a')], pending: [] });
  assert.equal(s.selectedId, 'a');
  s = setRoster(s, { nodes: [], pending: [{ id: 'p', name: 'NEW' }] });
  assert.equal(s.selectedId, null);
  assert.equal(selectedNode(s), null);
});

test('focus, swap, quality and want reducers', () => {
  let s = initialState();
  assert.deepEqual(s.order, ['cam', 'screen']);
  s = setFocus(s, 'screen');
  assert.equal(s.focus, 'screen');
  assert.equal(setFocus(s, 'nope'), s);
  assert.equal(FOCUS_MODES.length, 3);
  assert.deepEqual(swapPanes(s).order, ['screen', 'cam']);
  s = setQuality(s, 'wan');
  assert.equal(s.quality, 'wan');
  assert.equal(setQuality(s, 'dialup'), s);
  s = setWant(s, 'cam', false);
  assert.equal(s.want.cam, false);
  assert.equal(s.want.screen, true);
  assert.equal(setWant(s, 'bogus', true), s);
  const unchanged = reduce(s, { type: 'unknown' });
  assert.equal(unchanged, s);
});

test('setWantAll stops cam + screen in one action and resumes both', () => {
  const monitors = [
    { index: 0, label: 'Screen 1', x: 0, y: 0, width: 1920, height: 1080, primary: true },
    { index: 1, label: 'Screen 2', x: 1920, y: 0, width: 2560, height: 1440, primary: false },
  ];
  let s = setRoster(initialState(), { nodes: [node('a', { monitors })], pending: [] });
  s = setScreens(s, [1]);
  s = setWantAll(s, false);
  assert.deepEqual(s.want, { cam: false, screen: false });
  assert.equal(setWantAll(s, false), s, 'already stopped is a no-op');
  const req = watchRequest(s);
  assert.deepEqual({ cam: req.cam, screen: req.screen, screens: req.screens }, { cam: false, screen: false, screens: [] });
  // Resume both, keep the picked monitor set.
  const back = reduce(s, { type: 'wantAll', on: true });
  assert.deepEqual(back.want, { cam: true, screen: true });
  assert.deepEqual(watchRequest(back).screens, [1]);
  // One pane off → stop all still turns the other off; resume turns both on.
  const half = setWant(initialState(), 'cam', false);
  assert.deepEqual(setWantAll(half, false).want, { cam: false, screen: false });
  assert.deepEqual(setWantAll(half, true).want, { cam: true, screen: true });
  // Stop-all survives a layout save/restore.
  assert.deepEqual(hydrateLayout(serializeLayout(s)).want, { cam: false, screen: false });
});

test('watchRequest carries the quality preset fps and selected node', () => {
  let s = initialState();
  s = setRoster(s, { nodes: [node('a')], pending: [] });
  assert.deepEqual(watchRequest(s), { nodeId: 'a', cam: true, screen: true, screens: [0], fps: QUALITIES.lan.fps, quality: 'lan', camMode: 'smooth' });
  s = setQuality(s, 'wan');
  s = setWant(s, 'cam', false);
  assert.deepEqual(watchRequest(s), { nodeId: 'a', cam: false, screen: true, screens: [0], fps: QUALITIES.wan.fps, quality: 'wan', camMode: 'smooth' });
});

test('QUALITIES mirrors the protocol presets and ultra reaches watchRequest', () => {
  assert.deepEqual(QUALITIES, QUALITY_PRESETS);
  let s = initialState();
  s = setRoster(s, { nodes: [node('a')], pending: [] });
  s = setQuality(s, 'ultra');
  assert.equal(s.quality, 'ultra');
  assert.deepEqual(watchRequest(s), { nodeId: 'a', cam: true, screen: true, screens: [0], fps: QUALITY_PRESETS.ultra.fps, quality: 'ultra', camMode: 'smooth' });
  assert.equal(hydrateLayout({ quality: 'ultra' }).quality, 'ultra');
});

test('serializeLayout/hydrateLayout round-trip and sanitize bad saved state', () => {
  let s = initialState();
  s = setRoster(s, { nodes: [node('a'), node('b')], pending: [] });
  s = selectNode(s, 'b');
  s = setFocus(s, 'cam');
  s = swapPanes(s);
  s = setQuality(s, 'wan');
  s = setWant(s, 'screen', false);
  const restored = hydrateLayout(serializeLayout(s));
  assert.equal(restored.selectedId, 'b');
  assert.equal(restored.focus, 'cam');
  assert.deepEqual(restored.order, ['screen', 'cam']);
  assert.equal(restored.quality, 'wan');
  assert.equal(restored.want.screen, false);
  assert.deepEqual(restored.nodes, []);
  assert.deepEqual(hydrateLayout('garbage'), initialState());
  assert.deepEqual(hydrateLayout({ focus: 'x', order: ['cam', 'cam'], quality: 'y', want: null }), initialState());
});

test('contentPoint maps clicks through object-fit: contain letterboxing', () => {
  const rect = { left: 100, top: 50, width: 800, height: 800 };
  const natural = { width: 1600, height: 800 }; // displayed 800x400, centered vertically at top 250
  assert.deepEqual(contentPoint(rect, natural, 500, 450), { x: 0.5, y: 0.5 });
  assert.equal(contentPoint(rect, natural, 500, 100), null); // letterbox bar above image
  assert.equal(contentPoint(rect, natural, 50, 450), null); // left of image
  assert.deepEqual(contentPoint(rect, natural, 100, 250), { x: 0, y: 0 });
  assert.equal(contentPoint(rect, null, 500, 450), null);
});

test('contentBox returns the visible picture rectangle the pointer overlay clamps to', () => {
  const rect = { left: 100, top: 50, width: 800, height: 800 };
  const natural = { width: 1600, height: 800 }; // 800x400 centred → top 250, bottom 650
  assert.deepEqual(contentBox(rect, natural), { left: 100, top: 250, width: 800, height: 400 });
  // The overlay clamps a point in the letterbox bar back onto the picture edge (same spot a click maps to).
  const bar = contentBox(rect, natural);
  const clampedX = Math.min(bar.left + bar.width, Math.max(bar.left, 500));
  const clampedY = Math.min(bar.top + bar.height, Math.max(bar.top, 100));
  assert.equal(clampedY, 250);
  assert.deepEqual(contentPoint(rect, natural, clampedX, clampedY), { x: 0.5, y: 0 });
  assert.equal(contentBox(rect, null), null);
  assert.equal(contentBox(null, natural), null);
});

test('search and filter narrow the node list and combine with each other', () => {
  let s = initialState();
  s = setRoster(s, {
    nodes: [
      node('a', { name: 'OFFICE-PC', os: 'win32', tags: ['vip', 'win11'] }),
      node('b', { name: 'LAB-MAC', os: 'darwin', online: false }),
      node('c', { name: 'LOBBY-CAM', os: 'linux', tags: ['cam'] }),
    ],
    pending: [],
  });
  assert.equal(visibleNodes(s).length, 3);
  s = setSearch(s, 'office');
  assert.deepEqual(visibleNodes(s).map((n) => n.id), ['a']);
  s = setSearch(s, 'VIP');
  assert.deepEqual(visibleNodes(s).map((n) => n.id), ['a']);
  s = setSearch(s, 'linux');
  assert.deepEqual(visibleNodes(s).map((n) => n.id), ['c']);
  s = setSearch(s, '');
  s = setFilter(s, 'offline');
  assert.deepEqual(visibleNodes(s).map((n) => n.id), ['b']);
  s = setSearch(s, 'office');
  assert.deepEqual(visibleNodes(s), []);
  s = setFilter(s, 'online');
  assert.deepEqual(visibleNodes(s).map((n) => n.id), ['a']);
  assert.equal(setFilter(s, 'bogus'), s);
  assert.equal(nodeMatches({ name: 'x' }, ''), true);
  assert.equal(nodeMatches({ name: 'x', tags: ['APAC'] }, 'apac'), true);
  assert.equal(setSearch(s, ' '.repeat(5)).search.length, 5);
  assert.equal(setSearch(s, 'x'.repeat(200)).search.length, 64);
});

test('filter persists through layout save/hydrate but search does not', () => {
  let s = initialState();
  s = setFilter(s, 'online');
  s = setSearch(s, 'secret');
  const restored = hydrateLayout(serializeLayout(s));
  assert.equal(restored.filter, 'online');
  assert.equal(restored.search, '');
  assert.equal(hydrateLayout({ filter: 'bogus' }).filter, 'all');
});

test('screen selection: all monitors by default, a single monitor or subset narrows watchRequest', () => {
  const monitors = [
    { index: 0, label: 'Screen 1', x: 0, y: 0, width: 1920, height: 1080, primary: true },
    { index: 1, label: 'Screen 2', x: 1920, y: 0, width: 2560, height: 1440, primary: false },
  ];
  let s = setRoster(initialState(), { nodes: [{ id: 'a', name: 'PC', online: true, monitors }], pending: [] });
  assert.deepEqual(watchRequest(s), { nodeId: 'a', cam: true, screen: true, screens: [0, 1], fps: QUALITIES.lan.fps, quality: 'lan', camMode: 'smooth' });
  assert.deepEqual(visibleScreens(s, selectedNode(s)), [0, 1]);
  s = setScreens(s, [1]);
  assert.deepEqual(watchRequest(s).screens, [1]);
  assert.deepEqual(visibleScreens(s, selectedNode(s)), [1]);
  assert.deepEqual(setScreens(s, [1]), s, 'same selection is a no-op');
  s = setScreens(s, []);
  assert.equal(s.screens, 'all');
  assert.deepEqual(setScreens(s, [9, 'x']).screens, 'all', 'nothing valid falls back to all');
  assert.deepEqual(setScreens(s, ['1', 0, 1]).screens, [0, 1]);
  // Screen stream off → nothing requested and nothing shown.
  let off = setWant(s, 'screen', false);
  assert.deepEqual(watchRequest(off).screens, []);
  assert.deepEqual(visibleScreens(off, selectedNode(off)), []);
  // Single-monitor / old agents without a monitors list still get screen 0.
  const bare = selectedNode(setRoster(initialState(), { nodes: [{ id: 'b', name: 'OLD', online: true }], pending: [] }));
  assert.equal(nodeScreens(bare).length, 1);
  assert.deepEqual(watchRequest(setRoster(initialState(), { nodes: [{ id: 'b', name: 'OLD', online: true }], pending: [] })).screens, [0]);
});

test('screen selection persists through layout save/hydrate', () => {
  let s = initialState();
  s = setScreens(s, [1]);
  const restored = hydrateLayout(serializeLayout(s));
  assert.deepEqual(restored.screens, [1]);
  assert.equal(hydrateLayout({ screens: 'all' }).screens, 'all');
  assert.equal(hydrateLayout({ screens: 'bogus' }).screens, 'all');
});

test('camera mode and view prefs reduce, request and persist', () => {
  let s = initialState();
  assert.equal(s.camMode, 'smooth');
  assert.deepEqual(s.camView, { mirror: false, fill: false, zoom: 100 });
  assert.deepEqual(Object.keys(CAM_MODES), ['smooth', 'balanced', 'hd', 'sharp']);
  s = setCamMode(s, 'sharp');
  assert.equal(s.camMode, 'sharp');
  assert.equal(setCamMode(s, 'bogus'), s);
  assert.equal(setCamMode(s, 'sharp'), s, 'same mode is a no-op');
  s = reduce(s, { type: 'camMode', mode: 'hd' });
  assert.equal(s.camMode, 'hd');
  const r = setRoster(s, { nodes: [node('a')], pending: [] });
  assert.equal(watchRequest(r).camMode, 'hd');
  // View prefs: console-only, clamped zoom, invalid values ignored.
  s = setCamView(r, { mirror: true, zoom: 500 });
  assert.deepEqual(s.camView, { mirror: true, fill: false, zoom: 200 });
  s = setCamView(s, { fill: true, zoom: 150 });
  assert.deepEqual(s.camView, { mirror: true, fill: true, zoom: 150 });
  assert.equal(setCamView(s, null), s);
  assert.equal(setCamView(s, { zoom: 999 }).camView.zoom, 200);
  assert.equal(setCamView(s, { zoom: 1 }).camView.zoom, 100);
  const restored = hydrateLayout(serializeLayout(s));
  assert.equal(restored.camMode, 'hd');
  assert.deepEqual(restored.camView, { mirror: true, fill: true, zoom: 150 });
  // Old saved layouts (no camera fields) fall back to defaults, bad values ignored.
  const old = hydrateLayout({ quality: 'lan' });
  assert.equal(old.camMode, 'smooth');
  assert.deepEqual(old.camView, { mirror: false, fill: false, zoom: 100 });
  assert.equal(hydrateLayout({ camMode: 'bogus' }).camMode, 'smooth');
  assert.deepEqual(hydrateLayout({ camView: { mirror: 'yes', zoom: 'x' } }).camView, { mirror: true, fill: false, zoom: 100 });
});
