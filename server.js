#!/usr/bin/env node
// Swift RMM server: static console + /ws signaling/relay + REST API. Zero dependencies.
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import dgram from 'node:dgram';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { handleUpgrade } from './server/ws.js';
import { Hub } from './server/hub.js';
import { APP_NAME, APP_VERSION, PROTOCOL_VERSION } from './shared/protocol.js';
import { buildWolPacket, normalizeMac } from './shared/net.js';
import { buildBundle, listFiles, sha256Hex, AGENT_SCOPE, FULL_SCOPE } from './shared/update.js';
import { resolveAuth, authRequired as authNeeded, addOperator, revokeOperator, sanitizeOperator, setOperatorLiveface, activeOperatorCount } from './shared/operators.js';
import { can, isRole } from './shared/roles.js';
import { livefaceCaps, livefaceGatePage, parseCookies, normalizeLivefaceAccess, LIVEFACE_GRANT_COOKIE, LIVEFACE_GRANT_TTL_MS, LIVEFACE_PREFIX } from './shared/liveface.js';
import { createGrantSecret, issueGrant, verifyGrant } from './shared/liveface-grant.js';
import { joinPage, batchScript, ps1Script, shScript, joinLink } from './shared/join.js';
import { workerSource, WORKER_ORIGIN } from './shared/worker.js';
import { isSingleBundle, runUpdate, restartArgs, searchDirs, createUpdateWatcher, fetchUpdateHub, createRemoteUpdater } from './shared/selfupdate.js';
import { spawnDetachedHidden, BACKGROUND_ENV } from './agent/silent.js';
import { createCampaignEngine } from './server/campaigns.js';
import { createLeadEngine, LEADS_DEFAULT_N, LEADS_MAX_N } from './server/leads.js';

// Public origin the console/agents should use in copied commands, honouring a reverse proxy.
// IPv4 addresses other machines on the same network can reach this hub at.
export function lanOrigins(port) {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a && a.family === 'IPv4' && !a.internal) out.push('http://' + a.address + ':' + port);
  }
  return out;
}

