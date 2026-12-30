// Headless Chromium verification: fake camera fed a real face (Y4M), live MediaPipe tracking,
// swap render, voice graph + sample voice, screenshots. Run: node scripts/verify-browser.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createServer, listen } from '../server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT = path.join(ROOT, '.verify');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launch(args, port) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'liveface-chrome-'));
  const proc = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
    '--user-data-dir=' + profile, '--window-size=1360,860', '--remote-debugging-port=' + port, '--autoplay-policy=no-user-gesture-required',
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', ...args, 'about:blank'], { stdio: 'ignore' });
  let targets = null;
  for (let i = 0; i < 60; i++) {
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

// 1) render preset1.png into a 640x480 RGBA frame via a throwaway chromium, then build a 30-frame Y4M.
const server = createServer();
const port = await listen(server, 0);
const base = 'http://127.0.0.1:' + port;
const p1 = 9500 + Math.floor(Math.random() * 300);
const p2 = p1 + 1;
const b1 = await launch([], p1);
await b1.send('Runtime.enable');
await b1.send('Page.enable');
await b1.send('Page.navigate', { url: base + '/presets/preset1.png' });
await sleep(900);
const frameB64 = await b1.evaluate(`(async () => {
  const img = new Image(); img.src = '/presets/preset1.png'; await img.decode();
  const c = document.createElement('canvas'); c.width = 640; c.height = 480;
  const ctx = c.getContext('2d');
  const s = Math.max(640 / img.width, 480 / img.height);
  const w = img.width * s, h = img.height * s;
  ctx.drawImage(img, (640 - w) / 2, (480 - h) / 2 - 10, w, h);
  const d = ctx.getImageData(0, 0, 640, 480).data;
  let bin = ''; for (let i = 0; i < d.length; i += 0x8000) bin += String.fromCharCode.apply(null, d.subarray(i, i + 0x8000));
  return btoa(bin);
})()`);
b1.ws.close(); b1.proc.kill('SIGKILL');
const rgba = Buffer.from(frameB64, 'base64');
const W = 640, H = 480;
function rgbToYuv(r, g, b) {
  return [Math.round(0.299 * r + 0.587 * g + 0.114 * b), Math.round(-0.168736 * r - 0.331264 * g + 0.5 * b + 128), Math.round(0.5 * r - 0.418688 * g - 0.081312 * b + 128)];
}
const yPlane = Buffer.alloc(W * H), uPlane = Buffer.alloc((W / 2) * (H / 2)), vPlane = Buffer.alloc((W / 2) * (H / 2));
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const i = (y * W + x) * 4;
  const [Y] = rgbToYuv(rgba[i], rgba[i + 1], rgba[i + 2]);
  yPlane[y * W + x] = Y;
}
for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2) {
  let su = 0, sv = 0;
  for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
    const i = ((y + dy) * W + (x + dx)) * 4;
    const [, u, v] = rgbToYuv(rgba[i], rgba[i + 1], rgba[i + 2]);
    su += u; sv += v;
  }
  uPlane[(y / 2) * (W / 2) + x / 2] = Math.round(su / 4);
  vPlane[(y / 2) * (W / 2) + x / 2] = Math.round(sv / 4);
}
const y4mPath = path.join(OUT, 'face.y4m');
const header = Buffer.from('YUV4MPEG2 W' + W + ' H' + H + ' F30:1 Ip A1:1 C420jpeg\n');
const frameData = Buffer.concat([Buffer.from('FRAME\n'), yPlane, uPlane, vPlane]);
const chunks = [header];
for (let f = 0; f < 30; f++) chunks.push(frameData);
fs.writeFileSync(y4mPath, Buffer.concat(chunks));

// 2) launch the real verification browser with the face as fake camera
const b = await launch(['--use-file-for-fake-video-capture=' + y4mPath], p2);
await b.send('Runtime.enable');
await b.send('Page.enable');
await b.send('Page.navigate', { url: base + '/' });
await sleep(500);
// wait for the model pill
let ready = false;
for (let i = 0; i < 80; i++) {
  const label = await b.evaluate(`document.getElementById('st-model').textContent`).catch(() => '');
  if (label === 'model ready') { ready = true; break; }
  await sleep(250);
}
console.log('model ready:', ready);
const faceOk = await b.evaluate(`window.LiveFace.selectFace('preset2')`);
console.log('preset2 prepared:', faceOk);
const snap1 = await b.send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, '01-face-picked.png'), Buffer.from(snap1.result.data, 'base64'));
await b.evaluate(`window.LiveFace.startCamera()`);
await sleep(2600);
let status = await b.evaluate(`window.LiveFace.getStatus()`);
console.log('status after camera:', JSON.stringify(status));
// warm up another second for smoother fps
await sleep(1200);
status = await b.evaluate(`window.LiveFace.getStatus()`);
console.log('status steady:', JSON.stringify(status));
const snap2 = await b.send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, '02-swapped.png'), Buffer.from(snap2.result.data, 'base64'));

