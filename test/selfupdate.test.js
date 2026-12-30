import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { detectVersion, isSingleBundle, scanCandidates, pickUpdate, stageUpdate, restartArgs, runUpdate, createUpdateWatcher, fetchUpdateHub, createRemoteUpdater, launchStdio } from '../shared/selfupdate.js';
import { createServer, shutdownExistingHub, listenWithTakeover } from '../server.js';
import { APP_VERSION } from '../shared/protocol.js';

function fakeSingle(version) {
  return [
    '#!/usr/bin/env node',
    "const __code = 'globalThis.__SWIFT_RMM_EMBED__ = 1;';",
    'const __defs = {}; const __x = "' + '__defs[' + '";',
    "export const APP_VERSION = '" + version + "';",
    '',
  ].join('\n');
}

function tmpDir(prefix = 'swift-selfupd-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const port = srv.address().port; srv.close(() => resolve(port)); });
  });
}

test('end-to-end: node Swift-RMM.cjs --update --from newer.js swaps to the new hub and keeps serving the same port', async (t) => {
  const SINGLE = path.resolve('dist/Swift-RMM.cjs');
  const dir = tmpDir();
  const dl = tmpDir();
  const port = await freePort();
  let childPid = 0;
  t.after(() => {
    try { if (childPid) process.kill(childPid, 'SIGKILL'); } catch { /* gone */ }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dl, { recursive: true, force: true });
  });
  const text = fs.readFileSync(SINGLE, 'utf8');
  const current = detectVersion(text);
  const nextVersion = current.replace(/(\d+)$/, (n) => String(Number(n) + 1));
  fs.writeFileSync(path.join(dir, 'Swift-RMM.cjs'), text);
  const newer = path.join(dl, 'Swift-RMM-' + nextVersion + '.js');
  fs.writeFileSync(newer, text.split(current).join(nextVersion));
  const dataFile = path.join(dir, 'data', 'state.json');
  const chain = [process.execPath, path.join(dir, 'Swift-RMM.cjs'), '--update', '--from', newer, '--port', String(port), '--token', 'tok', '--data', dataFile];
  const { spawn } = await import('node:child_process');
  const parent = spawn(chain[0], chain.slice(1), { cwd: dir, stdio: 'ignore' });
  const exitCode = await new Promise((res) => parent.on('exit', (c) => res(c)));
  assert.equal(exitCode, 0);
  assert.ok(fs.existsSync(path.join(dir, 'Swift-RMM-' + nextVersion + '.cjs')), 'new file staged in the hub folder');
  let health = null;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + port + '/api/health?token=tok');
      if (r.ok) { health = await r.json(); break; }
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(health && health.ok, 'new hub did not come up on port ' + port);
  assert.equal(health.version, nextVersion);
  try { childPid = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'server.json'), 'utf8')).pid; } catch { /* ignore */ }
});

test('detectVersion reads the single-file marker, APP_VERSION and JSON bundles', () => {
  assert.equal(detectVersion("// swift-rmm single version: 1.2.3\n"), '1.2.3');
  assert.equal(detectVersion("export const APP_VERSION = '0.6.7';"), '0.6.7');
  assert.equal(detectVersion('{"version": "9.9.9", "files": []}'), '9.9.9');
  assert.equal(detectVersion('nothing here'), '');
  assert.equal(isSingleBundle(fakeSingle('1.0.0')), true);
  assert.equal(isSingleBundle('export const APP_VERSION = "1.0.0";'), false);
});

