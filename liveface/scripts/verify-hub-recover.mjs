// Verifies LiveFace recovers from a Hub stage-off without a manual reload:
//   A) stage-off gate page auto-reopens when Stage is switched back on
//   B) an open stage that loses Stage access heals itself (pill -> model -> role) when Stage returns
//   C) a blocked model download shows "click to retry" and the pill click reloads it
// Run: node liveface/scripts/verify-hub-recover.mjs   (needs chromium + Hub files beside it)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../../server.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : '')); };

async function launch(port) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-recover-'));
  const proc = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--user-data-dir=' + profile,
    '--window-size=1360,860', '--remote-debugging-port=' + port, '--autoplay-policy=no-user-gesture-required',
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', 'about:blank'], { stdio: 'ignore' });
  let targets = null;
  for (let i = 0; i < 80; i++) { try { targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json(); break; } catch { await sleep(150); } }
  if (!targets) throw new Error('chromium did not start');
  const page = targets.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const pending = new Map(); const events = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method === 'Runtime.exceptionThrown') events.push('EXC: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  };
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression });
    if (r.result && r.result.exceptionDetails) throw new Error('eval: ' + JSON.stringify(r.result.exceptionDetails).slice(0, 200));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');
  return { proc, send, ev, events };
}
async function waitFor(fn, ms, step = 250) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return v; await sleep(step); }
}

const srv = createServer({ token: 'MASTER' });
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + srv.address().port;
const admin = { 'x-swift-token': 'MASTER', 'content-type': 'application/json' };
const sam = await (await fetch(base + '/api/operators', { method: 'POST', headers: admin, body: JSON.stringify({ name: 'Sam', role: 'operator' }) })).json();
const setStage = (on) => fetch(base + '/api/operators/liveface', { method: 'POST', headers: admin, body: JSON.stringify({ id: sam.operator.id, stage: on, obs: true }) });

const port = 9400 + Math.floor(Math.random() * 200);
const b = await launch(port);
try {
  // --- A) gate page while Stage is off, then auto-reopens when Stage returns ---
  await setStage(false);
  await b.send('Page.navigate', { url: base + '/liveface/?token=' + encodeURIComponent(sam.token) });
  await sleep(1200);
  const gateText = await b.ev('document.body ? document.body.innerText : ""');
  check('stage-off gate shows Check again', /Check again/.test(gateText), JSON.stringify(gateText.slice(0, 80)));
  const gateVer = await b.ev('location.pathname');
  check('stage-off gate stays on /liveface/', gateVer === '/liveface/', gateVer);
  await setStage(true);
  const reopened = await waitFor(async () => (await b.ev("document.querySelector('#st-model') && document.querySelector('#st-model').textContent")) === 'model ready', 16000, 400);
  check('gate page auto-reopens once Stage is on and loads the model', !!reopened);
  const rolePill = await b.ev("document.querySelector('#st-role') && document.querySelector('#st-role').textContent");
  check('role pill restored', rolePill === 'hub · operator · Sam', rolePill);

  // --- B) open stage loses Stage, then heals itself when Stage returns ---
  await setStage(false);
  const offSeen = await waitFor(async () => (await b.ev("document.querySelector('#st-role').textContent")) === 'hub · stage off', 20000, 500);
  check('open stage notices Stage was turned off', !!offSeen, await b.ev("document.querySelector('#st-role').textContent"));
  await setStage(true);
  const healed = await waitFor(async () => (await b.ev("document.querySelector('#st-role').textContent")) === 'hub · operator · Sam', 20000, 500);
  check('open stage heals without reload', !!healed, await b.ev("document.querySelector('#st-role').textContent"));

  // --- C) blocked model download -> "click to retry" -> click pill -> model ready ---
  await b.send('Network.setBlockedURLs', { urls: ['*face_landmarker.task*'] });
  await b.send('Page.navigate', { url: base + '/liveface/?token=' + encodeURIComponent(sam.token) });
  const failed = await waitFor(async () => /model failed/.test(await b.ev("document.querySelector('#st-model') && document.querySelector('#st-model').textContent") || ''), 14000, 400);
  check('blocked model shows a retry hint instead of a dead end', !!failed, await b.ev("document.querySelector('#st-model').textContent"));
  await b.send('Network.setBlockedURLs', { urls: [] });
  await b.ev("document.querySelector('#st-model').click()");
  const retried = await waitFor(async () => (await b.ev("document.querySelector('#st-model') && document.querySelector('#st-model').textContent")) === 'model ready', 16000, 400);
  check('clicking the model pill reloads the model', !!retried, await b.ev("document.querySelector('#st-model').textContent"));

  const realErrors = b.events.filter((e) => !/face_landmarker\.task|ERR_BLOCKED_BY_CLIENT/.test(e));
  check('no unexpected page exceptions', realErrors.length === 0, realErrors.join(' | ').slice(0, 200));
} finally {
  b.proc.kill();
  srv.closeAllConnections && srv.closeAllConnections();
  srv.close();
}
const failed = results.filter((r) => !r.ok);
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' recovery checks passed');
process.exit(failed.length ? 1 : 0);