// face lock: Auto -> Edit (sliders, height, flip, guide) -> gestures/keys -> Apply all -> Reset -> back to Auto
const lockEdit = await b.evaluate(`(() => {
  const st = () => window.LiveFace.getStatus().lock;
  const auto0 = JSON.stringify(st());
  document.querySelector('#lock-mode [data-lock="edit"]').click();
  const set = (id, v) => { const el = document.getElementById(id); el.value = String(v); el.dispatchEvent(new Event('input')); };
  set('s-lock-scale', 1.2); set('s-lock-stretch', 1.15); set('s-lock-x', 12); set('s-lock-y', -6); set('s-lock-rot', 8);
  document.getElementById('btn-lock-flip').click();
  return JSON.stringify({ auto0, edit: st(), visible: !document.getElementById('lock-edit').hidden,
    pill: document.getElementById('st-lock').textContent, scaleLabel: document.getElementById('v-lock-scale').textContent,
    stretchLabel: document.getElementById('v-lock-stretch').textContent,
    xLabel: document.getElementById('v-lock-x').textContent, rotLabel: document.getElementById('v-lock-rot').textContent,
    flipActive: document.getElementById('btn-lock-flip').classList.contains('active'),
    allShown: !document.getElementById('btn-lock-all').hidden,
    resetShown: !document.getElementById('btn-lock-reset').hidden, cursor: document.getElementById('stage').classList.contains('lock-edit') });
})()`);
console.log('face lock edit:', lockEdit);
await sleep(800);
const lockGuide = await b.evaluate(`(() => {
  const g = document.getElementById('lock-guide');
  const cs = getComputedStyle(g);
  return JSON.stringify({ hidden: g.hidden, display: cs.display, w: g.style.width, h: g.style.height, transform: g.style.transform, flip: g.classList.contains('flip') });
})()`);
console.log('face lock guide:', lockGuide);
const snapLock = await b.send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, '02b-lock-edit.png'), Buffer.from(snapLock.result.data, 'base64'));
const cleanGuide = await b.evaluate(`(() => {
  document.getElementById('btn-stage').click();
  const hiddenInClean = getComputedStyle(document.getElementById('lock-guide')).display === 'none';
  document.getElementById('btn-stage').click();
  return JSON.stringify({ hiddenInClean });
})()`);
console.log('face lock guide clean:', cleanGuide);
const lockGestures = await b.evaluate(`(async () => {
  const stage = document.getElementById('stage');
  const st = () => window.LiveFace.getStatus().lock;
  const key = (k, shiftKey = false) => window.dispatchEvent(new KeyboardEvent('keydown', { key: k, shiftKey, bubbles: true, cancelable: true }));
  const scale0 = st().scale;
  stage.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }));
  const scaleWheel = st().scale;
  const dx0 = st().dx; key('ArrowRight'); const dx1 = st().dx; key('ArrowRight', true); const dx2 = st().dx;
  const rot0 = st().rot; key(']'); const rot1 = st().rot;
  const flip0 = st().flip; key('f'); const flip1 = st().flip;
  const rect = stage.getBoundingClientRect();
  const p = (type, id, x, y) => stage.dispatchEvent(new PointerEvent(type, { pointerId: id, clientX: x, clientY: y, bubbles: true, cancelable: true, pointerType: 'mouse' }));
  const dxDrag0 = st().dx;
  p('pointerdown', 1, rect.left + 100, rect.top + 100); p('pointermove', 1, rect.left + 140, rect.top + 120); p('pointerup', 1, rect.left + 140, rect.top + 120);
  const dxDrag1 = st().dx;
  await new Promise((r) => setTimeout(r, 380));
  const scalePinch0 = st().scale;
  p('pointerdown', 2, rect.left + 320, rect.top + 100); p('pointerdown', 3, rect.left + 420, rect.top + 100);
  p('pointermove', 3, rect.left + 480, rect.top + 100);
  p('pointerup', 3, rect.left + 480, rect.top + 100); p('pointerup', 2, rect.left + 480, rect.top + 100);
  const scalePinch1 = st().scale;
  await new Promise((r) => setTimeout(r, 420));
  p('pointerdown', 4, rect.left + 120, rect.top + 120); p('pointerup', 4, rect.left + 120, rect.top + 120);
  p('pointerdown', 5, rect.left + 120, rect.top + 120); p('pointerup', 5, rect.left + 120, rect.top + 120);
  const afterTap = st();
  return JSON.stringify({ scale0, scaleWheel, dx0, dx1, dx2, rot0, rot1, flip0, flip1, dxDrag0, dxDrag1, scalePinch0, scalePinch1,
    afterTap: { dx: afterTap.dx, dy: afterTap.dy, scale: afterTap.scale, stretch: afterTap.stretch, rot: afterTap.rot, flip: afterTap.flip, mode: afterTap.mode } });
})()`);
console.log('face lock gestures:', lockGestures);
const lockAfter = await b.evaluate(`(() => {
  const set = (id, v) => { const el = document.getElementById(id); el.value = String(v); el.dispatchEvent(new Event('input')); };
  set('s-lock-scale', 1.1); set('s-lock-stretch', 1.05); set('s-lock-x', 4);
  document.getElementById('btn-lock-all').click();
  const locks = window.LiveFace.state.faceLocks;
  const applied = { preset1: locks.preset1 && locks.preset1.mode, preset2: locks.preset2 && locks.preset2.scale, defaultLock: locks.default && locks.default.scale,
    fittedTiles: document.querySelectorAll('.face.fitted').length };
  document.getElementById('btn-lock-reset').click();
  const reset = JSON.stringify(window.LiveFace.getStatus().lock);
  const otherKept = locks.preset1 && locks.preset1.mode === 'edit' && locks.preset1.scale === 1.1;
  document.querySelector('#lock-mode [data-lock="auto"]').click();
  return JSON.stringify({ applied, reset, otherKept, auto: window.LiveFace.getStatus().lock,
    slidersHidden: document.getElementById('lock-edit').hidden, resetHidden: document.getElementById('btn-lock-reset').hidden,
    pill: document.getElementById('st-lock').textContent });
})()`);
console.log('face lock reset/auto:', lockAfter);

