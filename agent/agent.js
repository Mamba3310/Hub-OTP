#!/usr/bin/env node
// Swift RMM node agent: registers with the console server, streams cam + screen JPEG frames over
// WebSocket, injects remote input and runs remote actions. Zero npm dependencies (Node >= 22).
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeFrame, PROTOCOL_VERSION, APP_VERSION, jpegQualityFor, compareVersions, pongIsStale } from '../shared/protocol.js';
import { createFrameGate, fnv1aHex } from '../shared/telemetry.js';
import { pullChunk, pullTooLarge, PULL_CHUNK } from '../shared/transfer.js';
import { fetchBundle, applyAgentUpdate, restartAgent, tokenFromServerUrl, holdUrlFor } from './update.js';
import { startCapture, listDevices, listMonitors, hasTool } from './capture.js';
import { selectScreens } from '../shared/monitors.js';
import { resolveCamStream, streamPacer, shouldSendFrame, isCamMode, normalizeCamMode, wantedStreamKeys } from '../shared/cam.js';
import { InputInjector, getScreenSize } from './input.js';
import { jpegDimensions } from './mjpeg.js';
import { shouldDetach, childArgs, spawnDetachedHidden, stopBackground, logPathFor, BACKGROUND_ENV, lockPathFor, acquireInstanceLock, releaseInstanceLock, readLockPid } from './silent.js';
import { createAgentUi, uiPathsFor, loadUiPrefs } from './ui.js';
import { normalizeUiPrefs } from '../shared/ui.js';
import { configPathFor, stopMarkerFor, loadAgentConfig, saveAgentConfig, pickConfig, applySavedConfig, installAutostart, TASK_NAME, LAUNCHER_NAME } from './autostart.js';

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const out = {
    server: 'ws://localhost:8787/ws', name: os.hostname(), code: '', cam: 'auto', screen: 'on',
    fps: 8, quality: 70, camSize: '', camMode: '', dir: path.join(process.cwd(), 'received'),
    autoUpdate: true, maxPullMB: 64, dedupe: true, camFps: 30, camQuality: 95, screens: 'all',
    noAutostart: false,
  };
  // Flags that were actually typed: a saved agent.json only fills in the ones that are absent.
  const givenMap = {
    '--server': 'server', '--name': 'name', '--cam': 'cam', '--screen': 'screen', '--cam-size': 'camSize',
    '--cam-mode': 'camMode', '--cam-fps': 'camFps', '--cam-quality': 'camQuality', '--screens': 'screens',
    '--tray': 'tray', '--no-tray': 'tray', '--banner': 'banner', '--no-banner': 'banner',
    '--auto-update': 'autoUpdate', '--no-auto-update': 'autoUpdate',
  };
  out._given = [];
  for (const a of argv.slice(2)) {
    if (givenMap[a] && !out._given.includes(givenMap[a])) out._given.push(givenMap[a]);
  }
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--server') out.server = next();
    else if (a === '--name') out.name = next();
    else if (a === '--code') out.code = next();
    else if (a === '--cam') out.cam = next();
    else if (a === '--screen') out.screen = next();
    else if (a === '--fps') out.fps = Number(next()) || 8;
    else if (a === '--quality') out.quality = Number(next()) || 70;
    else if (a === '--cam-size') out.camSize = next();
    else if (a === '--cam-mode') out.camMode = String(next() || '').toLowerCase();
    else if (a === '--cam-fps') out.camFps = Math.max(1, Math.min(30, Number(next()) || 30));
    else if (a === '--cam-quality') out.camQuality = Math.max(20, Math.min(96, Number(next()) || 95));
    else if (a === '--screens') out.screens = String(next() || 'all').toLowerCase();
    else if (a === '--tray') out.tray = String(next() || 'on').toLowerCase() !== 'off';
    else if (a === '--no-tray') out.tray = false;
    else if (a === '--banner') out.banner = String(next() || 'on').toLowerCase() !== 'off';
    else if (a === '--no-banner') out.banner = false;
    else if (a === '--dir') out.dir = next();
    else if (a === '--auto-update') out.autoUpdate = next() !== 'off';
    else if (a === '--no-auto-update') out.autoUpdate = false;
    else if (a === '--max-pull-mb') out.maxPullMB = Number(next()) || 64;
    else if (a === '--dedupe') out.dedupe = next() !== 'off';
    else if (a === '--no-dedupe') out.dedupe = false;
    else if (a === '--background' || a === '--silent') out.background = true;
    else if (a === '--foreground' || a === '--no-detach') out.foreground = true;
    else if (a === '--no-autostart') out.noAutostart = true;
    else if (a === '--stop') out.stop = true;
    else if (a === '--devices') { console.log(JSON.stringify(listDevices(), null, 2)); process.exit(0); }
    else if (a === '--help' || a === '-h') {
      console.log('Swift RMM agent ' + APP_VERSION);
      console.log('Usage: node agent/agent.js --server ws://HOST:8787/ws --name OFFICE-PC [--code ABC123] [--cam 0|off] [--screen on|off] [--fps 8] [--quality 70] [--cam-size 1280x720] [--dir received]');
      console.log('  --background     run hidden in the background (log: agent.log next to the agent folder); --stop stops it');
      console.log('  --no-autostart   do not add the Startup supervisor / logon task (by default the first join installs it once)');
      console.log('  --foreground     stay in this console window (do not detach on Windows)');
      console.log('  --devices        list capture devices ffmpeg can see');
      console.log('  --cam-mode       camera profile: smooth (default) | balanced | hd | sharp — picked in the console Camera panel');
      console.log('  --cam-size       override camera capture size (default from the camera mode, e.g. 854x480; native = device default)');
      console.log('  --cam-fps        max camera frame rate cap (default 30 = follow the camera mode)');
      console.log('  --cam-quality    max camera JPEG quality 20..96 cap (default 95 = follow the camera mode)');
      console.log('  --screens        which monitors may be streamed: all (default) or a comma list like 0,1');
      console.log('  --auto-update    on (default) | off — apply server updates automatically and restart');
      console.log('  --max-pull-mb    max file size for Pull file (default 64)');
      console.log('  --dedupe         on (default) | off — skip identical screen frames to save WAN bandwidth');
      console.log('  --tray           on (default) | off — tray icon on the remote PC (or --no-tray); toggle live from the console');
      console.log('  --banner         on (default) | off — consent banner on the remote PC (or --no-banner); toggle live from the console');
      console.log('  Token-protected server: pass ws://HOST:8787/ws?token=SECRET as --server');
      console.log('Install as a service: scripts/install-agent.ps1 (Windows) or scripts/install-agent.sh (Linux/systemd)');
      process.exit(0);
    }
  }
  return out;
}

