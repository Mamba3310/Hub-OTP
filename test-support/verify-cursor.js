// Headless check: with Control armed, screen panes draw the console pointer overlay on
// pointermove (instant, clamped to the picture), pulse on press, fade when idle, and vanish when
// control is disarmed. Usage: node test-support/verify-cursor.js [shot.png]
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const shotPath = process.argv[2];
const pageUrl = 'file://' + path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/standalone.html');
const port = 9338;
const chrome = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
  '--window-size=1440,900', '--remote-debugging-port=' + port, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { checks: {}, errors: [] };
let ws;
try {
  let targets;
  for (let i = 0; i < 40; i++) {
    try { targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json(); break; } catch { await sleep(150); }
  }
  const page = targets.find((t) => t.type === 'page');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method === 'Runtime.exceptionThrown') out.errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') out.errors.push(m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
  };
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const evalJson = async (expr) => JSON.parse((await send('Runtime.evaluate', { returnByValue: true, expression: 'JSON.stringify(' + expr + ')' })).result.result.value);
  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.navigate', { url: pageUrl });
  await sleep(3000);

  // Arm control from the dock.
  await send('Runtime.evaluate', { expression: "document.getElementById('btn-control').click()" });
  await sleep(400);
  const viewBox = await evalJson("(() => { const v = document.getElementById('screen-view'); const r = v.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()");
  const moveTo = async (fx, fy, buttons = 0) => {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: viewBox.x + viewBox.w * fx, y: viewBox.y + viewBox.h * fy, button: buttons ? 'left' : 'none', buttons });
  };
  const ghost = () => evalJson("(() => { const g = document.querySelector('#screen-view .rcursor'); if (!g) return null; const cs = getComputedStyle(g); return { hidden: g.hidden, transform: g.style.transform, idle: g.classList.contains('idle'), down: g.classList.contains('down'), opacity: cs.opacity, cursor: getComputedStyle(document.getElementById('screen-view')).cursor }; })()");

  await moveTo(0.3, 0.4); await sleep(120);
  out.checks.armed = await ghost();
  await moveTo(0.8, 0.7); await sleep(120);
  out.checks.moved = await ghost();
  await sleep(1700);
  out.checks.faded = await ghost();
  // Press: arrow scales down while the button is held.
  await moveTo(0.5, 0.5, 1);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: viewBox.x + viewBox.w * 0.5, y: viewBox.y + viewBox.h * 0.5, button: 'left', buttons: 1, clickCount: 1 });
  await sleep(120);
  out.checks.pressed = await ghost();
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: viewBox.x + viewBox.w * 0.5, y: viewBox.y + viewBox.h * 0.5, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(120);
  out.checks.released = await ghost();
  if (shotPath) {
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    const fs = await import('node:fs');
    fs.writeFileSync(shotPath, Buffer.from(shot.result.data, 'base64'));
  }
  // Disarm: the overlay disappears with control.
  await send('Runtime.evaluate', { expression: "document.getElementById('btn-control').click()" });
  await sleep(300);
  out.checks.disarmed = await ghost();
  out.pass = Boolean(out.checks.armed && !out.checks.armed.hidden
    && out.checks.moved && out.checks.moved.transform !== out.checks.armed.transform
    && out.checks.faded && out.checks.faded.idle
    && out.checks.pressed && out.checks.pressed.down
    && out.checks.released && !out.checks.released.down
    && out.checks.disarmed && out.checks.disarmed.hidden
    && out.checks.armed.cursor === 'default'
    && out.errors.length === 0);
  console.log(JSON.stringify(out, null, 2));
  if (!out.pass) process.exitCode = 1;
} catch (e) {
  console.log(JSON.stringify({ ...out, fatal: String(e && e.stack || e) }, null, 2));
  process.exitCode = 1;
} finally {
  try { ws && ws.close(); } catch { /* ignore */ }
  try { chrome.kill(); } catch { /* ignore */ }
}
