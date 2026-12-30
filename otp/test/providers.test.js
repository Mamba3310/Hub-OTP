import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as twilio from '../providers/twilio.mjs';
import * as telnyx from '../providers/telnyx.mjs';
import { providerStatus } from '../providers/index.mjs';

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body, headers: init.headers });
    const out = await handler(String(url), init);
    const text = typeof out.body === 'string' ? out.body : JSON.stringify(out.body ?? {});
    return {
      ok: out.status === undefined || (out.status >= 200 && out.status < 300),
      status: out.status || 200,
      statusText: out.statusText || 'OK',
      text: async () => text,
    };
  };
  fn.calls = calls;
  return fn;
}

test('twilio: config detection, search, rent with sms url, release and auth header', async () => {
  const env = { TWILIO_ACCOUNT_SID: 'AC123', TWILIO_AUTH_TOKEN: 'tok' };
  assert.equal(twilio.configured(env), true);
  assert.deepEqual(twilio.missingEnv({}), ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN']);
  assert.equal(twilio.configured({ TWILIO_ACCOUNT_SID: 'AC1', TWILIO_API_KEY: 'k', TWILIO_API_SECRET: 's' }), true);

  const fetchImpl = fakeFetch((url, init) => {
    if (url.includes('/AvailablePhoneNumbers/US/Local.json')) {
      return { body: { available_phone_numbers: [{ phone_number: '+14155550123', friendly_name: '(415) 555-0123', locality: 'San Francisco', region: 'CA', iso_country: 'US' }] } };
    }
    if (url.endsWith('/IncomingPhoneNumbers.json') && init.method === 'POST') {
      return { body: { sid: 'PN1', phone_number: '+14155550123', friendly_name: 'Gmail', sms_url: 'https://x.test/webhooks/twilio' } };
    }
    if (url.endsWith('/IncomingPhoneNumbers/PN1.json') && init.method === 'DELETE') return { status: 204, body: '' };
    return { status: 404, body: { message: 'nope' } };
  });

  const found = await twilio.searchNumbers({ country: 'US', areaCode: '415', env, fetchImpl });
  assert.equal(found.length, 1);
  assert.equal(found[0].phoneNumber, '+14155550123');
  assert.equal(found[0].locality, 'San Francisco');
  assert.match(fetchImpl.calls[0].url, /AreaCode=415/);
  assert.match(fetchImpl.calls[0].url, /SmsEnabled=true/);

  const rented = await twilio.rentNumber({ phoneNumber: '+14155550123', label: 'Gmail', smsUrl: 'https://x.test/webhooks/twilio', env, fetchImpl });
  assert.equal(rented.providerNumberId, 'PN1');
  const rentCall = fetchImpl.calls[1];
  assert.equal(rentCall.headers.authorization, 'Basic ' + Buffer.from('AC123:tok').toString('base64'));
  assert.match(rentCall.body, /SmsUrl=https%3A%2F%2Fx.test%2Fwebhooks%2Ftwilio/);

  const rel = await twilio.releaseNumber({ providerNumberId: 'PN1', env, fetchImpl });
  assert.equal(rel.ok, true);
  assert.equal(fetchImpl.calls[2].method, 'DELETE');
});

test('twilio: unconfigured calls explain what is missing and API errors surface', async () => {
  await assert.rejects(() => twilio.searchNumbers({ env: {} }), /TWILIO_ACCOUNT_SID/);
  const fetchImpl = fakeFetch(() => ({ status: 400, body: { message: 'No phone numbers found' } }));
  await assert.rejects(
    () => twilio.rentNumber({ phoneNumber: '+1', env: { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 't' }, fetchImpl }),
    /Twilio 400: No phone numbers found/,
  );
});

test('twilio: signature verification and inbound parsing', () => {
  const env = { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'secret' };
  const url = 'https://otp.test/webhooks/twilio';
  const params = { From: '+15550001111', To: '+14155550123', Body: 'Your Google code is 482913', MessageSid: 'SM9' };
  const sig = twilio.computeSignature('secret', url, params);
  assert.equal(twilio.verifySignature({ signature: sig, url, params, env }), true);
  assert.equal(twilio.verifySignature({ signature: sig, url: 'https://evil.test/webhooks/twilio', params, env }), false);
  assert.equal(twilio.verifySignature({ signature: '', url, params, env }), false);
  assert.equal(twilio.verifySignature({ signature: sig, url, params, env: {} }), false);

  const raw = new URLSearchParams(params).toString();
  const rec = twilio.parseInbound(raw);
  assert.equal(rec.code, '482913');
  assert.equal(rec.number, '+14155550123');
  assert.equal(rec.from, '+15550001111');
  assert.equal(rec.service, 'Google');
  assert.equal(twilio.parseInbound('From=%2B1'), null);
});

test('telnyx: Ed25519 webhook signature, timestamp tolerance and payload parsing', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubB64 = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  const env = { TELNYX_API_KEY: 'k', TELNYX_PUBLIC_KEY: pubB64 };
  const ts = 1_700_000_000;
  const rawBody = JSON.stringify({
    data: {
      event_type: 'message.received',
      payload: {
        id: 'msg-1', from: { phone_number: '+15550002222' }, to: [{ phone_number: '+14155550123' }],
        text: 'Your verification code is 771234', received_at: '2026-12-29T10:00:00.000Z',
      },
    },
  });
  const sig = crypto.sign(null, Buffer.from(ts + '|' + rawBody), privateKey).toString('base64');
  const now = ts * 1000 + 1000;
  assert.equal(telnyx.verifySignature({ signature: sig, timestamp: String(ts), rawBody, env, now }), true);
  assert.equal(telnyx.verifySignature({ signature: sig, timestamp: String(ts), rawBody: rawBody + ' ', env, now }), false);
  assert.equal(telnyx.verifySignature({ signature: sig, timestamp: String(ts - 600), rawBody, env, now }), false);
  assert.equal(telnyx.verifySignature({ signature: sig, timestamp: String(ts), rawBody, env: {}, now }), false);

  const rec = telnyx.parseInbound(rawBody);
  assert.equal(rec.code, '771234');
  assert.equal(rec.number, '+14155550123');
  assert.equal(rec.from, '+15550002222');
  assert.equal(rec.id, 'telnyx:msg-1');
  assert.equal(rec.receivedAt, Date.parse('2026-12-29T10:00:00.000Z'));
  assert.equal(telnyx.parseInbound(JSON.stringify({ data: { event_type: 'message.sent' } })), null);
  assert.equal(telnyx.parseInbound('not json'), null);
});