test('Swift-RMM.js also runs as ES module inside a "type":"module" folder', async () => {
  const SINGLE = path.resolve('dist/Swift-RMM.cjs');
  if (!fs.existsSync(SINGLE)) return;
  const dir = tmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', type: 'module' }));
    fs.copyFileSync(SINGLE, path.join(dir, 'Swift-RMM.js'));
    const { spawnSync } = await import('node:child_process');
    const r = spawnSync(process.execPath, [path.join(dir, 'Swift-RMM.js'), '--check'], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.match(r.stdout, /Swift RMM \d+\.\d+\.\d+/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the built single-file hub carries a readable version', () => {
  const single = path.resolve('dist/Swift-RMM.cjs');
  if (!fs.existsSync(single)) return;
  const text = fs.readFileSync(single, 'utf8');
  assert.equal(isSingleBundle(text), true);
  assert.equal(detectVersion(text), APP_VERSION);
});

test('scanCandidates finds single-file hubs in the download folders and pickUpdate takes the newest', () => {
  const hub = tmpDir();
  const dl = tmpDir();
  try {
    fs.writeFileSync(path.join(hub, 'Swift-RMM.cjs'), fakeSingle('0.6.7'));
    fs.writeFileSync(path.join(dl, 'Swift-RMM-0.6.8.js'), fakeSingle('0.6.8'));
    fs.writeFileSync(path.join(dl, 'Swift-RMM-0.6.6.js'), fakeSingle('0.6.6'));
    fs.writeFileSync(path.join(dl, 'notes.txt'), 'not a hub');
    fs.mkdirSync(path.join(dl, 'nested'));
    fs.writeFileSync(path.join(dl, 'nested', 'Swift-RMM (1).js'), fakeSingle('0.6.7'));
    const found = scanCandidates({ dirs: [hub, dl] });
    assert.equal(found.length, 4);
    const best = pickUpdate(found, '0.6.7', { selfFile: path.join(hub, 'Swift-RMM.cjs') });
    assert.equal(best.version, '0.6.8');
    // Equal versions are never offered, and --force still refuses to pick the running file itself.
    assert.equal(pickUpdate(found, '0.6.8'), null);
    const forced = pickUpdate(found, '0.6.7', { force: true, selfFile: path.join(hub, 'Swift-RMM.cjs') });
    assert.equal(forced.version, '0.6.8');
  } finally {
    fs.rmSync(hub, { recursive: true, force: true });
    fs.rmSync(dl, { recursive: true, force: true });
  }
});

test('stageUpdate copies the new hub into the hub folder as Swift-RMM-<version>.cjs and leaves the old file', () => {
  const hub = tmpDir();
  const dl = tmpDir();
  try {
    const self = path.join(hub, 'Swift-RMM.cjs');
    fs.writeFileSync(self, fakeSingle('0.6.7'));
    const cand = path.join(dl, 'Swift-RMM-0.6.8.js');
    fs.writeFileSync(cand, fakeSingle('0.6.8'));
    const staged = stageUpdate({ selfFile: self, candidate: { file: cand, version: '0.6.8' } });
    assert.equal(staged.file, path.join(hub, 'Swift-RMM-0.6.8.cjs'));
    assert.equal(staged.copied, true);
    assert.match(fs.readFileSync(staged.file, 'utf8'), /0\.6\.8/);
    assert.equal(fs.existsSync(self), true);
    // A candidate already sitting in the hub folder is used in place.
    const inPlace = stageUpdate({ selfFile: self, candidate: { file: path.join(hub, 'Swift-RMM-0.6.9.js'), version: '0.6.9' } });
    assert.equal(inPlace.copied, false);
    assert.equal(inPlace.file, path.join(hub, 'Swift-RMM-0.6.9.js'));
  } finally {
    fs.rmSync(hub, { recursive: true, force: true });
    fs.rmSync(dl, { recursive: true, force: true });
  }
});

test('restartArgs strips the update flags and prefers the running server argv', () => {
  assert.deepEqual(restartArgs({ args: ['--port', '8788', '--token', 't', '--update', '--from', 'x.js', '--force'] }), ['--port', '8788', '--token', 't']);
  assert.deepEqual(restartArgs({ args: ['--update'], savedArgv: ['--port', '8788', '--token', 't', '--public-url', 'https://x.ts.net'] }), ['--port', '8788', '--token', 't', '--public-url', 'https://x.ts.net']);
});

test('runUpdate picks the newer download, stages it and launches it with the saved server flags', () => {
  const hub = tmpDir();
  const dl = tmpDir();
  try {
    const self = path.join(hub, 'Swift-RMM.cjs');
    fs.writeFileSync(self, fakeSingle('0.6.7'));
    fs.writeFileSync(path.join(dl, 'Swift-RMM.js'), fakeSingle('0.6.8'));
    const calls = [];
    const logs = [];
    const res = runUpdate({
      selfFile: self, current: '0.6.7', dirs: [hub, dl], log: (m) => logs.push(m),
      savedArgv: ['--port', '8788', '--token', 't', '--public-url', 'https://x.ts.net'],
      args: ['--update'],
      spawnImpl: (cmd, argv, opts) => { calls.push({ cmd, argv, opts }); return { unref() {} }; },
    });
    assert.equal(res.action, 'launch');
    assert.equal(res.to, '0.6.8');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].argv[0], path.join(hub, 'Swift-RMM-0.6.8.cjs'));
    assert.deepEqual(calls[0].argv.slice(1), ['--port', '8788', '--token', 't', '--public-url', 'https://x.ts.net']);
    assert.equal(calls[0].opts.detached, true);
    const none = runUpdate({
      selfFile: self, current: '0.6.7', dirs: [hub], log: (m) => logs.push(m),
      spawnImpl: () => { throw new Error('should not spawn'); },
    });
    assert.equal(none.action, 'none');
    assert.equal(none.code, 1);
    const again = runUpdate({ selfFile: self, current: '0.6.8', dirs: [hub, dl], log: (m) => logs.push(m), spawnImpl: () => { throw new Error('should not spawn'); } });
    assert.equal(again.action, 'none');
    const check = runUpdate({ selfFile: self, current: '0.6.7', dirs: [hub, dl], check: true, log: (m) => logs.push(m) });
    assert.equal(check.action, 'check');
    assert.equal(check.next, '0.6.8');
  } finally {
    fs.rmSync(hub, { recursive: true, force: true });
    fs.rmSync(dl, { recursive: true, force: true });
  }
});