// original toggle for comparison
await b.evaluate(`document.getElementById('btn-swap').click()`);
await sleep(350);
const snap3 = await b.send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, '03-original.png'), Buffer.from(snap3.result.data, 'base64'));
await b.evaluate(`document.getElementById('btn-swap').click()`);

// green screen backdrop check (wait for the selfie segmenter + a couple of masked frames)
await b.evaluate(`(() => { const s = document.getElementById('sel-bg'); s.value = 'green'; s.dispatchEvent(new Event('change')); })()`);
let segReady = false;
for (let i = 0; i < 60; i++) {
  const st = await b.evaluate(`window.LiveFace.getStatus().seg`);
  if (st && st.ready && st.maskAge >= 0) { segReady = true; break; }
  await sleep(250);
}
console.log('segmenter ready:', segReady);
await sleep(2500);
status = await b.evaluate(`window.LiveFace.getStatus()`);
console.log('status green:', JSON.stringify({ seg: status.seg, perf: status.perf }));
const bgStatus = await b.evaluate(`(() => { const c = document.getElementById('stage'); const x = c.getContext('2d'); const p = x.getImageData(4, 4, 1, 1).data; return [p[0],p[1],p[2]]; })()`);
console.log('green backdrop corner rgb:', JSON.stringify(bgStatus));
const snap4 = await b.send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, '04-greenscreen.png'), Buffer.from(snap4.result.data, 'base64'));

