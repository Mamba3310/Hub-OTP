// Upgrades a Swift RMM install from a source tree or JSON bundle, with a backup of the old files.
// Usage:
//   node scripts/upgrade.js --from dist/swift-rmm-0.3.0.json [--root .] [--restart] [--check] [--force]
//   node scripts/upgrade.js --from http://console:8787/api/update/bundle?scope=full --restart
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildBundle, verifyBundle, writeStaged, applyStaged, backupDirFor, FULL_SCOPE } from '../shared/update.js';
import { APP_VERSION, compareVersions } from '../shared/protocol.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function loadBundle(source, { fetchImpl = fetch } = {}) {
  if (/^https?:\/\//i.test(source)) {
    const res = await fetchImpl(source, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error('download failed: HTTP ' + res.status);
    return await res.json();
  }
  return JSON.parse(fs.readFileSync(source, 'utf8'));
}

// Verify + apply a bundle to root. Returns {changed, from, to, applied, backupDir}.
export function upgradeFromBundle({ root = ROOT, bundle, currentVersion = null, force = false } = {}) {
  const check = verifyBundle(bundle, FULL_SCOPE);
  if (!check.ok) throw new Error('bundle rejected: ' + check.errors[0]);
  const from = currentVersion || readVersion(root);
  if (!force && compareVersions(bundle.version, from) <= 0) {
    return { changed: false, from, to: bundle.version, applied: [], backupDir: null };
  }
  const stagingDir = path.join(root, '.update-staging');
  writeStaged(bundle, stagingDir, FULL_SCOPE);
  const backupDir = backupDirFor(root, from);
  const result = applyStaged(stagingDir, root, backupDir);
  fs.rmSync(stagingDir, { recursive: true, force: true });
  return { changed: true, from, to: bundle.version, applied: result.applied, backupDir };
}

// Pull the files of a directory root into a bundle (for "upgrade from a newer source folder").
export function bundleFromDir(dir, { version, scopes = FULL_SCOPE } = {}) {
  return buildBundle(dir, { version, scopes });
}

export function readVersion(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version || APP_VERSION; } catch { return APP_VERSION; }
}

export function restartServer({ root = ROOT, spawnImpl = spawn, kill = process.kill, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  // server.js records its own argv in data/server.json; stop that pid (if alive) and relaunch detached.
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(path.join(root, 'data', 'server.json'), 'utf8')); } catch { /* no record */ }
  const argv = saved && Array.isArray(saved.argv) ? saved.argv : [];
  let stopped = false;
  if (saved && saved.pid && saved.pid !== process.pid) {
    try { kill(saved.pid, 'SIGTERM'); stopped = true; } catch { /* already gone */ }
  }
  const child = spawnImpl(process.execPath, [path.join(root, 'server.js'), ...argv], {
    cwd: root, detached: true, stdio: 'ignore', windowsHide: true,
  });
  if (child && typeof child.unref === 'function') child.unref();
  return { stopped, pid: child && child.pid, argv };
}

function parseArgs(argv) {
  const out = { from: '', root: ROOT, restart: false, check: false, force: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--from') out.from = next() || '';
    else if (a === '--root') out.root = path.resolve(next() || '.');
    else if (a === '--restart') out.restart = true;
    else if (a === '--check') out.check = true;
    else if (a === '--force') out.force = true;
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node scripts/upgrade.js --from <bundle.json | https://.../api/update/bundle?scope=full> [--root DIR] [--restart] [--check] [--force]');
      console.log('  --check    only report whether the bundle is newer (no files changed)');
      console.log('  --restart  stop the running server (pid in data/server.json) and start it again');
      process.exit(0);
    }
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv);
  if (!opts.from) { console.error('error: --from <bundle.json | url> is required (see --help)'); process.exit(2); }
  const bundle = await loadBundle(opts.from);
  const check = verifyBundle(bundle, FULL_SCOPE);
  if (!check.ok) { console.error('bundle rejected: ' + check.errors.join('; ')); process.exit(1); }
  const current = readVersion(opts.root);
  const newer = compareVersions(bundle.version, current) > 0;
  if (opts.check || (!newer && !opts.force)) {
    console.log('installed ' + current + ', bundle ' + bundle.version + ' — ' + (newer ? 'upgrade available' : 'already current'));
    process.exit(0);
  }
  const res = upgradeFromBundle({ root: opts.root, bundle, currentVersion: current, force: opts.force });
  console.log('upgraded ' + res.from + ' -> ' + res.to + ': ' + res.applied.length + ' files');
  console.log('backup of previous files: ' + res.backupDir);
  if (opts.restart) {
    const r = restartServer({ root: opts.root });
    console.log((r.stopped ? 'stopped old server, ' : '') + 'started server pid ' + r.pid);
  } else {
    console.log('restart the server to load the new version (npm start), or re-run with --restart');
  }
}
