// Operator access tokens: creation, roles/capabilities, WS + REST enforcement, persistence.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createServer, loadState } from '../server.js';
import { Hub } from '../server/hub.js';
import {
  addOperator, findByToken, revokeOperator, sanitizeOperator, resolveAuth, authRequired,
  hashToken, parseOperators, activeOperatorCount, generateToken,
} from '../shared/operators.js';
import { can, ROLES, isAuthCurrent, operatorLink } from '../shared/roles.js';
import { FakeConn } from '../test-support/helpers.js';

function openWs(url, track = []) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    track.push(ws);
    ws.binaryType = 'arraybuffer';
    const inbox = [];
    const waiters = [];
    ws.addEventListener('message', (ev) => {
      const item = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data;
      const idx = waiters.findIndex((w) => w.pred(item));
      if (idx >= 0) { const w = waiters.splice(idx, 1)[0]; w.resolve(item); }
      else inbox.push(item);
    });
    ws.next = (pred = () => true, ms = 3000) => new Promise((res, rej) => {
      const i = inbox.findIndex(pred);
      if (i >= 0) { res(inbox.splice(i, 1)[0]); return; }
      const timer = setTimeout(() => rej(new Error('ws timeout')), ms);
      waiters.push({ pred, resolve: (v) => { clearTimeout(timer); res(v); } });
    });
    ws.sendJson = (obj) => ws.send(JSON.stringify(obj));
    ws.inbox = inbox;
    let markClosed;
    ws.whenClosed = () => closedPromise;
    const closedPromise = new Promise((res) => { markClosed = res; });
    ws.addEventListener('close', () => markClosed());
    ws.addEventListener('open', () => resolve(ws));
    ws.addEventListener('error', () => reject(new Error('ws failed')));
  });
}

async function startServer(t, options = {}) {
  const server = createServer(options);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const sockets = [];
  t.after(() => { for (const ws of sockets) { try { ws.close(); } catch { /* ignore */ } } server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;
  const wsBase = 'ws://127.0.0.1:' + port + '/ws';
  return { server, port, base, wsBase, sockets };
}

function rawUpgradeStatus(port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write('GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
    });
    sock.once('data', (d) => { sock.destroy(); resolve(d.toString('utf8').split('\r\n')[0]); });
    sock.once('error', reject);
  });
}

