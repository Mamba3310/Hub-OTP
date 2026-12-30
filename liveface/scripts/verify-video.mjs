// Headless verification for the video-as-camera source: build a clip in-page, play it, exercise
// pause / loop / mute / volume / speed / seek / stop, and confirm pixels land on the stage.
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

async function launch(port) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'liveface-video-'));
  const proc = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
    '--user-data-dir=' + profile, '--window-size=1360,860', '--remote-debugging-port=' + port, '--autoplay-policy=no-user-gesture-required',
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', 'about:blank'], { stdio: 'ignore' });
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
    if (r.result && r.result.exceptionDetails) throw new Error('eval failed: ' + JSON.stringify(r.result.exceptionDetails).slice(0, 500));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  return { proc, ws, send, evaluate, events };
}

const server = createServer();
const port = await listen(server, 0);
const base = 'http://127.0.0.1:' + port;
const cp = 9700 + Math.floor(Math.random() * 200);
const b = await launch(cp);
await b.send('Runtime.enable');
await b.send('Page.enable');
await b.send('Page.navigate', { url: base + '/' });
for (let i = 0; i < 80; i++) {
  const ok = await b.evaluate(`!!(window.LiveFace && window.LiveFace.getStatus)`).catch(() => false);
  if (ok) break;
  await sleep(200);
}
// finish the first-run wizard so it doesn't cover clicks
await b.evaluate(`(() => { window.LiveFace.state.wizardVersion = 99; window.LiveFace.closeWizard && window.LiveFace.closeWizard(); document.getElementById('wizard').hidden = true; })()`);

const created = await b.evaluate(`(async () => {
  const c = document.createElement('canvas'); c.width = 640; c.height = 360;
  const g = c.getContext('2d');
  const stream = c.captureStream(24);
  try {
    const ac = new AudioContext();
    const osc = ac.createOscillator(); osc.frequency.value = 440;
    const dest = ac.createMediaStreamDestination();
    osc.connect(dest); osc.start();
    const at = dest.stream.getAudioTracks()[0];
    if (at) stream.addTrack(at);
  } catch (e) { /* audio optional */ }
  const chunks = [];
  const rec = new MediaRecorder(stream, { mimeType: MediaRecorder.isTypeSupported('video/webm;codecs=vp8,opus') ? 'video/webm;codecs=vp8,opus' : 'video/webm' });
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  const done = new Promise((r) => { rec.onstop = r; });
  rec.start();
  const t0 = performance.now();
  await new Promise((resolve) => {
    const draw = () => {
      const t = (performance.now() - t0) / 1000;
      g.fillStyle = '#0a4b6e'; g.fillRect(0, 0, 640, 360);
      g.fillStyle = '#ffb020'; g.beginPath(); g.arc(160 + ((t * 260) % 320), 180, 70, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#f2efe6'; g.fillRect(480, 80, 90, 200);
      if (t < 1.4) requestAnimationFrame(draw); else resolve();
    };
    draw();
  });
  rec.stop(); await done;
  const blob = new Blob(chunks, { type: 'video/webm' });
  window.__testClip = new File([blob], 'loop-check.webm', { type: 'video/webm' });
  return JSON.stringify({ size: blob.size, tracks: stream.getTracks().map((t) => t.kind) });
})()`);
console.log('clip built:', created);

const played = await b.evaluate(`(async () => {
  const ok = await window.LiveFace.playVideoFile(window.__testClip);
  await new Promise((r) => setTimeout(r, 1600));
  const st = window.LiveFace.getStatus();
  const stage = document.getElementById('stage');
  const px = Array.from(stage.getContext('2d').getImageData(320, 180, 1, 1).data);
  return JSON.stringify({ ok, video: st.video, cameraOn: st.cameraOn, fps: st.fps, pixel: px, state: document.getElementById('vid-state').textContent, disabled: document.getElementById('btn-vid-play').disabled, time: document.getElementById('vid-time').textContent });
})()`);
console.log('played:', played);

const controls = await b.evaluate(`(async () => {
  const $ = (id) => document.getElementById(id);
  $('btn-vid-play').click(); await new Promise((r) => setTimeout(r, 150));
  const paused = window.LiveFace.getStatus().video.paused;
  $('btn-vid-play').click(); await new Promise((r) => setTimeout(r, 250));
  const resumed = !window.LiveFace.getStatus().video.paused && !document.getElementById('btn-vid-play').textContent.includes('Play');
  const seek = $('vid-seek'); seek.value = '500'; seek.dispatchEvent(new Event('input', { bubbles: true })); seek.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 150));
  const afterSeek = window.LiveFace.getStatus().video;
  $('btn-vid-loop').click();
  $('btn-vid-mute').click();
  const muted = window.LiveFace.getStatus().video;
  $('btn-vid-mute').click();
  const vol = $('s-vidvol'); vol.value = '0.3'; vol.dispatchEvent(new Event('input', { bubbles: true })); vol.dispatchEvent(new Event('change', { bubbles: true }));
  const sp = $('sel-vid-speed'); sp.value = '1.5'; sp.dispatchEvent(new Event('change', { bubbles: true }));
  const afterVol = window.LiveFace.getStatus().video;
  const saved = JSON.parse(localStorage.getItem('liveface.v1') || '{}').video || {};
  return JSON.stringify({ paused, resumed, seekTime: afterSeek.currentTime, seekPct: seek.value, loopOff: muted.loop === false && !$('btn-vid-loop').classList.contains('active'), mutedGain: muted.gain, gainAfter: afterVol.gain, speed: afterVol.speed, saved });
})()`);
console.log('controls:', controls);
const snap = await b.send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, 'video-playing.png'), Buffer.from(snap.result.data, 'base64'));

const stopped = await b.evaluate(`(async () => {
  document.getElementById('btn-vid-stop').click();
  await new Promise((r) => setTimeout(r, 300));
  const st = window.LiveFace.getStatus();
  return JSON.stringify({ videoOn: st.video.on, cameraOn: st.cameraOn, playDisabled: document.getElementById('btn-vid-play').disabled, stopDisabled: document.getElementById('btn-vid-stop').disabled, stageEmpty: !document.getElementById('stage-empty').hidden, label: document.getElementById('btn-cam').textContent, state: document.getElementById('vid-state').textContent });
})()`);
console.log('stopped:', stopped);

const resumedCamera = await b.evaluate(`(async () => {
  await window.LiveFace.startCamera();
  await new Promise((r) => setTimeout(r, 300));
  const st = window.LiveFace.getStatus();
  window.LiveFace.stopCamera();
  return JSON.stringify({ cameraOn: st.cameraOn, videoOn: st.video.on });
})()`);
console.log('camera after video:', resumedCamera);

const BENIGN = /INFO: Created TensorFlow Lite XNNPACK delegate|GL version:|OpenGL error checking is disabled|Feedback manager requires a model/;
const errors = b.events.filter((e) => (e.startsWith('EXCEPTION') || e.startsWith('console.error')) && !BENIGN.test(e));
console.log('events:', JSON.stringify(b.events.slice(0, 12)));
console.log('errors:', errors.length ? JSON.stringify(errors) : 'none');
b.ws.close(); b.proc.kill('SIGKILL');
server.close();
await sleep(300);
process.exit(errors.length ? 1 : 0);
