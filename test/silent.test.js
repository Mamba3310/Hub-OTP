// Silent Windows startup: hidden helpers, background detach, log/pid files, --stop.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BACKGROUND_ENV, logPathFor, pidPathFor, hiddenPowerShellArgs, hiddenSpawnOptions,
  shouldDetach, childArgs, spawnDetachedHidden, stopBackground,
  lockPathFor, readLockPid, isPidAlive, acquireInstanceLock, releaseInstanceLock,
} from '../agent/silent.js';
import { restartAgent } from '../agent/update.js';
import { batchScript, ps1Script } from '../shared/join.js';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'srm-silent-')); }

test('silent: helper processes are launched with no window', () => {
  const args = hiddenPowerShellArgs('Write-Output hi', { sta: true });
  assert.ok(args.includes('-WindowStyle'));
  assert.equal(args[args.indexOf('-WindowStyle') + 1], 'Hidden');
  assert.ok(args.includes('-NonInteractive'));
  assert.ok(args.includes('-STA'));
  assert.equal(args[args.length - 2], '-Command');
  assert.deepEqual(hiddenSpawnOptions({ cwd: '/x' }), { windowsHide: true, cwd: '/x' });
});

test('silent: shouldDetach only on interactive Windows starts', () => {
  assert.equal(shouldDetach({ platform: 'linux', isTTY: true, env: {}, argv: [] }), false);
  assert.equal(shouldDetach({ platform: 'win32', isTTY: true, env: {}, argv: [] }), true);
  assert.equal(shouldDetach({ platform: 'win32', isTTY: false, env: {}, argv: [] }), false);
  assert.equal(shouldDetach({ platform: 'win32', isTTY: true, env: { [BACKGROUND_ENV]: '1' }, argv: [] }), false, 'background child never re-detaches');
  assert.equal(shouldDetach({ platform: 'win32', isTTY: true, env: {}, argv: ['--foreground'] }), false);
  assert.equal(shouldDetach({ platform: 'win32', isTTY: true, env: {}, argv: ['--no-detach'] }), false);
  assert.equal(shouldDetach({ platform: 'win32', isTTY: false, env: {}, argv: ['--background'] }), true);
  assert.equal(shouldDetach({ platform: 'win32', isTTY: false, env: {}, argv: ['--silent'] }), true);
});

test('silent: childArgs drops detach switches and keeps every other flag', () => {
  assert.deepEqual(childArgs(['--server', 'wss://h/ws', '--background', '--name', 'PC', '--silent']),
    ['--server', 'wss://h/ws', '--name', 'PC']);
  assert.deepEqual(childArgs([]), []);
});

test('silent: log and pid paths sit next to the agent folder', () => {
  assert.equal(logPathFor('/x/SwiftRMM/agent'), '/x/SwiftRMM/agent.log');
  assert.equal(pidPathFor('/x/SwiftRMM/agent.log'), '/x/SwiftRMM/agent.pid');
});

test('silent: one agent per install folder via agent.lock', () => {
  const dir = tmpDir();
  const lock = lockPathFor(dir);
  assert.equal(lock, path.join(dir, 'agent.lock'));
  const first = acquireInstanceLock(lock, 4242, { alive: () => true });
  assert.equal(first.ok, true);
  assert.equal(readLockPid(lock), 4242);
  // a second copy sees the live pid and refuses to start
  const second = acquireInstanceLock(lock, 5252, { alive: () => true });
  assert.deepEqual(second, { ok: false, pid: 4242 });
  assert.equal(readLockPid(lock), 4242);
  // the owner releases it; a stale pid from a crashed copy is replaced
  assert.equal(releaseInstanceLock(lock, 9999), false, 'other pids never delete the lock');
  assert.equal(releaseInstanceLock(lock, 4242), true);
  fs.writeFileSync(lock, '31337\n');
  const stale = acquireInstanceLock(lock, 6262, { alive: () => false });
  assert.equal(stale.ok, true);
  assert.equal(stale.replaced, 31337);
  assert.equal(readLockPid(lock), 6262);
  assert.equal(isPidAlive(0), false);
  assert.equal(isPidAlive(4242, () => { const e = new Error('dead'); e.code = 'ESRCH'; throw e; }), false);
  assert.equal(isPidAlive(4242, () => { const e = new Error('nope'); e.code = 'EPERM'; throw e; }), true);
});

test('silent: spawnDetachedHidden uses hidden detached stdio to the log and records the pid', () => {
  const dir = tmpDir();
  const logPath = path.join(dir, 'agent.log');
  let seen = null;
  const res = spawnDetachedHidden({
    execPath: 'node', argv: ['a.js', '--server', 'ws://x'], cwd: dir, env: { PATH: 'x' }, logPath,
    spawnImpl: (cmd, args, opts) => { seen = { cmd, args, opts }; return { pid: 5150, unref() { seen.unrefed = true; } }; },
  });
  assert.equal(res.pid, 5150);
  assert.equal(seen.unrefed, true);
  assert.equal(seen.cmd, 'node');
  assert.deepEqual(seen.args, ['a.js', '--server', 'ws://x']);
  assert.equal(seen.opts.detached, true);
  assert.equal(seen.opts.windowsHide, true);
  assert.equal(seen.opts.env[BACKGROUND_ENV], '1');
  assert.ok(Array.isArray(seen.opts.stdio));
  assert.equal(seen.opts.stdio[0], 'ignore');
  assert.equal(typeof seen.opts.stdio[1], 'number', 'stdout points at the log file descriptor');
  assert.equal(fs.readFileSync(pidPathFor(logPath), 'utf8'), '5150');
  assert.match(fs.readFileSync(logPath, 'utf8'), /hidden start/);
});

