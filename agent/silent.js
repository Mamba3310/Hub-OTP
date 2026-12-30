// Silent background launching for Windows: no PowerShell / console window is left on the remote PC.
// Every helper the agent spawns (powershell, cmd, ffmpeg) is created with windowsHide + -WindowStyle Hidden,
// and a visible interactive start hands off to a detached hidden copy that logs to agent.log.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const BACKGROUND_ENV = 'SWIFT_RMM_BACKGROUND';

// Log and pid file sit next to agent\ and shared\ inside the agent folder (…/SwiftRMM/agent.log).
export function logPathFor(root) {
  return path.join(path.dirname(String(root || process.cwd())), 'agent.log');
}

export function pidPathFor(logPath) {
  return String(logPath).replace(/\.log$/i, '') + '.pid';
}

// Single-instance lock: the agent install folder holds agent.lock with the running pid.
// Without it every repeated join/install starts another hidden copy; all of them reconnect as the
// same node, all try to open the same webcam ("device already in use") and fight each other.
export function lockPathFor(root) {
  return path.join(String(root || process.cwd()), 'agent.lock');
}

export function readLockPid(lockFile) {
  try {
    const pid = parseInt(String(fs.readFileSync(lockFile, 'utf8')).trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : 0;
  } catch { return 0; }
}

export function isPidAlive(pid, kill = (p) => process.kill(p, 0)) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}

export function acquireInstanceLock(lockFile, pid = process.pid, { alive = isPidAlive } = {}) {
  const existing = readLockPid(lockFile);
  if (existing && existing !== pid && alive(existing)) return { ok: false, pid: existing };
  try {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    fs.writeFileSync(lockFile, String(pid) + '\n');
    return { ok: true, pid, replaced: existing || 0 };
  } catch { return { ok: true, pid, replaced: existing || 0 }; }
}

export function releaseInstanceLock(lockFile, pid = process.pid) {
  if (readLockPid(lockFile) !== pid) return false;
  try { fs.rmSync(lockFile, { force: true }); return true; } catch { return false; }
}

// Windows PowerShell argv that never creates a console window and never waits for a keypress.
export function hiddenPowerShellArgs(script, { sta = false } = {}) {
  return ['-NoProfile', '-NonInteractive', ...(sta ? ['-STA'] : []), '-WindowStyle', 'Hidden', '-Command', String(script)];
}

// Options for any child process on Windows: hidden window, no inherited console.
export function hiddenSpawnOptions(extra = {}) {
  return { windowsHide: true, ...extra };
}

// Decide whether this start should hand off to a hidden background copy.
// Interactive PowerShell (irm … | iex) runs the agent in the user's window → detach unless asked not to.
export function shouldDetach({ platform = process.platform, env = process.env, isTTY = Boolean(process.stdout && process.stdout.isTTY), argv = [] } = {}) {
  if (platform !== 'win32') return false;
  if (env && env[BACKGROUND_ENV] === '1') return false;
  const list = Array.isArray(argv) ? argv : [];
  if (list.includes('--foreground') || list.includes('--no-detach')) return false;
  if (list.includes('--background') || list.includes('--silent')) return true;
  return !!isTTY;
}

// Args passed to the background copy: drop the detach switches, keep everything else.
export function childArgs(argv) {
  const list = Array.isArray(argv) ? argv : [];
  return list.filter((a) => a !== '--background' && a !== '--silent');
}

export function spawnDetachedHidden({ execPath = process.execPath, argv = [], cwd = process.cwd(), env = process.env, logPath, spawnImpl = spawn } = {}) {
  if (!logPath) throw new Error('logPath required');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  try { fs.appendFileSync(logPath, '\n--- ' + new Date().toISOString() + ' hidden start ---\n'); } catch { /* ignore */ }
  const fd = fs.openSync(logPath, 'a');
  let child;
  try {
    child = spawnImpl(execPath, argv, {
      cwd, detached: true, windowsHide: true,
      stdio: ['ignore', fd, fd],
      env: { ...env, [BACKGROUND_ENV]: '1' },
    });
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
  if (child && typeof child.unref === 'function') child.unref();
  const pid = child && child.pid;
  if (pid) {
    try { fs.writeFileSync(pidPathFor(logPath), String(pid)); } catch { /* ignore */ }
  }
  return { pid, logPath };
}

// Stop the hidden background agent recorded in the pid file. Returns what it found/did (never throws).
export function stopBackground({ logPath, kill = (pid) => process.kill(pid) } = {}) {
  if (!logPath) return { stopped: false, reason: 'no_log_path' };
  const file = pidPathFor(logPath);
  let pid = 0;
  try { pid = parseInt(String(fs.readFileSync(file, 'utf8')).trim(), 10) || 0; } catch { return { stopped: false, reason: 'not_running' }; }
  try { kill(pid); } catch (e) {
    try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
    return { stopped: false, pid, reason: e && e.code ? e.code : 'kill_failed' };
  }
  try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
  return { stopped: true, pid };
}
