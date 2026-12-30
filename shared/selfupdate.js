// Self-update helpers: find a newer single-file hub next to you, run it, take the port over.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { APP_VERSION, compareVersions } from './protocol.js';

const FILE_RE = /^swift[-\s_]?rmm[^\\/]*\.(cjs|js)$/i;

// Version of a single-file bundle, a module source, or a JSON bundle/package.json.
export function detectVersion(text) {
  if (!text || typeof text !== 'string') return '';
  let m = text.match(/swift-rmm single[- ]?version:\s*v?([0-9][0-9A-Za-z.-]*)/i);
  if (m) return m[1];
  m = text.match(/APP_VERSION\s*=\s*['"]([^'"]+)['"]/);
  if (m) return m[1];
  m = text.match(/"version"\s*:\s*"([0-9][0-9A-Za-z.-]*)"/);
  if (m) return m[1];
  return '';
}

export function isSingleBundle(text) {
  return typeof text === 'string' && text.includes('__SWIFT_RMM_EMBED__') && text.includes('__defs[');
}

// Directories where a freshly downloaded Swift RMM file is likely to be: next to the hub,
// the current folder, the user's home/Downloads/Desktop, and every Windows profile's Downloads.
export function searchDirs({ selfFile = '', cwd = process.cwd(), home = os.homedir(), extra = [], listUsers = null } = {}) {
  const out = new Set();
  if (extra && extra.length) for (const d of extra) if (d) out.add(d);
  if (selfFile) out.add(path.dirname(path.resolve(selfFile)));
  if (cwd) out.add(cwd);
  if (home) {
    out.add(home);
    out.add(path.join(home, 'Downloads'));
    out.add(path.join(home, 'Desktop'));
    if (process.platform === 'win32') {
      try {
        const parent = path.dirname(home);
        const names = listUsers ? listUsers(parent) : fs.readdirSync(parent);
        for (const name of names) {
          const dl = path.join(parent, name, 'Downloads');
          try { if (fs.statSync(dl).isDirectory()) out.add(dl); } catch { /* not a profile */ }
        }
      } catch { /* no access to the user root */ }
    }
  }
  return [...out];
}

// Shallow walk (selfDir + 2 levels) for Swift-RMM single-file bundles.
export function scanCandidates({ dirs = [], depth = 2, readdir = null, stat = null, read = null } = {}) {
  const listDir = readdir || ((d) => fs.readdirSync(d, { withFileTypes: true }));
  const statOf = stat || ((p) => fs.statSync(p));
  const readText = read || ((p) => fs.readFileSync(p, 'utf8'));
  const found = new Map();
  const visited = new Set();
  const visit = (dir, level) => {
    const real = path.resolve(dir);
    if (visited.has(real)) return;
    visited.add(real);
    let entries;
    try { entries = listDir(real); } catch { return; }
    for (const ent of entries) {
      const name = typeof ent === 'string' ? ent : ent.name;
      const full = path.join(real, name);
      let isDir = ent && typeof ent === 'object' && typeof ent.isDirectory === 'function' ? ent.isDirectory() : null;
      let isFile = ent && typeof ent === 'object' && typeof ent.isFile === 'function' ? ent.isFile() : null;
      if (isDir === null || isFile === null) {
        try { const st = statOf(full); isDir = st.isDirectory(); isFile = st.isFile(); } catch { continue; }
      }
      if (isDir) {
        if (level < depth && !name.startsWith('.') && name.toLowerCase() !== 'node_modules' && name.toLowerCase() !== 'appdata') visit(full, level + 1);
        continue;
      }
      if (!isFile || !FILE_RE.test(name)) continue;
      let text = '';
      try { text = readText(full); } catch { continue; }
      if (!isSingleBundle(text)) continue;
      const version = detectVersion(text);
      if (!version) continue;
      const key = full.toLowerCase();
      if (!found.has(key)) found.set(key, { file: full, version });
    }
  };
  for (const d of dirs) if (d) visit(d, 0);
  return [...found.values()];
}

// Pick the newest candidate: higher than current, or (with --force) any other copy of it.
export function pickUpdate(candidates = [], current = '', { force = false, selfFile = '' } = {}) {
  const self = selfFile ? path.resolve(selfFile).toLowerCase() : '';
  let best = null;
  for (const c of candidates) {
    if (!c || !c.file || !c.version) continue;
    const mine = path.resolve(c.file).toLowerCase() === self;
    const cmp = compareVersions(c.version, current);
    if (cmp < 0) continue;
    if (cmp === 0 && (mine || !force)) continue;
    if (!best || compareVersions(c.version, best.version) > 0) best = c;
  }
  return best;
}

