// LiveFace in the Hub: link + capability helpers, signed grants, token-gated stage and role-gated OBS.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server.js';
import {
  livefaceCaps, livefaceLink, livefaceStageLink, isLivefaceApi, parseCookies, livefaceGatePage,
  LIVEFACE_GRANT_COOKIE, LIVEFACE_GRANT_TTL_MS,
} from '../shared/liveface.js';
import { createGrantSecret, issueGrant, verifyGrant } from '../shared/liveface-grant.js';
import { addOperator, revokeOperator } from '../shared/operators.js';

async function startServer(t, options = {}) {
  const server = createServer(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { server, base: 'http://127.0.0.1:' + server.address().port };
}

function cookieOf(res) {
  const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie()[0] : res.headers.get('set-cookie');
  return String(raw || '').split(';')[0];
}

async function signIn(base, token) {
  const res = await fetch(base + '/liveface/?token=' + encodeURIComponent(token), { redirect: 'manual' });
  assert.equal(res.status, 302, 'token link redirects to clean URL');
  const setCookie = res.headers.get('set-cookie') || '';
  assert.match(setCookie, new RegExp(LIVEFACE_GRANT_COOKIE + '='));
  assert.match(setCookie, /HttpOnly/);
  return cookieOf(res);
}

async function createOperator(base, master, name, role) {
  const r = await fetch(base + '/api/operators', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-swift-token': master },
    body: JSON.stringify({ name, role }),
  });
  assert.equal(r.status, 201);
  return r.json();
}

test('liveface helpers: caps follow roles, links encode tokens, gate page escapes errors', () => {
  assert.deepEqual(livefaceCaps('viewer'), { view: true, control: false, admin: false });
  assert.deepEqual(livefaceCaps('operator'), { view: true, control: true, admin: false });
  assert.deepEqual(livefaceCaps('admin'), { view: true, control: true, admin: true });
  assert.equal(livefaceLink('http://hub:8787/', 'srm_ab+/'), 'http://hub:8787/liveface/?token=srm_ab%2B%2F');
  assert.equal(livefaceLink('http://hub:8787', ''), 'http://hub:8787/liveface/');
  assert.equal(livefaceStageLink('http://hub:8787', 'tok'), 'http://hub:8787/liveface/?stage=1&token=tok');
  assert.equal(isLivefaceApi('/liveface/api/obs'), true);
  assert.equal(isLivefaceApi('/api/health'), false);
  assert.deepEqual(parseCookies('a=1; ' + LIVEFACE_GRANT_COOKIE + '=v1.x.y; b=%20'), { a: '1', [LIVEFACE_GRANT_COOKIE]: 'v1.x.y', b: ' ' });
  const page = livefaceGatePage({ error: 'bad <token> & "quoted"' });
  assert.match(page, /<form method="get" action="\/liveface\/"/);
  assert.equal(page.includes('bad <token>'), false);
  assert.match(page, /bad &lt;token&gt; &amp; &quot;quoted&quot;/);
  assert.equal(page.includes('id="recheck"'), false, 'plain gate has no stage-off retry');
  const off = livefaceGatePage({ error: 'stage off', stageOff: true });
  assert.match(off, /id="recheck"/);
  assert.match(off, /\.\/api\/session/, 'stage-off gate polls the session endpoint');
  assert.match(off, /location\.reload\(\)/, 'stage-off gate reopens itself when Stage returns');
  assert.match(off, /setInterval\(check,3000\)/);
});

