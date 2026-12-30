// Unattended remote start: remembers the hub link on first join and starts the agent hidden by
// itself after a reboot, logoff or crash. Zero dependencies, Node >= 22.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const TASK_NAME = 'SwiftRMM Agent';
export const LAUNCHER_NAME = 'SwiftRMM-Agent.vbs';
export const CONFIG_NAME = 'agent.json';
export const STOP_NAME = 'agent.stop';

// Everything the agent needs to come back on its own lives one folder above agent\ (…\SwiftRMM\),
// next to agent.log / agent.lock.
export function baseDirFor(root) { return path.dirname(String(root || process.cwd())); }
export function configPathFor(root) { return path.join(baseDirFor(root), CONFIG_NAME); }
export function stopMarkerFor(root) { return path.join(baseDirFor(root), STOP_NAME); }
export function launcherPathFor(root) { return path.join(baseDirFor(root), LAUNCHER_NAME); }

// Options that are remembered across starts (the hub link + token, the node name, capture prefs).
export const PERSIST_KEYS = ['server', 'name', 'cam', 'screen', 'camMode', 'camSize', 'camFps', 'camQuality', 'screens', 'tray', 'banner', 'autoUpdate'];

export function pickConfig(args = {}) {
  const out = {};
  for (const k of PERSIST_KEYS) {
    const v = args[k];
    if (v === undefined || v === null || v === '') continue;
    out[k] = v;
  }
  return out;
}

export function loadAgentConfig(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  } catch { return null; }
}

export function saveAgentConfig(file, patch) {
  try {
    const next = { ...(loadAgentConfig(file) || {}), ...(patch || {}) };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
    fs.renameSync(tmp, file);
    return next;
  } catch { return null; }
}

// Fill in flags that were not passed on the command line from the saved config.
export function applySavedConfig(args, cfg, given = []) {
  if (!cfg || typeof cfg !== 'object' || !args) return args;
  const has = (k) => Array.isArray(given) && given.includes(k);
  if (!has('server') && typeof cfg.server === 'string' && cfg.server) args.server = cfg.server;
  if (!has('name') && typeof cfg.name === 'string' && cfg.name) args.name = cfg.name;
  if (!has('cam') && typeof cfg.cam === 'string') args.cam = cfg.cam;
  if (!has('screen') && typeof cfg.screen === 'string') args.screen = cfg.screen;
  if (!has('camMode') && typeof cfg.camMode === 'string') args.camMode = cfg.camMode;
  if (!has('camSize') && typeof cfg.camSize === 'string') args.camSize = cfg.camSize;
  if (!has('camFps') && Number.isFinite(cfg.camFps)) args.camFps = cfg.camFps;
  if (!has('camQuality') && Number.isFinite(cfg.camQuality)) args.camQuality = cfg.camQuality;
  if (!has('screens') && typeof cfg.screens === 'string') args.screens = cfg.screens;
  if (!has('tray') && typeof cfg.tray === 'boolean') args.tray = cfg.tray;
  if (!has('banner') && typeof cfg.banner === 'boolean') args.banner = cfg.banner;
  if (!has('autoUpdate') && typeof cfg.autoUpdate === 'boolean') args.autoUpdate = cfg.autoUpdate;
  return args;
}

