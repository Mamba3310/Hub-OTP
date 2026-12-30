// Headless check of the fleet dashboard: pair a demo node, open the dashboard, verify the
// health strip, status tab counts, table columns, search filter and row actions; save a shot.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const [url, code, shotPath, token] = process.argv.slice(2);
const port = 9336;
const chrome = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
  '--window-size=1440,900', '--user-data-dir=/tmp/chrome-dash-verify', '--remote-debugging-port=' + port, 'about:blank'], { stdio: 'ignore' });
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
  await sleep(2500);
  if (token) {
    await evaluate(`(() => {
      const input = document.getElementById('ask-input');
      if (!input || document.getElementById('ask').hidden) return;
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
  await sleep(1800);
  await evaluate("document.getElementById('btn-dash').click()");
  await sleep(1200);
  const before = await evaluate(`JSON.stringify({
    open: !document.getElementById('dash').hidden,
    health: document.getElementById('dash-health-pct')?.textContent,
    sub: document.getElementById('dash-health-sub')?.textContent,
    tabs: ['all','online','reconnecting','offline','pending'].map((t) => t + '=' + document.getElementById('dt-' + t)?.textContent),
    count: document.getElementById('dash-count')?.textContent,
    headers: [...document.querySelectorAll('.dash-table th')].map((h) => h.textContent),
    rows: [...document.querySelectorAll('#dash-hosts tr')].map((tr) => tr.innerText.replace(/\s+/g, ' ').trim()),
    actions: [...document.querySelectorAll('#dash-hosts [data-dash-act]')].map((b) => b.textContent),
  })`);
  await evaluate("document.querySelector('#dash-tabs [data-tab=\"offline\"]').click()");
  await sleep(300);
  const offline = await evaluate("document.querySelector('#dash-hosts').innerText.trim()");
  await evaluate("document.querySelector('#dash-tabs [data-tab=\"all\"]').click(); const s = document.getElementById('dash-search'); s.value = '192.168'; s.dispatchEvent(new Event('input', { bubbles: true }));");
  await sleep(300);
  const searched = await evaluate("JSON.stringify({ count: document.getElementById('dash-count')?.textContent, rows: document.querySelectorAll('#dash-hosts tr').length })");
  await evaluate("const s = document.getElementById('dash-search'); s.value = ''; s.dispatchEvent(new Event('input', { bubbles: true }));");
  await sleep(200);
  if (shotPath) {
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(shotPath, Buffer.from(shot.result.data, 'base64'));
  }
  console.log('DASH', before);
  console.log('OFFLINE_TAB', JSON.stringify(offline.slice(0, 160)));
  console.log('SEARCH', searched);
  console.log('EVENTS', JSON.stringify(events));
} finally {
  try { ws && ws.close(); } catch { /* ignore */ }
  chrome.kill();
}