test('grants: signed, expiring, tied to the live operator list', () => {
  const secret = createGrantSecret();
  const now = 1_000_000;
  const made = addOperator([], { name: 'Sam', role: 'operator', now });
  const auth = { ok: true, kind: 'operator', id: made.operator.id, role: 'operator', name: 'Sam' };
  const grant = issueGrant(secret, auth, { now });
  assert.equal(verifyGrant(secret, grant, { operators: made.list, now: now + 1000 }).role, 'operator');
  assert.equal(verifyGrant(secret, grant, { operators: made.list, now: now + LIVEFACE_GRANT_TTL_MS + 1 }), null, 'expired');
  assert.equal(verifyGrant(createGrantSecret(), grant, { operators: made.list, now: now + 1000 }), null, 'wrong secret');
  assert.equal(verifyGrant(secret, grant.slice(0, -2) + 'zz', { operators: made.list, now: now + 1000 }), null, 'tampered signature');
  const live = addOperator([], { name: 'Sam', role: 'viewer', now, token: 'srm_fixed_token_123' });
  const viewerGrant = issueGrant(secret, { ...auth, id: live.operator.id }, { now });
  assert.equal(verifyGrant(secret, viewerGrant, { operators: live.list, now: now + 10 }).role, 'viewer', 'role read from live record');
  const revoked = revokeOperator(live.list, live.operator.id, { now: now + 20 });
  assert.equal(verifyGrant(secret, viewerGrant, { operators: revoked.list, now: now + 30 }), null, 'revoked operator loses the grant');
  const masterGrant = issueGrant(secret, { ok: true, kind: 'master', role: 'admin', name: 'owner' }, { now });
  assert.equal(verifyGrant(secret, masterGrant, { hasMaster: true, now: now + 10 }).role, 'admin');
  assert.equal(verifyGrant(secret, masterGrant, { hasMaster: false, now: now + 10 }), null, 'master grant dies without a master token');
  const openGrant = issueGrant(secret, { ok: true, kind: 'open', role: 'admin', name: 'owner' }, { now });
  assert.equal(verifyGrant(secret, openGrant, { hasMaster: false, operators: [], now: now + 10 }).kind, 'open');
  assert.equal(verifyGrant(secret, openGrant, { hasMaster: false, operators: made.list, now: now + 10 }), null, 'open grant dies once a token exists');
});

