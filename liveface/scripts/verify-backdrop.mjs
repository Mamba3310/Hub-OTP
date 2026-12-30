// Focused headless check for the background gallery: real canvas pixels for every preset,
// blur, uploaded photo, plus tile/slider wiring. Face model is blocked to keep it light.
// Run: node scripts/verify-backdrop.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer, listen } from '../server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT = path.join(ROOT, '.verify');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launch(args, port) {
  const proc = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
    '--window-size=1200,760', '--remote-debugging-port=' + port, '--autoplay-policy=no-user-gesture-required',
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', ...args, 'about:blank'], { stdio: 'ignore' });
  let targets = null;
  for (let i = 0; i < 80; i++) {
    try { targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json(); break; } catch { await sleep(150); }
  }
  if (!targets) throw new Error('chromium did not start');
  const page = targets.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  const events = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method === 'Runtime.consoleAPICalled') events.push('console.' + m.params.type + ': ' + m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    else if (m.method === 'Runtime.exceptionThrown') events.push('EXCEPTION: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  };
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression });
    if (r.result && r.result.exceptionDetails) throw new Error('eval failed: ' + JSON.stringify(r.result.exceptionDetails).slice(0, 400));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  return { proc, ws, send, evaluate, events };
}

const server = createServer();
const port = await listen(server, 0);
const base = 'http://127.0.0.1:' + port;
const b = await launch([], 9415);
await b.send('Runtime.enable');
await b.send('Page.enable');
await b.send('Network.enable');
// skip the 3.7 MB face landmarker: backgrounds only need the small selfie segmenter
await b.send('Network.setBlockedURLs', { urls: ['*face_landmarker.task*'] });
await b.send('Page.navigate', { url: base + '/' });
let hasApp = false;
for (let i = 0; i < 60; i++) {
  hasApp = await b.evaluate(`!!window.LiveFace`).catch(() => false);
  if (hasApp) break;
  await sleep(250);
}
if (!hasApp) console.log('events:', JSON.stringify(b.events.slice(0, 20)), 'title:', await b.evaluate('document.title').catch(() => '?'));
assert.ok(hasApp, 'app booted');

const corner = `(() => { const c = document.getElementById('stage'); const x = c.getContext('2d'); const p = x.getImageData(6, 6, 1, 1).data; const q = x.getImageData(640, 180, 1, 1).data; return [p[0], p[1], p[2], q[0], q[1], q[2]]; })()`;
// 9x9 luminance swing across a checkerboard cell edge: high = sharp room, low = blurred room
const patchRange = `(() => { const c = document.getElementById('stage'); const x = c.getContext('2d'); const d = x.getImageData(97, 123, 9, 9).data; let mn = 255, mx = 0; for (let i = 0; i < d.length; i += 4) { const l = (d[i] + d[i + 1] + d[i + 2]) / 3; mn = Math.min(mn, l); mx = Math.max(mx, l); } return mx - mn; })()`;

// light 960x540 stage keeps software GL responsive
await b.evaluate(`(() => { const s = document.getElementById('sel-res'); s.value = '960x540'; s.dispatchEvent(new Event('change')); })()`);
await b.evaluate(`window.LiveFace.startCamera()`);
for (let i = 0; i < 80; i++) {
  if (await b.evaluate(`window.LiveFace.getStatus().cameraOn`)) break;
  await sleep(200);
}
assert.ok(await b.evaluate(`window.LiveFace.getStatus().cameraOn`), 'camera started');
await b.evaluate(`window.LiveFace.setBackground('green')`);
let segReady = false;
for (let i = 0; i < 200; i++) {
  const s = await b.evaluate(`window.LiveFace.getStatus().seg`);
  if (s.ready || s.failed) { segReady = s.ready; break; }
  await sleep(250);
}
assert.ok(segReady, 'selfie segmenter loaded');
const frames = async (n = 3) => {
  for (let i = 0; i < n; i++) await sleep(350);
};

// swap the flat fake camera for a checkerboard so blur strength has edges to melt
await b.evaluate(`(async () => {
  const c = document.createElement('canvas'); c.width = 640; c.height = 480;
  const g = c.getContext('2d');
  for (let y = 0; y < 480; y += 48) for (let x = 0; x < 640; x += 48) {
    g.fillStyle = ((x / 48 + y / 48) % 2) ? '#ffffff' : '#000000';
    g.fillRect(x, y, 48, 48);
  }
  const v = document.getElementById('video');
  v.srcObject = c.captureStream(15);
  await v.play();
})()`);
await sleep(1200);

const results = {};
const snap = async (name) => {
  const s = await b.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT, 'bg-' + name + '.png'), Buffer.from(s.result.data, 'base64'));
};

