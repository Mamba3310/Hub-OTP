#!/usr/bin/env node
// Swift RMM remote bootstrap. One self-contained file: pull agent/ + shared/ from the hub,
// verify sha256, write them next to this script, then start the agent.
//   node boot.js --server "wss://<hub>/ws?token=SECRET" --name "OFFICE-PC"
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ALLOWED = ['agent/', 'shared/', 'scripts/install-agent.ps1', 'scripts/install-agent.sh'];

export function originFromServer(serverUrl) {
  const u = new URL(String(serverUrl));
  const proto = u.protocol === 'wss:' || u.protocol === 'https:' ? 'https:' : 'http:';
  return proto + '//' + u.host;
}

export function tokenFromServer(serverUrl) {
  try { return new URL(String(serverUrl)).searchParams.get('token') || ''; } catch { return ''; }
}

export function safeRel(rel) {
  const p = String(rel || '').replace(/\\/g, '/');
  if (!p || p.startsWith('/') || /^[a-zA-Z]:/.test(p) || p.split('/').includes('..')) return null;
  return ALLOWED.some((a) => (a.endsWith('/') ? p.startsWith(a) : p === a)) ? p : null;
}

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export async function fetchAgentBundle(origin, token) {
  const q = token ? '&token=' + encodeURIComponent(token) : '';
  const res = await fetch(origin + '/api/update/bundle?scope=agent' + q);
  if (res.status === 401) throw new Error('hub rejected the token: check the ?token=... part of --server');
  if (!res.ok) throw new Error('hub answered HTTP ' + res.status + ' for the agent bundle');
  return res.json();
}

// Verify + write bundle files under dir. Throws on bad path or hash mismatch before writing anything.
export function writeFiles(bundle, dir) {
  if (!bundle || !Array.isArray(bundle.files) || !bundle.files.length) throw new Error('bundle is empty or malformed');
  const prepared = [];
  for (const f of bundle.files) {
    const rel = safeRel(f && f.path);
    if (!rel) throw new Error('bundle rejected: unsafe path ' + String(f && f.path));
    const data = Buffer.from(String(f.dataB64 || ''), 'base64');
    if (data.length !== f.size || sha256Hex(data) !== f.sha256) throw new Error('bundle rejected: checksum mismatch on ' + rel);
    prepared.push({ rel, data });
  }
  for (const { rel, data } of prepared) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = target + '.tmp';
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, target);
  }
  return prepared.map((p) => p.rel);
}

async function fetchInstaller(origin, token, dir) {
  const out = [];
  for (const name of ['install-agent.ps1', 'install-agent.sh']) {
    try {
      const q = token ? '?token=' + encodeURIComponent(token) : '';
      const res = await fetch(origin + '/scripts/' + name + q);
      if (!res.ok) continue;
      fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'scripts', name), Buffer.from(await res.text()));
      out.push('scripts/' + name);
    } catch { /* optional */ }
  }
  return out;
}

export async function installFromHub({ server, token, dir = process.cwd() }) {
  const origin = originFromServer(server);
  const tok = token || tokenFromServer(server);
  const bundle = await fetchAgentBundle(origin, tok);
  const files = writeFiles(bundle, dir);
  const extra = await fetchInstaller(origin, tok, dir);
  return { version: bundle.version, files: files.concat(extra) };
}

function parseArgs(argv) {
  const out = { server: '', name: '', token: '', dir: process.cwd(), run: true, background: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i] || '';
    if (a === '--server' || a === '--url') out.server = next();
    else if (a === '--name') out.name = next();
    else if (a === '--token') out.token = next();
    else if (a === '--dir') out.dir = next();
    else if (a === '--background' || a === '--silent') out.background = true;
    else if (a === '--no-run') out.run = false;
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.server) {
    console.log('Usage: node boot.js --server "wss://<hub>/ws?token=SECRET" [--name OFFICE-PC] [--dir .] [--no-run]');
    process.exit(opts.help ? 0 : 1);
  }
  try {
    const res = await installFromHub({ server: opts.server, token: opts.token, dir: opts.dir });
    console.log('[swift-rmm boot] got ' + res.version + ', wrote ' + res.files.length + ' files to ' + opts.dir);
    if (!opts.run) process.exit(0);
    const agentArgs = [path.join(opts.dir, 'agent', 'agent.js'), '--server', opts.server];
    if (opts.name) agentArgs.push('--name', opts.name);
    if (opts.background) agentArgs.push('--background');
    const child = spawn(process.execPath, agentArgs, { cwd: opts.dir, stdio: 'inherit', windowsHide: true });
    child.on('exit', (code, signal) => process.exit(code == null ? (signal ? 1 : 0) : code));
  } catch (e) {
    console.error('[swift-rmm boot] failed: ' + (e && e.message || e));
    process.exit(1);
  }
}