test('createUpdateWatcher fires once per new version found in the download folder', () => {
  const hub = tmpDir();
  const dl = tmpDir();
  try {
    const self = path.join(hub, 'Swift-RMM.cjs');
    fs.writeFileSync(self, fakeSingle('0.6.7'));
    const hits = [];
    const watcher = createUpdateWatcher({ dirs: [hub, dl], current: '0.6.7', selfFile: self, onFound: (c) => hits.push(c.version) });
    assert.equal(watcher.check(), null);
    fs.writeFileSync(path.join(dl, 'Swift-RMM.js'), fakeSingle('0.6.8'));
    watcher.check();
    watcher.check();
    assert.deepEqual(hits, ['0.6.8']);
  } finally {
    fs.rmSync(hub, { recursive: true, force: true });
    fs.rmSync(dl, { recursive: true, force: true });
  }
});

test('a second hub on the same port shuts the first one down, takes the port, and /api/shutdown needs an admin token', async (t) => {
  const port = await freePort();
  let stopped = 0;
  const a = createServer({ token: 'tok', onShutdown: () => { stopped++; } });
  t.after(() => { try { a.closeAllConnections(); a.close(); } catch { /* ignore */ } });
  const first = await listenWithTakeover(a, { port, host: '127.0.0.1', token: 'tok' });
  assert.equal(first.port, port);
  assert.equal(first.tookOver, false);
  const noAuth = await fetch('http://127.0.0.1:' + port + '/api/shutdown', { method: 'POST' });
  assert.equal(noAuth.status, 401);
  const b = createServer({ token: 'tok', onShutdown: () => {} });
  t.after(() => { try { b.closeAllConnections(); b.close(); } catch { /* ignore */ } });
  const second = await listenWithTakeover(b, { port, host: '127.0.0.1', token: 'tok' });
  assert.equal(second.port, port);
  assert.equal(second.tookOver, true);
  assert.equal(stopped, 1);
  const health = await (await fetch('http://127.0.0.1:' + port + '/api/health?token=tok')).json();
  assert.equal(health.ok, true);
  assert.equal(health.auth, 'ok');
});

test('when a foreign app holds the port the hub steps to the next free one instead of crashing', async (t) => {
  const port = await freePort();
  const foreign = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('not swift'); });
  await new Promise((r) => foreign.listen(port, '127.0.0.1', r));
  t.after(() => foreign.close());
  const sd = await shutdownExistingHub(port, 'tok');
  assert.equal(sd.ok, false);
  const b = createServer({ token: 'tok' });
  t.after(() => { try { b.closeAllConnections(); b.close(); } catch { /* ignore */ } });
  const res = await listenWithTakeover(b, { port, host: '127.0.0.1', token: 'tok', wait: () => Promise.resolve() });
  assert.equal(res.requested, port);
  assert.ok(res.port > port && res.port <= port + 10, 'jumped to ' + res.port);
  assert.equal(res.tookOver, false);
});

