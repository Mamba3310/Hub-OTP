// Twilio adapter: rent/release numbers over REST, receive inbound SMS as form POST, verify X-Twilio-Signature.
import crypto from 'node:crypto';
import { normalizeInbound } from '../otp.mjs';

const API = 'https://api.twilio.com/2010-04-01';

export const id = 'twilio';
export const name = 'Twilio';

export function config(env = {}) {
  return {
    accountSid: env.TWILIO_ACCOUNT_SID || '',
    authToken: env.TWILIO_AUTH_TOKEN || '',
    apiKey: env.TWILIO_API_KEY || '',
    apiSecret: env.TWILIO_API_SECRET || '',
  };
}

export function configured(env = {}) {
  const c = config(env);
  return !!(c.accountSid && (c.authToken || (c.apiKey && c.apiSecret)));
}

export function missingEnv(env = {}) {
  const c = config(env);
  const out = [];
  if (!c.accountSid) out.push('TWILIO_ACCOUNT_SID');
  if (!c.authToken && !(c.apiKey && c.apiSecret)) out.push('TWILIO_AUTH_TOKEN');
  return out;
}

function authHeader(c) {
  const user = c.apiKey || c.accountSid;
  const pass = c.apiKey ? c.apiSecret : c.authToken;
  return 'Basic ' + Buffer.from(user + ':' + pass).toString('base64');
}

async function call(fetchImpl, c, method, url, form) {
  const headers = { authorization: authHeader(c) };
  let body;
  if (form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  }
  const res = await fetchImpl(url, { method, headers, body });
  const text = await res.text();
  let json = {};
  try { json = text ? JSON.parse(text) : {}; } catch { /* non-json */ }
  if (!res.ok) {
    throw new Error('Twilio ' + res.status + ': ' + (json.message || text.slice(0, 160) || res.statusText));
  }
  return json;
}

export async function searchNumbers({ country = 'US', areaCode = '', limit = 10, env = {}, fetchImpl = fetch } = {}) {
  const c = config(env);
  if (!configured(env)) throw new Error('Twilio is not configured — set ' + missingEnv(env).join(', '));
  const params = new URLSearchParams({ PageSize: String(Math.max(1, Math.min(20, Number(limit) || 10))), SmsEnabled: 'true' });
  if (areaCode) params.set('AreaCode', String(areaCode).replace(/\D/g, '').slice(0, 6));
  const cc = String(country || 'US').toUpperCase().replace(/[^A-Z]/g, '') || 'US';
  const url = API + '/Accounts/' + c.accountSid + '/AvailablePhoneNumbers/' + cc + '/Local.json?' + params.toString();
  const json = await call(fetchImpl, c, 'GET', url);
  return (json.available_phone_numbers || []).map((n) => ({
    provider: id,
    phoneNumber: n.phone_number,
    friendlyName: n.friendly_name || n.phone_number,
    locality: n.locality || '',
    region: n.region || '',
    country: n.iso_country || cc,
    sms: true,
  }));
}

export async function rentNumber({ phoneNumber, country = 'US', label = '', smsUrl = '', env = {}, fetchImpl = fetch } = {}) {
  const c = config(env);
  if (!configured(env)) throw new Error('Twilio is not configured — set ' + missingEnv(env).join(', '));
  if (!phoneNumber) throw new Error('phoneNumber is required');
  const form = { PhoneNumber: phoneNumber };
  if (smsUrl) { form.SmsUrl = smsUrl; form.SmsMethod = 'POST'; }
  if (label) form.FriendlyName = String(label).slice(0, 60);
  const url = API + '/Accounts/' + c.accountSid + '/IncomingPhoneNumbers.json';
  const json = await call(fetchImpl, c, 'POST', url, form);
  return {
    provider: id,
    phoneNumber: json.phone_number || phoneNumber,
    friendlyName: json.friendly_name || phoneNumber,
    providerNumberId: json.sid || '',
    country: String(country || 'US').toUpperCase(),
    smsUrl: json.sms_url || smsUrl,
  };
}

