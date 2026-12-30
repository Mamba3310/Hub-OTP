// Runtime for the agent presence UI (tray icon + consent banner): prefs file, status file, helper processes.
// The helper scripts are Windows PowerShell WinForms scripts (see shared/ui.js); on other platforms
// prefs and status are still kept so the console toggle works, and nothing is spawned.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DEFAULT_UI_PREFS, normalizeUiPrefs, applyUiCommand, bannerModel, trayPs1, bannerPs1 } from '../shared/ui.js';

export function uiPathsFor(root) {
  const base = path.dirname(String(root || process.cwd())); // …/SwiftRMM when root is …/SwiftRMM/agent
  const dir = path.join(base, 'ui');
  return {
    dir,
    prefs: path.join(base, 'ui-prefs.json'),
    status: path.join(dir, 'status.json'),
    cmd: path.join(dir, 'cmd.json'),
    trayScript: path.join(dir, 'tray.ps1'),
    bannerScript: path.join(dir, 'banner.ps1'),
    trayStop: path.join(dir, 'tray.stop'),
    bannerStop: path.join(dir, 'banner.stop'),
  };
}

export function loadUiPrefs(file, base = DEFAULT_UI_PREFS) {
  try { return normalizeUiPrefs(JSON.parse(fs.readFileSync(file, 'utf8')), base); } catch { return normalizeUiPrefs({}, base); }
}

export function saveUiPrefs(file, prefs) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(normalizeUiPrefs(prefs), null, 2) + '\n');
    return true;
  } catch { return false; }
}

// The helper scripts write { cmd, seq } to one cmd file; only a newer seq counts.
export function readUiCommand(file, lastSeq = 0) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const seq = Number(j && j.seq) || 0;
    if (!j || !j.cmd || seq <= lastSeq) return null;
    return { cmd: String(j.cmd), seq };
  } catch { return null; }
}

export function helperArgs(scriptPath, statusFile, cmdFile, stopFile) {
  return [
    '-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
    '-File', scriptPath, '-StatusFile', statusFile, '-CmdFile', cmdFile, '-StopFile', stopFile,
  ];
}

export function createAgentUi({
  root, platform = process.platform, spawnImpl = spawn, now = () => Date.now(),
  prefs = DEFAULT_UI_PREFS, log = () => {}, onCommand = () => {}, pollMs = 400,
} = {}) {
  const paths = uiPathsFor(root);
  let current = normalizeUiPrefs(prefs);
  const procs = { tray: null, banner: null };
  let lastSeq = 0;
  let state = { connected: false, watching: false, controlling: false, paused: false, nodeName: '', version: '' };
  let lastThin = '';
  let timer = null;
  let started = false;

  const supported = () => platform === 'win32';
  const prefsNow = () => ({ ...current });

  function statusObject() {
    const m = bannerModel(state);
    return {
      ...m,
      tone: m.tone, state: m.state, title: m.title, detail: m.detail, tooltip: m.tooltip, stateText: m.stateText,
      banner: current.banner, tray: current.tray,
      paused: !!state.paused, connected: !!state.connected, watching: !!state.watching, controlling: !!state.controlling,
      nodeName: state.nodeName || '', version: state.version || '', ts: now(),
    };
  }

  function writeStatus(force = false) {
    try {
      const obj = statusObject();
      const { ts, ...rest } = obj;
      const thin = JSON.stringify(rest);
      if (!force && thin === lastThin) return false;
      lastThin = thin;
      fs.mkdirSync(paths.dir, { recursive: true });
      const tmp = paths.status + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(obj));
      fs.renameSync(tmp, paths.status);
      return true;
    } catch { return false; }
  }

  function startHelper(kind) {
    if (!supported() || procs[kind]) return false;
    const scriptPath = kind === 'tray' ? paths.trayScript : paths.bannerScript;
    const stopFile = kind === 'tray' ? paths.trayStop : paths.bannerStop;
    try {
      fs.mkdirSync(paths.dir, { recursive: true });
      fs.writeFileSync(scriptPath, kind === 'tray' ? trayPs1() : bannerPs1());
      try { fs.rmSync(stopFile, { force: true }); } catch { /* no stop file yet */ }
      const args = helperArgs(scriptPath, paths.status, paths.cmd, stopFile);
      const child = spawnImpl('powershell.exe', args, { windowsHide: true, stdio: 'ignore' });
      if (child && typeof child.on === 'function') {
        child.on('exit', () => { if (procs[kind] === child) procs[kind] = null; });
        child.on('error', (e) => { if (procs[kind] === child) procs[kind] = null; log('ui ' + kind + ' error: ' + (e && e.message || e)); });
      }
      procs[kind] = child || true;
      return true;
    } catch (e) {
      log('ui ' + kind + ' start failed: ' + (e && e.message || e));
      return false;
    }
  }

  function stopHelper(kind) {
    const child = procs[kind];
    if (!child) return false;
    const stopFile = kind === 'tray' ? paths.trayStop : paths.bannerStop;
    try { fs.writeFileSync(stopFile, String(now())); } catch { /* ignore */ }
    try { if (child && typeof child.kill === 'function') child.kill(); } catch { /* ignore */ }
    procs[kind] = null;
    return true;
  }

  function syncHelpers() {
    for (const kind of ['tray', 'banner']) {
      if (current[kind] && !procs[kind]) startHelper(kind);
      else if (!current[kind] && procs[kind]) stopHelper(kind);
    }
  }

  // Change one or both toggles; persists to ui-prefs.json and starts/stops the helpers.
  function setPrefs(patch = {}, { persist = true } = {}) {
    const next = normalizeUiPrefs({ ...current, ...patch });
    const changed = next.tray !== current.tray || next.banner !== current.banner;
    current = next;
    if (changed) {
      if (persist) saveUiPrefs(paths.prefs, current);
      writeStatus(true);
      if (started) syncHelpers();
    }
    return prefsNow();
  }

  function setState(patch = {}) {
    state = { ...state, ...patch };
    writeStatus(false);
    return statusObject();
  }

  function handleCmd(raw) {
    const c = String(raw || '').toLowerCase();
    if (c === 'tray-on' || c === 'tray-off' || c === 'banner-on' || c === 'banner-off') {
      const next = setPrefs(applyUiCommand(current, { cmd: c }));
      onCommand({ cmd: c, prefs: next });
      return next;
    }
    onCommand({ cmd: c, prefs: prefsNow() });
    return prefsNow();
  }

  function poll() {
    const got = readUiCommand(paths.cmd, lastSeq);
    if (got) {
      lastSeq = got.seq;
      try { handleCmd(got.cmd); } catch (e) { log('ui command failed: ' + (e && e.message || e)); }
    }
    writeStatus(false);
  }

  function start() {
    if (started) return false;
    started = true;
    try {
      fs.mkdirSync(paths.dir, { recursive: true });
      fs.writeFileSync(paths.cmd, JSON.stringify({ cmd: '', seq: 0 }));
    } catch { /* ignore */ }
    lastThin = '';
    writeStatus(true);
    syncHelpers();
    timer = setInterval(poll, pollMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return true;
  }

  function dispose() {
    started = false;
    if (timer) { clearInterval(timer); timer = null; }
    stopHelper('tray');
    stopHelper('banner');
  }

  return { paths, prefs: prefsNow, state: () => ({ ...state }), status: statusObject, setPrefs, setState, start, dispose, poll, handleCmd, writeStatus, supported };
}
