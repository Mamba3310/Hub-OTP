import test from 'node:test';
import assert from 'node:assert/strict';
import { notifyPush, normalizePush, pushConfigured, maskPush, mergePushSettings, formatOtpText } from '../push.mjs';

const msg = {
  service: 'Google', code: '482913', number: '+14155550123', from: 'Google',
  text: 'G-482913 is your Google verification code', provider: 'twilio', receivedAt: 1000,
};

test('push: each enabled target gets its own payload shape', async () => {
  const settings = {
    push: {
      telegram: { enabled: true, token: 'TGTOK', chatId: '42' },
      discord: { enabled: true, webhookUrl: 'https://discord.test/hook' },
      webhook: { enabled: true, url: 'https://hook.test/in' },
    },
  };
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => 'ok' };
  };
  const results = await notifyPush(settings, msg, { fetchImpl, publicUrl: 'https://otp.test', label: 'Gmail' });
  assert.deepEqual(results.map((r) => [r.target, r.ok]), [['telegram', true], ['discord', true], ['webhook', true]]);
  const tg = sent.find((s) => s.url.includes('api.telegram.org'));
  assert.match(tg.url, /botTGTOK\/sendMessage$/);
  assert.equal(tg.body.chat_id, '42');
  assert.match(tg.body.text, /Google · 482913/);
  assert.match(tg.body.text, /\+14155550123 → Gmail/);
  const dc = sent.find((s) => s.url === 'https://discord.test/hook');
  assert.match(dc.body.content, /482913/);
  const wh = sent.find((s) => s.url === 'https://hook.test/in');
  assert.equal(wh.body.event, 'otp');
  assert.equal(wh.body.code, '482913');
  assert.equal(wh.body.label, 'Gmail');
  assert.equal(wh.body.publicUrl, undefined);
});

test('push: disabled or incomplete targets are skipped, failures are reported not thrown', async () => {
  assert.deepEqual(pushConfigured({ push: { telegram: { enabled: true, token: '', chatId: '' } } }), []);
  assert.deepEqual(pushConfigured({ push: { webhook: { enabled: true, url: 'https://x.test' } } }), ['webhook']);
  const fetchImpl = async () => ({ ok: false, status: 500, text: async () => 'boom' });
  const out = await notifyPush({ push: { webhook: { enabled: true, url: 'https://x.test' } } }, msg, { fetchImpl });
  assert.equal(out.length, 1);
  assert.equal(out[0].ok, false);
  assert.match(out[0].error, /HTTP 500/);
  const thrown = await notifyPush({ push: { webhook: { enabled: true, url: 'https://x.test' } } }, msg, {
    fetchImpl: async () => { throw new Error('offline'); },
  });
  assert.equal(thrown[0].ok, false);
  assert.match(thrown[0].error, /offline/);
  assert.deepEqual(await notifyPush({}, msg, { fetchImpl }), []);
});

test('push: masking hides secrets and merge keeps saved ones when blank', () => {
  const stored = {
    push: {
      telegram: { enabled: true, token: 'secret-token', chatId: '42' },
      discord: { enabled: true, webhookUrl: 'https://discord.test/secret' },
      webhook: { enabled: true, url: 'https://hook.test/in' },
    },
  };
  const masked = maskPush(stored);
  assert.equal(masked.telegram.token, '');
  assert.equal(masked.telegram.tokenSet, true);
  assert.equal(masked.discord.webhookUrl, '');
  assert.equal(masked.discord.urlSet, true);
  assert.equal(JSON.stringify(masked).includes('secret-token'), false);
  assert.equal(JSON.stringify(masked).includes('discord.test/secret'), false);

  const merged = mergePushSettings({
    telegram: { enabled: false, token: '', chatId: '99' },
    discord: { enabled: true, webhookUrl: '' },
    webhook: { enabled: false, url: 'https://new.test' },
  }, stored.push);
  assert.equal(merged.telegram.token, 'secret-token');
  assert.equal(merged.telegram.enabled, false);
  assert.equal(merged.telegram.chatId, '99');
  assert.equal(merged.discord.webhookUrl, 'https://discord.test/secret');
  assert.equal(merged.webhook.url, 'https://new.test');
  assert.equal(merged.webhook.enabled, false);

  const cleared = mergePushSettings({ telegram: { clearToken: true } }, stored.push);
  assert.equal(cleared.telegram.token, '');
  assert.equal(normalizePush({}).webhook.url, '');
});

test('formatOtpText trims long bodies', () => {
  const text = formatOtpText({ ...msg, text: 'x'.repeat(300) }, { publicUrl: 'https://otp.test' });
  assert.match(text, /…/);
  assert.match(text, /https:\/\/otp\.test/);
  assert.equal(text.split('\n').pop(), 'https://otp.test');
});
