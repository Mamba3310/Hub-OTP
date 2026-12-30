import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildBundle, verifyBundle, writeStaged, applyStaged, safeBundlePath, listFiles, sha256Hex, backupDirFor, AGENT_SCOPE, FULL_SCOPE } from '../shared/update.js';
import { bundleUrlFor, fetchBundle, applyAgentUpdate, isServiceManaged, restartAgent, tokenFromServerUrl, holdUrlFor } from '../agent/update.js';
import { upgradeFromBundle, bundleFromDir } from '../scripts/upgrade.js';
import { unpackBundle, checkBundle } from '../scripts/unpack.js';

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swift-update-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function makeTree(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
}

test('buildBundle records sha256 per file and verifyBundle accepts it', (t) => {
  const root = tmpdir(t);
  makeTree(root, { 'agent/agent.js': 'console.log(1);\n', 'shared/protocol.js': 'export const x = 1;\n', 'other/ignored.txt': 'nope' });
  const bundle = buildBundle(root, { version: '0.4.0', now: () => '2026-01-01T00:00:00.000Z' });
  assert.equal(bundle.version, '0.4.0');
  assert.equal(bundle.createdAt, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(bundle.files.map((f) => f.path), ['agent/agent.js', 'shared/protocol.js']);
  assert.equal(bundle.files[0].sha256, sha256Hex(Buffer.from('console.log(1);\n')));
  assert.deepEqual(verifyBundle(bundle, AGENT_SCOPE), { ok: true, errors: [] });
});

test('verifyBundle rejects tampered content, wrong size and paths outside scope', (t) => {
  const root = tmpdir(t);
  makeTree(root, { 'agent/agent.js': 'v1' });
  const bundle = buildBundle(root, { version: '1.0.0' });
  const tampered = JSON.parse(JSON.stringify(bundle));
  tampered.files[0].dataB64 = Buffer.from('v2').toString('base64');
  const bad = verifyBundle(tampered);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes('size mismatch') || e.includes('sha256 mismatch')));

  const escaped = JSON.parse(JSON.stringify(bundle));
  escaped.files.push({ path: '../evil.js', size: 2, sha256: sha256Hex(Buffer.from('hi')), dataB64: Buffer.from('hi').toString('base64') });
  assert.equal(verifyBundle(escaped).ok, false);
  assert.equal(safeBundlePath('../evil.js'), null);
  assert.equal(safeBundlePath('/etc/passwd'), null);
  assert.equal(safeBundlePath('agent/agent.js'), 'agent/agent.js');
  assert.equal(verifyBundle({ version: '1', files: [] }, AGENT_SCOPE).ok, true);
  assert.equal(verifyBundle(null).ok, false);
});

test('writeStaged + applyStaged swap files and keep a backup of the old version', (t) => {
  const live = tmpdir(t);
  makeTree(live, { 'agent/agent.js': 'old agent', 'shared/protocol.js': 'old proto' });
  const source = tmpdir(t);
  makeTree(source, { 'agent/agent.js': 'new agent', 'shared/protocol.js': 'new proto', 'agent/update.js': 'added' });
  const bundle = buildBundle(source, { version: '0.4.0' });
  const staging = path.join(live, '.update-staging');
  writeStaged(bundle, staging, AGENT_SCOPE);
  assert.equal(fs.readFileSync(path.join(staging, 'agent/agent.js'), 'utf8'), 'new agent');
  const backup = backupDirFor(live, '0.3.0', '2026-01-02');
  const res = applyStaged(staging, live, backup);
  assert.equal(fs.readFileSync(path.join(live, 'agent/agent.js'), 'utf8'), 'new agent');
  assert.equal(fs.readFileSync(path.join(live, 'agent/update.js'), 'utf8'), 'added');
  assert.equal(fs.readFileSync(path.join(backup, 'agent/agent.js'), 'utf8'), 'old agent');
  assert.deepEqual(res.applied.sort(), ['agent/agent.js', 'agent/update.js', 'shared/protocol.js']);
  assert.deepEqual(res.backedUp.sort(), ['agent/agent.js', 'shared/protocol.js']);
  // No stray temp files after the swap.
  assert.equal(listFiles(live, ['agent']).some((p) => p.includes('.tmp-')), false);
});

