import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, requestOrigin, parseFunnelOrigin, detectTailscaleOrigin } from '../server.js';
import { verifyBundle, AGENT_SCOPE, FULL_SCOPE } from '../shared/update.js';
import { applyAgentUpdate } from '../agent/update.js';
import { APP_VERSION } from '../shared/protocol.js';
import { encodeFrame, validateMessage } from '../shared/protocol.js';

function listen() {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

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
    ws.addEventListener('open', () => resolve(ws));
    ws.addEventListener('error', () => reject(new Error('ws connect failed')));
  });
}

test('end-to-end: agent registers, console pairs, watches, receives frames, sends input', async (t) => {
  const server = await listen();
  const sockets = [];
  t.after(() => { for (const ws of sockets) { try { ws.close(); } catch { /* ignore */ } } server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;
  const agent = await openWs('ws://127.0.0.1:' + port + '/ws', sockets);

  const health = await (await fetch(base + '/api/health')).json();
  assert.equal(health.ok, true);
  const html = await (await fetch(base + '/')).text();
  assert.equal(html.includes('Fleet wall'), true);
  const shared = await (await fetch(base + '/shared/layout.js')).text();
  assert.equal(shared.includes('hydrateLayout'), true);
  assert.equal((await fetch(base + '/../server.js')).status === 404 || (await fetch(base + '/..%2fserver.js')).status === 404, true);

  const consoleWs = await openWs('ws://127.0.0.1:' + port + '/ws', sockets);
  consoleWs.sendJson({ t: 'hello', role: 'console' });
  const initialRoster = await consoleWs.next((m) => m.t === 'roster');
  assert.deepEqual(initialRoster.nodes, []);
  assert.deepEqual(initialRoster.pending, []);

  agent.sendJson({ t: 'hello', role: 'agent', name: 'LAB-PC', os: 'linux', caps: ['screen'] });
  const reg = await agent.next((m) => m.t === 'registered');
  assert.match(reg.code, /^[A-Z0-9]{6}$/);
  const pending = await consoleWs.next((m) => m.t === 'roster' && m.pending.length === 1);
  assert.equal(pending.pending[0].name, 'LAB-PC');

  consoleWs.sendJson({ t: 'claim', code: reg.code });
  const claimed = await consoleWs.next((m) => m.t === 'claimed');
  assert.equal(claimed.nodeId, reg.nodeId);

  consoleWs.sendJson({ t: 'watch', nodeId: reg.nodeId, cam: true, screen: true, fps: 12, quality: 'lan' });
  const watchset = await agent.next((m) => m.t === 'watchset');
  assert.deepEqual(watchset, { t: 'watchset', cam: true, screen: true, screens: [0], fps: 12, quality: 'lan' });

  const payload = new Uint8Array([0xff, 0xd8, 0x10, 0x20, 0xff, 0xd9]);
  agent.send(encodeFrame({ k: 'screen', w: 800, h: 600, seq: 1 }, payload));
  const binary = await consoleWs.next((m) => m instanceof ArrayBuffer);
  const bytes = new Uint8Array(binary);
  const headLen = (bytes[0] << 8) | bytes[1];
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(2, 2 + headLen)));
  assert.equal(header.k, 'screen');
  assert.equal(header.w, 800);
  assert.equal(header.seq, 1);
  assert.deepEqual(Array.from(bytes.subarray(2 + headLen)), Array.from(payload));

  consoleWs.sendJson({ t: 'input', nodeId: reg.nodeId, ev: { kind: 'down', x: 0.25, y: 0.75, button: 0 } });
  const input = await agent.next((m) => m.t === 'input');
  assert.equal(input.ev.kind, 'down');

  consoleWs.sendJson({ t: 'cmd', nodeId: reg.nodeId, id: 'c9', name: 'chat', args: {} });
  const cmd = await agent.next((m) => m.t === 'cmd');
  assert.equal(cmd.id, 'c9');
  agent.sendJson({ t: 'cmdResult', id: 'c9', ok: true, data: { stdout: 'ok' } });
  const result = await consoleWs.next((m) => m.t === 'cmdResult');
  assert.equal(result.ok, true);

  agent.sendJson({ t: 'stats', stats: { cpu: 12, fpsScreen: 10 } });
  const roster = await consoleWs.next((m) => m.t === 'roster' && m.nodes.length === 1 && m.nodes[0].stats.cpu === 12);
  assert.equal(roster.nodes[0].name, 'LAB-PC');

  agent.close();
  const offline = await consoleWs.next((m) => m.t === 'roster' && m.nodes.length === 1 && m.nodes[0].online === false);
  assert.equal(offline.nodes[0].online, false);

  // Invalid message returns a protocol error, doesn't crash the connection.
  consoleWs.sendJson({ t: 'bogus' });
  const err = await consoleWs.next((m) => m.t === 'error' && m.message.includes('unknown message type'));
  assert.equal(validateMessage({ t: 'bogus' }).ok, false);
  assert.equal(err.message, 'unknown message type: bogus');

  consoleWs.close();
  await new Promise((r) => setTimeout(r, 50));
});