function fakeFetch(routes) {
  const fn = async (url, opts = {}) => {
    fn.calls.push({ url, headers: (opts && opts.headers) || {} });
    const r = routes[url];
    if (!r) return { ok: false, status: 404, headers: { get: () => '' }, text: async () => '' };
    if (r.etag && opts.headers && opts.headers['if-none-match'] === r.etag) {
      return { ok: false, status: 304, headers: { get: (k) => (k === 'etag' ? r.etag : '') }, text: async () => '' };
    }
    return { ok: true, status: 200, headers: { get: (k) => (k === 'etag' ? (r.etag || '') : '') }, text: async () => r.body };
  };
  fn.calls = [];
  return fn;
}

test('fetchUpdateHub downloads a newer hub from a URL, skips equal/older, honours 304 and follows pointer files', async () => {
  const dir = tmpDir();
  try {
    const bundle = fakeSingle('0.13.0');
    const fetchImpl = fakeFetch({
      'http://u/hub.js': { body: bundle, etag: 'e1' },
      'http://u/same.js': { body: fakeSingle('0.12.0') },
      'http://u/older.js': { body: fakeSingle('0.11.0') },
      'http://u/bad.js': { body: 'not a bundle at all' },
      'http://u/ptr.json': { body: JSON.stringify({ url: 'http://u/hub.js' }) },
      'http://u/ptr.txt': { body: '  http://u/hub.js\n' },
    });
    const got = await fetchUpdateHub({ url: 'http://u/hub.js', current: '0.12.0', dir, fetchImpl });
    assert.equal(got.status, 'newer');
    assert.equal(got.version, '0.13.0');
    assert.equal(got.file, path.join(dir, 'Swift-RMM-0.13.0.cjs'));
    assert.equal(fs.readFileSync(got.file, 'utf8'), bundle);
    // Same or older version: nothing new, no extra file.
    assert.equal((await fetchUpdateHub({ url: 'http://u/same.js', current: '0.12.0', dir, fetchImpl })).status, 'uptodate');
    assert.equal((await fetchUpdateHub({ url: 'http://u/older.js', current: '0.12.0', dir, fetchImpl })).status, 'uptodate');
    assert.ok(!fs.existsSync(path.join(dir, 'Swift-RMM-0.12.0.cjs')));
    // A pointer (JSON manifest or one-line URL) resolves to the real file.
    assert.equal((await fetchUpdateHub({ url: 'http://u/ptr.json', current: '0.12.0', dir, fetchImpl })).version, '0.13.0');
    assert.equal((await fetchUpdateHub({ url: 'http://u/ptr.txt', current: '0.12.0', dir, fetchImpl })).version, '0.13.0');
    // ETag: a 304 means already up to date without re-downloading.
    const cached = await fetchUpdateHub({ url: 'http://u/hub.js', current: '0.12.0', dir, fetchImpl, etag: 'e1' });
    assert.equal(cached.status, 'uptodate');
    // Bad content and HTTP failures are reported, never thrown.
    assert.equal((await fetchUpdateHub({ url: 'http://u/bad.js', current: '0.12.0', dir, fetchImpl })).status, 'invalid');
    assert.equal((await fetchUpdateHub({ url: 'http://u/missing.js', current: '0.12.0', dir, fetchImpl })).status, 'error');
    // dir '' is a read-only check: reports the newer version without writing it.
    const checkOnly = await fetchUpdateHub({ url: 'http://u/hub.js', current: '0.12.0', dir: '', fetchImpl });
    assert.equal(checkOnly.status, 'newer');
    assert.equal(checkOnly.file, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createRemoteUpdater calls onFound once per new version, follows getUrl and reports errors once', async () => {
  const dir = tmpDir();
  try {
    let served = fakeSingle('0.13.0');
    const fetchImpl = async () => ({ ok: true, status: 200, headers: { get: () => '' }, text: async () => served });
    const found = [];
    const errors = [];
    let currentUrl = '';
    let tick = null;
    const updater = createRemoteUpdater({
      getUrl: () => currentUrl, current: '0.12.0', dir, fetchImpl,
      onFound: (c) => found.push(c), onError: (e) => errors.push(e),
      setIntervalImpl: (fn) => { tick = fn; return { unref() {} }; }, clearIntervalImpl: () => {},
    });
    await updater.check();
    assert.equal(found.length, 0, 'no URL yet: nothing happens');
    currentUrl = 'http://u/hub.js';
    await updater.check();
    await updater.check();
    assert.equal(found.length, 1, 'newer file reported only once');
    assert.equal(found[0].version, '0.13.0');
    // Later a newer version appears: it is reported too.
    served = fakeSingle('0.14.0');
    await updater.check();
    assert.deepEqual(found.map((f) => f.version), ['0.13.0', '0.14.0']);
    // Broken URL reports the error once, not on every poll.
    const bad = createRemoteUpdater({
      url: 'http://u/hub.js', current: '0.12.0', dir,
      fetchImpl: async () => { throw new Error('offline'); },
      onError: (e) => errors.push(e),
      setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {},
    });
    await bad.check();
    await bad.check();
    assert.deepEqual(errors, ['offline']);
    updater.start();
    assert.ok(tick);
    updater.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('end-to-end: a hub started with --update-url pulls a newer hub by itself and switches', async (t) => {
  const SINGLE = path.resolve('dist/Swift-RMM.cjs');
  const dir = tmpDir();
  const port = await freePort();
  let childPid = 0;
  const text = fs.readFileSync(SINGLE, 'utf8');
  const current = detectVersion(text);
  const nextVersion = current.replace(/(\d+)$/, (n) => String(Number(n) + 1));
  fs.writeFileSync(path.join(dir, 'Swift-RMM.cjs'), text);
  const feed = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/javascript' });
    res.end(text.split(current).join(nextVersion));
  });
  await new Promise((res) => feed.listen(0, '127.0.0.1', res));
  const feedUrl = 'http://127.0.0.1:' + feed.address().port + '/latest.js';
  t.after(async () => {
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'server.json'), 'utf8'));
      if (saved && saved.pid) process.kill(saved.pid, 'SIGKILL');
    } catch { /* generated by the switched hub only */ }
    try { if (childPid) process.kill(childPid, 'SIGKILL'); } catch { /* gone */ }
    try { if (hubProc && hubProc.pid) process.kill(hubProc.pid, 'SIGKILL'); } catch { /* gone */ }
    try { if (typeof feed.closeAllConnections === 'function') feed.closeAllConnections(); feed.close(); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 100));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const dataFile = path.join(dir, 'data', 'state.json');
  const { spawn } = await import('node:child_process');
  const argv = [path.join(dir, 'Swift-RMM.cjs'), '--update-url', feedUrl, '--update-every', '5', '--port', String(port), '--token', 'tok', '--data', dataFile];
  const hubProc = spawn(process.execPath, argv, { cwd: dir, stdio: 'ignore' });
  let health = null;
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + port + '/api/health?token=tok');
      if (r.ok) { const j = await r.json(); if (j && j.version === nextVersion) { health = j; break; } }
    } catch { /* not up/switching yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(health && health.version === nextVersion, 'hub did not switch to ' + nextVersion + ' via --update-url');
  try { childPid = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'server.json'), 'utf8')).pid; } catch { /* ignore */ }
  try { hubProc.kill('SIGKILL'); } catch { /* ignore */ }
});

