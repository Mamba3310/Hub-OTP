// Live verification: open the console in headless Chromium, pair a pending node, edit tags/note,
// wait for frames + audit, then print DOM state and save a screenshot.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const [url, code, shotPath, token] = process.argv.slice(2);
const port = 9334;
const chrome = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
  '--window-size=1360,860', '--remote-debugging-port=' + port, 'about:blank'], { stdio: 'ignore' });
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
    else if (m.method === 'Runtime.exceptionThrown') events.push('EXCEPTION: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') events.push('console.error: ' + m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
  };
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expression) => (await send('Runtime.evaluate', { returnByValue: true, expression, awaitPromise: true })).result?.result?.value;
  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.navigate', { url });
  await sleep(2500);
  if (token) {
    await evaluate(`(() => {
      const input = document.getElementById('ask-input');
      input.value = ${JSON.stringify(token)};
      document.getElementById('ask-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    })()`);
    await sleep(1500);
  }
  await evaluate(`(() => {
    const input = document.getElementById('pair-code');
    input.value = ${JSON.stringify(code)};
    document.getElementById('pair-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  })()`);
  await sleep(1500);
  await evaluate(`(() => {
    const tags = document.getElementById('tags-input');
    tags.value = 'office, win11';
    tags.dispatchEvent(new Event('change', { bubbles: true }));
    const notes = document.getElementById('notes');
    notes.value = 'checked screen flicker; driver updated';
    notes.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(1200);
  const state = await evaluate(`JSON.stringify({
    brand: document.querySelector('.brand strong')?.textContent,
    ws: document.getElementById('ws-label')?.textContent,
    frames: { cam: !document.getElementById('cam-img')?.hidden, screen: !document.getElementById('screen-img')?.hidden },
    nodes: document.getElementById('top-nodes')?.textContent,
    tags: document.getElementById('tags-input')?.value,
    notes: document.getElementById('notes')?.value,
    tagsShown: [...document.querySelectorAll('.node-tags .tag')].map((e) => e.textContent),
    tileThumb: !document.querySelector('.tile.active .thumb')?.hidden,
    audit: [...document.querySelectorAll('.audit-row')].map((e) => e.textContent).slice(0, 6),
    actions: [...document.querySelectorAll('#actions .act')].map((b) => b.textContent + (b.disabled ? '(off)' : '')),
  })`);
  console.log('STATE', state);
  console.log('EVENTS', JSON.stringify(events));
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  if (shot.result?.data && shotPath) fs.writeFileSync(shotPath, Buffer.from(shot.result.data, 'base64'));
} finally {
  try { ws && ws.close(); } catch {}
  chrome.kill('SIGKILL');
  await sleep(200);
  process.exit(0);
}