test('writeStaged rejects a tampered bundle without writing anything', (t) => {
  const root = tmpdir(t);
  makeTree(root, { 'agent/a.js': 'x' });
  const bundle = buildBundle(root, { version: '1.0.0' });
  bundle.files[0].dataB64 = Buffer.from('y').toString('base64');
  const staging = path.join(root, 'stage');
  assert.throws(() => writeStaged(bundle, staging), /bundle rejected/);
  assert.equal(fs.existsSync(staging), false);
});

test('bundleUrlFor maps ws/wss server URLs to the HTTP bundle endpoint and keeps the token', () => {
  assert.equal(bundleUrlFor('ws://localhost:8787/ws'), 'http://localhost:8787/api/update/bundle?scope=agent');
  assert.equal(bundleUrlFor('wss://rmm.example.com/ws?token=abc'), 'https://rmm.example.com/api/update/bundle?scope=agent&token=abc');
  assert.equal(bundleUrlFor('ws://10.0.0.5:8787/ws?token=t', { scope: 'full' }), 'http://10.0.0.5:8787/api/update/bundle?scope=full&token=t');
  assert.equal(tokenFromServerUrl('ws://h:8787/ws?token=xyz'), 'xyz');
  assert.equal(tokenFromServerUrl('ws://h:8787/ws'), '');
  assert.equal(holdUrlFor('wss://rmm.example.com/ws?token=abc', 'n1'), 'https://rmm.example.com/api/hold?node=n1&token=abc');
  assert.equal(holdUrlFor('ws://10.0.0.5:8787/ws', 'n2'), 'http://10.0.0.5:8787/api/hold?node=n2');
});

test('fetchBundle downloads and verifies; applyAgentUpdate writes the new files to a live tree', async (t) => {
  const source = tmpdir(t);
  makeTree(source, { 'agent/agent.js': 'v2 agent', 'shared/protocol.js': 'v2 proto' });
  const bundle = buildBundle(source, { version: '0.4.0' });
  const live = tmpdir(t);
  makeTree(live, { 'agent/agent.js': 'v1 agent', 'shared/protocol.js': 'v1 proto', 'package.json': '{"version":"0.3.0"}' });
  const calls = [];
  const fetchImpl = async (url) => { calls.push(url); return { ok: true, status: 200, json: async () => bundle }; };
  const got = await fetchBundle('ws://console:8787/ws?token=tk', { fetchImpl });
  assert.equal(got.version, '0.4.0');
  assert.equal(calls[0], 'http://console:8787/api/update/bundle?scope=agent&token=tk');
  const res = applyAgentUpdate({ root: live, bundle: got });
  assert.equal(res.to, undefined);
  assert.equal(res.version, '0.4.0');
  assert.equal(res.fromVersion, '0.3.0');
  assert.equal(fs.readFileSync(path.join(live, 'agent/agent.js'), 'utf8'), 'v2 agent');
  assert.equal(fs.existsSync(path.join(live, '.update-staging')), false);
  const backup = path.join(res.backupDir, 'agent/agent.js');
  assert.equal(fs.readFileSync(backup, 'utf8'), 'v1 agent');

  // HTTP errors surface as a thrown error.
  await assert.rejects(() => fetchBundle('ws://console:8787/ws', { fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }) }), /HTTP 401/);
});

