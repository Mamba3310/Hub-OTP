// Telnyx adapter: rent/release numbers over REST v2, inbound SMS webhook (JSON), Ed25519 signature check.
import crypto from 'node:crypto';
import { normalizeInbound } from '../otp.mjs';

const API = 'https://api.telnyx.com/v2';
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export const id = 'telnyx';
export const name = 'Telnyx';

export function config(env = {}) {
  return {
    apiKey: env.TELNYX_API_KEY || '',
    publicKey: env.TELNYX_PUBLIC_KEY || '',
    messagingProfileId: env.TELNYX_MESSAGING_PROFILE_ID || '',
    connectionId: env.TELNYX_CONNECTION_ID || '',
  };
}

export function configured(env = {}) {
  return !!config(env).apiKey;
}

export function missingEnv(env = {}) {
  return configured(env) ? [] : ['TELNYX_API_KEY'];
}

async function call(fetchImpl, c, method, url, body) {
  const headers = { authorization: 'Bearer ' + c.apiKey, accept: 'application/json' };
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetchImpl(url, { method, headers, body: payload });
  const text = await res.text();
  let json = {};
  try { json = text ? JSON.parse(text) : {}; } catch { /* non-json */ }
  if (!res.ok) {
    const detail = (json.errors && json.errors[0] && (json.errors[0].detail || json.errors[0].title)) || json.message || text.slice(0, 160) || res.statusText;
    throw new Error('Telnyx ' + res.status + ': ' + detail);
  }
  return json;
}

export async function searchNumbers({ country = 'US', areaCode = '', limit = 10, env = {}, fetchImpl = fetch } = {}) {
  const c = config(env);
  if (!configured(env)) throw new Error('Telnyx is not configured — set TELNYX_API_KEY');
  const cc = String(country || 'US').toUpperCase().replace(/[^A-Z]/g, '') || 'US';
  const params = new URLSearchParams();
  params.set('filter[country_code]', cc);
  params.set('filter[limit]', String(Math.max(1, Math.min(20, Number(limit) || 10))));
  params.set('filter[best_effort]', 'true');
  if (areaCode) params.set('filter[national_destination_code]', String(areaCode).replace(/\D/g, '').slice(0, 6));
  const json = await call(fetchImpl, c, 'GET', API + '/available_phone_numbers?' + params.toString());
  return (json.data || []).map((n) => {
    const regionInfo = Array.isArray(n.region_information) ? n.region_information : [];
    const locality = regionInfo.find((r) => /locality/i.test(r.region_type || ''))?.region_name
      || regionInfo.find((r) => /city/i.test(r.region_type || ''))?.region_name || '';
    const state = regionInfo.find((r) => /state/i.test(r.region_type || ''))?.region_name || '';
    return {
      provider: id,
      phoneNumber: n.phone_number,
      friendlyName: n.phone_number,
      locality,
      region: state,
      country: cc,
      sms: true,
    };
  });
}

async function findByNumber(fetchImpl, c, phoneNumber) {
  const url = API + '/phone_numbers?' + new URLSearchParams({ 'filter[phone_number]': phoneNumber }).toString();
  const json = await call(fetchImpl, c, 'GET', url);
  return Array.isArray(json.data) && json.data[0] ? json.data[0] : null;
}

export async function rentNumber({ phoneNumber, country = 'US', label = '', env = {}, fetchImpl = fetch } = {}) {
  const c = config(env);
  if (!configured(env)) throw new Error('Telnyx is not configured — set TELNYX_API_KEY');
  if (!phoneNumber) throw new Error('phoneNumber is required');
  const orderBody = { phone_numbers: [{ phone_number: phoneNumber }] };
  if (c.connectionId) orderBody.connection_id = c.connectionId;
  if (label) orderBody.customer_reference = String(label).slice(0, 60);
  const json = await call(fetchImpl, c, 'POST', API + '/number_orders', orderBody);
  const orderId = json.data?.id || '';
  const warnings = [];
  let providerNumberId = '';
  let friendlyName = phoneNumber;
  try {
    const found = await findByNumber(fetchImpl, c, phoneNumber);
    if (found) {
      providerNumberId = found.id || '';
      friendlyName = found.friendly_name || phoneNumber;
      if (c.messagingProfileId && providerNumberId && found.messaging_profile_id !== c.messagingProfileId) {
        await call(fetchImpl, c, 'PATCH', API + '/phone_numbers/' + encodeURIComponent(providerNumberId), {
          messaging_profile_id: c.messagingProfileId,
        }).catch((err) => { warnings.push('Number ordered but messaging profile link failed: ' + err.message); });
      }
    } else {
      warnings.push('Number ordered; phone number record not visible yet — refresh before releasing.');
    }
  } catch (err) {
    warnings.push('Number ordered but lookup failed: ' + err.message);
  }
  return {
    provider: id,
    phoneNumber,
    friendlyName,
    providerNumberId,
    orderId,
    country: String(country || 'US').toUpperCase(),
    warnings,
  };
}