test('telnyx: search, order + messaging profile patch, release and missing key', async () => {
  const env = { TELNYX_API_KEY: 'key', TELNYX_MESSAGING_PROFILE_ID: 'mp1', TELNYX_CONNECTION_ID: 'c1' };
  assert.equal(telnyx.configured(env), true);
  assert.deepEqual(telnyx.missingEnv({}), ['TELNYX_API_KEY']);
  const fetchImpl = fakeFetch((url, init) => {
    if (url.includes('/available_phone_numbers')) {
      return { body: { data: [{ phone_number: '+14155550124', region_information: [{ region_type: 'locality', region_name: 'Oakland' }, { region_type: 'state', region_name: 'CA' }] }] } };
    }
    if (url.endsWith('/number_orders') && init.method === 'POST') return { body: { data: { id: 'ord1' } } };
    if (url.includes('/phone_numbers?') && init.method === 'GET') return { body: { data: [{ id: 'num1', phone_number: '+14155550124', friendly_name: 'Oakland line', messaging_profile_id: '' }] } };
    if (url.endsWith('/phone_numbers/num1') && init.method === 'PATCH') return { body: { data: { id: 'num1', messaging_profile_id: 'mp1' } } };
    if (url.endsWith('/phone_numbers/num1') && init.method === 'DELETE') return { status: 200, body: { data: { id: 'num1' } } };
    return { status: 404, body: { errors: [{ detail: 'missing' }] } };
  });

  const found = await telnyx.searchNumbers({ areaCode: '415', env, fetchImpl });
  assert.equal(found[0].locality, 'Oakland');
  assert.equal(found[0].region, 'CA');
  assert.match(fetchImpl.calls[0].url, /filter%5Bnational_destination_code%5D=415/);

  const rented = await telnyx.rentNumber({ phoneNumber: '+14155550124', label: 'Acme', env, fetchImpl });
  assert.equal(rented.providerNumberId, 'num1');
  assert.equal(rented.friendlyName, 'Oakland line');
  const order = JSON.parse(fetchImpl.calls[1].body);
  assert.equal(order.connection_id, 'c1');
  assert.equal(order.customer_reference, 'Acme');
  const patch = fetchImpl.calls[3];
  assert.equal(patch.method, 'PATCH');
  assert.deepEqual(JSON.parse(patch.body), { messaging_profile_id: 'mp1' });
  assert.equal(fetchImpl.calls[0].headers.authorization.includes('key'), true);

  const rel = await telnyx.releaseNumber({ providerNumberId: 'num1', env, fetchImpl });
  assert.equal(rel.ok, true);
  // release without a stored id resolves it by phone number
  const rel2 = await telnyx.releaseNumber({ phoneNumber: '+14155550124', env, fetchImpl });
  assert.equal(rel2.ok, true);
  await assert.rejects(() => telnyx.searchNumbers({ env: {} }), /TELNYX_API_KEY/);
});

test('providerStatus reports configured flags for both providers', () => {
  const off = providerStatus({});
  assert.equal(off.twilio.configured, false);
  assert.equal(off.telnyx.configured, false);
  const on = providerStatus({ TWILIO_ACCOUNT_SID: 'AC', TWILIO_AUTH_TOKEN: 't', TELNYX_API_KEY: 'k' });
  assert.equal(on.twilio.configured, true);
  assert.equal(on.telnyx.configured, true);
  assert.deepEqual(on.telnyx.missing, []);
});