test('gate: /liveface/ requires a Hub token, exchanges it for a cookie and serves the stage', async (t) => {
  const { base } = await startServer(t, { token: 'master-secret' });
  const gate = await fetch(base + '/liveface/');
  assert.equal(gate.status, 401);
  assert.match(gate.headers.get('content-type'), /text\/html/);
  assert.match(await gate.text(), /name="token"/);
  assert.equal((await fetch(base + '/liveface/app.js')).status, 401);
  assert.equal((await fetch(base + '/liveface/api/session')).status, 401);
  const wrong = await fetch(base + '/liveface/?token=nope');
  assert.equal(wrong.status, 401);
  assert.match(await wrong.text(), /rejected/);

  const health = await (await fetch(base + '/liveface/api/health')).json();
  assert.equal(health.ok, true);
  assert.equal(health.name, 'LiveFace');
  assert.equal(health.auth, 'required');
  const hubHealth = await (await fetch(base + '/api/health')).json();
  assert.equal(hubHealth.liveface, true);

  const r = await fetch(base + '/liveface/?token=master-secret&stage=1', { redirect: 'manual' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/liveface/?stage=1');
  const cookie = cookieOf(r);
  const html = await fetch(base + '/liveface/', { headers: { cookie } });
  assert.equal(html.status, 200);
  assert.match(await html.text(), /id="st-role"/);
  const js = await fetch(base + '/liveface/app.js', { headers: { cookie } });
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /javascript/);
  const mod = await fetch(base + '/liveface/vendor/mediapipe/vision_bundle.mjs', { headers: { cookie } });
  assert.equal(mod.status, 200);
  assert.match(mod.headers.get('content-type'), /javascript/, 'ES module MIME for MediaPipe vision bundle');
  const wasm = await fetch(base + '/liveface/vendor/mediapipe/wasm/vision_wasm_internal.wasm', { headers: { cookie } });
  assert.equal(wasm.status, 200);
  assert.equal(wasm.headers.get('content-type'), 'application/wasm');
  const session = await (await fetch(base + '/liveface/api/session', { headers: { cookie } })).json();
  assert.equal(session.role, 'admin');
  assert.deepEqual(session.caps, { view: true, control: true, admin: true });
  assert.match(session.grant, /^v1\./);
  assert.equal((await fetch(base + '/liveface/..%2f..%2fserver.js', { headers: { cookie } })).status, 404);
  assert.equal((await fetch(base + '/liveface/', { method: 'POST', headers: { cookie } })).status, 405);
});

test('roles: viewer can open the stage but not drive OBS, operator can, admin can; audit records it', async (t) => {
  const calls = [];
  const { base } = await startServer(t, {
    token: 'master-secret',
    obsActionImpl: async (action, opts) => { calls.push({ action, opts }); return { ok: true, action, scene: 'LiveFace', url: opts.url, allowedOrigins: opts.allowedOrigins }; },
  });
  const viewer = await createOperator(base, 'master-secret', 'Vic', 'viewer');
  const operator = await createOperator(base, 'master-secret', 'Sam', 'operator');
  const viewerCookie = await signIn(base, viewer.token);
  const operatorCookie = await signIn(base, operator.token);

  const vs = await (await fetch(base + '/liveface/api/session', { headers: { cookie: viewerCookie } })).json();
  assert.equal(vs.role, 'viewer');
  assert.deepEqual(vs.caps, { view: true, control: false, admin: false });
  const os = await (await fetch(base + '/liveface/api/session', { headers: { cookie: operatorCookie } })).json();
  assert.equal(os.name, 'Sam');
  assert.deepEqual(os.caps, { view: true, control: true, admin: false });

  const denied = await fetch(base + '/liveface/api/obs', {
    method: 'POST', headers: { cookie: viewerCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'setup', host: '127.0.0.1', port: 4455 }),
  });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).code, 'forbidden');
  assert.equal(calls.length, 0, 'viewer never reaches OBS');

  const allowed = await fetch(base + '/liveface/api/obs', {
    method: 'POST', headers: { cookie: operatorCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'setup', host: '127.0.0.1', port: 4455 }),
  });
  assert.equal(allowed.status, 200);
  const out = await allowed.json();
  assert.equal(out.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, 'setup');
  assert.deepEqual(calls[0].opts.allowedOrigins, [base]);
  assert.match(calls[0].opts.stageUrl, new RegExp(base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/liveface/\\?stage=1&grant=v1\.'));

  const headerCall = await fetch(base + '/liveface/api/obs', {
    method: 'POST', headers: { 'x-swift-token': operator.token, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'status' }),
  });
  assert.equal(headerCall.status, 200);
  assert.equal(calls.length, 2, 'operator token header works without a cookie');

  const badHost = await (await fetch(base + '/liveface/api/obs', {
    method: 'POST', headers: { cookie: operatorCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'status', host: '10.0.0.5' }),
  })).json();
  assert.equal(badHost.ok, false);
  assert.match(badHost.error, /local/);
  assert.equal(calls.length, 2, 'non-loopback host rejected before calling OBS');

  const presetRes = await fetch(base + '/liveface/api/obs/preset', { headers: { cookie: viewerCookie } });
  assert.equal(presetRes.status, 200);
  assert.match(presetRes.headers.get('content-disposition'), /LiveFace-scene\.json/);
  const preset = await presetRes.json();
  const src = preset.sources.find((s) => s.id === 'browser_source');
  assert.ok(src.settings.url.startsWith(base + '/liveface/?stage=1&grant=v1.'), 'preset stage URL points at the Hub');
  const customPreset = await (await fetch(base + '/liveface/api/obs/preset?url=' + encodeURIComponent(base + '/liveface/?stage=1'), { headers: { cookie: viewerCookie } })).json();
  assert.equal(customPreset.sources.find((s) => s.id === 'browser_source').settings.url, base + '/liveface/?stage=1');
  const evilPreset = await (await fetch(base + '/liveface/api/obs/preset?url=' + encodeURIComponent('http://evil.example.com/?stage=1'), { headers: { cookie: viewerCookie } })).json();
  assert.equal(evilPreset.sources.find((s) => s.id === 'browser_source').settings.url.includes('evil.example.com'), false, 'foreign origins fall back to the Hub stage');

  const audit = await (await fetch(base + '/api/audit?token=master-secret')).json();
  const entries = audit.entries.filter((e) => e.type === 'liveface.obs');
  assert.equal(entries.length, 2);
  assert.equal(entries[0].by, 'Sam');
  assert.match(entries[0].text, /LiveFace OBS setup/);

  // Stage/OBS links carry a signed grant instead of the raw operator token.
  const stageGrant = JSON.parse(JSON.stringify(os)).grant;
  const staged = await fetch(base + '/liveface/?stage=1&grant=' + encodeURIComponent(stageGrant), { redirect: 'manual' });
  assert.equal(staged.status, 302);
  assert.equal(staged.headers.get('location'), '/liveface/?stage=1');
  const grandPage = await fetch(base + '/liveface/', { headers: { cookie: cookieOf(staged) } });
  assert.equal(grandPage.status, 200);
});