// scene, blur and uploaded-photo backgrounds (corner pixel must show the backdrop, not the room)
const corner = `(() => { const c = document.getElementById('stage'); const x = c.getContext('2d'); const p = x.getImageData(4, 4, 1, 1).data; return [p[0],p[1],p[2]]; })()`;
// slow software GL can take a while to build the selfie segmenter — wait for it before judging pixels
for (let i = 0; i < 120; i++) {
  const ready = await b.evaluate(`window.LiveFace.getStatus().seg.ready || window.LiveFace.getStatus().seg.failed`).catch(() => false);
  if (ready) break;
  await sleep(250);
}
const waitMask = async () => { for (let i = 0; i < 40; i++) { const m = await b.evaluate(`window.LiveFace.getStatus().seg.maskAge`).catch(() => -1); if (m >= 0 && m < 5000) break; await sleep(150); } };
await b.evaluate(`window.LiveFace.setBackground('sunset')`);
await waitMask();
await sleep(900);
const sunsetCorner = await b.evaluate(corner);
console.log('sunset backdrop corner rgb:', JSON.stringify(sunsetCorner));
const snap4b = await b.send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, '04b-sunset.png'), Buffer.from(snap4b.result.data, 'base64'));
await b.evaluate(`window.LiveFace.setBackground('blur')`);
await sleep(900);
const blurCorner = await b.evaluate(corner);
console.log('blur backdrop corner rgb:', JSON.stringify(blurCorner));
const snap4c = await b.send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, '04c-blur.png'), Buffer.from(snap4c.result.data, 'base64'));
const customBg = await b.evaluate(`(async () => {
  const blob = await new Promise((res) => { const c = document.createElement('canvas'); c.width = 160; c.height = 90; const g = c.getContext('2d'); g.fillStyle = '#ff00ff'; g.fillRect(0, 0, 160, 90); c.toBlob(res, 'image/jpeg', 0.95); });
  window.LiveFace.addBgFromFile(new File([blob], 'magenta.jpg', { type: 'image/jpeg' }));
  const t0 = Date.now();
  while (!window.LiveFace.getStatus().bg.startsWith('img:') && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 150));
  return JSON.stringify({ bg: window.LiveFace.getStatus().bg, custom: window.LiveFace.getStatus().backgrounds.custom, tiles: document.querySelectorAll('.bg-tile').length });
})()`);
console.log('custom background:', customBg);
await sleep(900);
const customCorner = await b.evaluate(corner);
console.log('custom backdrop corner rgb:', JSON.stringify(customCorner));
const snap4d = await b.send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, '04d-custom-bg.png'), Buffer.from(snap4d.result.data, 'base64'));
await b.evaluate(`window.LiveFace.setBackground('camera')`);
await sleep(300);

// voice panel + preset switch + custom voice from a sample WAV
await b.evaluate(`document.querySelector('[data-tab="voice"]').click()`);
await b.evaluate(`window.LiveFace.pickVoice('robot')`);
await sleep(400);
const voiceState1 = await b.evaluate(`JSON.stringify({ s: window.LiveFace.getStatus().voice, chips: [...document.querySelectorAll('.voice')].map(v=>v.textContent + (v.classList.contains('active')?'*':'')) })`);
console.log('voice after pick robot:', voiceState1);
const addSample = await b.evaluate(`(async () => {
  const sr = 24000, len = sr; const buf = new ArrayBuffer(44 + len * 2); const dv = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); dv.setUint32(4, 36 + len * 2, true); w(8, 'WAVEfmt '); dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); dv.setUint16(22, 1, true); dv.setUint32(24, sr, true); dv.setUint32(28, sr * 2, true);
  dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); w(36, 'data'); dv.setUint32(40, len * 2, true);
  for (let i = 0; i < len; i++) { const sample = Math.sin(2 * Math.PI * 105 * i / sr) * 0.4 + Math.sin(6 * Math.PI * 105 * i / sr) * 0.12; dv.setInt16(44 + i * 2, Math.round(sample * 32767), true); }
  const file = new File([buf], 'my-low-voice.wav', { type: 'audio/wav' });
  await window.LiveFace.addVoiceFromSample(file);
  return JSON.stringify({ custom: window.LiveFace.state.voice.custom.map(v => v.name + '|' + v.settings.pitch), selected: window.LiveFace.state.voice.selected });
})()`);
console.log('sample voice:', addSample);
const snap5 = await b.send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, '05-voice.png'), Buffer.from(snap5.result.data, 'base64'));

// outputs tab + clean stage
await b.evaluate(`document.querySelector('[data-tab="output"]').click()`);
await sleep(250);
const snap6 = await b.send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, '06-output.png'), Buffer.from(snap6.result.data, 'base64'));
await b.evaluate(`document.getElementById('btn-stage').click()`);
await sleep(400);
const snap7 = await b.send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, '07-clean-stage.png'), Buffer.from(snap7.result.data, 'base64'));