export function isLoopbackAddr(addr) {
  const a = String(addr || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

// Forwarded headers are trusted when --trust-proxy is set OR the request came from a local
// reverse proxy (Tailscale Serve/Funnel, Caddy and cloudflared all connect from 127.0.0.1).
export function requestOrigin(req, { publicUrl = '', trustProxy = false } = {}) {
  const socket = req.socket || {};
  const trusted = trustProxy || isLoopbackAddr(socket.remoteAddress);
  const forwardedProto = trusted && req.headers['x-forwarded-proto'] ? String(req.headers['x-forwarded-proto']).split(',')[0].trim() : null;
  const forwardedHost = trusted && req.headers['x-forwarded-host'] ? String(req.headers['x-forwarded-host']).split(',')[0].trim() : null;
  const fixed = publicUrl ? String(publicUrl).replace(/\/+$/, '') : '';
  // A trusted proxy forwarding its own hostname (a Cloudflare Worker route on a custom domain)
  // wins over --public-url, so join links match the address the request actually came in on.
  if (forwardedHost) {
    let fproto = forwardedProto || (socket.encrypted || fixed.startsWith('https://') ? 'https' : 'http');
    if (fproto === 'http' && /\.ts\.net(?::\d+)?$/i.test(forwardedHost)) fproto = 'https';
    return fproto + '://' + forwardedHost;
  }
  if (fixed) return fixed;
  let proto = forwardedProto || (socket.encrypted ? 'https' : 'http');
  const host = req.headers.host || 'localhost';
  // Tailscale Funnel/Serve hosts are HTTPS-only: never hand out an http://*.ts.net link.
  if (proto === 'http' && /\.ts\.net(?::\d+)?$/i.test(host)) proto = 'https';
  return proto + '://' + host;
}

// Picks the https://<host> a Tailscale Funnel/Serve config publishes for this hub port.
export function parseFunnelOrigin(statusJson, port = 8787) {
  let data = statusJson;
  if (typeof statusJson === 'string') { try { data = JSON.parse(statusJson); } catch { return ''; } }
  const web = data && data.Web;
  if (!web || typeof web !== 'object') return '';
  for (const [key, cfg] of Object.entries(web)) {
    if (!/:443$/.test(key)) continue;
    const host = String(key).replace(/:443$/, '');
    const handlers = (cfg && cfg.Handlers) || {};
    for (const h of Object.values(handlers)) {
      const proxy = String((h && h.Proxy) || '');
      if (new RegExp('^https?://(127\\.0\\.0\\.1|localhost|\\[::1\\]):' + port + '(?:/|$)').test(proxy)) return 'https://' + host;
    }
  }
  return '';
}

// Plain-text fallback for `tailscale funnel serve status` output that has no JSON form.
export function originFromStatusText(text) {
  const m = String(text || '').match(/https:\/\/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.ts\.net/i);
  return m ? m[0].toLowerCase() : '';
}

export function detectTailscaleOrigin(port = 8787, { run = null } = {}) {
  const exec = run || ((args) => execFileSync('tailscale', args, { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }));
  for (const args of [['funnel', 'status', '--json'], ['serve', 'status', '--json'], ['funnel', 'status'], ['serve', 'status']]) {
    try {
      const raw = exec(args);
      const origin = parseFunnelOrigin(raw, port) || originFromStatusText(raw);
      if (origin) return origin;
    } catch { /* tailscale missing or nothing served */ }
  }
  return '';
}

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.task': 'application/octet-stream',
  '.tflite': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

function serveStatic(res, baseDir, rel, prefix = '') {
  const safe = path.normalize(rel).replace(/^([.][.][\/\\])+/, '');
  // Single-file build: assets live in memory (globalThis.__SWIFT_RMM_EMBED__), no sibling folders needed.
  const embed = globalThis.__SWIFT_RMM_EMBED__;
  const key = prefix ? prefix + '/' + safe.replace(/\\/g, '/') : '';
  if (embed && key && Object.prototype.hasOwnProperty.call(embed, key)) {
    res.writeHead(200, { 'content-type': MIME[path.extname(safe)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(Buffer.from(embed[key], 'base64'));
    return;
  }
  const full = path.join(baseDir, safe);
  if (!full.startsWith(baseDir)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(full)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(data);
  });
}

function readJsonBody(req, limit = 8192) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { req.destroy(); resolve(null); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function suppliedToken(req, url) {
  const h = req.headers['x-swift-token'];
  return url.searchParams.get('token') || (Array.isArray(h) ? h[0] : h) || '';
}

export function loadState(file) {
  if (!file) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

export function saveState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state, null, 2));
    return true;
  } catch { return false; }
}

export function defaultWake(mac, packet, { broadcast = '255.255.255.255', port = 9 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', (e) => { try { sock.close(); } catch { /* ignore */ } reject(e); });
    sock.bind(() => {
      try {
        sock.setBroadcast(true);
        sock.send(packet, port, broadcast, (err) => {
          try { sock.close(); } catch { /* ignore */ }
          if (err) reject(err); else resolve();
        });
      } catch (e) { try { sock.close(); } catch { /* ignore */ } reject(e); }
    });
  });
}

export function createServer(options = {}) {
  const {
    token = '', sendWake = defaultWake, dataFile = null,
    publicUrl = '', trustProxy = false, serverRoot = ROOT, onShutdown = null,
    hubUpdateDir = '', onHubUpdateReady = null,
    heartbeatMs = Number(process.env.SWIFT_RMM_HEARTBEAT_MS) || 30000,
    livefaceDir = path.join(ROOT, 'liveface', 'public'),
    livefaceSecret = createGrantSecret(), obsActionImpl = null,
    campaignFile = null, campaignFetch = undefined, campaignLatencyMs = 0,
    leadgenDir = '', leadgenPython = '', leadgenTimeoutMs = undefined,
  } = options;
  const hub = options.hub || new Hub({ serverVersion: APP_VERSION });
  const campaigns = createCampaignEngine({
    file: campaignFile || (dataFile ? path.join(path.dirname(dataFile), 'campaigns.json') : ''),
    fetchImpl: campaignFetch || globalThis.fetch,
    sandboxLatencyMs: campaignLatencyMs,
  });
  const leads = createLeadEngine({
    dir: leadgenDir || process.env.SWIFT_LEADS_DIR || path.join(ROOT, '..', 'leadgen-geo'),
    python: leadgenPython || process.env.SWIFT_LEADS_PYTHON || '',
    timeoutMs: leadgenTimeoutMs,
  });
  const bundleCache = new Map();
  const getBundle = (scope) => {
    if (!bundleCache.has(scope)) {
      bundleCache.set(scope, buildBundle(serverRoot, { version: APP_VERSION, scopes: scope === 'full' ? FULL_SCOPE : AGENT_SCOPE }));
    }
    return bundleCache.get(scope);
  };
  if (dataFile) {
    hub.onChange = () => saveState(dataFile, hub.toState());
    hub.onChange(hub);
  }
  // Auth can come from the server --token (owner/admin), an operator access token,
  // or open mode when neither is configured.
  const authFor = (req, url) => resolveAuth({ token: suppliedToken(req, url), masterToken: token, operators: hub.operators });
  const isAuthRequired = () => authNeeded({ masterToken: token, operators: hub.operators });
  const touchOperator = (auth) => {
    if (!auth || auth.kind !== 'operator' || !auth.id) return;
    const op = hub.operators.find((o) => o.id === auth.id);
    if (!op) return;
    const now = Date.now();
    const stale = !op.lastUsedAt || now - op.lastUsedAt > 60000;
    op.lastUsedAt = now;
    if (stale) hub.onChange(hub);
  };
  const forbid = (res) => json(res, 403, { ok: false, error: 'insufficient access for this action', code: 'forbidden' });

  // LiveFace is served under /liveface/ and shares the Hub's operator tokens: a token in the
  // link is exchanged for a signed, HttpOnly session grant (fat cookie) re-checked against the
  // live operator list on every request, and OBS control follows the role capability.
  const lfEmbed = () => globalThis.__SWIFT_RMM_EMBED__ || null;
  const livefacePresent = () => {
    const embed = lfEmbed();
    if (embed && embed['liveface/public/index.html']) return true;
    return fs.existsSync(path.join(livefaceDir, 'index.html'));
  };
  const livefaceVersion = () => {
    try {
      const embed = lfEmbed();
      if (embed && embed['liveface/package.json']) return JSON.parse(Buffer.from(embed['liveface/package.json'], 'base64').toString('utf8')).version || '';
    } catch { /* fall through to disk */ }
    try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'liveface', 'package.json'), 'utf8')).version || ''; } catch { return ''; }
  };
  let livefaceObsMod = null;
  let livefaceObsLoaded = false;
  const loadLivefaceObs = async () => {
    if (livefaceObsLoaded) return livefaceObsMod;
    livefaceObsLoaded = true;
    try {
      const bundled = globalThis.__SWIFT_RMM_MODULE__;
      livefaceObsMod = bundled ? bundled('liveface/obs.mjs') : await import('./liveface/obs.mjs');
    } catch { livefaceObsMod = null; }
    return livefaceObsMod;
  };
  // Live presence of open LiveFace pages (in memory, heartbeat every few seconds, 30 s TTL).
  const LIVEFACE_PRESENCE_TTL_MS = 90000;
  const livefacePresence = new Map();
  const lfPresenceKey = (auth) => auth.kind === 'operator' && auth.id ? 'op:' + auth.id : auth.kind === 'master' ? 'master' : 'open';
  const lfPresenceList = (now = Date.now()) => {
    for (const [k, e] of livefacePresence) if (now - e.lastSeen > LIVEFACE_PRESENCE_TTL_MS) livefacePresence.delete(k);
    return [...livefacePresence.values()].map((e) => ({ ...e })).sort((a, b) => a.since - b.since);
  };
  const lfBroadcastPresence = () => {
    try { hub.broadcastToConsoles({ t: 'liveface', presence: lfPresenceList() }, null); } catch { /* ignore */ }
  };
  hub.livefacePresence = () => lfPresenceList();
  const lfText = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
  const lfGrantRead = (raw) => verifyGrant(livefaceSecret, raw, { operators: hub.operators, hasMaster: Boolean(token), now: Date.now() });
  const lfSetCookie = (req, res, grant) => {
    const secure = requestOrigin(req, { publicUrl, trustProxy }).startsWith('https://');
    const maxAge = Math.floor(LIVEFACE_GRANT_TTL_MS / 1000);
    res.setHeader('set-cookie', LIVEFACE_GRANT_COOKIE + '=' + encodeURIComponent(grant) + '; Path=' + LIVEFACE_PREFIX + '; HttpOnly; SameSite=Lax; Max-Age=' + maxAge + (secure ? '; Secure' : ''));
  };
  const lfAuth = (req, url) => {
    const presented = suppliedToken(req, url);
    const qGrant = url.searchParams.get('grant') || '';
    const fromQuery = url.searchParams.has('token') || url.searchParams.has('grant');
    if (presented) {
      const a = authFor(req, url);
      if (a.ok) return { auth: a, fromQuery, mint: true, bad: false };
      const g = lfGrantRead(presented);
      if (g) return { auth: g, fromQuery, mint: true, bad: false };
      return { auth: null, fromQuery, mint: false, bad: true };
    }
    if (qGrant) {
      const g = lfGrantRead(qGrant);
      if (g) return { auth: g, fromQuery: true, mint: true, bad: false };
      return { auth: null, fromQuery: true, mint: false, bad: true };
    }
    const rawCookie = parseCookies(req.headers.cookie)[LIVEFACE_GRANT_COOKIE];
    if (rawCookie) {
      const g = lfGrantRead(rawCookie);
      if (g) return { auth: g, fromQuery: false, mint: false };
      return { auth: null, fromQuery: false, mint: false, stale: true };
    }
    if (!isAuthRequired()) {
      return { auth: { ok: true, kind: 'open', role: 'admin', name: 'owner', master: true, id: null, open: true }, fromQuery: false, mint: false };
    }
    return { auth: null, fromQuery: false, mint: false };
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;

    if (pathname === '/api/health') {
      const bind = server.address();
      const bindAddr = bind && typeof bind === 'object' ? bind.address : '';
      const loopbackOnly = bindAddr === '127.0.0.1' || bindAddr === '::1';
      const body = {
        ok: true, app: APP_NAME, version: APP_VERSION, protocol: PROTOCOL_VERSION,
        publicUrl: requestOrigin(req, { publicUrl, trustProxy }),
        lanUrls: loopbackOnly ? [] : lanOrigins((req.socket && req.socket.localPort) || 8787),
        liveface: livefacePresent(),
        leads: leads.available(),
      };
      const auth = authFor(req, url);
      if (!auth.ok) {
        json(res, 200, { ...body, auth: 'required' });
        return;
      }
      touchOperator(auth);
      const nodes = [...hub.nodes.values()].map((n) => ({ id: n.id, name: n.name, online: n.online, claimed: n.claimed }));
      json(res, 200, { ...body, auth: isAuthRequired() ? 'ok' : 'none', role: auth.role, operator: auth.name, nodes });
      return;
    }

    // LiveFace stage embedded in the Hub, gated by the same operator tokens and roles.
    if (pathname === LIVEFACE_PREFIX || pathname.startsWith(LIVEFACE_PREFIX + '/')) {
      if (pathname === LIVEFACE_PREFIX) {
        res.writeHead(302, { location: LIVEFACE_PREFIX + '/' + url.search, 'cache-control': 'no-store' });
        res.end();
        return;
      }
      if (pathname === LIVEFACE_PREFIX + '/api/health') {
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }); res.end('method not allowed'); return; }
        const body = { ok: true, name: 'LiveFace', version: livefaceVersion(), hub: APP_VERSION, auth: isAuthRequired() ? 'required' : 'none' };
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(req.method === 'HEAD' ? undefined : JSON.stringify(body));
        return;
      }
      const isApi = pathname.startsWith(LIVEFACE_PREFIX + '/api/');
      const rel = pathname.slice(LIVEFACE_PREFIX.length + 1);
      const wantsHtml = (req.method === 'GET' || req.method === 'HEAD') && (rel === '' || rel === 'index.html');
      const lf = lfAuth(req, url);
      if (!lf.auth) {
        if (isApi) { json(res, 401, { ok: false, error: 'unauthorized', code: 'unauthorized' }); return; }
        if (wantsHtml) {
          const msg = lf.bad ? 'That access token was rejected. Paste a valid Hub token.'
            : lf.stale ? 'Your LiveFace session expired. Paste your Hub token to continue.'
            : 'This Hub needs an access token to open LiveFace.';
          const html = livefaceGatePage({ error: msg });
          res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end(req.method === 'HEAD' ? undefined : html);
          return;
        }
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('unauthorized');
        return;
      }
      touchOperator(lf.auth);
      if (lf.fromQuery) {
        // Exchange the link token for an HttpOnly grant cookie, then clean the address bar.
        lfSetCookie(req, res, issueGrant(livefaceSecret, lf.auth));
        const clean = new URL(url.toString());
        clean.searchParams.delete('token');
        clean.searchParams.delete('grant');
        res.writeHead(302, { location: clean.pathname + clean.search, 'cache-control': 'no-store' });
        res.end();
        return;
      }
      const lfCaps = livefaceCaps(lf.auth.role, lf.auth.liveface);
      const lfStageOff = !lfCaps.view;
      if (isApi) {
        if (pathname === LIVEFACE_PREFIX + '/api/session') {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end('method not allowed'); return; }
          const grant = issueGrant(livefaceSecret, lf.auth);
          if (lf.auth.kind === 'operator') lfSetCookie(req, res, grant);
          json(res, 200, {
            ok: true, name: lf.auth.name, role: lf.auth.role, kind: lf.auth.kind,
            caps: lfCaps, grant, hub: APP_VERSION, version: livefaceVersion(),
            livefaceAccess: lf.auth.liveface || null,
          });
          return;
        }
        if (pathname === LIVEFACE_PREFIX + '/api/logout' && req.method === 'POST') {
          res.setHeader('set-cookie', LIVEFACE_GRANT_COOKIE + '=; Path=' + LIVEFACE_PREFIX + '; HttpOnly; SameSite=Lax; Max-Age=0');
          json(res, 200, { ok: true });
          return;
        }
        if (lfStageOff) {
          json(res, 403, { ok: false, error: 'LiveFace stage access is turned off for this token', code: 'stage_off' });
          return;
        }
        if (pathname === LIVEFACE_PREFIX + '/api/presence') {
          if (req.method === 'GET') { json(res, 200, { ok: true, presence: lfPresenceList() }); return; }
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'GET, POST' }); res.end('method not allowed'); return; }
          const body = await readJsonBody(req);
          if (!body) { json(res, 400, { ok: false, error: 'invalid json' }); return; }
          const key = lfPresenceKey(lf.auth);
          if (body.active === false) {
            if (livefacePresence.delete(key)) lfBroadcastPresence();
            json(res, 200, { ok: true, presence: lfPresenceList() });
            return;
          }
          const now = Date.now();
          const prev = livefacePresence.get(key);
          const stage = Boolean(body.stage);
          const entry = {
            key, name: lf.auth.name, role: lf.auth.role, kind: lf.auth.kind,
            stage, cameraOn: Boolean(body.cameraOn),
            face: lfText(body.face, 40), faces: Math.max(1, Math.min(2, Math.round(Number(body.faces) || 1))),
            since: prev ? prev.since : now, lastSeen: now,
          };
          livefacePresence.set(key, entry);
          if (!prev) {
            hub.recordAudit('liveface.stage', null, lf.auth.name + ' opened LiveFace' + (stage ? ' clean stage' : ''), { by: lf.auth.name });
          }
          lfBroadcastPresence();
          json(res, 200, { ok: true, presence: lfPresenceList() });
          return;
        }
        const obsMod = await loadLivefaceObs();
        if (!obsMod) { json(res, 503, { ok: false, error: 'LiveFace OBS support is not installed beside the hub' }); return; }
        if (pathname === LIVEFACE_PREFIX + '/api/obs') {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end('method not allowed'); return; }
          if (!lfCaps.control) { forbid(res); return; }
          const body = await readJsonBody(req);
          if (!body) { json(res, 400, { ok: false, error: 'invalid json' }); return; }
          if (body.host !== undefined && body.host !== '' && !obsMod.loopbackHost(body.host)) {
            json(res, 200, { ok: false, error: 'OBS host must be local (127.0.0.1 or localhost)' });
            return;
          }
          const origin = requestOrigin(req, { publicUrl, trustProxy });
          const stageUrl = origin + LIVEFACE_PREFIX + '/?stage=1&grant=' + encodeURIComponent(issueGrant(livefaceSecret, lf.auth));
          const actionName = String(body.action || 'status');
          let out;
          try {
            const act = obsActionImpl || obsMod.obsAction;
            out = await act(actionName, {
              host: body.host, port: body.port, password: body.password,
              url: body.url, stageUrl, allowedOrigins: [origin],
            });
          } catch (err) {
            out = { ok: false, error: String(err && err.message || err) };
          }
          hub.recordAudit('liveface.obs', null, 'LiveFace OBS ' + actionName + (out && out.ok ? '' : ' failed'), { by: lf.auth.name });
          json(res, 200, out);
          return;
        }
        if (pathname === LIVEFACE_PREFIX + '/api/obs/preset') {
          if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }); res.end('method not allowed'); return; }
          const origin = requestOrigin(req, { publicUrl, trustProxy });
          const fallback = origin + LIVEFACE_PREFIX + '/?stage=1&grant=' + encodeURIComponent(issueGrant(livefaceSecret, lf.auth));
          const preset = obsMod.obsScenePreset({ url: url.searchParams.get('url') || fallback, allowedOrigins: [origin] });
          const text = JSON.stringify(preset, null, 2);
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
            'content-disposition': 'attachment; filename="LiveFace-scene.json"',
          });
          res.end(req.method === 'HEAD' ? undefined : text);
          return;
        }
        json(res, 404, { ok: false, error: 'unknown endpoint' });
        return;
      }
      if (lfStageOff) {
        const html = livefaceGatePage({ error: 'LiveFace stage access is turned off for this access token.', stageOff: true });
        res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(req.method === 'HEAD' ? undefined : html);
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }); res.end('method not allowed'); return; }
      if (!livefacePresent()) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('LiveFace is not installed beside the hub'); return; }
      serveStatic(res, livefaceDir, rel || 'index.html', 'liveface/public');
      return;
    }
    if (pathname.startsWith('/api/')) {
      const auth = authFor(req, url);
      if (!auth.ok) { json(res, 401, { ok: false, error: 'unauthorized', code: 'unauthorized' }); return; }
      touchOperator(auth);
      if (pathname === '/api/operators' && req.method === 'GET') {
        if (!can(auth.role, 'admin')) { forbid(res); return; }
        json(res, 200, {
          ok: true, authRequired: isAuthRequired(), autoPair: hub.autoPair,
          operators: hub.operators.map(sanitizeOperator),
        });
        return;
      }
      if (pathname === '/api/autopair' && req.method === 'POST') {
        if (!can(auth.role, 'admin')) { forbid(res); return; }
        const body = await readJsonBody(req);
        if (!body || typeof body.on !== 'boolean') { json(res, 400, { ok: false, error: 'on (boolean) is required' }); return; }
        hub.setAutoPair(body.on, { by: auth.name });
        json(res, 200, { ok: true, autoPair: hub.autoPair });
        return;
      }
      if (pathname === '/api/operators' && req.method === 'POST') {
        if (!can(auth.role, 'admin')) { forbid(res); return; }
        const body = await readJsonBody(req);
        if (!body) { json(res, 400, { ok: false, error: 'invalid json' }); return; }
        const name = String(body.name == null ? '' : body.name).trim().slice(0, 48);
        const role = String(body.role || '').trim().toLowerCase();
        if (!name) { json(res, 400, { ok: false, error: 'name is required' }); return; }
        if (!isRole(role)) { json(res, 400, { ok: false, error: 'role must be viewer, operator or admin' }); return; }
        const now = Date.now();
        let list = hub.operators;
        let bootstrap = null;
        // First token on an open server also mints the admin's own token so the gate can close safely.
        if (!isAuthRequired()) {
          const boot = addOperator(list, { name: 'Owner', role: 'admin', now, by: 'setup' });
          list = boot.list;
          bootstrap = { operator: sanitizeOperator(boot.operator), token: boot.token };
        }
        const made = addOperator(list, { name, role, liveface: body.liveface, now, by: auth.name });
        hub.operators = made.list;
        hub.recordAudit('operator.create', null, 'access created for ' + made.operator.name + ' (' + made.operator.role + ')' + (bootstrap ? '; token gate enabled' : ''), { by: auth.name });
        hub.onChange(hub);
        json(res, 201, { ok: true, operator: sanitizeOperator(made.operator), token: made.token, bootstrap });
        // The gate just closed: drop consoles that were connected anonymously. The creator's
        // console reconnects with the bootstrap token saved from this response.
        if (bootstrap) setTimeout(() => hub.closeOpenConsoles(), 150).unref();
        return;
      }
      if (pathname === '/api/operators/liveface' && req.method === 'POST') {
        if (!can(auth.role, 'admin')) { forbid(res); return; }
        const body = await readJsonBody(req);
        if (!body || typeof body.id !== 'string') { json(res, 400, { ok: false, error: 'id is required' }); return; }
        let access;
        if (body.liveface !== undefined) access = body.liveface;
        else if (body.stage !== undefined || body.obs !== undefined) access = { stage: body.stage, obs: body.obs };
        else { json(res, 400, { ok: false, error: 'stage or obs boolean is required' }); return; }
        access = normalizeLivefaceAccess(access);
        if (body.liveface !== null && !access) { json(res, 400, { ok: false, error: 'stage or obs boolean is required' }); return; }
        const out = setOperatorLiveface(hub.operators, body.id, access, { by: auth.name });
        if (out.error) { json(res, out.error === 'operator is revoked' ? 409 : 404, { ok: false, error: out.error }); return; }
        hub.operators = out.list;
        const caps = livefaceCaps(out.operator.role, out.operator.liveface);
        hub.recordAudit('operator.liveface', null, 'LiveFace access for ' + out.operator.name + ': stage ' + (caps.view ? 'on' : 'off') + ', OBS ' + (caps.control ? 'on' : 'off'), { by: auth.name });
        hub.onChange(hub);
        json(res, 200, { ok: true, operator: sanitizeOperator(out.operator), caps });
        return;
      }
      if (pathname === '/api/operators/revoke' && req.method === 'POST') {
        if (!can(auth.role, 'admin')) { forbid(res); return; }
        const body = await readJsonBody(req);
        if (!body || typeof body.id !== 'string') { json(res, 400, { ok: false, error: 'id is required' }); return; }
        const out = revokeOperator(hub.operators, body.id, { now: Date.now(), by: auth.name });
        if (!out.revoked) { json(res, 404, { ok: false, error: 'no active operator with that id' }); return; }
        // Without a master --token, revoking the last admin would lock everyone out for good.
        const adminsLeft = out.list.filter((o) => !o.revokedAt && o.role === 'admin').length;
        if (!token && adminsLeft === 0) {
          json(res, 409, { ok: false, error: 'this is the last admin token and the server has no --token — create another admin first', code: 'last_admin' });
          return;
        }
        hub.operators = out.list;
        hub.recordAudit('operator.revoke', null, 'access revoked for ' + out.revoked.name + ' (' + out.revoked.role + ')', { by: auth.name });
        hub.onChange(hub);
        // Cut off any console already connected with that token, not just future requests.
        hub.dropOperator(out.revoked.id);
        json(res, 200, { ok: true, operator: sanitizeOperator(out.revoked) });
        return;
      }
      if (pathname === '/api/shutdown' && req.method === 'POST') {
        // A newer hub (or --update) asks the running one to let go of the port.
        if (!can(auth.role, 'admin')) { forbid(res); return; }
        json(res, 200, { ok: true, shuttingDown: true, version: APP_VERSION });
        setTimeout(() => {
          try { server.close(); } catch { /* ignore */ }
          for (const c of liveConns) { try { c.close(); } catch { /* ignore */ } }
          if (typeof onShutdown === 'function') { onShutdown(); return; }
          setTimeout(() => process.exit(0), 150);
        }, 50);
        return;
      }
      if (pathname === '/api/audit') {
        json(res, 200, { ok: true, entries: hub.recentAudit(url.searchParams.get('limit') || 100) });
        return;
      }
      if (pathname === '/api/hold') {
        // Held agents poll this while disconnected: held:false tells them to reconnect.
        const nodeId = String(url.searchParams.get('node') || '');
        if (!nodeId) { json(res, 400, { ok: false, error: 'node is required' }); return; }
        json(res, 200, { ok: true, nodeId, held: hub.isHeld(nodeId) });
        return;
      }
      if (pathname === '/api/update/manifest') {
        const scope = url.searchParams.get('scope') === 'full' ? 'full' : 'agent';
        if (scope === 'full' && !can(auth.role, 'admin')) { forbid(res); return; }
        const bundle = getBundle(scope);
        json(res, 200, {
          ok: true, version: bundle.version, scope: bundle.scope, createdAt: bundle.createdAt,
          files: bundle.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })),
        });
        return;
      }
      if (pathname === '/api/update/bundle') {
        const scope = url.searchParams.get('scope') === 'full' ? 'full' : 'agent';
        if (scope === 'full' && !can(auth.role, 'admin')) { forbid(res); return; }
        const body = Buffer.from(JSON.stringify(getBundle(scope)));
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store' });
        res.end(body);
        return;
      }
      if (pathname === '/api/update/hub') {
        if (!can(auth.role, 'admin')) { forbid(res); return; }
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          if (!body) { json(res, 400, { ok: false, error: 'invalid json' }); return; }
          if (typeof body.url === 'string') {
            const u = body.url.trim();
            if (u && !/^https?:\/\//i.test(u)) { json(res, 400, { ok: false, error: 'update URL must start with http:// or https://' }); return; }
            hub.setHubUpdateUrl(u);
            hub.recordAudit('hub.update.url', null, u ? 'hub auto-update URL set' : 'hub auto-update URL cleared', { by: auth.name });
            hub.onChange(hub);
          }
        }
        const target = String(url.searchParams.get('url') || hub.hubUpdateUrl || '').trim();
        if (!/^https?:\/\//i.test(target)) {
          json(res, 200, { ok: true, current: APP_VERSION, url: target, latest: '', newer: false, error: target ? 'update URL must start with http:// or https://' : '' });
          return;
        }
        let check;
        try {
          check = await fetchUpdateHub({ url: target, current: APP_VERSION, dir: hubUpdateDir });
        } catch (e) {
          check = { status: 'error', error: (e && e.message) || String(e) };
        }
        const out = {
          ok: check.status !== 'error' && check.status !== 'invalid',
          current: APP_VERSION, url: target,
          latest: check.version || '', newer: check.status === 'newer',
          error: check.error || '',
        };
        json(res, 200, out);
        if (out.newer && typeof onHubUpdateReady === 'function') setTimeout(onHubUpdateReady, 120).unref?.();
        return;
      }
      if (pathname === '/api/wake') {
        if (!can(auth.role, 'control')) { forbid(res); return; }
        if (req.method !== 'POST') { json(res, 405, { ok: false, error: 'POST only' }); return; }
        const body = await readJsonBody(req);
        if (!body) { json(res, 400, { ok: false, error: 'invalid json' }); return; }
        const node = body.nodeId ? hub.nodes.get(body.nodeId) : null;
        const mac = normalizeMac(body.mac || (node && node.mac));
        if (!mac) { json(res, 400, { ok: false, error: 'no MAC address for this node (agent must be online once with a NIC)' }); return; }
        const packet = buildWolPacket(mac);
        try {
          await sendWake(mac, packet, { broadcast: typeof body.broadcast === 'string' ? body.broadcast : undefined });
        } catch (e) {
          json(res, 502, { ok: false, error: 'wake send failed: ' + (e && e.message || e) });
          return;
        }
        hub.recordAudit('wake', node, 'Wake-on-LAN sent to ' + mac + (node ? '' : ' (manual MAC)'));
        json(res, 200, { ok: true, mac });
        return;
      }
      if (pathname === '/api/campaigns') {
        if (req.method === 'GET') {
          json(res, 200, { ok: true, campaigns: campaigns.list() });
          return;
        }
        if (req.method === 'POST') {
          if (!can(auth.role, 'cmd')) { forbid(res); return; }
          const body = await readJsonBody(req, 4 * 1024 * 1024);
          if (!body) { json(res, 400, { ok: false, error: 'invalid json' }); return; }
          const out = campaigns.save(body);
          if (!out.ok) { json(res, 409, out); return; }
          hub.recordAudit('campaign.save', null, 'Campaign saved: ' + (out.campaign.name || 'untitled') + ' (' + out.campaign.recipients.length + ' recipients)', { by: auth.name });
          json(res, out.created ? 201 : 200, out);
          return;
        }
        json(res, 405, { ok: false, error: 'GET or POST only' });
        return;
      }
      if (pathname === '/api/campaigns/suppression') {
        if (req.method === 'GET') {
          json(res, 200, { ok: true, suppressed: campaigns.suppression(), count: campaigns.suppressed.length });
          return;
        }
        if (req.method === 'POST') {
          if (!can(auth.role, 'cmd')) { forbid(res); return; }
          const body = await readJsonBody(req, 512 * 1024);
          if (!body) { json(res, 400, { ok: false, error: 'invalid json' }); return; }
          if (typeof body.email === 'string' && body.email) {
            const one = campaigns.suppress(body.email, body.reason || 'manual');
            if (!one.ok) { json(res, 400, one); return; }
            hub.recordAudit('campaign.suppress', null, 'Suppressed ' + one.email, { by: auth.name });
            json(res, 200, { ok: true, ...one, suppressed: campaigns.suppression() });
            return;
          }
          const list = Array.isArray(body.emails) ? body.emails : String(body.emails || body.text || '');
          if (body.remove) {
            const removed = campaigns.unsuppress(String(body.remove));
            json(res, 200, { ok: true, removed: removed.removed, count: removed.count, suppressed: campaigns.suppression() });
            return;
          }
          const rep = campaigns.replaceSuppression(list);
          hub.recordAudit('campaign.suppress', null, 'Suppression list set: ' + rep.count + ' addresses', { by: auth.name });
          json(res, 200, { ok: true, ...rep, suppressed: campaigns.suppression() });
          return;
        }
        json(res, 405, { ok: false, error: 'GET or POST only' });
        return;
      }
      const cmsRoute = pathname.match(/^\/api\/campaigns\/([A-Za-z0-9_-]+)(?:\/(start|pause|resume|retry|cancel|delete))?$/);
      if (cmsRoute) {
        const id = cmsRoute[1];
        const action = cmsRoute[2] || '';
        if (!action && req.method === 'GET') {
          const c = campaigns.get(id);
          if (!c) { json(res, 404, { ok: false, error: 'campaign not found' }); return; }
          json(res, 200, { ok: true, campaign: c });
          return;
        }
        const isDelete = req.method === 'DELETE' || (action === 'delete' && req.method === 'POST');
        if (isDelete) {
          if (!can(auth.role, 'cmd')) { forbid(res); return; }
          const out = campaigns.remove(id);
          if (!out.ok) { json(res, out.code === 'not_found' ? 404 : 409, out); return; }
          hub.recordAudit('campaign.delete', null, 'Campaign deleted', { by: auth.name });
          json(res, 200, out);
          return;
        }
        if (action && req.method === 'POST' && ['start', 'pause', 'resume', 'retry', 'cancel'].includes(action)) {
          if (!can(auth.role, 'cmd')) { forbid(res); return; }
          let body = {};
          if (action === 'start' || action === 'resume') {
            body = (await readJsonBody(req, 64 * 1024)) || {};
          }
          if (action === 'start' || action === 'resume') body.baseUrl = requestOrigin(req, { publicUrl, trustProxy });
          const out = action === 'start' ? campaigns.start(id, body)
            : action === 'pause' ? campaigns.pause(id)
            : action === 'resume' ? campaigns.resume(id, body)
            : action === 'retry' ? campaigns.retry(id)
            : campaigns.cancel(id);
          if (!out.ok) {
            const code = out.code === 'not_found' ? 404 : out.code === 'invalid' ? 400 : 409;
            json(res, code, out);
            return;
          }
          const c = out.campaign || campaigns.get(id);
          hub.recordAudit('campaign.' + action, null, 'Campaign ' + action + ': ' + ((c && c.name) || id), { by: auth.name });
          json(res, 200, out);
          return;
        }
        json(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      if (pathname === '/api/leads' && req.method === 'GET') {
        json(res, 200, { ok: true, installed: leads.available(), defaultN: LEADS_DEFAULT_N, maxN: LEADS_MAX_N, recent: leads.runs(12) });
        return;
      }
      if (pathname === '/api/leads' && req.method === 'POST') {
        if (!can(auth.role, 'cmd')) { forbid(res); return; }
        const body = await readJsonBody(req, 64 * 1024);
        if (!body) { json(res, 400, { ok: false, error: 'invalid json' }); return; }
        const out = await leads.run(body);
        if (!out.ok) {
          const code = out.code === 'missing' || out.code === 'python' ? 503 : out.code === 'invalid' ? 400 : out.code === 'timeout' ? 504 : 502;
          json(res, code, out);
          return;
        }
        hub.recordAudit('leads.run', null, 'Leads: ' + (out.meta.emitted || 0) + ' ' + (out.meta.county_full || (out.brief && out.brief.state) || 'US'), { by: auth.name });
        json(res, 200, out);
        return;
      }
      if (pathname === '/api/leads/file' && (req.method === 'GET' || req.method === 'HEAD')) {
        const rel = url.searchParams.get('path') || '';
        const text = leads.readFile(rel);
        if (text == null) { json(res, 404, { ok: false, error: 'lead file not found' }); return; }
        res.writeHead(200, {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': 'attachment; filename="' + path.basename(rel).replace(/[^A-Za-z0-9._-]/g, '_') + '"',
          'cache-control': 'no-store',
        });
        res.end(req.method === 'HEAD' ? undefined : text);
        return;
      }
      json(res, 404, { ok: false, error: 'unknown endpoint' });
      return;
    }

    // Landing page is the front door: choose RMM console or Check builder, live dashboard included.
    if (pathname === '/' || pathname === '/index.html' || pathname === '/landing' || pathname === '/landing/') {
      serveStatic(res, path.join(ROOT, 'public'), 'landing.html', 'public');
      return;
    }
    if (pathname === '/console' || pathname === '/console/') {
      serveStatic(res, path.join(ROOT, 'public'), 'index.html', 'public');
      return;
    }
    if (pathname === '/leads' || pathname === '/leads/') {
      serveStatic(res, path.join(ROOT, 'public'), 'leads.html', 'public');
      return;
    }
    if (pathname === '/unsubscribe' || pathname === '/unsubscribe/') {
      const email = url.searchParams.get('e') || '';
      const tok = url.searchParams.get('t') || '';
      const out = email && tok ? campaigns.unsubscribe(email, tok) : { ok: false, error: 'Missing unsubscribe token' };
      const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Unsubscribe · ADF Hub</title>' +
        '<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#07101b;color:#d8e7f3;font:15px/1.6 system-ui,sans-serif}main{max-width:520px;padding:32px;border:1px solid #1d3348;border-radius:14px;background:#0b1826}h1{margin:0 0 8px;font-size:20px;color:#42d3e6}p{margin:8px 0;color:#9fb6c9}code{color:#3ddc97}a{color:#42d3e6}</style></head><body><main>' +
        (out.ok
          ? '<h1>You are unsubscribed</h1><p><code>' + esc(out.email) + '</code> is on the suppression list and will not receive further campaigns from this hub.</p>'
          : '<h1>Link did not work</h1><p>' + esc(out.error) + '</p>') +
        '<p><a href="/">← Back to ADF Hub</a></p></main></body></html>';
      if (out.ok) hub.recordAudit('campaign.unsubscribe', null, 'Unsubscribed ' + out.email + ' via link', { by: 'link' });
      res.writeHead(out.ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : html);
      return;
    }
    if (pathname.startsWith('/shared/')) {
      serveStatic(res, path.join(ROOT, 'shared'), pathname.slice('/shared/'.length), 'shared');
      return;
    }
    if (pathname.startsWith('/agent/')) {
      serveStatic(res, path.join(ROOT, 'agent'), pathname.slice('/agent/'.length), 'agent');
      return;
    }
    // One-link remote join: open /join in a browser on the remote PC and click one button.
    if (pathname === '/join' || pathname === '/join/') {
      const origin = requestOrigin(req, { publicUrl, trustProxy });
      const html = joinPage({ origin, token: url.searchParams.get('token') || '', name: url.searchParams.get('name') || '', version: APP_VERSION });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
      return;
    }
    if (pathname === '/join.cmd' || pathname === '/join.ps1' || pathname === '/join.sh') {
      const origin = requestOrigin(req, { publicUrl, trustProxy });
      const jtok = url.searchParams.get('token') || '';
      const jname = url.searchParams.get('name') || '';
      let bodyText, type, fname;
      if (pathname === '/join.cmd') { bodyText = batchScript({ origin, token: jtok, name: jname }); type = 'application/octet-stream'; fname = 'Swift-RMM-Setup.cmd'; }
      else if (pathname === '/join.ps1') { bodyText = ps1Script({ origin, token: jtok, name: jname }); type = 'text/plain; charset=utf-8'; fname = null; }
      else { bodyText = shScript({ origin, token: jtok, name: jname }); type = 'text/x-shellscript; charset=utf-8'; fname = 'swift-rmm-join.sh'; }
      const headers = { 'content-type': type, 'cache-control': 'no-store' };
      if (fname) headers['content-disposition'] = 'attachment; filename="' + fname + '"';
      res.writeHead(200, headers);
      res.end(bodyText);
      return;
    }
    // One-file remote bootstrap: download /boot.js on a fresh PC, run it with --server, done.
    if (pathname === '/boot.js') {
      serveStatic(res, path.join(ROOT, 'scripts'), 'remote-boot.js', 'scripts');
      return;
    }
    // Cloudflare Worker proxy source with this hub's reachable origin baked in.
    // ?origin=<url> overrides; otherwise prefer the ts.net Funnel origin (a custom
    // domain pointing back at itself would loop).
    if (pathname === '/cloudflare-worker.js' || pathname === '/scripts/cloudflare-worker.js') {
      let target = url.searchParams.get('origin') || '';
      if (!target) {
        let pubHost = '';
        try { pubHost = new URL(publicUrl).hostname; } catch { /* no publicUrl */ }
        if (/\.ts\.net$/i.test(pubHost)) target = publicUrl;
        else {
          const bind = server.address();
          const port = (bind && typeof bind === 'object' && bind.port) || 8787;
          target = detectTailscaleOrigin(port) || (pubHost ? '' : requestOrigin(req, { publicUrl, trustProxy }));
        }
      }
      let text;
      try { text = workerSource(target || WORKER_ORIGIN); } catch (err) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('bad origin: ' + (err && err.message ? err.message : err) + '\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : text);
      return;
    }
    if (pathname === '/scripts/install-agent.ps1' || pathname === '/scripts/install-agent.sh' || pathname === '/scripts/install-hub.ps1' || pathname === '/scripts/deploy-vps.sh' || pathname === '/scripts/cloudflare-worker.js') {
      serveStatic(res, path.join(ROOT, 'scripts'), pathname.slice('/scripts/'.length), 'scripts');
      return;
    }
    serveStatic(res, path.join(ROOT, 'public'), pathname.slice(1), 'public');
  });

  const liveConns = new Set();
  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/ws') { socket.destroy(); return; }
    const auth = authFor(req, url);
    if (!auth.ok) {
      try { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch { /* ignore */ }
      socket.destroy();
      return;
    }
    touchOperator(auth);
    const conn = handleUpgrade(req, socket);
    if (!conn) return;
    conn.auth = auth;
    liveConns.add(conn);
    conn.on('close', () => liveConns.delete(conn));
    hub.addConn(conn);
  });
  // Heartbeat: drop connections that go completely silent. "Alive" is refreshed by ANY inbound
  // frame (data or pong), and a peer is only dropped after two whole silent intervals — a pong
  // queued behind a burst of video frames must not kill a healthy streaming node.
  const heartbeatEvery = Math.max(50, Number(heartbeatMs) || 30000);
  const heartbeat = setInterval(() => {
    for (const conn of liveConns) {
      if (conn.alive) { conn.misses = 0; }
      else {
        conn.misses = (conn.misses || 0) + 1;
        if (conn.misses >= 2) { conn.close(); continue; }
      }
      conn.alive = false;
      conn.ping();
    }
  }, heartbeatEvery);
  heartbeat.unref();
  server.on('close', () => { clearInterval(heartbeat); for (const c of liveConns) c.close(); campaigns.dispose(); });

  server.hub = hub;
  server.campaigns = campaigns;
  return server;
}

