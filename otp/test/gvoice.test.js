import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, listen, PUBLIC_DIR } from '../server.mjs';
import { Store } from '../store.mjs';
import {
  bridgeRecord, bridgeRecords, buildBridgeScript, corsHeaders, gvNumber, gvStatus, syncGvPool,
  GV_ORIGIN, GV_PROVIDER, GV_STATUS_TTL_MS,
} from '../gvoice.mjs';

const TEMPLATE = fs.readFileSync(path.join(PUBLIC_DIR, 'gv-bridge.tmpl.js'), 'utf8');

function tmpDataFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otp-gv-'));
  return path.join(dir, 'data', 'state.json');
}

function stubTunnel() {
  const state = { running: false, provider: '', url: '', error: '', startedAt: 0, localPort: 8791 };
  return {
    status() { return { ...state }; },
    async start() { return { ok: false, ...state }; },
    stop() { return { ok: true, ...state }; },
  };
}

async function withServer(opts, fn) {
  const server = createServer({
    dataFile: opts.dataFile || tmpDataFile(),
    env: opts.env || {},
    now: opts.now,
    tunnel: stubTunnel(),
  });
  const port = await listen(server, 0);
  try {
    return await fn({ base: 'http://127.0.0.1:' + port, server });
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test('bridge template keeps the config placeholder and buildBridgeScript fills it safely', () => {
  assert.ok(TEMPLATE.includes('__OTP_CONFIG__'));
  assert.match(TEMPLATE, /@match\s+https:\/\/voice\.google\.com/);
  const js = buildBridgeScript(TEMPLATE, { baseUrl: 'http://127.0.0.1:8791/', token: 'a"b$&c', pollMs: 100 });
  assert.ok(!js.includes('__OTP_CONFIG__'));
  const line = js.split('\n').find((l) => l.trim().startsWith('var CONFIG = '));
  const cfg = JSON.parse(line.trim().replace(/^var CONFIG = /, '').replace(/;$/, ''));
  assert.deepEqual(cfg, { base: 'http://127.0.0.1:8791', token: 'a"b$&c', pollMs: 500 });
});

test('bridgeRecord normalises a Google Voice message: stable id, readable sender, extracted code', () => {
  const now = 1760000000000;
  const rec = bridgeRecord({ id: 'm1', from: 'Google', text: 'G-482913 is your Google verification code.' }, { now, number: '+14155550100' });
  assert.equal(rec.provider, GV_PROVIDER);
  assert.equal(rec.id, 'gvoice:m1');
  assert.equal(rec.code, '482913');
  assert.equal(rec.service, 'Google');
  assert.equal(rec.from, 'Google');
  assert.equal(rec.number, '+14155550100');
  assert.equal(rec.receivedAt, now);
  assert.equal(rec.source, 'gvoice');
  const phone = bridgeRecord({ from: '(415) 555-0199', text: 'Your code is 778899', to: '415 555 0100' }, { now });
  assert.equal(phone.from, '+14155550199');
  assert.equal(phone.number, '+14155550100');
  assert.equal(phone.code, '778899');
  const later = bridgeRecord({ id: 'm1', from: 'Google', text: 'G-482913 is your Google verification code.' }, { now: now + 5000, number: '+14155550100' });
  assert.equal(later.id, rec.id);
  assert.equal(bridgeRecord({ from: 'x', text: '   ' }), null);
});

test('bridgeRecords accepts a batch, a single message body, and caps the batch', () => {
  const batch = bridgeRecords({ messages: [{ id: 'a', text: 'code 111222' }, { id: 'b', text: '' }, { id: 'c', text: 'code 333444' }] });
  assert.deepEqual(batch.map((r) => r.id), ['gvoice:a', 'gvoice:c']);
  const single = bridgeRecords({ from: 'Bank', text: 'OTP 5566' });
  assert.equal(single.length, 1);
  assert.equal(single[0].code, '5566');
  const many = bridgeRecords({ messages: Array.from({ length: 140 }, (_, i) => ({ id: String(i), text: 'code ' + (100000 + i) })) });
  assert.equal(many.length, 100);
});

test('gvStatus reports configured, live window and stored message count', () => {
  const store = new Store(tmpDataFile());
  const t0 = 1760000000000;
  assert.equal(gvNumber(store, {}), '');
  assert.equal(gvNumber(store, { OTP_GV_NUMBER: '+1 415 555 0100' }), '+14155550100');
  store.setSettings({ gvNumber: '+14155550123' });
  assert.equal(gvNumber(store, { OTP_GV_NUMBER: '+14155550100' }), '+14155550123');
  store.recordMessage(bridgeRecord({ id: 'g1', from: 'Google', text: 'code 482913' }, { now: t0, number: '+14155550123' }));
  const s = gvStatus({ store, now: t0 + 1000 });
  assert.equal(s.provider, GV_PROVIDER);
  assert.equal(s.number, '+14155550123');
  assert.equal(s.configured, true);
  assert.equal(s.live, true);
  assert.equal(s.messages, 1);
  const stale = gvStatus({ store, now: t0 + GV_STATUS_TTL_MS + 1 });
  assert.equal(stale.live, false);
  const viaRuntime = gvStatus({ store, now: t0 + 1000, runtime: { lastAt: t0 + 900, lastCount: 3, added: 2, lastError: 'x' } });
  assert.equal(viaRuntime.lastCount, 3);
  assert.equal(viaRuntime.added, 2);
  assert.equal(viaRuntime.lastError, 'x');
});

test('syncGvPool adds, switches and removes the single local Google Voice card', () => {
  const store = new Store(tmpDataFile());
  syncGvPool(store, '(415) 555-0100');
  assert.equal(store.listNumbers().length, 1);
  assert.equal(store.listNumbers()[0].id, 'gvoice:+14155550100');
  assert.equal(store.listNumbers()[0].provider, 'gvoice');
  syncGvPool(store, '+14155550100');
  assert.equal(store.listNumbers().length, 1);
  syncGvPool(store, '+14155550111');
  assert.deepEqual(store.listNumbers().map((n) => n.phoneNumber), ['+14155550111']);
  syncGvPool(store, '');
  assert.equal(store.listNumbers().length, 0);
});

test('corsHeaders only echoes voice.google.com and allows the private-network preflight', () => {
  const h = corsHeaders({ headers: { origin: GV_ORIGIN } });
  assert.equal(h['access-control-allow-origin'], GV_ORIGIN);
  assert.equal(h['access-control-allow-private-network'], 'true');
  assert.match(h['access-control-allow-methods'], /POST/);
  const other = corsHeaders({ headers: { origin: 'https://evil.example' } });
  assert.equal(other['access-control-allow-origin'], GV_ORIGIN);
});

test('server: bridge script needs the token, injects base + token, sends CORS headers', async () => {
  await withServer({ env: { OTP_API_TOKEN: 'tok123' } }, async ({ base }) => {
    const denied = await fetch(base + '/gv-bridge.user.js');
    assert.equal(denied.status, 401);
    const res = await fetch(base + '/gv-bridge.user.js?token=tok123', { headers: { origin: GV_ORIGIN } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /javascript/);
    assert.equal(res.headers.get('access-control-allow-origin'), GV_ORIGIN);
    const js = await res.text();
    assert.ok(!js.includes('__OTP_CONFIG__'));
    assert.ok(js.includes('"base":"' + base + '"'), 'base url baked in from the request host');
    assert.ok(js.includes('"token":"tok123"'));
    assert.match(js, /GM_xmlhttpRequest/);
  });
});

test('server: ingest stores codes on the Google Voice card, dedupes, and reports live status', async () => {
  await withServer({ env: { OTP_API_TOKEN: 'tok' } }, async ({ base }) => {
    const auth = { authorization: 'Bearer tok', 'content-type': 'application/json' };
    const saved = await fetch(base + '/api/settings', { method: 'PUT', headers: auth, body: JSON.stringify({ gvNumber: '(415) 555-0100' }) });
    const sj = await saved.json();
    assert.equal(sj.ok, true);
    assert.equal(sj.settings.gv.number, '+14155550100');
    assert.equal(sj.settings.gv.configured, true);

    const badNum = await fetch(base + '/api/settings', { method: 'PUT', headers: auth, body: JSON.stringify({ gvNumber: 'abc' }) });
    assert.equal(badNum.status, 400);

    const pre = await fetch(base + '/api/gv/ingest', {
      method: 'OPTIONS',
      headers: { origin: GV_ORIGIN, 'access-control-request-method': 'POST', 'access-control-request-private-network': 'true' },
    });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), GV_ORIGIN);
    assert.equal(pre.headers.get('access-control-allow-private-network'), 'true');

    const noAuth = await fetch(base + '/api/gv/ingest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"text":"hi"}' });
    assert.equal(noAuth.status, 401);

    const empty = await fetch(base + '/api/gv/ingest', { method: 'POST', headers: auth, body: JSON.stringify({ messages: [] }) });
    assert.equal(empty.status, 400);

    const res = await fetch(base + '/api/gv/ingest', {
      method: 'POST',
      headers: { ...auth, origin: GV_ORIGIN },
      body: JSON.stringify({ messages: [
        { id: 'm1', from: 'Google', text: 'G-482913 is your Google verification code.' },
        { id: 'm1', from: 'Google', text: 'G-482913 is your Google verification code.' },
        { id: 'm2', from: '+14155550199', text: 'Your code is 778899' },
      ] }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), GV_ORIGIN);
    const out = await res.json();
    assert.equal(out.added, 2);
    assert.equal(out.duplicates, 1);
    assert.deepEqual(out.results.map((r) => r.code), ['482913', '482913', '778899']);
    assert.equal(out.gv.messages, 2);
    assert.equal(out.gv.live, true);

    const numbers = await (await fetch(base + '/api/numbers', { headers: auth })).json();
    const card = numbers.numbers.find((n) => n.provider === GV_PROVIDER);
    assert.ok(card, 'Google Voice card exists in the pool');
    assert.equal(card.phoneNumber, '+14155550100');
    assert.equal(card.messageCount, 2);
    assert.ok(card.otp && ['482913', '778899'].includes(card.otp.code));

    const inbox = await (await fetch(base + '/api/inbox?number=%2B14155550100', { headers: auth })).json();
    assert.equal(inbox.messages.length, 2);
    assert.ok(inbox.messages.every((m) => m.provider === 'gvoice'));
    assert.ok(inbox.messages.some((m) => m.from === 'Google' && m.code === '482913' && m.service === 'Google'));
    assert.ok(inbox.messages.some((m) => m.from === '+14155550199' && m.code === '778899'));

    const again = await (await fetch(base + '/api/gv/ingest', {
      method: 'POST', headers: auth,
      body: JSON.stringify({ messages: [{ id: 'm1', from: 'Google', text: 'G-482913 is your Google verification code.' }] }),
    })).json();
    assert.equal(again.added, 0);
    assert.equal(again.duplicates, 1);

    const gv = await (await fetch(base + '/api/gv', { headers: auth })).json();
    assert.equal(gv.gv.messages, 2);
    assert.equal(gv.gv.number, '+14155550100');
    assert.equal(gv.gv.live, true);
    assert.equal(gv.gv.scriptPath, '/gv-bridge.user.js');

    const otp = await (await fetch(base + '/api/otp?number=%2B14155550100', { headers: auth })).json();
    assert.equal(otp.ok, true);
    assert.ok(otp.otp && ['482913', '778899'].includes(otp.otp.code));
  });
});

test('server: OTP_GV_NUMBER in env seeds the card and DELETE only drops it locally', async () => {
  await withServer({ env: { OTP_API_TOKEN: 'tok', OTP_GV_NUMBER: '+1 415 555 0123' } }, async ({ base }) => {
    const auth = { authorization: 'Bearer tok', 'content-type': 'application/json' };
    const numbers = await (await fetch(base + '/api/numbers', { headers: auth })).json();
    assert.deepEqual(numbers.numbers.map((n) => n.phoneNumber), ['+14155550123']);
    const ingested = await (await fetch(base + '/api/gv/ingest', {
      method: 'POST', headers: auth,
      body: JSON.stringify({ from: 'Acme', text: 'Acme verification code: 654321' }),
    })).json();
    assert.equal(ingested.added, 1);
    assert.equal(ingested.results[0].code, '654321');

    const del = await fetch(base + '/api/numbers/' + encodeURIComponent('gvoice:+14155550123'), { method: 'DELETE', headers: auth });
    assert.equal(del.status, 200);
    const dj = await del.json();
    assert.equal(dj.local, true);
    assert.equal(dj.removed, 'gvoice:+14155550123');
    const settings = await (await fetch(base + '/api/settings', { headers: auth })).json();
    assert.equal(settings.settings.gv.number, '+14155550123', 'env number stays as fallback when the card is removed');
    assert.equal((await (await fetch(base + '/api/numbers', { headers: auth })).json()).numbers.length, 0);
  });
});

test('server: dashboard exposes the Google Voice controls and bridge assets', async () => {
  await withServer({}, async ({ base }) => {
    const html = await (await fetch(base + '/')).text();
    for (const id of ['set-gv-number', 'gv-status', 'btn-gv-copy', 'btn-gv-download', 'btn-gv-open', 'chip-gv']) {
      assert.ok(html.includes('id="' + id + '"'), 'html has #' + id);
    }
    const js = await (await fetch(base + '/app.js')).text();
    assert.match(js, /api\/gv\/ingest|gv-bridge\.user\.js/);
    assert.match(js, /downloadGvBridge/);
    const settings = await (await fetch(base + '/api/settings')).json();
    assert.ok(settings.settings.gv);
    assert.equal(settings.settings.gv.provider, 'gvoice');
  });
});
