import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  OBS_SCENE, OBS_SOURCE, OBS_DEFAULT_PORT, obsAuth, loopbackHost, normalizePort, sanitizeStageUrl,
  obsScenePreset, ObsClient, obsSetupScene, obsStatus, obsAction,
  obsConfigPaths, parseObsConfig, obsConfigPasswords, readObsConfig, tcpProbe, obsProcessRunning,
} from '../obs.mjs';

const SALT = 'salt123', CHALLENGE = 'challenge456';

// Scripted OBS WebSocket v5 server running on top of a fake WebSocket class.
function scriptedOBS({ password = '', auth = true, handlers = {}, closeOnConnect = null, silent = false, port = null } = {}) {
  const sockets = [];
  class Sock {
    constructor(url) {
      this.url = url; this.sent = []; this.closed = 0;
      sockets.push(this);
      if (silent) return;
      setTimeout(() => {
        if (port && !String(url).endsWith(':' + port)) { this.onclose && this.onclose({ code: 1006, reason: '' }); return; }
        if (closeOnConnect) { this.onclose && this.onclose(closeOnConnect); return; }
        this.onopen && this.onopen();
        const hello = { obsWebSocketVersion: '30.2.3', rpcVersion: 1 };
        if (auth) hello.authentication = { salt: SALT, challenge: CHALLENGE };
        this.onmessage({ data: JSON.stringify({ op: 0, d: hello }) });
      }, 0);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      this.sent.push(msg);
      if (msg.op === 1) {
        const ok = !auth || msg.d.authentication === obsAuth(password, SALT, CHALLENGE);
        setTimeout(() => {
          if (ok) this.onmessage({ data: JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }) });
          else this.onclose({ code: 4009, reason: 'Authentication failed.' });
        }, 0);
      } else if (msg.op === 6) {
        const h = handlers[msg.d.requestType];
        let res = typeof h === 'function' ? h(msg.d.requestData) : h;
        let failed = false;
        if (res && res.__error) { failed = true; res = res.__error; }
        const d = {
          requestType: msg.d.requestType, requestId: msg.d.requestId,
          requestStatus: failed ? { result: false, code: res.code || 600, comment: res.comment || 'failed' } : { result: true, code: 100 },
        };
        if (!failed) d.responseData = res === undefined ? {} : res;
        setTimeout(() => this.onmessage({ data: JSON.stringify({ op: 7, d }) }), 0);
      }
    }
    close(code = 1000, reason = '') {
      this.closed++;
      if (this.onclose) this.onclose({ code, reason });
    }
  }
  return { Sock, sockets };
}

const SETUP_HANDLERS = () => ({
  GetVersion: { obsVersion: '30.2.3' },
  GetSceneList: { scenes: [{ sceneName: 'Scene' }], currentProgramSceneName: 'Scene' },
  CreateScene: {},
  GetInputList: { inputs: [] },
  CreateInput: {},
  GetVideoSettings: { baseWidth: 2560, baseHeight: 1440 },
  GetSceneItemId: { sceneItemId: 7 },
  SetSceneItemTransform: {},
  SetCurrentProgramScene: {},
  SetInputMute: {},
});

test('sanitizeStageUrl accepts explicitly allowed Hub origins and keeps foreign hosts out', () => {
  const hub = 'http://192.168.1.20:8787';
  const fallback = 'http://127.0.0.1:8790/?stage=1';
  assert.equal(sanitizeStageUrl(hub + '/liveface/?stage=1&grant=v1.a.b', fallback, { allowedOrigins: [hub] }), hub + '/liveface/?stage=1&grant=v1.a.b');
  assert.equal(sanitizeStageUrl(hub + '/liveface/?stage=1', fallback), fallback, 'not allowed without the Hub origin');
  assert.equal(sanitizeStageUrl('http://evil.example.com/x', fallback, { allowedOrigins: [hub] }), fallback);
  const preset = obsScenePreset({ url: hub + '/liveface/?stage=1&grant=v1.a.b', allowedOrigins: [hub] });
  assert.equal(preset.sources.find((s) => s.id === 'browser_source').settings.url, hub + '/liveface/?stage=1&grant=v1.a.b');
  assert.equal(obsScenePreset({ url: 'https://hub.example.com/liveface/?stage=1', allowedOrigins: ['https://hub.example.com'] }).sources.find((s) => s.id === 'browser_source').settings.url, 'https://hub.example.com/liveface/?stage=1');
});

