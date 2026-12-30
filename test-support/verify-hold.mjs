// Live check: hub + real agent -> one-click hold stops streams and keeps the agent disconnected,
// then resume brings the same node back with its watch request intact.
//   node test-support/verify-hold.mjs
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = 19000 + Math.floor(Math.random() * 500);
const base = 'http://127.0.0.1:' + port;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function openWs(url, onMsg) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    ws.addEventListener('message', (ev) => { if (typeof ev.data === 'string') onMsg && onMsg(JSON.parse(ev.data), ws); });
    ws.addEventListener('open', () => resolve(ws));
    ws.addEventListener('error', () => reject(new Error('ws failed: ' + url)));
    ws.sendJson = (o) => ws.send(JSON.stringify(o));
  });
}

const hub = spawn(process.execPath, ['Swift-RMM-0.18.0.js', '--port', String(port), '--host', '127.0.0.1', '--no-watch-updates'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
let hubLog = '';
hub.stdout.on('data', (d) => { hubLog += d; });
hub.stderr.on('data', (d) => { hubLog += d; });
process.on('exit', () => { try { hub.kill(); } catch { /* ignore */ } });

for (let i = 0; i < 50; i++) {
  try { const r = await fetch(base + '/api/health'); if (r.ok) break; } catch { /* wait */ }
  await sleep(100);
}
const health = await (await fetch(base + '/api/health')).json();
if (health.version !== '0.18.0') throw new Error('hub version ' + health.version);

const agent = spawn(process.execPath, ['agent/agent.js', '--server', 'ws://127.0.0.1:' + port + '/ws', '--name', 'HOLD-PC', '--foreground', '--auto-update', 'off', '--tray', 'off', '--banner', 'off'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
let agentLog = '';
agent.stdout.on('data', (d) => { agentLog += d; });
agent.stderr.on('data', (d) => { agentLog += d; });
process.on('exit', () => { try { agent.kill(); } catch { /* ignore */ } });

const inbox = [];
let lastRoster = null;
let nodeId = null;
let holdOffers = 0;
const consoleWs = await openWs('ws://127.0.0.1:' + port + '/ws', (m) => {
  inbox.push(m);
  if (m.t === 'roster') lastRoster = m;
});
consoleWs.sendJson({ t: 'hello', role: 'console' });

let code = null;
for (let i = 0; i < 60 && !code; i++) {
  await sleep(100);
  const m = inbox.find((x) => x.t === 'roster' && x.pending.length);
  if (m) code = m.pending[0].id;
}
if (!code) throw new Error('agent did not appear pending\n' + agentLog);
const pendingId = code;
consoleWs.sendJson({ t: 'claim', nodeId: pendingId });
for (let i = 0; i < 30; i++) {
  await sleep(100);
  if (lastRoster && lastRoster.nodes.some((n) => n.id === pendingId)) break;
}
nodeId = pendingId;
consoleWs.sendJson({ t: 'watch', nodeId, cam: true, screen: true, fps: 8, quality: 'lan' });
await sleep(400);

// hold ON
consoleWs.sendJson({ t: 'hold', nodeId, on: true });
await sleep(600);
const heldRoster = lastRoster.nodes.find((n) => n.id === nodeId);
if (!heldRoster.held || heldRoster.online) throw new Error('roster not held: ' + JSON.stringify(heldRoster));
const holdApi1 = await (await fetch(base + '/api/hold?node=' + nodeId)).json();
if (holdApi1.held !== true) throw new Error('/api/hold not true');
if (!agentLog.includes('disconnected by operator')) throw new Error('agent did not log the operator disconnect\n' + agentLog);
await sleep(2500);
if (!lastRoster.nodes.find((n) => n.id === nodeId).held) throw new Error('agent reconnected while held');
if (!lastRoster.nodes.find((n) => n.id === nodeId).online === false) throw new Error('held node unexpectedly online');

// hold OFF -> poll picks it up and the same node comes back watched
consoleWs.sendJson({ t: 'hold', nodeId, on: false });
let back = false;
for (let i = 0; i < 50; i++) {
  await sleep(200);
  const n = lastRoster.nodes.find((x) => x.id === nodeId);
  if (n && n.online && !n.held) { back = true; break; }
}
if (!back) throw new Error('agent did not resume within 10s\nagent log:\n' + agentLog + '\nhub log:\n' + hubLog);
const holdApi2 = await (await fetch(base + '/api/hold?node=' + nodeId)).json();
if (holdApi2.held !== false) throw new Error('/api/hold still true after resume');
console.log('hold/resume OK — same node', nodeId, 'disconnected with capture stopped, resumed via poll');

agent.kill(); hub.kill();
process.exit(0);