// Ask a Swift RMM hub already listening on `port` to shut down (POST /api/shutdown).
export async function shutdownExistingHub(port, token = '', { fetchImpl = fetch, wait = (ms) => new Promise((r) => setTimeout(r, ms)), attempts = 16, attemptMs = 200 } = {}) {
  const base = 'http://127.0.0.1:' + port;
  const q = token ? '?token=' + encodeURIComponent(token) : '';
  const signal = () => (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(1500) : undefined);
  let health = null;
  try {
    const r = await fetchImpl(base + '/api/health' + q, { signal: signal() });
    health = await r.json();
  } catch { return { ok: false, reason: 'nothing answering on port ' + port }; }
  if (!health || health.app !== APP_NAME) return { ok: false, reason: 'another app holds port ' + port };
  let res;
  try { res = await fetchImpl(base + '/api/shutdown' + q, { method: 'POST', signal: signal() }); }
  catch { return { ok: false, reason: 'shutdown request failed' }; }
  if (!res.ok) return { ok: false, reason: 'the hub on port ' + port + ' refused to shut down (HTTP ' + res.status + ')' };
  for (let i = 0; i < attempts; i++) {
    await wait(attemptMs);
    try { await fetchImpl(base + '/api/health', { signal: signal() }); } catch { return { ok: true }; }
  }
  return { ok: false, reason: 'the hub on port ' + port + ' did not exit in time' };
}