test('obsAuth matches the obs-websocket v5 formula', () => {
  const secret = crypto.createHash('sha256').update('supersecret' + 'saltsalt').digest('base64');
  const expected = crypto.createHash('sha256').update(secret + 'challenge').digest('base64');
  assert.equal(obsAuth('supersecret', 'saltsalt', 'challenge'), expected);
  assert.notEqual(obsAuth('other', 'saltsalt', 'challenge'), expected);
  assert.match(expected, /^[A-Za-z0-9+/]+=*$/);
});

test('loopbackHost and sanitizeStageUrl keep OBS/stage targets local', () => {
  assert.equal(loopbackHost('127.0.0.1'), '127.0.0.1');
  assert.equal(loopbackHost('localhost'), '127.0.0.1');
  assert.equal(loopbackHost('::1'), '127.0.0.1');
  assert.equal(loopbackHost('[::1]'), '127.0.0.1');
  assert.equal(loopbackHost(''), '127.0.0.1');
  assert.equal(loopbackHost('10.0.0.5'), null);
  assert.equal(loopbackHost('evil.example.com'), null);
  assert.equal(loopbackHost('127.0.0.1.evil.com'), null);
  assert.equal(normalizePort(4455), 4455);
  assert.equal(normalizePort(undefined), OBS_DEFAULT_PORT);
  assert.equal(normalizePort('abc'), OBS_DEFAULT_PORT);
  assert.equal(normalizePort(70000), OBS_DEFAULT_PORT);
  assert.equal(sanitizeStageUrl('http://127.0.0.1:8791/?stage=1'), 'http://127.0.0.1:8791/?stage=1');
  assert.equal(sanitizeStageUrl('http://localhost:8790/?stage=1'), 'http://localhost:8790/?stage=1');
  const fallback = 'http://127.0.0.1:8790/?stage=1';
  assert.equal(sanitizeStageUrl('http://evil.example.com/?stage=1', fallback), fallback);
  assert.equal(sanitizeStageUrl('file:///C:/x.html', fallback), fallback);
  assert.equal(sanitizeStageUrl('javascript:alert(1)', fallback), fallback);
  assert.equal(sanitizeStageUrl('', fallback), fallback);
});

test('obsScenePreset builds an importable scene collection with a browser source + audio', () => {
  const preset = obsScenePreset({ url: 'http://127.0.0.1:8790/?stage=1' });
  assert.equal(preset.current_scene, OBS_SCENE);
  assert.equal(preset.scene_order[0].name, OBS_SCENE);
  assert.equal(preset.scenes.length, 1);
  assert.equal(preset.scenes[0].name, OBS_SCENE);
  assert.equal(preset.sources.length, 1);
  const src = preset.sources[0];
  assert.equal(src.name, OBS_SOURCE);
  assert.equal(src.versioned_id, 'browser_source');
  assert.equal(src.settings.url, 'http://127.0.0.1:8790/?stage=1');
  assert.equal(src.settings.reroute_audio, true);
  assert.equal(src.settings.width, 1920);
  assert.equal(src.settings.height, 1080);
  assert.equal(preset.scenes[0].settings.items[0].name, OBS_SOURCE);
  assert.equal(preset.scenes[0].settings.items[0].source_uuid, src.uuid);
  assert.ok(src.uuid && preset.scenes[0].uuid);
  // external urls are neutralized
  const bad = obsScenePreset({ url: 'http://evil.example.com/x' });
  assert.match(bad.sources[0].settings.url, /^http:\/\/127\.0\.0\.1:/);
  assert.notEqual(obsScenePreset().scenes[0].uuid, obsScenePreset().scenes[0].uuid);
});

