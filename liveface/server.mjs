#!/usr/bin/env node
// LiveFace local server: static files for the browser stage, localhost only, zero dependencies.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { obsAction, obsScenePreset, loopbackHost } from './obs.mjs';

export const APP_NAME = 'LiveFace';
export const APP_VERSION = '0.10.1';
export const DEFAULT_PORT = 8790;

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PUBLIC_DIR = path.join(HERE, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.task': 'application/octet-stream',
  '.tflite': 'application/octet-stream',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

// Resolve a URL pathname to a file inside root; returns null for anything unsafe or missing.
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

export function readJsonBody(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch { reject(Object.assign(new Error('invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders });
  res.end(text);
}

export function createServer({ root = PUBLIC_DIR, wsImpl, obsActionImpl = obsAction } = {}) {
  return http.createServer(async (req, res) => {
    const method = req.method || 'GET';
    const url = new URL(req.url || '/', 'http://localhost');

    // ---- Presence (the Hub keeps the live list; standalone answers ok with an empty list) ----
    if (url.pathname === '/api/presence') {
      if (method === 'GET') { sendJson(res, 200, { ok: true, presence: [] }); return; }
      if (method !== 'POST') { res.writeHead(405, { 'content-type': 'text/plain', allow: 'GET, POST' }); res.end('method not allowed'); return; }
      try { await readJsonBody(req); } catch { /* ignore body */ }
      sendJson(res, 200, { ok: true, presence: [], standalone: true });
      return;
    }
    // ---- OBS control (localhost only, POST JSON) ----
    if (url.pathname === '/api/obs') {
      if (method !== 'POST') {
        res.writeHead(405, { 'content-type': 'text/plain', allow: 'POST' });
        res.end('method not allowed');
        return;
      }
      let body;
      try { body = await readJsonBody(req); } catch (err) {
        sendJson(res, err.status || 400, { ok: false, error: err.message });
        return;
      }
      if (body.host !== undefined && body.host !== '' && !loopbackHost(body.host)) {
        sendJson(res, 200, { ok: false, error: 'OBS host must be local (127.0.0.1 or localhost)' });
        return;
      }
      const fallbackUrl = 'http://127.0.0.1:' + ((req.socket && req.socket.localPort) || DEFAULT_PORT) + '/?stage=1';
      try {
        const out = await obsActionImpl(String(body.action || 'status'), {
          host: body.host, port: body.port, password: body.password,
          url: body.url, stageUrl: fallbackUrl, WebSocketImpl: wsImpl,
        });
        sendJson(res, 200, out);
      } catch (err) {
        sendJson(res, 200, { ok: false, error: String(err && err.message || err) });
      }
      return;
    }
    if (url.pathname === '/api/obs/preset') {
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { 'content-type': 'text/plain', allow: 'GET, HEAD' });
        res.end('method not allowed');
        return;
      }
      const fallbackUrl = 'http://127.0.0.1:' + ((req.socket && req.socket.localPort) || DEFAULT_PORT) + '/?stage=1';
      const preset = obsScenePreset({ url: url.searchParams.get('url') || fallbackUrl });
      const text = JSON.stringify(preset, null, 2);
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
        'content-disposition': 'attachment; filename="LiveFace-scene.json"',
      });
      res.end(method === 'HEAD' ? undefined : text);
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain', allow: 'GET, HEAD' });
      res.end('method not allowed');
      return;
    }
    if (url.pathname === '/api/health') {
      const body = JSON.stringify({ ok: true, name: APP_NAME, version: APP_VERSION, obs: { websocket: true, defaultPort: 4455 } });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(method === 'HEAD' ? undefined : body);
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
      'cache-control': ext === '.html' || ext === '.js' || ext === '.mjs' || ext === '.css' ? 'no-cache' : 'public, max-age=3600',
      'x-content-type-options': 'nosniff',
    };
    let body;
    try { body = fs.readFileSync(file); } catch {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    res.writeHead(200, { ...headers, 'content-length': body.length });
    res.end(method === 'HEAD' ? undefined : body);
  });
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

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { execFile(cmd[0], cmd[1], { stdio: 'ignore' }, () => {}); } catch { /* best effort */ }
}

async function main(argv) {
  let port = DEFAULT_PORT;
  let open = true;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port' && argv[i + 1]) port = Number(argv[++i]);
    else if (argv[i] === '--no-open') open = false;
  }
  if (!Number.isInteger(port) || port <= 0 || port > 65535) port = DEFAULT_PORT;
  const server = createServer();
  let bound = 0;
  for (let tries = 0; tries < 20; tries++) {
    try { bound = await listen(server, port + tries); break; } catch (e) {
      if (e && e.code === 'EADDRINUSE') continue;
      throw e;
    }
  }
  if (!bound) { console.error('LiveFace: no free port near ' + port); process.exit(1); }
  const url = 'http://127.0.0.1:' + bound + '/';
  console.log(APP_NAME + ' ' + APP_VERSION + ' ready at ' + url);
  console.log('Open the page -> pick a face -> START CAMERA. Then either Studio -> Share tab + sound (no OBS) or Studio -> Set up scene (OBS WebSocket).');
  if (open) openBrowser(url);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => { console.error('LiveFace failed to start:', err.message); process.exit(1); });
}
