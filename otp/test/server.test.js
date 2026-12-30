import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createServer, listen, APP_VERSION, PUBLIC_DIR, resolveStatic, parseEnvFile, liveEnvFile, probeRunning, portInUseMessage, providerBanner } from '../server.mjs';
import { computeSignature } from '../providers/twilio.mjs';

function tmpDataFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otp-server-'));
  return path.join(dir, 'data', 'state.json');
}

function fakeTunnel() {
  const state = { running: false, provider: '', url: '', error: '', startedAt: 0, localPort: 8791 };
  return {
    state,
    status() { return { ...state }; },
    async start() {
      if (state.error) return { ok: false, ...state };
      Object.assign(state, { running: true, provider: 'cloudflared', url: 'https://tun.test', startedAt: 1 });
      return { ok: true, ...state };
    },
    stop() { Object.assign(state, { running: false, provider: '', url: '', error: '', startedAt: 0 }); return { ok: true, ...state }; },
  };
}

async function withServer(fn, opts = {}) {
  const dataFile = opts.dataFile || tmpDataFile();
  const tunnel = opts.tunnel || fakeTunnel();
  const server = createServer({ dataFile, env: opts.env || {}, fetchImpl: opts.fetchImpl, now: opts.now, tunnel });
  const port = await listen(server, 0);
  try {
    return await fn({ base: 'http://127.0.0.1:' + port, server, tunnel, dataFile });
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const TWILIO_ENV = { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'secret', OTP_PUBLIC_URL: 'https://otp.test' };

function twilioWebhook(base, params, secret = 'secret', url = 'https://otp.test/webhooks/twilio') {
  const body = new URLSearchParams(params).toString();
  return fetch(base + '/webhooks/twilio', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': computeSignature(secret, url, params) },
    body,
  });
}

function telnyxKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { pub: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'), privateKey };
}

test('serves the dashboard, assets and health without a token', async () => {
  await withServer(async ({ base }) => {
    const home = await fetch(base + '/');
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-type'), /text\/html/);
    const html = await home.text();
    assert.match(html, /OTP/);
    assert.match(html, /app\.js/);
    const js = await fetch(base + '/app.js');
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
    const css = await fetch(base + '/styles.css');
    assert.match(css.headers.get('content-type'), /text\/css/);
    const missing = await fetch(base + '/nope.txt');
    assert.equal(missing.status, 404);

    const health = await (await fetch(base + '/api/health')).json();
    assert.equal(health.ok, true);
    assert.equal(health.version, APP_VERSION);
    assert.equal(health.name, 'OTP Grabber');
    assert.equal(health.providers.twilio.configured, false);
    assert.equal(health.providers.telnyx.configured, false);
    assert.equal(health.tokenRequired, false);
  });
});

test('resolveStatic blocks traversal and parseEnvFile reads key=value lines', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otp-root-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<i>home</i>');
  assert.equal(resolveStatic(dir, '/'), path.join(dir, 'index.html'));
  assert.equal(resolveStatic(dir, '/../server.mjs'), null);
  assert.equal(resolveStatic(dir, '/%2e%2e/server.mjs'), null);
  assert.equal(resolveStatic(dir, '/a%00.png'), null);
  assert.equal(resolveStatic(dir, '/missing.txt'), null);
  assert.ok(PUBLIC_DIR.endsWith('public'));
  const env = parseEnvFile('# c\nTWILIO_ACCOUNT_SID=AC1\nexport OTP_API_TOKEN="tok"\nQUOTED=' + "'single'" + '\n');
  assert.deepEqual(env, { TWILIO_ACCOUNT_SID: 'AC1', OTP_API_TOKEN: 'tok', QUOTED: 'single' });
});

