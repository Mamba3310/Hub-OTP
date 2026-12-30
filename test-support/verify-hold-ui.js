// Headless check: per-machine Stop button (dashboard row, wall tile, rail) flips the node to
// held/stopped (cam + screen off) and Reconnect brings it back. Usage: node test-support/verify-hold-ui.js [shot.png]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const shotPath = process.argv[2];
const pageUrl = 'file://' + path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/standalone.html');
const port = 9337;
const chrome = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
  '--window-size=1280,820', '--remote-debugging-port=' + port, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws;
try {
  let targets;
  for (let i = 0; i < 40; i++) {
    try { targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json(); break; } catch { await sleep(150); }
  }
  const page = targets.find((t) => t.type === 'page');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pending = new Map(); const errors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
  };
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const evalJson = async (expr) => JSON.parse((await send('Runtime.evaluate', { returnByValue: true, expression: 'JSON.stringify(' + expr + ')' })).result.result.value);
  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.navigate', { url: pageUrl });
  await sleep(2800);
  // open dashboard
  await send('Runtime.evaluate', { expression: "document.getElementById('btn-dash').click()" });
  await sleep(500);
  const snap = () => evalJson(`({
    rowHold: (document.querySelector('[data-dash-act=hold]') || {}).textContent,
    rowStatus: (document.querySelector('#dash-hosts tr td:nth-child(4) span') || {}).textContent,
    rowStreams: document.querySelector('#dash-hosts tr td:nth-child(5)')?.textContent,
    tileStop: (document.querySelector('.tile .tile-stop') || {}).textContent,
    railStop: (document.querySelector('.node-item .node-stop') || {}).textContent,
    heldTab: document.getElementById('dt-held')?.textContent,
    paneMsg: document.querySelector('#cam-empty p').textContent,
    closeBtn: document.getElementById('act-disconnect')?.textContent,
  })`);
  const before = await snap();
  await send('Runtime.evaluate', { expression: "document.querySelector('[data-dash-act=hold]').click()" });
  await sleep(600);
  const held = await snap();
  if (shotPath) {
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    if (shot.result?.data) fs.writeFileSync(shotPath, Buffer.from(shot.result.data, 'base64'));
  }
  await send('Runtime.evaluate', { expression: "document.querySelector('[data-dash-act=hold]').click()" });
  await sleep(1200);
  const back = await snap();
  console.log(JSON.stringify({ before, held, back, errors }, null, 1));
  const ok = before.rowHold === 'Stop' && held.rowHold === 'Reconnect' && held.rowStatus === 'STOPPED'
    && held.tileStop === 'GO' && held.railStop === 'GO' && held.paneMsg === 'Disconnected'
    && held.closeBtn === 'Reconnect machine' && held.heldTab === '1'
    && back.rowHold === 'Stop' && back.rowStatus === 'ACTIVE' && back.heldTab === '0'
    && errors.length === 0;
  if (!ok) { console.error('hold UI check FAILED'); process.exitCode = 1; }
} finally {
  try { ws && ws.close(); } catch {}
  chrome.kill('SIGKILL');
  await sleep(200);
  process.exit(process.exitCode || 0);
}