// studio: output routing, delay, fallback, OBS proxy and tab-share flow
await b.evaluate(`document.getElementById('btn-stage').click()`);
await sleep(200);
await b.evaluate(`document.querySelector('[data-tab="studio"]').click()`);
await sleep(250);
const studio0 = await b.evaluate(`JSON.stringify({
  pane: !document.getElementById('pane-studio').hidden,
  outOptions: document.getElementById('sel-out').options.length,
  obsHost: document.getElementById('obs-host').value,
  presetHref: document.getElementById('btn-obs-preset').getAttribute('href'),
  inputs: ['sel-out','chk-autocable','chk-monitor','s-delay','btn-share','btn-obs-setup','btn-obs-cam-on','st-obs'].every((id) => !!document.getElementById(id)),
})`);
console.log('studio controls:', studio0);
await b.evaluate(`(() => { const s = document.getElementById('s-delay'); s.value = '150'; s.dispatchEvent(new Event('input')); })()`);
await b.evaluate(`(() => { const s = document.getElementById('sel-fallback'); s.value = 'hold'; s.dispatchEvent(new Event('change')); })()`);
await sleep(150);
const studio1 = await b.evaluate(`JSON.stringify({ delayMs: window.LiveFace.getStatus().routing.delayMs, delayLabel: document.getElementById('v-delay').textContent, fallback: window.LiveFace.getStatus().fallback, adaptive: window.LiveFace.getStatus().adaptive })`);
console.log('studio routing:', studio1);
const obsDown = await b.evaluate(`window.LiveFace.obsCall('status')`);
console.log('obs down:', JSON.stringify(obsDown));
const shareRes = await b.evaluate(`(async () => {
  const old = navigator.mediaDevices.getDisplayMedia;
  navigator.mediaDevices.getDisplayMedia = async () => {
    const c = document.createElement('canvas'); c.width = 320; c.height = 180;
    const g = c.getContext('2d'); g.fillStyle = '#123456'; g.fillRect(0, 0, 320, 180);
    const stream = c.captureStream(10);
    const ac = new AudioContext();
    const osc = ac.createOscillator(); const dest = ac.createMediaStreamDestination(); osc.connect(dest); osc.start();
    stream.addTrack(dest.stream.getAudioTracks()[0]);
    return stream;
  };
  await window.LiveFace.startShare();
  const during = JSON.stringify({ share: window.LiveFace.getStatus().share, clean: document.body.classList.contains('clean'), preview: !!document.getElementById('share-preview').srcObject });
  window.LiveFace.stopShare(true);
  const after = JSON.stringify({ share: window.LiveFace.getStatus().share, clean: document.body.classList.contains('clean'), preview: document.getElementById('share-preview').srcObject });
  navigator.mediaDevices.getDisplayMedia = old;
  return JSON.stringify({ during, after });
})()`);
console.log('share flow:', shareRes);
await sleep(250);
const snap8 = await b.send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, '08-studio.png'), Buffer.from(snap8.result.data, 'base64'));


// v0.6: setup wizard flow (open -> steps -> finish persists version)
const wiz1 = await b.evaluate(`(async () => {
  window.LiveFace.openWizard(0);
  const w = document.getElementById('wizard');
  const shown = !w.hidden;
  const title0 = document.getElementById('wiz-title').textContent;
  const count0 = document.getElementById('wiz-count').textContent;
  document.getElementById('wiz-next').click();
  const step1 = !w.querySelector('.wiz-step[data-step="1"]').hidden;
  document.querySelector('#wiz-faces [data-wface="preset16"]').click();
  await new Promise((r) => setTimeout(r, 600));
  const picked = window.LiveFace.state.selectedFaceId;
  document.getElementById('wiz-next').click();
  document.querySelector('#wiz-voices [data-wvoice="us-m-brooklyn"]').click();
  document.querySelector('#wiz-bgs [data-wbg="sunset"]').click();
  await new Promise((r) => setTimeout(r, 200));
  return JSON.stringify({ shown, title0, count0, step1, picked, voice: window.LiveFace.state.voice.selected, bg: window.LiveFace.state.bg, summary: document.getElementById('wiz-summary').textContent });
})()`);
console.log('wizard flow:', wiz1);
const snapWiz = await b.send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, '09-wizard.png'), Buffer.from(snapWiz.result.data, 'base64'));
const wiz2 = await b.evaluate(`(() => {
  document.getElementById('wiz-next').click();
  const step3 = !document.querySelector('.wiz-step[data-step="3"]').hidden;
  const cards = document.querySelectorAll('.wiz-card').length;
  const btnLabel = document.getElementById('wiz-next').textContent;
  document.getElementById('wiz-next').click();
  const hidden = document.getElementById('wizard').hidden;
  const savedWiz = JSON.parse(localStorage.getItem('liveface.v1') || '{}').wizardVersion;
  return JSON.stringify({ step3, cards, btnLabel, hidden, savedWiz, statusWiz: window.LiveFace.getStatus().wizard });
})()`);
console.log('wizard finish:', wiz2);