await b.evaluate(`window.LiveFace.setBackground('camera')`);
await frames();
results.camera = await b.evaluate(corner);
const sharpRange = await b.evaluate(patchRange);
assert.ok(sharpRange > 50, 'checkerboard camera is sharp at the cell edge: ' + sharpRange);
await snap('camera');

await b.evaluate(`window.LiveFace.setBackground('green')`);
await frames();
results.green = await b.evaluate(corner);
assert.ok(results.green[0] < 20 && results.green[1] > 150 && results.green[2] < 90, 'green screen corner is #00b140: ' + results.green);
await snap('green');

for (const id of ['dark', 'sunset', 'loft', 'office', 'night']) {
  await b.evaluate(`window.LiveFace.setBackground('${id}')`);
  await frames();
  results[id] = await b.evaluate(corner);
  assert.notDeepEqual(results[id].slice(0, 3), results.camera.slice(0, 3), id + ' backdrop replaces the room corner');
  await snap(id);
}

await b.evaluate(`window.LiveFace.setBackground('blur')`);
await frames();
results.blur = await b.evaluate(corner);
const defaultBlurRange = await b.evaluate(patchRange);
assert.ok(defaultBlurRange < sharpRange - 20, 'default blur softens the room edge: ' + defaultBlurRange + ' vs sharp ' + sharpRange);
await snap('blur');

// blur strength slider: higher level = smaller proxy canvas = visibly smoother corner
const blurAt = async (v) => {
  await b.evaluate(`(() => { const s = document.getElementById('s-blur'); s.value = '${v}'; s.dispatchEvent(new Event('input')); })()`);
  await frames(2);
  return b.evaluate(corner);
};
await blurAt(0);
assert.equal(await b.evaluate(`window.LiveFace.getStatus().blur`), 0, 'blur slider stores its value');
const softRange = await b.evaluate(patchRange);
await blurAt(1);
assert.equal(await b.evaluate(`window.LiveFace.getStatus().blur`), 1);
const heavyRange = await b.evaluate(patchRange);
assert.ok(softRange > heavyRange + 20, 'blur slider melts the checkerboard edge: ' + softRange + ' -> ' + heavyRange);
await snap('blur-heavy');

// uploaded photo becomes a tile + paints behind the subject (solid magenta -> corner stays magenta)
const upload = await b.evaluate(`(async () => {
  const blob = await new Promise((res) => { const c = document.createElement('canvas'); c.width = 320; c.height = 180; const g = c.getContext('2d'); g.fillStyle = '#ff00ff'; g.fillRect(0, 0, 320, 180); c.toBlob(res, 'image/jpeg', 0.96); });
  window.LiveFace.addBgFromFile(new File([blob], 'magenta.jpg', { type: 'image/jpeg' }));
  const t0 = Date.now();
  while (!window.LiveFace.getStatus().bg.startsWith('img:') && Date.now() - t0 < 20000) await new Promise((r) => setTimeout(r, 150));
  return window.LiveFace.getStatus().bg;
})()`);
assert.ok(upload.startsWith('img:'), 'uploaded background selected: ' + upload);
await frames(2);
results.custom = await b.evaluate(corner);
assert.ok(results.custom[0] > 200 && results.custom[1] < 90 && results.custom[2] > 200, 'uploaded photo fills the backdrop: ' + results.custom);
await snap('custom');

// gallery wiring: tile click, tile count, delete
const tiles = await b.evaluate(`document.querySelectorAll('.bg-tile').length`);
assert.equal(tiles, 58 + 1, '55 presets + camera/blur/green + 1 uploaded photo');
const filterChips = await b.evaluate(`[...document.querySelectorAll('#bg-filter .chip')].map((c) => c.dataset.bgf + ':' + c.textContent.split(' ').pop())`);
assert.deepEqual(filterChips, ['all:59', 'indoor:17', 'office:17', 'public:16', 'studio:5', 'custom:1']);
await b.evaluate(`document.querySelector('#bg-filter .chip[data-bgf="public"]').click()`);
assert.equal(await b.evaluate(`document.querySelectorAll('.bg-tile').length`), 16, 'Public filter shows 16 public places');
await b.evaluate(`document.querySelector('#bg-filter .chip[data-bgf="all"]').click()`);
await b.evaluate(`document.querySelector('.bg-tile[data-bg="sunset"]').click()`);
assert.equal(await b.evaluate(`window.LiveFace.getStatus().bg`), 'sunset', 'tile click switches background');
await b.evaluate(`document.querySelector('.bg-tile[data-bg="${upload}"] .del').click()`);
assert.equal(await b.evaluate(`window.LiveFace.getStatus().backgrounds.custom`), 0, 'delete removes the photo');
assert.equal(await b.evaluate(`window.LiveFace.getStatus().bg`), 'sunset', 'deleting the active photo falls back to the real room');
assert.equal(await b.evaluate(`document.querySelectorAll('.bg-tile').length`), 58);

