// Google Voice source: no API key. A small bridge running inside your signed-in voice.google.com tab
// posts new SMS to /api/gv/ingest, which feeds the same store, cards, long-poll API and push.
import { normalizeInbound, normalizePhone, samePhone } from './otp.mjs';

export const GV_PROVIDER = 'gvoice';
export const GV_ORIGIN = 'https://voice.google.com';
export const GV_STATUS_TTL_MS = 90 * 1000;
export const GV_MAX_BATCH = 100;
export const GV_MAX_TEXT = 2000;

// CORS for the bridge running on voice.google.com (and the Chrome private-network preflight).
export function corsHeaders(req = {}) {
  const origin = String((req.headers && req.headers.origin) || '');
  const allow = origin === GV_ORIGIN ? origin : GV_ORIGIN;
  return {
    'access-control-allow-origin': allow,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, x-otp-token',
    'access-control-allow-private-network': 'true',
    'vary': 'Origin',
  };
}

// The Google Voice number configured in Settings (or OTP_GV_NUMBER in .env), normalised to +digits.
export function gvNumber(store, env = {}) {
  const s = store && store.getSettings ? store.getSettings() : {};
  const raw = s.gvNumber || env.OTP_GV_NUMBER || '';
  return normalizePhone(raw);
}

// Turn one message posted by the bridge into a stored inbound record.
export function bridgeRecord(item, { now = Date.now(), number = '' } = {}) {
  if (!item || typeof item !== 'object') return null;
  const text = String(item.text ?? item.body ?? '').trim().slice(0, GV_MAX_TEXT);
  if (!text) return null;
  const rawFrom = String(item.from ?? item.sender ?? '').trim().slice(0, 80);
  const to = normalizePhone(item.to || number || '');
  const mid = String(item.id ?? item.messageId ?? '').trim().slice(0, 200);
  const at = Number(item.at ?? item.receivedAt);
  const rec = normalizeInbound({
    from: rawFrom, to, text, messageId: mid,
    receivedAt: Number.isFinite(at) && at > 0 ? at : now,
  }, GV_PROVIDER, now);
  // Google Voice senders are often contact names or short codes, not E.164 numbers: keep the readable sender.
  if (!rec.from && rawFrom) rec.from = rawFrom;
  rec.source = 'gvoice';
  return rec;
}

// Batch payload from the bridge -> list of records (single message bodies are accepted too).
export function bridgeRecords(body, opts = {}) {
  const b = body && typeof body === 'object' ? body : {};
  const items = Array.isArray(b.messages) ? b.messages : (b.text ? [b] : []);
  const out = [];
  for (const item of items.slice(0, GV_MAX_BATCH)) {
    const rec = bridgeRecord(item, opts);
    if (rec) out.push(rec);
  }
  return out;
}

// Fill the bridge script template with the local base URL, token and poll interval.
export function buildBridgeScript(template, { baseUrl, token = '', pollMs = 2000 } = {}) {
  const cfg = JSON.stringify({
    base: String(baseUrl || 'http://127.0.0.1:8791').replace(/\/+$/, ''),
    token: String(token || ''),
    pollMs: Math.max(500, Math.min(60000, Number(pollMs) || 2000)),
  });
  return String(template || '').replace('__OTP_CONFIG__', () => cfg);
}

// Keep one local pool card for the Google Voice number: add, switch, or remove it as the setting changes.
export function syncGvPool(store, number) {
  const target = normalizePhone(number || '');
  const existing = store.listNumbers().filter((n) => n.provider === GV_PROVIDER);
  for (const n of existing) {
    if (!target || !samePhone(n.phoneNumber, target)) store.removeNumber(n.id);
  }
  if (!target) return null;
  if (store.listNumbers().some((n) => samePhone(n.phoneNumber, target))) return null;
  return store.addNumber({
    id: GV_PROVIDER + ':' + target,
    provider: GV_PROVIDER,
    phoneNumber: target,
    friendlyName: 'Google Voice',
    label: 'Google Voice',
    country: 'US',
    areaCode: '',
    providerNumberId: '',
    orderId: '',
  });
}

// Current state of the Google Voice source for the dashboard and API.
export function gvStatus({ store, env = {}, runtime = {}, now = Date.now() } = {}) {
  const number = gvNumber(store, env);
  const messages = store.listMessages({ limit: 500 }).filter((m) => m.provider === GV_PROVIDER);
  const lastMsgAt = messages.reduce((max, m) => Math.max(max, Number(m.receivedAt) || 0), 0);
  const lastAt = Math.max(Number(runtime.lastAt) || 0, lastMsgAt);
  return {
    provider: GV_PROVIDER,
    number,
    configured: !!number,
    live: !!(lastAt && now - lastAt < GV_STATUS_TTL_MS),
    lastAt,
    lastCount: Number(runtime.lastCount) || 0,
    added: Number(runtime.added) || 0,
    messages: messages.length,
    lastError: String(runtime.lastError || ''),
    scriptPath: '/gv-bridge.user.js',
  };
}