// v0.6: saved looks — save, change everything, click card to restore, overwrite
await b.evaluate(`document.querySelector('[data-tab="looks"]').click()`);
const looksRes = await b.evaluate(`(async () => {
  await window.LiveFace.selectFace('preset3');
  window.LiveFace.pickVoice('feminine');
  window.LiveFace.setBackground('of-startup');
  await new Promise((r) => setTimeout(r, 400));
  const nameEl = document.getElementById('look-name');
  nameEl.value = 'Office girl';
  document.getElementById('btn-save-look').click();
  const afterSave = window.LiveFace.getStatus().looks;
  // now change face, voice, bg to something else
  await window.LiveFace.selectFace('preset16');
  window.LiveFace.pickVoice('robot');
  window.LiveFace.setBackground('green');
  await new Promise((r) => setTimeout(r, 300));
  const changed = { face: window.LiveFace.state.selectedFaceId, voice: window.LiveFace.state.voice.selected, bg: window.LiveFace.state.bg };
  const id = window.LiveFace.state.identities[0].id;
  document.querySelector('.look[data-look="' + id + '"]').click();
  await new Promise((r) => setTimeout(r, 500));
  const restored = { face: window.LiveFace.state.selectedFaceId, voice: window.LiveFace.state.voice.selected, bg: window.LiveFace.state.bg, active: document.querySelector('.look.active') ? true : false };
  // overwrite with current settings (bg -> green) then change again and re-apply
  window.LiveFace.setBackground('green');
  document.querySelector('.look .act:not(.del)').click();
  window.LiveFace.setBackground('camera');
  document.querySelector('.look').click();
  await new Promise((r) => setTimeout(r, 400));
  return JSON.stringify({ afterSave, cards: document.querySelectorAll('.look').length, sub: document.querySelector('.look .sub').textContent, changed, restored, overwrittenBg: window.LiveFace.state.bg });
})()`);
console.log('looks flow:', looksRes);
const snapLook = await b.send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, '10-looks.png'), Buffer.from(snapLook.result.data, 'base64'));

// v0.6: record a clip (canvas + audio graph) and verify the blob + download link
await b.evaluate(`document.querySelector('[data-tab="studio"]').click()`);
await sleep(300);
const recRes = await b.evaluate(`(async () => {
  window.LiveFace.startRecording();
  await new Promise((r) => setTimeout(r, 300));
  const during = { recording: window.LiveFace.getStatus().recording, pill: !document.getElementById('st-rec').hidden, pillText: document.getElementById('st-rec').textContent, btn: document.getElementById('btn-rec2').textContent };
  await new Promise((r) => setTimeout(r, 1400));
  window.LiveFace.stopRecording();
  for (let i = 0; i < 60 && !window.LiveFace.getStatus().clip; i++) await new Promise((r) => setTimeout(r, 150));
  const st = window.LiveFace.getStatus();
  const link = document.getElementById('lnk-rec-dl');
  return JSON.stringify({ during, recordingAfter: st.recording, clip: st.clip, linkShown: !link.hidden, download: link.getAttribute('download'), href: (link.getAttribute('href') || '').slice(0, 5), preview: (document.getElementById('rec-preview').src || '').slice(0, 5), info: document.getElementById('rec-info').textContent });
})()`);
console.log('record flow:', recRes);
const snapRec = await b.send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, '11-record.png'), Buffer.from(snapRec.result.data, 'base64'));

