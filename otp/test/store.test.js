import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../store.mjs';

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otp-store-'));
  return path.join(dir, 'state.json');
}

test('store persists numbers, relabels and removes them', () => {
  const file = tmpFile();
  const st = new Store(file);
  st.addNumber({ id: 'telnyx:+14155550123', provider: 'telnyx', phoneNumber: '+14155550123', label: 'Gmail' });
  st.addNumber({ id: 'telnyx:+14155550123', provider: 'telnyx', phoneNumber: '+14155550123' });
  assert.equal(st.listNumbers().length, 1);
  st.updateNumber('telnyx:+14155550123', { label: 'Gmail 2' });
  assert.equal(st.findNumber('+14155550123').label, 'Gmail 2');
  const reloaded = new Store(file);
  assert.equal(reloaded.listNumbers().length, 1);
  assert.equal(reloaded.listNumbers()[0].label, 'Gmail 2');
  assert.equal(reloaded.removeNumber('telnyx:+14155550123'), true);
  assert.equal(reloaded.removeNumber('nope'), false);
  assert.equal(new Store(file).listNumbers().length, 0);
});

test('store dedupes messages by id and caps history', () => {
  const st = new Store(tmpFile(), { maxMessages: 3, now: () => 1000 });
  const rec = { id: 'twilio:1', provider: 'twilio', number: '+14155550123', text: 'code 111111', code: '111111', receivedAt: 1000 };
  assert.equal(st.recordMessage(rec).duplicate, false);
  assert.equal(st.recordMessage(rec).duplicate, true);
  assert.equal(st.listMessages().length, 1);
  for (let i = 2; i <= 5; i++) st.recordMessage({ ...rec, id: 'twilio:' + i, receivedAt: 1000 + i });
  assert.equal(st.listMessages().length, 3);
  assert.equal(st.listMessages()[0].id, 'twilio:5');
});

test('latestOtp returns freshest unused code per number and skips expired/used', () => {
  let clock = 10_000;
  const st = new Store(tmpFile(), { now: () => clock });
  const base = { provider: 'sim', code: '123456', receivedAt: clock, usedAt: null };
  st.recordMessage({ ...base, id: 'sim:1', number: '+14155550123', text: 'code 123456' });
  st.recordMessage({ ...base, id: 'sim:2', number: '+14155550124', text: 'code 123456' });
  assert.equal(st.latestOtp('+14155550123').id, 'sim:1');
  assert.equal(st.latestOtp('4155550123').id, 'sim:1');
  assert.equal(st.latestOtp('+14155550123', { excludeId: 'sim:1' }), null);
  st.markUsed('sim:1');
  assert.equal(st.latestOtp('+14155550123'), null);
  clock += 11 * 60 * 1000;
  st.recordMessage({ ...base, id: 'sim:3', number: '+14155550124', receivedAt: clock - 20 * 60 * 1000 });
  assert.equal(st.latestOtp('+14155550124'), null);
});

test('waitForOtp resolves when a matching code arrives, or null on timeout', async () => {
  let clock = 10_000;
  const st = new Store(tmpFile(), { now: () => clock });
  const waiting = st.waitForOtp({ number: '+14155550123', waitMs: 1000 });
  setTimeout(() => {
    st.recordMessage({ id: 'sim:a', provider: 'sim', number: '+14155550123', text: 'code 654321', code: '654321', receivedAt: clock, usedAt: null });
  }, 20);
  const got = await waiting;
  assert.equal(got.code, '654321');
  const none = await st.waitForOtp({ number: '+14155559999', waitMs: 30 });
  assert.equal(none, null);
});

test('settings merge and persist', () => {
  const file = tmpFile();
  const st = new Store(file);
  st.setSettings({ push: { telegram: { enabled: true, token: 't', chatId: '1' } } });
  st.setSettings({ publicUrl: 'https://x.test' });
  const again = new Store(file);
  assert.equal(again.getSettings().publicUrl, 'https://x.test');
  assert.equal(again.getSettings().push.telegram.token, 't');
});
