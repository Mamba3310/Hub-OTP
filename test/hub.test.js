import test from 'node:test';
import assert from 'node:assert/strict';
import { Hub, normalizeQuality, aggregateQuality } from '../server/hub.js';
import { FakeConn } from '../test-support/helpers.js';
import { decodeFrame, encodeFrame, readFrameHeader } from '../shared/protocol.js';

function setup() {
  let seq = 0;
  const timers = [];
  const hub = new Hub({
    codeGen: () => ['ABC234', 'XYZ789', 'QWERTY'][seq++ % 3], now: () => 1000,
    schedule: (fn) => { timers.push(fn); return fn; }, cancelSchedule: (fn) => { const i = timers.indexOf(fn); if (i >= 0) timers.splice(i, 1); },
  });
  const runTimers = () => { while (timers.length) timers.shift()(); };
  const agent = new FakeConn();
  const consoleA = new FakeConn();
  const consoleB = new FakeConn();
  hub.addConn(agent); hub.addConn(consoleA); hub.addConn(consoleB);
  consoleA.inject({ t: 'hello', role: 'console' });
  consoleB.inject({ t: 'hello', role: 'console' });
  agent.inject({ t: 'hello', role: 'agent', name: 'OFFICE-PC', os: 'win32' });
  const reg = agent.sent.find((m) => m.t === 'registered');
  return { hub, agent, consoleA, consoleB, nodeId: reg.nodeId, code: reg.code, timers, runTimers };
}

test('agent registers and pending node is listed to consoles without its code', () => {
  const { agent, consoleA, nodeId, code } = setup();
  assert.equal(code, 'ABC234');
  const rosters = consoleA.sent.filter((m) => m.t === 'roster');
  const last = rosters[rosters.length - 1];
  assert.deepEqual(last.pending, [{ id: nodeId, name: 'OFFICE-PC', os: 'win32' }]);
  assert.deepEqual(last.nodes, []);
  assert.equal(JSON.stringify(last).includes(code), false);
  assert.equal(agent.sent.filter((m) => m.t === 'roster').length, 0);
});

test('claim pairs the node by code; wrong code errors', () => {
  const { agent, consoleA, nodeId } = setup();
  consoleA.inject({ t: 'claim', code: 'ZZZZZZ' });
  assert.equal(consoleA.sent.pop().code, 'no_such_code');
  consoleA.inject({ t: 'claim', code: 'abc234' });
  assert.deepEqual(consoleA.sent.find((m) => m.t === 'claimed'), { t: 'claimed', nodeId });
  const roster = consoleA.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(roster.nodes.length, 1);
  assert.equal(roster.nodes[0].id, nodeId);
  assert.equal(roster.nodes[0].claimed, true);
  assert.deepEqual(roster.pending, []);
});

test('watch aggregates wants across consoles and releases send new watchset', () => {
  const { agent, consoleA, consoleB, nodeId } = setup();
  agent.take();
  consoleA.inject({ t: 'watch', nodeId, cam: true, screen: true, fps: 12, quality: 'lan' });
  assert.deepEqual(agent.sent.pop(), { t: 'watchset', cam: true, screen: true, screens: [0], fps: 12, quality: 'lan' });
  // Second console asking for less does not change the aggregate; no redundant watchset is sent.
  consoleB.inject({ t: 'watch', nodeId, cam: false, screen: true, fps: 5, quality: 'wan' });
  assert.equal(agent.sent.length, 0);
  // When A drops cam, aggregate call falls to B's fps and stays on A's lan quality until it also drops.
  consoleA.inject({ t: 'watch', nodeId, cam: false, screen: true, fps: 12, quality: 'wan' });
  assert.deepEqual(agent.sent.pop(), { t: 'watchset', cam: false, screen: true, screens: [0], fps: 12, quality: 'wan' });
  consoleA.inject({ t: 'release', nodeId });
  assert.deepEqual(agent.sent.pop(), { t: 'watchset', cam: false, screen: true, screens: [0], fps: 5, quality: 'wan' });
  consoleB.inject({ t: 'release', nodeId });
  assert.deepEqual(agent.sent.pop(), { t: 'watchset', cam: false, screen: false, screens: [], fps: 8, quality: 'lan' });
});

test('binary frames are relayed only to consoles watching the node', () => {
  const { agent, consoleA, consoleB, nodeId } = setup();
  const frame = Buffer.from([1, 2, 3, 4]);
  agent.emit('binary', frame);
  assert.equal(consoleA.binaries.length, 0);
  consoleA.inject({ t: 'watch', nodeId });
  agent.emit('binary', frame);
  assert.equal(consoleA.binaries.length, 1);
  assert.deepEqual(consoleA.binaries[0], frame);
  assert.equal(consoleB.binaries.length, 0);
});

test('input and cmd relay to the agent; offline/unknown targets get errors', () => {
  const { agent, consoleA, nodeId } = setup();
  agent.take();
  consoleA.inject({ t: 'input', nodeId, ev: { kind: 'move', x: 0.1, y: 0.2 } });
  assert.deepEqual(agent.sent.pop(), { t: 'input', nodeId, ev: { kind: 'move', x: 0.1, y: 0.2 } });
  consoleA.inject({ t: 'cmd', nodeId, id: 'c1', name: 'shell', args: { command: 'whoami' } });
  assert.equal(agent.sent.pop().t, 'cmd');
  consoleA.inject({ t: 'input', nodeId: 'nope', ev: {} });
  assert.equal(consoleA.sent.pop().code, 'offline');
  agent.close();
  assert.equal(agent.online, undefined);
  consoleA.inject({ t: 'input', nodeId, ev: {} });
  assert.equal(consoleA.sent.pop().code, 'offline');
});