// v0.6: photos live in IndexedDB and survive a reload; wizard stays closed after finishing
const beforeReload = await b.evaluate(`(() => { const s = JSON.parse(localStorage.getItem('liveface.v1') || '{}'); return JSON.stringify({ storage: window.LiveFace.getStatus().storage, lsFaces: (s.customFaces || []).length, lsBgs: (s.customBgs || []).length, looks: (s.identities || []).length }); })()`);
console.log('before reload:', beforeReload);
await b.send('Page.navigate', { url: base + '/' });
await sleep(1200);
let afterReady = false;
for (let i = 0; i < 80; i++) {
  const ok = await b.evaluate(`!!(window.LiveFace && window.LiveFace.getStatus && window.LiveFace.getStatus().storage.indexedDB)`).catch(() => false);
  if (ok) { afterReady = true; break; }
  await sleep(250);
}
for (let i = 0; i < 60; i++) {
  const label = await b.evaluate(`document.getElementById('st-model').textContent`).catch(() => '');
  if (label === 'model ready') break;
  await sleep(250);
}
const afterReload = await b.evaluate(`(() => { const st = window.LiveFace.getStatus(); return JSON.stringify({ wizardOpen: st.wizard.open, wizardVersion: st.wizard.version, looks: st.looks, storage: st.storage, customBgSelected: window.LiveFace.state.bg, bgCount: window.LiveFace.state.customBgs.length, faceCount: window.LiveFace.state.customFaces.length, lookCards: document.querySelectorAll('.look').length }); })()`);
console.log('after reload:', afterReload);


// v0.9: QR + stage link, FX soundboard / PTT / duck, two-face, trim + clip list
await b.evaluate(`window.LiveFace.startCamera()`);
await sleep(3500);
await b.evaluate(`document.querySelector('[data-tab="studio"]').click()`);
await sleep(200);
const stageLinkRes = await b.evaluate(`(async () => {
  const link = document.getElementById('stage-link-in').value;
  document.getElementById('btn-qr-toggle').click();
  await new Promise((r) => setTimeout(r, 150));
  const cv = document.getElementById('qr-stage');
  const px = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
  let dark = 0;
  for (let i = 0; i < px.length; i += 4) if (px[i] < 60 && px[i + 1] < 60 && px[i + 2] < 60) dark++;
  document.getElementById('btn-stage-copy').click();
  return JSON.stringify({ link: link.slice(0, 60), hasStage: /[?&]stage=1/.test(link), qrShown: !document.getElementById('qr-box').hidden, qrSize: cv.width, dark, note: document.getElementById('qr-note').textContent.slice(0, 40) });
})()`);
console.log('stage link + QR:', stageLinkRes);
const snapQr = await b.send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, '12-stagelink-qr.png'), Buffer.from(snapQr.result.data, 'base64'));

// FX tab: soundboard pads, PTT gate, ambience duck
await b.evaluate(`document.querySelector('[data-tab="fx"]').click()`);
await sleep(150);
const fxRes = await b.evaluate(`(async () => {
  const pads = document.querySelectorAll('.sb-pad');
  pads[0].click();
  pads[2].click();
  const afterPlay = window.LiveFace.getStatus().fx;
  const ptt = document.getElementById('chk-ptt');
  ptt.checked = true; ptt.dispatchEvent(new Event('change'));
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true, cancelable: true }));
  const held = window.LiveFace.getStatus().fx.pttHeld;
  const pillHeld = document.getElementById('st-ptt').textContent;
  window.LiveFace.setAmbience('rain');
  await new Promise((r) => setTimeout(r, 700));
  const ducked = window.LiveFace.getStatus().fx.duckNow;
  window.dispatchEvent(new KeyboardEvent('keyup', { key: 't', bubbles: true }));
  const released = window.LiveFace.getStatus().fx.pttHeld;
  window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Digit3', key: '#', shiftKey: true, bubbles: true, cancelable: true }));
  const duckChk = document.getElementById('chk-duck'); duckChk.checked = true; duckChk.dispatchEvent(new Event('change'));
  const s = document.getElementById('s-sfxvol'); s.value = '0.5'; s.dispatchEvent(new Event('input'));
  return JSON.stringify({ pads: pads.length, engine: afterPlay.engine, ptt: afterPlay.ptt, held, pillHeld, released, ducked, duck: window.LiveFace.getStatus().fx.duck, volume: window.LiveFace.getStatus().fx.volume, amb: window.LiveFace.getStatus().ambience });
})()`);
console.log('fx flow:', fxRes);
const snapFx = await b.send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, '13-fx.png'), Buffer.from(snapFx.result.data, 'base64'));
await b.evaluate(`(() => { const p = document.getElementById('chk-ptt'); if (p.checked) { p.checked = false; p.dispatchEvent(new Event('change')); } window.LiveFace.setAmbience('off'); })()`);

