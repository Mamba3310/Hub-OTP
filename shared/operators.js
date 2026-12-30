// Operator access tokens: create, hash, list, revoke and resolve.
// Tokens are stored as sha256 hashes; the raw token is returned once at creation.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ROLES, isRole, can } from './roles.js';
import { normalizeLivefaceAccess } from './liveface.js';

export { ROLES, isRole, can };

export const TOKEN_PREFIX = 'srm_';

export function generateToken(bytes = 18) {
  return TOKEN_PREFIX + randomBytes(bytes).toString('base64url');
}

export function hashToken(token) {
  return createHash('sha256').update(String(token == null ? '' : token)).digest('hex');
}

function sameSecret(a, b) {
  const ha = createHash('sha256').update(String(a == null ? '' : a)).digest();
  const hb = createHash('sha256').update(String(b == null ? '' : b)).digest();
  return timingSafeEqual(ha, hb);
}

// Load persisted operators defensively (ignore malformed entries).
export function parseOperators(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const o of raw) {
    if (!o || typeof o !== 'object') continue;
    if (typeof o.id !== 'string' || !o.id) continue;
    if (typeof o.tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(o.tokenHash)) continue;
    if (!isRole(o.role)) continue;
    out.push({
      id: o.id.slice(0, 32),
      name: String(o.name || 'operator').slice(0, 48),
      role: o.role,
      tokenHash: o.tokenHash,
      prefix: String(o.prefix || '').slice(0, 16),
      createdAt: Number(o.createdAt) || 0,
      createdBy: String(o.createdBy || '').slice(0, 48),
      lastUsedAt: Number(o.lastUsedAt) || 0,
      revokedAt: Number(o.revokedAt) || 0,
      revokedBy: String(o.revokedBy || '').slice(0, 48),
      liveface: normalizeLivefaceAccess(o.liveface),
    });
  }
  return out;
}

export function sanitizeOperator(op) {
  if (!op) return null;
  return {
    id: op.id, name: op.name, role: op.role, prefix: op.prefix,
    createdAt: op.createdAt, createdBy: op.createdBy, lastUsedAt: op.lastUsedAt,
    revokedAt: op.revokedAt, revokedBy: op.revokedBy, active: !op.revokedAt,
    liveface: normalizeLivefaceAccess(op.liveface),
  };
}

function nextId(list, now) {
  let n = list.length + 1;
  let id;
  do { id = 'op_' + (now || 0).toString(36) + '_' + (n++).toString(36); } while (list.some((o) => o.id === id));
  return id;
}

// Returns a new list plus the created operator and its one-time raw token.
export function addOperator(list, { name, role, token, liveface = null, now = Date.now(), by = '' } = {}) {
  const cleanName = String(name == null ? '' : name).trim().slice(0, 48);
  if (!cleanName) return { list, operator: null, token: null, error: 'name is required' };
  if (!isRole(role)) return { list, operator: null, token: null, error: 'role must be viewer, operator or admin' };
  const raw = typeof token === 'string' && token.startsWith(TOKEN_PREFIX) && token.length >= 12 ? token : generateToken();
  const operator = {
    id: nextId(list, now),
    name: cleanName,
    role,
    tokenHash: hashToken(raw),
    prefix: raw.slice(0, 8),
    createdAt: now,
    createdBy: String(by || '').slice(0, 48),
    lastUsedAt: 0,
    revokedAt: 0,
    revokedBy: '',
    liveface: normalizeLivefaceAccess(liveface),
  };
  return { list: [...list, operator], operator, token: raw, error: null };
}

// Match an active operator by raw token; revoked tokens never match.
export function findByToken(list, token) {
  if (!token) return null;
  const h = hashToken(token);
  for (const op of list || []) {
    if (op.revokedAt) continue;
    if (sameSecret(op.tokenHash, h)) return op;
  }
  return null;
}

export function revokeOperator(list, id, { now = Date.now(), by = '' } = {}) {
  let revoked = null;
  const next = (list || []).map((op) => {
    if (op.id !== id || op.revokedAt) return op;
    revoked = { ...op, revokedAt: now, revokedBy: String(by || '').slice(0, 48) };
    return revoked;
  });
  return { list: next, revoked };
}

// Update an operator's per-token LiveFace toggles ({ stage, obs }); null clears back to role defaults.
export function setOperatorLiveface(list, id, access, { by = '' } = {}) {
  let found = null;
  let next = null;
  const clean = normalizeLivefaceAccess(access);
  const updated = (list || []).map((op) => {
    if (op.id !== id) return op;
    found = op;
    next = { ...op, liveface: clean };
    return next;
  });
  if (!found) return { list, operator: null, error: 'operator not found' };
  if (found.revokedAt) return { list, operator: null, error: 'operator is revoked' };
  return { list: updated, operator: next, error: null, by };
}

export function activeOperatorCount(list) {
  return (list || []).filter((o) => !o.revokedAt).length;
}

// Resolve a presented token to an identity.
// - masterToken always maps to admin (the server owner).
// - If no master token and no active operators, the server is open: everyone is admin.
// - Otherwise only a matching active operator token is accepted.
export function resolveAuth({ token = '', masterToken = '', operators = [] } = {}) {
  if (masterToken && token && sameSecret(token, masterToken)) {
    return { ok: true, kind: 'master', role: 'admin', name: 'owner', master: true, id: null };
  }
  const op = findByToken(operators, token);
  if (op) {
    return { ok: true, kind: 'operator', role: op.role, name: op.name, master: false, id: op.id };
  }
  if (!masterToken && activeOperatorCount(operators) === 0) {
    return { ok: true, kind: 'open', role: 'admin', name: 'owner', master: true, id: null, open: true };
  }
  return { ok: false, role: null, name: '', master: false, id: null };
}

export function authRequired({ masterToken = '', operators = [] } = {}) {
  return Boolean(masterToken) || activeOperatorCount(operators) > 0;
}
