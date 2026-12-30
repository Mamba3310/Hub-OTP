// Headless verification of the landing page: choices, live dashboard, pair from landing,
// check preview, deep links into the console, and the real-arrow cursor on the armed screen.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const ROOT = new URL('../', import.meta.url).pathname;
const PORT = 8863;
const TOKEN = 'swtest';
const BASE = 'http://127.0.0.1:' + PORT;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const procs = [];
function run(args) {
  const p = spawn('node', args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  procs.push(p);
  return p;
}

const server = run(['server.js', '--port', String(PORT), '--token', TOKEN, '--data', '/tmp/land-state-' + process.pid + '.json']);
const agent = run(['scripts/demo-agent.js', '--server', 'ws://127.0.0.1:' + PORT + '/ws?token=' + TOKEN, '--cam', 'test-support/fixtures/cam.jpg', '--screen', 'test-support/fixtures/screen.jpg', '--name', 'HP-LANDING', '--code', 'LAND01']);
const chrome = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
  '--window-size=1440,1000', '--user-data-dir=/tmp/chrome-land-' + Date.now(), '--remote-debugging-port=9337', 'about:blank'], { stdio: 'ignore' });
procs.push(chrome, server, agent);

const errors = [];
let ws;
try {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) break; } catch { /* wait */ }
    await sleep(150);
  }
  await sleep(1600);
  let targets;
  for (let i = 0; i < 120; i++) {
    try { targets = await (await fetch('http://127.0.0.1:9337/json/list')).json(); break; } catch { await sleep(200); }
  }
  const page = targets.find((t) => t.type === 'page');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method === 'Runtime.exceptionThrown') errors.push('EXCEPTION: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push('console.error: ' + m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
  };
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expression) => (await send('Runtime.evaluate', { returnByValue: true, expression, awaitPromise: true })).result?.result?.value;
  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.navigate', { url: BASE + '/?token=' + TOKEN });
  await sleep(2600);

  const landing = JSON.parse(await evaluate(`JSON.stringify({
    url: location.pathname + location.search,
    title: document.title,
    ws: document.getElementById('land-ws').dataset.state + ' · ' + document.getElementById('land-ws-label').textContent,
    rmmHref: document.getElementById('go-rmm').getAttribute('href'),
    checksHref: document.getElementById('go-checks').getAttribute('href'),
    checksText: document.getElementById('go-checks').textContent,
    checkSvg: !!document.querySelector('#land-check-preview svg'),
    health: document.getElementById('land-health-pct').textContent,
    sub: document.getElementById('land-health-sub').textContent,
    tabs: ['all','online','reconnecting','offline','pending'].map((t) => t + '=' + document.getElementById('lt-' + t).textContent),
    rows: [...document.querySelectorAll('#land-hosts tr')].map((tr) => tr.innerText.replace(/\\s+/g, ' ').trim()),
    pairBtn: document.querySelector('#land-hosts .dash-pick')?.textContent || null,
  })`));

  // Pair the pending node straight from the landing dashboard.
  await evaluate("document.querySelector('#land-hosts .dash-pick')?.click()");
  await sleep(1200);
  const afterPair = JSON.parse(await evaluate(`JSON.stringify({
    tabs: ['all','online','reconnecting','offline','pending'].map((t) => t + '=' + document.getElementById('lt-' + t).textContent),
    rows: [...document.querySelectorAll('#land-hosts tr')].map((tr) => tr.innerText.replace(/\\s+/g, ' ').trim()),
    watchHref: document.querySelector('#land-hosts a.land-act-link')?.getAttribute('href') || null,
  })`));

  const shot = (await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: 1440, height: 1500, scale: 1 } })).result?.data;
  if (shot) fs.writeFileSync('/tmp/landing-shot.png', Buffer.from(shot, 'base64'));

  // Deep link: check builder opens on the console with the node selected.
  await send('Page.navigate', { url: BASE + '/console?open=checks&node=' + encodeURIComponent(afterPair.rows.length ? (await evaluate("document.querySelector('#land-hosts a.land-act-link')?.getAttribute('href') || ''")) : '') });
  await sleep(300);
  // Simpler: read the node id from the watch link and navigate again with ?open=checks.
  const watchHref = afterPair.watchHref || '';
  const nodeId = (watchHref.match(/node=([^&]+)/) || [])[1] || '';
  await send('Page.navigate', { url: BASE + '/console?open=checks&node=' + nodeId });
  await sleep(2200);
  const consoleChecks = JSON.parse(await evaluate(`JSON.stringify({
    checksOpen: !document.getElementById('checks').hidden,
    checkSvg: !!document.querySelector('#check-paper svg'),
    selected: document.getElementById('dock-node').textContent,
    ws: document.getElementById('ws-label').textContent,
    url: location.pathname + location.search,
  })`));

  // Dashboard deep link + armed screen cursor is the real arrow (default), not crosshair.
  await send('Page.navigate', { url: BASE + '/console?open=dash' });
  await sleep(2200);
  await evaluate("document.getElementById('btn-control').click()");
  await sleep(500);
  const consoleDash = JSON.parse(await evaluate(`JSON.stringify({
    dashOpen: !document.getElementById('dash').hidden,
    rows: document.querySelectorAll('#dash-hosts tr').length,
    controlOn: document.getElementById('btn-control').classList.contains('on'),
    armed: document.getElementById('screen-view').classList.contains('armed'),
    cursor: getComputedStyle(document.getElementById('screen-view')).cursor,
    url: location.pathname + location.search,
  })`));

  console.log(JSON.stringify({ landing, afterPair, consoleChecks, consoleDash, errors }, null, 2));
} finally {
  try { ws && ws.close(); } catch { /* ignore */ }
  for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* ignore */ } }
  try { fs.unlinkSync('/tmp/land-state-' + process.pid + '.json'); } catch { /* ignore */ }
}
