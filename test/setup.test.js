import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSetupCmd, extractBundleFromCmd, MARKER } from '../scripts/make-setup.js';

const sample = () => ({
  format: 1,
  version: '9.9.9',
  scope: 'shared',
  files: [
    { path: 'shared/a.js', size: 4, sha256: 'x', dataB64: Buffer.from('test').toString('base64') },
    { path: 'scripts/unpack.js', size: 3, sha256: 'y', dataB64: Buffer.from('hey').toString('base64') },
  ],
});

test('setup cmd embeds every file after the marker', () => {
  const cmd = buildSetupCmd(sample());
  assert.ok(cmd.startsWith('@echo off'));
  assert.ok(cmd.includes(MARKER));
  const back = extractBundleFromCmd(cmd);
  assert.equal(back.version, '9.9.9');
  assert.deepEqual(back.files.map((f) => f.path), ['shared/a.js', 'scripts/unpack.js']);
  assert.equal(Buffer.from(back.files[0].dataB64, 'base64').toString(), 'test');
});

test('setup cmd splits the payload into batch-safe lines', () => {
  const big = sample();
  big.files[0].dataB64 = Buffer.alloc(30000, 1).toString('base64');
  big.files[0].size = 30000;
  const cmd = buildSetupCmd(big);
  assert.ok(cmd.split('\r\n').every((l) => l.length < 8191));
  assert.equal(extractBundleFromCmd(cmd).files[0].size, 30000);
});

test('setup cmd header stays before the marker and never echoes the bundle', () => {
  const cmd = buildSetupCmd(sample());
  const head = cmd.slice(0, cmd.lastIndexOf(MARKER));
  assert.ok(head.includes('powershell -NoProfile -ExecutionPolicy Bypass'));
  assert.ok(head.includes('exit /b 0'));
  assert.ok(!head.includes('BUNDLE_BODY'));
});

test('setup cmd auto-starts the hub and opens the console', () => {
  const cmd = buildSetupCmd(sample());
  const head = cmd.slice(0, cmd.lastIndexOf(MARKER));
  assert.ok(head.includes('where node'));
  assert.ok(head.includes('winget install OpenJS.NodeJS.LTS'));
  assert.ok(head.includes("Start-Process 'http://localhost:8787'"));
  assert.ok(head.includes('node server.js'));
});

test('extract rejects a truncated download', () => {
  assert.throws(() => extractBundleFromCmd('@echo off\r\nno marker here'), /marker missing/);
});

test('shipped setup file matches the current bundle when present', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
  const cmdPath = path.resolve('dist/Swift-RMM-' + pkg.version + '-Setup.cmd');
  const bundlePath = path.resolve('dist/swift-rmm-' + pkg.version + '.json');
  if (!fs.existsSync(cmdPath) || !fs.existsSync(bundlePath)) return;
  const embedded = extractBundleFromCmd(fs.readFileSync(cmdPath, 'latin1'));
  const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
  assert.equal(embedded.version, bundle.version);
  assert.deepEqual(embedded.files.map((f) => f.path), bundle.files.map((f) => f.path));
  assert.equal(os.tmpdir().length > 0, true);
});