test('ObsClient connects with auth, sends requests and maps failed responses to errors', async () => {
  const { Sock, sockets } = scriptedOBS({
    password: 'pw123',
    handlers: { GetVersion: { obsVersion: '30.2.3' }, Boom: { __error: { code: 600, comment: 'nope' } } },
  });
  const client = new ObsClient({ WebSocketImpl: Sock });
  const hello = await client.connect({ host: 'localhost', port: 4456, password: 'pw123' });
  assert.equal(hello.obsWebSocketVersion, '30.2.3');
  assert.equal(sockets[0].url, 'ws://127.0.0.1:4456');
  const identify = sockets[0].sent.find((m) => m.op === 1);
  assert.equal(identify.d.rpcVersion, 1);
  assert.equal(identify.d.authentication, obsAuth('pw123', SALT, CHALLENGE));

  const version = await client.request('GetVersion');
  assert.equal(version.obsVersion, '30.2.3');
  const req = sockets[0].sent.find((m) => m.op === 6);
  assert.equal(req.d.requestType, 'GetVersion');
  assert.equal(req.d.requestData, undefined, 'empty data omitted');

  await assert.rejects(() => client.request('Boom'), /nope.*code 600/);
  client.close();
  assert.ok(sockets[0].closed > 0);
});

test('ObsClient rejects a wrong password and missing password clearly', async () => {
  const wrong = scriptedOBS({ password: 'right' });
  const c1 = new ObsClient({ WebSocketImpl: wrong.Sock });
  await assert.rejects(() => c1.connect({ host: '127.0.0.1', port: 4455, password: 'wrong' }), /password/i);

  const need = scriptedOBS({ password: 'right' });
  const c2 = new ObsClient({ WebSocketImpl: need.Sock });
  await assert.rejects(() => c2.connect({ host: '127.0.0.1', port: 4455, password: '' }), /requires a WebSocket password/);
  assert.equal(need.sockets[0].sent.filter((m) => m.op === 1).length, 0, 'no identify sent without password');
});

test('ObsClient connect without auth skips authentication and reports unreachable hosts', async () => {
  const open = scriptedOBS({ auth: false, handlers: { GetVersion: { obsVersion: '30.0.0' } } });
  const c = new ObsClient({ WebSocketImpl: open.Sock });
  await c.connect({ host: '127.0.0.1', port: 4455 });
  assert.equal(open.sockets[0].sent[0].d.authentication, undefined);
  c.close();

  await assert.rejects(() => new ObsClient({ WebSocketImpl: open.Sock }).connect({ host: '192.168.1.20' }), /local/i);
  const refused = scriptedOBS({ closeOnConnect: { code: 1006, reason: '' } });
  await assert.rejects(() => new ObsClient({ WebSocketImpl: refused.Sock }).connect({ host: '127.0.0.1', port: 4455 }), /not reachable|closed/i);
  const silent = scriptedOBS({ silent: true });
  await assert.rejects(() => new ObsClient({ WebSocketImpl: silent.Sock, timeoutMs: 60 }).connect({ host: '127.0.0.1', port: 4455 }), /did not answer/i);
});

