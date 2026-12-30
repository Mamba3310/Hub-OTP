// Agent self-update: pull a bundle from the server over HTTP, verify sha256, swap files, restart.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { writeStaged, applyStaged, backupDirFor, verifyBundle, AGENT_SCOPE } from '../shared/update.js';

// ws://host:8787/ws?token=X  ->  http://host:8787/api/update/bundle?scope=agent&token=X
export function bundleUrlFor(serverUrl, { scope = 'agent' } = {}) {
  const u = new URL(String(serverUrl));
  const httpProto = u.protocol === 'wss:' || u.protocol === 'https:' ? 'https:' : 'http:';
  const out = new URL(httpProto + '//' + u.host + '/api/update/bundle');
  out.searchParams.set('scope', scope);
  const token = u.searchParams.get('token');
  if (token) out.searchParams.set('token', token);
  return out.toString();
}

export function tokenFromServerUrl(serverUrl) {
  try { return new URL(String(serverUrl)).searchParams.get('token') || ''; } catch { return ''; }
}

// ws://host/ws?token=X + node id -> http://host/api/hold?node=<id>&token=X (polled while held)
export function holdUrlFor(serverUrl, nodeId) {
  const u = new URL(String(serverUrl));
  const httpProto = u.protocol === 'wss:' || u.protocol === 'https:' ? 'https:' : 'http:';
  const out = new URL(httpProto + '//' + u.host + '/api/hold');
  out.searchParams.set('node', String(nodeId || ''));
  const token = tokenFromServerUrl(serverUrl);
  if (token) out.searchParams.set('token', token);
  return out.toString();
}

export async function fetchBundle(serverUrl, { scope = 'agent', fetchImpl = fetch } = {}) {
  const url = bundleUrlFor(serverUrl, { scope });
  const res = await fetchImpl(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error('bundle download failed: HTTP ' + res.status);
  const bundle = await res.json();
  const check = verifyBundle(bundle, AGENT_SCOPE);
  if (!check.ok) throw new Error('bundle failed verification: ' + check.errors[0]);
  return bundle;
}

// Stage + swap verified files into root; keeps a backup of the previous version.
export function applyAgentUpdate({ root, bundle }) {
  const check = verifyBundle(bundle, AGENT_SCOPE);
  if (!check.ok) throw new Error('bundle rejected: ' + check.errors[0]);
  const stagingDir = path.join(root, '.update-staging');
  const fromVersion = readInstalledVersion(root);
  writeStaged(bundle, stagingDir, AGENT_SCOPE);
  const backupDir = backupDirFor(root, fromVersion);
  const result = applyStaged(stagingDir, root, backupDir);
  fs.rmSync(stagingDir, { recursive: true, force: true });
  return { version: bundle.version, fromVersion, applied: result.applied, backupDir };
}

export function readInstalledVersion(root) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    return pkg.version || 'unknown';
  } catch { return 'unknown'; }
}

// Under systemd the unit's Restart=always relaunches us; otherwise spawn a detached copy first.
export function isServiceManaged(env = process.env) {
  return env.SWIFT_RMM_SERVICE === '1' || Boolean(env.INVOCATION_ID);
}

export function restartAgent({ env = process.env, execPath = process.execPath, argv = process.argv, cwd = process.cwd(), spawnImpl = spawn, logPath = '' } = {}) {
  if (isServiceManaged(env)) return { mode: 'service' };
  // Keep the restarted agent hidden (no console window) and keep logging to agent.log if we have one.
  let stdio = 'ignore';
  let fd = null;
  if (logPath && spawnImpl === spawn) {
    try { fd = fs.openSync(logPath, 'a'); stdio = ['ignore', fd, fd]; } catch { stdio = 'ignore'; fd = null; }
  }
  const child = spawnImpl(execPath, argv.slice(1), { detached: true, stdio, cwd, env: { ...env, SWIFT_RMM_BACKGROUND: '1' }, windowsHide: true });
  if (fd != null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  if (child && typeof child.unref === 'function') child.unref();
  return { mode: 'respawn', pid: child && child.pid };
}
