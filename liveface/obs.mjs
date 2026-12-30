// OBS WebSocket v5 control for LiveFace: auth, scene preset and a minimal request client (zero dependencies).
// Node 22 ships a global WebSocket, so no ws package is needed; tests inject a fake implementation.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

export const OBS_SCENE = 'LiveFace';
export const OBS_SOURCE = 'LiveFace Stage';
export const OBS_DEFAULT_PORT = 4455;
export const OBS_RPC_VERSION = 1;

export function obsAuth(password, salt, challenge) {
  const secret = crypto.createHash('sha256').update(String(password) + String(salt)).digest('base64');
  return crypto.createHash('sha256').update(secret + String(challenge)).digest('base64');
}

// Only loopback hosts are allowed: the local server must not become an OBS proxy for the network.
export function loopbackHost(host) {
  const h = String(host || '127.0.0.1').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0:0:0:0:0:0:0:1') return '127.0.0.1';
  return null;
}

export function normalizePort(port) {
  const n = Number(port === undefined || port === null || port === '' ? OBS_DEFAULT_PORT : port);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : OBS_DEFAULT_PORT;
}

export function sanitizeStageUrl(url, fallback, { allowedOrigins = [] } = {}) {
  const fb = String(fallback || 'http://127.0.0.1:8790/?stage=1');
  const raw = String(url || '').trim();
  const candidate = raw || fb;
  try {
    const u = new URL(candidate);
    const h = loopbackHost(u.hostname);
    const local = Boolean(h) && u.protocol === 'http:';
    // Hub-embedded stages live on the Hub origin (often LAN or tailnet), passed in explicitly.
    const allowed = Array.isArray(allowedOrigins) && allowedOrigins.includes(u.origin);
    if (!local && !allowed) return fb;
    u.username = ''; u.password = '';
    return u.toString().slice(0, 400);
  } catch {
    return fb;
  }
}

// OBS scene collection JSON, importable through Scene Collection → Import (fallback when WebSocket is off).
export function obsScenePreset({ url = 'http://127.0.0.1:8790/?stage=1', width = 1920, height = 1080, allowedOrigins } = {}) {
  const stageUrl = sanitizeStageUrl(url, undefined, { allowedOrigins });
  const sceneUuid = crypto.randomUUID();
  const sourceUuid = crypto.randomUUID();
  return {
    current_scene: OBS_SCENE,
    current_program_scene: OBS_SCENE,
    scene_order: [{ name: OBS_SCENE }],
    name: 'LiveFace',
    sources: [{
      name: OBS_SOURCE, id: 'browser_source', versioned_id: 'browser_source', uuid: sourceUuid,
      settings: {
        url: stageUrl, width, height, local_file: false, shutdown: false,
        reroute_audio: true, webpage_controls: false, fps_custom: false, fps: 30,
      },
      filters: [], volume: 1.0, balance: 0.5, mute: false, mixers: 255, sync: 0, flags: 0, private_settings: {},
    }],
    scenes: [{
      name: OBS_SCENE, uuid: sceneUuid,
      settings: {
        id_counter: 1, custom_size: false,
        items: [{
          name: OBS_SOURCE, source_uuid: sourceUuid, id: 5, visible: true, locked: false, rotation: 0,
          pos: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, align: 5,
          bounds: { type: 'OBS_BOUNDS_NONE', align: 0, x: 0, y: 0 },
          crop_left: 0, crop_right: 0, crop_top: 0, crop_bottom: 0,
          private_settings: {},
        }],
      },
      filters: [], groups: [], mixers: [], canvas_uuid: crypto.randomUUID(),
    }],
    groups: [],
    transitions: [{ name: 'Cut', id: 'cut_transition', settings: { duration: 0 } }],
    current_transition: 'Cut',
    transition_duration: 0,
    quick_transitions: [],
    current_camera: 'LiveFace Cam',
    canvases: [],
    preview_locked: false,
    modules: {},
  };
}

const closeReason = (code, reason) => {
  if (code === 4009) return 'OBS rejected the WebSocket password';
  if (code === 4008) return 'OBS refused the connection';
  return reason ? 'OBS closed: ' + reason : 'OBS closed the connection (code ' + code + ')';
};

export class ObsClient {
  constructor({ WebSocketImpl, timeoutMs = 4000, requestTimeoutMs = 6000 } = {}) {
    const WS = WebSocketImpl || globalThis.WebSocket;
    if (!WS) throw new Error('WebSocket is not available — Node.js 22+ is required');
    this.WebSocketImpl = WS;
    this.timeoutMs = timeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.identified = false;
    this.hello = null;
  }

