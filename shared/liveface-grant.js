// Signed, expiring LiveFace sessions for the Hub: proves an operator (or the owner) signed in,
// then re-checks the live operator list on every request so revocation is immediate.
import crypto from 'node:crypto';
import { LIVEFACE_GRANT_TTL_MS } from './liveface.js';
import { isRole } from './roles.js';

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function sign(secret, payload) {
  return crypto.createHmac('sha256', secret).update(payload).digest('base64url');
}

function sameSig(a, b) {
  const A = Buffer.from(String(a || ''));
  const B = Buffer.from(String(b || ''));
  return A.length === B.length && A.length > 0 && crypto.timingSafeEqual(A, B);
}

export function createGrantSecret() {
  return crypto.randomBytes(32);
}

export function issueGrant(secret, auth, { now = Date.now(), ttlMs = LIVEFACE_GRANT_TTL_MS } = {}) {
  if (!secret || !auth || !auth.ok) return '';
  const kind = auth.kind === 'operator' ? 'operator' : auth.kind === 'master' ? 'master' : 'open';
  const payload = b64url(JSON.stringify({
    v: 1, kind, id: auth.id || '', role: auth.role || '', name: auth.name || '', exp: now + ttlMs,
  }));
  return 'v1.' + payload + '.' + sign(secret, payload);
}

export function verifyGrant(secret, token, { operators = [], hasMaster = false, now = Date.now() } = {}) {
  const parts = String(token || '').split('.');
  if (!secret || parts.length !== 3 || parts[0] !== 'v1') return null;
  const payload = parts[1];
  if (!sameSig(sign(secret, payload), parts[2])) return null;
  let data;
  try { data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
  if (!data || data.v !== 1 || !(Number(data.exp) > now)) return null;
  if (data.kind === 'master') {
    if (!hasMaster) return null;
    return { ok: true, kind: 'master', role: 'admin', name: data.name || 'owner', master: true, id: null, liveface: null };
  }
  if (data.kind === 'open') {
    if (hasMaster) return null;
    if ((operators || []).some((o) => !o.revokedAt)) return null;
    return { ok: true, kind: 'open', role: 'admin', name: 'owner', master: true, id: null, open: true, liveface: null };
  }
  if (data.kind !== 'operator' || typeof data.id !== 'string' || !data.id) return null;
  const op = (operators || []).find((o) => o.id === data.id);
  if (!op || op.revokedAt || !isRole(op.role)) return null;
  // Role, name and LiveFace toggles come from the live record, so changes take effect at once.
  return { ok: true, kind: 'operator', role: op.role, name: op.name, master: false, id: op.id, liveface: op.liveface || null };
}
