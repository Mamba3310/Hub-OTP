// Focused headless check for v0.9: QR + stage link, soundboard / push-to-talk / duck, record + trim,
// and the Hub integration (token link → signed stage link + live presence in the Hub).
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
import { createServer, listen } from '../server.mjs';
import { createServer as createHub } from '../../server.js';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const OUT = path.resolve(HERE, '..', '.verify');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const procs = [];
process.on('exit', () => { for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* ignore */ } } });
const fail = (msg) => { console.error('FAIL: ' + msg); throw new Error(msg); };

async function launch(port) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-fx-'));
  const proc = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
    '--user-data-dir=' + profile, '--window-size=1360,860', '--remote-debugging-port=' + port,
    '--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', 'about:blank'], { stdio: 'ignore' });
  procs.push(proc);
  let targets = null;
  for (let i = 0; i < 80; i++) { try { targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json(); break; } catch { await sleep(150); } }
  if (!targets) fail('chromium did not start');
  const page = targets.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const pending = new Map(); const events = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method === 'Runtime.consoleAPICalled') events.push(m.params.type + ': ' + m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    else if (m.method === 'Runtime.exceptionThrown') events.push('EXC: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  };
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression });
    if (r.result && r.result.exceptionDetails) fail('eval: ' + JSON.stringify(r.result.exceptionDetails).slice(0, 400));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const shot = async (name) => {
    const s = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(s.result.data, 'base64'));
  };
  return { proc, ws, send, evaluate, events, shot };
}

// ---- 1) standalone: QR, FX, record + trim ----
const server = createServer();
const base = 'http://127.0.0.1:' + await listen(server, 0);
const b = await launch(11800 + Math.floor(Math.random() * 200));
await b.send('Runtime.enable'); await b.send('Page.enable');
await b.send('Page.navigate', { url: base + '/' });
await sleep(500);
for (let i = 0; i < 100; i++) { const m = await b.evaluate("document.getElementById('st-model').textContent").catch(() => ''); if (m === 'model ready') break; await sleep(250); }
await b.evaluate('window.LiveFace.closeWizard()');
await b.evaluate('window.LiveFace.startCamera()');
for (let i = 0; i < 50; i++) { if (await b.evaluate('window.LiveFace.getStatus().cameraOn')) break; await sleep(200); }
await sleep(600);

const qr = JSON.parse(await b.evaluate(`(async () => {
  document.querySelector('[data-tab="studio"]').click();
  document.getElementById('btn-qr-toggle').click();
  const cv = document.getElementById('qr-stage');
  const px = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
  let dark = 0;
  for (let i = 0; i < px.length; i += 4) if (px[i] < 60 && px[i + 1] < 60 && px[i + 2] < 60) dark++;
  return JSON.stringify({ link: document.getElementById('stage-link-in').value, qr: cv.width, dark, box: !document.getElementById('qr-box').hidden });
})()`));
if (!/[?&]stage=1/.test(qr.link)) fail('stage link missing stage=1');
if (!qr.box || qr.dark < 1000) fail('QR did not draw: ' + JSON.stringify(qr));
console.log('QR + stage link ok:', JSON.stringify({ qr: qr.qr, dark: qr.dark }));
await b.shot('v09-qr.png');

const fx = JSON.parse(await b.evaluate(`(async () => {
  document.querySelector('[data-tab="fx"]').click();
  const pads = document.querySelectorAll('.sb-pad');
  pads[0].click(); pads[5].click();
  const ptt = document.getElementById('chk-ptt'); ptt.checked = true; ptt.dispatchEvent(new Event('change'));
  window.LiveFace.setAmbience('rain');
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true, cancelable: true }));
  const held = window.LiveFace.getStatus().fx.pttHeld;
  const pillHeld = document.getElementById('st-ptt').textContent;
  await new Promise((r) => setTimeout(r, 1400));
  const ducked = window.LiveFace.getStatus().fx.duckNow;
  window.dispatchEvent(new KeyboardEvent('keyup', { key: 't', bubbles: true }));
  const released = window.LiveFace.getStatus().fx.pttHeld;
  window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Digit3', key: '#', shiftKey: true, bubbles: true, cancelable: true }));
  const s = document.getElementById('s-sfxvol'); s.value = '0.5'; s.dispatchEvent(new Event('input'));
  const st = window.LiveFace.getStatus();
  return JSON.stringify({ pads: pads.length, engine: st.fx.engine, gate: st.fx.gate, held, pillHeld, released, ducked, volume: st.fx.volume, amb: st.ambience });
})()`));
if (fx.pads !== 8 || !fx.engine || !fx.gate) fail('soundboard/audio graph missing: ' + JSON.stringify(fx));
if (!fx.held || fx.released) fail('push-to-talk hold/release failed: ' + JSON.stringify(fx));
if (!(fx.ducked < 0.85)) fail('ambience did not duck while talking: ' + JSON.stringify(fx));
if (fx.volume !== 0.5 || !fx.amb.enabled) fail('fx controls did not persist: ' + JSON.stringify(fx));
console.log('FX ok:', JSON.stringify(fx));
await b.shot('v09-fx.png');
await b.evaluate(`(() => { const p = document.getElementById('chk-ptt'); p.checked = false; p.dispatchEvent(new Event('change')); window.LiveFace.setAmbience('off'); })()`);

