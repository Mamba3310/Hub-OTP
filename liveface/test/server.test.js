import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, listen, resolveStatic, PUBLIC_DIR, APP_VERSION } from '../server.mjs';

async function withServer(fn, opts) {
  const server = createServer(opts);
  const port = await listen(server, 0);
  try { return await fn('http://127.0.0.1:' + port); }
  finally { await new Promise((r) => server.close(r)); }
}

test('resolveStatic blocks traversal and only serves files under root', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liveface-root-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<i>home</i>');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
  fs.mkdirSync(path.join(dir, 'sub'));
  assert.equal(resolveStatic(dir, '/'), path.join(dir, 'index.html'));
  assert.equal(resolveStatic(dir, '/sub'), null);
  assert.equal(resolveStatic(dir, '/a.txt'), path.join(dir, 'a.txt'));
  assert.equal(resolveStatic(dir, '/../server.mjs'), null);
  assert.equal(resolveStatic(dir, '/%2e%2e/server.mjs'), null);
  assert.equal(resolveStatic(dir, '/..%2f..%2fetc%2fpasswd'), null);
  assert.equal(resolveStatic(dir, '/missing.txt'), null);
  assert.equal(resolveStatic(dir, '/a.txt%00.png'), null);
  // sub directory without index resolves to null
  assert.equal(resolveStatic(dir, '/sub/index.html'), null);
});

test('GET / serves the app html and assets with correct mime types', async () => {
  await withServer(async (base) => {
    const index = await fetch(base + '/');
    assert.equal(index.status, 200);
    assert.match(index.headers.get('content-type'), /text\/html/);
    const html = await index.text();
    assert.match(html, /LiveFace/);
    assert.match(html, /app\.js/);
    const shortVer = APP_VERSION.split('.').slice(0, 2).join('.');
    assert.ok(html.includes('<span class="ver">' + shortVer + '</span>'), 'header version matches package');
    for (const id of ['lock-guide', 's-lock-stretch', 'btn-lock-flip', 'btn-lock-all']) {
      assert.ok(html.includes('id="' + id + '"'), 'lock control ' + id + ' present');
    }
    for (const id of ['btn-rec', 'st-rec', 'looks', 'look-name', 'btn-save-look', 'wizard', 'wiz-next', 'wiz-faces', 'wiz-voices', 'wiz-bgs', 'btn-help-wizard',
      'btn-duo', 'sel-face2', 'chk-ptt', 'btn-ptt', 'st-ptt', 'chk-duck', 's-duck', 'sb-pads', 'stage-link-in', 'btn-stage-copy',
      'btn-qr-toggle', 'qr-stage', 'sel-rec-format', 'trim-box', 'trim-start', 'trim-end', 'btn-trim', 'clip-list']) {
      assert.ok(html.includes('id="' + id + '"'), 'v0.6 control ' + id + ' present');
    }
    for (const id of ['vid-file', 'btn-vid-play', 'btn-vid-stop', 'vid-seek', 'btn-vid-loop', 'btn-vid-mute', 's-vidvol', 'sel-vid-speed', 'vid-time']) {
      assert.ok(html.includes('id="' + id + '"'), 'video source control ' + id + ' present');
    }
    assert.match(html, /data-tab="looks"/);
    assert.ok(html.includes('id="st-role"'), 'Hub role pill present');
    const appJs = await (await fetch(base + '/app.js')).text();
    assert.match(appJs, /loadSession/);
    assert.match(appJs, /stageLink\(/);
    assert.match(appJs, /\/api\/presence/);
    // Hub stage-off self-heal: the model pill and role pill recover without a manual reload.
    assert.match(appJs, /function refreshSession/);
    assert.match(appJs, /function retryModels/);
    assert.match(appJs, /function classifyModelFailure/);
    assert.match(appJs, /model blocked · stage off/);
    assert.match(appJs, /model failed — click to retry/);
    assert.match(appJs, /function startRecover/);
    const css = await (await fetch(base + '/styles.css')).text();
    assert.match(css, /\.pill\.click\s*\{\s*cursor:\s*pointer/);

    // Standalone has no /api/session: session stays local and the model loads normally.
    assert.equal((await fetch(base + '/api/session')).status, 404);

    const js = await fetch(base + '/faceswap.js');
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /text\/javascript/);

    const wasm = await fetch(base + '/vendor/mediapipe/wasm/vision_wasm_internal.wasm');
    assert.equal(wasm.status, 200);
    assert.equal(wasm.headers.get('content-type'), 'application/wasm');
    assert.ok(Number(wasm.headers.get('content-length')) > 1000000);

    const model = await fetch(base + '/vendor/mediapipe/face_landmarker.task');
    assert.equal(model.status, 200);
    assert.ok(Number(model.headers.get('content-length')) > 1000000);

    const preset = await fetch(base + '/presets/preset1.png');
    assert.equal(preset.status, 200);
    assert.equal(preset.headers.get('content-type'), 'image/png');
    for (let i = 1; i <= 30; i++) {
      const r = await fetch(base + '/presets/preset' + i + '.png');
      assert.equal(r.status, 200, 'preset' + i);
      await r.arrayBuffer();
    }
  });
});

test('/api/health reports name and version, unknown paths 404, traversal blocked', async () => {
  await withServer(async (base) => {
    const h = await fetch(base + '/api/health');
    assert.equal(h.status, 200);
    const j = await h.json();
    assert.equal(j.ok, true);
    assert.equal(j.name, 'LiveFace');
    assert.match(j.version, /^\d+\.\d+\.\d+$/);
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(j.version, pkg.version, 'health version matches package.json');

    assert.equal((await fetch(base + '/nope.html')).status, 404);
    assert.equal((await fetch(base + '/..%2fserver.mjs')).status, 404);
    assert.equal((await fetch(base + '/api/health', { method: 'POST' })).status, 405);
    const pres = await (await fetch(base + '/api/presence')).json();
    assert.equal(pres.ok, true);
    assert.deepEqual(pres.presence, []);
    const post = await (await fetch(base + '/api/presence', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ active: true }) })).json();
    assert.equal(post.ok, true);
    assert.equal(post.standalone, true);
  });
});