test('revocation, logout and a missing LiveFace folder', async (t) => {
  const { base } = await startServer(t, { token: 'master-secret' });
  const op = await createOperator(base, 'master-secret', 'Rev', 'operator');
  const cookie = await signIn(base, op.token);
  assert.equal((await fetch(base + '/liveface/api/session', { headers: { cookie } })).status, 200);
  const rev = await fetch(base + '/api/operators/revoke', {
    method: 'POST', headers: { 'x-swift-token': 'master-secret', 'content-type': 'application/json' },
    body: JSON.stringify({ id: op.operator.id }),
  });
  assert.equal(rev.status, 200);
  assert.equal((await fetch(base + '/liveface/api/session', { headers: { cookie } })).status, 401, 'revoked operator loses the stage at once');

  const adminCookie = await signIn(base, 'master-secret');
  const out = await fetch(base + '/liveface/api/logout', { method: 'POST', headers: { cookie: adminCookie } });
  assert.equal(out.status, 200);
  assert.match(out.headers.get('set-cookie') || '', /Max-Age=0/);

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-empty-'));
  const { base: bare } = await startServer(t, { token: 'master-secret', livefaceDir: empty });
  const h = await (await fetch(bare + '/api/health')).json();
  assert.equal(h.liveface, false);
  const c = await signIn(bare, 'master-secret');
  assert.equal((await fetch(bare + '/liveface/', { headers: { cookie: c } })).status, 404);
});

test('console and build carry the LiveFace workspace link', () => {
  const html = fs.readFileSync('public/index.html', 'utf8');
  assert.match(html, /id="ws-liveface"/);
  const js = fs.readFileSync('public/app.js', 'utf8');
  assert.match(js, /livefaceLink\(location\.origin, authToken\)/);
  const build = fs.readFileSync('scripts/build-page.js', 'utf8');
  assert.match(build, /shared\/liveface\.js/);
  const landing = fs.readFileSync('public/landing.html', 'utf8');
  assert.match(landing, /id="go-liveface"[^>]*href="\/liveface\/"/);
  assert.match(landing, /land-liveface-stage/);
  const landingJs = fs.readFileSync('public/landing.js', 'utf8');
  assert.match(landingJs, /liveface\/\?stage=1/);
  assert.match(landingJs, /j\.liveface === false/);
  const lfHtml = fs.readFileSync('liveface/public/index.html', 'utf8');
  assert.match(lfHtml, /id="st-role"/);
  const lfJs = fs.readFileSync('liveface/public/app.js', 'utf8');
  assert.match(lfJs, /applySessionUI/);
  assert.match(lfJs, /stageLink\('stage=1'\)/);
});

function openWs(url, track = []) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    track.push(ws);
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
    ws.addEventListener('error', () => reject(new Error('ws failed')));
  });
}

test('livefaceCaps honours per-token stage/obs overrides', () => {
  assert.deepEqual(livefaceCaps('operator', { stage: false }), { view: false, control: false, admin: false });
  assert.deepEqual(livefaceCaps('operator', { stage: true, obs: false }), { view: true, control: false, admin: false });
  assert.deepEqual(livefaceCaps('viewer', { stage: true, obs: true }), { view: true, control: false, admin: false });
  assert.deepEqual(livefaceCaps('admin', { stage: true, obs: false }), { view: true, control: false, admin: true });
  assert.deepEqual(livefaceCaps('admin', null), { view: true, control: true, admin: true });
});

