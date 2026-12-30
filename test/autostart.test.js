// Unattended start: saved agent.json, hidden Startup supervisor, logon task and stop marker.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CONFIG_NAME, LAUNCHER_NAME, STOP_NAME, TASK_NAME,
  baseDirFor, configPathFor, stopMarkerFor, launcherPathFor, startupDirFor,
  pickConfig, saveAgentConfig, loadAgentConfig, applySavedConfig, vbsStr,
  buildAgentLauncherVbs, schtasksCreateArgs, schtasksDeleteArgs, installAutostart, uninstallAutostart,
} from '../agent/autostart.js';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'srm-auto-')); }

// A fake Windows install: …\SwiftRMM\agent + …\SwiftRMM\agent.json
function fakeRoot() {
  const base = tmpDir();
  const root = path.join(base, 'SwiftRMM', 'agent');
  fs.mkdirSync(root, { recursive: true });
  return { base, root: path.join(base, 'SwiftRMM') };
}

test('autostart: paths sit in the SwiftRMM folder next to agent\\', () => {
  const { base, root } = fakeRoot();
  assert.equal(baseDirFor(root), base);
  assert.equal(configPathFor(root), path.join(base, CONFIG_NAME));
  assert.equal(stopMarkerFor(root), path.join(base, STOP_NAME));
  assert.equal(launcherPathFor(root), path.join(base, LAUNCHER_NAME));
  const sd = startupDirFor({ platform: 'win32', env: { APPDATA: 'C:\\Users\\HP\\AppData\\Roaming' } });
  assert.equal(sd, path.join('C:\\Users\\HP\\AppData\\Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'));
  assert.equal(startupDirFor({ platform: 'linux', env: {} }), null);
  assert.equal(startupDirFor({ platform: 'win32', env: {} }), null);
});

test('autostart: agent.json remembers the hub link and fills only missing flags', () => {
  const { root } = fakeRoot();
  const file = configPathFor(root);
  assert.equal(loadAgentConfig(file), null, 'no config yet');
  const picked = pickConfig({ server: 'wss://h.ts.net/ws?token=s1', name: 'HP-PC', camMode: 'smooth', tray: undefined, screen: 'on' });
  assert.deepEqual(picked, { server: 'wss://h.ts.net/ws?token=s1', name: 'HP-PC', camMode: 'smooth', screen: 'on' });
  const saved = saveAgentConfig(file, picked);
  assert.equal(saved.server, 'wss://h.ts.net/ws?token=s1');
  assert.deepEqual(loadAgentConfig(file), saved);

  // A bare start (Startup launcher) uses the saved link and name.
  const bare = { server: 'ws://localhost:8787/ws', name: os.hostname(), cam: 'auto', screen: 'on' };
  applySavedConfig(bare, loadAgentConfig(file), []);
  assert.equal(bare.server, 'wss://h.ts.net/ws?token=s1');
  assert.equal(bare.name, 'HP-PC');
  assert.equal(bare.camMode, 'smooth');

  // Flags typed on the command line always win over the saved ones.
  const explicit = { server: 'ws://localhost:8787/ws', name: 'OTHER-PC' };
  applySavedConfig(explicit, loadAgentConfig(file), ['server', 'name']);
  assert.equal(explicit.server, 'ws://localhost:8787/ws');
  assert.equal(explicit.name, 'OTHER-PC');
  assert.equal(applySavedConfig(bare, null, []).server, 'wss://h.ts.net/ws?token=s1');
});

