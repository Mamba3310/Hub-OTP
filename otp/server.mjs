#!/usr/bin/env node
// OTP Grabber server: zero deps. Pool of Twilio/Telnyx numbers, inbound SMS webhooks, dashboard, long-poll API, push.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { Store } from './store.mjs';
import { normalizeInbound, normalizePhone, freshness, samePhone, DEFAULT_CODE_TTL_MS } from './otp.mjs';
import { maskPush, mergePushSettings, notifyPush, pushConfigured } from './push.mjs';
import { getProvider, providerStatus, providerIds } from './providers/index.mjs';
import { createTunnelController, webhookUrls } from './tunnel.mjs';
import { createPoller } from './poller.mjs';
import { buildBridgeScript, bridgeRecords, corsHeaders, gvNumber, gvStatus, GV_PROVIDER, syncGvPool } from './gvoice.mjs';

export const APP_NAME = 'OTP Grabber';
export const APP_VERSION = '0.3.0';
export const DEFAULT_PORT = 8791;

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PUBLIC_DIR = path.join(HERE, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

export function resolveStatic(root, urlPath) {
  let decoded;
  try { decoded = decodeURIComponent(urlPath.split('?')[0]); } catch { return null; }
  if (decoded.includes('\0')) return null;
  const clean = decoded.startsWith('/') ? decoded.slice(1) : decoded;
  const rel = clean === '' ? 'index.html' : clean;
  const abs = path.resolve(root, rel);
  const base = path.resolve(root);
  if (abs !== base && !abs.startsWith(base + path.sep)) return null;
  try {
    const st = fs.statSync(abs);
    if (st.isDirectory()) return resolveStatic(root, '/' + path.posix.join(rel, 'index.html'));
    if (!st.isFile()) return null;
    return abs;
  } catch { return null; }
}

export function isLoopback(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

export function tokenFromRequest(req, url) {
  const auth = String(req.headers.authorization || '');
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  const hdr = req.headers['x-otp-token'];
  if (hdr) return String(hdr);
  return url.searchParams.get('token') || '';
}

function safeEqual(a, b) {
  const A = Buffer.from(String(a));
  const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

// API auth: with OTP_API_TOKEN set, every /api call needs it; without it, only loopback clients are allowed.
export function isAuthorized(req, url, env) {
  const token = env.OTP_API_TOKEN || '';
  if (token) return safeEqual(tokenFromRequest(req, url), token);
  return isLoopback(req.socket && req.socket.remoteAddress);
}

export function readRawBody(req, limit = 262144) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function readJsonBody(req, limit = 262144) {
  const raw = await readRawBody(req, limit);
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { throw Object.assign(new Error('invalid JSON'), { status: 400 }); }
}

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(text);
}

export function parseEnvFile(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

export function providerBanner(env = {}) {
  return providerIds.map((pid) => {
    const st = providerStatus(env)[pid];
    return 'Provider:   ' + pid + ' — ' + (st.configured ? 'configured' : 'false — set ' + st.missing.join(', ') + ' in otp/.env');
  });
}

export function loadEnvFile(file) {
  try {
    const parsed = parseEnvFile(fs.readFileSync(file, 'utf8'));
    for (const [k, v] of Object.entries(parsed)) if (process.env[k] === undefined) process.env[k] = v;
    return Object.keys(parsed);
  } catch { return []; }
}

// Reads .env again whenever the file changes on disk, so edits apply without restarting.
export function liveEnvFile(file) {
  let stamp = null;
  let vars = {};
  return function read() {
    let st;
    try { st = fs.statSync(file); } catch { stamp = null; vars = {}; return {}; }
    const next = st.mtimeMs + ':' + st.size;
    if (next !== stamp) {
      stamp = next;
      try { vars = parseEnvFile(fs.readFileSync(file, 'utf8')); } catch { vars = {}; }
    }
    return vars;
  };
}

export function createServer({
  root = PUBLIC_DIR,
  dataFile = path.join(HERE, 'data', 'state.json'),
  env = {},
  fetchImpl = (...a) => globalThis.fetch(...a),
  now = () => Date.now(),
  tunnel = null,
  store = null,
  pollStart = false,
} = {}) {
  const getEnv = () => ({ ...process.env, ...(typeof env === 'function' ? env() : env) });
  const st = store || new Store(dataFile, { now });
  const ttlMs = st.ttlMs || DEFAULT_CODE_TTL_MS;
  const tunnelCtl = tunnel || createTunnelController({ port: DEFAULT_PORT, env: getEnv() });
  const sseClients = new Set();
  const gvRuntime = { lastAt: 0, lastCount: 0, added: 0, lastError: '' };
  const poller = createPoller({
    store: st, getEnv, fetchImpl, now,
    onInbound: (rec) => handleInbound(rec),
  });

  // A saved (or env) Google Voice number gets its own local pool card on boot.
  try { syncGvPool(st, gvNumber(st, getEnv())); } catch { /* pool already fine */ }

  const publicUrl = () => {
    const e = getEnv();
    const configured = st.getSettings().publicUrl || e.OTP_PUBLIC_URL || '';
    const fromTunnel = tunnelCtl.status().url || '';
    return String(configured || fromTunnel).replace(/\/+$/, '');
  };

  const serializeMessage = (m) => {
    const f = freshness(m, now(), ttlMs);
    return { ...m, expiresAt: Number(m.receivedAt) + ttlMs, state: f.state, msLeft: f.msLeft };
  };

  const serializeOtp = (m, label = '') => ({
    id: m.id, code: m.code, service: m.service || '', number: m.number || '', label,
    from: m.from || '', text: m.text || '', provider: m.provider || '',
    receivedAt: m.receivedAt, expiresAt: Number(m.receivedAt) + ttlMs,
    state: freshness(m, now(), ttlMs).state, msLeft: freshness(m, now(), ttlMs).msLeft,
  });

  const labelFor = (number) => {
    const rec = st.listNumbers().find((n) => samePhone(n.phoneNumber, number));
    return rec ? (rec.label || '') : '';
  };

  const numberView = (n) => {
    const otp = st.latestOtp(n.phoneNumber, { now: now() });
    const msgs = st.listMessages({ number: n.phoneNumber, q: '', limit: 500 });
    return {
      ...n,
      otp: otp ? serializeOtp(otp, n.label) : null,
      latest: msgs[0] ? serializeMessage(msgs[0]) : null,
      messageCount: msgs.length,
    };
  };

  const settingsView = () => {
    const s = st.getSettings();
    const e = getEnv();
    return {
      push: maskPush(s),
      pushActive: pushConfigured(s),
      publicUrl: publicUrl(),
      publicUrlSource: s.publicUrl ? 'settings' : (e.OTP_PUBLIC_URL ? 'env' : (tunnelCtl.status().url ? 'tunnel' : '')),
      webhookUrls: webhookUrls(publicUrl()),
      tunnel: tunnelCtl.status(),
      poll: poller.status(),
      gv: gvStatus({ store: st, env: e, runtime: gvRuntime, now: now() }),
    };
  };

  const gvView = () => gvStatus({ store: st, env: getEnv(), runtime: gvRuntime, now: now() });

  // Base URL the bridge should call (host it was fetched from, or the public URL when it is HTTPS).
  const bridgeBase = (req) => {
    const pub = publicUrl();
    if (pub && /^https:/i.test(pub)) return pub;
    const proto = String((req.headers['x-forwarded-proto'] || 'http').split(',')[0]).trim() || 'http';
    return proto + '://' + (req.headers['x-forwarded-host'] || req.headers.host || '127.0.0.1:' + DEFAULT_PORT);
  };

  const broadcast = (event, data) => {
    if (!sseClients.size) return;
    const frame = 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
    for (const res of [...sseClients]) {
      try { res.write(frame); } catch { sseClients.delete(res); }
    }
  };
  const offStore = st.onEvent((event, data) => broadcast(event, data));

  async function handleInbound(record) {
    const { message, duplicate } = st.recordMessage(record);
    if (duplicate) return { ok: true, duplicate: true, message: serializeMessage(message) };
    let push = [];
    if (message.code) {
      try {
        push = await notifyPush(st.getSettings(), message, {
          fetchImpl, publicUrl: publicUrl(), label: labelFor(message.number),
        });
      } catch { /* push must never break inbound */ }
    }
    return { ok: true, duplicate: false, message: serializeMessage(message), push };
  }

  const server = http.createServer(async (req, res) => {
    const method = req.method || 'GET';
    const url = new URL(req.url || '/', 'http://localhost');
    const envNow = getEnv();

    // ---- provider webhooks (signature-verified, no API token) ----
    if (url.pathname === '/webhooks/twilio' || url.pathname === '/webhooks/telnyx') {
      if (method !== 'POST') { res.writeHead(405, { 'content-type': 'text/plain', allow: 'POST' }); res.end('method not allowed'); return; }
      const isTwilio = url.pathname === '/webhooks/twilio';
      const provider = getProvider(isTwilio ? 'twilio' : 'telnyx');
      let raw = '';
      try { raw = await readRawBody(req); } catch (err) { sendJson(res, err.status || 400, { ok: false, error: err.message }); return; }
      const origin = publicUrl() || ((req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim() + '://' + (req.headers['x-forwarded-host'] || req.headers.host || '127.0.0.1'));
      if (isTwilio) {
        if (!envNow.TWILIO_AUTH_TOKEN) { sendJson(res, 503, { ok: false, error: 'TWILIO_AUTH_TOKEN missing — cannot verify webhook' }); return; }
        const params = Object.fromEntries(new URLSearchParams(raw));
        const signedUrl = origin + url.pathname + (url.search || '');
        const okSig = provider.verifySignature({ signature: String(req.headers['x-twilio-signature'] || ''), url: signedUrl, params, env: envNow });
        if (!okSig) { sendJson(res, 403, { ok: false, error: 'invalid Twilio signature' }); return; }
        const rec = provider.parseInbound(raw);
        if (!rec) { sendText(res, 400, 'missing Body', 'text/plain'); return; }
        await handleInbound(rec);
        sendText(res, 200, '<?xml version="1.0" encoding="UTF-8"?><Response></Response>', 'text/xml; charset=utf-8');
        return;
      }
      if (!envNow.TELNYX_PUBLIC_KEY) { sendJson(res, 503, { ok: false, error: 'TELNYX_PUBLIC_KEY missing — cannot verify webhook' }); return; }
      const okSig = provider.verifySignature({
        signature: String(req.headers['telnyx-signature-ed25519'] || ''),
        timestamp: String(req.headers['telnyx-timestamp'] || ''),
        rawBody: raw, env: envNow, now: now(),
      });
      if (!okSig) { sendJson(res, 403, { ok: false, error: 'invalid Telnyx signature' }); return; }
      const rec = provider.parseInbound(raw);
      if (!rec) { sendJson(res, 200, { ok: true, ignored: true }); return; }
      const out = await handleInbound(rec);
      sendJson(res, 200, { ok: true, duplicate: out.duplicate });
      return;
    }

    // ---- Google Voice bridge: CORS preflight from voice.google.com (no auth on preflight) ----
    if (url.pathname === '/api/gv/ingest' && method === 'OPTIONS') {
      res.writeHead(204, corsHeaders(req));
      res.end();
      return;
    }
    if (url.pathname === '/gv-bridge.user.js' && (method === 'GET' || method === 'HEAD')) {
      if (!isAuthorized(req, url, envNow)) {
        sendJson(res, 401, { ok: false, error: envNow.OTP_API_TOKEN ? 'missing or wrong API token' : 'bridge script is loopback-only without OTP_API_TOKEN' });
        return;
      }
      let tmpl = '';
      try { tmpl = fs.readFileSync(path.join(root, 'gv-bridge.tmpl.js'), 'utf8'); } catch {
        sendJson(res, 500, { ok: false, error: 'bridge template missing from public folder' });
        return;
      }
      const script = buildBridgeScript(tmpl, { baseUrl: bridgeBase(req), token: envNow.OTP_API_TOKEN || '' });
      res.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
        ...corsHeaders(req),
      });
      res.end(method === 'HEAD' ? undefined : script);
      return;
    }

    // ---- API ----
    if (url.pathname.startsWith('/api/')) {
      if (url.pathname === '/api/health' && method === 'GET') {
        sendJson(res, 200, {
          ok: true, name: APP_NAME, version: APP_VERSION,
          providers: providerStatus(envNow),
          numbers: st.listNumbers().length,
          tokenRequired: !!envNow.OTP_API_TOKEN,
        });
        return;
      }
      if (!isAuthorized(req, url, envNow)) {
        sendJson(res, 401, { ok: false, error: envNow.OTP_API_TOKEN ? 'missing or wrong API token' : 'API is loopback-only without OTP_API_TOKEN' });
        return;
      }

      // Server-sent events
      if (url.pathname === '/api/events') {
        if (method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        res.write('event: hello\ndata: ' + JSON.stringify({ ok: true, version: APP_VERSION }) + '\n\n');
        sseClients.add(res);
        const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 15000);
        if (typeof ping.unref === 'function') ping.unref();
        req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
        return;
      }

      const seg = url.pathname.split('/').filter(Boolean); // ['api', ...]
      let body = {};
      if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        try { body = await readJsonBody(req); } catch (err) { sendJson(res, err.status || 400, { ok: false, error: err.message }); return; }
      }

      // GET /api/numbers  |  POST /api/numbers (rent)
      if (url.pathname === '/api/numbers') {
        if (method === 'GET') {
          sendJson(res, 200, { ok: true, numbers: st.listNumbers().map(numberView), providers: providerStatus(envNow), now: now() });
          return;
        }
        if (method === 'POST') {
          const provider = getProvider(String(body.provider || ''));
          if (!provider) { sendJson(res, 400, { ok: false, error: 'provider must be twilio or telnyx' }); return; }
          if (!provider.configured(envNow)) {
            sendJson(res, 400, { ok: false, error: provider.name + ' is not configured — set ' + provider.missingEnv(envNow).join(', ') + ' in .env (picked up live — just save the file)' });
            return;
          }
          const phoneNumber = String(body.phoneNumber || '').trim();
          if (!phoneNumber) { sendJson(res, 400, { ok: false, error: 'pick a number first (phoneNumber required)' }); return; }
          if (st.listNumbers().some((n) => samePhone(n.phoneNumber, phoneNumber))) {
            sendJson(res, 409, { ok: false, error: 'that number is already in the pool' });
            return;
          }
          try {
            const urls = webhookUrls(publicUrl());
            const rented = await provider.rentNumber({
              phoneNumber, country: body.country || 'US', label: body.label || '',
              smsUrl: provider.id === 'twilio' ? urls.twilio : '', env: envNow, fetchImpl,
            });
            const entry = st.addNumber({
              id: provider.id + ':' + rented.phoneNumber,
              provider: provider.id,
              phoneNumber: rented.phoneNumber,
              friendlyName: rented.friendlyName || rented.phoneNumber,
              label: String(body.label || '').slice(0, 60),
              country: rented.country || String(body.country || 'US').toUpperCase(),
              areaCode: String(body.areaCode || '').replace(/\D/g, '').slice(0, 6),
              providerNumberId: rented.providerNumberId || '',
              orderId: rented.orderId || '',
            });
            poller.kick().catch(() => {});
            sendJson(res, 200, { ok: true, number: numberView(entry), warnings: rented.warnings || [] });
          } catch (err) {
            sendJson(res, 502, { ok: false, error: String(err && err.message || err) });
          }
          return;
        }
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }

      // POST /api/numbers/sync — import numbers already owned at Twilio/Telnyx into the pool
      if (url.pathname === '/api/numbers/sync') {
        if (method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
        const added = [];
        const existing = st.listNumbers();
        const errors = [];
        for (const pid of providerIds) {
          const provider = getProvider(pid);
          if (!provider.configured(envNow)) continue;
          let owned = [];
          try {
            owned = await provider.listOwned({ env: envNow, fetchImpl });
          } catch (err) {
            errors.push(pid + ': ' + String(err && err.message || err));
            continue;
          }
          for (const n of owned) {
            if (!n.phoneNumber) continue;
            if (existing.some((r) => samePhone(r.phoneNumber, n.phoneNumber))) continue;
            const entry = st.addNumber({
              id: pid + ':' + n.phoneNumber,
              provider: pid,
              phoneNumber: n.phoneNumber,
              friendlyName: n.friendlyName || n.phoneNumber,
              label: 'imported',
              country: n.country || 'US',
              areaCode: String(n.phoneNumber || '').replace(/D/g, '').slice(-10, -6),
              providerNumberId: n.providerNumberId || '',
              orderId: '',
            });
            existing.push(entry);
            added.push(numberView(entry));
          }
        }
        if (added.length) poller.kick().catch(() => {});
        sendJson(res, 200, { ok: true, added, numbers: st.listNumbers().map(numberView), errors, providers: providerStatus(envNow), now: now() });
        return;
      }

      // GET /api/numbers/search
      if (url.pathname === '/api/numbers/search') {
        if (method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
        const provider = getProvider(String(url.searchParams.get('provider') || ''));
        if (!provider) { sendJson(res, 400, { ok: false, error: 'provider must be twilio or telnyx' }); return; }
        if (!provider.configured(envNow)) {
          sendJson(res, 400, { ok: false, error: provider.name + ' is not configured — set ' + provider.missingEnv(envNow).join(', ') + ' in .env (picked up live — just save the file)' });
          return;
        }
        try {
          const available = await provider.searchNumbers({
            country: url.searchParams.get('country') || 'US',
            areaCode: url.searchParams.get('areaCode') || '',
            limit: Number(url.searchParams.get('limit') || 10),
            env: envNow, fetchImpl,
          });
          sendJson(res, 200, { ok: true, available });
        } catch (err) {
          sendJson(res, 502, { ok: false, error: String(err && err.message || err) });
        }
        return;
      }

      // /api/numbers/:id
      if (seg[1] === 'numbers' && seg[2] && seg.length === 3) {
        const rec = st.findNumber(decodeURIComponent(seg[2]));
        if (!rec) { sendJson(res, 404, { ok: false, error: 'number not in pool' }); return; }
        if (method === 'PATCH') {
          const updated = st.updateNumber(rec.id, { label: body.label });
          sendJson(res, 200, { ok: true, number: numberView(updated) });
          return;
        }
        if (method === 'DELETE') {
          if (rec.provider === GV_PROVIDER) {
            // Google Voice cards are local only — nothing to release at a provider.
            st.removeNumber(rec.id);
            if (st.getSettings().gvNumber && samePhone(st.getSettings().gvNumber, rec.phoneNumber)) st.setSettings({ gvNumber: '' });
            sendJson(res, 200, { ok: true, removed: rec.id, local: true });
            return;
          }
          const force = url.searchParams.get('force') === '1';
          if (!force) {
            const provider = getProvider(rec.provider);
            if (!provider) { sendJson(res, 400, { ok: false, error: 'unknown provider for this number; use ?force=1 to drop it locally' }); return; }
            if (!provider.configured(envNow)) {
              sendJson(res, 400, { ok: false, error: provider.name + ' is not configured — add its key to release it, or use ?force=1 to drop locally' });
              return;
            }
            try {
              await provider.releaseNumber({ providerNumberId: rec.providerNumberId, phoneNumber: rec.phoneNumber, env: envNow, fetchImpl });
            } catch (err) {
              sendJson(res, 502, { ok: false, error: String(err && err.message || err) });
              return;
            }
          }
          st.removeNumber(rec.id);
          sendJson(res, 200, { ok: true, removed: rec.id });
          return;
        }
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }

      // GET /api/inbox
      if (url.pathname === '/api/inbox') {
        if (method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
        const messages = st.listMessages({
          number: url.searchParams.get('number') || '',
          q: url.searchParams.get('q') || '',
          limit: Number(url.searchParams.get('limit') || 100),
        }).map(serializeMessage);
        sendJson(res, 200, { ok: true, messages, now: now() });
        return;
      }

      // GET /api/otp?number=&wait=20&after=<id>
      if (url.pathname === '/api/otp') {
        if (method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
        const number = url.searchParams.get('number') || '';
        const after = url.searchParams.get('after') || '';
        const waitRaw = url.searchParams.get('wait');
        const waitSec = Math.max(0, Math.min(25, waitRaw === null ? 0 : Number(waitRaw) || 0));
        const msg = await st.waitForOtp({ number, excludeId: after, waitMs: waitSec * 1000 });
        if (!msg) { sendJson(res, 200, { ok: true, otp: null, timedOut: waitSec > 0 }); return; }
        sendJson(res, 200, { ok: true, otp: serializeOtp(msg, labelFor(msg.number)) });
        return;
      }

      // POST /api/messages/:id/used
      if (seg[1] === 'messages' && seg[2] && seg[3] === 'used' && seg.length === 4) {
        if (method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
        const updated = st.markUsed(decodeURIComponent(seg[2]));
        if (!updated) { sendJson(res, 404, { ok: false, error: 'message not found' }); return; }
        sendJson(res, 200, { ok: true, message: serializeMessage(updated) });
        return;
      }

      // Settings
      if (url.pathname === '/api/settings') {
        if (method === 'GET') { sendJson(res, 200, { ok: true, settings: settingsView() }); return; }
        if (method === 'PUT') {
          const patch = {};
          if (body.push && typeof body.push === 'object') {
            patch.push = mergePushSettings(body.push, st.getSettings().push || {});
          }
          if (body.publicUrl !== undefined) {
            const u = String(body.publicUrl || '').trim();
            if (u && !/^https?:\/\/[^\s/]+/i.test(u)) { sendJson(res, 400, { ok: false, error: 'publicUrl must start with http:// or https://' }); return; }
            patch.publicUrl = u.replace(/\/+$/, '');
          }
          if (body.gvNumber !== undefined) {
            const raw = String(body.gvNumber || '').trim();
            const norm = raw ? normalizePhone(raw) : '';
            if (raw && norm.replace(/\D/g, '').length < 7) { sendJson(res, 400, { ok: false, error: 'Google Voice number must be a phone number like +1 415 555 0100' }); return; }
            patch.gvNumber = norm;
          }
          st.setSettings(patch);
          if (patch.gvNumber !== undefined) syncGvPool(st, patch.gvNumber);
          sendJson(res, 200, { ok: true, settings: settingsView() });
          return;
        }
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }

      // POST /api/test-push
      if (url.pathname === '/api/test-push') {
        if (method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
        if (!pushConfigured(st.getSettings()).length) { sendJson(res, 400, { ok: false, error: 'no push targets enabled yet' }); return; }
        const results = await notifyPush(st.getSettings(), {
          service: 'Test', code: '123456', number: '+15550000000', from: 'OTP Grabber',
          text: 'Test notification — push is wired up.', receivedAt: now(),
        }, { fetchImpl, publicUrl: publicUrl() });
        sendJson(res, 200, { ok: results.every((r) => r.ok), results });
        return;
      }

      // POST /api/sim/inbound — simulate an SMS without a provider (demo + tests)
      if (url.pathname === '/api/sim/inbound') {
        if (method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
        const pool = st.listNumbers();
        const number = String(body.number || (pool[0] && pool[0].phoneNumber) || '+15550000000');
        const from = String(body.from || 'Google');
        const code = /\d{4,8}/.test(String(body.text || '')) ? '' : String(Math.floor(100000 + Math.random() * 900000));
        const text = String(body.text || (from + ': G-' + code + ' is your verification code.'));
        const rec = normalizeInbound({
          from, to: number, text,
          messageId: 'sim-' + crypto.randomUUID(),
          receivedAt: now(),
        }, 'sim');
        const out = await handleInbound(rec);
        sendJson(res, 200, { ok: true, duplicate: out.duplicate, message: out.message, push: out.push || [] });
        return;
      }

      // Google Voice bridge: new SMS scraped from the signed-in voice.google.com tab
      if (url.pathname === '/api/gv/ingest') {
        if (method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }, corsHeaders(req)); return; }
        const number = gvNumber(st, envNow);
        const records = bridgeRecords(body, { now: now(), number });
        if (!records.length) { sendJson(res, 400, { ok: false, error: 'no message text in body' }, corsHeaders(req)); return; }
        let added = 0;
        let duplicates = 0;
        const results = [];
        for (const rec of records) {
          const out = await handleInbound(rec);
          if (out.duplicate) duplicates += 1; else added += 1;
          results.push({ id: rec.id, code: rec.code || null, duplicate: !!out.duplicate, message: out.message });
        }
        gvRuntime.lastAt = now();
        gvRuntime.lastCount = records.length;
        gvRuntime.added += added;
        gvRuntime.lastError = '';
        const gv = gvView();
        try { st.emit('gv', gv); } catch { /* status broadcast is best effort */ }
        sendJson(res, 200, { ok: true, added, duplicates, results, gv }, corsHeaders(req));
        return;
      }
      if (url.pathname === '/api/gv') {
        if (method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
        sendJson(res, 200, { ok: true, gv: gvView() });
        return;
      }

      // Poll mode: pull inbound SMS straight from the provider API (no tunnel needed)
      if (url.pathname === '/api/poll') {
        if (method === 'GET') { sendJson(res, 200, { ok: true, poll: poller.status() }); return; }
        if (method === 'POST') {
          const out = poller.setEnabled(body.enabled === undefined ? true : !!body.enabled);
          sendJson(res, 200, { ok: true, poll: out });
          return;
        }
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      if (url.pathname === '/api/poll/tick') {
        if (method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
        const out = await poller.tick();
        sendJson(res, 200, { ok: true, poll: out, settings: settingsView() });
        return;
      }

      // Tunnel control
      if (url.pathname === '/api/tunnel') {
        if (method === 'GET') {
          sendJson(res, 200, { ok: true, tunnel: tunnelCtl.status(), publicUrl: publicUrl(), webhookUrls: webhookUrls(publicUrl()) });
          return;
        }
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      if (url.pathname === '/api/tunnel/start' || url.pathname === '/api/tunnel/stop') {
        if (method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
        let out;
        if (url.pathname.endsWith('/start')) out = await tunnelCtl.start({ env: envNow });
        else out = tunnelCtl.stop();
        sendJson(res, 200, { ok: !!out.ok, tunnel: tunnelCtl.status(), publicUrl: publicUrl(), webhookUrls: webhookUrls(publicUrl()), error: out.error || '' });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'not found' });
      return;
    }

    // ---- static dashboard ----
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain', allow: 'GET, HEAD' });
      res.end('method not allowed');
      return;
    }
    const file = resolveStatic(root, url.pathname);
    if (!file) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    const ext = path.extname(file).toLowerCase();
    const headers = {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': ext === '.html' || ext === '.js' || ext === '.css' ? 'no-cache' : 'public, max-age=3600',
      'x-content-type-options': 'nosniff',
    };
    let content;
    try { content = fs.readFileSync(file); } catch {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    res.writeHead(200, { ...headers, 'content-length': content.length });
    res.end(method === 'HEAD' ? undefined : content);
  });

  server.on('close', () => {
    poller.stop();
    offStore();
    for (const r of sseClients) { try { r.end(); } catch { /* ignore */ } }
    sseClients.clear();
  });
  server.store = st;
  server.tunnel = tunnelCtl;
  server.poller = poller;
  if (pollStart) poller.start();
  return server;
}

export function listen(server, port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const onErr = (err) => { server.off('listening', onOk); reject(err); };
    const onOk = () => { server.off('error', onErr); resolve(server.address().port); };
    server.once('error', onErr);
    server.once('listening', onOk);
    server.listen(port, host);
  });
}

// Ask whatever is listening on the port whether it is an OTP Grabber, and which version.
export async function probeRunning(base, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(base + '/api/health', { signal: AbortSignal.timeout ? AbortSignal.timeout(1500) : undefined });
    if (!res || !res.ok) return null;
    const data = await res.json();
    if (!data || data.name !== APP_NAME) return null;
    return { ok: true, name: data.name, version: String(data.version || '') };
  } catch { return null; }
}

export function portInUseMessage(port, running, ownVersion = APP_VERSION) {
  if (!running) {
    return 'Port ' + port + ' is already in use by another program — close it, or run with a different port: set OTP_PORT=8792 in .env (or node server.mjs --port 8792).';
  }
  const lines = [APP_NAME + ' ' + running.version + ' is already running on port ' + port + ' — reusing it.'];
  if (running.version && running.version !== ownVersion) {
    lines.push('The running window is an older build than this folder (' + ownVersion + '). Close the old OTP Grabber window, then run START.cmd again to use ' + ownVersion + '.');
  }
  return lines.join('\n');
}

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { execFile(cmd[0], cmd[1], { stdio: 'ignore' }, () => {}); } catch { /* best effort */ }
}

async function main(argv) {
  let port = Number(process.env.OTP_PORT) || DEFAULT_PORT;
  let open = true;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port' && argv[i + 1]) port = Number(argv[++i]);
    else if (argv[i] === '--no-open') open = false;
  }
  if (!Number.isInteger(port) || port <= 0 || port > 65535) port = DEFAULT_PORT;
  const envFile = path.join(HERE, '.env');
  loadEnvFile(envFile);
  const readEnvFile = liveEnvFile(envFile);
  const getEnv = () => ({ ...process.env, ...readEnvFile() });
  const host = process.env.OTP_HOST || '127.0.0.1';
  const tunnel = createTunnelController({ port, env: getEnv() });
  const server = createServer({
    dataFile: process.env.OTP_DATA || path.join(HERE, 'data', 'state.json'),
    env: getEnv,
    tunnel,
    pollStart: true,
  });
  let bound = port;
  try { bound = await listen(server, port, host); }
  catch (err) {
    if (err.code === 'EADDRINUSE') {
      const running = await probeRunning('http://127.0.0.1:' + port);
      console.error(portInUseMessage(port, running));
      if (running) {
        const token = (getEnv().OTP_API_TOKEN || '').trim();
        if (open) openBrowser('http://127.0.0.1:' + port + '/' + (token ? '?token=' + encodeURIComponent(token) : ''));
        process.exitCode = 0;
      } else {
        process.exitCode = 1;
      }
      return;
    }
    throw err;
  }
  const base = 'http://127.0.0.1:' + bound;
  const envNow = { ...process.env };
  console.log(APP_NAME + ' ' + APP_VERSION);
  console.log('Dashboard:  ' + base + (envNow.OTP_API_TOKEN ? '/?token=<OTP_API_TOKEN>' : '/'));
  console.log('Long-poll:  ' + base + '/api/otp?number=+1XXXXXXXXXX&wait=20');
  const pollNow = server.poller.status();
  console.log('Pickup:     polling provider API every ' + (pollNow.intervalMs / 1000) + 's — ' + (pollNow.enabled ? 'on' : 'off') + ' (no tunnel needed)');
  console.log('Webhooks:   optional — ' + base + '/webhooks/twilio  ·  ' + base + '/webhooks/telnyx  (only with a public HTTPS URL)');
  console.log('GoogleVoice: add your number in Settings, then run the bridge on voice.google.com (no API key, no tunnel)');
  for (const line of providerBanner(envNow)) console.log(line);
  if (open) openBrowser(base + '/');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main(process.argv.slice(2)).catch((err) => { console.error(err); process.exitCode = 1; });