test('isServiceManaged detects systemd; restartAgent spawns detached only when unmanaged', () => {
  assert.equal(isServiceManaged({ INVOCATION_ID: 'abc' }), true);
  assert.equal(isServiceManaged({ SWIFT_RMM_SERVICE: '1' }), true);
  assert.equal(isServiceManaged({}), false);
  assert.deepEqual(restartAgent({ env: { INVOCATION_ID: 'x' } }), { mode: 'service' });
  let spawned = null;
  let unrefed = false;
  const res = restartAgent({
    env: {}, execPath: 'node', argv: ['node', 'agent/agent.js', '--name', 'PC'], cwd: '/x',
    spawnImpl: (cmd, args, opts) => { spawned = { cmd, args, opts }; return { pid: 4242, unref() { unrefed = true; } }; },
  });
  assert.deepEqual(res, { mode: 'respawn', pid: 4242 });
  assert.equal(unrefed, true);
  assert.equal(spawned.cmd, 'node');
  assert.deepEqual(spawned.args, ['agent/agent.js', '--name', 'PC']);
  assert.equal(spawned.opts.detached, true);
});

test('upgradeFromBundle swaps a full server tree, skips when current, and builds a bundle from a dir', (t) => {
  const live = tmpdir(t);
  makeTree(live, { 'server.js': 'old server', 'public/index.html': 'old ui', 'package.json': '{"version":"0.3.0"}' });
  const src = tmpdir(t);
  makeTree(src, { 'server.js': 'new server', 'public/index.html': 'new ui', 'agent/agent.js': 'agent', 'package.json': '{"version":"0.4.0"}' });
  const bundle = bundleFromDir(src, { version: '0.4.0' });
  assert.equal(bundle.files.length, 4);

  const res = upgradeFromBundle({ root: live, bundle, currentVersion: '0.3.0' });
  assert.equal(res.changed, true);
  assert.equal(res.from, '0.3.0');
  assert.equal(res.to, '0.4.0');
  assert.equal(fs.readFileSync(path.join(live, 'server.js'), 'utf8'), 'new server');
  assert.equal(fs.readFileSync(path.join(res.backupDir, 'server.js'), 'utf8'), 'old server');

  const same = upgradeFromBundle({ root: live, bundle, currentVersion: '0.4.0' });
  assert.equal(same.changed, false);
  const forced = upgradeFromBundle({ root: live, bundle, currentVersion: '0.4.0', force: true });
  assert.equal(forced.changed, true);

  const bad = { version: '9.0.0', files: [{ path: 'server.js', size: 1, sha256: 'nope', dataB64: Buffer.from('x').toString('base64') }] };
  assert.throws(() => upgradeFromBundle({ root: live, bundle: bad, force: true }), /bundle rejected/);
});

test('unpackBundle installs a full bundle into an empty folder and rejects tampering', (t) => {
  const src = tmpdir(t);
  makeTree(src, { 'server.js': '// hub\n', 'agent/agent.js': '// agent\n', 'shared/protocol.js': 'export const v = 1;\n', 'public/index.html': '<html></html>\n', 'package.json': '{"version":"0.6.0"}' });
  const bundle = buildBundle(src, { version: '0.6.0', scopes: FULL_SCOPE });
  const fresh = tmpdir(t);
  const res = unpackBundle({ root: fresh, bundle });
  assert.equal(res.version, '0.6.0');
  assert.equal(fs.readFileSync(path.join(fresh, 'agent/agent.js'), 'utf8'), '// agent\n');
  assert.equal(fs.readFileSync(path.join(fresh, 'package.json'), 'utf8'), '{"version":"0.6.0"}');
  assert.deepEqual(checkBundle(bundle), { ok: true, errors: [] });

  const tampered = { ...bundle, files: bundle.files.map((f, i) => (i === 0 ? { ...f, sha256: 'bad' } : f)) };
  assert.equal(checkBundle(tampered).ok, false);
  assert.throws(() => unpackBundle({ root: tmpdir(t), bundle: tampered }), /bundle rejected/);
  const escape = { version: '9', files: [{ path: '../outside.js', size: 1, sha256: sha256Hex(Buffer.from('x')), dataB64: Buffer.from('x').toString('base64') }] };
  assert.equal(checkBundle(escape).ok, false);
});