test('autostart: launcher vbs runs node hidden on a loop and honours the stop marker', () => {
  const vbs = buildAgentLauncherVbs({
    nodePath: 'C:\\Program Files\\nodejs\\node.exe', agentPath: 'C:\\swift-rmm\\agent\\agent.js',
    cwd: 'C:\\swift-rmm', stopFile: 'C:\\swift-rmm\\agent.stop',
  });
  assert.ok(vbs.includes("CreateObject(\"WScript.Shell\")"));
  assert.ok(vbs.includes('sh.CurrentDirectory = "C:\\swift-rmm"'));
  assert.ok(vbs.includes('sh.Run """C:\\Program Files\\nodejs\\node.exe"" ""C:\\swift-rmm\\agent\\agent.js""", 0, True'), 'hidden window (0) and wait (True)');
  const logged = buildAgentLauncherVbs({
    nodePath: 'C:\\node.exe', agentPath: 'C:\\swift-rmm\\agent\\agent.js', cwd: 'C:\\swift-rmm',
    stopFile: 'C:\\swift-rmm\\agent.stop', logFile: 'C:\\swift-rmm\\agent.log',
  });
  const run = logged.split('\r\n').find((l) => l.includes('sh.Run'));
  assert.ok(run.startsWith('  sh.Run "cmd.exe /c '), 'runs through hidden cmd');
  assert.ok(run.includes('C:\\node.exe') && run.includes('C:\\swift-rmm\\agent\\agent.js'));
  assert.ok(run.includes('>> ""C:\\swift-rmm\\agent.log"" 2>&1') || run.includes('agent.log'), 'appends to agent.log');
  assert.ok(run.endsWith(', 0, True'), 'hidden window (0) and wait (True)');
  assert.ok(vbs.includes('Do') && vbs.includes('Loop'));
  assert.ok(vbs.includes('WScript.Sleep 3000'));
  assert.ok(vbs.includes('stopFile = "C:\\swift-rmm\\agent.stop"'));
  assert.ok(vbs.includes('If fso.FileExists(stopFile) Then Exit Do'));
  assert.equal(vbs.includes("'\\"), false, 'no escaped quote in the header comment');
  assert.equal(vbsStr('a "b"'), '"a ""b"""');
});

test('autostart: install writes the launcher, copies it to Startup and adds a logon task', () => {
  const { root } = fakeRoot();
  const startupDir = path.join(tmpDir(), 'Startup');
  const calls = [];
  const r = installAutostart({
    root, nodePath: 'C:\\node.exe', agentPath: path.join(root, 'agent.js'),
    platform: 'win32', startupDir, runTask: (args) => { calls.push(args); return true; },
  });
  assert.equal(r.ok, true);
  assert.equal(r.taskOk, true);
  assert.equal(r.launcherPath, launcherPathFor(root));
  assert.equal(fs.existsSync(r.launcherPath), true);
  assert.equal(r.startupFile, path.join(startupDir, LAUNCHER_NAME));
  assert.equal(fs.existsSync(r.startupFile), true);
  assert.equal(fs.readFileSync(r.startupFile, 'utf8'), fs.readFileSync(r.launcherPath, 'utf8'));
  assert.deepEqual(calls, [schtasksCreateArgs({ launcherPath: r.launcherPath })]);
  assert.deepEqual(calls[0].slice(0, 2), ['/Create', '/F']);
  assert.equal(calls[0][calls[0].indexOf('/TN') + 1], TASK_NAME);
  assert.equal(calls[0][calls[0].indexOf('/SC') + 1], 'ONLOGON');
  assert.ok(calls[0][calls[0].indexOf('/TR') + 1].startsWith('wscript.exe "'));
});

test('autostart: non-Windows skips install; a failing task still keeps the Startup supervisor', () => {
  const { root } = fakeRoot();
  const linux = installAutostart({ root, agentPath: path.join(root, 'agent.js'), platform: 'linux', startupDir: null });
  assert.deepEqual(linux, { ok: false, reason: 'windows_only' });
  assert.equal(fs.existsSync(launcherPathFor(root)), false);

  const startupDir = path.join(tmpDir(), 'Startup');
  const r = installAutostart({
    root, nodePath: 'C:\\node.exe', agentPath: path.join(root, 'agent.js'),
    platform: 'win32', startupDir, runTask: () => { throw new Error('access denied'); },
  });
  assert.equal(r.ok, true);
  assert.equal(r.taskOk, false);
  assert.equal(fs.existsSync(r.startupFile), true, 'Startup file alone still starts it on logon');
});

test('autostart: uninstall removes both launcher copies and deletes the logon task', () => {
  const { root } = fakeRoot();
  const startupDir = path.join(tmpDir(), 'Startup');
  const calls = [];
  installAutostart({
    root, nodePath: 'C:\\node.exe', agentPath: path.join(root, 'agent.js'),
    platform: 'win32', startupDir, runTask: (a) => { calls.push(a); return true; },
  });
  const r = uninstallAutostart({ root, platform: 'win32', startupDir, runTask: (a) => { calls.push(a); return true; } });
  assert.equal(r.ok, true);
  assert.equal(fs.existsSync(launcherPathFor(root)), false);
  assert.equal(fs.existsSync(path.join(startupDir, LAUNCHER_NAME)), false);
  assert.deepEqual(calls.pop(), schtasksDeleteArgs());
  assert.deepEqual(schtasksDeleteArgs(), ['/Delete', '/F', '/TN', TASK_NAME]);
});