test('per-operator LiveFace toggles: stage off blocks the stage + API, obs off blocks OBS, changes apply live', async (t) => {
  const calls = [];
  const { base } = await startServer(t, {
    token: 'master-secret',
    obsActionImpl: async (action, opts) => { calls.push({ action, opts }); return { ok: true, action, scene: 'LiveFace' }; },
  });
  const adminHeaders = { 'x-swift-token': 'master-secret', 'content-type': 'application/json' };
  const sam = await createOperator(base, 'master-secret', 'Sam', 'operator');
  const cookie = await signIn(base, sam.token);

  let s = await (await fetch(base + '/liveface/api/session', { headers: { cookie } })).json();
  assert.deepEqual(s.caps, { view: true, control: true, admin: false });

  const off = await fetch(base + '/api/operators/liveface', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ id: sam.operator.id, stage: false, obs: true }) });
  assert.equal(off.status, 200);
  const offj = await off.json();
  assert.deepEqual(offj.caps, { view: false, control: false, admin: false });
  assert.equal(offj.operator.liveface.stage, false);

  const pageOff = await fetch(base + '/liveface/', { headers: { cookie } });
  assert.equal(pageOff.status, 403);
  const pageOffHtml = await pageOff.text();
  assert.match(pageOffHtml, /turned off/);
  assert.match(pageOffHtml, /id="recheck"/, 'stage-off page offers Check again');
  assert.match(pageOffHtml, /\.\/api\/session/, 'stage-off page polls the session and reloads when Stage is back');
  assert.equal((await fetch(base + '/liveface/app.js', { headers: { cookie } })).status, 403);
  assert.equal((await fetch(base + '/liveface/vendor/mediapipe/face_landmarker.task', { method: 'HEAD', headers: { cookie } })).status, 403, 'vendor model blocked while stage off');
  s = await (await fetch(base + '/liveface/api/session', { headers: { cookie } })).json();
  assert.equal(s.caps.view, false, 'session still answers 200 with caps.view=false so the page can recheck');
  const offObs = await fetch(base + '/liveface/api/obs', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'status' }) });
  assert.equal(offObs.status, 403);
  assert.equal((await offObs.json()).code, 'stage_off', 'stage-off API error carries a distinct code');
  const offPresence = await fetch(base + '/liveface/api/presence', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ active: true }) });
  assert.equal(offPresence.status, 403);
  assert.equal((await offPresence.json()).code, 'stage_off');
  assert.equal(calls.length, 0);

  // Stage back on, OBS off
  await fetch(base + '/api/operators/liveface', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ id: sam.operator.id, stage: true, obs: false }) });
  assert.equal((await fetch(base + '/liveface/', { headers: { cookie } })).status, 200, 'stage works again immediately');
  s = await (await fetch(base + '/liveface/api/session', { headers: { cookie } })).json();
  assert.deepEqual(s.caps, { view: true, control: false, admin: false });
  const denied = await fetch(base + '/liveface/api/obs', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'setup' }) });
  assert.equal(denied.status, 403);
  assert.equal(calls.length, 0);

  // OBS back on through a partial update
  const partial = await fetch(base + '/api/operators/liveface', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ id: sam.operator.id, liveface: { obs: true } }) });
  const pj = await partial.json();
  assert.deepEqual(pj.caps, { view: true, control: true, admin: false });
  const allowed = await fetch(base + '/liveface/api/obs', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'status' }) });
  assert.equal(allowed.status, 200);
  assert.equal(calls.length, 1);

  // Clear override with null → back to role defaults
  const clear = await fetch(base + '/api/operators/liveface', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ id: sam.operator.id, liveface: null }) });
  assert.equal(clear.status, 200);
  assert.equal((await clear.json()).operator.liveface, null);

  // Bad payloads and non-admin access
  assert.equal((await fetch(base + '/api/operators/liveface', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ id: sam.operator.id }) })).status, 400);
  assert.equal((await fetch(base + '/api/operators/liveface', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ id: 'missing', stage: true }) })).status, 404);
  const vic = await createOperator(base, 'master-secret', 'Vic', 'viewer');
  const vicHeaders = { 'x-swift-token': vic.token, 'content-type': 'application/json' };
  assert.equal((await fetch(base + '/api/operators/liveface', { method: 'POST', headers: vicHeaders, body: JSON.stringify({ id: sam.operator.id, stage: false }) })).status, 403);

  // Create an operator with LiveFace toggles straight away
  const made = await fetch(base + '/api/operators', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ name: 'NoStage', role: 'operator', liveface: { stage: true, obs: false } }) });
  assert.equal(made.status, 201);
  const madeJ = await made.json();
  assert.deepEqual(madeJ.operator.liveface, { stage: true, obs: false });
  const noStageCookie = await signIn(base, madeJ.token);
  const ns = await (await fetch(base + '/liveface/api/session', { headers: { cookie: noStageCookie } })).json();
  assert.deepEqual(ns.caps, { view: true, control: false, admin: false });

  const audit = await (await fetch(base + '/api/audit?token=master-secret')).json();
  const lfAudit = audit.entries.filter((e) => e.type === 'operator.liveface');
  assert.ok(lfAudit.length >= 3);
  assert.match(lfAudit[0].text, /LiveFace access for Sam/);
  assert.equal(lfAudit[0].by, 'owner');
});