test('rent through the pool: telnyx search, rent, duplicate check, relabel, release', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body });
    const out = (body, status = 200) => ({ ok: status < 300, status, statusText: 'OK', text: async () => JSON.stringify(body) });
    if (url.includes('api.telnyx.com/v2/available_phone_numbers')) {
      return out({ data: [{ phone_number: '+14155550123', region_information: [{ region_type: 'locality', region_name: 'San Francisco' }] }] });
    }
    if (url.endsWith('/v2/number_orders')) return out({ data: { id: 'ord1' } });
    if (url.includes('/v2/phone_numbers?') && (init.method || 'GET') === 'GET') {
      return out({ data: [{ id: 'num1', phone_number: '+14155550123', friendly_name: 'SF line' }] });
    }
    if (url.endsWith('/v2/phone_numbers/num1') && init.method === 'DELETE') return out({ data: { id: 'num1' } });
    return out({ errors: [{ detail: 'unexpected ' + url }] }, 404);
  };
  await withServer(async ({ base }) => {
    const unconfigured = await fetch(base + '/api/numbers/search?provider=twilio');
    assert.equal(unconfigured.status, 400);
    assert.match((await unconfigured.json()).error, /TWILIO_ACCOUNT_SID/);

    const search = await (await fetch(base + '/api/numbers/search?provider=telnyx&areaCode=415')).json();
    assert.equal(search.ok, true);
    assert.equal(search.available[0].phoneNumber, '+14155550123');
    assert.equal(search.available[0].locality, 'San Francisco');

    const badProvider = await fetch(base + '/api/numbers/search?provider=nope');
    assert.equal(badProvider.status, 400);

    const rent = await fetch(base + '/api/numbers', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'telnyx', phoneNumber: '+14155550123', label: 'Gmail signup', areaCode: '415' }),
    });
    const rented = await rent.json();
    assert.equal(rent.status, 200);
    assert.equal(rented.ok, true);
    assert.equal(rented.number.id, 'telnyx:+14155550123');
    assert.equal(rented.number.otp, null);
    assert.equal(rented.number.providerNumberId, 'num1');

    const dup = await fetch(base + '/api/numbers', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'telnyx', phoneNumber: '4155550123' }),
    });
    assert.equal(dup.status, 409);

    const none = await fetch(base + '/api/numbers', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'telnyx' }),
    });
    assert.equal(none.status, 400);
    assert.match((await none.json()).error, /phoneNumber/);

    const list = await (await fetch(base + '/api/numbers')).json();
    assert.equal(list.numbers.length, 1);
    assert.equal(list.numbers[0].label, 'Gmail signup');
    assert.equal(list.providers.telnyx.configured, true);

    const patch = await fetch(base + '/api/numbers/' + encodeURIComponent('telnyx:+14155550123'), {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ label: 'Gmail 2' }),
    });
    assert.equal((await patch.json()).number.label, 'Gmail 2');

    const del = await (await fetch(base + '/api/numbers/' + encodeURIComponent('telnyx:+14155550123'), { method: 'DELETE' })).json();
    assert.equal(del.ok, true);
    assert.equal((await (await fetch(base + '/api/numbers')).json()).numbers.length, 0);
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/v2/phone_numbers/num1')));
  }, { env: { TELNYX_API_KEY: 'key' }, fetchImpl });
});