async function createOp(base, token, body) {
  const r = await fetch(base + '/api/operators', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-swift-token': token }, body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json() };
}

test('operators module: tokens are hashed, roles map to capabilities, revoked tokens stop resolving', () => {
  const now = 1000;
  const made = addOperator([], { name: 'Sam', role: 'operator', now, by: 'owner' });
  assert.match(made.token, /^srm_[A-Za-z0-9_-]{20,}$/);
  assert.equal(made.operator.tokenHash, hashToken(made.token));
  assert.equal(made.operator.prefix, made.token.slice(0, 8));
  assert.equal(JSON.stringify(made.operator).includes(made.token), false, 'raw token is never stored');
  assert.equal(addOperator([], { name: '', role: 'operator' }).error, 'name is required');
  assert.match(addOperator([], { name: 'X', role: 'root' }).error, /role must be/);

  const list = made.list;
  assert.equal(findByToken(list, made.token).name, 'Sam');
  assert.equal(findByToken(list, 'srm_wrong'), null);
  assert.equal(parseOperators(list).length, 1);
  assert.equal(parseOperators([{ id: 'x', role: 'operator', tokenHash: 'nope' }]).length, 0);
  assert.equal(sanitizeOperator(made.operator).tokenHash, undefined);

  // Master token wins as admin, operator token carries its role, bad token fails.
  assert.deepEqual(
    { ok: resolveAuth({ token: 'boss', masterToken: 'boss', operators: list }).ok, role: resolveAuth({ token: 'boss', masterToken: 'boss', operators: list }).role },
    { ok: true, role: 'admin' },
  );
  const asOp = resolveAuth({ token: made.token, masterToken: 'boss', operators: list });
  assert.equal(asOp.ok, true);
  assert.equal(asOp.role, 'operator');
  assert.equal(asOp.master, false);
  assert.equal(resolveAuth({ token: 'nope', masterToken: 'boss', operators: list }).ok, false);
  assert.equal(resolveAuth({ token: '', masterToken: 'boss', operators: list }).ok, false);

  // Open mode: no master token and no active operators means admin.
  const open = resolveAuth({ token: '', masterToken: '', operators: [] });
  assert.equal(open.ok, true);
  assert.equal(open.role, 'admin');
  assert.equal(open.open, true);
  assert.equal(authRequired({ masterToken: '', operators: list }), true);

  // Revoked operators no longer authenticate and drop out of the active count.
  const out = revokeOperator(list, made.operator.id, { now: now + 50, by: 'owner' });
  assert.equal(out.revoked.revokedAt, now + 50);
  assert.equal(findByToken(out.list, made.token), null);
  assert.equal(activeOperatorCount(out.list), 0);
  assert.equal(resolveAuth({ token: made.token, masterToken: 'boss', operators: out.list }).ok, false);

  assert.equal(ROLES.length, 3);
  assert.equal(can('viewer', 'view'), true);
  assert.equal(can('viewer', 'cmd'), false);
  assert.equal(can('operator', 'cmd'), true);
  assert.equal(can('operator', 'admin'), false);
  assert.equal(can('admin', 'admin'), true);
});

test('admin creates tokens over REST; the raw token is returned once and audited', async (t) => {
  const { base } = await startServer(t, { token: 'boss' });
  const made = await createOp(base, 'boss', { name: 'Sam', role: 'operator' });
  assert.equal(made.status, 201);
  assert.equal(made.json.ok, true);
  assert.match(made.json.token, /^srm_/);
  assert.equal(made.json.operator.role, 'operator');
  assert.equal(made.json.bootstrap, null);

  const list = await (await fetch(base + '/api/operators', { headers: { 'x-swift-token': 'boss' } })).json();
  assert.equal(list.operators.length, 1);
  assert.equal(list.operators[0].name, 'Sam');
  assert.equal(JSON.stringify(list).includes(made.json.token), false, 'list never exposes the raw token');
  assert.equal(list.operators[0].tokenHash, undefined);

  const audit = await (await fetch(base + '/api/audit', { headers: { 'x-swift-token': 'boss' } })).json();
  assert.ok(audit.entries.some((e) => e.type === 'operator.create' && /Sam \(operator\)/.test(e.text)));

  // Bad payloads are rejected without creating anything.
  assert.equal((await createOp(base, 'boss', { name: '', role: 'operator' })).status, 400);
  assert.equal((await createOp(base, 'boss', { name: 'X', role: 'root' })).status, 400);
});

test('operator access can pair, watch, control and run commands, but cannot manage access or pull full bundles', async (t) => {
  const { base, wsBase, sockets } = await startServer(t, { token: 'boss' });
  const op = (await createOp(base, 'boss', { name: 'Sam', role: 'operator' })).json;
  const viewer = (await createOp(base, 'boss', { name: 'Vic', role: 'viewer' })).json;

  const agent = await openWs(wsBase + '?token=boss', sockets);
  agent.sendJson({ t: 'hello', role: 'agent', name: 'LAB-PC', os: 'linux', caps: ['screen', 'input'] });
  const reg = await agent.next((m) => m.t === 'registered');

  const consoleWs = await openWs(wsBase + '?token=' + encodeURIComponent(op.token), sockets);
  consoleWs.sendJson({ t: 'hello', role: 'console' });
  const you = await consoleWs.next((m) => m.t === 'you');
  assert.deepEqual({ role: you.role, name: you.name }, { role: 'operator', name: 'Sam' });
  assert.ok(you.caps.includes('control'));
  assert.equal(you.caps.includes('admin'), false);
  await consoleWs.next((m) => m.t === 'roster');

  consoleWs.sendJson({ t: 'claim', code: reg.code });
  assert.equal((await consoleWs.next((m) => m.t === 'claimed')).nodeId, reg.nodeId);

  consoleWs.sendJson({ t: 'watch', nodeId: reg.nodeId, cam: true, screen: true, fps: 8, quality: 'lan' });
  await agent.next((m) => m.t === 'watchset');

  consoleWs.sendJson({ t: 'input', nodeId: reg.nodeId, ev: { kind: 'down', x: 0.5, y: 0.5, button: 0 } });
  assert.equal((await agent.next((m) => m.t === 'input')).ev.kind, 'down');
  consoleWs.sendJson({ t: 'cmd', nodeId: reg.nodeId, id: 'c1', name: 'sysinfo' });
  assert.equal((await agent.next((m) => m.t === 'cmd')).name, 'sysinfo');
  agent.sendJson({ t: 'cmdResult', id: 'c1', ok: true, data: { stdout: 'ok' } });
  await consoleWs.next((m) => m.t === 'cmdResult');

  // Operator cannot manage access tokens or pull the full server bundle.
  assert.equal((await createOp(base, op.token, { name: 'Nope', role: 'admin' })).status, 403);
  assert.equal((await fetch(base + '/api/operators', { headers: { 'x-swift-token': op.token } })).status, 403);
  assert.equal((await fetch(base + '/api/operators/revoke', { method: 'POST', headers: { 'x-swift-token': op.token }, body: JSON.stringify({ id: op.operator.id }) })).status, 403);
  assert.equal((await fetch(base + '/api/update/bundle?scope=full&token=' + encodeURIComponent(op.token))).status, 403);
  assert.equal((await fetch(base + '/api/update/bundle?scope=agent&token=' + encodeURIComponent(op.token))).status, 200);

  // Audit entries from operator actions carry the operator name.
  const audit = await (await fetch(base + '/api/audit', { headers: { 'x-swift-token': 'boss' } })).json();
  const cmdEntry = audit.entries.filter((e) => e.type === 'cmd').pop();
  assert.equal(cmdEntry.by, 'Sam');
  assert.ok(audit.entries.some((e) => e.type === 'pair' && e.by === 'Sam'));

  // Viewer token: can watch + chat, but every mutating action is refused.
  const viewerWs = await openWs(wsBase + '?token=' + encodeURIComponent(viewer.token), sockets);
  viewerWs.sendJson({ t: 'hello', role: 'console' });
  const youV = await viewerWs.next((m) => m.t === 'you');
  assert.equal(youV.role, 'viewer');
  await viewerWs.next((m) => m.t === 'roster');
  viewerWs.sendJson({ t: 'cmd', nodeId: reg.nodeId, id: 'c2', name: 'lock' });
  assert.match((await viewerWs.next((m) => m.t === 'error' && m.code === 'forbidden')).message, /viewer access cannot cmd/);
  viewerWs.sendJson({ t: 'input', nodeId: reg.nodeId, ev: { kind: 'down', x: 0.1, y: 0.1 } });
  await viewerWs.next((m) => m.t === 'error' && m.code === 'forbidden' && /input/.test(m.message));
  viewerWs.sendJson({ t: 'meta', nodeId: reg.nodeId, name: 'HACKED' });
  await viewerWs.next((m) => m.t === 'error' && m.code === 'forbidden' && /meta/.test(m.message));
  viewerWs.sendJson({ t: 'claim', code: reg.code });
  await viewerWs.next((m) => m.t === 'error' && m.code === 'forbidden' && /claim/.test(m.message));
  assert.equal((await fetch(base + '/api/wake', { method: 'POST', headers: { 'x-swift-token': viewer.token }, body: JSON.stringify({ mac: 'aa:bb:cc:dd:ee:ff' }) })).status, 403);
  assert.equal((await fetch(base + '/api/audit', { headers: { 'x-swift-token': viewer.token } })).status, 200);

  // Viewer can watch and chat: once the operator releases, the viewer's want drives the stream.
  viewerWs.sendJson({ t: 'watch', nodeId: reg.nodeId, cam: true, screen: false, fps: 4, quality: 'lan' });
  consoleWs.sendJson({ t: 'release', nodeId: reg.nodeId });
  const viewerWatch = await agent.next((m) => m.t === 'watchset' && m.fps === 4);
  assert.deepEqual(viewerWatch, { t: 'watchset', cam: true, screen: false, screens: [], fps: 4, quality: 'lan' });
  // Viewers are watch-only: chat is refused, operators chat under their own name.
  viewerWs.sendJson({ t: 'chat', nodeId: reg.nodeId, text: 'hello from viewer' });
  await viewerWs.next((m) => m.t === 'error' && m.code === 'forbidden' && /chat/.test(m.message));
  consoleWs.sendJson({ t: 'chat', nodeId: reg.nodeId, text: 'hello from Sam' });
  const chatAtAgent = await agent.next((m) => m.t === 'chat');
  assert.equal(chatAtAgent.text, 'hello from Sam');
  assert.equal(chatAtAgent.by, 'Sam');
});

test('operator tokens cannot register agents, and revoking stops access immediately', async (t) => {
  const { base, wsBase, port, sockets } = await startServer(t, { token: 'boss' });
  const op = (await createOp(base, 'boss', { name: 'Sam', role: 'operator' })).json;

  // Operator token presented as an agent is refused.
  const fakeAgent = await openWs(wsBase + '?token=' + encodeURIComponent(op.token), sockets);
  fakeAgent.sendJson({ t: 'hello', role: 'agent', name: 'ROGUE' });
  const denied = await fakeAgent.next((m) => m.t === 'error');
  assert.equal(denied.code, 'forbidden');
  assert.match(denied.message, /cannot register agents/);

  // Revoke, then the same token is 401 on REST and on WebSocket upgrade.
  const rev = await fetch(base + '/api/operators/revoke', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-swift-token': 'boss' },
    body: JSON.stringify({ id: op.operator.id }),
  });
  assert.equal(rev.status, 200);
  assert.equal((await rev.json()).operator.active, false);
  assert.equal((await fetch(base + '/api/audit', { headers: { 'x-swift-token': op.token } })).status, 401);
  const status = await new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write('GET /ws?token=' + encodeURIComponent(op.token) + ' HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
    });
    sock.once('data', (d) => { sock.destroy(); resolve(d.toString('utf8').split('\r\n')[0]); });
    sock.once('error', reject);
  });
  assert.match(status, /^HTTP\/1\.1 401/);

  const audit = await (await fetch(base + '/api/audit', { headers: { 'x-swift-token': 'boss' } })).json();
  assert.ok(audit.entries.some((e) => e.type === 'operator.revoke' && /Sam/.test(e.text)));
});

