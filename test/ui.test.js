// Tray icon + consent banner: prefs, banner text model, Windows helper scripts and the agent runtime.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_UI_PREFS, normalizeUiPrefs, parseUiFlags, applyUiCommand, uiSummary, bannerModel, trayPs1, bannerPs1,
} from '../shared/ui.js';
import {
  uiPathsFor, loadUiPrefs, saveUiPrefs, readUiCommand, helperArgs, createAgentUi,
} from '../agent/ui.js';
import { validateMessage } from '../shared/protocol.js';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'srm-ui-')); }
function agentRoot(dir) { return path.join(dir, 'SwiftRMM', 'agent'); }

test('ui: prefs default to tray on + banner on and normalise safely', () => {
  assert.deepEqual(normalizeUiPrefs(undefined), { tray: true, banner: true });
  assert.deepEqual(normalizeUiPrefs({ tray: false }), { tray: false, banner: true });
  assert.deepEqual(normalizeUiPrefs({ tray: 'off', banner: 'on' }), { tray: false, banner: true });
  assert.deepEqual(normalizeUiPrefs({ tray: 'junk', banner: 0 }), { tray: true, banner: true });
  assert.deepEqual(normalizeUiPrefs({}, { tray: false, banner: true }), { tray: false, banner: true });
  assert.deepEqual(DEFAULT_UI_PREFS, { tray: true, banner: true });
  assert.equal(uiSummary({ tray: false, banner: true }), 'tray off · banner on');
});

test('ui: CLI flags turn tray and consent banner on/off', () => {
  assert.deepEqual(parseUiFlags(['--no-tray', '--no-banner']), { tray: false, banner: false });
  assert.deepEqual(parseUiFlags(['--tray', 'off', '--banner', 'on']), { tray: false, banner: true });
  assert.deepEqual(parseUiFlags(['--tray', 'on', '--banner', 'off']), { tray: true, banner: false });
  assert.deepEqual(parseUiFlags(['--tray', '--banner']), { tray: true, banner: true });
  assert.deepEqual(parseUiFlags(['--server', 'ws://x', '--name', 'PC']), {});
});

test('ui: tray menu / console commands map to the next prefs', () => {
  const base = { tray: true, banner: true };
  assert.deepEqual(applyUiCommand(base, { cmd: 'banner-off' }), { tray: true, banner: false });
  assert.deepEqual(applyUiCommand(base, { cmd: 'tray-off' }), { tray: false, banner: true });
  assert.deepEqual(applyUiCommand({ tray: false, banner: false }, { cmd: 'banner-on' }), { tray: false, banner: true });
  assert.deepEqual(applyUiCommand({ tray: false, banner: false }, { cmd: 'tray-on' }), { tray: true, banner: false });
  assert.deepEqual(applyUiCommand(base, { tray: false }), { tray: false, banner: true });
  assert.deepEqual(applyUiCommand(base, { banner: false }), { tray: true, banner: false });
  assert.deepEqual(applyUiCommand(base, { cmd: 'unrelated' }), base);
});

test('ui: banner model changes with connected, watching, controlling and paused', () => {
  const idle = bannerModel({ connected: false, nodeName: 'HP-LAPTOP' });
  assert.equal(idle.tone, 'idle');
  assert.match(idle.title, /waiting for console/);
  const standby = bannerModel({ connected: true, nodeName: 'HP-LAPTOP', version: '0.8.2' });
  assert.match(standby.title, /connected/);
  assert.match(standby.detail, /nobody is watching/);
  const watching = bannerModel({ connected: true, watching: true, nodeName: 'HP-LAPTOP' });
  assert.equal(watching.tone, 'watch');
  assert.match(watching.title, /viewing/);
  const controlling = bannerModel({ connected: true, watching: true, controlling: true, nodeName: 'HP-LAPTOP' });
  assert.equal(controlling.tone, 'control');
  assert.match(controlling.title, /controls this PC/);
  const paused = bannerModel({ connected: true, watching: true, controlling: true, paused: true, nodeName: 'HP-LAPTOP' });
  assert.equal(paused.tone, 'paused');
  assert.match(paused.title, /paused/);
  assert.ok(standby.tooltip.length <= 63, 'tray tooltip fits the NotifyIcon 63-char limit');
  assert.equal(/[\r\n]/.test(standby.tooltip), false);
  assert.ok(bannerModel({ connected: true, nodeName: 'X'.repeat(120) }).tooltip.length <= 63);
});