test('silent: a real detached child writes into agent.log and stopBackground clears its pid file', async () => {
  const dir = tmpDir();
  const logPath = path.join(dir, 'agent.log');
  const res = spawnDetachedHidden({
    argv: ['-e', 'console.log("hidden-ok")'],
    cwd: dir, env: process.env, logPath,
  });
  assert.ok(res.pid > 0);
  const deadline = Date.now() + 4000;
  let text = '';
  while (Date.now() < deadline) {
    text = fs.readFileSync(logPath, 'utf8');
    if (text.includes('hidden-ok')) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.match(text, /hidden-ok/);
  const stop = stopBackground({ logPath, kill: () => {} });
  assert.equal(stop.stopped, true);
  assert.equal(stop.pid, res.pid);
  assert.equal(fs.existsSync(pidPathFor(logPath)), false);
});

test('silent: stopBackground reports not running / gone without throwing', () => {
  const dir = tmpDir();
  const logPath = path.join(dir, 'agent.log');
  assert.deepEqual(stopBackground({ logPath }), { stopped: false, reason: 'not_running' });
  assert.deepEqual(stopBackground({}), { stopped: false, reason: 'no_log_path' });
  fs.writeFileSync(pidPathFor(logPath), '99999');
  const err = new Error('gone'); err.code = 'ESRCH';
  const r = stopBackground({ logPath, kill: () => { throw err; } });
  assert.equal(r.stopped, false);
  assert.equal(r.pid, 99999);
  assert.equal(r.reason, 'ESRCH');
});

test('silent: update respawn stays hidden, marks the child as background, and logs to agent.log', () => {
  const dir = tmpDir();
  const logPath = path.join(dir, 'agent.log');
  let seen = null;
  const res = restartAgent({
    env: {}, execPath: 'node', argv: ['node', 'agent/agent.js', '--name', 'PC'], cwd: dir, logPath,
    spawnImpl: (cmd, args, opts) => { seen = { cmd, args, opts }; return { pid: 77, unref() {} }; },
  });
  assert.deepEqual(res, { mode: 'respawn', pid: 77 });
  assert.equal(seen.opts.windowsHide, true);
  assert.equal(seen.opts.detached, true);
  assert.equal(seen.opts.env[BACKGROUND_ENV], '1');
});

test('silent: join scripts ask boot/agent to run hidden in the background', () => {
  const bat = batchScript({ origin: 'https://hub.tail1.ts.net', token: 'sekret', name: 'OFFICE-PC' });
  assert.ok(bat.includes('--dir "%DIR%" --background'));
  const ps = ps1Script({ origin: 'https://hub.tail1.ts.net', token: 'sekret', name: 'OFFICE-PC' });
  assert.ok(ps.includes('--dir $Dir --background'));
});

test('silent: hub --background detaches to hub.log on Windows and is ignored elsewhere', async () => {
  const { hiddenHubPlan } = await import('../server.js');
  const plan = hiddenHubPlan({
    platform: 'win32', env: {}, singleFile: true,
    argv: ['--background', '--port', '8788', '--token', 't', '--hidden'],
    selfFile: '/x/Swift-RMM.cjs',
  });
  assert.equal(plan.entry, path.resolve('/x/Swift-RMM.cjs'));
  assert.deepEqual(plan.args, ['--port', '8788', '--token', 't']);
  assert.equal(plan.logPath, path.resolve('/x/hub.log'));
  const folder = hiddenHubPlan({ platform: 'win32', env: {}, singleFile: false, root: '/repo', argv: ['--background'], selfFile: '/repo/server.js' });
  assert.equal(folder.logPath, path.join(path.resolve('/repo'), 'hub.log'));
  assert.equal(hiddenHubPlan({ platform: 'linux', env: {}, argv: ['--background'], selfFile: '/x/a.js' }), null);
  assert.equal(hiddenHubPlan({ platform: 'win32', env: { [BACKGROUND_ENV]: '1' }, argv: ['--background'], selfFile: '/x/a.js' }), null);
  assert.equal(hiddenHubPlan({ platform: 'win32', env: {}, argv: ['--port', '8788'], selfFile: '/x/a.js' }), null);
});

test('silent: install-hub.ps1 starts the hub windowless at logon and reports health', () => {
  const script = fs.readFileSync(new URL('../scripts/install-hub.ps1', import.meta.url), 'utf8');
  assert.ok(script.includes('wscript.exe'), 'scheduled task uses wscript so no console window appears');
  assert.ok(script.includes('--background'), 'hub runs through the hidden background mode');
  assert.ok(script.includes('New-ScheduledTaskTrigger -AtLogOn'));
  assert.ok(script.includes('hub.log'));
  assert.ok(script.includes('/api/health'));
  assert.ok(script.includes('Stop-ScheduledTask'));
});

test('silent: the hub serves scripts/install-hub.ps1 to a browser or iwr', async () => {
  const { createServer } = await import('../server.js');
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const res = await fetch('http://127.0.0.1:' + port + '/scripts/install-hub.ps1');
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.includes('wscript.exe'));
    assert.ok(body.includes('--background'));
  } finally {
    server.close();
  }
});