test('obsSetupScene creates the scene, browser source with audio, fits it and selects it', async () => {
  const handlers = SETUP_HANDLERS();
  const { Sock, sockets } = scriptedOBS({ auth: false, handlers });
  const client = new ObsClient({ WebSocketImpl: Sock });
  await client.connect({ host: '127.0.0.1', port: 4455 });
  const out = await obsSetupScene(client, { url: 'http://127.0.0.1:8790/?stage=1' });
  const types = sockets[0].sent.filter((m) => m.op === 6).map((m) => m.d.requestType);
  assert.deepEqual(types.slice(0, 4), ['GetVersion', 'GetSceneList', 'CreateScene', 'GetInputList']);
  assert.ok(types.includes('CreateInput'));
  assert.ok(types.includes('SetSceneItemTransform'));
  assert.ok(types.includes('SetCurrentProgramScene'));
  const create = sockets[0].sent.find((m) => m.d && m.d.requestType === 'CreateInput').d.requestData;
  assert.equal(create.inputKind, 'browser_source');
  assert.equal(create.inputName, OBS_SOURCE);
  assert.equal(create.inputSettings.reroute_audio, true);
  assert.equal(create.inputSettings.url, 'http://127.0.0.1:8790/?stage=1');
  const tr = sockets[0].sent.find((m) => m.d && m.d.requestType === 'SetSceneItemTransform').d.requestData;
  assert.equal(tr.sceneItemId, 7);
  assert.equal(tr.sceneItemTransform.scaleX, 2560 / 1920);
  assert.equal(tr.sceneItemTransform.scaleY, 1440 / 1080);
  assert.equal(tr.sceneItemTransform.alignment, 5);
  assert.equal(out.scene, OBS_SCENE);
  assert.equal(out.obsVersion, '30.2.3');
  assert.equal(out.fitted, true);
  assert.deepEqual(out.canvas, { width: 2560, height: 1440 });
  client.close();
});

test('obsSetupScene reuses an existing source in the LiveFace scene and recreates one stuck in another scene', async () => {
  // Case 1: scene + input already exist -> SetInputSettings, no CreateInput
  const h1 = SETUP_HANDLERS();
  h1.GetSceneList = { scenes: [{ sceneName: OBS_SCENE }] };
  h1.GetInputList = { inputs: [{ inputName: OBS_SOURCE, inputKind: 'browser_source' }] };
  h1.GetSceneItemId = { sceneItemId: 3 };
  const r1 = scriptedOBS({ auth: false, handlers: h1 });
  const c1 = new ObsClient({ WebSocketImpl: r1.Sock });
  await c1.connect({ host: '127.0.0.1', port: 4455 });
  await obsSetupScene(c1, { url: 'http://127.0.0.1:8790/?stage=1' });
  const t1 = r1.sockets[0].sent.filter((m) => m.op === 6).map((m) => m.d.requestType);
  assert.ok(!t1.includes('CreateScene'), 'existing scene not recreated');
  assert.ok(t1.includes('SetInputSettings'));
  assert.ok(!t1.includes('CreateInput'));
  c1.close();

  // Case 2: input exists in a different scene -> RemoveInput then CreateInput
  const h2 = SETUP_HANDLERS();
  h2.GetInputList = { inputs: [{ inputName: OBS_SOURCE, inputKind: 'browser_source' }] };
  let asked = 0;
  h2.GetSceneItemId = () => (asked++ === 0 ? { __error: { code: 600, comment: 'No scene item' } } : { sceneItemId: 9 });
  const r2 = scriptedOBS({ auth: false, handlers: h2 });
  const c2 = new ObsClient({ WebSocketImpl: r2.Sock });
  await c2.connect({ host: '127.0.0.1', port: 4455 });
  await obsSetupScene(c2, { url: 'http://127.0.0.1:8790/?stage=1' });
  const t2 = r2.sockets[0].sent.filter((m) => m.op === 6).map((m) => m.d.requestType);
  assert.ok(t2.indexOf('RemoveInput') > -1 && t2.indexOf('CreateInput') > t2.indexOf('RemoveInput'));
  c2.close();
});