// List numbers already owned on the Telnyx account.
export async function listOwned({ env = {}, fetchImpl = fetch } = {}) {
  const c = config(env);
  if (!configured(env)) throw new Error('Telnyx is not configured — set TELNYX_API_KEY');
  const params = new URLSearchParams();
  params.set('page[size]', '250');
  const json = await call(fetchImpl, c, 'GET', API + '/phone_numbers?' + params.toString());
  return (Array.isArray(json.data) ? json.data : []).map((n) => ({
    provider: id,
    phoneNumber: n.phone_number,
    friendlyName: n.friendly_name || n.phone_number,
    providerNumberId: n.id || '',
    country: 'US',
    sms: true,
  }));
}

export async function releaseNumber({ providerNumberId, phoneNumber, env = {}, fetchImpl = fetch } = {}) {
  const c = config(env);
  if (!configured(env)) throw new Error('Telnyx is not configured — set TELNYX_API_KEY');
  let numberId = providerNumberId || '';
  if (!numberId && phoneNumber) {
    const found = await findByNumber(fetchImpl, c, phoneNumber).catch(() => null);
    numberId = found?.id || '';
  }
  if (!numberId) throw new Error('No Telnyx number id to release');
  const res = await fetchImpl(API + '/phone_numbers/' + encodeURIComponent(numberId), {
    method: 'DELETE', headers: { authorization: 'Bearer ' + c.apiKey },
  });
  if (res.status === 200 || res.status === 202 || res.status === 204 || res.status === 404) return { ok: true, removed: res.status !== 404 };
  const text = await res.text().catch(() => '');
  throw new Error('Telnyx ' + res.status + ': ' + (text.slice(0, 160) || res.statusText));
}

// Poll the REST API for recent inbound messages on one number (no webhook/public URL needed).
export async function pollInbound({ phoneNumber, since = '', limit = 50, env = {}, fetchImpl = fetch } = {}) {
  const c = config(env);
  if (!configured(env)) throw new Error('Telnyx is not configured — set TELNYX_API_KEY');
  if (!phoneNumber) throw new Error('phoneNumber is required');
  const params = new URLSearchParams();
  params.set('filter[to]', phoneNumber);
  params.set('filter[direction]', 'inbound');
  params.set('page[size]', String(Math.max(1, Math.min(100, Number(limit) || 50))));
  if (since) params.set('filter[sent_at][gte]', since);
  const url = API + '/messages?' + params.toString();
  const json = await call(fetchImpl, c, 'GET', url);
  const rows = Array.isArray(json.data) ? json.data : [];
  const out = [];
  for (const m of rows) {
    const dir = String(m.direction || '').toLowerCase();
    if (dir && !dir.startsWith('inbound') && dir !== 'incoming') continue;
    const from = typeof m.from === 'string' ? m.from : (m.from?.phone_number || '');
    const toRaw = Array.isArray(m.to) ? m.to[0] : m.to;
    const to = typeof toRaw === 'string' ? toRaw : (toRaw?.phone_number || phoneNumber);
    const text = m.text ?? m.body ?? '';
    const at = Date.parse(m.received_at || m.sent_at || m.created_at || '');
    out.push(normalizeInbound({
      from, to, text,
      messageId: m.id || m.message_id || '',
      receivedAt: Number.isFinite(at) ? at : Date.now(),
    }, id));
  }
  return out;
}

// Telnyx message.received payload → normalised inbound record; returns null for other events.
export function parseInbound(rawBody) {
  let json;
  try { json = JSON.parse(String(rawBody || '')); } catch { return null; }
  const events = Array.isArray(json) ? json : (Array.isArray(json.data) && json.data[0]?.event_type ? json.data : [json]);
  for (const ev of events) {
    const type = ev?.data?.event_type || ev?.event_type || '';
    if (type !== 'message.received') continue;
    const p = ev.data?.payload || ev.payload || {};
    const from = typeof p.from === 'string' ? p.from : (p.from?.phone_number || '');
    const toRaw = Array.isArray(p.to) ? p.to[0] : p.to;
    const to = typeof toRaw === 'string' ? toRaw : (toRaw?.phone_number || '');
    const text = p.text ?? p.body ?? '';
    const receivedAt = p.received_at ? Date.parse(p.received_at) : Date.now();
    return normalizeInbound({
      from, to, text, messageId: p.id || p.message_id || '',
      receivedAt: Number.isFinite(receivedAt) ? receivedAt : Date.now(),
    }, id);
  }
  return null;
}

// telnyx-signature-ed25519 = base64(Ed25519 signature over "<timestamp>|<rawBody>").
export function verifySignature({ signature = '', timestamp = '', rawBody = '', env = {}, now = Date.now(), toleranceSec = 300 } = {}) {
  const c = config(env);
  if (!c.publicKey || !signature || !timestamp) return false;
  const ts = Number(timestamp);
  if (Number.isFinite(ts) && Math.abs(now / 1000 - ts) > toleranceSec) return false;
  let key;
  try {
    const raw = Buffer.from(c.publicKey, 'base64');
    if (raw.length !== 32) return false;
    key = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
  } catch { return false; }
  try {
    return crypto.verify(null, Buffer.from(String(timestamp) + '|' + String(rawBody), 'utf8'), key, Buffer.from(String(signature), 'base64'));
  } catch { return false; }
}
