// Update bundles: build, verify and apply file trees (agent + server). Zero deps, Node ESM.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const AGENT_SCOPE = ['agent', 'shared'];
export const FULL_SCOPE = ['agent', 'shared', 'server', 'server.js', 'public', 'scripts', 'liveface', 'package.json'];

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

// Walk a scope entry (file or directory) under root; returns sorted relative POSIX paths.
// Single-file build: every bundled file also lives in memory (globalThis.__SWIFT_RMM_EMBED__),
// so bundles for agents are built from that map instead of walking folders on disk.
function embedKey(rel) {
  const embed = globalThis.__SWIFT_RMM_EMBED__;
  return embed && Object.prototype.hasOwnProperty.call(embed, rel) ? embed[rel] : null;
}

function inScopes(rel, scopes) {
  return scopes.some((s) => {
    const clean = String(s).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    return clean === '' || rel === clean || rel.startsWith(clean + '/');
  });
}

function useEmbed(root) {
  return !!(globalThis.__SWIFT_RMM_EMBED__ && globalThis.__SWIFT_RMM_EMBED_ROOT__ === root);
}

export function listFiles(root, scopes = AGENT_SCOPE) {
  if (useEmbed(root)) return Object.keys(globalThis.__SWIFT_RMM_EMBED__).filter((rel) => inScopes(rel, scopes)).sort();
  const out = [];
  const walk = (rel) => {
    const full = rel ? path.join(root, rel) : root;
    let stat;
    try { stat = fs.statSync(full); } catch { return; }
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(full).sort()) {
        if (name === 'node_modules' || name.startsWith('.')) continue;
        walk(rel ? rel + '/' + name : name);
      }
    } else if (stat.isFile() && rel) {
      if (rel.endsWith('.tmp') || rel.includes('/.update-backup/')) return;
      out.push(rel);
    }
  };
  for (const scope of scopes) walk(scope.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''));
  return [...new Set(out)].sort();
}

// Build a JSON-serialisable bundle: {version, scope, files: [{path, size, sha256, dataB64}]}.
export function buildBundle(root, { version, scopes = AGENT_SCOPE, now = () => new Date().toISOString() } = {}) {
  if (!version) throw new Error('version required');
  const files = listFiles(root, scopes).map((rel) => {
    const mem = useEmbed(root) ? embedKey(rel) : null;
    const data = mem ? Buffer.from(mem, 'base64') : fs.readFileSync(path.join(root, rel));
    return { path: rel, size: data.length, sha256: sha256Hex(data), dataB64: data.toString('base64') };
  });
  return {
    format: 1, version: String(version), scope: scopes.join(','),
    createdAt: now(), files,
  };
}

// Allowed bundle paths: relative, forward slashes, no traversal, only inside the bundle's scopes.
export function safeBundlePath(rel, scopes = AGENT_SCOPE) {
  const p = String(rel || '').replace(/\\/g, '/');
  if (!p || p.startsWith('/') || /^[a-zA-Z]:/.test(p) || p.split('/').includes('..')) return null;
  const allowed = p === scopes.join(',') || scopes.some((s) => p === s || p.startsWith(s + '/'));
  return allowed ? p : null;
}

// Verify a bundle's files against their recorded sha256/size. Returns {ok, errors[]}.
export function verifyBundle(bundle, scopes = AGENT_SCOPE) {
  const errors = [];
  if (!bundle || typeof bundle !== 'object' || !Array.isArray(bundle.files)) {
    return { ok: false, errors: ['bundle is not an object with files[]'] };
  }
  if (!bundle.version) errors.push('bundle has no version');
  for (const f of bundle.files) {
    if (!f || typeof f.path !== 'string') { errors.push('file entry without path'); continue; }
    if (!safeBundlePath(f.path, scopes)) { errors.push('path outside scope: ' + f.path); continue; }
    let data;
    try { data = Buffer.from(String(f.dataB64 || ''), 'base64'); } catch { errors.push('bad base64: ' + f.path); continue; }
    if (data.length !== f.size) errors.push('size mismatch: ' + f.path);
    if (sha256Hex(data) !== f.sha256) errors.push('sha256 mismatch: ' + f.path);
  }
  return { ok: errors.length === 0, errors };
}

// Stage a verified bundle into <stagingDir> preserving relative paths. Returns written files.
export function writeStaged(bundle, stagingDir, scopes = AGENT_SCOPE) {
  const check = verifyBundle(bundle, scopes);
  if (!check.ok) throw new Error('bundle rejected: ' + check.errors[0]);
  fs.rmSync(stagingDir, { recursive: true, force: true });
  for (const f of bundle.files) {
    const dest = path.join(stagingDir, f.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(f.dataB64, 'base64'));
  }
  fs.writeFileSync(path.join(stagingDir, '.bundle-version'), String(bundle.version) + '\n');
  return bundle.files.map((f) => f.path);
}

// Copy staged files over root, backing up the previous copy to <backupDir>. Restores on write failure.
export function applyStaged(stagingDir, root, backupDir) {
  const staged = listFiles(stagingDir, ['']);
  const applied = [];
  const backedUp = [];
  try {
    for (const rel of staged) {
      if (rel === '.bundle-version') continue;
      const src = path.join(stagingDir, rel);
      const dest = path.join(root, rel);
      if (fs.existsSync(dest)) {
        const bak = path.join(backupDir, rel);
        fs.mkdirSync(path.dirname(bak), { recursive: true });
        fs.copyFileSync(dest, bak);
        backedUp.push(rel);
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const tmp = dest + '.tmp-' + process.pid;
      fs.copyFileSync(src, tmp);
      fs.renameSync(tmp, dest);
      applied.push(rel);
    }
  } catch (e) {
    // Roll back what was written from backup, drop newly created files.
    for (const rel of applied) {
      const dest = path.join(root, rel);
      const bak = path.join(backupDir, rel);
      try {
        if (fs.existsSync(bak)) fs.copyFileSync(bak, dest);
        else fs.rmSync(dest, { force: true });
      } catch { /* best effort */ }
    }
    throw e;
  }
  return { applied, backedUp };
}

export function backupDirFor(root, fromVersion, stamp = new Date().toISOString().replace(/[:.]/g, '-')) {
  return path.join(root, '.update-backup', (fromVersion || 'unknown') + '-' + stamp);
}
