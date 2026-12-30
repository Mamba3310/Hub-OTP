// Headless verification: load a URL in chromium via CDP, report console/page errors, save a screenshot.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const url = process.argv[2];
const shotPath = process.argv[3];
const waitMs = Number(process.argv[4] || 3000);
const port = 9333;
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
  let id = 0; const pending = new Map(); const events = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method === 'Runtime.consoleAPICalled') events.push('console.' + m.params.type + ': ' + m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    else if (m.method === 'Runtime.exceptionThrown') events.push('EXCEPTION: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  };
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.navigate', { url });
  await sleep(waitMs);
  const evalRes = await send('Runtime.evaluate', { returnByValue: true, expression: `JSON.stringify({
    clock: document.getElementById('clock')?.textContent,
    ws: document.getElementById('ws-label')?.textContent,
    frames: { cam: !document.getElementById('cam-img')?.hidden, screen: !document.getElementById('screen-img')?.hidden },
    camSrc: (document.getElementById('cam-img')?.src || '').slice(0, 12),
    fps: document.getElementById('top-fps')?.textContent,
    nodes: document.getElementById('top-nodes')?.textContent,
  })` });
  console.log('STATE', evalRes.result?.result?.value);
  console.log('EVENTS', JSON.stringify(events));
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  if (shot.result?.data && shotPath) fs.writeFileSync(shotPath, Buffer.from(shot.result.data, 'base64'));
} finally {
  try { ws && ws.close(); } catch {}
  chrome.kill('SIGKILL');
  await sleep(200);
  process.exit(0);
}