// Listen on `port`: if another Swift RMM hub is there, shut it down and take the port;
// otherwise step to the next free port instead of crashing with EADDRINUSE.
export function listenWithTakeover(server, { port, host = '0.0.0.0', token = '', maxPortJump = 10, takeover = true, shutdown = shutdownExistingHub, fetchImpl = fetch, wait = null } = {}) {
  return new Promise((resolve, reject) => {
    let candidate = port;
    let tries = 0;
    let tookOver = false;
    let noted = false;
    const tryListen = () => {
      const onError = (err) => {
        if (!err || err.code !== 'EADDRINUSE' || tries > maxPortJump) { reject(err); return; }
        tries++;
        if (tries === 1 && takeover) {
          const sdOpts = wait ? { fetchImpl, wait } : { fetchImpl };
          shutdown(port, token, sdOpts).then((r) => {
            if (r && r.ok) { tookOver = true; candidate = port; tryListen(); }
            else nextPort(r && r.reason);
          });
          return;
        }
        nextPort();
      };
      server.once('error', onError);
      server.listen(candidate, host, () => {
        server.removeListener('error', onError);
        resolve({ port: candidate, requested: port, tookOver });
      });
    };
    const nextPort = (why) => {
      if (!noted && why) { noted = true; console.log('Port ' + candidate + ' is busy (' + why + ') — trying the next one.'); }
      candidate++;
      tryListen();
    };
    tryListen();
  });
}