test('ui: Windows helper scripts carry the controls and balanced syntax', () => {
  const tray = trayPs1();
  const banner = bannerPs1();
  for (const script of [tray, banner]) {
    assert.match(script, /param\(\[string\]\$StatusFile, \[string\]\$CmdFile, \[string\]\$StopFile\)/);
    assert.match(script, /Send-RmmCmd/);
    assert.match(script, /ConvertFrom-Json/);
    assert.match(script, /Test-Path \$StopFile/);
    assert.equal((script.match(/\{/g) || []).length, (script.match(/\}/g) || []).length, 'braces balance');
    assert.match(script, /\[System\.Windows\.Forms\.Application\]::Run/);
    assert.equal(script.includes('$' + '{'), false, 'no PowerShell curly variable that JS could eat');
  }
  assert.match(tray, /NotifyIcon/);
  assert.match(tray, /ContextMenuStrip/);
  assert.match(tray, /Hide consent banner/);
  assert.match(tray, /Show consent banner/);
  assert.match(tray, /Hide tray icon/);
  assert.match(tray, /Pause streaming/);
  assert.match(tray, /Resume streaming/);
  assert.match(tray, /Exit Swift RMM agent/);
  assert.match(tray, /Send-RmmCmd 'tray-off'/);
  assert.match(tray, /Send-RmmCmd 'banner-off'/);
  assert.match(banner, /TopMost = \$true/);
  assert.match(banner, /ShowInTaskbar = \$false/);
  assert.match(banner, /FormBorderStyle\]::None/);
  assert.match(banner, /Send-RmmCmd 'banner-off'/);
  assert.match(banner, /'control'/);
  assert.match(banner, /'paused'/);
});

test('ui: runtime writes status, starts/stops helpers and persists toggles', () => {
  const dir = tmpDir();
  const root = agentRoot(dir);
  const spawned = [];
  const commands = [];
  const spawnImpl = (cmd, args, opts) => {
    const child = { cmd, args, opts, killed: false, handlers: {}, kill() { child.killed = true; }, on(ev, fn) { child.handlers[ev] = fn; } };
    spawned.push(child);
    return child;
  };
  const uiCtl = createAgentUi({
    root, platform: 'win32', spawnImpl, now: () => 5000, prefs: { tray: true, banner: true },
    onCommand: (c) => commands.push(c),
  });
  uiCtl.setState({ connected: true, watching: true, nodeName: 'HP-LAPTOP', version: '0.8.2' });
  uiCtl.start();
  assert.equal(spawned.length, 2, 'tray + consent banner helpers start');
  assert.ok(spawned.every((c) => c.cmd === 'powershell.exe' && c.opts.windowsHide === true));
  assert.ok(spawned[0].args.includes('-WindowStyle') && spawned[0].args.includes('Hidden'));
  const paths = uiPathsFor(root);
  assert.ok(fs.existsSync(paths.trayScript) && fs.existsSync(paths.bannerScript));
  assert.match(fs.readFileSync(paths.trayScript, 'utf8'), /NotifyIcon/);
  const status = JSON.parse(fs.readFileSync(paths.status, 'utf8'));
  assert.equal(status.tone, 'watch');
  assert.match(status.title, /viewing/);
  assert.equal(status.banner, true);
  assert.equal(status.tray, true);
  assert.equal(status.nodeName, 'HP-LAPTOP');

  // Console toggle: banner off stops only the banner helper and saves the pref.
  const after = uiCtl.setPrefs({ banner: false });
  assert.deepEqual(after, { tray: true, banner: false });
  assert.equal(spawned[1].killed, true);
  assert.equal(spawned[0].killed, false);
  assert.ok(fs.existsSync(paths.bannerStop));
  assert.deepEqual(loadUiPrefs(paths.prefs), { tray: true, banner: false });
  assert.equal(JSON.parse(fs.readFileSync(paths.status, 'utf8')).banner, false);

  // Tray menu click: tray-off arrives through cmd.json, stops the tray helper and is reported.
  fs.writeFileSync(paths.cmd, JSON.stringify({ cmd: 'tray-off', seq: 42 }));
  uiCtl.poll();
  assert.equal(spawned[0].killed, true);
  assert.deepEqual(uiCtl.prefs(), { tray: false, banner: false });
  assert.deepEqual(commands[commands.length - 1], { cmd: 'tray-off', prefs: { tray: false, banner: false } });
  assert.deepEqual(readUiCommand(paths.cmd, 42), null, 'same seq is not replayed');
  assert.deepEqual(loadUiPrefs(paths.prefs), { tray: false, banner: false });

  // Non-pref commands are forwarded to the agent (pause / quit / open-console).
  fs.writeFileSync(paths.cmd, JSON.stringify({ cmd: 'pause', seq: 43 }));
  uiCtl.poll();
  assert.equal(commands[commands.length - 1].cmd, 'pause');

  // Re-enable from the console: starts a helper again.
  uiCtl.setPrefs({ banner: true });
  assert.equal(spawned.length, 3);
  assert.equal(fs.existsSync(paths.bannerStop), false, 'stop file cleared when restarted');

  uiCtl.dispose();
  assert.equal(spawned[2].killed, true);
  assert.ok(fs.existsSync(paths.bannerStop));
});