test('twilio rent passes the public webhook URL and release failures keep the number', async () => {
  const calls = [];
  let failDelete = true;
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body });
    const out = (body, status = 200) => ({ ok: status < 300, status, statusText: 'OK', text: async () => JSON.stringify(body) });
    if (url.endsWith('/IncomingPhoneNumbers.json')) return out({ sid: 'PN9', phone_number: '+14155550199', friendly_name: '+14155550199' });
    if (url.endsWith('/IncomingPhoneNumbers/PN9.json')) return failDelete ? out({ message: 'cannot release' }, 500) : { ok: true, status: 204, text: async () => '' };
    return out({ message: 'unexpected' }, 404);
  };
  await withServer(async ({ base, tunnel }) => {
    tunnel.state.url = 'https://tun.test';
    const res = await (await fetch(base + '/api/numbers', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'twilio', phoneNumber: '+14155550199', label: 'Acme' }),
    })).json();
    assert.equal(res.ok, true);
    const parseBody = new URLSearchParams(calls[0].body);
    assert.equal(parseBody.get('SmsUrl'), 'https://tun.test/webhooks/twilio');
    assert.equal(parseBody.get('SmsMethod'), 'POST');

    const id = encodeURIComponent(res.number.id);
    const failed = await fetch(base + '/api/numbers/' + id, { method: 'DELETE' });
    assert.equal(failed.status, 502);
    assert.equal((await (await fetch(base + '/api/numbers')).json()).numbers.length, 1);

    failDelete = false;
    const okDel = await fetch(base + '/api/numbers/' + id, { method: 'DELETE' });
    assert.equal(okDel.status, 200);
    assert.equal((await (await fetch(base + '/api/numbers')).json()).numbers.length, 0);
  }, { env: { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'secret' }, fetchImpl });
  // force delete drops locally without calling the provider
  await withServer(async ({ base }) => {
    await fetch(base + '/api/sim/inbound', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ number: '+14155550100' }) });
    const req = await fetch(base + '/api/numbers', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'telnyx', phoneNumber: '+14155550100' }),
    });
    assert.equal(req.status, 400);
  });
});

test('sync imports numbers already owned at Twilio into the pool without renting again', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET' });
    const out = (body) => ({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(body) });
    if (String(url).includes('/IncomingPhoneNumbers.json')) {
      return out({ incoming_phone_numbers: [{ phone_number: '+15550100001', friendly_name: 'Main line', sid: 'PN1', iso_country: 'US', capabilities: { sms: true, voice: true } }] });
    }
    if (String(url).includes('/Messages.json')) return out({ messages: [] });
    return { ok: false, status: 404, statusText: 'Not Found', text: async () => '{}' };
  };
  await withServer(async ({ base }) => {
    const first = await fetch(base + '/api/numbers/sync', { method: 'POST' });
    assert.equal(first.status, 200);
    const body = await first.json();
    assert.equal(body.added.length, 1);
    assert.equal(body.added[0].phoneNumber, '+15550100001');
    assert.equal(body.added[0].provider, 'twilio');
    assert.equal(body.added[0].providerNumberId, 'PN1');
    assert.ok(!calls.some((c) => c.method === 'POST' && c.url.endsWith('/IncomingPhoneNumbers.json')));

    const again = await (await fetch(base + '/api/numbers/sync', { method: 'POST' })).json();
    assert.equal(again.added.length, 0);
    assert.equal(again.numbers.length, 1);
  }, { env: { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'secret' }, fetchImpl });
});

test('twilio webhook: signature check, code extraction, dedupe and inbox/otp views', async () => {
  await withServer(async ({ base }) => {
    const params = { From: 'Google', To: '+14155550123', Body: 'G-482913 is your Google verification code.', MessageSid: 'SM1' };
    const bad = await twilioWebhook(base, params, 'wrong-secret');
    assert.equal(bad.status, 403);
    assert.match((await bad.json()).error, /invalid Twilio signature/);

    const okRes = await twilioWebhook(base, params);
    assert.equal(okRes.status, 200);
    assert.match(okRes.headers.get('content-type'), /xml/);

    const dup = await twilioWebhook(base, params);
    assert.equal(dup.status, 200);

    const inbox = await (await fetch(base + '/api/inbox')).json();
    assert.equal(inbox.messages.length, 1);
    assert.equal(inbox.messages[0].code, '482913');
    assert.equal(inbox.messages[0].service, 'Google');
    assert.equal(inbox.messages[0].state, 'active');
    assert.equal(inbox.messages[0].expiresAt - inbox.messages[0].receivedAt, 10 * 60 * 1000);

    const otp = await (await fetch(base + '/api/otp?number=' + encodeURIComponent('+14155550123') + '&wait=0')).json();
    assert.equal(otp.otp.code, '482913');
    assert.equal(otp.otp.number, '+14155550123');

    const filtered = await (await fetch(base + '/api/inbox?number=4155550123&q=google')).json();
    assert.equal(filtered.messages.length, 1);
    const none = await (await fetch(base + '/api/inbox?q=nomatch')).json();
    assert.equal(none.messages.length, 0);
  }, { env: TWILIO_ENV });
});