const args = parseArgs(process.argv);
// logPathFor/uiPathsFor expect the agent/ folder: log + pid + UI files live in …/SwiftRMM/.
const AGENT_DIR = path.join(ROOT, 'agent');
const AGENT_LOG = logPathFor(AGENT_DIR);
// A saved agent.json (written on the first successful join) makes a bare `node agent/agent.js` —
// e.g. the Startup supervisor after a reboot — reconnect to the same hub with no arguments.
const CONFIG_FILE = configPathFor(AGENT_DIR);
applySavedConfig(args, loadAgentConfig(CONFIG_FILE), args._given);
if (args.stop) {
  // Tell the Startup supervisor loop not to start it again until the next logon.
  try { fs.writeFileSync(stopMarkerFor(ROOT), String(Date.now())); } catch { /* ignore */ }
  const r = stopBackground({ logPath: AGENT_LOG });
  // Older builds wrote the pid one folder up (…\Local\agent.pid); stop that one too.
  const legacyLog = logPathFor(ROOT);
  const rLegacy = legacyLog !== AGENT_LOG ? stopBackground({ logPath: legacyLog }) : { stopped: false };
  const lockFile = lockPathFor(ROOT);
  const lpid = readLockPid(lockFile);
  let killed = 0;
  if (lpid && lpid !== r.pid && lpid !== rLegacy.pid) {
    try { process.kill(lpid); killed = lpid; } catch { /* already gone */ }
  }
  if (lpid) releaseInstanceLock(lockFile, lpid);
  const stopped = r.stopped || rLegacy.stopped || !!killed;
  const pid = r.stopped ? r.pid : rLegacy.stopped ? rLegacy.pid : killed;
  console.log(stopped ? 'stopped Swift RMM agent pid ' + pid : 'no background Swift RMM agent found (' + r.reason + ')');
  process.exit(stopped ? 0 : 1);
}
// Windows: never leave a PowerShell window sitting on the remote PC. An interactive start
// (irm … | iex, double-clicked setup) hands off to a hidden detached copy and returns the prompt;
// the hidden copy logs to agent.log. --foreground keeps it in this window.
if (shouldDetach({ argv: process.argv.slice(2) })) {
  try {
    const r = spawnDetachedHidden({
      argv: [fileURLToPath(import.meta.url), ...childArgs(process.argv.slice(2))],
      cwd: process.cwd(), env: process.env, logPath: AGENT_LOG,
    });
    console.log('[swift-rmm-agent] started in the background (pid ' + r.pid + ') — log: ' + r.logPath);
    console.log('[swift-rmm-agent] pair it in the console under Pending nodes; stop it with: node agent/agent.js --stop');
    process.exit(0);
  } catch (e) {
    console.error('[swift-rmm-agent] background start failed (' + (e && e.message || e) + '), staying in this window');
  }
}
// One agent per install folder: repeated join commands used to leave several hidden copies running,
// all reconnecting as the same node and fighting over the webcam.
const LOCK_FILE = lockPathFor(ROOT);
const lockState = acquireInstanceLock(LOCK_FILE);
if (!lockState.ok) {
  console.log('[swift-rmm-agent] already running (pid ' + lockState.pid + ') — not starting a second copy');
  process.exit(0);
}
// An explicit start (join command, --foreground, launcher click) clears a previous --stop.
try { fs.rmSync(stopMarkerFor(ROOT), { force: true }); } catch { /* ignore */ }
process.on('exit', () => { try { releaseInstanceLock(LOCK_FILE); } catch { /* ignore */ } });
let ws = null;
let nodeId = null;
let code = args.code;
let stopped = false;
let screenSize = getScreenSize();
const injector = new InputInjector({ onError: (m) => console.error('[input]', m) });
injector.start();