// Put the chosen file into the hub folder as Swift-RMM-<version>.cjs (unless it is already there).
export function stageUpdate({ selfFile, candidate, dir = '', copy = fs.copyFileSync, exists = fs.existsSync } = {}) {
  const selfDir = dir || path.dirname(path.resolve(selfFile));
  const cand = path.resolve(candidate.file);
  const self = path.resolve(selfFile);
  if (cand.toLowerCase() === self.toLowerCase()) return { file: self, copied: false };
  if (path.dirname(cand).toLowerCase() === selfDir.toLowerCase()) return { file: cand, copied: false };
  const target = path.join(selfDir, 'Swift-RMM-' + candidate.version + '.cjs');
  if (path.resolve(target).toLowerCase() !== cand.toLowerCase() && !exists(target)) copy(cand, target);
  return { file: target, copied: true };
}

// Arguments for the relaunched hub: the running server's own argv (data/server.json) wins.
export function restartArgs({ args = [], savedArgv = null } = {}) {
  const strip = (list) => {
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a === '--update' || a === '--upgrade' || a === '--check' || a === '--force' || a === '--no-watch-updates') continue;
      if (a === '--background' || a === '--hidden') continue;
      if (a === '--from') { i++; continue; }
      out.push(a);
    }
    return out;
  };
  if (Array.isArray(savedArgv) && savedArgv.length) return strip(savedArgv);
  return strip(args);
}

// Where the relaunched hub's output goes: the current console when there is one,
// otherwise (hidden hub, scheduled task, service) a hub.log file next to it — never a new window.
export function launchStdio({ stdio, logFile, staged, isTTY } = {}) {
  if (stdio) return { stdio, close: () => {} };
  const live = isTTY === undefined ? Boolean(process.stdout && process.stdout.isTTY) : isTTY;
  if (live && !logFile) return { stdio: 'inherit', close: () => {} };
  const file = logFile || path.join(path.dirname(staged && staged.file ? staged.file : '.'), 'hub.log');
  try {
    const fd = fs.openSync(file, 'a');
    return { stdio: ['ignore', fd, fd], close: () => { try { fs.closeSync(fd); } catch { /* ignore */ } } };
  } catch {
    return { stdio: 'ignore', close: () => {} };
  }
}

// Find the newest bundle and either report it (--check) or launch it detached.
export function runUpdate(opts = {}) {
  const log = opts.log || ((m) => console.log(m));
  const selfFile = path.resolve(opts.selfFile || process.argv[1] || 'server.js');
  const readText = opts.readText || ((p) => fs.readFileSync(p, 'utf8'));
  let selfText = '';
  try { selfText = readText(selfFile); } catch { /* unreadable */ }
  const current = opts.current || detectVersion(selfText) || APP_VERSION;
  const dirs = opts.dirs || searchDirs({ selfFile });
  let candidates = [];
  if (opts.from) {
    const fromFile = path.resolve(opts.from);
    try {
      const text = readText(fromFile);
      if (!isSingleBundle(text)) { log(fromFile + ' is not a Swift RMM single-file hub.'); return { action: 'none', code: 1, reason: 'not_single' }; }
      candidates = [{ file: fromFile, version: detectVersion(text) }];
    } catch (e) {
      log('Cannot read ' + fromFile + ': ' + (e && e.message || e));
      return { action: 'none', code: 1, reason: 'unreadable' };
    }
  } else {
    candidates = (opts.scan || scanCandidates)({ dirs });
  }
  const best = pickUpdate(candidates, current, { force: !!opts.force, selfFile });
  if (!best) {
    if (opts.check) { log('Swift RMM ' + current + ' — no newer single-file hub found.'); return { action: 'check', code: 0, current }; }
    log('Swift RMM ' + current + ' is the newest file I can see.');
    log('Download the newest Swift-RMM-*.js from the chat Files panel into Downloads (or the hub folder), then run this again — or just leave the hub running: it picks up new downloads by itself every 15 s.');
    return { action: 'none', code: 1, current };
  }
  if (opts.check) {
    log('Swift RMM ' + current + ' → ' + best.version + ' available: ' + best.file);
    return { action: 'check', code: 0, current, next: best.version, file: best.file };
  }
  if (compareVersions(best.version, current) <= 0 && !opts.force) {
    log('Already on Swift RMM ' + current + '.');
    return { action: 'uptodate', code: 0, current };
  }
  const staged = stageUpdate({ selfFile, candidate: best, dir: opts.stageDir || '', copy: opts.copy, exists: opts.exists });
  const childArgs = restartArgs({ args: opts.args || [], savedArgv: opts.savedArgv || null });
  const spawnImpl = opts.spawnImpl || nodeSpawn;
  const out = launchStdio({ stdio: opts.stdio, logFile: opts.logFile, staged, isTTY: opts.isTTY });
  try {
    const child = spawnImpl(process.execPath, [staged.file, ...childArgs], {
      cwd: path.dirname(staged.file), detached: true, stdio: out.stdio, windowsHide: true,
    });
    if (child && typeof child.unref === 'function') child.unref();
  } catch (e) {
    log('Could not start ' + staged.file + ': ' + (e && e.message || e));
    return { action: 'none', code: 1, reason: 'spawn_failed' };
  } finally {
    out.close();
  }
  log('Swift RMM ' + current + ' → ' + best.version + ': launching ' + staged.file);
  if (opts.exit !== false && typeof process.exit === 'function' && opts.direct !== true) {
    // caller decides when to exit; see runHubUpdate in server.js
  }
  return { action: 'launch', code: 0, file: staged.file, copied: staged.copied, from: current, to: best.version, args: childArgs };
}