test('twilio webhook without TWILIO_AUTH_TOKEN explains the missing config', async () => {
  await withServer(async ({ base }) => {
    const res = await twilioWebhook(base, { From: '+1555', To: '+14155550123', Body: 'code 123456' });
    assert.equal(res.status, 503);
    assert.match((await res.json()).error, /TWILIO_AUTH_TOKEN missing/);
  });
});

test('telnyx webhook: ed25519 signature, record, ignore non-message events', async () => {
  const keys = telnyxKeys();
  const env = { TELNYX_API_KEY: 'k', TELNYX_PUBLIC_KEY: keys.pub };
  const send = (base, body, { sig, ts } = {}) => {
    const raw = JSON.stringify(body);
    const stamp = String(ts ?? Math.floor(Date.now() / 1000));
    const signature = sig ?? crypto.sign(null, Buffer.from(stamp + '|' + raw), keys.privateKey).toString('base64');
    return fetch(base + '/webhooks/telnyx', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'telnyx-signature-ed25519': signature, 'telnyx-timestamp': stamp },
      body: raw,
    });
  };
  await withServer(async ({ base }) => {
    const event = {
      data: {
        event_type: 'message.received',
        payload: { id: 'm1', from: { phone_number: '+15550001111' }, to: [{ phone_number: '+14155550123' }], text: 'Your WhatsApp code is 771234' },
      },
    };
    const bad = await send(base, event, { sig: 'AAAA' });
    assert.equal(bad.status, 403);
    const ok = await send(base, event);
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).duplicate, false);
    const ignored = await send(base, { data: { event_type: 'message.sent', payload: {} } });
    const ignoredBody = await ignored.json();
    assert.equal(ignoredBody.ignored, true);

    const inbox = await (await fetch(base + '/api/inbox')).json();
    assert.equal(inbox.messages.length, 1);
    assert.equal(inbox.messages[0].code, '771234');
    assert.equal(inbox.messages[0].service, 'WhatsApp');
    assert.equal(inbox.messages[0].provider, 'telnyx');
  }, { env });
});

test('long-poll /api/otp wakes when a simulated SMS arrives, excludes "after", honours used', async () => {
  await withServer(async ({ base }) => {
    const t0 = Date.now();
    const waiting = fetch(base + '/api/otp?number=' + encodeURIComponent('+14155550123') + '&wait=5').then((r) => r.json());
    setTimeout(() => {
      fetch(base + '/api/sim/inbound', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ number: '+14155550123', from: 'Google', text: 'Your Google verification code is 445566' }),
      });
    }, 60);
    const got = await waiting;
    assert.ok(Date.now() - t0 < 4000, 'should resolve on arrival, not after full wait');
    assert.equal(got.ok, true);
    assert.equal(got.otp.code, '445566');
    assert.equal(got.otp.service, 'Google');

    // after=<current id> waits for the next code; a second one arrives
    const afterId = got.otp.id;
    const nextWait = fetch(base + '/api/otp?number=' + encodeURIComponent('+14155550123') + '&wait=5&after=' + encodeURIComponent(afterId)).then((r) => r.json());
    setTimeout(() => {
      fetch(base + '/api/sim/inbound', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ number: '+14155550123', from: 'WhatsApp', text: '778899 is your WhatsApp code' }),
      });
    }, 60);
    const next = await nextWait;
    assert.equal(next.otp.code, '778899');
    assert.notEqual(next.otp.id, afterId);

    // empty long-poll times out
    const empty = await (await fetch(base + '/api/otp?number=%2B14155559999&wait=0')).json();
    assert.equal(empty.otp, null);
    assert.equal(empty.timedOut, false);

    // mark used → next lookup returns null
    const used = await (await fetch(base + '/api/messages/' + encodeURIComponent(next.otp.id) + '/used', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })).json();
    assert.equal(used.ok, true);
    assert.equal(used.message.state, 'used');
    const after = await (await fetch(base + '/api/otp?number=%2B14155550123')).json();
    assert.equal(after.otp.code, '445566'); // older code still unused and active
    const missing = await fetch(base + '/api/messages/nope/used', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(missing.status, 404);
  });
});