test('first token on an open server mints a bootstrap admin token and turns the gate on', async (t) => {
  const { base } = await startServer(t);
  // Open server: no token needed, role is admin.
  const openHealth = await (await fetch(base + '/api/health')).json();
  assert.equal(openHealth.auth, 'none');
  assert.equal(openHealth.role, 'admin');

  const made = await createOp(base, '', { name: 'Dana', role: 'viewer' });
  assert.equal(made.status, 201);
  assert.equal(made.json.operator.role, 'viewer');
  assert.ok(made.json.bootstrap && made.json.bootstrap.token, 'bootstrap admin token returned');
  assert.equal(made.json.bootstrap.operator.role, 'admin');

  // Gate is now on: anonymous requests are refused, bootstrap token is admin, viewer token is viewer.
  assert.equal((await fetch(base + '/api/audit')).status, 401);
  const list = await fetch(base + '/api/operators', { headers: { 'x-swift-token': made.json.bootstrap.token } });
  assert.equal(list.status, 200);
  assert.equal((await list.json()).authRequired, true);
  const health = await (await fetch(base + '/api/health?token=' + encodeURIComponent(made.json.token))).json();
  assert.equal(health.auth, 'ok');
  assert.equal(health.role, 'viewer');
  assert.equal(health.operator, 'Dana');
  assert.equal((await createOp(base, made.json.token, { name: 'Nope', role: 'admin' })).status, 403);
  assert.equal((await createOp(base, made.json.bootstrap.token, { name: 'Eve', role: 'operator' })).status, 201);
});

