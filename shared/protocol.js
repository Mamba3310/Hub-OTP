// Wire protocol shared by server, console and agent. Zero dependencies, ESM.

export const APP_NAME = 'Swift RMM';
export const APP_VERSION = '0.23.7';
export const PROTOCOL_VERSION = 6;

// Every text message is JSON: { t: <type>, ...fields }.
// Binary messages are a frame: 2-byte BE header length | header JSON (UTF-8) | payload (JPEG).
export const MESSAGES = {
  hello:        { from: 'either',  req: ['role'], opt: ['name', 'os', 'caps', 'version', 'code', 'mac', 'appVersion', 'autoUpdate', 'monitors'] },
  registered:   { from: 'server',  req: ['nodeId', 'code'] },
  roster:       { from: 'server',  req: ['nodes'] },
  you:          { from: 'server',  req: ['role', 'name'], opt: ['caps'] },
  claim:        { from: 'console', req: [], opt: ['code', 'nodeId'] },
  claimed:      { from: 'server',  req: ['nodeId'] },
  watch:        { from: 'console', req: ['nodeId'], opt: ['cam', 'screen', 'screens', 'fps', 'quality', 'camMode'] },
  watchset:     { from: 'server',  req: ['cam', 'screen', 'fps', 'quality'], opt: ['screens', 'camMode'] },
  release:      { from: 'console', req: ['nodeId'] },
  hold:         { from: 'either',  req: ['on'], opt: ['nodeId'] },
  stats:        { from: 'agent',   req: ['stats'] },
  input:        { from: 'console', req: ['nodeId', 'ev'] },
  cmd:          { from: 'console', req: ['nodeId', 'id', 'name'], opt: ['args'] },
  cmdResult:    { from: 'agent',   req: ['id', 'ok'], opt: ['data', 'error'] },
  chat:         { from: 'either',  req: ['text'], opt: ['nodeId', 'from', 'ts'] },
  ping:         { from: 'either',  req: [], opt: ['ts'] },
  pong:         { from: 'server',  req: [], opt: ['ts'] },
  meta:         { from: 'console', req: ['nodeId'], opt: ['name', 'tags', 'note'] },
  audit:        { from: 'server',  req: ['entry'] },
  update:       { from: 'server',  req: ['version'], opt: ['url', 'notes', 'force'] },
  error:        { from: 'server',  req: ['message'], opt: ['code'] },
};

// Named video presets. 'ultra' is near-lossless JPEG with the highest frame rate; 'low' is for WAN/tethering.
// The agent maps the preset name to a JPEG quality (jpegQualityFor) and the console sends its fps.
export const QUALITY_PRESETS = {
  ultra: { label: 'ULTRA', fps: 25, jpeg: 95 },
  lan: { label: 'LAN', fps: 15, jpeg: 85 },
  wan: { label: 'WAN', fps: 6, jpeg: 55 },
  low: { label: 'LOW', fps: 3, jpeg: 35 },
};

// Accept a preset name, or a raw 20..95 number from older agents.
export function jpegQualityFor(quality, fallback = 70) {
  if (typeof quality === 'number' && Number.isFinite(quality)) return Math.max(20, Math.min(95, Math.round(quality)));
  const key = String(quality || '').toLowerCase();
  if (QUALITY_PRESETS[key]) return QUALITY_PRESETS[key].jpeg;
  const num = Number(quality);
  if (quality !== '' && quality != null && Number.isFinite(num)) return Math.max(20, Math.min(95, Math.round(num)));
  return fallback;
}

// Compare dotted versions ("0.10.1" > "0.9.9"). Returns -1, 0 or 1.
export function compareVersions(a, b) {
  const parse = (v) => String(v == null ? '' : v).replace(/^v/i, '').split(/[.+-]/).map((p) => parseInt(p, 10) || 0);
  const x = parse(a), y = parse(b);
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

export function validateMessage(raw) {
  let msg = raw;
  if (typeof raw === 'string') {
    try { msg = JSON.parse(raw); } catch { return { ok: false, error: 'invalid json' }; }
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return { ok: false, error: 'message must be an object' };
  const spec = MESSAGES[msg.t];
  if (!spec) return { ok: false, error: 'unknown message type: ' + String(msg.t) };
  for (const field of spec.req) {
    if (msg[field] === undefined || msg[field] === null) return { ok: false, error: msg.t + ': missing ' + field };
  }
  if (msg.t === 'hello' && msg.role !== 'agent' && msg.role !== 'console') {
    return { ok: false, error: 'hello: role must be agent or console' };
  }
  if (msg.t === 'claim') {
    const hasCode = msg.code !== undefined && msg.code !== null && msg.code !== '';
    const hasNode = typeof msg.nodeId === 'string' && msg.nodeId.length > 0;
    if (!hasCode && !hasNode) return { ok: false, error: 'claim: need a code or nodeId' };
    if (hasCode && !/^[A-Za-z0-9]{6}$/.test(String(msg.code))) {
      return { ok: false, error: 'claim: code must be 6 alphanumerics' };
    }
  }
  if (msg.t === 'hold' && typeof msg.on !== 'boolean') return { ok: false, error: 'hold: on must be a boolean' };
  if (msg.t === 'meta' && msg.tags !== undefined && (!Array.isArray(msg.tags) || msg.tags.some((t) => typeof t !== 'string'))) {
    return { ok: false, error: 'meta: tags must be an array of strings' };
  }
  return { ok: true, msg };
}

// Binary frame helpers ------------------------------------------------------
const HEADER_PREFIX = 2;

export function encodeFrame(header, payload) {
  const head = new TextEncoder().encode(JSON.stringify(header));
  if (head.length > 65535) throw new Error('frame header too large');
  const body = payload instanceof Uint8Array ? payload : new Uint8Array(payload || 0);
  const out = new Uint8Array(HEADER_PREFIX + head.length + body.length);
  out[0] = (head.length >> 8) & 0xff;
  out[1] = head.length & 0xff;
  out.set(head, HEADER_PREFIX);
  out.set(body, HEADER_PREFIX + head.length);
  return out;
}

export function decodeFrame(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.length < HEADER_PREFIX) return null;
  const headLen = (bytes[0] << 8) | bytes[1];
  if (bytes.length < HEADER_PREFIX + headLen) return null;
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(HEADER_PREFIX, HEADER_PREFIX + headLen)));
  const payload = bytes.subarray(HEADER_PREFIX + headLen);
  return { header, payload };
}

// Read only the JSON header of a binary frame without decoding its payload.
export function readFrameHeader(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.length < HEADER_PREFIX) return null;
  const headLen = (bytes[0] << 8) | bytes[1];
  if (bytes.length < HEADER_PREFIX + headLen) return null;
  try {
    return JSON.parse(new TextDecoder().decode(bytes.subarray(HEADER_PREFIX, HEADER_PREFIX + headLen)));
  } catch { return null; }
}

export function isFrame(buf) {
  if (!buf || buf.byteLength === undefined) return false;
  return buf.byteLength > 2;
}

// Liveness of an agent link: a connection is only "silent" when nothing has come back since it
// opened or since the last pong. Starting the clock at the newest connection stops a stale pong
// timestamp from closing every fresh reconnect before its first ping can be answered.
export function pongIsStale({ now = Date.now(), lastPong = 0, connectedAt = 0, graceMs = 30000 } = {}) {
  return now - Math.max(Number(lastPong) || 0, Number(connectedAt) || 0) > (Number(graceMs) || 0);
}

export function randomCode(rng = Math.random) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) out += alphabet[Math.floor(rng() * alphabet.length)];
  return out;
}