test('obsStatus and obsAction wire status, cam-on, cam-off and local-only errors', async () => {
  const handlers = {
    ...SETUP_HANDLERS(),
    GetVersion: { obsVersion: '30.2.3' },
    GetVirtualCamStatus: { outputActive: true },
    GetSceneList: { currentProgramSceneName: 'LiveFace', scenes: [{ sceneName: 'LiveFace' }] },
    StartVirtualCamera: {},
    StopVirtualCamera: {},
  };
  const { Sock, sockets } = scriptedOBS({ auth: false, handlers });
  const st = await obsAction('status', { host: '127.0.0.1', port: 4455, WebSocketImpl: Sock });
  assert.equal(st.ok, true);
  assert.equal(st.virtualCamera, true);
  assert.equal(st.scene, 'LiveFace');
  assert.equal(st.obsVersion, '30.2.3');
  assert.ok(sockets[sockets.length - 1].closed > 0, 'one-shot client closes');

  const off = await obsAction('cam-off', { host: '127.0.0.1', port: 4455, WebSocketImpl: Sock });
  assert.equal(off.ok, true);
  assert.ok(sockets[sockets.length - 1].sent.some((m) => m.d && m.d.requestType === 'StopVirtualCamera'));

  const setup = await obsAction('setup', { host: '127.0.0.1', port: 4455, url: 'http://127.0.0.1:8790/?stage=1', WebSocketImpl: Sock });
  assert.equal(setup.ok, true);
  assert.equal(setup.scene, 'LiveFace');

  const remote = await obsAction('status', { host: '10.0.0.9', port: 4455, WebSocketImpl: Sock });
  assert.equal(remote.ok, false);
  assert.match(remote.error, /local/i);

  const badAction = await obsAction('drop-tables', { host: '127.0.0.1', port: 4455, WebSocketImpl: Sock });
  assert.equal(badAction.ok, false);
  assert.match(badAction.error, /unknown OBS action/);

  const refused = scriptedOBS({ closeOnConnect: { code: 1006, reason: '' } });
  const quiet = { readConfig: () => ({ found: false }), probe: async () => false, processCheck: async () => null };
  const down = await obsAction('status', { host: '127.0.0.1', port: 4455, WebSocketImpl: refused.Sock, ...quiet });
  assert.equal(down.ok, false);
  assert.match(down.error, /not reachable|WebSocket Server Settings|closed/i);
  assert.equal(down.diagnosis.configFound, false);
  assert.deepEqual(down.diagnosis.listening, []);
});

test('parseObsConfig reads the new plugin config.json and the older global.ini forms', () => {
  const json = parseObsConfig(JSON.stringify({ first_load: false, server_enabled: true, server_port: 4466, auth_required: true, server_password: 'pw-json' }));
  assert.deepEqual(json, { enabled: true, port: 4466, authRequired: true, password: 'pw-json' });
  assert.deepEqual(parseObsConfig({}.toString()), null);
  assert.equal(parseObsConfig('not json or ini'), null);
  const ini = parseObsConfig('[OBSWebSocket]\nServerEnabled=false\nServerPort=4457\nAuthRequired=true\nServerPassword=secret\n[Other]\nServerPort=9\n');
  assert.deepEqual(ini, { enabled: false, port: 4457, authRequired: true, password: 'secret' });
  const paths = obsConfigPaths({ platform: 'win32', env: { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }, home: 'C:\\Users\\me' });
  assert.ok(paths[0].includes('plugin_config') && paths[0].endsWith('config.json'));
  assert.ok(paths[1].endsWith('global.ini'));
  assert.ok(obsConfigPaths({ platform: 'darwin', home: '/Users/me' }).every((p) => p.includes('obs-studio')));
  assert.ok(obsConfigPaths({ platform: 'linux', env: { XDG_CONFIG_HOME: '/x' }, home: '/home/me' })[0].startsWith('/x'));
  assert.equal(obsConfigPasswords({ password: 'plain' })[0], 'plain');
});