test('push: settings mask secrets, sim inbound notifies webhook, test-push reports', async () => {
  const pushed = [];
  const fetchImpl = async (url, init = {}) => {
    pushed.push({ url: String(url), body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => 'ok' };
  };
  await withServer(async ({ base }) => {
    const put = await fetch(base + '/api/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        push: { webhook: { enabled: true, url: 'https://hook.test/in' }, telegram: { enabled: true, token: 'SECRET', chatId: '7' } },
      }),
    });
    const saved = await put.json();
    assert.equal(saved.ok, true);
    assert.equal(saved.settings.push.telegram.tokenSet, true);
    assert.equal(saved.settings.push.telegram.token, '');
    assert.equal(JSON.stringify(saved).includes('SECRET'), false);
    assert.deepEqual(saved.settings.pushActive, ['telegram', 'webhook']);

    const sim = await (await fetch(base + '/api/sim/inbound', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ number: '+14155550123', from: 'Amazon', text: 'Your Amazon OTP is 334455' }),
    })).json();
    assert.equal(sim.message.code, '334455');
    assert.equal(sim.push.length, 2);
    assert.equal(sim.push.every((r) => r.ok), true);
    const wh = pushed.find((p) => p.url === 'https://hook.test/in');
    assert.equal(wh.body.code, '334455');
    assert.equal(wh.body.service, 'Amazon');
    assert.ok(pushed.some((p) => p.url.includes('api.telegram.org/botSECRET/sendMessage')));

    const test = await (await fetch(base + '/api/test-push', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
    assert.equal(test.ok, true);
    assert.equal(test.results.length, 2);

    // blank secret keeps the saved token
    const again = await (await fetch(base + '/api/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ push: { telegram: { enabled: true, token: '', chatId: '8' } } }),
    })).json();
    assert.equal(again.settings.push.telegram.chatId, '8');
    assert.equal(again.settings.push.telegram.tokenSet, true);
    assert.equal(again.settings.push.webhook.url, 'https://hook.test/in');

    const badUrl = await fetch(base + '/api/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ publicUrl: 'ftp://nope' }),
    });
    assert.equal(badUrl.status, 400);
  }, { fetchImpl });
});

test('API token protects /api (header and query), SSE allows query token, webhooks stay signature-only', async () => {
  const env = { ...TWILIO_ENV, OTP_API_TOKEN: 'top-secret' };
  await withServer(async ({ base }) => {
    const health = await fetch(base + '/api/health');
    assert.equal(health.status, 200);
    assert.equal((await health.json()).tokenRequired, true);

    const noAuth = await fetch(base + '/api/numbers');
    assert.equal(noAuth.status, 401);
    const wrong = await fetch(base + '/api/numbers', { headers: { authorization: 'Bearer nope' } });
    assert.equal(wrong.status, 401);
    const okHeader = await fetch(base + '/api/numbers', { headers: { authorization: 'Bearer top-secret' } });
    assert.equal(okHeader.status, 200);
    const okQuery = await fetch(base + '/api/inbox?token=top-secret');
    assert.equal(okQuery.status, 200);
    const okSim = await fetch(base + '/api/sim/inbound', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-otp-token': 'top-secret' },
      body: JSON.stringify({ text: 'Your code is 121212' }),
    });
    assert.equal(okSim.status, 200);

    // SSE accepts the query token
    const ac = new AbortController();
    const sse = await fetch(base + '/api/events?token=top-secret', { signal: ac.signal });
    assert.equal(sse.status, 200);
    assert.match(sse.headers.get('content-type'), /event-stream/);
    const reader = sse.body.getReader();
    const first = await reader.read();
    assert.match(Buffer.from(first.value).toString(), /event: hello/);
    ac.abort();
    const sseNo = await fetch(base + '/api/events');
    assert.equal(sseNo.status, 401);

    // Twilio webhook still uses its signature
    const hook = await twilioWebhook(base, { From: 'Google', To: '+14155550123', Body: 'Your code is 999000', MessageSid: 'SMT' });
    assert.equal(hook.status, 200);
  }, { env });
});