const streams = { cam: null, screen: null };
const fpsCount = { cam: 0, screen: 0 };
const drops = { cam: 0, screen: 0 };
const gates = {};
let lastFrame = { screen: null };
let updating = null;
const uploaded = new Map();
let want = { cam: false, screen: false, screens: [0], fps: args.fps, quality: args.quality, camMode: isCamMode(args.camMode) ? args.camMode : null };
let pausedByUser = false;
// Stops cam + screen, closes the socket and stays disconnected until the console resumes it.
let heldByOperator = false;
let holdTimer = null;
let lastInputAt = 0;
let lastPong = Date.now();
let lastConnectAt = 0;
let retryMs = 1000;
// Every display attached to this PC (Windows: all screens; Linux: xrandr; macOS: single). Refreshed
// in the background so a monitor plugged in later shows up in the console without restarting.
let monitors = listMonitors();
let allowedScreens = null;
if (args.screens && args.screens !== 'all') {
  const picked = args.screens.split(',').map((s) => parseInt(s, 10)).filter((n) => Number.isInteger(n) && n >= 0);
  if (picked.length) allowedScreens = new Set(picked);
}
function monitorIndexes() {
  const list = monitors.map((m) => m.index);
  return allowedScreens ? list.filter((i) => allowedScreens.has(i)) : list;
}
function monitorFor(index) {
  return monitors.find((m) => m.index === index) || monitors[0] || { index: 0, label: 'Screen 1', x: 0, y: 0, width: 0, height: 0 };
}

// Presence UI: tray icon + consent banner on the remote PC, toggled from the console or the tray menu.
const UI_PATHS = uiPathsFor(AGENT_DIR);
const uiStartPrefs = loadUiPrefs(UI_PATHS.prefs);
if (args.tray !== undefined) uiStartPrefs.tray = !!args.tray;
if (args.banner !== undefined) uiStartPrefs.banner = !!args.banner;
const uiCtl = createAgentUi({
  root: AGENT_DIR, prefs: uiStartPrefs, log,
  onCommand: ({ cmd }) => {
    if (cmd === 'pause') {
      pausedByUser = true; stopAllStreams(); updatePresence(); log('streaming paused from tray');
    } else if (cmd === 'resume') {
      pausedByUser = false;
      stopHoldPoll();
      if (heldByOperator) { heldByOperator = false; if (!ws || ws.readyState !== 1) { retryMs = 500; connect(); } }
      updatePresence(); syncStreams(); log('streaming resumed from tray');
    } else if (cmd === 'quit') {
      log('exit requested from tray'); shutdown(0);
    } else if (cmd === 'open-console') {
      openConsolePage();
    }
    sendJson({ t: 'stats', stats: sysStats() });
  },
});

function openConsolePage() {
  try {
    const u = new URL(args.server);
    u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
    const target = u.origin + '/';
    if (IS_WIN) run('cmd.exe', ['/c', 'start', '', target]);
    else if (IS_MAC) run('open', [target]);
    else run('xdg-open', [target]);
  } catch { /* ignore */ }
}

function updatePresence() {
  const online = !!(ws && ws.readyState === 1);
  const paused = pausedByUser || heldByOperator;
  const watching = online && !paused && (want.cam || (want.screen && (want.screens || []).length > 0));
  uiCtl.setState({
    connected: online, watching, paused,
    controlling: Date.now() - lastInputAt < 8000,
    nodeName: args.name, version: APP_VERSION,
  });
}

function shutdown(code = 0) {
  stopped = true;
  stopAllStreams();
  try { injector.dispose(); } catch { /* ignore */ }
  try { uiCtl.dispose(); } catch { /* ignore */ }
  try { ws && ws.close(); } catch { /* ignore */ }
  process.exit(code);
}

