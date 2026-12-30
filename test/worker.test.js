import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { workerSource, WORKER_ORIGIN } from '../shared/worker.js';
import worker from '../scripts/cloudflare-worker.js';
import { createServer } from '../server.js';

test('workerSource: bakes the origin in and stays valid JS', () => {
  const src = workerSource('https://desktop-demo.tail123.ts.net/');
  assert.match(src, /const ORIGIN = "https:\/\/desktop-demo\.tail123\.ts\.net";/);
  assert.match(src, /export default \{/);
  assert.match(src, /webSocket/);
  assert.equal(src.endsWith('\n'), true);
  assert.throws(() => workerSource('not a url'), /bad origin/);
});

test('shipped scripts/cloudflare-worker.js matches the builder (no drift)', () => {
  const shipped = fs.readFileSync('scripts/cloudflare-worker.js', 'utf8');
  assert.equal(shipped, workerSource(WORKER_ORIGIN));
  assert.equal(shipped.endsWith('\n'), true);
});

test('worker proxies path + query + method + body to the origin', async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push({ url, init }); return new Response('hello', { status: 200, headers: { 'x-up': '1' } }); };
  try {
    const res = await worker.fetch(new Request('https://hub.example.com/api/health?a=1', {
      method: 'POST', body: '{"x":1}', headers: { 'content-type': 'application/json', host: 'hub.example.com' },
    }));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, WORKER_ORIGIN + '/api/health?a=1');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers.get('host'), null);
    assert.equal(calls[0].init.headers.get('x-forwarded-host'), 'hub.example.com');
    assert.ok(calls[0].init.body);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'hello');
  } finally { globalThis.fetch = realFetch; }
});

test('worker passes a WebSocket upgrade through as 101', async () => {
  const realFetch = globalThis.fetch;
  const RealResponse = globalThis.Response;
  const socket = { send() {}, accept() {} };
  class FakeResponse extends RealResponse {
    constructor(body, init = {}) {
      if (init.status === 101) { super(null, { status: 200, headers: init.headers }); this._s = 101; this.webSocket = init.webSocket; }
      else super(body, init);
    }
    get status() { return this._s || super.status; }
  }
  globalThis.fetch = async () => ({ status: 101, webSocket: socket });
  globalThis.Response = FakeResponse;
  try {
    const res = await worker.fetch(new Request('https://hub.example.com/ws?token=t', { headers: { upgrade: 'websocket' } }));
    assert.equal(res.status, 101);
    assert.equal(res.webSocket, socket);
  } finally { globalThis.fetch = realFetch; globalThis.Response = RealResponse; }
});

test('worker answers 502 with a readable hint when the origin is down', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('connect timeout'); };
  try {
    const res = await worker.fetch(new Request('https://hub.example.com/api/health'));
    assert.equal(res.status, 502);
    const text = await res.text();
    assert.match(text, /origin unreachable/);
    assert.match(text, /connect timeout/);
    assert.match(text, /Is the hub running/);
  } finally { globalThis.fetch = realFetch; }
});

test('hub serves /cloudflare-worker.js with the reachable funnel origin, not the custom domain', async () => {
  const server = createServer({ publicUrl: 'https://hub.example.com' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const res = await fetch('http://127.0.0.1:' + port + '/cloudflare-worker.js');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/plain/);
    const body = await res.text();
    const m = body.match(/const ORIGIN = "([^"]+)";/);
    assert.ok(m, 'origin line present');
    assert.notEqual(m[1], 'https://hub.example.com', 'never point the proxy at itself');
    assert.match(m[1], /^https:\/\//);
  } finally { server.closeAllConnections(); server.close(); }
});

test('hub /cloudflare-worker.js honours ?origin= and rejects a bad one', async () => {
  const server = createServer({});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const ok = await fetch('http://127.0.0.1:' + port + '/cloudflare-worker.js?origin=' + encodeURIComponent('https://my-hub.tail9.ts.net'));
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /const ORIGIN = "https:\/\/my-hub\.tail9\.ts\.net";/);
    const bad = await fetch('http://127.0.0.1:' + port + '/cloudflare-worker.js?origin=' + encodeURIComponent('javascript:alert(1)'));
    assert.equal(bad.status, 400);
  } finally { server.closeAllConnections(); server.close(); }
});