test('obsAction auto-fills the port and password from OBS config and reports what it used', async () => {
  const handlers = { GetVersion: { obsVersion: '31.0.0' }, GetVirtualCamStatus: { outputActive: false }, GetSceneList: { scenes: [] } };
  const { Sock, sockets } = scriptedOBS({ password: 'from-config', handlers, port: 4466 });
  const out = await obsAction('status', {
    host: '127.0.0.1', port: 4455, password: '', WebSocketImpl: Sock,
    readConfig: () => ({ found: true, enabled: true, port: 4466, authRequired: true, password: 'from-config' }),
    probe: async () => false, processCheck: async () => true,
  });
  assert.equal(out.ok, true);
  assert.equal(out.obsVersion, '31.0.0');
  assert.deepEqual(out.auto, { port: 4466, password: 'from-config' });
  assert.equal(sockets.find((s) => s.sent.length).url, 'ws://127.0.0.1:4466');
  assert.ok(sockets.some((s) => s.sent.some((m) => m.op === 1 && m.d.authentication === obsAuth('from-config', SALT, CHALLENGE))));
});

test('obsAction retries with the config password when the typed one is wrong and stays quiet when nothing changes', async () => {
  const handlers = { GetVersion: { obsVersion: '31.0.0' }, GetVirtualCamStatus: { outputActive: false }, GetSceneList: { scenes: [] } };
  const { Sock, sockets } = scriptedOBS({ password: 'right', handlers });
  const out = await obsAction('status', {
    host: '127.0.0.1', port: 4455, password: 'wrong', WebSocketImpl: Sock,
    readConfig: () => ({ found: true, enabled: true, port: 4455, password: 'right' }),
    probe: async () => true, processCheck: async () => true,
  });
  assert.equal(out.ok, true);
  assert.deepEqual(out.auto, { password: 'right' });
  assert.equal(sockets.length, 2, 'first attempt with the typed password, second with the config one');

  const same = await obsAction('status', {
    host: '127.0.0.1', port: 4455, password: 'right', WebSocketImpl: Sock,
    readConfig: () => ({ found: true, enabled: true, port: 4455, password: 'right' }),
    probe: async () => true, processCheck: async () => true,
  });
  assert.equal(same.ok, true);
  assert.equal(same.auto, undefined, 'no auto block when the saved settings worked');
});

test('obsAction diagnoses why OBS is unreachable: off, not running, other port, bad password', async () => {
  const refused = () => scriptedOBS({ closeOnConnect: { code: 1006, reason: '' } }).Sock;
  const base = { host: '127.0.0.1', port: 4455, password: '' };

  const off = await obsAction('status', { ...base, WebSocketImpl: refused(),
    readConfig: () => ({ found: true, enabled: false, port: 4455 }), probe: async () => false, processCheck: async () => true });
  assert.equal(off.ok, false);
  assert.match(off.error, /switched off.*Enable WebSocket server/i);
  assert.equal(off.diagnosis.serverEnabled, false);

  const notRunning = await obsAction('status', { ...base, WebSocketImpl: refused(),
    readConfig: () => ({ found: false }), probe: async () => false, processCheck: async () => false });
  assert.match(notRunning.error, /OBS is not running/i);
  assert.equal(notRunning.diagnosis.obsRunning, false);

  const otherPort = await obsAction('status', { ...base, WebSocketImpl: refused(),
    readConfig: () => ({ found: false }), probe: async (p) => p === 4456, processCheck: async () => true });
  assert.match(otherPort.error, /port 4456/);
  assert.deepEqual(otherPort.diagnosis.listening, [4456]);

  const wrongPw = scriptedOBS({ password: 'right' });
  const bad = await obsAction('status', { ...base, password: 'nope', WebSocketImpl: wrongPw.Sock,
    readConfig: () => ({ found: false }), probe: async () => true, processCheck: async () => true });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /rejected the password.*Show Connect Info/i);
  assert.equal(bad.auto, undefined);

  const quietHost = await obsAction('status', { ...base, WebSocketImpl: refused(),
    readConfig: () => ({ found: false }), probe: async (p) => p === 4455, processCheck: async () => true });
  assert.match(quietHost.error, /WebSocket Server Settings|switched off/i);
});