// two-face mode
await b.evaluate(`document.querySelector('[data-tab="face"]').click()`);
const duoOn = await b.evaluate(`(async () => {
  const primary = window.LiveFace.state.selectedFaceId || 'preset2';
  if (!window.LiveFace.state.selectedFaceId) await window.LiveFace.selectFace(primary);
  document.getElementById('btn-duo').click();
  const t0 = Date.now();
  while (!window.LiveFace.getStatus().duo.ready && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 200));
  return JSON.stringify({ primary, duo: window.LiveFace.getStatus().duo, label: document.getElementById('btn-duo').textContent, option: document.getElementById('sel-face2').value, disabled: document.getElementById('sel-face2').disabled });
})()`);
console.log('duo flow:', duoOn);
await sleep(1200);
const snapDuo = await b.send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, '14-duo.png'), Buffer.from(snapDuo.result.data, 'base64'));
const duoOff = await b.evaluate(`(() => { document.getElementById('btn-duo').click(); return JSON.stringify({ duo: window.LiveFace.getStatus().duo, label: document.getElementById('btn-duo').textContent }); })()`);
console.log('duo off:', duoOff);

// record + trim + clip list
await b.evaluate(`document.querySelector('[data-tab="studio"]').click()`);
await sleep(200);
const trimRes = await b.evaluate(`(async () => {
  window.LiveFace.setBackground('camera');
  window.LiveFace.startRecording();
  await new Promise((r) => setTimeout(r, 1500));
  window.LiveFace.stopRecording();
  for (let i = 0; i < 80 && window.LiveFace.getStatus().clips.count < 1; i++) await new Promise((r) => setTimeout(r, 150));
  const first = window.LiveFace.getStatus();
  const dur = first.clips.list[0] ? first.clips.list[0].durationMs : 0;
  const ts = document.getElementById('trim-start'); const te = document.getElementById('trim-end');
  ts.value = String(Math.round((0.15) * 1000)); ts.dispatchEvent(new Event('input'));
  te.value = String(Math.round((0.85) * 1000)); te.dispatchEvent(new Event('input'));
  const labels = { a: document.getElementById('trim-start-v').textContent, b: document.getElementById('trim-end-v').textContent, info: document.getElementById('trim-info').textContent };
  document.getElementById('btn-trim').click();
  for (let i = 0; i < 160 && (window.LiveFace.getStatus().trimBusy || window.LiveFace.getStatus().clips.count < 2); i++) await new Promise((r) => setTimeout(r, 150));
  const after = window.LiveFace.getStatus();
  return JSON.stringify({ firstClip: first.clip, trimBoxHidden: document.getElementById('trim-box').hidden, labels, clips: after.clips, rows: document.querySelectorAll('.clip-row').length, trimBusy: after.trimBusy, fmtOptions: [...document.getElementById('sel-rec-format').options].map((o) => o.value + (o.disabled ? '(off)' : '')), selectedFmt: after.recFormat });
})()`);
console.log('trim flow:', trimRes);
const snapTrim = await b.send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, '15-clip-trim.png'), Buffer.from(snapTrim.result.data, 'base64'));
const presStatus = await b.evaluate(`JSON.stringify(window.LiveFace.getStatus().presence)`);
console.log('presence status:', presStatus);

console.log('events:', JSON.stringify(b.events.slice(0, 30)));
// TFLite/MediaPipe print INFO progress lines through console.error in some builds; they are not app errors.
const BENIGN = /INFO: Created TensorFlow Lite XNNPACK delegate|GL version:|OpenGL error checking is disabled|Feedback manager requires a model/;
const errors = b.events.filter((e) => (e.startsWith('EXCEPTION') || e.startsWith('console.error')) && !BENIGN.test(e));
console.log('errors:', errors.length ? JSON.stringify(errors) : 'none');
b.ws.close(); b.proc.kill('SIGKILL');
server.close();
await sleep(300);
process.exit(errors.length ? 1 : 0);