test('operators persist in the data file (hashed only) and survive a restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swift-rmm-ops-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataFile = path.join(dir, 'state.json');

  const first = await startServer(t, { token: 'boss', dataFile });
  const op = (await createOp(first.base, 'boss', { name: 'Sam', role: 'operator' })).json;
  const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  assert.equal(saved.operators.length, 1);
  assert.equal(saved.operators[0].tokenHash, hashToken(op.token));
  assert.equal(fs.readFileSync(dataFile, 'utf8').includes(op.token), false, 'raw token never written to disk');

  // Restart against the same data file: the stored operator token still works.
  const hub = new Hub({ state: loadState(dataFile), serverVersion: '0.4.0' });
  const second = await startServer(t, { token: 'boss', hub });
  assert.equal((await fetch(second.base + '/api/audit')).status, 401);
  assert.equal((await fetch(second.base + '/api/audit', { headers: { 'x-swift-token': op.token } })).status, 200);
  const again = Hub.prototype.toState.call(hub);
  assert.equal(again.operators.length, 1);
  assert.equal(again.operators[0].name, 'Sam');
  assert.equal(generateToken().startsWith('srm_'), true);
});


test('role helpers: operator links use the given origin and auth goes stale on revoke or gate-on', () => {
  assert.equal(operatorLink('https://rmm.example.ts.net/', 'srm_abc+/='), 'https://rmm.example.ts.net/?token=srm_abc%2B%2F%3D');
  assert.equal(operatorLink('', 'srm_x'), '/?token=srm_x');

  const made = addOperator([], { name: 'Sam', role: 'operator', now: 1 }).list;
  const opId = made[0].id;
  const asOp = { kind: 'operator', role: 'operator', id: opId, name: 'Sam' };
  assert.equal(isAuthCurrent(asOp, made), true);
  assert.equal(isAuthCurrent({ ...asOp, id: 'op_gone' }, made), false);
  assert.equal(isAuthCurrent({ kind: 'open', role: 'admin' }, []), true);
  assert.equal(isAuthCurrent({ kind: 'open', role: 'admin' }, made), false, 'open access ends once a token exists');
  assert.equal(isAuthCurrent({ kind: 'master', role: 'admin', master: true }, made), true);
  assert.equal(isAuthCurrent(null, made), true);
  const revoked = revokeOperator(made, opId, { now: 2 }).list;
  assert.equal(isAuthCurrent(asOp, revoked), false, 'revoked operator auth is stale');
});