test('ui: off-Windows runtime keeps prefs/status but spawns no helper', () => {
  const dir = tmpDir();
  const root = agentRoot(dir);
  let spawns = 0;
  const uiCtl = createAgentUi({ root, platform: 'linux', spawnImpl: () => { spawns++; return null; } });
  uiCtl.start();
  assert.equal(spawns, 0);
  assert.deepEqual(uiCtl.setPrefs({ tray: false }), { tray: false, banner: true });
  const paths = uiPathsFor(root);
  assert.deepEqual(loadUiPrefs(paths.prefs), { tray: false, banner: true });
  assert.equal(JSON.parse(fs.readFileSync(paths.status, 'utf8')).tray, false);
  uiCtl.dispose();
  assert.equal(saveUiPrefs(paths.prefs, { tray: true, banner: false }), true);
  assert.deepEqual(loadUiPrefs(paths.prefs), { tray: true, banner: false });
});

test('ui: helperArgs launches the script hidden with -File and the three paths', () => {
  const args = helperArgs('C:\\x\\ui\\tray.ps1', 'C:\\x\\ui\\status.json', 'C:\\x\\ui\\cmd.json', 'C:\\x\\ui\\tray.stop');
  assert.ok(args.includes('-File'));
  assert.equal(args[args.indexOf('-File') + 1], 'C:\\x\\ui\\tray.ps1');
  assert.equal(args[args.indexOf('-StatusFile') + 1], 'C:\\x\\ui\\status.json');
  assert.equal(args[args.indexOf('-CmdFile') + 1], 'C:\\x\\ui\\cmd.json');
  assert.equal(args[args.indexOf('-StopFile') + 1], 'C:\\x\\ui\\tray.stop');
  assert.ok(args.includes('-WindowStyle') && args.includes('Hidden'));
  assert.ok(args.includes('-ExecutionPolicy') && args.includes('Bypass'));
});

test('ui: console has the tray + consent banner toggles wired to the ui command', async () => {
  const fs = await import('node:fs');
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="act-tray"[^>]*data-cmd="tray"/);
  assert.match(html, /id="act-banner"[^>]*data-cmd="banner"/);
  const appSrc = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(appSrc, /cmd === 'tray'/);
  assert.match(appSrc, /cmd === 'banner'/);
  assert.match(appSrc, /runCmd\('ui', \{ tray: next \}/);
  assert.match(appSrc, /runCmd\('ui', \{ banner: next \}/);
  assert.match(appSrc, /label === 'ui'/);
  // cmd messages with an optional args payload stay valid protocol messages.
  assert.equal(validateMessage({ t: 'cmd', nodeId: 'n1', id: 'c1', name: 'ui', args: { tray: false } }).ok, true);
});