test('/api/update/hub checks an update URL, saves it on the hub and is admin-only', async (t) => {
  const dir = tmpDir();
  const feed = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/javascript' });
    res.end(fakeSingle('9.9.9'));
  });
  await new Promise((res) => feed.listen(0, '127.0.0.1', res));
  const feedUrl = 'http://127.0.0.1:' + feed.address().port + '/hub.js';
  const port = await freePort();
  const server = createServer({ token: 'tok', hubUpdateDir: dir });
  t.after(async () => {
    try { server.closeAllConnections(); server.close(); } catch { /* ignore */ }
    try { if (typeof feed.closeAllConnections === 'function') feed.closeAllConnections(); feed.close(); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 50));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await listenWithTakeover(server, { port, host: '127.0.0.1', token: 'tok' });
  const base = 'http://127.0.0.1:' + port;
  // Without a token: refused.
  assert.equal((await fetch(base + '/api/update/hub')).status, 401);
  // No URL yet: 200 with an empty url and no update.
  let r = await fetch(base + '/api/update/hub?token=tok');
  let j = await r.json();
  assert.equal(j.ok, true);
  assert.equal(j.url, '');
  assert.equal(j.newer, false);
  assert.equal(j.current, APP_VERSION);
  // A non-http URL is rejected.
  r = await fetch(base + '/api/update/hub?token=tok', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'ftp://x/hub.js' }) });
  assert.equal(r.status, 400);
  // Saving a URL persists on the hub and checks it: the feed serves 9.9.9 -> newer, downloaded into dir.
  r = await fetch(base + '/api/update/hub?token=tok', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: feedUrl }) });
  j = await r.json();
  assert.equal(j.ok, true);
  assert.equal(j.url, feedUrl);
  assert.equal(j.latest, '9.9.9');
  assert.equal(j.newer, true);
  assert.ok(fs.existsSync(path.join(dir, 'Swift-RMM-9.9.9.cjs')));
  // GET afterwards uses the saved URL (no ?url= needed).
  j = await (await fetch(base + '/api/update/hub?token=tok')).json();
  assert.equal(j.url, feedUrl);
  assert.equal(j.newer, true);
  // Cleared URL: saved as empty, nothing to check.
  j = await (await fetch(base + '/api/update/hub?token=tok', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: '' }) })).json();
  assert.equal(j.ok, true);
  assert.equal(j.url, '');
  assert.equal(j.newer, false);
});