test('cmdResult and chat broadcast to watchers; chat reaches the agent; stats update roster', () => {
  const { agent, consoleA, consoleB, nodeId } = setup();
  consoleA.inject({ t: 'claim', code: 'ABC234' });
  agent.inject({ t: 'stats', stats: { cpu: 42, mem: 55, fpsCam: 8 } });
  const roster = consoleA.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(roster.nodes[0].stats.cpu, 42);
  consoleA.inject({ t: 'watch', nodeId });
  agent.take(); consoleA.take(); consoleB.take();
  agent.inject({ t: 'cmdResult', id: 'c1', ok: true, data: { stdout: 'ok' } });
  const res = consoleA.sent.filter((m) => m.t === 'cmdResult').pop();
  assert.equal(res.nodeId, nodeId);
  assert.equal(res.data.stdout, 'ok');
  consoleA.inject({ t: 'chat', nodeId, text: 'hello remote' });
  const toAgent = agent.sent.pop();
  assert.equal(toAgent.t, 'chat');
  assert.equal(toAgent.from, 'operator');
  const toConsole = consoleA.sent.pop();
  assert.equal(toConsole.t, 'chat');
  assert.equal(toConsole.text, 'hello remote');
  assert.equal(consoleB.sent.filter((m) => m.t === 'chat').length, 0);
  agent.inject({ t: 'chat', text: 'hi back' });
  const back = consoleA.sent.pop();
  assert.equal(back.from, 'agent');
  assert.equal(back.text, 'hi back');
});

test('agent disconnect: reconnecting first, offline only after the grace window; watchers kept for resume', () => {
  const { hub, agent, consoleA, nodeId, runTimers } = setup();
  consoleA.inject({ t: 'claim', code: 'ABC234' });
  consoleA.inject({ t: 'watch', nodeId });
  consoleA.take();
  agent.close();
  // Inside the grace window: not offline yet, no error toast, roster says reconnecting.
  const mid = consoleA.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(mid.nodes[0].online, false);
  assert.equal(mid.nodes[0].reconnecting, true);
  assert.equal(consoleA.sent.some((m) => m.t === 'error'), false);
  assert.equal(hub.recentAudit(20).some((e) => e.type === 'node.offline'), false);
  runTimers();
  const err = consoleA.sent.find((m) => m.t === 'error');
  assert.equal(err.code, 'offline');
  const roster = consoleA.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(roster.nodes[0].online, false);
  assert.equal(roster.nodes[0].reconnecting, false);
  const stored = hub.nodes.get(nodeId);
  assert.equal(stored.online, false);
  // Watchers are kept so the console resumes by itself when the agent comes back.
  assert.equal(stored.watchers.size, 1);
  assert.ok(hub.recentAudit(20).some((e) => e.type === 'node.offline'));
});


test('pairing locks a console after repeated wrong codes and unlocks after timeout', () => {
  let clock = 1000;
  const hub = new Hub({ now: () => clock, codeGen: () => 'ABC234' });
  const agent = new FakeConn();
  const con = new FakeConn();
  hub.addConn(agent); hub.addConn(con);
  con.inject({ t: 'hello', role: 'console' });
  agent.inject({ t: 'hello', role: 'agent', name: 'PC' });
  for (let i = 0; i < 4; i++) {
    con.inject({ t: 'claim', code: 'ZZZZZZ' });
    assert.equal(con.sent.pop().code, 'no_such_code');
  }
  con.inject({ t: 'claim', code: 'ZZZZZZ' });
  assert.equal(con.sent.pop().code, 'locked');
  // Even the correct code is refused while locked.
  con.inject({ t: 'claim', code: 'ABC234' });
  const locked = con.sent.pop();
  assert.equal(locked.code, 'locked');
  assert.match(locked.message, /retry in 30s/);
  clock += 30000;
  con.inject({ t: 'claim', code: 'ABC234' });
  assert.equal(con.sent.find((m) => m.t === 'claimed').nodeId, hub.nodes.keys().next().value);
});

test('meta edits update roster (tags, note, rename) and survive into a new hub state', () => {
  const { hub, agent, consoleA, nodeId } = setup();
  consoleA.inject({ t: 'claim', code: 'ABC234' });
  consoleA.take();
  consoleA.inject({ t: 'meta', nodeId, tags: [' office ', 'VIP', 'office', ''], note: 'needs driver' });
  const roster = consoleA.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(roster.nodes[0].name, 'OFFICE-PC');
  assert.deepEqual(roster.nodes[0].tags, ['office', 'VIP']);
  assert.equal(roster.nodes[0].note, 'needs driver');
  consoleA.inject({ t: 'meta', nodeId, name: 'DESK-02' });
  const renamed = consoleA.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(renamed.nodes[0].name, 'DESK-02');
  assert.deepEqual(renamed.nodes[0].tags, ['office', 'VIP']);
  consoleA.inject({ t: 'meta', nodeId: 'missing', note: 'x' });
  assert.equal(consoleA.sent.pop().code, 'no_such_node');

  const saved = JSON.parse(JSON.stringify(hub.toState()));
  const hub2 = new Hub({ state: saved });
  const agent2 = new FakeConn();
  const con2 = new FakeConn();
  hub2.addConn(agent2); hub2.addConn(con2);
  con2.inject({ t: 'hello', role: 'console' });
  agent2.inject({ t: 'hello', role: 'agent', name: 'desk-02' });
  const code2 = agent2.sent.find((m) => m.t === 'registered').code;
  con2.inject({ t: 'claim', code: code2 });
  const roster2 = con2.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(roster2.nodes[0].name, 'DESK-02');
  assert.deepEqual(roster2.nodes[0].tags, ['office', 'VIP']);
  assert.equal(roster2.nodes[0].note, 'needs driver');
});

