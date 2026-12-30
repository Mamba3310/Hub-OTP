// Headless check: the Stop all button halts cam + screen frames and Resume brings them back.
// Usage: node test-support/verify-stop.js [shot.png]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const shotPath = process.argv[2];
const pageUrl = 'file://' + path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/standalone.html');
const port = 9334;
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
  await sleep(2600);
  const state = () => evalJson(`({
    camVisible: !document.getElementById('cam-img').hidden,
    screenVisible: !document.getElementById('screen-img').hidden,
    btn: document.getElementById('btn-stop').textContent,
    btnOn: document.getElementById('btn-stop').classList.contains('on'),
    btnDanger: document.getElementById('btn-stop').classList.contains('danger'),
    camMsg: document.querySelector('#cam-empty p').textContent,
    live: !document.getElementById('cam-live').hidden,
  })`);
  const before = await state();
  await send('Runtime.evaluate', { expression: "document.getElementById('btn-stop').click()" });
  await sleep(700);
  const stopped = await state();
  await send('Runtime.evaluate', { expression: "document.getElementById('btn-stop').click()" });
  await sleep(1200);
  const resumed = await state();
  console.log(JSON.stringify({ before, stopped, resumed, errors }, null, 1));
  if (shotPath) {
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    if (shot.result?.data) fs.writeFileSync(shotPath, Buffer.from(shot.result.data, 'base64'));
  }
} finally {
  try { ws && ws.close(); } catch {}
  chrome.kill('SIGKILL');
  await sleep(200);
  process.exit(0);
}