test('hub: a revoked operator connection is cut off mid-session and cannot relay commands', () => {
  const hub = new Hub({ codeGen: () => 'ABC234' });
  hub.operators = [{ id: 'op_1', name: 'Sam', role: 'operator', tokenHash: 'x'.repeat(64), revokedAt: 0 }];
  const agent = new FakeConn();
  const consoleConn = new FakeConn();
  consoleConn.auth = { kind: 'operator', role: 'operator', name: 'Sam', id: 'op_1', master: false };
  hub.addConn(agent);
  hub.addConn(consoleConn);
  agent.inject({ t: 'hello', role: 'agent', name: 'LAB-PC' });
  consoleConn.inject({ t: 'hello', role: 'console' });
  const nodeId = agent.sent.find((m) => m.t === 'registered').nodeId;
  consoleConn.take(); agent.take();

  // Still valid: the command reaches the agent.
  consoleConn.inject({ t: 'cmd', nodeId, id: 'c1', name: 'sysinfo' });
  assert.equal(agent.sent.filter((m) => m.t === 'cmd').length, 1);

  // Operator is revoked on the hub while the socket is still open: next message gets unauthorized and closes.
  hub.operators = revokeOperator(hub.operators, 'op_1', { now: 5 }).list;
  agent.take();
  consoleConn.inject({ t: 'cmd', nodeId, id: 'c2', name: 'lock' });
  const denied = consoleConn.sent.find((m) => m.t === 'error');
  assert.equal(denied.code, 'unauthorized');
  assert.match(denied.message, /revoked/);
  assert.equal(consoleConn.closed, true);
  assert.equal(agent.sent.filter((m) => m.t === 'cmd').length, 0, 'revoked socket cannot reach the agent');

  // dropOperator closes matching live consoles proactively.
  const live = new FakeConn();
  live.auth = { kind: 'operator', role: 'operator', name: 'Sam', id: 'op_1', master: false };
  hub.addConn(live);
  live.inject({ t: 'hello', role: 'console' });
  hub.dropOperator('op_1');
  assert.equal(live.closed, true);
  assert.ok(live.sent.some((m) => m.t === 'error' && m.code === 'unauthorized'));
  assert.equal(hub.consoles.has(live), false);
});

test('revoking an operator drops their live console socket, not just future requests', async (t) => {
  const { base, wsBase, sockets } = await startServer(t, { token: 'boss' });
  const op = (await createOp(base, 'boss', { name: 'Sam', role: 'operator' })).json;
  const live = await openWs(wsBase + '?token=' + encodeURIComponent(op.token), sockets);
  live.sendJson({ t: 'hello', role: 'console' });
  assert.equal((await live.next((m) => m.t === 'you')).role, 'operator');
  await live.next((m) => m.t === 'roster');

  const rev = await fetch(base + '/api/operators/revoke', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-swift-token': 'boss' },
    body: JSON.stringify({ id: op.operator.id }),
  });
  assert.equal(rev.status, 200);
  const kicked = await live.next((m) => m.t === 'error' && m.code === 'unauthorized');
  assert.match(kicked.message, /revoked/);
  await live.whenClosed();
  assert.equal(live.readyState === 1, false, 'socket is closed after revoke');
});

