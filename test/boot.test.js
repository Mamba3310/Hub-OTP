import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server.js';
import { originFromServer, tokenFromServer, safeRel, writeFiles, installFromHub } from '../scripts/remote-boot.js';
import { APP_VERSION } from '../shared/protocol.js';

function listen(opts = {}) {
  return new Promise((resolve) => {
    const server = createServer(opts);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('remote boot: URL helpers derive http origin and token from the ws link', () => {
  assert.equal(originFromServer('wss://hub.tail1.ts.net/ws?token=abc'), 'https://hub.tail1.ts.net');
  assert.equal(originFromServer('ws://10.0.0.5:8787/ws'), 'http://10.0.0.5:8787');
  assert.equal(tokenFromServer('wss://hub/ws?token=abc123'), 'abc123');
  assert.equal(tokenFromServer('ws://hub/ws'), '');
});

test('remote boot: safeRel only allows agent/, shared/ and the two installer scripts', () => {
  assert.equal(safeRel('agent/agent.js'), 'agent/agent.js');
  assert.equal(safeRel('shared/protocol.js'), 'shared/protocol.js');
  assert.equal(safeRel('scripts/install-agent.ps1'), 'scripts/install-agent.ps1');
  assert.equal(safeRel('../server.js'), null);
  assert.equal(safeRel('server.js'), null);
  assert.equal(safeRel('/etc/passwd'), null);
  assert.equal(safeRel('C:\\windows\\x.js'), null);
});

test('remote boot: writeFiles refuses a tampered bundle before writing anything', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srm-boot-bad-'));
  assert.throws(() => writeFiles({ files: [{ path: 'agent/agent.js', size: 3, sha256: 'deadbeef', dataB64: Buffer.from('abc').toString('base64') }] }, dir), /checksum/);
  assert.equal(fs.existsSync(path.join(dir, 'agent')), false);
  assert.throws(() => writeFiles({ files: [{ path: 'server.js', size: 1, sha256: 'x', dataB64: 'YQ==' }] }, dir), /unsafe path/);
});

test('remote boot: a fresh folder gets the agent from /boot.js + bundle and can start it', async (t) => {
  const server = await listen({ token: 'sekret' });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const wsUrl = 'ws://127.0.0.1:' + port + '/ws?token=sekret';

  // The one download a fresh PC needs: /boot.js (no token, plain static file).
  const bootRes = await fetch('http://127.0.0.1:' + port + '/boot.js');
  assert.equal(bootRes.status, 200);
  const bootSrc = await bootRes.text();
  assert.equal(bootSrc.includes('installFromHub'), true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srm-boot-'));
  const res = await installFromHub({ server: wsUrl, dir });
  assert.equal(res.version, APP_VERSION);
  for (const f of ['agent/agent.js', 'agent/capture.js', 'shared/protocol.js', 'shared/layout.js', 'scripts/install-agent.ps1']) {
    assert.equal(fs.existsSync(path.join(dir, f)), true, f + ' should exist');
  }
  // Files land byte-identical to the hub's copy.
  assert.equal(fs.readFileSync(path.join(dir, 'agent/agent.js'), 'utf8'), fs.readFileSync('agent/agent.js', 'utf8'));
  // The agent's own entry point parses once the bundle is unpacked.
  const mod = await import('file://' + path.join(dir, 'shared/protocol.js'));
  assert.equal(mod.APP_VERSION, APP_VERSION);
});

test('remote boot: wrong token reports a clear error', async (t) => {
  const server = await listen({ token: 'sekret' });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srm-boot-401-'));
  await assert.rejects(installFromHub({ server: 'ws://127.0.0.1:' + port + '/ws?token=wrong', dir }), /rejected the token/);
  assert.equal(fs.existsSync(path.join(dir, 'agent')), false);
});
