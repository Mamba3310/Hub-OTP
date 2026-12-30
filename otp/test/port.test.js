import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, listen, probeRunning, portInUseMessage, APP_NAME, APP_VERSION } from '../server.mjs';

test('probeRunning recognises a running OTP Grabber and reads its version', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otp-port-'));
  const server = createServer({ dataFile: path.join(dir, 'state.json'), env: {}, pollStart: false });
  const port = await listen(server, 0);
  try {
    const running = await probeRunning('http://127.0.0.1:' + port);
    assert.equal(running.ok, true);
    assert.equal(running.name, APP_NAME);
    assert.equal(running.version, APP_VERSION);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('probeRunning returns null for a non-OTP server and for a closed port', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otp-port-'));
  const server = createServer({ dataFile: path.join(dir, 'state.json'), env: {}, pollStart: false });
  const port = await listen(server, 0);
  const fakeFetch = async () => new Response(JSON.stringify({ ok: true, name: 'Something Else' }), { status: 200 });
  assert.equal(await probeRunning('http://127.0.0.1:' + port, fakeFetch), null);
  await new Promise((r) => server.close(r));
  assert.equal(await probeRunning('http://127.0.0.1:' + port), null);
});

test('portInUseMessage explains same version, stale version and foreign listener', () => {
  const same = portInUseMessage(8791, { ok: true, name: APP_NAME, version: APP_VERSION });
  assert.match(same, /already running on port 8791/);
  assert.doesNotMatch(same, /older build/);
  const older = portInUseMessage(8791, { ok: true, name: APP_NAME, version: '0.1.0' });
  assert.match(older, /older build/);
  assert.match(older, /0\.1\.0/);
  assert.match(older, new RegExp(APP_VERSION.replace(/\./g, '\\.')));
  const other = portInUseMessage(8791, null);
  assert.match(other, /another program/);
});
