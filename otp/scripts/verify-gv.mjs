// Headless check for the Google Voice bridge: fake voice.google.com DOM + real bridge script + dashboard sync.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, listen } from '../server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT = path.join(ROOT, '.verify');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fakeVoice = `<!doctype html><html><body>
<main id="main">
  <gv-thread>
    <a href="tel:+14155550199">+1 415 555 0199</a>
    <!-- ITEMS -->
  </gv-thread>
</main>
</body></html>`;

function fakePage(mode) {
  if (mode === 'items') {
    return fakeVoice.replace('<!-- ITEMS -->',
      '<gv-message-item data-message-id="abc123">Your Google verification code is 482913</gv-message-item>' +
      '<gv-message-item class="outgoing sent" data-message-id="out1">ok thanks</gv-message-item>');
  }
  if (mode === 'fallback') {
    return fakeVoice.replace('<!-- ITEMS -->',
      '<div><div><span>Acme Bank: 778899 is your code. Do not share it.</span></div></div>' +
      '<div><div><span class="outgoing">you: got it</span></div></div>');
  }
  return fakeVoice.replace('<!-- ITEMS -->', '<div><div><span>No codes around here.</span></div></div>');
}

async function launch(port) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'otp-gv-ui-'));
  const proc = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
    '--user-data-dir=' + profile, '--window-size=1280,800', '--remote-debugging-port=' + port, 'about:blank'], { stdio: 'ignore' });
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
    else if (m.method === 'Runtime.exceptionThrown') events.push('exception: ' + (m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text || ''));
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    const n = ++id;
    pending.set(n, resolve);
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression });
    if (r.result && r.result.exceptionDetails) throw new Error('eval failed: ' + JSON.stringify(r.result.exceptionDetails).slice(0, 500));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  return { proc, ws, send, evaluate, events };
}

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail });
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ' — ' + detail));
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'otp-gv-root-'));
for (const f of fs.readdirSync(path.join(ROOT, 'public'))) fs.copyFileSync(path.join(ROOT, 'public', f), path.join(tmpRoot, f));
for (const mode of ['items', 'fallback', 'empty']) fs.writeFileSync(path.join(tmpRoot, 'fake-voice-' + mode + '.html'), fakePage(mode));

const server = createServer({ root: tmpRoot, dataFile: path.join(os.tmpdir(), 'otp-gv-' + Date.now() + '.json'), env: { OTP_API_TOKEN: 'tok' } });
const port = await listen(server, 0);
const base = 'http://127.0.0.1:' + port;
const auth = { authorization: 'Bearer tok', 'content-type': 'application/json' };
await fetch(base + '/api/settings', { method: 'PUT', headers: auth, body: JSON.stringify({ gvNumber: '+14155550100' }) });
const cp = 9900 + Math.floor(Math.random() * 80);
const b = await launch(cp);
try {
  await b.send('Runtime.enable');
  await b.send('Page.enable');
  const goBridge = async (mode) => {
    await b.send('Page.navigate', { url: base + '/fake-voice-' + mode + '.html' });
    await sleep(350);
    await b.evaluate("fetch('/gv-bridge.user.js?token=tok').then(r=>r.text()).then(t=>{ (0,eval)(t); })");
  };

  await goBridge('items');
  let badge = '';
  for (let i = 0; i < 40; i++) {
    badge = await b.evaluate("document.getElementById('otp-gv-badge')?.textContent || ''");
    if (/code 482913|sent/.test(badge)) break;
    await sleep(150);
  }
  check('bridge posts the Google Voice message and shows the code', /code 482913/.test(badge), badge);
  await sleep(300);
  const inbox1 = await (await fetch(base + '/api/inbox?number=%2B14155550100', { headers: auth })).json();
  check('inbound item lands in the inbox with sender + code', inbox1.messages.length === 1 && inbox1.messages[0].code === '482913' && inbox1.messages[0].from === '+14155550199' && inbox1.messages[0].provider === 'gvoice', JSON.stringify(inbox1.messages));
  check('outgoing (sent) item is skipped', !inbox1.messages.some((m) => /ok thanks/.test(m.text)), JSON.stringify(inbox1.messages.map((m) => m.text)));
  const gv1 = (await (await fetch(base + '/api/gv', { headers: auth })).json()).gv;
  check('status reports live bridge and stored count', gv1.live === true && gv1.messages === 1 && gv1.number === '+14155550100', JSON.stringify(gv1));

  // tick again: same DOM must not re-add
  await b.evaluate("window.__otpGvBridge.pushNow()");
  await sleep(500);
  const inbox2 = await (await fetch(base + '/api/inbox?limit=50', { headers: auth })).json();
  check('second pass sends the same message id without duplicating', inbox2.messages.length === 1, String(inbox2.messages.length));

  await goBridge('fallback');
  let badge2 = '';
  for (let i = 0; i < 40; i++) {
    badge2 = await b.evaluate("document.getElementById('otp-gv-badge')?.textContent || ''");
    if (/code 778899/.test(badge2)) break;
    await sleep(150);
  }
  check('fallback DOM scan finds a code inside unknown markup', /code 778899/.test(badge2), badge2);
  const inbox3 = await (await fetch(base + '/api/inbox?number=%2B14155550100', { headers: auth })).json();
  check('fallback message stored with Acme service guess', inbox3.messages.some((m) => m.code === '778899'), JSON.stringify(inbox3.messages.map((m) => [m.code, m.service])));

  await goBridge('empty');
  await sleep(400);
  const badge3 = await b.evaluate("document.getElementById('otp-gv-badge')?.textContent || ''");
  check('empty page shows watching state', /watching/.test(badge3), badge3);

  // dashboard shows gv live on the card via settings poll
  await b.send('Page.navigate', { url: base + '/?token=tok' });
  for (let i = 0; i < 60; i++) {
    const ready = await b.evaluate("document.body.dataset.ready === '1'").catch(() => false);
    if (ready) break;
    await sleep(150);
  }
  const dash = JSON.parse(await b.evaluate("JSON.stringify({ chipGv: document.getElementById('chip-gv').textContent, card: document.querySelector('.num-card .badge')?.textContent, code: document.querySelector('.num-card .otp-code')?.textContent, gv: document.querySelectorAll('.msg').length })"));
  check('dashboard shows the Google Voice card live with a code', dash.card === 'gvoice' && ['778899', '482913'].includes(dash.code) && /gv live/.test(dash.chipGv), JSON.stringify(dash));

  await b.evaluate("document.getElementById('btn-settings').click()");
  await sleep(200);
  const modal = JSON.parse(await b.evaluate("JSON.stringify({ num: document.getElementById('set-gv-number').value, status: document.getElementById('gv-status').textContent })"));
  check('settings shows the saved GV number and connected status', modal.num === '+14155550100' && /connected/.test(modal.status), JSON.stringify(modal));

  const shot = await b.send('Page.captureScreenshot', { format: 'png' });
  if (shot.result && shot.result.data) fs.writeFileSync(path.join(OUT, 'gv-settings.png'), Buffer.from(shot.result.data, 'base64'));

  const errors = b.events.filter((e) => /^console\.error|^exception:/.test(e) && !/favicon/.test(e));
  check('no console errors', errors.length === 0, errors.join(' | '));
} finally {
  try { b.ws.close(); } catch { /* ignore */ }
  try { b.proc.kill(); } catch { /* ignore */ }
  await new Promise((r) => server.close(r));
}
const failed = results.filter((r) => !r.ok).length;
console.log('\n' + (results.length - failed) + '/' + results.length + ' GV checks passed');
process.exit(failed ? 1 : 0);