function log(...a) { console.log('[swift-rmm-agent]', ...a); }

// First successful join: remember the hub link and (Windows) install the hidden Startup supervisor
// + logon task once, so a rebooted/crashed remote PC reconnects without anyone touching it.
let settledOnce = false;
function settleInstall() {
  if (settledOnce) return;
  settledOnce = true;
  try {
    const saved = saveAgentConfig(CONFIG_FILE, pickConfig(args));
    if (saved) log('saved hub link to ' + CONFIG_FILE + ' — the agent can start again with no flags');
  } catch (e) { log('config save failed:', e && e.message || e); }
  if (!IS_WIN) return;
  if (args.noAutostart) { log('autostart skipped (--no-autostart)'); return; }
  try {
    const r = installAutostart({ root: ROOT, nodePath: process.execPath, agentPath: fileURLToPath(import.meta.url) });
    if (r && r.ok) {
      log('autostart installed: ' + LAUNCHER_NAME + ' starts it hidden on every logon and restarts it if it exits' + (r.taskOk ? ' + logon task "' + TASK_NAME + '"' : ''));
    } else if (r && r.reason) log('autostart not installed (' + r.reason + ')');
  } catch (e) { log('autostart install failed:', e && e.message || e); }
}

function primaryMac() {
  const ifs = os.networkInterfaces();
  for (const list of Object.values(ifs)) {
    for (const i of list || []) {
      if (!i.internal && i.mac && i.mac !== '00:00:00:00:00:00') return i.mac;
    }
  }
  return null;
}

function localIps() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (!i.internal && i.family === 'IPv4') out.push(i.address);
  }
  return out;
}

function sysInfo() {
  const cpus = os.cpus() || [];
  return {
    hostname: os.hostname(), platform: process.platform, release: os.release(), arch: os.arch(),
    cpu: (cpus[0] && cpus[0].model) || 'unknown', cores: cpus.length,
    totalMemMB: Math.round(os.totalmem() / 1048576), freeMemMB: Math.round(os.freemem() / 1048576),
    uptimeSec: Math.round(os.uptime()), node: args.name, agentVersion: APP_VERSION, autoUpdate: args.autoUpdate, root: ROOT,
    ips: localIps(), mac: primaryMac(),
    tools: { ffmpeg: hasTool('ffmpeg'), xdotool: hasTool('xdotool'), cliclick: hasTool('cliclick') },
    monitors,
  };
}

function sysStats() {
  const cpus = os.cpus().length || 1;
  const load = os.loadavg()[0];
  const memTotal = os.totalmem(), memFree = os.freemem();
  return {
    fpsCam: fpsCount.cam, fpsScreen: fpsCount.screen,
    dropCam: drops.cam, dropScreen: drops.screen, camMode: want.camMode || null,
    cpu: Math.min(100, Math.round((IS_WIN ? 0 : (load / cpus) * 100))),
    mem: Math.round(((memTotal - memFree) / memTotal) * 100),
    uptime: Math.round(os.uptime()),
    screen: screenSize,
    monitors,
    appVersion: APP_VERSION,
    ui: { ...uiCtl.prefs(), paused: pausedByUser || heldByOperator, held: heldByOperator, controlling: Date.now() - lastInputAt < 8000 },
    ...(updating ? { updating } : {}),
  };
}