// new library scenes paint real pixels behind the subject
for (const id of ['in-living', 'in-penthouse', 'of-server', 'of-board', 'pb-cafe', 'pb-airport', 'pb-subway', 'pb-chapel', 'pb-taxi']) {
  await b.evaluate(`window.LiveFace.setBackground('${id}')`);
  await frames(2);
  results[id] = await b.evaluate(corner);
  assert.notDeepEqual(results[id].slice(0, 3), results.camera.slice(0, 3), id + ' replaces the room corner');
}

// voices: American Women / Men filter and picking
await b.evaluate(`document.querySelector('[data-tab="voice"]').click()`);
const voiceTotal = await b.evaluate(`document.querySelectorAll('#voices .voice').length`);
assert.equal(voiceTotal, 31, '31 built-in voices');
await b.evaluate(`document.querySelector('#voice-filter .chip[data-vg="us-f"]').click()`);
assert.equal(await b.evaluate(`document.querySelectorAll('#voices .voice').length`), 10, 'US Women shows 10');
await b.evaluate(`document.querySelector('#voice-filter .chip[data-vg="us-m"]').click()`);
assert.equal(await b.evaluate(`document.querySelectorAll('#voices .voice').length`), 10, 'US Men shows 10');
await b.evaluate(`window.LiveFace.pickVoice('us-m-texas'); document.querySelector('#voice-filter .chip[data-vg="all"]').click()`);
assert.equal(await b.evaluate(`window.LiveFace.getStatus().voice.selected`), 'us-m-texas');
assert.equal(await b.evaluate(`window.LiveFace.state.voice.settings.pitch`), -4.5);

// background sound: pick, switch, toggle off, volume
await b.evaluate(`document.querySelector('[data-tab="output"]').click()`);
assert.equal(await b.evaluate(`document.querySelectorAll('#amb-list .chip').length`), 13, 'Off + 12 sounds');
await b.evaluate(`document.querySelector('#amb-list .chip[data-amb="rain"]').click()`);
let amb = await b.evaluate(`window.LiveFace.getStatus().ambience`);
assert.equal(amb.enabled, true); assert.equal(amb.sound, 'rain'); assert.equal(amb.engine, true);
await sleep(300);
await b.evaluate(`document.querySelector('#amb-list .chip[data-amb="cafe"]').click()`);
amb = await b.evaluate(`window.LiveFace.getStatus().ambience`);
assert.equal(amb.sound, 'cafe', 'clicking another sound switches it');
await b.evaluate(`(() => { const s = document.getElementById('s-ambvol'); s.value = '0.7'; s.dispatchEvent(new Event('input')); })()`);
assert.equal(await b.evaluate(`window.LiveFace.state.ambience.volume`), 0.7);
await b.evaluate(`document.getElementById('btn-amb').click()`);
assert.equal(await b.evaluate(`window.LiveFace.getStatus().ambience.enabled`), false, 'toggle turns sound off');
await b.evaluate(`window.LiveFace.setAmbience('subway')`);
amb = await b.evaluate(`window.LiveFace.getStatus().ambience`);
assert.equal(amb.enabled, true); assert.equal(amb.sound, 'subway');
await b.evaluate(`document.querySelector('#amb-groups .chip[data-ambg="public"]').click()`);
assert.equal(await b.evaluate(`document.querySelectorAll('#amb-list .chip[data-amb]').length`), 8, 'Off + 7 public sounds');
await b.evaluate(`document.querySelector('#amb-groups .chip[data-ambg="all"]').click(); window.LiveFace.setAmbience('rain')`);

// clean UI shot of the Output tab with the gallery
await b.evaluate(`window.LiveFace.setBackground('sunset'); document.querySelector('[data-tab="output"]').click()`);
await frames(2);
await snap('gallery');
await b.evaluate(`document.querySelector('#bg-filter .chip[data-bgf="public"]').click()`);
await frames(2);
await snap('library-public');
await b.evaluate(`document.querySelector('[data-tab="voice"]').click(); window.LiveFace.setAmbience('cafe')`);
await frames(2);
await snap('voices-us');

console.log('background corner rgb:', JSON.stringify(results));
// the blocked landmarker fetch and MediaPipe's TFLite banner are expected in this light check
const all = b.events.filter((e) => e.startsWith('EXCEPTION') || e.startsWith('console.error'));
const errors = all.filter((e) => !/Failed to fetch|XNNPACK/.test(e));
console.log('errors:', errors.length ? JSON.stringify(errors) : 'none', '(expected noise: ' + (all.length - errors.length) + ')');
b.ws.close(); b.proc.kill('SIGKILL');
server.close();
await sleep(300);
process.exit(errors.length ? 1 : 0);