// List numbers already owned on the Twilio account (import numbers bought in the console).
export async function listOwned({ env = {}, fetchImpl = fetch } = {}) {
  const c = config(env);
  if (!configured(env)) throw new Error('Twilio is not configured — set ' + missingEnv(env).join(', '));
  const url = API + '/Accounts/' + c.accountSid + '/IncomingPhoneNumbers.json?' + new URLSearchParams({ PageSize: '100' }).toString();
  const json = await call(fetchImpl, c, 'GET', url);
  const rows = Array.isArray(json.incoming_phone_numbers) ? json.incoming_phone_numbers : [];
  return rows.map((n) => {
    const digits = String(n.iso_country || '').toUpperCase();
    return {
      provider: id,
      phoneNumber: n.phone_number,
      friendlyName: n.friendly_name || n.phone_number,
      providerNumberId: n.sid || '',
      country: digits || 'US',
      sms: n.capabilities ? !!n.capabilities.sms : true,
    };
  });
}

export async function releaseNumber({ providerNumberId, env = {}, fetchImpl = fetch } = {}) {
  const c = config(env);
  if (!configured(env)) throw new Error('Twilio is not configured — set ' + missingEnv(env).join(', '));
  if (!providerNumberId) throw new Error('providerNumberId is required to release a Twilio number');
  const url = API + '/Accounts/' + c.accountSid + '/IncomingPhoneNumbers/' + encodeURIComponent(providerNumberId) + '.json';
  const res = await fetchImpl(url, { method: 'DELETE', headers: { authorization: authHeader(c) } });
  if (res.status === 204 || res.status === 404) return { ok: true, removed: res.status === 204 };
  const text = await res.text().catch(() => '');
  throw new Error('Twilio ' + res.status + ': ' + (text.slice(0, 160) || res.statusText));
}

// Poll the REST API for inbound SMS on one number (no webhook/public URL needed).
export async function pollInbound({ phoneNumber, since = '', limit = 50, env = {}, fetchImpl = fetch } = {}) {
  const c = config(env);
  if (!configured(env)) throw new Error('Twilio is not configured — set ' + missingEnv(env).join(', '));
  if (!phoneNumber) throw new Error('phoneNumber is required');
  const params = new URLSearchParams({
    To: phoneNumber,
    PageSize: String(Math.max(1, Math.min(100, Number(limit) || 50))),
  });
  if (since) params.set('DateSent>', since);
  const url = API + '/Accounts/' + c.accountSid + '/Messages.json?' + params.toString();
  const json = await call(fetchImpl, c, 'GET', url);
  const rows = Array.isArray(json.messages) ? json.messages : [];
  const out = [];
  for (const m of rows) {
    if (String(m.direction || '').toLowerCase().startsWith('outbound')) continue;
    if (m.body === undefined || m.body === null) continue;
    const at = Date.parse(m.date_sent || m.date_created || '');
    out.push(normalizeInbound({
      from: m.from || '',
      to: m.to || phoneNumber,
      text: m.body,
      messageId: m.sid || '',
      receivedAt: Number.isFinite(at) ? at : Date.now(),
    }, id));
  }
  return out;
}

export function parseInbound(rawBody) {
  const params = new URLSearchParams(String(rawBody || ''));
  const text = params.get('Body');
  if (text === null) return null;
  return normalizeInbound({
    from: params.get('From') || '',
    to: params.get('To') || '',
    text,
    messageId: params.get('MessageSid') || params.get('SmsSid') || '',
    receivedAt: Date.now(),
  }, id);
}

// X-Twilio-Signature: base64(HMAC-SHA1(authToken, url + sorted(params) key+value pairs)).
export function computeSignature(authToken, url, params = {}) {
  let data = String(url);
  for (const key of Object.keys(params).sort()) data += key + params[key];
  return crypto.createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
}

export function verifySignature({ signature = '', url = '', params = {}, env = {} } = {}) {
  const c = config(env);
  if (!c.authToken || !signature) return false;
  const expected = computeSignature(c.authToken, url, params);
  const a = Buffer.from(String(signature));
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
