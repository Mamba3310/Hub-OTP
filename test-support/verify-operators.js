// Headless verification for operator access: create tokens in the admin UI (link uses --public-url),
// open each token's console URL, check token persistence across a clean-URL reload, that revoking
// locks the already-open console, and that gated controls/frames match the role.
// Usage: node test-support/verify-operators.js <admin-console-url-with-token> [shot.png] [server-token]
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const [url, shotPath, bossToken = 'boss'] = process.argv.slice(2);
const localBase = new URL(url).origin;
const port = 9335;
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
  const go = async (target) => { await send('Page.navigate', { url: target }); await sleep(1800); };
  const localLink = (link) => localBase + '/?token=' + encodeURIComponent(new URL(link).searchParams.get('token') || '');
  await send('Runtime.enable'); await send('Page.enable');
  await go(url);

  const make = async (name, role) => {
    await evaluate(`(() => {
      document.getElementById('op-name').value = ${JSON.stringify(name)};
      document.getElementById('op-role').value = ${JSON.stringify(role)};
      document.getElementById('op-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    })()`);
    await sleep(700);
    return evaluate("document.getElementById('op-new-token').value");
  };
  const samLink = await make('Sam', 'operator');
  const danaLink = await make('Dana', 'viewer');
  const adminState = await evaluate(`JSON.stringify({
    who: document.getElementById('who')?.textContent,
    opsCount: document.getElementById('ops-count')?.textContent,
    publicUrl: document.getElementById('public-url')?.textContent,
    linkOrigin: ${JSON.stringify(samLink)}.split('/?token=')[0],
    items: [...document.querySelectorAll('.op-item')].map((el) => el.textContent.replace(/\\s+/g, ' ').trim()),
    formHidden: document.getElementById('op-form').hidden,
  })`);

  await go(localLink(samLink));
  await evaluate(`(() => {
    const input = document.getElementById('pair-code');
    input.value = 'DEMO01';
    document.getElementById('pair-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  })()`);
  await sleep(1800);
  const opState = await evaluate(`JSON.stringify({
    who: document.getElementById('who')?.textContent,
    ws: document.getElementById('ws-label')?.textContent,
    urlHasToken: location.search.includes('token='),
    stored: Boolean(localStorage.getItem('swiftrmm.token')),
    frames: { cam: !document.getElementById('cam-img')?.hidden, screen: !document.getElementById('screen-img')?.hidden },
    controlDisabled: document.getElementById('btn-control').disabled,
    pairDisabled: document.getElementById('pair-code').disabled,
    shellDisabled: document.getElementById('shell-input').disabled,
    chatDisabled: document.getElementById('chat-input').disabled,
    opsFormHidden: document.getElementById('op-form').hidden,
    opsHint: document.getElementById('ops-hint')?.textContent,
  })`);

  // Clean URL reload: the token came from the link and must still sign the operator in.
  await go(localBase + '/');
  const opReload = await evaluate(`JSON.stringify({
    who: document.getElementById('who')?.textContent,
    ws: document.getElementById('ws-label')?.textContent,
    askHidden: document.getElementById('ask').hidden,
    frames: { cam: !document.getElementById('cam-img')?.hidden, screen: !document.getElementById('screen-img')?.hidden },
  })`);

  // Revoke Sam from the admin API while Sam's console is still open: it must lock itself.
  const ops = await (await fetch(localBase + '/api/operators', { headers: { 'x-swift-token': bossToken } })).json();
  const sam = ops.operators.find((o) => o.name === 'Sam' && o.active !== false && !o.revokedAt);
  const rev = await fetch(localBase + '/api/operators/revoke', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-swift-token': bossToken }, body: JSON.stringify({ id: sam && sam.id }),
  });
  await sleep(1500);
  const afterRevoke = await evaluate(`JSON.stringify({
    revokeStatus: ${rev.status},
    ws: document.getElementById('ws-label')?.textContent,
    frames: { cam: !document.getElementById('cam-img')?.hidden, screen: !document.getElementById('screen-img')?.hidden },
  })`);

  // Reloading the revoked console asks for a new token instead of reconnecting forever.
  await go(localBase + '/');
  const revokedReload = await evaluate(`JSON.stringify({
    ws: document.getElementById('ws-label')?.textContent,
    promptShown: !document.getElementById('ask').hidden,
    promptText: document.getElementById('ask-msg')?.textContent,
  })`);

  await go(localLink(danaLink));
  await sleep(1200);
  const viewerState = await evaluate(`JSON.stringify({
    who: document.getElementById('who')?.textContent,
    ws: document.getElementById('ws-label')?.textContent,
    urlHasToken: location.search.includes('token='),
    frames: { cam: !document.getElementById('cam-img')?.hidden, screen: !document.getElementById('screen-img')?.hidden },
    controlDisabled: document.getElementById('btn-control').disabled,
    actionsDisabled: [...document.querySelectorAll('#actions .act')].every((b) => b.disabled),
    pairDisabled: document.getElementById('pair-code').disabled,
    shellDisabled: document.getElementById('shell-input').disabled,
    chatDisabled: document.getElementById('chat-input').disabled,
    opsFormHidden: document.getElementById('op-form').hidden,
    opsHint: document.getElementById('ops-hint')?.textContent,
  })`);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  if (shot.result?.data && shotPath) fs.writeFileSync(shotPath, Buffer.from(shot.result.data, 'base64'));
  console.log('ADMIN', adminState);
  console.log('OPERATOR', opState);
  console.log('OP_RELOAD', opReload);
  console.log('AFTER_REVOKE', afterRevoke);
  console.log('REVOKED_RELOAD', revokedReload);
  console.log('VIEWER', viewerState);
  console.log('EVENTS', JSON.stringify(events));
} finally {
  try { ws && ws.close(); } catch {}
  chrome.kill('SIGKILL');
  await sleep(200);
  process.exit(0);
}
