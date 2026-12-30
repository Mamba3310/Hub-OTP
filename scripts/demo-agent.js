// Swift RMM demo agent: registers, answers commands, streams looping JPEG frames.
// Usage: node scripts/demo-agent.js --server ws://localhost:8787/ws --cam cam.jpg --screen screen.jpg --name WORKSTATION-01 --code DEMO01
import fs from 'node:fs';
import os from 'node:os';
import { encodeFrame, PROTOCOL_VERSION, APP_VERSION } from '../shared/protocol.js';
import { pullChunk } from '../shared/transfer.js';

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const server = opt('server', 'ws://localhost:8787/ws');
const name = opt('name', 'WORKSTATION-01');
const camFile = opt('cam', '');
const screenFile = opt('screen', '');
const code = opt('code', '');
const cam = camFile ? fs.readFileSync(camFile) : null;
const screen = screenFile ? fs.readFileSync(screenFile) : null;
let ws = null;
let want = { cam: true, screen: true, fps: 6 };
let timers = [];
const seq = { cam: 0, screen: 0 };

function open() {
  ws = new WebSocket(server);
  ws.binaryType = 'arraybuffer';
  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ t: 'hello', role: 'agent', name, os: 'win32 (demo)', caps: ['cam', 'screen', 'input', 'shell', 'sysinfo', 'devices', 'shutdown', 'update'], version: PROTOCOL_VERSION, appVersion: APP_VERSION, mac: '00:1a:2b:3c:4d:5e', ips: ['192.168.1.24'], host: name, code: code || undefined }));
  });
  ws.addEventListener('message', (ev) => {
    if (typeof ev.data !== 'string') return;
    const msg = JSON.parse(ev.data);
    if (msg.t === 'registered') {
      console.log('DEMO_AGENT code=' + msg.code + ' node=' + msg.nodeId);
      startStreams();
    } else if (msg.t === 'watchset') {
      want = msg; restart();
    } else if (msg.t === 'cmd') {
      const reply = (ok, data, error) => ws.send(JSON.stringify({ t: 'cmdResult', id: msg.id, ok, data, error }));
      if (msg.name === 'shell') reply(true, { status: 0, stdout: 'Microsoft Windows [' + name + ']\nC:\\Users\\operator> ' + ((msg.args && msg.args.command) || ''), stderr: '' });
      else if (msg.name === 'clipboard.get') reply(true, { text: 'clipboard from ' + name });
      else if (msg.name === 'sysinfo') reply(true, { hostname: name, platform: 'win32', release: '10.0.22631', arch: 'x64', cpu: 'Demo Core i7-12700', cores: 12, totalMemMB: 32768, freeMemMB: 18200, uptimeSec: 38400, node: name, ips: ['192.168.1.24'], mac: '00:1a:2b:3c:4d:5e', tools: { ffmpeg: true, xdotool: false, cliclick: false } });
      else if (msg.name === 'devices') reply(true, { ffmpeg: true, devices: 'Camera 0: Demo Webcam\nCamera 1: USB Capture' });
      else if (msg.name === 'shutdown') reply(true, { shuttingDown: true });
      else if (msg.name === 'update') reply(true, { started: true, version: (msg.args && msg.args.version) || APP_VERSION, from: APP_VERSION });
      else if (msg.name === 'file.pull') {
        const p = (msg.args && msg.args.path) || '';
        const buf = p && fs.existsSync(p) && fs.statSync(p).isFile() ? fs.readFileSync(p) : Buffer.from('swift-rmm demo file: ' + p + '\n');
        const offset = Math.max(0, Number(msg.args && msg.args.offset) || 0);
        const chunk = pullChunk(buf, offset, 256 * 1024);
        reply(true, { name: p.split(/[\\/]/).pop() || 'file.bin', total: chunk.total, offset: chunk.offset, nextOffset: chunk.nextOffset, more: chunk.more, chunkBytes: chunk.chunkBytes, dataB64: chunk.dataB64 });
      }
      else if (msg.name === 'lock' || msg.name === 'reboot' || msg.name === 'launch' || msg.name === 'clipboard.set' || msg.name === 'file.push') reply(true, { ok: true, path: 'C:\\Users\\operator\\received\\file.bin', bytes: 1024, launched: (msg.args && msg.args.target) || 'app' });
      else reply(true, { ok: true });
    } else if (msg.t === 'chat' && msg.from !== 'agent') {
      setTimeout(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'chat', text: 'ack: ' + msg.text })); }, 400);
    }
  });
  ws.addEventListener('close', () => { stopStreams(); setTimeout(open, 2000); });
}
function stopStreams() { for (const t of timers) clearInterval(t); timers = []; }
function startStreams() {
  stopStreams();
  const interval = Math.round(1000 / Math.max(1, Math.min(12, want.fps || 6)));
  if (want.cam && cam) timers.push(setInterval(() => sendFrame('cam', cam), interval));
  if (want.screen && screen) timers.push(setInterval(() => sendFrame('screen', screen), interval));
}
function restart() { startStreams(); }
function sendFrame(kind, buf) {
  if (!ws || ws.readyState !== 1) return;
  seq[kind]++;
  ws.send(encodeFrame({ k: kind, w: 1280, h: 720, ts: Date.now(), seq: seq[kind], bytes: buf.length }, buf));
}
setInterval(() => { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'stats', stats: { fpsCam: 6, fpsScreen: 6, cpu: 23, mem: 51, uptime: os.uptime() || 38400 } })); }, 2000);
open();