  async connect({ host = '127.0.0.1', port = OBS_DEFAULT_PORT, password = '' } = {}) {
    const h = loopbackHost(host);
    if (!h) throw new Error('OBS host must be local (127.0.0.1 or localhost)');
    const url = 'ws://' + h + ':' + normalizePort(port);
    const ws = new this.WebSocketImpl(url);
    this.ws = ws;
    const pass = String(password || '');

    const result = await new Promise((resolve, reject) => {
      let opened = false, settled = false, timer = null;
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err); else resolve(value);
      };
      const arm = (ms) => { clearTimeout(timer); timer = setTimeout(() => finish(new Error('OBS did not answer on ' + url + ' — open OBS → Tools → WebSocket Server Settings → Enable WebSocket server')), ms); };
      arm(this.timeoutMs);

      ws.onopen = () => { opened = true; };
      ws.onerror = () => {
        finish(new Error('OBS not reachable on ' + url + ' — open OBS → Tools → WebSocket Server Settings → Enable WebSocket server'));
      };
      ws.onclose = (ev) => {
        const e = ev || {};
        const err = new Error(closeReason(e.code, e.reason));
        if (!opened && !e.code) err.message = 'OBS not reachable on ' + url + ' — open OBS → Tools → WebSocket Server Settings → Enable WebSocket server';
        const pending = [...this.pending.values()];
        this.pending.clear();
        for (const p of pending) { clearTimeout(p.timer); p.reject(err); }
        finish(err);
      };
      ws.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
        if (!msg || typeof msg.op !== 'number') return;
        if (msg.op === 0 && msg.d) {
          this.hello = msg.d;
          const auth = msg.d.authentication;
          if (auth && !pass) {
            finish(new Error('OBS requires a WebSocket password'));
            try { ws.close(); } catch { /* ignore */ }
            return;
          }
          const identify = { rpcVersion: OBS_RPC_VERSION };
          if (auth) identify.authentication = obsAuth(pass, auth.salt, auth.challenge);
          try { ws.send(JSON.stringify({ op: 1, d: identify })); } catch (err) { finish(err); }
          arm(this.timeoutMs);
        } else if (msg.op === 2) {
          this.identified = true;
          finish(null, this.hello);
        } else if (msg.op === 7 && msg.d) {
          const p = this.pending.get(msg.d.requestId);
          if (!p) return;
          this.pending.delete(msg.d.requestId);
          clearTimeout(p.timer);
          const st = msg.d.requestStatus || {};
          if (st.result) p.resolve(msg.d.responseData || {});
          else {
            const err = new Error((st.comment ? st.comment + ' ' : '') + '(' + msg.d.requestType + ', code ' + st.code + ')');
            err.code = st.code;
            p.reject(err);
          }
        }
      };
    }).catch((err) => {
      try { ws.close(); } catch { /* ignore */ }
      this.ws = null;
      throw err;
    });
    return result;
  }

  request(requestType, requestData = {}, timeoutMs = this.requestTimeoutMs) {
    if (!this.ws) return Promise.reject(new Error('OBS is not connected'));
    const requestId = String(this.nextId++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new Error('OBS timed out on ' + requestType)); }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      try {
        const payload = { op: 6, d: { requestType, requestId } };
        if (requestData && Object.keys(requestData).length) payload.d.requestData = requestData;
        this.ws.send(JSON.stringify(payload));
      } catch (err) { clearTimeout(timer); this.pending.delete(requestId); reject(err); }
    });
  }

  close() {
    try { if (this.ws) this.ws.close(); } catch { /* ignore */ }
    this.ws = null;
    this.identified = false;
  }
}