test('binary frames are relayed raw to watchers and as throttled thumbnails to other consoles', () => {
  let clock = 5000;
  const hub = new Hub({ now: () => clock, codeGen: () => 'ABC234', thumbEvery: 3000 });
  const agent = new FakeConn();
  const watcher = new FakeConn();
  const other = new FakeConn();
  for (const c of [agent, watcher, other]) hub.addConn(c);
  watcher.inject({ t: 'hello', role: 'console' });
  other.inject({ t: 'hello', role: 'console' });
  agent.inject({ t: 'hello', role: 'agent', name: 'CAM-PC', mac: '00:1A:2B:3C:4D:5E' });
  const nodeId = agent.sent.find((m) => m.t === 'registered').nodeId;
  const regRoster = watcher.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(regRoster.pending[0].name, 'CAM-PC');
  watcher.inject({ t: 'claim', code: 'ABC234' });
  watcher.inject({ t: 'watch', nodeId });
  const macRoster = watcher.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(macRoster.nodes[0].mac, '00:1A:2B:3C:4D:5E');
  watcher.take(); other.take();

  const frame = Buffer.from(encodeFrame({ k: 'screen', w: 800, h: 600, seq: 1 }, new Uint8Array([0xff, 0xd8, 0xff, 0xd9])));
  agent.emit('binary', frame);
  assert.equal(watcher.binaries.length, 1);
  assert.equal(watcher.binaries[0], frame);
  assert.equal(other.binaries.length, 1);
  const thumb = decodeFrame(other.binaries[0]);
  assert.equal(thumb.header.nodeId, nodeId);
  assert.equal(thumb.header.thumb, true);
  assert.equal(thumb.header.k, 'screen');
  assert.deepEqual(Array.from(thumb.payload), [0xff, 0xd8, 0xff, 0xd9]);

  // Within the throttle window only the watcher gets frames.
  agent.emit('binary', frame);
  assert.equal(watcher.binaries.length, 2);
  assert.equal(other.binaries.length, 1);
  clock += 3000;
  agent.emit('binary', frame);
  assert.equal(other.binaries.length, 2);
});

test('audit log records pair, cmd, meta and offline events and caps its size', () => {
  const { hub, agent, consoleA, nodeId, runTimers } = setup();
  consoleA.inject({ t: 'claim', code: 'ABC234' });
  consoleA.inject({ t: 'cmd', nodeId, id: 'c1', name: 'shell', args: { command: 'whoami' } });
  assert.equal(consoleA.sent.some((m) => m.t === 'audit' && m.entry.type === 'cmd' && m.entry.text.includes('whoami')), true);
  agent.close();
  runTimers();
  const types = hub.recentAudit(100).map((e) => e.type);
  assert.ok(types.includes('node.online'));
  assert.ok(types.includes('pair'));
  assert.ok(types.includes('cmd'));
  assert.ok(types.includes('node.offline'));
  assert.equal(hub.recentAudit(2).length, 2);
  const entry = hub.recentAudit(1)[0];
  assert.equal(entry.type, 'node.offline');
  assert.equal(entry.nodeName, 'OFFICE-PC');
  assert.equal(typeof entry.ts, 'number');
  // Ring buffer cap.
  const small = new Hub({ auditSize: 3, now: () => 1 });
  for (let i = 0; i < 6; i++) small.recordAudit('x', null, 'e' + i);
  assert.equal(small.audit.length, 3);
  assert.deepEqual(small.recentAudit(10).map((e) => e.text), ['e3', 'e4', 'e5']);
});

test('older agents get an update offer after registering; current/opted-out agents do not', () => {
  const hub = new Hub({ codeGen: () => 'ABC234', serverVersion: '0.4.0' });
  const agent = new FakeConn();
  hub.addConn(agent);
  agent.inject({ t: 'hello', role: 'agent', name: 'OLD-PC', appVersion: '0.2.0', autoUpdate: true });
  const types = agent.sent.map((m) => m.t);
  assert.deepEqual(types.slice(0, 2), ['registered', 'update']);
  const offer = agent.sent[1];
  assert.equal(offer.version, '0.4.0');
  assert.match(offer.notes, /0\.2\.0/);

  const hub2 = new Hub({ codeGen: () => 'ABC234', serverVersion: '0.4.0' });
  const current = new FakeConn();
  hub2.addConn(current);
  current.inject({ t: 'hello', role: 'agent', name: 'NEW-PC', appVersion: '0.4.0' });
  assert.deepEqual(current.sent.map((m) => m.t), ['registered']);

  const hub3 = new Hub({ codeGen: () => 'ABC234', serverVersion: '0.4.0' });
  const optedOut = new FakeConn();
  hub3.addConn(optedOut);
  optedOut.inject({ t: 'hello', role: 'agent', name: 'LOCKED-PC', appVersion: '0.2.0', autoUpdate: false });
  assert.deepEqual(optedOut.sent.map((m) => m.t), ['registered']);

  // No serverVersion configured (bare Hub) → never announces.
  const { agent: bareAgent } = setup();
  assert.equal(bareAgent.sent.some((m) => m.t === 'update'), false);
});

test('roster exposes agent appVersion and update cmd is audited as node.update', () => {
  const hub = new Hub({ codeGen: () => 'ABC234' });
  const ag = new FakeConn();
  const con = new FakeConn();
  hub.addConn(con); hub.addConn(ag);
  con.inject({ t: 'hello', role: 'console' });
  ag.inject({ t: 'hello', role: 'agent', name: 'OFFICE-PC', appVersion: '0.3.0' });
  const reg = ag.sent.find((m) => m.t === 'registered');
  con.inject({ t: 'claim', code: 'ABC234' });
  let roster = con.sent.filter((m) => m.t === 'roster' && m.nodes.length).pop();
  assert.equal(roster.nodes[0].appVersion, '0.3.0');
  ag.inject({ t: 'stats', stats: { appVersion: '0.3.1', cpu: 5 } });
  roster = con.sent.filter((m) => m.t === 'roster' && m.nodes.length && m.nodes[0].appVersion === '0.3.1').pop();
  assert.equal(roster.nodes[0].appVersion, '0.3.1');
  ag.take();
  con.inject({ t: 'cmd', nodeId: reg.nodeId, id: 'u1', name: 'update', args: { version: '0.4.0' } });
  assert.equal(ag.sent.pop().name, 'update');
  assert.ok(hub.recentAudit(10).some((e) => e.type === 'node.update' && e.text.includes('update requested')));
});