test('presence: stage joins are audited, broadcast live and served as a snapshot to consoles', async (t) => {
  const { base } = await startServer(t, { token: 'master-secret' });
  const wsBase = base.replace(/^http/, 'ws') + '/ws?token=master-secret';
  const sockets = [];
  t.after(() => { for (const ws of sockets) { try { ws.close(); } catch { /* ignore */ } } });
  const consoleWs = await openWs(wsBase, sockets);
  consoleWs.sendJson({ t: 'hello', role: 'console' });
  await consoleWs.next((m) => m.t === 'roster');
  const empty = await consoleWs.next((m) => m.t === 'liveface');
  assert.deepEqual(empty.presence, []);

  const cookie = await signIn(base, 'master-secret');
  const post = async (body) => (await fetch(base + '/liveface/api/presence', {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })).json();
  const first = await post({ active: true, cameraOn: true, face: 'Mei', faces: 2, stage: false });
  assert.equal(first.ok, true);
  assert.equal(first.presence.length, 1);
  assert.equal(first.presence[0].name, 'owner');
  assert.equal(first.presence[0].cameraOn, true);
  assert.equal(first.presence[0].face, 'Mei');
  assert.equal(first.presence[0].faces, 2);
  const pushed = await consoleWs.next((m) => m.t === 'liveface' && Array.isArray(m.presence) && m.presence.length === 1);
  assert.equal(pushed.presence[0].face, 'Mei');

  const second = await post({ active: true, cameraOn: true, face: 'Mei + James', faces: 2, stage: true });
  assert.equal(second.presence[0].stage, true);
  assert.equal(second.presence[0].face, 'Mei + James');
  await consoleWs.next((m) => m.t === 'liveface' && m.presence[0] && m.presence[0].face === 'Mei + James');

  let audit = await (await fetch(base + '/api/audit?token=master-secret')).json();
  let entries = audit.entries.filter((e) => e.type === 'liveface.stage');
  assert.equal(entries.length, 1, 'only the opening is audited, not heartbeats');
  assert.match(entries[0].text, /owner opened LiveFace/);
  assert.equal(entries[0].by, 'owner');

  // A console connecting later gets the current presence snapshot.
  const late = await openWs(wsBase, sockets);
  late.sendJson({ t: 'hello', role: 'console' });
  await late.next((m) => m.t === 'roster');
  const snap = await late.next((m) => m.t === 'liveface');
  assert.equal(snap.presence.length, 1);
  assert.equal(snap.presence[0].stage, true);

  const listed = await (await fetch(base + '/liveface/api/presence', { headers: { cookie } })).json();
  assert.equal(listed.presence.length, 1);

  const cleared = await post({ active: false });
  assert.equal(cleared.presence.length, 0);
  await consoleWs.next((m) => m.t === 'liveface' && m.presence.length === 0);
  audit = await (await fetch(base + '/api/audit?token=master-secret')).json();
  entries = audit.entries.filter((e) => e.type === 'liveface.stage');
  assert.equal(entries.length, 1, 'closing sends no audit entry');
  await post({ active: true, cameraOn: false, face: '', faces: 1, stage: false });
  audit = await (await fetch(base + '/api/audit?token=master-secret')).json();
  entries = audit.entries.filter((e) => e.type === 'liveface.stage');
  assert.equal(entries.length, 2, 're-opening after clearing logs a new join');
});

test('console and build carry the presence rail and operator LiveFace UI', () => {
  const html = fs.readFileSync('public/index.html', 'utf8');
  assert.match(html, /id="rail-live"/);
  const js = fs.readFileSync('public/app.js', 'utf8');
  assert.match(js, /case 'liveface'/);
  assert.match(js, /toggleOperatorLiveface/);
  assert.match(js, /livefaceStageLink\(location\.origin, authToken\)/);
  const lfHtml = fs.readFileSync('liveface/public/index.html', 'utf8');
  assert.match(lfHtml, /id="btn-duo"/);
  assert.match(lfHtml, /id="sb-pads"/);
  assert.match(lfHtml, /id="qr-stage"/);
  assert.match(lfHtml, /id="btn-trim"/);
  const lfJs = fs.readFileSync('liveface/public/app.js', 'utf8');
  assert.match(lfJs, /api\/presence/);
  assert.match(lfJs, /drawQRCanvas/);
  assert.match(lfJs, /createSoundboard/);
  assert.match(lfJs, /ensureDuoSource/);
  assert.match(lfJs, /renderTrimmedClip/);
});