// Create/update the LiveFace scene, browser source (with audio) and program selection.
export async function obsSetupScene(client, { url, width = 1920, height = 1080, allowedOrigins } = {}) {
  const stageUrl = sanitizeStageUrl(url, undefined, { allowedOrigins });
  const version = await client.request('GetVersion');
  const sceneList = await client.request('GetSceneList');
  const scenes = (sceneList.scenes || []).map((s) => s.sceneName);
  if (!scenes.includes(OBS_SCENE)) await client.request('CreateScene', { sceneName: OBS_SCENE });

  const inputs = await client.request('GetInputList');
  let existsInScene = false;
  const existingInput = (inputs.inputs || []).some((i) => i.inputName === OBS_SOURCE);
  if (existingInput) {
    try {
      await client.request('GetSceneItemId', { sceneName: OBS_SCENE, sourceName: OBS_SOURCE });
      existsInScene = true;
    } catch { existsInScene = false; }
    if (!existsInScene) {
      // Existing input sits in another scene: remove and recreate it inside LiveFace with our settings.
      try { await client.request('RemoveInput', { inputName: OBS_SOURCE }); } catch { /* ignore */ }
    }
  }
  const inputSettings = {
    url: stageUrl, width, height, local_file: false, shutdown: false,
    reroute_audio: true, webpage_controls: false,
  };
  if (existsInScene) {
    await client.request('SetInputSettings', { inputName: OBS_SOURCE, inputSettings, overlay: true });
  } else {
    await client.request('CreateInput', {
      sceneName: OBS_SCENE, inputName: OBS_SOURCE, inputKind: 'browser_source',
      inputSettings, sceneItemEnabled: true,
    });
  }

  let baseW = 1920, baseH = 1080;
  try {
    const v = await client.request('GetVideoSettings');
    if (v.baseWidth) baseW = v.baseWidth;
    if (v.baseHeight) baseH = v.baseHeight;
  } catch { /* keep defaults */ }
  let transformOk = false;
  try {
    const item = await client.request('GetSceneItemId', { sceneName: OBS_SCENE, sourceName: OBS_SOURCE });
    await client.request('SetSceneItemTransform', {
      sceneName: OBS_SCENE, sceneItemId: item.sceneItemId,
      sceneItemTransform: {
        alignment: 5, boundsType: 'OBS_BOUNDS_NONE', positionX: 0, positionY: 0,
        scaleX: baseW / width, scaleY: baseH / height, rotation: 0,
      },
    });
    transformOk = true;
  } catch { /* scene still works, user can fit it */ }

  let program = OBS_SCENE;
  try {
    await client.request('SetCurrentProgramScene', { sceneName: OBS_SCENE });
  } catch {
    try { await client.request('SetCurrentScene', { sceneName: OBS_SCENE }); } catch { /* ignore */ }
  }
  try { await client.request('SetInputMute', { inputName: OBS_SOURCE, inputMuted: false }); } catch { /* audio may be unavailable */ }

  return {
    obsVersion: version.obsVersion || '',
    scene: program, source: OBS_SOURCE, url: stageUrl,
    canvas: { width: baseW, height: baseH }, fitted: transformOk,
  };
}

export async function obsStatus(client) {
  const version = await client.request('GetVersion');
  let virtualCam = false;
  try { const vc = await client.request('GetVirtualCamStatus'); virtualCam = !!vc.outputActive; } catch { /* optional */ }
  let scene = '';
  try { const sc = await client.request('GetSceneList'); scene = sc.currentProgramSceneName || (sc.scenes && sc.scenes[0] && sc.scenes[0].sceneName) || ''; } catch { /* ignore */ }
  return { obsVersion: version.obsVersion || '', virtualCamera: virtualCam, scene };
}