// On Windows, --background/--hidden hands the hub off to a windowless copy that logs to hub.log
// (the same trick the agent uses), so a scheduled task or PowerShell start leaves no black window.
export function hiddenHubPlan({ platform = process.platform, env = process.env, argv = [], selfFile = '', singleFile = false, root = ROOT } = {}) {
  if (platform !== 'win32') return null;
  const list = Array.isArray(argv) ? argv : [];
  if (!list.includes('--background') && !list.includes('--hidden')) return null;
  if (env && env[BACKGROUND_ENV] === '1') return null;
  const entry = path.resolve(selfFile || (process.argv[1] || '.'));
  const dir = path.dirname(entry);
  const workRoot = singleFile ? dir : root;
  const args = list.filter((a) => a !== '--background' && a !== '--hidden');
  return { entry, args, cwd: dir, logPath: path.join(workRoot, 'hub.log') };
}

function parseArgs(argv) {
  const out = {
    background: false,
    port: Number(process.env.PORT || 8787),
    host: process.env.HOST || '0.0.0.0',
    token: process.env.SWIFT_RMM_TOKEN || '',
    data: process.env.SWIFT_RMM_DATA || path.join(ROOT, 'data', 'state.json'),
    publicUrl: process.env.SWIFT_RMM_PUBLIC_URL || '',
    trustProxy: process.env.SWIFT_RMM_TRUST_PROXY === '1',
    update: false,
    check: false,
    force: false,
    from: '',
    watchUpdates: process.env.SWIFT_RMM_WATCH !== '0',
    updateUrl: process.env.SWIFT_RMM_UPDATE_URL || '',
    updateEvery: Number(process.env.SWIFT_RMM_UPDATE_EVERY || 120),
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--port') out.port = Number(next()) || out.port;
    else if (a === '--host') out.host = next() || out.host;
    else if (a === '--token') out.token = next() || '';
    else if (a === '--data') out.data = next() || '';
    else if (a === '--no-data') out.data = '';
    else if (a === '--public-url') out.publicUrl = next() || '';
    else if (a === '--trust-proxy') out.trustProxy = true;
    else if (a === '--update' || a === '--upgrade') out.update = true;
    else if (a === '--check') out.check = true;
    else if (a === '--force') out.force = true;
    else if (a === '--from') out.from = next() || '';
    else if (a === '--no-watch-updates') out.watchUpdates = false;
    else if (a === '--background' || a === '--hidden') out.background = true;
    else if (a === '--update-url') out.updateUrl = next() || '';
    else if (a === '--update-every') out.updateEvery = Math.max(5, Number(next()) || 120);
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node server.js [--port 8787] [--host 0.0.0.0] [--token SECRET] [--data data/state.json]');
      console.log('       [--public-url https://rmm.example.com] [--trust-proxy]');
      console.log('  --token        require ?token=SECRET (or X-Swift-Token header) for the console, API and agents');
      console.log('  --data         JSON file for node labels/notes/chat (default data/state.json, --no-data disables)');
      console.log('  --public-url   origin shown in copied agent commands (e.g. behind Caddy/Cloudflare tunnel)');
      console.log('  --trust-proxy  honour X-Forwarded-Proto / X-Forwarded-Host from a reverse proxy');
      console.log('  --update       switch to the newest Swift-RMM single-file hub found in this folder/Downloads and relaunch');
      console.log('  --from FILE    with --update/--check: use this single-file hub instead of searching');
      console.log('  --check        report which newer hub file would be used, without switching');
      console.log('  --no-watch-updates  stop watching Downloads for a newer hub file (on by default for the single file)');
      console.log('  --update-url URL   poll URL for a newer single-file hub and switch to it automatically (also in the console)');
      console.log('  --update-every N   seconds between --update-url checks (default 120)');
      console.log('  --background   run hidden in the background on Windows (no console window), logging to hub.log');
      process.exit(0);
    }
  }
  return out;
}