function sendJson(obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

// Stream identity: 'cam' or 'screen:<monitorIndex>'. Each monitor is captured by its own ffmpeg.
function streamKey(kind, monIndex = 0) { return kind === 'cam' ? 'cam' : 'screen:' + monIndex; }

function startStream(kind, cfg, monIndex = 0) {
  const source = kind === 'cam' ? 'cam' : 'screen';
  const key = streamKey(kind, monIndex);
  let device;
  if (kind === 'cam') {
    if (!cfg.cam || args.cam === 'off') return;
    device = args.cam === 'auto' ? undefined : args.cam;
  } else {
    if (!cfg.screen || args.screen === 'off') return;
    device = undefined;
  }
  const monitor = kind === 'screen' ? monitorFor(monIndex) : null;
  // Camera has its own modes (smooth/balanced/hd/sharp) so the live view stays fluid even when the
  // screen preset is different; older consoles that send no camMode keep the legacy behaviour.
  const presetQuality = jpegQualityFor(cfg.quality, args.quality);
  const camCfg = kind === 'cam'
    ? resolveCamStream({ mode: cfg.camMode, presetFps: cfg.fps, presetQuality, maxFps: args.camFps, maxQuality: args.camQuality, size: args.camSize })
    : null;
  const quality = kind === 'cam' ? camCfg.quality : presetQuality;
  const fps = kind === 'cam' ? camCfg.fps : cfg.fps;
  const size = kind === 'cam' ? camCfg.size : undefined;
  const mode = kind === 'cam' ? camCfg.mode : null;
  const region = monitor ? [monitor.x, monitor.y, monitor.width, monitor.height].join(',') : '';
  const current = streams[key];
  if (current && current.fps === fps && current.quality === quality && current.size === size && current.region === region && current.mode === mode) return;
  if (current) { try { current.handle.stop(); } catch { /* ignore */ } streams[key] = null; }
  let seq = 0;
  const gate = createFrameGate({ keepAliveMs: 2500 });
  if (kind === 'screen') gates[key] = gate;
  // Pacing + budget for every stream: keeps target fps on a clear link, and on a busy socket the
  // camera holds its frame rate while the (much bigger) screen frames yield first — that is what
  // kept the live cam stuck at ~2 fps while two ULTRA screens saturated the uplink.
  const pacer = streamPacer(source, fps);
  if (kind === 'cam') log('cam capture:', (mode || 'legacy'), fps + ' fps', 'q' + quality, size || 'native');
  const handle = startCapture({
    source, device, fps, quality, size, monitor,
    onFrame(frame) {
      if (!ws || ws.readyState !== 1) return;
      // Live-view backpressure: if frames are piling up in the socket (slow link, big cam JPEGs),
      // drop this frame instead of queueing it — the next frame is fresher than this one. Without
      // this the view drifts further and further behind real time, and input replies queue too.
      const backlog = Number(ws.bufferedAmount) || 0;
      const verdict = shouldSendFrame({ kind: source, backlog, pacer, now: Date.now() });
      if (!verdict.keep) {
        if (kind === 'cam') drops.cam++; else drops.screen++;
        return;
      }
      // Static screens: skip identical JPEGs (keepalive resends every 2.5 s) to save WAN bandwidth.
      if (kind === 'screen' && args.dedupe) {
        const hash = fnv1aHex(frame);
        if (!gate.shouldSend(hash)) return;
      }
      fpsCount[kind]++;
      seq++;
      const dim = jpegDimensions(frame);
      if (kind === 'screen' && dim.width && dim.height && monIndex === 0) screenSize = dim;
      const header = { k: kind, m: kind === 'screen' ? monIndex : 0, w: dim.width, h: dim.height, ts: Date.now(), seq, bytes: frame.length };
      try { ws.send(encodeFrame(header, frame)); } catch { /* backpressure/closed */ }
    },
    onError(msg) { if (msg) log(kind === 'cam' ? 'cam capture:' : 'screen ' + monIndex + ' capture:', msg.slice(0, 300)); },
  });
  if (handle) streams[key] = { handle, fps, quality, size, region, mode };
}

function syncStreams() {
  if (pausedByUser || heldByOperator) { stopAllStreams(); updatePresence(); return; }
  const available = allowedScreens ? new Set(monitorIndexes()) : null;
  const wantedScreens = new Set(
    (want.screen && args.screen !== 'off' ? (want.screens || [0]) : [])
      .filter((i) => available ? available.has(i) : monitors.some((m) => m.index === i))
  );
  // One keep-set covers every stream (cam + each screen): anything missing — including the
  // camera on "Stop all" — is stopped now so ffmpeg exits and the webcam LED turns off.
  const keep = wantedStreamKeys({ cam: want.cam, screens: [...wantedScreens], camOff: args.cam === 'off' });
  for (const key of Object.keys(streams)) {
    if (keep.has(key)) continue;
    try { streams[key].handle.stop(); } catch { /* ignore */ }
    streams[key] = null;
    delete streams[key];
  }
  if (keep.has('cam')) startStream('cam', want, 0);
  for (const idx of [...wantedScreens].sort((a, b) => a - b)) startStream('screen', want, idx);
  updatePresence();
}

function stopAllStreams() {
  for (const k of Object.keys(streams)) {
    const s = streams[k];
    if (s) { try { s.handle.stop(); } catch { /* ignore */ } }
    streams[k] = null;
  }
}

function run(cmd, cmdArgs, input) {
  return new Promise((resolve) => {
    const r = spawnSync(cmd, cmdArgs, { encoding: 'utf8', input, timeout: 15000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
    resolve({ status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error ? r.error.message : null });
  });
}

async function handleCmd(msg) {
  const { id, name, args: a = {} } = msg;
  const reply = (ok, data, error) => sendJson({ t: 'cmdResult', id, ok, data, error });
  try {
    if (name === 'lock') {
      if (IS_WIN) await run('rundll32.exe', ['user32.dll,LockWorkStation']);
      else if (IS_MAC) await run('osascript', ['-e', 'tell application "System Events" to keystroke "q" using {command down, control down}']);
      else await run('sh', ['-c', 'loginctl lock-session || xdg-screensaver lock || gnome-screensaver-command -l']);
      return reply(true, { locked: true });
    }
    if (name === 'reboot') {
      if (IS_WIN) await run('shutdown', ['/r', '/t', '3', '/c', 'Swift RMM console request']);
      else if (IS_MAC) await run('osascript', ['-e', 'tell application "System Events" to restart']);
      else await run('sh', ['-c', 'systemctl reboot || shutdown -r now']);
      return reply(true, { rebooting: true });
    }
    if (name === 'shutdown') {
      if (IS_WIN) await run('shutdown', ['/s', '/t', '3', '/c', 'Swift RMM console request']);
      else if (IS_MAC) await run('osascript', ['-e', 'tell application "System Events" to shut down']);
      else await run('sh', ['-c', 'systemctl poweroff || shutdown -h now']);
      return reply(true, { shuttingDown: true });
    }
    if (name === 'sysinfo') {
      return reply(true, sysInfo());
    }
    if (name === 'devices') {
      return reply(true, listDevices());
    }
    if (name === 'launch') {
      const target = String(a.target || '').trim();
      if (!target) return reply(false, null, 'target required');
      if (IS_WIN) await run('cmd.exe', ['/c', 'start', '', target]);
      else if (IS_MAC) await run('open', [target]);
      else await run('xdg-open', [target]);
      return reply(true, { launched: target });
    }
    if (name === 'clipboard.get') {
      let text = '';
      if (IS_WIN) { const r = await run('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', 'Get-Clipboard -Raw']); text = r.stdout; }
      else if (IS_MAC) { const r = await run('pbpaste', []); text = r.stdout; }
      else { const r = await run('xclip', ['-selection', 'clipboard', '-o']); text = r.stdout || r.stderr; }
      return reply(true, { text });
    }
    if (name === 'clipboard.set') {
      const text = String(a.text ?? '');
      if (IS_WIN) await run('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', 'Set-Clipboard'], text);
      else if (IS_MAC) await run('pbcopy', [], text);
      else await run('xclip', ['-selection', 'clipboard', '-i'], text);
      return reply(true, { bytes: text.length });
    }
    if (name === 'shell') {
      const command = String(a.command || '').trim();
      if (!command) return reply(false, null, 'command required');
      const r = IS_WIN ? await run('cmd.exe', ['/c', command]) : await run('sh', ['-c', command]);
      return reply(true, { status: r.status, stdout: r.stdout.slice(0, 65536), stderr: r.stderr.slice(0, 16384) });
    }
    if (name === 'file.push') {
      fs.mkdirSync(args.dir, { recursive: true });
      const safe = path.basename(String(a.name || 'upload.bin'));
      const entry = uploaded.get(id) || { chunks: [] };
      entry.chunks.push(Buffer.from(String(a.dataB64 || ''), 'base64'));
      uploaded.set(id, entry);
      if (a.last) {
        uploaded.delete(id);
        const data = Buffer.concat(entry.chunks);
        const dest = path.join(args.dir, safe);
        fs.writeFileSync(dest, data);
        return reply(true, { path: dest, bytes: data.length });
      }
      return;
    }
    if (name === 'file.pull') {
      const p = String(a.path || '');
      if (!p || !fs.existsSync(p)) return reply(false, null, 'file not found: ' + p);
      const stat = fs.statSync(p);
      if (!stat.isFile()) return reply(false, null, 'not a file: ' + p);
      const cap = args.maxPullMB * 1024 * 1024;
      if (pullTooLarge(stat.size, cap)) return reply(false, null, 'file too large (' + fmtMB(stat.size) + ' > ' + args.maxPullMB + ' MB limit)');
      const offset = Math.max(0, Number(a.offset) || 0);
      const maxBytes = Math.min(PULL_CHUNK, Math.max(1024, Number(a.maxBytes) || PULL_CHUNK));
      const fd = fs.openSync(p, 'r');
      let buf;
      try {
        const len = Math.min(maxBytes, Math.max(0, stat.size - offset));
        buf = Buffer.alloc(len);
        if (len > 0) fs.readSync(fd, buf, 0, len, offset);
      } finally { fs.closeSync(fd); }
      const chunk = pullChunk(buf, 0, maxBytes);
      return reply(true, {
        name: path.basename(p), total: stat.size, offset,
        nextOffset: offset + chunk.chunkBytes, more: offset + chunk.chunkBytes < stat.size,
        chunkBytes: chunk.chunkBytes, dataB64: chunk.dataB64,
      });
    }
    if (name === 'update') {
      const target = String(a.version || APP_VERSION);
      reply(true, { started: true, version: target, from: APP_VERSION });
      setTimeout(() => { runUpdate(target).catch(() => {}); }, 50);
      return;
    }
    if (name === 'ui') {
      const patch = {};
      if (typeof a.tray === 'boolean') patch.tray = a.tray;
      if (typeof a.banner === 'boolean') patch.banner = a.banner;
      const next = uiCtl.setPrefs(patch);
      updatePresence();
      reply(true, { ui: next, platform: process.platform });
      sendJson({ t: 'stats', stats: sysStats() });
      return;
    }
    if (name === 'disconnect') {
      reply(true, { bye: true });
      setTimeout(() => { try { ws && ws.close(); } catch { /* ignore */ } }, 50);
      return;
    }
    return reply(false, null, 'unknown command: ' + name);
  } catch (e) {
    return reply(false, null, String(e && e.message || e));
  }
}

function fmtMB(n) { return (n / 1048576).toFixed(1) + ' MB'; }

// Apply a newer bundle from the server (or the version the server offered), then restart.
async function runUpdate(targetVersion) {
  if (updating) return;
  const ver = String(targetVersion || APP_VERSION);
  if (ver === APP_VERSION) { log('already on', APP_VERSION); return; }
  updating = ver;
  try {
    log('updating ' + APP_VERSION + ' -> ' + ver);
    sendJson({ t: 'stats', stats: sysStats() });
    const bundle = await fetchBundle(args.server);
    const res = applyAgentUpdate({ root: ROOT, bundle });
    log('updated to ' + res.version + ' (' + res.applied.length + ' files, backup: ' + res.backupDir + ')');
    try { ws && ws.close(); } catch { /* ignore */ }
    stopAllStreams();
    try { uiCtl.dispose(); } catch { /* ignore */ }
    try { releaseInstanceLock(LOCK_FILE); } catch { /* ignore */ }
    setTimeout(() => {
      const r = restartAgent({ logPath: AGENT_LOG });
      log(r.mode === 'service' ? 'exiting for service restart' : 'respawned agent pid ' + r.pid);
      process.exit(0);
    }, 150);
  } catch (e) {
    updating = null;
    log('update failed:', e && e.message || e);
    sendJson({ t: 'stats', stats: sysStats() });
  }
}

// One-click disconnect from the console: stop capture, drop the link, wait for Resume.
function applyHold(on) {
  if (on) {
    heldByOperator = true;
    stopAllStreams();
    updatePresence();
    log('disconnected by operator — cam + screen stopped');
    try { ws && ws.close(); } catch { /* ignore */ }
    startHoldPoll();
    return;
  }
  heldByOperator = false;
  stopHoldPoll();
  updatePresence();
  if (ws && ws.readyState === 1) syncStreams();
  else { retryMs = 500; connect(); }
}

function stopHoldPoll() {
  if (holdTimer) { clearInterval(holdTimer); holdTimer = null; }
}

function startHoldPoll() {
  if (holdTimer || !nodeId || stopped) return;
  let url;
  try { url = holdUrlFor(args.server, nodeId); } catch { return; }
  const check = async () => {
    if (!heldByOperator || stopped) return;
    try {
      const r = await fetch(url, { headers: { accept: 'application/json' } });
      if (!r.ok) return;
      const j = await r.json();
      if (j && j.ok && j.held === false && heldByOperator) {
        log('resumed from console — reconnecting');
        applyHold(false);
      }
    } catch { /* hub unreachable while held: keep polling */ }
  };
  holdTimer = setInterval(check, 2000);
  setTimeout(check, 250).unref();
}

function connect() {
  if (stopped || heldByOperator) return;
  ws = new WebSocket(args.server);
  if ('binaryType' in ws) ws.binaryType = 'arraybuffer';
  ws.addEventListener('open', () => {
    lastConnectAt = Date.now();
    lastPong = lastConnectAt; // a fresh link starts its liveness clock now, not at the old socket's last pong
    log('connected to', args.server);
    sendJson({ t: 'hello', role: 'agent', name: args.name, os: process.platform + ' ' + os.release(), caps: ['cam', 'screen', 'input', 'shell', 'file', 'clipboard', 'lock', 'reboot', 'shutdown', 'sysinfo', 'devices', 'update'], version: PROTOCOL_VERSION, appVersion: APP_VERSION, autoUpdate: args.autoUpdate, mac: primaryMac() || undefined, ips: localIps().slice(0, 4), host: os.hostname(), code: args.code || undefined, monitors });
    sendJson({ t: 'ping', ts: Date.now() });
    updatePresence();
  });
  ws.addEventListener('message', (ev) => {
    if (typeof ev.data !== 'string') return;
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.t === 'pong') { lastPong = Date.now(); return; }
    if (msg.t === 'registered') {
      nodeId = msg.nodeId; code = msg.code;
      log('registered as', nodeId, 'pairing code:', code);
      log('pair from console: enter code ' + code + ' (or it appears under Pending nodes)');
      settleInstall();
    } else if (msg.t === 'watchset') {
      // quality is a preset name (ultra/lan/wan/low) or a raw JPEG number from an older server.
      // screens = monitor indexes to stream; older servers only send booleans → screen 0.
      const screens = msg.screen === false ? [] : selectScreens(
        msg.screens !== undefined ? msg.screens : [0], monitors);
      want = {
        cam: !!msg.cam, screen: !!msg.screen, screens, fps: Number(msg.fps) || 8, quality: msg.quality,
        camMode: isCamMode(msg.camMode) ? normalizeCamMode(msg.camMode) : (isCamMode(args.camMode) ? args.camMode : null),
      };
      syncStreams();
    } else if (msg.t === 'update') {
      // Server says its version is newer: apply automatically unless disabled.
      if (args.autoUpdate && msg.version && compareVersions(msg.version, APP_VERSION) > 0) {
        runUpdate(msg.version).catch(() => {});
      } else {
        log('update available:', msg.version, args.autoUpdate ? '(already current)' : '(--auto-update off)');
      }
    } else if (msg.t === 'input') {
      const ev = msg.ev || {};
      const nowTs = Date.now();
      const wasIdleInput = nowTs - lastInputAt > 1000;
      lastInputAt = nowTs;
      if (wasIdleInput) updatePresence();
      if (ev.kind === 'key') {
        injector.send(ev, screenSize);
      } else {
        const mon = monitorFor(Number.isInteger(ev.m) ? ev.m : 0);
        const size = mon && mon.width && mon.height ? { width: mon.width, height: mon.height } : screenSize;
        injector.send(ev, size, { x: Number(mon && mon.x) || 0, y: Number(mon && mon.y) || 0 });
      }
    } else if (msg.t === 'hold') {
      applyHold(msg.on !== false);
    } else if (msg.t === 'cmd') {
      handleCmd(msg);
    } else if (msg.t === 'chat') {
      log('chat from', msg.from + ':', msg.text);
    } else if (msg.t === 'error') {
      log('server error:', msg.message);
    }
  });
  ws.addEventListener('close', (ev) => {
    stopAllStreams();
    updatePresence();
    if (stopped) return;
    if (heldByOperator) {
      // Disconnected by the console: stay off (no reconnect loop) and check back every 2s.
      startHoldPoll();
      return;
    }
    // A link that stayed up is a good link: retry fast. A link that drops right after connecting
    // backs off gently so a flapping network is not hammered.
    const lived = Date.now() - lastConnectAt;
    if (lived > 10000) retryMs = 1000;
    const delay = Math.max(500, Math.min(4000, retryMs));
    retryMs = Math.min(4000, Math.round(retryMs * 1.5));
    const why = (ev && (ev.code || ev.reason)) ? ' (code ' + ev.code + (ev.reason ? ' ' + ev.reason : '') + ')' : '';
    log('disconnected' + why + ', reconnecting in ' + (delay / 1000) + 's');
    setTimeout(connect, delay);
  });
  ws.addEventListener('error', (e) => {
    const detail = (e && e.message) || (e && e.error && e.error.message) || '';
    if (detail) log('socket error:', String(detail).slice(0, 200));
    /* close follows */
  });
}