// Where OBS keeps its WebSocket settings: plugin_config/obs-websocket/config.json (newer builds)
// and global.ini [OBSWebSocket] (older builds). Reading them lets LiveFace pick the right port and
// password by itself instead of making the user copy them out of OBS.
export function obsConfigPaths({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const out = [];
  let base = '';
  if (platform === 'win32') {
    const appData = env.APPDATA || (home ? path.join(home, 'AppData', 'Roaming') : '');
    if (appData) base = path.join(appData, 'obs-studio');
  } else if (platform === 'darwin') {
    if (home) base = path.join(home, 'Library', 'Application Support', 'obs-studio');
  } else {
    const cfgHome = env.XDG_CONFIG_HOME || (home ? path.join(home, '.config') : '');
    if (cfgHome) base = path.join(cfgHome, 'obs-studio');
  }
  if (!base) return out;
  out.push(path.join(base, 'plugin_config', 'obs-websocket', 'config.json'));
  out.push(path.join(base, 'global.ini'));
  return out;
}

const boolish = (v) => (v === true || /^(1|true|yes|on)$/i.test(String(v === undefined || v === null ? '' : v).trim()));

export function parseObsConfig(text) {
  const src = String(text || '').trim();
  if (!src) return null;
  if (src.startsWith('{')) {
    let j;
    try { j = JSON.parse(src); } catch { return null; }
    if (!j || typeof j !== 'object') return null;
    const cfg = {};
    if ('server_enabled' in j) cfg.enabled = boolish(j.server_enabled);
    if ('server_port' in j) { const n = Number(j.server_port); if (Number.isInteger(n) && n >= 1 && n <= 65535) cfg.port = n; }
    if ('auth_required' in j) cfg.authRequired = boolish(j.auth_required);
    if (typeof j.server_password === 'string') cfg.password = j.server_password;
    return Object.keys(cfg).length ? cfg : null;
  }
  const map = {};
  let inSection = false;
  for (const rawLine of src.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const sec = line.match(/^\[(.+)\]$/);
    if (sec) { inSection = /^obswebsocket$/i.test(sec[1].trim()); continue; }
    if (!inSection) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    let val = line.slice(eq + 1).trim();
    if (/^".*"$/.test(val)) val = val.slice(1, -1);
    map[key] = val;
  }
  if (!Object.keys(map).length) return null;
  const cfg = {};
  if ('serverenabled' in map) cfg.enabled = boolish(map.serverenabled);
  if ('serverport' in map) { const n = Number(map.serverport); if (Number.isInteger(n) && n >= 1 && n <= 65535) cfg.port = n; }
  if ('authrequired' in map) cfg.authRequired = boolish(map.authrequired);
  if (typeof map.serverpassword === 'string') cfg.password = map.serverpassword;
  return Object.keys(cfg).length ? cfg : null;
}

// Passwords to try from the config: the stored string, and its base64 form if an older build stored it encoded.
export function obsConfigPasswords(cfg) {
  const out = [];
  const raw = String(cfg && cfg.password || '');
  if (raw) out.push(raw);
  if (raw && /^[A-Za-z0-9+/]+=*$/.test(raw) && raw.length % 4 === 0) {
    try {
      const dec = Buffer.from(raw, 'base64').toString('utf8');
      if (dec && dec !== raw && /^[\x20-\x7e]+$/.test(dec) && !out.includes(dec)) out.push(dec);
    } catch { /* ignore */ }
  }
  return out;
}

export function readObsConfig(options = {}) {
  const fsImpl = options.fsImpl || fs;
  let paths = [];
  try { paths = obsConfigPaths(options); } catch { paths = []; }
  for (const p of paths) {
    try {
      const cfg = parseObsConfig(fsImpl.readFileSync(p, 'utf8'));
      if (cfg) return { found: true, path: p, ...cfg };
    } catch { /* try next location */ }
  }
  return { found: false };
}

export function tcpProbe(port, { host = '127.0.0.1', timeoutMs = 500, netImpl = net } = {}) {
  return new Promise((resolve) => {
    let settled = false, sock = null, timer = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (sock) sock.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    try { sock = netImpl.connect({ host, port }); } catch { resolve(false); return; }
    timer = setTimeout(() => finish(false), timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
    sock.once('timeout', () => finish(false));
  });
}

export function obsProcessRunning({ platform = process.platform, execFileImpl = execFile, timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    const done = (v) => resolve(!!v);
    try {
      if (platform === 'win32') {
        execFileImpl('tasklist', ['/FI', 'IMAGENAME eq obs64.exe', '/NH'], { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
          done(!err && /obs64\.exe/i.test(String(stdout || '')));
        });
      } else {
        execFileImpl('pgrep', ['-x', 'obs'], { timeout: timeoutMs }, (err, stdout) => {
          done(!err && String(stdout || '').trim().length > 0);
        });
      }
    } catch { done(false); }
  });
}

const friendly = (err, url) => {
  const msg = String(err && err.message || err || 'OBS error');
  if (/ECONNREFUSED|not reachable|did not answer/i.test(msg)) {
    return 'OBS not reachable on ' + url + ' — open OBS → Tools → WebSocket Server Settings → Enable WebSocket server';
  }
  return msg;
}

async function runObsAction(client, action, { url, stageUrl, allowedOrigins } = {}) {
  if (action === 'status') return { ok: true, ...(await obsStatus(client)) };
  if (action === 'setup') return { ok: true, ...(await obsSetupScene(client, { url: url || stageUrl, allowedOrigins })) };
  if (action === 'cam-on') {
    await client.request('StartVirtualCamera');
    const st = await obsStatus(client);
    return { ok: true, ...st, virtualCamera: true };
  }
  if (action === 'cam-off') {
    await client.request('StopVirtualCamera');
    const st = await obsStatus(client);
    return { ok: true, ...st, virtualCamera: false };
  }
  return { ok: false, error: 'unknown OBS action: ' + String(action) };
}

const isAuthMsg = (err) => /password|4009/i.test(String(err && err.message || err || ''));

// Explain a failed connect using OBS's own config, a port probe and the process list.
async function diagnoseObs({ h, requestedPort, triedPorts, lastErr, config, probe, processCheck, platform, env }) {
  const candidates = [...new Set([requestedPort, ...triedPorts, OBS_DEFAULT_PORT, OBS_DEFAULT_PORT + 1, OBS_DEFAULT_PORT + 2])].slice(0, 5);
  const listening = [];
  for (const p of candidates) {
    let up = false;
    try { up = await probe(p, { host: h }); } catch { up = false; }
    if (up) listening.push(p);
  }
  let obsRunning = null;
  try { obsRunning = await processCheck({ platform, env }); } catch { obsRunning = null; }
  const target = 'ws://' + h + ':' + requestedPort;
  const diagnosis = {
    obsRunning,
    configFound: !!config.found,
    configPath: config.found ? config.path : '',
    serverEnabled: config.found ? config.enabled : undefined,
    configPort: config.found ? config.port : undefined,
    listening,
    triedPorts,
  };
  let error;
  if (isAuthMsg(lastErr)) {
    error = 'OBS rejected the password — in OBS open Tools → WebSocket Server Settings → Show Connect Info and paste that password here';
  } else if (config.found && config.enabled === false) {
    error = 'OBS WebSocket server is switched off — in OBS open Tools → WebSocket Server Settings, tick Enable WebSocket server, press Apply';
  } else if (obsRunning === false && !listening.length) {
    error = 'OBS is not running — open OBS Studio, then press Check OBS';
  } else if (listening.length && !listening.includes(requestedPort)) {
    error = 'OBS is answering on port ' + listening[0] + ' (not ' + requestedPort + ') — set Port to ' + listening[0] + ' and press Check OBS';
  } else if (listening.includes(requestedPort) && !config.found && obsRunning === null) {
    error = 'Something is listening on ' + target + ' but it did not speak OBS WebSocket — check Tools → WebSocket Server Settings → Enable WebSocket server';
  } else {
    error = friendly(lastErr, target);
    if (obsRunning === true) error = 'OBS is open but its WebSocket server is off — in OBS: Tools → WebSocket Server Settings → tick Enable WebSocket server → Apply';
  }
  return { error, diagnosis };
}

// One-shot action used by POST /api/obs: connects, does the job, closes.
// If the requested port/password fails, OBS's own config and nearby ports are tried before giving up.
export async function obsAction(action, {
  host = '127.0.0.1', port = OBS_DEFAULT_PORT, password = '', url, stageUrl, WebSocketImpl, allowedOrigins,
  readConfig = readObsConfig, probe = tcpProbe, processCheck = obsProcessRunning, platform, env,
} = {}) {
  const h = loopbackHost(host);
  if (!h) return { ok: false, error: 'OBS host must be local (127.0.0.1 or localhost)' };
  const requestedPort = normalizePort(port);
  const givenPassword = String(password || '');
  let config = { found: false };
  try { config = readConfig({ platform, env }) || { found: false }; } catch { config = { found: false }; }
  const configPasswords = config.found ? obsConfigPasswords(config) : [];
  const triedPorts = [];
  const portCandidates = [];
  for (const p of [requestedPort, config.port, OBS_DEFAULT_PORT, OBS_DEFAULT_PORT + 1, OBS_DEFAULT_PORT + 2]) {
    if (p === undefined || p === null || p === '') continue;
    const n = normalizePort(p);
    if (!portCandidates.includes(n)) portCandidates.push(n);
  }
  const passCandidates = [...new Set([givenPassword, ...configPasswords])];
  let connected = false, via = null, lastErr = null, result = null, attempts = 0;
  for (const p of portCandidates) {
    if (connected) break;
    triedPorts.push(p);
    for (const pass of passCandidates) {
      const client = new ObsClient({ WebSocketImpl, timeoutMs: attempts === 0 ? 4000 : 1200 });
      attempts++;
      try {
        await client.connect({ host: h, port: p, password: pass });
        connected = true;
        via = { port: p, password: pass };
        result = await runObsAction(client, action, { url, stageUrl, allowedOrigins });
      } catch (err) {
        if (!connected) lastErr = err;
        else result = { ok: false, error: friendly(err, 'ws://' + h + ':' + p) };
      } finally {
        client.close();
      }
      if (connected) break;
    }
  }
  if (connected) {
    const auto = {};
    if (via.port !== requestedPort) auto.port = via.port;
    if (via.password !== givenPassword) auto.password = via.password;
    return Object.keys(auto).length ? { ...result, auto } : result;
  }
  const { error, diagnosis } = await diagnoseObs({ h, requestedPort, triedPorts, lastErr, config, probe, processCheck, platform, env });
  return { ok: false, error, diagnosis };
}