test('runUpdate relaunches the new hub hidden, logging to hub.log when there is no console', () => {
  const hub = tmpDir();
  try {
    const self = path.join(hub, 'Swift-RMM.cjs');
    fs.writeFileSync(self, fakeSingle('0.6.7'));
    fs.writeFileSync(path.join(hub, 'Swift-RMM-0.6.8.js'), fakeSingle('0.6.8'));
    const calls = [];
    const res = runUpdate({
      selfFile: self, current: '0.6.7', dirs: [hub], log: () => {}, isTTY: false, savedArgv: ['--port', '8788', '--background', '--token', 't'],
      spawnImpl: (cmd, argv, opts) => { calls.push({ cmd, argv, opts }); return { unref() {} }; },
    });
    assert.equal(res.action, 'launch');
    assert.equal(calls[0].opts.windowsHide, true, 'auto-update never opens a console window');
    assert.notEqual(calls[0].opts.stdio, 'inherit');
    assert.ok(Array.isArray(calls[0].opts.stdio), 'output goes to a file, not the console');
    assert.ok(!calls[0].argv.includes('--background'), 'background flag is not carried into the child args');
    // With a real console (manual start), output stays on screen.
    const live = [];
    runUpdate({
      selfFile: self, current: '0.6.7', dirs: [hub], log: () => {}, isTTY: true, force: true, savedArgv: ['--port', '8788'],
      spawnImpl: (cmd, argv, opts) => { live.push({ cmd, argv, opts }); return { unref() {} }; },
    });
    assert.equal(live[0].opts.stdio, 'inherit');
    assert.equal(live[0].opts.windowsHide, true);
  } finally {
    fs.rmSync(hub, { recursive: true, force: true });
  }
});

test('launchStdio appends to the log file when there is no console', () => {
  const dir = tmpDir();
  try {
    const logFile = path.join(dir, 'hub.log');
    fs.writeFileSync(logFile, 'old line\n');
    const out = launchStdio({ staged: { file: path.join(dir, 'Swift-RMM-1.cjs') }, isTTY: false });
    assert.ok(Array.isArray(out.stdio));
    fs.writeSync(out.stdio[1], 'new line\n');
    out.close();
    assert.equal(fs.readFileSync(logFile, 'utf8'), 'old line\nnew line\n');
    assert.equal(launchStdio({ staged: { file: path.join(dir, 'x.cjs') }, isTTY: true }).stdio, 'inherit');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restartArgs drops --background/--hidden so a relaunch does not detach twice', () => {
  assert.deepEqual(restartArgs({ args: ['--background', '--port', '8788', '--hidden', '--token', 't'] }), ['--port', '8788', '--token', 't']);
});