test('twilio: pollInbound reads inbound messages from the Messages API, skips outbound, passes since', async () => {
  const env = { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'tok' };
  const fetchImpl = fakeFetch((url) => {
    if (url.includes('/Accounts/AC1/Messages.json')) {
      return { body: { messages: [
        { sid: 'SM1', direction: 'inbound', from: '+15550001111', to: '+14155550123', body: 'G-482913 is your Google verification code.', date_sent: '2026-12-29T10:00:00.000Z' },
        { sid: 'SM2', direction: 'outbound-api', from: '+14155550123', to: '+15550001111', body: 'hello 123456', date_sent: '2026-12-29T10:01:00.000Z' },
      ] } };
    }
    return { status: 404, body: { message: 'nope' } };
  });
  const since = '2026-12-29T09:00:00.000Z';
  const rows = await twilio.pollInbound({ phoneNumber: '+14155550123', since, env, fetchImpl });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'twilio:SM1');
  assert.equal(rows[0].code, '482913');
  assert.equal(rows[0].service, 'Google');
  assert.equal(rows[0].number, '+14155550123');
  assert.equal(rows[0].from, '+15550001111');
  assert.equal(rows[0].receivedAt, Date.parse('2026-12-29T10:00:00.000Z'));
  const url = fetchImpl.calls[0].url;
  assert.match(url, /To=%2B14155550123/);
  assert.match(url, /DateSent%3E=2026-12-29T09%3A00%3A00\.000Z/);
  await assert.rejects(() => twilio.pollInbound({ phoneNumber: '+1', env: {}, fetchImpl }), /TWILIO_ACCOUNT_SID/);
  await assert.rejects(() => twilio.pollInbound({ env, fetchImpl }), /phoneNumber/);
});

test('telnyx: pollInbound reads inbound messages from /v2/messages, filters direction, passes since', async () => {
  const env = { TELNYX_API_KEY: 'k' };
  const fetchImpl = fakeFetch((url) => {
    if (url.startsWith('https://api.telnyx.com/v2/messages?')) {
      return { body: { data: [
        { id: 'msg-1', direction: 'inbound', from: { phone_number: '+15550002222' }, to: [{ phone_number: '+14155550123' }], text: 'Your verification code is 771234', received_at: '2026-12-29T10:00:00.000Z' },
        { id: 'msg-2', direction: 'outbound', from: { phone_number: '+14155550123' }, to: [{ phone_number: '+15550002222' }], text: 'out 999999', sent_at: '2026-12-29T10:01:00.000Z' },
      ] } };
    }
    return { status: 404, body: { errors: [{ detail: 'nope' }] } };
  });
  const since = '2026-12-29T09:00:00.000Z';
  const rows = await telnyx.pollInbound({ phoneNumber: '+14155550123', since, env, fetchImpl });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'telnyx:msg-1');
  assert.equal(rows[0].code, '771234');
  assert.equal(rows[0].number, '+14155550123');
  assert.equal(rows[0].from, '+15550002222');
  const url = fetchImpl.calls[0].url;
  assert.match(url, /filter%5Bto%5D=%2B14155550123/);
  assert.match(url, /filter%5Bdirection%5D=inbound/);
  assert.match(url, /filter%5Bsent_at%5D%5Bgte%5D=2026-12-29T09%3A00%3A00\.000Z/);
  await assert.rejects(() => telnyx.pollInbound({ phoneNumber: '+1', env: {}, fetchImpl }), /TELNYX_API_KEY/);
});

test('listOwned: Twilio imports console-bought numbers; Telnyx maps owned numbers', async () => {
  const twEnv = { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'tok' };
  const twFetch = fakeFetch((url) => {
    if (url.includes('/IncomingPhoneNumbers.json')) {
      return { body: { incoming_phone_numbers: [{ sid: 'PN7', phone_number: '+17403037971', friendly_name: 'Main', iso_country: 'US', capabilities: { sms: true } }] } };
    }
    return { status: 404, body: {} };
  });
  const tw = await twilio.listOwned({ env: twEnv, fetchImpl: twFetch });
  assert.equal(tw.length, 1);
  assert.deepEqual(tw[0], { provider: 'twilio', phoneNumber: '+17403037971', friendlyName: 'Main', providerNumberId: 'PN7', country: 'US', sms: true });
  assert.deepEqual(twilio.missingEnv({}), ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN']);

  const txFetch = fakeFetch((url) => {
    if (url.includes('/phone_numbers?')) {
      return { body: { data: [{ id: 'num-1', phone_number: '+15551230000', friendly_name: '+15551230000' }] } };
    }
    return { status: 404, body: {} };
  });
  const tx = await telnyx.listOwned({ env: { TELNYX_API_KEY: 'key' }, fetchImpl: txFetch });
  assert.equal(tx.length, 1);
  assert.equal(tx[0].provider, 'telnyx');
  assert.equal(tx[0].providerNumberId, 'num-1');
  assert.match(txFetch.calls[0].url, /page%5Bsize%5D=250/);
});