test('open-mode consoles are cut off when the first token turns the gate on', async (t) => {
  const { base, wsBase, sockets } = await startServer(t);
  const open = await openWs(wsBase, sockets);
  open.sendJson({ t: 'hello', role: 'console' });
  assert.equal((await open.next((m) => m.t === 'you')).role, 'admin');
  await open.next((m) => m.t === 'roster');

  const made = await createOp(base, '', { name: 'Dana', role: 'viewer' });
  assert.equal(made.status, 201);
  assert.ok(made.json.bootstrap.token);
  const kicked = await open.next((m) => m.t === 'error' && m.code === 'unauthorized');
  assert.match(kicked.message, /requires an access token/);
  await open.whenClosed();
});

test('the last admin token cannot be revoked when there is no server --token', async (t) => {
  const { base } = await startServer(t);
  const boot = await createOp(base, '', { name: 'Dana', role: 'viewer' });
  const first = boot.json.bootstrap; // Owner, admin
  const revoke = (token, id) => fetch(base + '/api/operators/revoke', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-swift-token': token },
    body: JSON.stringify({ id }),
  });

  // Only admin left: refused, and the token keeps working.
  const refused = await revoke(first.token, first.operator.id);
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, 'last_admin');
  assert.equal((await fetch(base + '/api/operators', { headers: { 'x-swift-token': first.token } })).status, 200);

  // With a second admin present the Owner can be revoked; the new last admin is then protected.
  const second = (await createOp(base, first.token, { name: 'Ada', role: 'admin' })).json;
  const ok = await revoke(first.token, first.operator.id);
  assert.equal(ok.status, 200);
  assert.equal((await fetch(base + '/api/audit', { headers: { 'x-swift-token': first.token } })).status, 401);
  assert.equal((await revoke(second.token, second.operator.id)).status, 409);
  assert.equal((await fetch(base + '/api/operators', { headers: { 'x-swift-token': second.token } })).status, 200);
});

test('a server --token stays admin, so the last operator admin can still be revoked', async (t) => {
  const { base } = await startServer(t, { token: 'boss' });
  const adm = (await createOp(base, 'boss', { name: 'Ada', role: 'admin' })).json;
  const rev = await fetch(base + '/api/operators/revoke', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-swift-token': 'boss' },
    body: JSON.stringify({ id: adm.operator.id }),
  });
  assert.equal(rev.status, 200);
  assert.equal((await fetch(base + '/api/operators', { headers: { 'x-swift-token': 'boss' } })).status, 200);
});

test('only an agent can report cmdResult — a viewer cannot spoof shell output onto other consoles', async (t) => {
  const { base, wsBase, sockets } = await startServer(t, { token: 'boss' });
  const op = (await createOp(base, 'boss', { name: 'Sam', role: 'operator' })).json;
  const viewer = (await createOp(base, 'boss', { name: 'Vic', role: 'viewer' })).json;
  const opWs = await openWs(wsBase + '?token=' + encodeURIComponent(op.token), sockets);
  opWs.sendJson({ t: 'hello', role: 'console' });
  await opWs.next((m) => m.t === 'you');
  await opWs.next((m) => m.t === 'roster');

  const viewerWs = await openWs(wsBase + '?token=' + encodeURIComponent(viewer.token), sockets);
  viewerWs.sendJson({ t: 'hello', role: 'console' });
  await viewerWs.next((m) => m.t === 'you');
  await viewerWs.next((m) => m.t === 'roster');
  viewerWs.sendJson({ t: 'cmdResult', id: 'c-spoof', ok: true, data: { stdout: 'fake' } });
  const err = await viewerWs.next((m) => m.t === 'error');
  assert.match(err.message, /cmdResult requires an agent connection/);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(opWs.inbox.some((m) => m.t === 'cmdResult'), false, 'spoofed result never reaches other consoles');
});