function savedServerArgv(dataFile) {
  if (!dataFile) return null;
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(path.dirname(dataFile), 'server.json'), 'utf8'));
    return Array.isArray(saved.argv) ? saved.argv : null;
  } catch { return null; }
}

async function main() {
  const opts = parseArgs(process.argv);
  const requestedPort = opts.port;
  const selfFile = process.argv[1];
  let selfText = '';
  try { selfText = fs.readFileSync(selfFile, 'utf8'); } catch { /* unreadable self */ }
  const singleFile = isSingleBundle(selfText);
  const cleanArgv = process.argv.slice(2).filter((a) => a !== '--background' && a !== '--hidden');

  if (opts.background) {
    const plan = hiddenHubPlan({ argv: process.argv.slice(2), selfFile, singleFile });
    if (plan) {
      const res = spawnDetachedHidden({ argv: [plan.entry, ...plan.args], cwd: plan.cwd, logPath: plan.logPath });
      console.log('Swift RMM hub started hidden in the background' + (res && res.pid ? ' (pid ' + res.pid + ')' : '') + ' — log: ' + plan.logPath);
      return;
    }
    opts.background = false;
  }

  if (opts.update || opts.check) {
    if (!singleFile) {
      console.log('--update switches between single-file hubs (Swift-RMM.js). In a folder install run: node scripts/upgrade.js --from <bundle.json> --restart');
      process.exit(1);
    }
    let fromFile = opts.from;
    if (/^https?:\/\//i.test(fromFile)) {
      // --from accepts a URL: download it once (check only reads the version).
      let fetched;
      try {
        fetched = await fetchUpdateHub({ url: fromFile, current: opts.force && !opts.check ? '0.0.0' : APP_VERSION, dir: opts.check ? '' : path.dirname(path.resolve(selfFile)) });
      } catch (e) {
        fetched = { status: 'error', error: (e && e.message) || String(e) };
      }
      if (fetched.status === 'newer') {
        console.log('Swift RMM ' + APP_VERSION + ' → ' + fetched.version + ' available: ' + fromFile);
        fromFile = opts.check ? '' : fetched.file;
      } else if (fetched.status === 'error' || fetched.status === 'invalid') {
        console.log('Could not use ' + fromFile + ': ' + (fetched.error || fetched.status));
        process.exit(1);
      } else if (fetched.status === 'uptodate' && opts.check) {
        console.log('Swift RMM ' + APP_VERSION + ' — update URL has ' + (fetched.version || 'an older version') + ' (no newer hub).');
        process.exit(0);
      }
    }
    const result = runUpdate({
      selfFile, current: APP_VERSION,
      args: cleanArgv, savedArgv: savedServerArgv(opts.data || null),
      from: fromFile, force: opts.force, check: opts.check,
      dirs: searchDirs({ selfFile }),
    });
    process.exit(result.code || 0);
  }

  if (!opts.publicUrl) opts.publicUrl = detectTailscaleOrigin(opts.port);
  const dataFile = opts.data || null;
  // Auto-pair defaults to on: a remote PC that connects with the server token joins the fleet with
  // no click on Pending (state.autoPair=false overrides it once the console switch is turned off).
  const hub = new Hub({ state: loadState(dataFile), serverVersion: APP_VERSION, autoPair: true });
  if (!hub.hubUpdateUrl && opts.updateUrl) hub.hubUpdateUrl = String(opts.updateUrl).trim().slice(0, 500);
  let remoteUpdater = null;
  const server = createServer({
    hub, token: opts.token, dataFile, publicUrl: opts.publicUrl, trustProxy: opts.trustProxy,
    hubUpdateDir: singleFile ? path.dirname(path.resolve(selfFile)) : '',
    onHubUpdateReady: () => { if (remoteUpdater) remoteUpdater.check(); },
  });
  listenWithTakeover(server, { port: requestedPort, host: opts.host, token: opts.token }).then(({ port, tookOver }) => {
    opts.port = port;
    if (tookOver) console.log('Stopped the previous Swift RMM hub on port ' + port + ' and took it over.');
    if (port !== requestedPort) {
      console.log('Port ' + requestedPort + ' was busy — running on ' + port + '.');
      if (/\.ts\.net/i.test(opts.publicUrl || '')) {
        try {
          execFileSync('tailscale', ['funnel', '--bg', String(port)], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
          console.log('Funnel now points at port ' + port + ' — the same https URL keeps working.');
        } catch { console.log('Point your tunnel at port ' + port + ': tailscale funnel --bg ' + port); }
      }
    }
    const baseArgs = cleanArgv.filter((a, i, arr) => a !== '--port' && arr[i - 1] !== '--port');
    const effectiveArgs = [...baseArgs, '--port', String(port)];
    console.log(APP_NAME + ' ' + APP_VERSION + ' console   http://localhost:' + port);
    if (opts.host === '127.0.0.1' || opts.host === 'localhost') console.log('Note: --host ' + opts.host + ' is this PC only - remote PCs cannot open it. Drop --host or use --host 0.0.0.0, or reach it through Tailscale.');
    else for (const u of lanOrigins(port)) console.log('Link for a remote PC on this network: ' + u + '/join' + (opts.token ? '?token=' + opts.token : ''));
    // Remember how the server was started so `--update` and `npm run upgrade -- --restart` relaunch it the same way.
    if (dataFile) saveState(path.join(path.dirname(dataFile), 'server.json'), { argv: effectiveArgs, pid: process.pid, port, startedAt: new Date().toISOString() });
    if (opts.publicUrl) {
      console.log('Public URL: ' + opts.publicUrl);
      console.log('Link for a remote PC anywhere: ' + joinLink(opts.publicUrl, opts.token));
    }
    if (opts.token) console.log('Access token required — open the URL once and enter it, or create per-person tokens under Operators in the console');
    else if (activeOperatorCount(hub.operators) > 0) console.log('Operator access required (' + activeOperatorCount(hub.operators) + ' active access token(s); enter yours in the console)');
    else if (opts.host !== '127.0.0.1' && opts.host !== 'localhost') {
      console.log('Tip: no --token set — anyone on this network can open the console. Add --token <secret> or create operator tokens in the console.');
    }
    console.log('Agent: node agent/agent.js --server ws://<this-host>:' + port + ' --name <NAME>');
    console.log('Hub started — leave this window open. Ctrl+C stops it.');
    console.log('Auto-pair: ' + (hub.autoPair ? 'on — a machine that joins with your token appears in the fleet by itself (switch: console → Deploy)' : 'off — new machines wait under Pending until paired'));
    if (singleFile && opts.watchUpdates) {
      const switchTo = (best) => {
        console.log('Newer Swift RMM ' + best.version + ' found (' + best.file + ') — switching over.');
        const res = runUpdate({ selfFile, current: APP_VERSION, from: best.file, force: true, args: effectiveArgs });
        if (res.action === 'launch') process.exit(0);
      };
      const watcher = createUpdateWatcher({
        dirs: searchDirs({ selfFile }), current: APP_VERSION, selfFile, intervalMs: 15000,
        onFound: switchTo,
      });
      watcher.start();
      console.log('Auto-update: on — drop a newer Swift-RMM-*.js into Downloads (or this folder) and the hub switches by itself (--no-watch-updates turns this off).');
      const everyMs = Math.max(5, Number(opts.updateEvery) || 120) * 1000;
      remoteUpdater = createRemoteUpdater({
        getUrl: () => hub.hubUpdateUrl || opts.updateUrl,
        current: APP_VERSION, dir: path.dirname(path.resolve(selfFile)), intervalMs: everyMs,
        onFound: switchTo,
        onError: (msg) => console.log('Auto-update check failed: ' + msg),
      });
      remoteUpdater.start();
      if (hub.hubUpdateUrl || opts.updateUrl) {
        console.log('Auto-update URL: ' + (hub.hubUpdateUrl || opts.updateUrl) + ' — checked every ' + Math.round(everyMs / 1000) + 's; the hub switches to any newer file it finds.');
      } else {
        console.log('Auto-update URL: not set — paste one in the console (Operators → Hub update) or pass --update-url, and the hub will pull newer versions by itself.');
      }
    }
  }).catch((err) => {
    console.error('Could not start Swift RMM: ' + (err && err.message || err));
    process.exit(1);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err && err.stack || err);
    process.exit(1);
  });
}
