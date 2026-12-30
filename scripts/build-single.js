#!/usr/bin/env node
// Single-file build: dist/Swift-RMM.cjs = whole hub (server + hub + ws + shared modules +
// console page + agent files for remote PCs) in ONE .cjs file. No folders, no unpack step:
//   node Swift-RMM.cjs --token SECRET --public-url https://<name>.ts.net
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

export const EMBED_SCOPES = ['server.js', 'package.json', 'server', 'shared', 'agent', 'public', 'scripts', 'liveface'];

// Rewrite one ESM module into a function body that returns its exports object.
export function transformModule(id, src) {
  const exportsMap = [];
  let out = String(src).replace(/^#!.*\r?\n/, '');
  out = out.replace(/^import\s+([^\n;]+?)\s+from\s+['"]([^'"]+)['"];?\s*$/gm, (m, spec, from) => {
    const req = from.startsWith('node:') ? 'require(' + JSON.stringify(from) + ')' : '__m(' + JSON.stringify(relKey(id, from)) + ')';
    spec = spec.trim();
    const named = (s) => 'const { ' + s.replace(/\s+as\s+/g, ': ').trim() + ' } = ' + req + ';';
    if (spec.startsWith('{')) return named(spec.slice(1, -1));
    if (/^[A-Za-z_$][\w$]*$/.test(spec)) return 'const ' + spec + ' = ' + req + ';';
    const mixed = spec.match(/^([A-Za-z_$][\w$]*)\s*,\s*\{([^}]*)\}$/);
    if (mixed) return 'const ' + mixed[1] + ' = ' + req + ';\n' + named(mixed[2]);
    throw new Error('unsupported import in ' + id + ': ' + spec);
  });
  out = out.replace(/^export\s+(async\s+)?(function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm, (m, asyncKw, kind, name) => {
    exportsMap.push([name, name]);
    return (asyncKw || '') + kind + ' ' + name;
  });
  out = out.replace(/^export\s+\{([^}]*)\};?\s*$/gm, (m, inner) => {
    for (const part of inner.split(',')) {
      const t = part.trim();
      if (!t) continue;
      const mm = t.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
      if (!mm) throw new Error('unsupported export in ' + id + ': ' + t);
      exportsMap.push([mm[2] || mm[1], mm[1]]);
    }
    return '';
  });
  if (/^export\s/m.test(out)) throw new Error('unhandled export in ' + id);
  const entries = exportsMap.map(([as, local]) => JSON.stringify(as) + ': ' + local).join(', ');
  return out.trimEnd() + '\nreturn { ' + entries + ' };';
}

export function relKey(fromKey, spec) {
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromKey), spec)).replace(/^\.\//, '');
}

export const EXTRA_MODULES = ['liveface/obs.mjs'];

function moduleIds(root, entry = 'server.js') {
  const seen = new Set();
  const visit = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    const src = fs.readFileSync(path.join(root, id), 'utf8');
    const re = /^import\s+[^\n;]+?\s+from\s+['"]([^'"]+)['"]/gm;
    let m;
    while ((m = re.exec(src))) if (m[1].startsWith('.')) visit(relKey(id, m[1]));
  };
  visit(entry);
  for (const extra of EXTRA_MODULES) {
    try { fs.statSync(path.join(root, extra)); visit(extra); } catch { /* optional module */ }
  }
  return [...seen].sort();
}

function walkEmbed(root, rel, out) {
  const full = path.join(root, rel);
  let stat;
  try { stat = fs.statSync(full); } catch { return; }
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(full).sort()) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      walkEmbed(root, rel + '/' + name, out);
    }
  } else if (stat.isFile()) {
    out[rel] = fs.readFileSync(full).toString('base64');
  }
}

export function buildSingle(root) {
  const ids = moduleIds(root);
  const embed = {};
  for (const scope of EMBED_SCOPES) walkEmbed(root, scope, embed);
  const packed = zlib.deflateSync(Buffer.from(JSON.stringify(embed), 'utf8'), { level: 9 }).toString('base64');
  const parts = [];
  parts.push('#!/usr/bin/env node');
  parts.push("'use strict';");
  let singleVersion = '';
  try { singleVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version || ''; } catch { /* no package.json */ }
  parts.push('// Swift RMM single-file hub - built ' + new Date().toISOString() + '. No folders needed, nothing to unpack.');
  if (singleVersion) parts.push('// swift-rmm single version: ' + singleVersion);
  // Works as a .cjs (CommonJS) AND as a .js inside a "type":"module" folder: fall back to process.getBuiltinModule.
  parts.push('var require = (typeof require === "function" && require) || function (id) { if (typeof process.getBuiltinModule === "function") return process.getBuiltinModule(id); throw new Error("Swift RMM needs Node 22.3+ or rename this file to .cjs"); };');
  parts.push('const __path = require("node:path");');
  parts.push('const __url = require("node:url");');
  parts.push('const __zlib = require("node:zlib");');
  parts.push('const __EMBED_B64 = "' + packed + '";');
  parts.push('globalThis.__SWIFT_RMM_EMBED__ = JSON.parse(__zlib.inflateSync(Buffer.from(__EMBED_B64, "base64")).toString("utf8"));');
  parts.push('globalThis.__SWIFT_RMM_EMBED_ROOT__ = __path.dirname(__path.resolve(process.argv[1] || "."));');
  parts.push('const __ENTRY_URL__ = __url.pathToFileURL(__path.resolve(process.argv[1] || ".")).href;');
  parts.push('const __defs = {};');
  parts.push('const __cache = {};');
  parts.push('function __m(key) {');
  parts.push('  if (__cache[key]) return __cache[key];');
  parts.push('  const def = __defs[key];');
  parts.push('  if (!def) throw new Error("missing bundled module: " + key);');
  parts.push('  __cache[key] = def();');
  parts.push('  return __cache[key];');
  parts.push('}');
  parts.push('globalThis.__SWIFT_RMM_MODULE__ = __m;');
  for (const id of ids) {
    const src = fs.readFileSync(path.join(root, id), 'utf8').replace(/import\.meta\.url/g, '__ENTRY_URL__');
    parts.push('__defs[' + JSON.stringify(id) + '] = function () {');
    parts.push(transformModule(id, src));
    parts.push('};');
  }
  parts.push('__m("server.js");');
  return parts.join('\n') + '\n';
}

export function writeSingle(root, outFile = path.join(root, 'dist', 'Swift-RMM.cjs')) {
  const code = buildSingle(root);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, code);
  return { outFile, bytes: Buffer.byteLength(code) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const out = writeSingle(root, process.argv[2] ? path.resolve(process.argv[2]) : undefined);
  const rootCopy = path.join(root, 'Swift-RMM.cjs');
  fs.copyFileSync(out.outFile, rootCopy);
  console.log('wrote ' + path.relative(root, out.outFile) + ' (' + Math.round(out.bytes / 1024) + ' KB) and Swift-RMM.cjs');
}