// Watch the download folders for a newer single-file hub and call onFound(candidate) once per version.
export function createUpdateWatcher({ dirs = [], current = '', selfFile = '', force = false, intervalMs = 15000, onFound = () => {}, scan = scanCandidates, pick = pickUpdate, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval } = {}) {
  let timer = null;
  let seen = '';
  const check = () => {
    let best = null;
    try { best = pick(scan({ dirs }), current, { force, selfFile }); } catch { return null; }
    if (!best) return null;
    if (best.version === seen) return null;
    seen = best.version;
    onFound(best);
    return best;
  };
  return {
    check,
    start() {
      if (timer) return;
      timer = setIntervalImpl(check, intervalMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    },
    stop() { if (timer) clearIntervalImpl(timer); timer = null; },
  };
}

// Download a newer single-file hub from an update URL. The URL may return the bundle itself,
// a one-line plain-text URL, or a JSON manifest {url|hub}. Saved into `dir` as Swift-RMM-<version>.cjs.
export async function fetchUpdateHub({ url, current = '', dir = '', fetchImpl = fetch, etag = '' } = {}) {
  const get = (u, headers) => fetchImpl(u, { headers: headers || {} });
  const tag = (res) => (res && res.headers && typeof res.headers.get === 'function' && res.headers.get('etag')) || '';
  let res = await get(url, etag ? { 'if-none-match': etag } : null);
  if (res && res.status === 304) return { status: 'uptodate', etag: tag(res) || etag };
  if (!res || !res.ok) return { status: 'error', error: 'HTTP ' + (res ? res.status : 'no response') };
  let text = await res.text();
  let finalEtag = tag(res);
  for (let hop = 0; hop < 2 && !isSingleBundle(text); hop++) {
    const t = String(text).trim();
    let next = '';
    if (/^https?:\/\/\S+$/.test(t)) next = t;
    else {
      try {
        const j = JSON.parse(t);
        if (j && typeof (j.hub || j.url) === 'string') next = String(j.hub || j.url).trim();
      } catch { /* plain text pointer */ }
    }
    if (!/^https?:\/\//i.test(next)) return { status: 'invalid', error: 'not a Swift RMM single-file hub' };
    res = await get(next);
    if (!res || !res.ok) return { status: 'error', error: 'HTTP ' + (res ? res.status : 'no response') };
    text = await res.text();
    finalEtag = '';
  }
  if (!isSingleBundle(text)) return { status: 'invalid', error: 'not a Swift RMM single-file hub' };
  const version = detectVersion(text);
  if (!version) return { status: 'invalid', error: 'no version in the downloaded file' };
  if (compareVersions(version, current) <= 0) return { status: 'uptodate', version, etag: finalEtag };
  if (!dir) return { status: 'newer', version, etag: finalEtag };
  const target = path.join(dir, 'Swift-RMM-' + version + '.cjs');
  if (!fs.existsSync(target)) {
    const tmp = target + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, target);
  }
  return { status: 'newer', version, file: target, etag: finalEtag };
}

// Poll an update URL and hand a newer single-file hub to onFound once per version.
export function createRemoteUpdater({ url = '', getUrl = null, current = '', dir = '', intervalMs = 120000, onFound = () => {}, onError = () => {}, fetchImpl = fetch, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval } = {}) {
  let timer = null;
  let etag = '';
  let seen = '';
  let busy = false;
  let lastError = '';
  let lastTarget = '';
  const check = async () => {
    const target = String((getUrl ? getUrl() : url) || '').trim();
    if (!target || busy) return null;
    if (target !== lastTarget) { lastTarget = target; etag = ''; lastError = ''; }
    busy = true;
    try {
      const r = await fetchUpdateHub({ url: target, current, dir, fetchImpl, etag });
      if (r && r.etag) etag = r.etag;
      if (r && r.status === 'newer' && r.version && r.version !== seen) {
        seen = r.version;
        onFound({ file: r.file, version: r.version });
        return r;
      }
      if (r && (r.status === 'error' || r.status === 'invalid')) {
        if (r.error && r.error !== lastError) { lastError = r.error; onError(r.error); }
      } else if (r) {
        lastError = '';
      }
      return r;
    } catch (e) {
      const msg = (e && e.message) || String(e);
      if (msg !== lastError) { lastError = msg; onError(msg); }
      return { status: 'error', error: msg };
    } finally {
      busy = false;
    }
  };
  return {
    check,
    start() {
      if (timer) return;
      check();
      timer = setIntervalImpl(check, intervalMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    },
    stop() { if (timer) clearIntervalImpl(timer); timer = null; },
  };
}