test('HEAD returns headers without a body', async () => {
  await withServer(async (base) => {
    const res = await fetch(base + '/styles.css', { method: 'HEAD' });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/css/);
    assert.ok(Number(res.headers.get('content-length')) > 100);
    assert.equal(await res.text(), '');
  });
});

test('public dir contains the vendored model, wasm, presets and voice worklet', () => {
  for (const rel of [
    'index.html', 'app.js', 'faceswap.js', 'voicemod.js', 'backdrop.js', 'ambience.js', 'routing.js', 'styles.css', 'voice-worklet.js',
    'identities.js', 'storage.js', 'recorder.js', 'wizard.js', 'videosource.js', 'qr.js', 'soundboard.js', 'duo.js',
    'vendor/mediapipe/vision_bundle.mjs', 'vendor/mediapipe/face_landmarker.task',
    'vendor/mediapipe/selfie_segmenter.tflite', 'vendor/mediapipe/wasm/vision_wasm_internal.js',
    'vendor/mediapipe/wasm/vision_wasm_internal.wasm', 'vendor/mediapipe/wasm/vision_wasm_nosimd_internal.js',
    'vendor/mediapipe/wasm/vision_wasm_nosimd_internal.wasm',
    'presets/preset1.png', 'presets/preset15.png', 'presets/preset16.png', 'presets/preset30.png',
    'presets/sheet-women.jpg', 'presets/sheet-men.jpg',
  ]) assert.ok(fs.existsSync(path.join(PUBLIC_DIR, rel)), 'missing ' + rel);
});

test('/api/obs validates method, body, loopback host and forwards actions to OBS', async () => {
  const calls = [];
  await withServer(async (base) => {
    assert.equal((await fetch(base + '/api/obs')).status, 405);
    const bad = await fetch(base + '/api/obs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).ok, false);

    const res = await fetch(base + '/api/obs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'setup', host: '127.0.0.1', port: 4455, password: 'pw', url: 'http://127.0.0.1:8790/?stage=1' }),
    });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.ok, true);
    assert.equal(j.scene, 'LiveFace');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].action, 'setup');
    assert.equal(calls[0].opts.host, '127.0.0.1');
    assert.equal(calls[0].opts.password, 'pw');
    assert.equal(calls[0].opts.url, 'http://127.0.0.1:8790/?stage=1');
    assert.match(calls[0].opts.stageUrl, /^http:\/\/127\.0\.0\.1:\d+\/\?stage=1$/);

    // The real handler rejects non-local OBS hosts before ever opening a socket.
    const remote = await fetch(base + '/api/obs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'status', host: '10.0.0.8', port: 4455 }),
    });
    const rj = await remote.json();
    assert.equal(rj.ok, false);
    assert.match(rj.error, /local/i);
  }, {
    obsActionImpl: async (action, opts) => { calls.push({ action, opts }); return { ok: true, scene: 'LiveFace' }; },
  });
});

test('GET /api/obs/preset downloads a LiveFace scene collection for the stage url', async () => {
  await withServer(async (base) => {
    const res = await fetch(base + '/api/obs/preset?url=' + encodeURIComponent('http://127.0.0.1:8790/?stage=1'));
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/json/);
    assert.match(res.headers.get('content-disposition'), /LiveFace-scene\.json/);
    const preset = await res.json();
    assert.equal(preset.current_scene, 'LiveFace');
    assert.equal(preset.sources[0].settings.url, 'http://127.0.0.1:8790/?stage=1');
    assert.equal(preset.sources[0].settings.reroute_audio, true);
    assert.equal((await fetch(base + '/api/obs/preset', { method: 'POST' })).status, 405);

    const head = await fetch(base + '/api/obs/preset', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');

    const h = await (await fetch(base + '/api/health')).json();
    assert.equal(h.obs.websocket, true);
    assert.equal(h.obs.defaultPort, 4455);
  });
});