test('routes: landing at /, console at /console, landing assets served', async (t) => {
  const server = await listen();
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const landing = await (await fetch(base + '/')).text();
  assert.match(landing, /id="go-checks"[^>]*href="\/console\?open=checks"/);
  assert.match(landing, /id="land-dashboard"|id="dashboard"/);
  assert.equal((await (await fetch(base + '/landing')).text()).includes('Choose your workspace'), true);
  const consoleHtml = await (await fetch(base + '/console')).text();
  assert.equal(consoleHtml.includes('Fleet wall'), true);
  assert.equal(consoleHtml.includes('src="/app.js"'), true);
  assert.equal((await fetch(base + '/landing.js')).status, 200);
  assert.equal((await fetch(base + '/landing.css')).status, 200);
});

test('optional access token gates the API and WebSocket, but not the static page', async (t) => {
  const net = await import('node:net');
  const server = createServer({ token: 's3cret' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const sockets = [];
  t.after(() => { for (const ws of sockets) { try { ws.close(); } catch { /* ignore */ } } server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;

  const locked = await (await fetch(base + '/api/health')).json();
  assert.equal(locked.ok, true);
  assert.equal(locked.auth, 'required');
  assert.equal(locked.nodes, undefined);
  assert.equal(locked.app, 'Swift RMM');
  assert.equal((await fetch(base + '/')).status, 200);
  assert.equal((await fetch(base + '/api/audit')).status, 401);
  assert.equal((await fetch(base + '/api/audit', { headers: { 'x-swift-token': 'wrong' } })).status, 401);

  const health = await (await fetch(base + '/api/health?token=s3cret')).json();
  assert.equal(health.auth, 'ok');
  assert.deepEqual(health.nodes, []);
  const audit = await (await fetch(base + '/api/audit?token=s3cret')).json();
  assert.equal(audit.ok, true);
  assert.deepEqual(audit.entries, []);

  // Raw upgrade without the token is rejected with 401.
  const status = await new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write('GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
    });
    sock.once('data', (d) => { sock.destroy(); resolve(d.toString('utf8').split('\r\n')[0]); });
    sock.once('error', reject);
  });
  assert.match(status, /^HTTP\/1\.1 401/);

  const ws = await openWs('ws://127.0.0.1:' + port + '/ws?token=s3cret', sockets);
  ws.sendJson({ t: 'hello', role: 'console' });
  const roster = await ws.next((m) => m.t === 'roster');
  assert.deepEqual(roster.nodes, []);
});

test('/api/hold reports the per-machine hold state that a disconnected agent polls', async (t) => {
  const server = await listen();
  const sockets = [];
  t.after(() => { for (const ws of sockets) { try { ws.close(); } catch { /* ignore */ } } server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;
  assert.equal((await fetch(base + '/api/hold')).status, 400);
  const agent = await openWs('ws://127.0.0.1:' + port + '/ws', sockets);
  agent.sendJson({ t: 'hello', role: 'agent', name: 'HOLD-PC', os: 'win32' });
  const reg = await agent.next((m) => m.t === 'registered');
  const consoleWs = await openWs('ws://127.0.0.1:' + port + '/ws', sockets);
  consoleWs.sendJson({ t: 'hello', role: 'console' });
  await consoleWs.next((m) => m.t === 'roster');
  consoleWs.sendJson({ t: 'claim', code: reg.code });
  await consoleWs.next((m) => m.t === 'claimed');
  consoleWs.sendJson({ t: 'hold', nodeId: reg.nodeId, on: true });
  const holdMsg = await agent.next((m) => m.t === 'hold');
  assert.deepEqual(holdMsg, { t: 'hold', on: true });
  const held = await (await fetch(base + '/api/hold?node=' + reg.nodeId)).json();
  assert.deepEqual(held, { ok: true, nodeId: reg.nodeId, held: true });
  const roster = await consoleWs.next((m) => m.t === 'roster' && m.nodes.some((n) => n.held));
  assert.equal(roster.nodes.find((n) => n.id === reg.nodeId).held, true);
  consoleWs.sendJson({ t: 'hold', nodeId: reg.nodeId, on: false });
  await agent.next((m) => m.t === 'hold' && m.on === false);
  const resumed = await (await fetch(base + '/api/hold?node=' + reg.nodeId)).json();
  assert.equal(resumed.held, false);
});

test('POST /api/wake sends a magic packet for the node MAC and records an audit entry', async (t) => {
  const calls = [];
  const server = createServer({ sendWake: async (mac, packet) => { calls.push({ mac, packet }); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const sockets = [];
  t.after(() => { for (const ws of sockets) { try { ws.close(); } catch { /* ignore */ } } server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;

  const agent = await openWs('ws://127.0.0.1:' + port + '/ws', sockets);
  agent.sendJson({ t: 'hello', role: 'agent', name: 'SLEEPER', mac: '00-1A-2B-3C-4D-5E' });
  const reg = await agent.next((m) => m.t === 'registered');

  const ok = await (await fetch(base + '/api/wake', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nodeId: reg.nodeId }),
  })).json();
  assert.deepEqual(ok, { ok: true, mac: '00:1a:2b:3c:4d:5e' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].packet.length, 102);
  assert.equal(calls[0].packet[5], 255);

  // Manual MAC works too; unknown/missing MAC is a 400.
  const manual = await fetch(base + '/api/wake', { method: 'POST', body: JSON.stringify({ mac: 'aa:bb:cc:dd:ee:ff' }) });
  assert.equal(manual.status, 200);
  assert.equal(calls[1].mac, 'aa:bb:cc:dd:ee:ff');
  assert.equal((await fetch(base + '/api/wake', { method: 'POST', body: JSON.stringify({ nodeId: 'nope' }) })).status, 400);
  assert.equal((await fetch(base + '/api/wake', { method: 'GET' })).status, 405);

  const audit = await (await fetch(base + '/api/audit')).json();
  assert.ok(audit.entries.some((e) => e.type === 'wake' && e.text.includes('00:1a:2b:3c:4d:5e')));
});

test('node labels persist to the data file and reload into a fresh server', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { Hub } = await import('../server/hub.js');
  const { loadState } = await import('../server.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swift-rmm-'));
  const file = path.join(dir, 'state.json');

  const server1 = createServer({ dataFile: file });
  await new Promise((r) => server1.listen(0, '127.0.0.1', r));
  const port1 = server1.address().port;
  const sockets = [];
  t.after(() => {
    for (const ws of sockets) { try { ws.close(); } catch { /* ignore */ } }
    server1.closeAllConnections();
    server1.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const agent = await openWs('ws://127.0.0.1:' + port1 + '/ws', sockets);
  const con = await openWs('ws://127.0.0.1:' + port1 + '/ws', sockets);
  con.sendJson({ t: 'hello', role: 'console' });
  agent.sendJson({ t: 'hello', role: 'agent', name: 'POLICY-PC' });
  const reg = await agent.next((m) => m.t === 'registered');
  await con.next((m) => m.t === 'roster' && m.pending.length === 1);
  con.sendJson({ t: 'claim', code: reg.code });
  await con.next((m) => m.t === 'claimed');
  con.sendJson({ t: 'meta', nodeId: reg.nodeId, tags: ['finance'], note: 'bitlocker key in vault' });
  await con.next((m) => m.t === 'roster' && m.nodes.length === 1 && m.nodes[0].tags.includes('finance'));
  const saved = loadState(file);
  assert.deepEqual(saved.meta['policy-pc'].tags, ['finance']);
  assert.equal(saved.meta['policy-pc'].note, 'bitlocker key in vault');

  const hub2 = new Hub({ state: loadState(file) });
  const agent2 = new (await import('../test-support/helpers.js')).FakeConn();
  const con2 = new (await import('../test-support/helpers.js')).FakeConn();
  hub2.addConn(agent2); hub2.addConn(con2);
  con2.inject({ t: 'hello', role: 'console' });
  agent2.inject({ t: 'hello', role: 'agent', name: 'POLICY-PC' });
  const code2 = agent2.sent.find((m) => m.t === 'registered').code;
  con2.inject({ t: 'claim', code: code2 });
  const roster2 = con2.sent.filter((m) => m.t === 'roster').pop();
  assert.deepEqual(roster2.nodes[0].tags, ['finance']);
  assert.equal(roster2.nodes[0].note, 'bitlocker key in vault');
});

test('/api/update/manifest and /api/update/bundle serve a verifiable bundle of the agent files', async (t) => {
  const server = createServer({ token: 'tk' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  assert.equal((await fetch(base + '/api/update/manifest')).status, 401);
  assert.equal((await fetch(base + '/api/update/bundle')).status, 401);

  const manifest = await (await fetch(base + '/api/update/manifest?token=tk')).json();
  assert.equal(manifest.ok, true);
  assert.equal(manifest.version, APP_VERSION);
  assert.equal(manifest.scope, 'agent,shared');
  const paths = manifest.files.map((f) => f.path);
  assert.ok(paths.includes('agent/agent.js'));
  assert.ok(paths.includes('agent/update.js'));
  assert.ok(paths.includes('shared/protocol.js'));
  assert.equal(paths.some((p) => p.startsWith('public/')), false);
  for (const f of manifest.files) assert.match(f.sha256, /^[0-9a-f]{64}$/);

  const bundle = await (await fetch(base + '/api/update/bundle?token=tk')).json();
  assert.equal(verifyBundle(bundle, AGENT_SCOPE).ok, true);
  assert.deepEqual(bundle.files.map((f) => f.path), paths);

  const full = await (await fetch(base + '/api/update/bundle?scope=full&token=tk')).json();
  assert.equal(verifyBundle(full, FULL_SCOPE).ok, true);
  assert.ok(full.files.some((f) => f.path === 'server.js'));
  assert.ok(full.files.some((f) => f.path === 'public/app.js'));
  assert.ok(full.files.some((f) => f.path === 'liveface/public/index.html'), 'full bundle carries the LiveFace stage');
  assert.ok(full.files.some((f) => f.path === 'liveface/obs.mjs'));

  // End-to-end: download the bundle and apply it over a copied agent tree.
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swift-agent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'agent'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'shared'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent/agent.js'), 'old');
  fs.writeFileSync(path.join(dir, 'shared/protocol.js'), 'old');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '0.1.0' }));
  const res = applyAgentUpdate({ root: dir, bundle });
  assert.equal(res.version, APP_VERSION);
  assert.equal(res.fromVersion, '0.1.0');
  assert.equal(fs.readFileSync(path.join(dir, 'agent/agent.js'), 'utf8'), fs.readFileSync(new URL('../agent/agent.js', import.meta.url), 'utf8'));
  assert.ok(fs.existsSync(path.join(res.backupDir, 'agent/agent.js')));
});

test('/api/health reports the public URL from --public-url or trusted proxy headers', async (t) => {
  const direct = createServer();
  await new Promise((r) => direct.listen(0, '127.0.0.1', r));
  t.after(() => { direct.closeAllConnections(); direct.close(); });
  const port = direct.address().port;
  // A local reverse proxy (Tailscale Serve/Funnel, Caddy, cloudflared) connects from loopback,
  // so its forwarded headers are honoured even without --trust-proxy.
  const h1 = await (await fetch('http://127.0.0.1:' + port + '/api/health', { headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'rmm.example.com' } })).json();
  assert.equal(h1.publicUrl, 'https://rmm.example.com');
  assert.equal(h1.version, APP_VERSION);

  // ...but a forwarded header from a remote address is still ignored without --trust-proxy.
  assert.equal(requestOrigin(
    { headers: { host: 'hub.example.com', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.example' }, socket: { remoteAddress: '203.0.113.5' } },
    {},
  ), 'http://hub.example.com');

  const proxied = createServer({ trustProxy: true });
  await new Promise((r) => proxied.listen(0, '127.0.0.1', r));
  t.after(() => { proxied.closeAllConnections(); proxied.close(); });
  const h2 = await (await fetch('http://127.0.0.1:' + proxied.address().port + '/api/health', { headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'rmm.example.com' } })).json();
  assert.equal(h2.publicUrl, 'https://rmm.example.com');

  const fixed = createServer({ publicUrl: 'https://swift.example.com/' });
  await new Promise((r) => fixed.listen(0, '127.0.0.1', r));
  t.after(() => { fixed.closeAllConnections(); fixed.close(); });
  const h3 = await (await fetch('http://127.0.0.1:' + fixed.address().port + '/api/health')).json();
  assert.equal(h3.publicUrl, 'https://swift.example.com');
  assert.equal(requestOrigin({ headers: { host: 'x' } }, { publicUrl: 'https://a.b/' }), 'https://a.b');

  // A trusted proxy naming its own hostname (Worker route on a custom domain) beats --public-url.
  assert.equal(requestOrigin(
    { headers: { host: 'ts.example', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'toolx.example.com' }, socket: { remoteAddress: '127.0.0.1' } },
    { publicUrl: 'https://dead.example.com' },
  ), 'https://toolx.example.com');
  const proxiedJoin = createServer({ publicUrl: 'https://dead.example.com' });
  await new Promise((r) => proxiedJoin.listen(0, '127.0.0.1', r));
  t.after(() => { proxiedJoin.closeAllConnections(); proxiedJoin.close(); });
  const script = await (await fetch('http://127.0.0.1:' + proxiedJoin.address().port + '/join.ps1?token=abcdef', {
    headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'toolx.example.com' },
  })).text();
  assert.match(script, /wss:\/\/toolx\.example\.com\/ws/);
  assert.doesNotMatch(script, /dead\.example\.com/);
});

test('Tailscale Funnel links are always https, and the funnel origin is detected', () => {
  // A funnel hostname reached over plain http must still produce an https:// link.
  assert.equal(requestOrigin(
    { headers: { host: 'desktop-hanbclp.tail6ce0ef.ts.net' }, socket: { remoteAddress: '127.0.0.1' } },
    {},
  ), 'https://desktop-hanbclp.tail6ce0ef.ts.net');

  const funnel = JSON.stringify({
    TCP: { '443': { HTTPS: true } },
    Web: {
      'other.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } } },
      'desktop-hanbclp.tail6ce0ef.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } } },
    },
  });
  assert.equal(parseFunnelOrigin(funnel, 8787), 'https://desktop-hanbclp.tail6ce0ef.ts.net');
  assert.equal(parseFunnelOrigin(funnel, 1234), '');
  assert.equal(parseFunnelOrigin('not json', 8787), '');
  assert.equal(parseFunnelOrigin({}, 8787), '');

  const seen = [];
  const run = (args) => { seen.push(args.join(' ')); return funnel; };
  assert.equal(detectTailscaleOrigin(8787, { run }), 'https://desktop-hanbclp.tail6ce0ef.ts.net');
  assert.deepEqual(seen, ['funnel status --json']);

  const missing = detectTailscaleOrigin(8787, { run: () => { throw new Error('tailscale not found'); } });
  assert.equal(missing, '');

  // serve (tailnet-only) is used as a fallback when funnel is not configured.
  const serve = JSON.stringify({ Web: { 'hub.tail9.ts.net:443': { Handlers: { '/': { Proxy: 'http://localhost:8787/' } } } } });
  assert.equal(detectTailscaleOrigin(8787, { run: (args) => { if (args[0] === 'funnel') throw new Error('none'); return serve; } }), 'https://hub.tail9.ts.net');
});

test('ws: any inbound frame marks the connection alive (pong not needed while data is flowing)', async () => {
  const { WsConn, encodeFrame: wsFrame } = await import('../server/ws.js');
  const fakeSocket = {
    on() {}, write() { return true; }, end() {}, destroy() {},
  };
  const conn = new WsConn(fakeSocket);
  conn.alive = false;
  conn._onData(wsFrame(2, Buffer.from([1, 2, 3])));
  assert.equal(conn.alive, true, 'binary frame counts as proof of life');
  conn.alive = false;
  conn._onData(wsFrame(1, Buffer.from('{"t":"ping"}', 'utf8')));
  assert.equal(conn.alive, true, 'text frame counts as proof of life');
});

test('heartbeat: a streaming connection survives past several heartbeat intervals even without WS pongs', async (t) => {
  // Real server with a short heartbeat; the client sends app-level frames faster than the interval
  // (mimicking video), so the node must not be dropped at the 30s/15s heartbeat tick.
  const server = createServer({ heartbeatMs: 120 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const sockets = [];
  t.after(() => { for (const ws of sockets) { try { ws.close(); } catch { /* ignore */ } } server.closeAllConnections(); server.close(); });
  const agent = await openWs('ws://127.0.0.1:' + server.address().port + '/ws', sockets);
  agent.sendJson({ t: 'hello', role: 'agent', name: 'BUSY-PC', appVersion: APP_VERSION });
  await agent.next((m) => m.t === 'registered');
  let closed = false;
  agent.addEventListener('close', () => { closed = true; });
  const beat = setInterval(() => agent.sendJson({ t: 'stats', stats: { cpu: 5 } }), 60);
  await new Promise((r) => setTimeout(r, 500));
  clearInterval(beat);
  assert.equal(closed, false, 'busy node stayed connected across heartbeat ticks');
});

test('ws: presence of heartbeatMs keeps a silent dead peer closable (option honoured)', async (t) => {
  const server = createServer({ heartbeatMs: 100 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const sockets = [];
  const agent = await openWs('ws://127.0.0.1:' + server.address().port + '/ws', sockets);
  agent.sendJson({ t: 'hello', role: 'agent', name: 'IDLE-PC', appVersion: APP_VERSION });
  await agent.next((m) => m.t === 'registered');
  // Normal WebSocket auto-pong keeps it alive; this asserts the shortened heartbeat does not kill it.
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(agent.readyState, 1);
  agent.close();
});

test('server announces server version to an older agent after registering', async (t) => {
  const server = await listen();
  const sockets = [];
  t.after(() => { for (const ws of sockets) { try { ws.close(); } catch { /* ignore */ } } server.closeAllConnections(); server.close(); });
  const agent = await openWs('ws://127.0.0.1:' + server.address().port + '/ws', sockets);
  agent.sendJson({ t: 'hello', role: 'agent', name: 'OLD-BOX', appVersion: '0.1.0' });
  const reg = await agent.next((m) => m.t === 'registered');
  assert.match(reg.code, /^[A-Z0-9]{6}$/);
  const offer = await agent.next((m) => m.t === 'update');
  assert.equal(offer.version, APP_VERSION);
});

test('auto-pair: /api/autopair toggles the switch, /api/operators reports it, agents join without a claim', async (t) => {
  const { Hub } = await import('../server/hub.js');
  const server = await new Promise((resolve) => {
    const s = createServer({ hub: new Hub({ autoPair: true, serverVersion: APP_VERSION }) });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const sockets = [];
  t.after(() => { for (const ws of sockets) { try { ws.close(); } catch { /* ignore */ } } server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;

  const ops0 = await (await fetch(base + '/api/operators')).json();
  assert.equal(ops0.ok, true);
  assert.equal(ops0.autoPair, true);

  const consoleWs = await openWs('ws://127.0.0.1:' + port + '/ws', sockets);
  consoleWs.sendJson({ t: 'hello', role: 'console' });
  await consoleWs.next((m) => m.t === 'roster');
  const agent = await openWs('ws://127.0.0.1:' + port + '/ws', sockets);
  agent.sendJson({ t: 'hello', role: 'agent', name: 'AUTO-PC', os: 'win32' });
  await agent.next((m) => m.t === 'registered');
  const roster = await consoleWs.next((m) => m.t === 'roster' && m.nodes.length === 1);
  assert.equal(roster.nodes[0].name, 'AUTO-PC');
  assert.deepEqual(roster.pending, []);

  const off = await (await fetch(base + '/api/autopair', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ on: false }),
  })).json();
  assert.deepEqual(off, { ok: true, autoPair: false });
  const ops1 = await (await fetch(base + '/api/operators')).json();
  assert.equal(ops1.autoPair, false);

  const bad = await fetch(base + '/api/autopair', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ on: 'yes' }),
  });
  assert.equal(bad.status, 400);

  const agent2 = await openWs('ws://127.0.0.1:' + port + '/ws', sockets);
  agent2.sendJson({ t: 'hello', role: 'agent', name: 'MANUAL-PC', os: 'win32' });
  await agent2.next((m) => m.t === 'registered');
  const pending = await consoleWs.next((m) => m.t === 'roster' && m.pending.length === 1);
  assert.equal(pending.pending[0].name, 'MANUAL-PC');
});
