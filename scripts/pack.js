// Packs the whole Swift RMM tree (server + console + agent) into one versioned JSON bundle.
// Usage: node scripts/pack.js  ->  dist/swift-rmm-<version>.json
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBundle, FULL_SCOPE, verifyBundle } from '../shared/update.js';
import { APP_VERSION } from '../shared/protocol.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function pack(outputDir = path.join(ROOT, 'dist')) {
  const bundle = buildBundle(ROOT, { version: APP_VERSION, scopes: FULL_SCOPE });
  const check = verifyBundle(bundle, FULL_SCOPE);
  if (!check.ok) throw new Error('packed bundle failed verification: ' + check.errors[0]);
  fs.mkdirSync(outputDir, { recursive: true });
  const file = path.join(outputDir, 'swift-rmm-' + APP_VERSION + '.json');
  fs.writeFileSync(file, JSON.stringify(bundle));
  return { file, bytes: fs.statSync(file).size, files: bundle.files.length, version: APP_VERSION };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = pack();
  console.log('packed ' + out.version + ': ' + out.files + ' files, ' + (out.bytes / 1024).toFixed(1) + ' KiB -> ' + path.relative(ROOT, out.file));
}