test('tray/banner ui prefs ride stats.ui to the console and the ui cmd relays to the agent', () => {
  const { agent, consoleA, nodeId } = setup();
  consoleA.inject({ t: 'claim', code: 'ABC234' });
  agent.inject({ t: 'stats', stats: { cpu: 5, ui: { tray: false, banner: true, paused: false } } });
  const roster = consoleA.sent.filter((m) => m.t === 'roster' && m.nodes.length).pop();
  assert.deepEqual(roster.nodes[0].stats.ui, { tray: false, banner: true, paused: false });
  agent.take();
  consoleA.inject({ t: 'cmd', nodeId, id: 'c1', name: 'ui', args: { banner: false } });
  const relayed = agent.sent.pop();
  assert.equal(relayed.t, 'cmd');
  assert.equal(relayed.name, 'ui');
  assert.deepEqual(relayed.args, { banner: false });
  agent.inject({ t: 'cmdResult', id: 'c1', ok: true, data: { ui: { tray: false, banner: false } } });
  const res = consoleA.sent.filter((m) => m.t === 'cmdResult').pop();
  assert.deepEqual(res.data.ui, { tray: false, banner: false });
});

test('chat is persisted per node and replayed in roster to new consoles / restarted hubs', () => {
  let state = null;
  const hub = new Hub({ codeGen: () => 'ABC234', onChange: (h) => { state = h.toState(); } });
  const agent = new FakeConn();
  const con = new FakeConn();
  hub.addConn(agent); hub.addConn(con);
  con.inject({ t: 'hello', role: 'console' });
  agent.inject({ t: 'hello', role: 'agent', name: 'CHAT-PC' });
  const reg = agent.sent.find((m) => m.t === 'registered');
  con.inject({ t: 'claim', code: reg.code });
  con.inject({ t: 'chat', nodeId: reg.nodeId, text: 'hello node' });
  agent.inject({ t: 'chat', text: 'hello console' });
  assert.ok(state && state.chats['chat-pc'].length === 2);
  assert.equal(state.chats['chat-pc'][0].text, 'hello node');
  assert.equal(state.chats['chat-pc'][1].from, 'agent');

  const hub2 = new Hub({ state });
  const con2 = new FakeConn();
  hub2.addConn(con2);
  con2.inject({ t: 'hello', role: 'console' });
  const a2 = new FakeConn();
  hub2.addConn(a2);
  a2.inject({ t: 'hello', role: 'agent', name: 'CHAT-PC' });
  const reg2 = a2.sent.find((m) => m.t === 'registered');
  con2.inject({ t: 'claim', code: reg2.code });
  const roster2 = con2.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(roster2.nodes[0].chat.length, 2);
  assert.equal(roster2.nodes[0].chat[1].text, 'hello console');
});

test('quality presets aggregate: all-LOW → low, mixed → highest requested, bad value → lan', () => {
  assert.equal(normalizeQuality('low'), 'low');
  assert.equal(normalizeQuality('WAN'), 'wan');
  assert.equal(normalizeQuality('garbage'), 'lan');
  assert.equal(normalizeQuality(undefined), 'lan');
  assert.equal(aggregateQuality(['low', 'low']), 'low');
  assert.equal(aggregateQuality(['low', 'wan']), 'wan');
  assert.equal(aggregateQuality(['low', 'lan']), 'lan');
  assert.equal(normalizeQuality('ULTRA'), 'ultra');
  assert.equal(aggregateQuality(['low', 'wan', 'lan']), 'lan');
  assert.equal(aggregateQuality(['lan', 'ultra']), 'ultra');
  assert.equal(aggregateQuality([]), 'lan');

  const { hub, agent, consoleA, consoleB, nodeId } = setup();
  agent.take();
  consoleA.inject({ t: 'watch', nodeId, cam: true, screen: true, fps: 3, quality: 'low' });
  assert.deepEqual(agent.sent.pop(), { t: 'watchset', cam: true, screen: true, screens: [0], fps: 3, quality: 'low' });
  consoleB.inject({ t: 'watch', nodeId, cam: false, screen: true, fps: 5, quality: 'wan' });
  assert.deepEqual(agent.sent.pop(), { t: 'watchset', cam: true, screen: true, screens: [0], fps: 5, quality: 'wan' });
  consoleA.inject({ t: 'watch', nodeId, cam: true, screen: false, fps: 3, quality: 'garbage' });
  assert.deepEqual(agent.sent.pop(), { t: 'watchset', cam: true, screen: true, screens: [0], fps: 5, quality: 'lan' });
  assert.equal(hub.nodes.get(nodeId).want.quality, 'lan');
  // An ULTRA watcher outranks everyone and carries the highest fps.
  consoleA.inject({ t: 'watch', nodeId, cam: true, screen: true, fps: 25, quality: 'ultra' });
  assert.deepEqual(agent.sent.pop(), { t: 'watchset', cam: true, screen: true, screens: [0], fps: 25, quality: 'ultra' });
  assert.equal(hub.nodes.get(nodeId).want.quality, 'ultra');
});

test('a backed-up watcher keeps receiving camera frames while screen frames are dropped', () => {
  const { hub, agent, consoleA, nodeId } = setup();
  consoleA.inject({ t: 'watch', nodeId, cam: true, screen: true, screens: [0, 1] });
  const cam = encodeFrame({ k: 'cam', m: 0, w: 640, h: 360 }, Buffer.from([1, 2, 3]));
  const screen = encodeFrame({ k: 'screen', m: 0, w: 1920, h: 1080 }, Buffer.from([4, 5, 6]));
  // Halfway up the budget: screen frames (big) yield, camera frames (small) still go out.
  consoleA.bufferedBytes = Math.round(hub.slowWatcherBytes / 2) + 1024;
  agent.emit('binary', cam);
  agent.emit('binary', screen);
  assert.equal(consoleA.binaries.length, 1, 'cam frame relayed, screen frame held back');
  assert.equal(readFrameHeader(consoleA.binaries[0]).k, 'cam');
  // Past the full budget even the camera frames are dropped until the socket drains.
  consoleA.bufferedBytes = hub.slowWatcherBytes + 1024;
  agent.emit('binary', cam);
  assert.equal(consoleA.binaries.length, 1);
  consoleA.bufferedBytes = 1024;
  agent.emit('binary', cam);
  agent.emit('binary', screen);
  assert.equal(consoleA.binaries.length, 3, 'both streams resume once the socket drains');
});