setInterval(() => {
  updatePresence();
  if (ws && ws.readyState === 1) {
    sendJson({ t: 'stats', stats: sysStats() });
    if (pongIsStale({ now: Date.now(), lastPong, connectedAt: lastConnectAt, graceMs: 30000 })) { try { ws.close(); } catch { /* ignore */ } }
  }
  fpsCount.cam = 0; fpsCount.screen = 0;
  drops.cam = 0; drops.screen = 0;
}, 2000).unref();
setInterval(() => sendJson({ t: 'ping', ts: Date.now() }), 10000).unref();
// Displays can be plugged/unplugged; refresh the list every 2 minutes and tell the hub when it changes.
setInterval(() => {
  const next = listMonitors();
  if (JSON.stringify(next) !== JSON.stringify(monitors)) {
    monitors = next;
    log('monitors:', monitors.map((m) => m.index + ':' + (m.label || '') + ' ' + m.width + 'x' + m.height).join(', '));
    sendJson({ t: 'stats', stats: sysStats() });
    syncStreams();
  }
}, 120000).unref();

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

if (!hasTool('ffmpeg') && !IS_WIN) log('note: ffmpeg not found — screen uses system fallback, camera needs ffmpeg');
uiCtl.start();
updatePresence();
log('presence UI:', (uiCtl.prefs().tray ? 'tray on' : 'tray off') + ', ' + (uiCtl.prefs().banner ? 'consent banner on' : 'consent banner off'), IS_WIN ? '' : '(tray/banner windows are Windows-only; toggle state still saved)');
connect();