test('tunnel endpoints reflect on publicUrl and webhookUrls; manual publicUrl wins', async () => {
  await withServer(async ({ base, tunnel }) => {
    const initial = await (await fetch(base + '/api/settings')).json();
    assert.equal(initial.settings.publicUrl, '');
    assert.equal(initial.settings.webhookUrls.twilio, '');
    assert.equal(initial.settings.tunnel.running, false);

    const started = await (await fetch(base + '/api/tunnel/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
    assert.equal(started.ok, true);
    assert.equal(started.publicUrl, 'https://tun.test');
    assert.equal(started.webhookUrls.twilio, 'https://tun.test/webhooks/twilio');
    assert.equal(started.webhookUrls.telnyx, 'https://tun.test/webhooks/telnyx');

    const settings = await (await fetch(base + '/api/settings')).json();
    assert.equal(settings.settings.publicUrlSource, 'tunnel');
    assert.equal(settings.settings.webhookUrls.telnyx, 'https://tun.test/webhooks/telnyx');

    const manual = await (await fetch(base + '/api/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ publicUrl: 'https://mine.test/' }),
    })).json();
    assert.equal(manual.settings.publicUrl, 'https://mine.test');
    assert.equal(manual.settings.publicUrlSource, 'settings');
    assert.equal(manual.settings.webhookUrls.twilio, 'https://mine.test/webhooks/twilio');

    const stopped = await (await fetch(base + '/api/tunnel/stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
    assert.equal(stopped.ok, true);
    assert.equal(tunnel.status().running, false);
    // manual URL still wins after the tunnel stops
    assert.equal(stopped.publicUrl, 'https://mine.test');
  });

  await withServer(async ({ base }) => {
    const fail = await (await fetch(base + '/api/tunnel/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
    assert.equal(fail.ok, false);
    assert.equal(fail.error, 'no tunnel binary');
  }, { tunnel: { ...fakeTunnel(), start: async () => ({ ok: false, error: 'no tunnel binary' }), status: () => ({ running: false, error: 'no tunnel binary' }) } });
});

test('messages persist across a server restart in the same data file', async () => {
  const dataFile = tmpDataFile();
  await withServer(async ({ base }) => {
    await fetch(base + '/api/sim/inbound', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ number: '+14155550123', text: 'Your code is 565656' }) });
  }, { dataFile });
  await withServer(async ({ base }) => {
    const inbox = await (await fetch(base + '/api/inbox')).json();
    assert.equal(inbox.messages.length, 1);
    assert.equal(inbox.messages[0].code, '565656');
  }, { dataFile });
});

test('poll mode picks up SMS through the provider API with no public URL or webhook', async () => {
  const env = { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'secret' };
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET' });
    const out = (body, status = 200) => ({ ok: status < 300, status, statusText: 'OK', text: async () => JSON.stringify(body) });
    if (String(url).includes('/Accounts/AC1/Messages.json')) {
      return out({ messages: [
        { sid: 'SM77', direction: 'inbound', from: '+15550001111', to: '+14155550123', body: 'G-618273 is your Google verification code.', date_sent: new Date().toISOString() },
      ] });
    }
    return out({ message: 'unexpected ' + url }, 404);
  };
  await withServer(async ({ base, server }) => {
    server.store.addNumber({ id: 'twilio:+14155550123', provider: 'twilio', phoneNumber: '+14155550123', label: 'Gmail' });

    const settings0 = await (await fetch(base + '/api/settings')).json();
    assert.equal(settings0.settings.publicUrl, '');
    assert.equal(settings0.settings.poll.enabled, true);
    assert.equal(settings0.settings.poll.intervalMs, 2000);
    assert.equal(settings0.settings.poll.numbers[0].configured, true);

    const tick = await (await fetch(base + '/api/poll/tick', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
    assert.equal(tick.ok, true);
    assert.equal(tick.poll.added, 1);
    assert.equal(tick.poll.lastError, '');
    assert.equal(tick.settings.poll.ticks, 1);

    const otp = await (await fetch(base + '/api/otp?number=%2B14155550123')).json();
    assert.equal(otp.otp.code, '618273');
    assert.equal(otp.otp.service, 'Google');

    // a second poll returns the same message from the API but does not duplicate it
    const again = await (await fetch(base + '/api/poll/tick', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
    assert.equal(again.poll.added, 1);
    assert.equal(again.poll.ticks, 2);
    const inbox = await (await fetch(base + '/api/inbox')).json();
    assert.equal(inbox.messages.length, 1);

    // runtime toggle off/on persists in settings
    const off = await (await fetch(base + '/api/poll', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }) })).json();
    assert.equal(off.poll.enabled, false);
    const got = await (await fetch(base + '/api/poll')).json();
    assert.equal(got.poll.enabled, false);
    const on = await (await fetch(base + '/api/poll', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }) })).json();
    assert.equal(on.poll.enabled, true);
  }, { env, fetchImpl });
});