test('frames are dropped for a watcher whose socket is backed up', () => {
  const { agent, consoleA, nodeId } = setup();
  consoleA.inject({ t: 'watch', nodeId });
  const frame = Buffer.from([1, 2, 3]);
  agent.emit('binary', frame);
  assert.equal(consoleA.binaries.length, 1);
  consoleA.bufferedBytes = 8 * 1024 * 1024;
  agent.emit('binary', frame);
  assert.equal(consoleA.binaries.length, 1);
  consoleA.bufferedBytes = 1024;
  agent.emit('binary', frame);
  assert.equal(consoleA.binaries.length, 2);
});

test('a paired node rejoins claimed after reconnecting (agent restart / auto-update) and keeps its history', () => {
  let state = null;
  const hub = new Hub({ codeGen: () => 'ABC234', onChange: (h) => { state = h.toState(); } });
  const agent = new FakeConn();
  const con = new FakeConn();
  hub.addConn(agent); hub.addConn(con);
  con.inject({ t: 'hello', role: 'console' });
  agent.inject({ t: 'hello', role: 'agent', name: 'STICKY-PC', appVersion: '0.2.0' });
  con.inject({ t: 'claim', code: 'ABC234' });
  assert.equal(state.meta['sticky-pc'].claimed, true);
  agent.inject({ t: 'chat', nodeId: undefined, text: 'before update' });
  con.inject({ t: 'chat', nodeId: agent.sent.find((m) => m.t === 'registered').nodeId, text: 'from operator' });

  // Agent process restarts with the same name (no claim from the console this time).
  let seq2 = 0;
  const hub2 = new Hub({ state, serverVersion: '0.3.0', codeGen: () => ['ZZZ999', 'YYY888'][seq2++ % 2] });
  const agent2 = new FakeConn();
  const con2 = new FakeConn();
  hub2.addConn(agent2); hub2.addConn(con2);
  con2.inject({ t: 'hello', role: 'console' });
  agent2.inject({ t: 'hello', role: 'agent', name: 'STICKY-PC', appVersion: '0.2.0' });
  const roster = con2.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(roster.nodes.length, 1);
  assert.equal(roster.nodes[0].name, 'STICKY-PC');
  assert.equal(roster.nodes[0].claimed, true);
  assert.equal(roster.nodes[0].chat.length, 2);
  assert.equal(roster.pending.length, 0);
  // Fresh node names still require pairing.
  const other = new FakeConn();
  hub2.addConn(other);
  other.inject({ t: 'hello', role: 'agent', name: 'BRAND-NEW' });
  const r2 = con2.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(r2.pending.length, 1);
});

test('claim pairs a pending node by nodeId without knowing its code', () => {
  const { consoleA, nodeId, code } = setup();
  consoleA.inject({ t: 'claim', nodeId });
  assert.deepEqual(consoleA.sent.find((m) => m.t === 'claimed'), { t: 'claimed', nodeId });
  const roster = consoleA.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(roster.nodes.length, 1);
  assert.equal(roster.nodes[0].claimed, true);
  assert.deepEqual(roster.pending, []);
  assert.equal(JSON.stringify(roster).includes(code), false);
});

test('claim by unknown nodeId fails like a wrong code and records audit', () => {
  const { hub, consoleA } = setup();
  consoleA.inject({ t: 'claim', nodeId: 'nope' });
  const err = consoleA.sent.pop();
  assert.equal(err.code, 'no_such_code');
  assert.match(err.message, /NOPE/);
  assert.equal(hub.audit.some((e) => e.type === 'pair.failed'), true);
});

test('claim by nodeId still counts toward the wrong-attempt lock', () => {
  const { consoleA } = setup();
  for (let i = 0; i < 5; i++) consoleA.inject({ t: 'claim', nodeId: 'nope' + i });
  const err = consoleA.sent.pop();
  assert.equal(err.code, 'locked');
});

test('reconnect inside the grace window keeps node id, code, pairing and watchers, and resumes the stream', () => {
  const { hub, agent, consoleA, nodeId, code, timers, runTimers } = setup();
  consoleA.inject({ t: 'claim', code: 'ABC234' });
  consoleA.inject({ t: 'watch', nodeId, cam: true, screen: true, screens: [0], fps: 12, quality: 'lan' });
  agent.take(); consoleA.take();
  agent.close();
  // Mid-grace the roster says reconnecting (not a brand-new pending node, no duplicate entry).
  const mid = consoleA.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(mid.nodes.length, 1);
  assert.equal(mid.nodes[0].id, nodeId);
  assert.equal(mid.nodes[0].reconnecting, true);
  assert.equal(mid.pending.length, 0);

  // Same agent name reconnects before the grace timer fires.
  const agent2 = new FakeConn();
  hub.addConn(agent2);
  agent2.inject({ t: 'hello', role: 'agent', name: 'OFFICE-PC', os: 'win32', monitors: [{ index: 0, width: 1920, height: 1080, primary: true }] });
  const reg = agent2.sent.find((m) => m.t === 'registered');
  assert.equal(reg.nodeId, nodeId, 'same node id across reconnects');
  assert.equal(reg.code, code, 'same pairing code across reconnects');
  // The old console watcher is still attached, so the hub re-sends watchset by itself.
  assert.deepEqual(agent2.sent.find((m) => m.t === 'watchset'), { t: 'watchset', cam: true, screen: true, screens: [0], fps: 12, quality: 'lan' });
  // Only one node exists and it is online again; the pending grace timer is cancelled.
  assert.equal(hub.nodes.size, 1);
  assert.equal(hub.nodes.get(nodeId).online, true);
  assert.equal(hub.nodes.get(nodeId).reconnecting, false);
  assert.equal(hub.nodes.get(nodeId).claimed, true);
  const roster = consoleA.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(roster.nodes.length, 1);
  assert.equal(roster.nodes[0].online, true);
  assert.equal(runTimers.length >= 0 && hub.recentAudit(50).filter((e) => e.type === 'node.offline').length, 0);
  // Closing the superseded old socket again must not knock the fresh connection offline.
  agent.close();
  runTimers();
  assert.equal(hub.nodes.get(nodeId).online, true);
});

