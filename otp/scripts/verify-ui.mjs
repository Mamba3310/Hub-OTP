// Headless Chromium check for the OTP Grabber dashboard: card, live code, inbox, filter, used, settings, rent modal, screenshot.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, listen, APP_VERSION } from '../server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT = path.join(ROOT, '.verify');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launch(port) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'otp-ui-'));
  const proc = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
    '--user-data-dir=' + profile, '--window-size=1360,900', '--remote-debugging-port=' + port, 'about:blank'], { stdio: 'ignore' });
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

function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail });
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ' — ' + detail));
}
const results = [];

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'otp-ui-data-'));
const server = createServer({ dataFile: path.join(tmpDir, 'state.json'), env: {}, tunnel: null });
server.store.addNumber({ id: 'telnyx:+14155550123', provider: 'telnyx', phoneNumber: '+14155550123', label: 'Gmail signup' });
const port = await listen(server, 0);
const base = 'http://127.0.0.1:' + port;
const cp = 9800 + Math.floor(Math.random() * 150);
const b = await launch(cp);
try {
  await b.send('Runtime.enable');
  await b.send('Page.enable');
  await b.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
  await b.send('Page.navigate', { url: base + '/' });
  for (let i = 0; i < 60; i++) {
    const ready = await b.evaluate("document.body.dataset.ready === '1'").catch(() => false);
    if (ready) break;
    await sleep(150);
  }

  const initial = await b.evaluate("JSON.stringify({ ver: document.getElementById('chip-version').textContent, cards: document.querySelectorAll('.num-card').length, pool: document.getElementById('chip-pool').textContent, emptyHidden: document.getElementById('empty').hidden, phone: document.querySelector('.num-phone')?.textContent, label: document.querySelector('.num-label')?.textContent, stale: document.querySelector('.otp-code')?.textContent })");
  const i0 = JSON.parse(initial);
  check('version pill renders', i0.ver === 'v' + APP_VERSION, initial);
  check('seeded number renders as a card', i0.cards === 1 && i0.phone === '+14155550123' && i0.emptyHidden === true, initial);
  check('card waiting state before any SMS', /waiting for SMS/.test(i0.stale), i0.stale);
  check('pool chip counts numbers', i0.pool === '1 number', i0.pool);

  // Live SMS arrives through the same pipeline as the webhook
  await b.evaluate("(async () => { await fetch('/api/sim/inbound', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ number: '+14155550123', from: 'Google', text: 'G-482913 is your Google verification code.' }) }); })()");
  let live = null;
  for (let i = 0; i < 40; i++) {
    const txt = await b.evaluate("JSON.stringify({ code: document.querySelector('.num-card .otp-code')?.textContent, inbox: document.querySelectorAll('.msg').length, svc: document.querySelector('.msg-svc')?.textContent, countdown: document.querySelector('.num-card .countdown')?.textContent, live: document.querySelector('.num-card .otp-meta .live')?.textContent })");
    live = JSON.parse(txt);
    if (live.code === '482913' && live.inbox >= 1) break;
    await sleep(150);
  }
  check('live code lands on the card via SSE', live && live.code === '482913', JSON.stringify(live));
  check('in-memory inbox shows the message with service', live && live.inbox >= 1 && live.svc === 'Google', JSON.stringify(live));
  check('countdown is ticking on the card', live && /^\d+:\d\d$/.test(live.countdown || ''), JSON.stringify(live));

  // Filter by card click
  await b.evaluate("document.querySelector('.num-card').click()");
  await sleep(100);
  const filt = await b.evaluate("JSON.stringify({ visible: !document.getElementById('filter-num').hidden, text: document.getElementById('filter-num').textContent, selected: document.querySelectorAll('.num-card.selected').length })");
  const f = JSON.parse(filt);
  check('clicking a card filters the inbox', f.visible && /\+14155550123/.test(f.text) && f.selected === 1, filt);
  await b.evaluate("document.getElementById('filter-num').click()");
  await sleep(80);
  const unfilt = await b.evaluate("document.getElementById('filter-num').hidden");
  check('filter chip clears the filter', unfilt === true, String(unfilt));

  // Search box
  await b.evaluate("(() => { const q = document.getElementById('inbox-q'); q.value = 'google'; q.dispatchEvent(new Event('input', { bubbles: true })); })()");
  await sleep(80);
  const q1 = await b.evaluate("document.querySelectorAll('.msg').length");
  await b.evaluate("(() => { const q = document.getElementById('inbox-q'); q.value = 'zzz-nothing'; q.dispatchEvent(new Event('input', { bubbles: true })); })()");
  await sleep(80);
  const q2 = await b.evaluate("JSON.stringify({ rows: document.querySelectorAll('.msg').length, empty: document.getElementById('inbox-empty').hidden, txt: document.getElementById('inbox-empty').textContent })");
  check('search filters messages and shows empty state', q1 === 1 && JSON.parse(q2).rows === 0 && JSON.parse(q2).empty === false, q1 + ' ' + q2);
  await b.evaluate("(() => { const q = document.getElementById('inbox-q'); q.value = ''; q.dispatchEvent(new Event('input', { bubbles: true })); })()");
  await sleep(80);

  // Settings modal: public URL + webhook display
  await b.evaluate("document.getElementById('btn-settings').click()");
  await sleep(150);
  const modalOpen = await b.evaluate("document.getElementById('modal-settings').hidden");
  check('settings modal opens', modalOpen === false, String(modalOpen));
  const p0 = JSON.parse(await b.evaluate("JSON.stringify({ checked: document.getElementById('set-poll-enabled').checked, text: document.getElementById('poll-status').textContent, chip: document.getElementById('chip-tunnel').textContent })"));
  check('poll pickup controls render and header chip shows polling', p0.checked === true && /poll: every 2s/.test(p0.text) && p0.chip === 'poll 2s', JSON.stringify(p0));
  await b.evaluate("(() => { const c = document.getElementById('set-poll-enabled'); c.checked = false; c.dispatchEvent(new Event('change', { bubbles: true })); })()");
  let pollOff = null;
  for (let i = 0; i < 30; i++) {
    pollOff = JSON.parse(await b.evaluate("JSON.stringify({ checked: document.getElementById('set-poll-enabled').checked, text: document.getElementById('poll-status').textContent })"));
    if (/poll: off/.test(pollOff.text)) break;
    await sleep(100);
  }
  check('polling can be switched off from settings', pollOff.checked === false && /poll: off/.test(pollOff.text), JSON.stringify(pollOff));
  await b.evaluate("(() => { const c = document.getElementById('set-poll-enabled'); c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); })()");
  let pollOn = null;
  for (let i = 0; i < 30; i++) {
    pollOn = await b.evaluate("document.getElementById('poll-status').textContent");
    if (/poll: every 2s/.test(pollOn)) break;
    await sleep(100);
  }
  check('polling switches back on', /poll: every 2s/.test(pollOn), pollOn);
  await b.evaluate("document.getElementById('btn-poll-now').click()");
  let pollMsg = '';
  for (let i = 0; i < 30; i++) {
    pollMsg = await b.evaluate("document.getElementById('settings-status').textContent");
    if (pollMsg && !/Checking/.test(pollMsg)) break;
    await sleep(100);
  }
  check('Check now runs a poll tick and reports the result', /Checked|provider/i.test(pollMsg), pollMsg);
  await b.evaluate("(() => { document.getElementById('set-public-url').value = 'https://demo.test/'; document.getElementById('btn-save-settings').click(); })()");
  let saved = null;
  for (let i = 0; i < 30; i++) {
    saved = JSON.parse(await b.evaluate("JSON.stringify({ wh: document.getElementById('wh-twilio').textContent, wh2: document.getElementById('wh-telnyx').textContent, status: document.getElementById('settings-status').textContent, chip: document.getElementById('chip-tunnel').textContent })"));
    if (/demo\.test/.test(saved.wh)) break;
    await sleep(120);
  }
  check('saving public URL updates webhook URLs and chip', saved.wh === 'https://demo.test/webhooks/twilio' && saved.wh2 === 'https://demo.test/webhooks/telnyx' && /demo\.test/.test(saved.chip), JSON.stringify(saved));

  // Google Voice section: save a number -> local gvoice card + gv chip/status
  await b.evaluate("(() => { document.getElementById('set-gv-number').value = '+1 415 555 0100'; document.getElementById('btn-save-settings').click(); })()");
  let gv0 = null;
  for (let i = 0; i < 40; i++) {
    gv0 = JSON.parse(await b.evaluate("JSON.stringify({ status: document.getElementById('gv-status').textContent, chip: document.getElementById('chip-gv').textContent, cards: Array.from(document.querySelectorAll('.num-card')).map(c => c.querySelector('.badge')?.textContent) })"));
    if (gv0.cards.includes('gvoice') && /idle|waiting/.test(gv0.status)) break;
    await sleep(120);
  }
  check('Google Voice number adds a local pool card', gv0.cards.includes('gvoice'), JSON.stringify(gv0));
  check('GV status chip and header chip render', /gv: waiting|gv: idle|gv: connected/.test(gv0.status) && gv0.chip === 'gv waiting', JSON.stringify(gv0));
  const gvControls = JSON.parse(await b.evaluate("JSON.stringify({ copy: !!document.getElementById('btn-gv-copy'), dl: !!document.getElementById('btn-gv-download'), open: !!document.getElementById('btn-gv-open') })"));
  check('GV bridge controls exist (copy snippet, download, open)', gvControls.copy && gvControls.dl && gvControls.open, JSON.stringify(gvControls));
  await b.evaluate("document.querySelector('#modal-settings [data-close]').click()");
  await sleep(100);

  // Rent modal
  await b.evaluate("document.getElementById('btn-rent').click()");
  await sleep(120);
  const rentOpen = await b.evaluate("JSON.stringify({ hidden: document.getElementById('modal-rent').hidden, providers: Array.from(document.getElementById('rent-provider').options).map(o => o.value) })");
  const r0 = JSON.parse(rentOpen);
  check('rent modal opens with both providers', r0.hidden === false && r0.providers.includes('twilio') && r0.providers.includes('telnyx'), rentOpen);
  // searching without env keys shows the plain missing-config error
  await b.evaluate("document.getElementById('btn-search').click()");
  let err = '';
  for (let i = 0; i < 30; i++) { err = await b.evaluate("document.getElementById('rent-status').textContent"); if (err && !/Searching/.test(err)) break; await sleep(100); }
  check('unconfigured provider explains missing env', /TELNYX_API_KEY/.test(err), err);
  await b.evaluate("document.getElementById('modal-rent').hidden = true");

  // Screenshot with code visible
  const shot = await b.send('Page.captureScreenshot', { format: 'png' });
  if (shot.result && shot.result.data) fs.writeFileSync(path.join(OUT, 'dashboard.png'), Buffer.from(shot.result.data, 'base64'));
  check('screenshot written', fs.existsSync(path.join(OUT, 'dashboard.png')));

  // Use button marks code used
  await b.evaluate("document.querySelector('[data-used]').click()");
  let used = null;
  for (let i = 0; i < 30; i++) {
    used = JSON.parse(await b.evaluate("JSON.stringify({ stale: document.querySelector('.num-card .otp-code')?.textContent, usedRows: document.querySelectorAll('.msg.used').length })"));
    if (used.usedRows >= 1 && /waiting|expired/.test(used.stale || '')) break;
    await sleep(120);
  }
  check('Use marks the message used and clears the live code', used.usedRows >= 1 && /waiting|expired/.test(used.stale || ''), JSON.stringify(used));

  const errors = b.events.filter((e) => /^console\.error|^exception:/.test(e) && !/favicon/.test(e));
  check('no console errors', errors.length === 0, errors.join(' | '));
} finally {
  try { b.ws.close(); } catch { /* ignore */ }
  try { b.proc.kill(); } catch { /* ignore */ }
  await new Promise((r) => server.close(r));
}
const failed = results.filter((r) => !r.ok).length;
console.log('\n' + (results.length - failed) + '/' + results.length + ' UI checks passed');
process.exit(failed ? 1 : 0);