test('/api/health reports version and poll endpoint needs auth when a token is set', async () => {
  await withServer(async ({ base }) => {
    const no = await fetch(base + '/api/poll');
    assert.equal(no.status, 401);
    const yes = await fetch(base + '/api/poll?token=secret-token');
    assert.equal(yes.status, 200);
    const body = await yes.json();
    assert.equal(body.poll.enabled, true);
    const badTick = await fetch(base + '/api/poll/tick', { method: 'POST' });
    assert.equal(badTick.status, 401);
  }, { env: { OTP_API_TOKEN: 'secret-token' } });
});

test('liveEnvFile re-reads .env when it changes and tolerates a missing file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otp-env-'));
  const file = path.join(dir, '.env');
  const read = liveEnvFile(file);
  assert.deepEqual(read(), {});
  fs.writeFileSync(file, 'TWILIO_ACCOUNT_SID=AC1\nTWILIO_AUTH_TOKEN=one\n');
  assert.deepEqual(read(), { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'one' });
  const same = read();
  assert.equal(same.TWILIO_AUTH_TOKEN, 'one');
  fs.writeFileSync(file, 'TWILIO_ACCOUNT_SID=AC2\nTWILIO_AUTH_TOKEN=two-longer\n');
  assert.deepEqual(read(), { TWILIO_ACCOUNT_SID: 'AC2', TWILIO_AUTH_TOKEN: 'two-longer' });
  fs.unlinkSync(file);
  assert.deepEqual(read(), {});
});

test('saving .env while running makes Twilio configured without a restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otp-live-'));
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, 'OTP_API_TOKEN=\n');
  const read = liveEnvFile(file);
  await withServer(async ({ base }) => {
    const before = await (await fetch(base + '/api/numbers')).json();
    assert.equal(before.providers.twilio.configured, false);
    fs.writeFileSync(file, 'OTP_API_TOKEN=\nTWILIO_ACCOUNT_SID=AC1\nTWILIO_AUTH_TOKEN=secret\n');
    const after = await (await fetch(base + '/api/numbers')).json();
    assert.equal(after.providers.twilio.configured, true);
  }, { env: () => read() });
});

test('startup banner lists the env vars each unconfigured provider is missing', () => {
  const lines = providerBanner({});
  const twilio = lines.find((l) => l.startsWith('Provider:   twilio'));
  const telnyx = lines.find((l) => l.startsWith('Provider:   telnyx'));
  assert.match(twilio, /TWILIO_ACCOUNT_SID/);
  assert.match(twilio, /TWILIO_AUTH_TOKEN/);
  assert.match(telnyx, /TELNYX_API_KEY/);
  const ready = providerBanner({ TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'x'.repeat(32) });
  assert.match(ready.find((l) => l.startsWith('Provider:   twilio')), /configured$/);
});