test('offline audit names the close reason once the grace window expires', () => {
  const { hub, agent, consoleA, nodeId, runTimers } = setup();
  consoleA.inject({ t: 'claim', code: 'ABC234' });
  consoleA.inject({ t: 'watch', nodeId });
  agent.take();
  agent.closeCode = 1006;
  agent.transportError = 'ECONNRESET';
  agent.close();
  runTimers();
  const offline = hub.recentAudit(50).find((e) => e.type === 'node.offline');
  assert.ok(offline);
  assert.match(offline.text, /ws code 1006/);
  assert.match(offline.text, /ECONNRESET/);
  const err = consoleA.sent.find((m) => m.t === 'error');
  assert.equal(err.code, 'offline');
});

test('multi-monitor: hello monitors reach the roster, watch screens aggregate and frames filter per monitor', () => {
  const hub = new Hub({ codeGen: () => 'ABC234', now: () => 1000 });
  const agent = new FakeConn();
  const conA = new FakeConn();
  const conB = new FakeConn();
  for (const c of [agent, conA, conB]) { hub.addConn(c); }
  conA.inject({ t: 'hello', role: 'console' });
  conB.inject({ t: 'hello', role: 'console' });
  const mons = [
    { index: 0, label: 'Left', x: 0, y: 0, width: 1920, height: 1080, primary: true },
    { index: 1, label: 'Right', x: 1920, y: 0, width: 2560, height: 1440, primary: false },
  ];
  agent.inject({ t: 'hello', role: 'agent', name: 'MULTI-PC', monitors: mons });
  const reg = agent.sent.find((m) => m.t === 'registered');
  conA.inject({ t: 'claim', code: reg.code });
  const roster = conA.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(roster.nodes[0].monitors.length, 2);
  assert.equal(roster.nodes[0].monitors[1].label, 'Right');
  agent.take();

  // A asks for monitor 1 only; B asks for all monitors (default).
  conA.inject({ t: 'watch', nodeId: reg.nodeId, cam: false, screen: true, screens: [1], fps: 10, quality: 'lan' });
  assert.deepEqual(agent.sent.pop(), { t: 'watchset', cam: false, screen: true, screens: [1], fps: 10, quality: 'lan' });
  conB.inject({ t: 'watch', nodeId: reg.nodeId, cam: true, screen: true, screens: [0, 1], fps: 6, quality: 'wan' });
  assert.deepEqual(agent.sent.pop(), { t: 'watchset', cam: true, screen: true, screens: [0, 1], fps: 10, quality: 'lan' });
  // Dropping B's screens back to 0 narrows camera too; A still wants monitor 1, so the union stays [0,1].
  conB.inject({ t: 'watch', nodeId: reg.nodeId, cam: false, screen: true, screens: [0], fps: 6, quality: 'wan' });
  assert.deepEqual(agent.sent.pop(), { t: 'watchset', cam: false, screen: true, screens: [0, 1], fps: 10, quality: 'lan' });

  const frame = (k, m) => Buffer.from(encodeFrame({ k, m, w: 100, h: 100, seq: 1 }, new Uint8Array([1, 2, 3])));
  agent.emit('binary', frame('screen', 1));
  assert.equal(conA.binaries.length, 1, 'A gets monitor 1');
  assert.equal(conB.binaries.length, 0, 'B narrowed to monitor 0 only');
  agent.emit('binary', frame('screen', 0));
  assert.equal(conA.binaries.length, 1, 'A did not ask for monitor 0');
  assert.equal(conB.binaries.length, 1, 'B asked for monitor 0');
  agent.emit('binary', frame('cam', 0));
  assert.equal(conA.binaries.length, 1, 'A has cam off');
  assert.equal(conB.binaries.length, 1, 'B has cam off as well');

  // Stats can announce a monitor change; the agent gets a fresh watchset for the new list.
  agent.take();
  agent.inject({ t: 'stats', stats: { cpu: 1, monitors: [mons[0]] } });
  const ro = conA.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(ro.nodes[0].monitors.length, 1);
  const ws = agent.sent.find((m) => m.t === 'watchset');
  assert.deepEqual(ws.screens, [0]);
});

test('screen false in watch sends no screen indexes; invalid screen picks fall back to screen 0', () => {
  const { agent, consoleA, nodeId } = setup();
  agent.take();
  consoleA.inject({ t: 'watch', nodeId, cam: true, screen: false, fps: 8, quality: 'lan' });
  assert.deepEqual(agent.sent.pop(), { t: 'watchset', cam: true, screen: false, screens: [], fps: 8, quality: 'lan' });
  consoleA.inject({ t: 'watch', nodeId, cam: true, screen: true, screens: [7], fps: 8, quality: 'lan' });
  assert.deepEqual(agent.sent.pop().screens, [0]);
});

test('camera mode is aggregated across watchers and omitted for legacy consoles', () => {
  const { agent, consoleA, consoleB, nodeId } = setup();
  agent.take();
  // Legacy console (no camMode) keeps the old watchset shape.
  consoleA.inject({ t: 'watch', nodeId, cam: true, screen: true, fps: 8, quality: 'lan' });
  assert.deepEqual(agent.sent.pop(), { t: 'watchset', cam: true, screen: true, screens: [0], fps: 8, quality: 'lan' });
  // New console adds camMode; highest ranked mode wins between watchers.
  consoleA.inject({ t: 'watch', nodeId, cam: true, screen: true, fps: 8, quality: 'lan', camMode: 'smooth' });
  assert.equal(agent.sent.pop().camMode, 'smooth');
  consoleB.inject({ t: 'watch', nodeId, cam: true, screen: true, fps: 8, quality: 'lan', camMode: 'hd' });
  assert.equal(agent.sent.pop().camMode, 'hd');
  agent.take();
  // A asks for balanced (rank 2): B's hd still wins, so the aggregate is unchanged and nothing is sent.
  consoleA.inject({ t: 'watch', nodeId, cam: true, screen: true, fps: 8, quality: 'lan', camMode: 'balanced' });
  assert.equal(agent.sent.length, 0, 'no watchset when aggregate is unchanged');
  // B drops to balanced: the highest watcher set the mode, so the agent now gets balanced.
  consoleB.inject({ t: 'watch', nodeId, cam: true, screen: true, fps: 8, quality: 'lan', camMode: 'balanced' });
  assert.equal(agent.sent.pop().camMode, 'balanced');
  // Invalid mode from a console is ignored: aggregate stays balanced.
  consoleB.inject({ t: 'watch', nodeId, cam: true, screen: true, fps: 8, quality: 'lan', camMode: 'potato' });
  assert.equal(agent.sent.length, 0, 'invalid camMode is ignored');
  // A releases; B is the only watcher and asked for an invalid mode → watchset carries no camMode.
  consoleA.inject({ t: 'release', nodeId });
  const ws = agent.sent.pop();
  assert.equal('camMode' in ws, false, 'legacy/invalid watchers keep the old watchset shape');
});

