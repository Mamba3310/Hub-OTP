import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../store.mjs';
import { createPoller, pollConfig, DEFAULT_POLL_INTERVAL_MS, DEFAULT_POLL_WINDOW_MIN } from '../poller.mjs';

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otp-poll-'));
  return new Store(path.join(dir, 'state.json'));
}

function jsonRes(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, statusText: 'OK', text: async () => JSON.stringify(body) };
}

test('pollConfig: defaults, off switch, interval clamp, window minutes', () => {
  assert.equal(pollConfig({}).enabledByEnv, true);
  assert.equal(pollConfig({}).intervalMs, DEFAULT_POLL_INTERVAL_MS);
  assert.equal(pollConfig({}).windowMs, DEFAULT_POLL_WINDOW_MIN * 60000);
  assert.equal(pollConfig({ OTP_POLL: 'off' }).enabledByEnv, false);
  assert.equal(pollConfig({ OTP_POLL: '0' }).enabledByEnv, false);
  assert.equal(pollConfig({ OTP_POLL: 'on' }).enabledByEnv, true);
  assert.equal(pollConfig({ OTP_POLL_MS: '50' }).intervalMs, 500);
  assert.equal(pollConfig({ OTP_POLL_MS: '999999' }).intervalMs, 60000);
  assert.equal(pollConfig({ OTP_POLL_MS: '3000' }).intervalMs, 3000);
  assert.equal(pollConfig({ OTP_POLL_WINDOW_MIN: '5' }).windowMs, 5 * 60000);
  assert.equal(pollConfig({ OTP_POLL_WINDOW_MIN: '9999' }).windowMs, 1440 * 60000);
});

test('poller: tick pulls inbound SMS, records once, skips duplicates on repeat ticks', async () => {
  const store = tmpStore();
  store.addNumber({ id: 'telnyx:+14155550123', provider: 'telnyx', phoneNumber: '+14155550123', label: 'Gmail' });
  const env = { TELNYX_API_KEY: 'k' };
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).startsWith('https://api.telnyx.com/v2/messages?')) {
      return jsonRes({ data: [
        { id: 'm1', direction: 'inbound', from: { phone_number: '+15550001111' }, to: [{ phone_number: '+14155550123' }], text: 'G-482913 is your Google verification code.', received_at: '2026-12-29T10:00:00.000Z' },
      ] });
    }
    return jsonRes({ errors: [{ detail: 'unexpected' }] }, 404);
  };
  const nowMs = Date.parse('2026-12-29T10:00:30.000Z');
  const poller = createPoller({
    store, getEnv: () => env, fetchImpl, now: () => nowMs,
    onInbound: (rec) => store.recordMessage(rec),
  });

  const st0 = poller.status();
  assert.equal(st0.enabled, true);
  assert.equal(st0.running, false);
  assert.equal(st0.numbers.length, 1);
  assert.equal(st0.numbers[0].configured, true);

  const after1 = await poller.tick();
  assert.equal(after1.added, 1);
  assert.equal(after1.ticks, 1);
  assert.equal(store.listMessages().length, 1);
  assert.equal(store.latestOtp('+14155550123', { now: nowMs }).code, '482913');
  assert.equal(after1.numbers[0].added, 1);
  assert.match(calls[0], /filter%5Bto%5D=%2B14155550123/);
  assert.match(calls[0], /filter%5Bsent_at%5D%5Bgte%5D=2026-12-29T09%3A00%3A30\.000Z/);

  const after2 = await poller.tick();
  assert.equal(after2.added, 1); // total unchanged — duplicate was not counted twice
  assert.equal(after2.ticks, 2);
  assert.equal(store.listMessages().length, 1);
});

