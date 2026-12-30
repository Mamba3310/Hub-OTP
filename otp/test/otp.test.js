import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractCode, guessService, normalizePhone, samePhone, normalizeInbound, freshness, isFresh, DEFAULT_CODE_TTL_MS,
} from '../otp.mjs';

test('extractCode finds codes in common SMS shapes', () => {
  assert.equal(extractCode('Your Google verification code is 482913'), '482913');
  assert.equal(extractCode('G-482913 is your Google verification code.'), '482913');
  assert.equal(extractCode('482913 is your WhatsApp code. Do not share it.'), '482913');
  assert.equal(extractCode('OTP: 482-913'), '482913');
  assert.equal(extractCode('Use code 12345678 to verify'), '12345678');
  assert.equal(extractCode('Your code: 1234'), '1234');
});

test('extractCode prefers context codes and ignores noise', () => {
  assert.equal(extractCode('Order 2026 shipped. Your login code is 552211'), '552211');
  assert.equal(extractCode('Call 18001234567 for help'), null);
  assert.equal(extractCode('Your code is 482913. Ref 2026.'), '482913');
  assert.equal(extractCode('Big sale 50% off today'), null);
  assert.equal(extractCode(''), null);
  assert.equal(extractCode(null), null);
  assert.equal(extractCode('Your package 123456789012 arrived'), null);
});

test('guessService matches known brands, sender ids and falls back to last digits', () => {
  assert.equal(guessService({ from: '+15550100', text: 'Your Google verification code is 111222' }), 'Google');
  assert.equal(guessService({ from: 'Google', text: 'G-123456 is your code' }), 'Google');
  assert.equal(guessService({ from: '+15550101', text: '123456 is your WhatsApp code' }), 'WhatsApp');
  assert.equal(guessService({ from: 'PayPal', text: 'Your code is 999888' }), 'PayPal');
  assert.equal(guessService({ from: 'ACME', text: 'Your code is 999888' }), 'ACME');
  assert.equal(guessService({ from: '+14155550123', text: 'Your code is 999888' }), 'SMS ·0123');
  assert.equal(guessService({ from: '', text: '' }), 'Unknown');
});

test('normalizePhone and samePhone match national and country-prefixed forms', () => {
  assert.equal(normalizePhone('(415) 555-0123'), '+14155550123');
  assert.equal(normalizePhone('+1 415 555 0123'), '+14155550123');
  assert.equal(normalizePhone('14155550123'), '+14155550123');
  assert.equal(normalizePhone(''), '');
  assert.equal(samePhone('+14155550123', '4155550123'), true);
  assert.equal(samePhone('+14155550123', '+14155550124'), false);
  assert.equal(samePhone('', '+14155550123'), false);
});

test('normalizeInbound produces a unified record with id, code and service', () => {
  const now = 1_700_000_000_000;
  const rec = normalizeInbound({
    from: 'Google', to: '(415) 555-0123', text: 'G-482913 is your Google verification code', messageId: 'SM123',
  }, 'twilio', now);
  assert.equal(rec.id, 'twilio:SM123');
  assert.equal(rec.provider, 'twilio');
  assert.equal(rec.number, '+14155550123');
  assert.equal(rec.code, '482913');
  assert.equal(rec.service, 'Google');
  assert.equal(rec.receivedAt, now);
  assert.equal(rec.usedAt, null);
  // deterministic fallback id when provider has no message id
  const a = normalizeInbound({ from: '+1555000', to: '+1555111', text: 'code 123456', receivedAt: now }, 'sim', now);
  const b = normalizeInbound({ from: '+1555000', to: '+1555111', text: 'code 123456', receivedAt: now }, 'sim', now);
  assert.equal(a.id, b.id);
});

test('freshness tracks active, expired and used codes', () => {
  const now = 1_700_000_000_000;
  const msg = { code: '123456', receivedAt: now, usedAt: null };
  assert.equal(freshness(msg, now + 1000).state, 'active');
  assert.equal(freshness(msg, now + 1000).msLeft, DEFAULT_CODE_TTL_MS - 1000);
  assert.equal(freshness(msg, now + DEFAULT_CODE_TTL_MS + 1).state, 'expired');
  assert.equal(freshness({ ...msg, usedAt: now + 10 }, now + 20).state, 'used');
  assert.equal(freshness({ code: null, receivedAt: now }, now).state, 'none');
  assert.equal(isFresh(msg, now + 1000), true);
  assert.equal(isFresh({ ...msg, usedAt: now }, now + 1000), false);
});