// VBScript string literal.
export function vbsStr(s) { return '"' + String(s == null ? '' : s).replace(/"/g, '""') + '"'; }

// The hidden supervisor: runs node agent.js with no window, waits for it to exit, and starts it
// again 3 s later unless the stop marker was written (--stop). Lives in the Startup folder, so it
// comes back at every logon too — the join command is needed exactly once per PC.
export function buildAgentLauncherVbs({ nodePath, agentPath, cwd, stopFile, logFile }) {
  // With a log file, run through a hidden cmd that appends stdout/stderr to agent.log, so the
  // remote PC keeps its diagnostics after a reboot with no window on screen.
  const runLine = logFile
    ? 'sh.Run ' + vbsStr('cmd.exe /c ""' + nodePath + '" "' + agentPath + '" >> "' + logFile + '" 2>&1"') + ', 0, True'
    : 'sh.Run ' + vbsStr(vbsStr(nodePath) + ' ' + vbsStr(agentPath)) + ', 0, True';
  return [
    "' Swift RMM hidden agent supervisor — starts the agent on logon and restarts it if it exits.",
    'Set sh = CreateObject("WScript.Shell")',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'sh.CurrentDirectory = ' + vbsStr(cwd),
    'stopFile = ' + vbsStr(stopFile),
    'If fso.FileExists(stopFile) Then fso.DeleteFile stopFile',
    'Do',
    '  ' + runLine,
    '  If fso.FileExists(stopFile) Then Exit Do',
    '  WScript.Sleep 3000',
    'Loop',
    '',
  ].join('\r\n');
}

// %APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup on Windows; null elsewhere.
export function startupDirFor({ platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') return null;
  const appData = env && (env.APPDATA || env.AppData);
  if (!appData) return null;
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
}

export function schtasksCreateArgs({ taskName = TASK_NAME, launcherPath }) {
  return ['/Create', '/F', '/TN', taskName, '/SC', 'ONLOGON', '/TR', 'wscript.exe "' + launcherPath + '"'];
}

export function schtasksDeleteArgs({ taskName = TASK_NAME } = {}) {
  return ['/Delete', '/F', '/TN', taskName];
}

export function runSchtasks(args) {
  try {
    const r = spawnSync('schtasks.exe', args, { windowsHide: true, stdio: 'ignore', timeout: 10000 });
    return r.status === 0;
  } catch { return false; }
}

// Write the supervisor next to the agent, copy it into the Startup folder and (best effort) add a
// logon scheduled task as a second path back. Never throws: the caller logs the outcome and moves on.
export function installAutostart({
  root, nodePath = process.execPath, agentPath, platform = process.platform, env = process.env,
  startupDir = startupDirFor({ platform, env }), runTask = runSchtasks,
  fsImpl = fs, writeTask = true,
} = {}) {
  if (platform !== 'win32') return { ok: false, reason: 'windows_only' };
  if (!root || !agentPath) return { ok: false, reason: 'missing_paths' };
  const base = baseDirFor(root);
  const launcherPath = launcherPathFor(root);
  const vbs = buildAgentLauncherVbs({ nodePath, agentPath, cwd: base, stopFile: stopMarkerFor(root), logFile: path.join(base, 'agent.log') });
  fsImpl.mkdirSync(base, { recursive: true });
  fsImpl.writeFileSync(launcherPath, vbs, 'ascii');
  let startupFile = '';
  if (startupDir) {
    try {
      fsImpl.mkdirSync(startupDir, { recursive: true });
      startupFile = path.join(startupDir, LAUNCHER_NAME);
      fsImpl.writeFileSync(startupFile, vbs, 'ascii');
    } catch { startupFile = ''; }
  }
  let taskOk = false;
  if (writeTask) {
    try { taskOk = !!runTask(schtasksCreateArgs({ launcherPath })); } catch { taskOk = false; }
  }
  return { ok: true, launcherPath, startupFile, taskOk, vbs };
}

export function uninstallAutostart({
  root, platform = process.platform, env = process.env, startupDir = startupDirFor({ platform, env }),
  runTask = runSchtasks, fsImpl = fs, writeTask = true,
} = {}) {
  const removed = [];
  const launcherPath = launcherPathFor(root);
  for (const f of [launcherPath, startupDir ? path.join(startupDir, LAUNCHER_NAME) : '']) {
    if (!f) continue;
    try { fsImpl.rmSync(f, { force: true }); removed.push(f); } catch { /* ignore */ }
  }
  let taskRemoved = false;
  if (writeTask && platform === 'win32') {
    try { taskRemoved = !!runTask(schtasksDeleteArgs()); } catch { taskRemoved = false; }
  }
  return { ok: true, removed, taskRemoved };
}
