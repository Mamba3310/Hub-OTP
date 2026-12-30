// Headless check of the workspace chooser: landing -> Check builder / RMM, memory, console switcher.
import { spawn } from 'node:child_process';
const [url, shotDir] = process.argv.slice(2);
const port = 9341;
const chrome = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
  '--window-size=1440,900', '--user-data-dir=/tmp/chrome-ws-verify', '--remote-debugging-port=' + port, 'about:blank'], { stdio: 'ignore' });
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
  let id = 0; const pending = new Map(); const errors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method === 'Runtime.exceptionThrown') errors.push('EXCEPTION: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push('console.error: ' + m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
  };
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expression) => (await send('Runtime.evaluate', { returnByValue: true, expression, awaitPromise: true })).result?.result?.value;
  await send('Runtime.enable'); await send('Page.enable');

  await send('Page.navigate', { url: url + '/' });
  await sleep(2200);
  const landing0 = JSON.parse(await evaluate(`JSON.stringify({
    choices: [...document.querySelectorAll('.land-choice[data-ws]')].map(c => c.dataset.ws),
    last: [...document.querySelectorAll('.land-choice.is-last')].map(c => c.dataset.ws),
    resume: document.getElementById('land-console').textContent,
    resumeHref: document.getElementById('land-console').getAttribute('href'),
  })`));

  // Choose Check builder -> remembers selection and updates the resume button.
  await evaluate("document.getElementById('go-checks').click()");
  await sleep(2500);
  const afterChecks = JSON.parse(await evaluate(`JSON.stringify({
    path: location.pathname + location.search,
    checksOpen: !document.getElementById('checks').hidden,
    active: [...document.querySelectorAll('.ws-btn.on')].map(b => b.id),
    stored: localStorage.getItem('swiftrmm.workspace'),
    hubHref: document.getElementById('ws-hub').getAttribute('href'),
  })`));

  // Switch back to RMM inside the console (no trip to the hub).
  await evaluate("document.getElementById('ws-rmm').click()");
  await sleep(600);
  const afterRmm = JSON.parse(await evaluate(`JSON.stringify({
    checksOpen: !document.getElementById('checks').hidden,
    active: [...document.querySelectorAll('.ws-btn.on')].map(b => b.id),
    stored: localStorage.getItem('swiftrmm.workspace'),
  })`));

  // Back to hub: RMM card is flagged as last used, nav resumes it.
  await send('Page.navigate', { url: url + '/' });
  await sleep(1800);
  const landing1 = JSON.parse(await evaluate(`JSON.stringify({
    last: [...document.querySelectorAll('.land-choice.is-last')].map(c => c.dataset.ws),
    badge: !document.getElementById('last-rmm').hidden,
    resume: document.getElementById('land-console').textContent,
    resumeHref: document.getElementById('land-console').getAttribute('href'),
  })`));

  // Deep link #check-builder opens the check workspace directly.
  await send('Page.navigate', { url: url + '/console#check-builder' });
  await sleep(2200);
  const deep = JSON.parse(await evaluate(`JSON.stringify({
    checksOpen: !document.getElementById('checks').hidden,
    active: [...document.querySelectorAll('.ws-btn.on')].map(b => b.id),
    stored: localStorage.getItem('swiftrmm.workspace'),
  })`));

  // Check builder workspace renders: SVG preview + background gallery tiles + opacity control.
  await sleep(500);
  const builder = JSON.parse(await evaluate(`JSON.stringify({
    title: document.querySelector('.check-head h3')?.textContent.trim().split(' ').slice(0, 3).join(' '),
    preview: !!document.querySelector('#check-paper svg'),
    tiles: document.querySelectorAll('#chk-bg-grid .chk-bg-tile').length,
    selected: document.querySelectorAll('#chk-bg-grid .chk-bg-tile.sel').length,
  })`));
  await evaluate("document.querySelector('#chk-bg-grid .chk-bg-pick[data-bg=\"safety-blue\"]')?.click()");
  await sleep(300);
  const builderAfterBg = JSON.parse(await evaluate(`JSON.stringify({
    stored: (() => { try { return JSON.parse(localStorage.getItem('swiftrmm.check.bg.sel.v1') || '{}').id; } catch { return ''; } })(),
    sel: document.querySelector('#chk-bg-grid .chk-bg-tile.sel .chk-bg-pick')?.dataset.bg || '',
    paper: (document.querySelector('#check-paper svg rect')?.getAttribute('fill')) || '',
    errors: null,
  })`));

  if (shotDir) {
    await send('Page.captureScreenshot', { format: 'png' }).then(() => {});
  }
  console.log(JSON.stringify({ landing0, afterChecks, afterRmm, landing1, deep, builder, builderAfterBg, errors }, null, 2));
} finally {
  try { ws && ws.close(); } catch {}
  chrome.kill('SIGKILL');
}