test('poller: one failing provider does not stop the other number; errors are reported per number', async () => {
  const store = tmpStore();
  store.addNumber({ id: 'twilio:+14155550124', provider: 'twilio', phoneNumber: '+14155550124' });
  store.addNumber({ id: 'telnyx:+14155550123', provider: 'telnyx', phoneNumber: '+14155550123' });
  const env = { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'tok', TELNYX_API_KEY: 'k' };
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('api.twilio.com')) return jsonRes({ message: 'boom' }, 500);
    if (u.startsWith('https://api.telnyx.com/v2/messages?')) {
      return jsonRes({ data: [
        { id: 'm9', direction: 'inbound', from: { phone_number: '+15550002222' }, to: [{ phone_number: '+14155550123' }], text: 'Your code is 551200', received_at: '2026-12-29T10:00:00.000Z' },
      ] });
    }
    return jsonRes({}, 404);
  };
  const poller = createPoller({ store, getEnv: () => env, fetchImpl, onInbound: (rec) => store.recordMessage(rec) });
  const st = await poller.tick();
  assert.equal(st.added, 1);
  assert.match(st.lastError, /Twilio 500: boom/);
  const tw = st.numbers.find((n) => n.provider === 'twilio');
  const tx = st.numbers.find((n) => n.provider === 'telnyx');
  assert.match(tw.lastError, /Twilio 500: boom/);
  assert.equal(tx.lastError, '');
  assert.equal(tx.added, 1);
  assert.equal(store.latestOtp('+14155550123', { now: Date.parse('2026-12-29T10:00:30.000Z') }).code, '551200');
});

test('poller: unconfigured provider is skipped with a clear per-number error, empty pool does not fetch', async () => {
  const store = tmpStore();
  let fetched = 0;
  const fetchImpl = async () => { fetched += 1; return jsonRes({ data: [] }); };
  const poller = createPoller({ store, getEnv: () => ({}), fetchImpl });
  const empty = await poller.tick();
  assert.equal(fetched, 0);
  assert.equal(empty.numbers.length, 0);

  store.addNumber({ id: 'telnyx:+14155550123', provider: 'telnyx', phoneNumber: '+14155550123' });
  const st = await poller.tick();
  assert.equal(fetched, 0);
  assert.equal(st.numbers[0].configured, false);
  assert.equal(st.numbers[0].lastError, 'provider not configured');
});

test('poller: runtime toggle in store settings wins over env; start/kick/stop control the timer', async () => {
  const store = tmpStore();
  store.addNumber({ id: 'telnyx:+14155550123', provider: 'telnyx', phoneNumber: '+14155550123' });
  const env = { TELNYX_API_KEY: 'k', OTP_POLL_MS: '500' };
  let fetches = 0;
  const fetchImpl = async (url) => {
    if (String(url).startsWith('https://api.telnyx.com/v2/messages?')) {
      fetches += 1;
      return jsonRes({ data: [] });
    }
    return jsonRes({}, 404);
  };
  const poller = createPoller({ store, getEnv: () => env, fetchImpl, onInbound: (rec) => store.recordMessage(rec) });
  assert.equal(poller.status().enabled, true);

  poller.setEnabled(false);
  assert.equal(poller.status().enabled, false);
  assert.equal(store.getSettings().pollEnabled, false);
  poller.setEnabled(true);
  assert.equal(poller.status().enabled, true);

  const started = poller.start();
  assert.equal(started.running, true);
  await poller.kick();
  assert.ok(fetches >= 1, 'kick polls immediately');
  await new Promise((r) => setTimeout(r, 700));
  assert.ok(fetches >= 2, 'timer keeps polling');
  const stopped = poller.stop();
  assert.equal(stopped.running, false);
  const seen = fetches;
  await new Promise((r) => setTimeout(r, 650));
  assert.equal(fetches, seen, 'no polls after stop');
});

test('poller: env OTP_POLL=off keeps polling disabled until toggled on', async () => {
  const store = tmpStore();
  const poller = createPoller({ store, getEnv: () => ({ OTP_POLL: 'off' }) });
  assert.equal(poller.status().enabled, false);
  poller.setEnabled(true);
  assert.equal(poller.status().enabled, true);
});