await b.evaluate("document.querySelector('[data-tab=\"studio\"]').click()");
const rec = JSON.parse(await b.evaluate(`(async () => {
  window.LiveFace.startRecording();
  await new Promise((r) => setTimeout(r, 1600));
  window.LiveFace.stopRecording();
  for (let i = 0; i < 80 && window.LiveFace.getStatus().clips.count < 1; i++) await new Promise((r) => setTimeout(r, 150));
  const st = window.LiveFace.getStatus();
  return JSON.stringify({ clip: st.clip, clips: st.clips.count, trimHidden: document.getElementById('trim-box').hidden, endLabel: document.getElementById('trim-end-v').textContent });
})()`));
if (rec.clips !== 1 || rec.trimHidden) fail('recording failed: ' + JSON.stringify(rec));
const trim = JSON.parse(await b.evaluate(`(async () => {
  const ts = document.getElementById('trim-start'); const te = document.getElementById('trim-end');
  ts.value = '150'; ts.dispatchEvent(new Event('input')); te.value = '850'; te.dispatchEvent(new Event('input'));
  const labels = { a: document.getElementById('trim-start-v').textContent, b: document.getElementById('trim-end-v').textContent };
  document.getElementById('btn-trim').click();
  for (let i = 0; i < 160 && (window.LiveFace.getStatus().trimBusy || window.LiveFace.getStatus().clips.count < 2); i++) await new Promise((r) => setTimeout(r, 200));
  const st = window.LiveFace.getStatus();
  return JSON.stringify({ labels, clips: st.clips, rows: document.querySelectorAll('.clip-row').length, toast: document.getElementById('toast').textContent, fmt: st.recFormat, dbg: window.LiveFace.lastTrim || null });
})()`));
if (trim.clips.count !== 2 || trim.rows !== 2) fail('trim did not produce a clip: ' + JSON.stringify(trim));
if (!/-trim\.(webm|mp4)$/.test(trim.clips.selected)) fail('trimmed clip name wrong: ' + JSON.stringify(trim));
console.log('record + trim ok:', JSON.stringify({ clips: trim.clips.list, labels: trim.labels, dbg: trim.dbg }));
await b.shot('v09-trim.png');
const presStandalone = JSON.parse(await b.evaluate('JSON.stringify(window.LiveFace.getStatus().presence)'));
if (!presStandalone.started || !presStandalone.sent) fail('standalone presence heartbeat failed: ' + JSON.stringify(presStandalone));

// ---- 2) Hub: token link sets a grant, presence shows up in the Hub, stage link carries the grant ----
const hub = createHub({ token: 'hub-secret' });
const hubPort = await new Promise((res) => hub.listen(0, '127.0.0.1', () => res(hub.address().port)));
const hubBase = 'http://127.0.0.1:' + hubPort;
await b.send('Page.navigate', { url: hubBase + '/liveface/?token=hub-secret' });
await sleep(700);
for (let i = 0; i < 100; i++) {
  const ok = await b.evaluate("!!(window.LiveFace && window.LiveFace.getStatus && window.LiveFace.getStatus().presence)").catch(() => false);
  if (ok) break;
  await sleep(250);
}
await sleep(1500);
const hubSt = JSON.parse(await b.evaluate(`(() => {
  const st = window.LiveFace.getStatus();
  return JSON.stringify({ href: location.pathname + location.search, presence: st.presence, stageLink: st.stageLink, role: document.getElementById('st-role').textContent });
})()`));
if (hubSt.href.includes('token=')) fail('token stayed in the URL: ' + hubSt.href);
if (!/grant=v1\./.test(hubSt.stageLink)) fail('Hub stage link missing signed grant: ' + hubSt.stageLink);
if (!hubSt.presence.hub || !/hub/.test(hubSt.role)) fail('Hub session not loaded: ' + JSON.stringify(hubSt));
let presenceByAdmin = { presence: [] };
for (let i = 0; i < 20; i++) {
  presenceByAdmin = await (await fetch(hubBase + '/liveface/api/presence', { headers: { 'x-swift-token': 'hub-secret' } })).json();
  if (presenceByAdmin.presence && presenceByAdmin.presence.some((p) => p.name === 'owner')) break;
  await sleep(250);
}
if (!presenceByAdmin.presence || !presenceByAdmin.presence.some((p) => p.name === 'owner')) fail('Hub presence list missing the stage: ' + JSON.stringify(presenceByAdmin));
console.log('Hub integration ok:', JSON.stringify({ role: hubSt.role, stageLink: hubSt.stageLink.slice(0, 64), presence: presenceByAdmin.presence.map((p) => p.name + ':' + (p.stage ? 'stage' : 'open')) }));
await b.shot('v09-hub.png');

const BENIGN = /INFO: Created TensorFlow Lite XNNPACK delegate|GL version:|OpenGL error checking is disabled|Feedback manager requires a model/;
const errors = b.events.filter((e) => (e.startsWith('EXC') || e.startsWith('error:')) && !BENIGN.test(e));
console.log('errors:', errors.length ? JSON.stringify(errors) : 'none');
b.ws.close(); b.proc.kill('SIGKILL');
server.close(); hub.closeAllConnections(); hub.close();
process.exit(errors.length ? 1 : 0);
