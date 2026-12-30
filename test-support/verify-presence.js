// Headless check of the tray icon + consent banner toggles in the console (preview mode).
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const [url, shotPath] = process.argv.slice(2);
const port = 9337;
const chrome = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
  '--window-size=1440,900', '--user-data-dir=/tmp/chrome-presence-verify', '--remote-debugging-port=' + port, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws;
try {
  let targets;
  for (let i = 0; i < 120; i++) {
    try { targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json(); break; } catch { await sleep(200); }
  }
  if (!targets) throw new Error('chromium did not start');
  const page = targets.find((t) => t.type === 'page');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pending = new Map(); const events = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method === 'Runtime.exceptionThrown') events.push('EXCEPTION: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') events.push('console.error: ' + m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
  };
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expression) => (await send('Runtime.evaluate', { returnByValue: true, expression, awaitPromise: true })).result?.result?.value;
  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.navigate', { url });
  await sleep(2600);
  const labels = () => evaluate("JSON.stringify({ tray: document.getElementById('act-tray').textContent, banner: document.getElementById('act-banner').textContent, trayOn: document.getElementById('act-tray').classList.contains('on'), bannerOn: document.getElementById('act-banner').classList.contains('on'), trayDisabled: document.getElementById('act-tray').disabled, toast: [...document.querySelectorAll('.toast')].map(t => t.textContent).pop() || '' })");
  const initial = await labels();
  await evaluate("document.getElementById('act-tray').click()");
  await sleep(700);
  const trayOff = await labels();
  await evaluate("document.getElementById('act-banner').click()");
  await sleep(700);
  const bannerOff = await labels();
  await evaluate("document.getElementById('act-tray').click()");
  await sleep(700);
  const trayBackOn = await labels();
  if (shotPath) {
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(shotPath, Buffer.from(shot.result.data, 'base64'));
  }
  console.log('INITIAL', initial);
  console.log('TRAY_OFF', trayOff);
  console.log('BANNER_OFF', bannerOff);
  console.log('TRAY_BACK_ON', trayBackOn);
  console.log('EVENTS', JSON.stringify(events));
} finally {
  try { ws && ws.close(); } catch { /* ignore */ }
  chrome.kill();
}
