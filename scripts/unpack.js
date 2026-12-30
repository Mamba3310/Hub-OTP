#!/usr/bin/env node
// Standalone unpacker for a Swift RMM JSON bundle. Unlike scripts/upgrade.js it has no
// imports from shared/, so it works on an empty folder that holds only this file and the bundle.
// Usage: node scripts/unpack.js --from dist/swift-rmm-0.6.0.json [--root .] [--check]
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCOPES = ['agent', 'shared', 'server', 'server.js', 'public', 'scripts', 'package.json'];

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function safePath(rel) {
  const p = String(rel || '').replace(/\\/g, '/');
  if (!p || p.startsWith('/') || /^[a-zA-Z]:/.test(p) || p.split('/').includes('..')) return null;
  const allowed = SCOPES.some((s) => p === s || p.startsWith(s + '/'));
  return allowed ? p : null;
}

export function checkBundle(bundle) {
  const errors = [];
  if (!bundle || typeof bundle !== 'object' || !Array.isArray(bundle.files)) {
    return { ok: false, errors: ['bundle is not an object with files[]'] };
  }
  const seen = new Set();
  for (const f of bundle.files) {
    const p = safePath(f && f.path);
    if (!p) { errors.push('unsafe path: ' + String(f && f.path)); continue; }
    if (seen.has(p)) { errors.push('duplicate path: ' + p); continue; }
    seen.add(p);
    let buf;
    try { buf = Buffer.from(String(f.dataB64 || ''), 'base64'); } catch { errors.push('bad base64: ' + p); continue; }
    if (buf.length !== f.size) { errors.push('size mismatch: ' + p); continue; }
    if (sha256Hex(buf) !== f.sha256) { errors.push('sha256 mismatch: ' + p); continue; }
  }
  return errors.length ? { ok: false, errors } : { ok: true, errors: [] };
}

export function unpackBundle({ root, bundle, check = false } = {}) {
  if (!root) throw new Error('root required');
  const res = checkBundle(bundle);
  if (!res.ok) throw new Error('bundle rejected: ' + res.errors[0]);
  const applied = [];
  for (const f of bundle.files) {
    const rel = safePath(f.path);
    const target = path.join(root, rel);
    const data = Buffer.from(f.dataB64, 'base64');
    if (check) {
      let same = false;
      try { same = fs.readFileSync(target).toString('base64') === f.dataB64; } catch { /* missing */ }
      applied.push({ path: rel, action: same ? 'same' : 'would-write' });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
    applied.push({ path: rel, action: 'written' });
  }
  return { version: bundle.version, applied };
}

function parseArgs(argv) {
  const out = { from: null, root: process.cwd(), check: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--from') out.from = argv[++i];
    else if (a === '--root') out.root = argv[++i];
    else if (a === '--check') out.check = true;
  }
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.from) {
    console.error('usage: node scripts/unpack.js --from <bundle.json> [--root .] [--check]');
    process.exit(2);
  }
  const from = args.from;
  const src = /^https?:\/\//i.test(from) ? from : path.resolve(process.cwd(), from);
  const raw = /^https?:\/\//i.test(src)
    ? await (await fetch(src)).json()
    : JSON.parse(fs.readFileSync(src, 'utf8'));
  const targetRoot = path.resolve(args.root);
  const result = unpackBundle({ root: targetRoot, bundle: raw, check: args.check });
  console.log('swift-rmm ' + result.version + (args.check ? ' (check)' : ' unpacked') + ' -> ' + targetRoot);
  for (const a of result.applied) console.log('  ' + a.action.padEnd(10) + ' ' + a.path);
  console.log(result.applied.length + ' files');
}