test('hold disconnects a machine in one click: stops streams, tells the agent, roster shows held', () => {
  const { hub, agent, consoleA, nodeId, runTimers } = setup();
  consoleA.inject({ t: 'claim', code: 'ABC234' });
  consoleA.inject({ t: 'watch', nodeId, cam: true, screen: true, fps: 10, quality: 'lan' });
  agent.take(); consoleA.take();
  consoleA.inject({ t: 'hold', nodeId, on: true });
  assert.equal(hub.isHeld(nodeId), true);
  assert.deepEqual(agent.sent.find((m) => m.t === 'hold'), { t: 'hold', on: true });
  assert.equal(hub.nodes.get(nodeId).want, null);
  let roster = consoleA.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(roster.nodes[0].held, true);
  assert.equal(roster.nodes[0].online, false);
  // Old agents ignore the hold message: the fallback timer still closes their socket.
  runTimers();
  assert.equal(agent.closed, true);
  assert.equal(hub.nodes.get(nodeId).held, true);
  assert.equal(hub.nodes.get(nodeId).reconnecting, false, 'a held node never shows as reconnecting');
  assert.equal(consoleA.sent.some((m) => m.t === 'error' && m.code === 'offline'), false, 'no offline alert for a chosen disconnect');
  const audit = hub.recentAudit(10).map((e) => e.type);
  assert.equal(audit.includes('node.hold'), true);
  assert.equal(consoleA.sent.some((m) => m.t === 'hold'), false, 'console never gets the agent hold message');
  roster = consoleA.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(roster.nodes[0].held, true);
});

test('resume unholds the node and the agent rejoins the same node with its watchers intact', () => {
  const { hub, agent, consoleA, nodeId } = setup();
  consoleA.inject({ t: 'claim', code: 'ABC234' });
  consoleA.inject({ t: 'watch', nodeId, cam: true, screen: true, fps: 10, quality: 'lan' });
  consoleA.inject({ t: 'hold', nodeId, on: true });
  agent.close();
  agent.take(); consoleA.take();
  consoleA.inject({ t: 'hold', nodeId, on: false });
  assert.equal(hub.isHeld(nodeId), false);
  const roster = consoleA.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(roster.nodes[0].held, false);
  assert.equal(roster.nodes[0].online, false, 'waits for the agent to poll and reconnect');
  // The held agent polls /api/hold (held:false), reconnects under the same label: same node, still paired, streams resume.
  const back = new FakeConn();
  hub.addConn(back);
  back.inject({ t: 'hello', role: 'agent', name: 'OFFICE-PC', os: 'win32' });
  const reg = back.sent.find((m) => m.t === 'registered');
  assert.equal(reg.nodeId, nodeId);
  assert.equal(hub.isHeld(nodeId), false);
  const roster2 = consoleA.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(roster2.nodes[0].online, true);
  assert.equal(roster2.nodes[0].held, false);
  assert.equal(roster2.nodes[0].claimed, true);
  const watchset = back.sent.filter((m) => m.t === 'watchset').pop();
  assert.ok(watchset, 'capture resumes automatically for existing watchers');
  assert.equal(watchset.cam, true);
  assert.equal(watchset.screen, true);
});

test('hold resumes an agent socket that never closed and rejects unknown nodes or viewer access', () => {
  const { hub, agent, consoleA, consoleB, nodeId } = setup();
  consoleA.inject({ t: 'claim', code: 'ABC234' });
  agent.take(); consoleA.take();
  consoleA.inject({ t: 'hold', nodeId, on: true });
  consoleA.inject({ t: 'hold', nodeId, on: false });
  assert.equal(hub.isHeld(nodeId), false);
  const off = agent.sent.filter((m) => m.t === 'hold').pop();
  assert.deepEqual(off, { t: 'hold', on: false });
  assert.equal(hub.nodes.get(nodeId).online, true);
  consoleA.inject({ t: 'hold', nodeId: 'nope', on: true });
  assert.equal(consoleA.sent.pop().code, 'no_such_node');
  consoleB.auth = { kind: 'master', role: 'viewer', name: 'Vic' };
  consoleB.inject({ t: 'hold', nodeId, on: true });
  const denied = consoleB.sent.pop();
  assert.equal(denied.code, 'forbidden');
  assert.match(denied.message, /viewer access cannot hold/);
  assert.equal(hub.isHeld(nodeId), false);
});

test('agent hello passes host IPs, hostname and MAC through to the roster (dashboard columns)', () => {
  let seq = 0;
  const timers = [];
  const hub = new Hub({
    codeGen: () => ['ABC234', 'XYZ789'][seq++], now: () => 1000,
    schedule: (fn) => { timers.push(fn); return fn; }, cancelSchedule: () => {},
  });
  const agent = new FakeConn();
  const consoleA = new FakeConn();
  hub.addConn(agent); hub.addConn(consoleA);
  consoleA.inject({ t: 'hello', role: 'console' });
  agent.inject({ t: 'hello', role: 'agent', name: 'HP-LAPTOP', os: 'win32', mac: 'AA:BB:CC', ips: ['192.168.1.20', '  ', 42, '10.0.0.5'], host: 'HP-NOTEBOOK' });
  consoleA.inject({ t: 'claim', code: 'ABC234' });
  const roster = consoleA.sent.filter((m) => m.t === 'roster').pop();
  assert.deepEqual(roster.nodes[0].ips, ['192.168.1.20', '10.0.0.5']);
  assert.equal(roster.nodes[0].host, 'HP-NOTEBOOK');
  assert.equal(roster.nodes[0].mac, 'AA:BB:CC');
  // Missing fields from old agents fall back to empty arrays / null, never throw.
  const old = new FakeConn();
  hub.addConn(old);
  old.inject({ t: 'hello', role: 'agent', name: 'OLD-NODE', os: 'linux' });
  const roster2 = consoleA.sent.filter((m) => m.t === 'roster').pop();
  const rosterOld = roster2.nodes.find((n) => n.name === 'OLD-NODE') || roster2.pending.find((n) => n.name === 'OLD-NODE');
  assert.ok(rosterOld);
});

test('auto-pair: a connecting node joins the fleet without a claim', () => {
  const hub = new Hub({ autoPair: true, codeGen: () => 'AUT001', now: () => 1000 });
  const consoleA = new FakeConn();
  const agent = new FakeConn();
  hub.addConn(consoleA); hub.addConn(agent);
  consoleA.inject({ t: 'hello', role: 'console' });
  agent.inject({ t: 'hello', role: 'agent', name: 'HP-PC', os: 'win32' });
  const last = consoleA.sent.filter((m) => m.t === 'roster').pop();
  assert.deepEqual(last.pending, []);
  assert.equal(last.nodes.length, 1);
  assert.equal(last.nodes[0].name, 'HP-PC');
  assert.equal(last.nodes[0].claimed, true);
  assert.ok(hub.audit.some((e) => e.type === 'pair.auto' && e.nodeName === 'HP-PC'));
  // The claim is persisted: a fresh hub on the same state keeps the node paired.
  const hub2 = new Hub({ state: hub.toState(), autoPair: false, now: () => 1000 });
  const consoleB = new FakeConn();
  const agent2 = new FakeConn();
  hub2.addConn(consoleB); hub2.addConn(agent2);
  consoleB.inject({ t: 'hello', role: 'console' });
  agent2.inject({ t: 'hello', role: 'agent', name: 'HP-PC', os: 'win32' });
  assert.equal(consoleB.sent.filter((m) => m.t === 'roster').pop().nodes[0].claimed, true);
});

test('auto-pair: switching it on pairs waiting nodes, off leaves new ones pending', () => {
  let n = 0;
  const hub = new Hub({ autoPair: false, codeGen: () => ['AUT002', 'AUT003', 'AUT004'][n++ % 3], now: () => 1000 });
  const consoleA = new FakeConn();
  const agent = new FakeConn();
  hub.addConn(consoleA); hub.addConn(agent);
  consoleA.inject({ t: 'hello', role: 'console' });
  agent.inject({ t: 'hello', role: 'agent', name: 'WAIT-PC', os: 'win32' });
  assert.equal(consoleA.sent.filter((m) => m.t === 'roster').pop().pending.length, 1);
  assert.equal(hub.setAutoPair(true), true);
  const after = consoleA.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(after.pending.length, 0);
  assert.equal(after.nodes[0].claimed, true);
  assert.equal(hub.toState().autoPair, true);
  assert.equal(hub.setAutoPair(false), false);
  const agent2 = new FakeConn();
  hub.addConn(agent2);
  agent2.inject({ t: 'hello', role: 'agent', name: 'NEW-PC', os: 'win32' });
  assert.equal(consoleA.sent.filter((m) => m.t === 'roster').pop().pending.some((p) => p.name === 'NEW-PC'), true);
});

test('hold: STOP is remembered across reboots until Resume; Resume clears it', () => {
  const timers = [];
  const mk = (state) => new Hub({ state, autoPair: true, codeGen: () => 'HLD234', now: () => 1000, schedule: (fn) => { timers.push(fn); return fn; }, cancelSchedule: () => {} });
  const hub1 = mk(null);
  const con1 = new FakeConn(); const ag1 = new FakeConn();
  hub1.addConn(con1); hub1.addConn(ag1);
  con1.inject({ t: 'hello', role: 'console' });
  ag1.inject({ t: 'hello', role: 'agent', name: 'HP-PC', os: 'win32' });
  const nodeId = ag1.sent.find((m) => m.t === 'registered').nodeId;
  con1.inject({ t: 'hold', nodeId, on: true });
  assert.deepEqual(hub1.toState().heldMeta, ['hp-pc']);
  // The PC reboots (fresh connection on a fresh hub loaded from the saved state): it stays stopped.
  const hub2 = mk(hub1.toState());
  const con2 = new FakeConn(); const ag2 = new FakeConn();
  hub2.addConn(con2); hub2.addConn(ag2);
  con2.inject({ t: 'hello', role: 'console' });
  ag2.inject({ t: 'hello', role: 'agent', name: 'HP-PC', os: 'win32' });
  const reg2 = ag2.sent.find((m) => m.t === 'registered');
  assert.ok(reg2);
  assert.deepEqual(ag2.sent.find((m) => m.t === 'hold'), { t: 'hold', on: true });
  const roster = con2.sent.filter((m) => m.t === 'roster').pop();
  assert.equal(roster.nodes[0].held, true);
  assert.equal(roster.nodes[0].online, false);
  // Resume clears the remembered stop; the next connection is online again.
  con2.inject({ t: 'hold', nodeId: reg2.nodeId, on: false });
  assert.deepEqual(hub2.toState().heldMeta, []);
  const hub3 = mk(hub2.toState());
  const ag3 = new FakeConn();
  hub3.addConn(ag3);
  ag3.inject({ t: 'hello', role: 'agent', name: 'HP-PC', os: 'win32' });
  assert.equal(ag3.sent.some((m) => m.t === 'hold'), false);
  assert.equal(hub3.nodes.get(ag3.sent.find((m) => m.t === 'registered').nodeId).online, true);
});
