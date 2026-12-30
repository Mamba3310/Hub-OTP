import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { transformModule, relKey } from '../scripts/build-single.js';

const SINGLE = path.resolve('dist/Swift-RMM.cjs');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const port = srv.address().port; srv.close(() => resolve(port)); });
  });
}

test('transformModule rewrites named, default and re-exported bindings', () => {
  const out = transformModule('shared/x.js', [
    "import fs from 'node:fs';",
    "import { a, b as c } from './y.js';",
    "export const K = 1;",
    "export function f() { return a + c + (fs ? 1 : 0); }",
    "export { K as KK };",
  ].join('\n'));
  assert.ok(out.includes('const fs = require("node:fs");'));
  assert.ok(out.includes('const { a, b: c } = __m('));
  assert.ok(out.includes('return { "K": K, "f": f, "KK": K };'));
  assert.equal(relKey('agent/agent.js', '../shared/protocol.js'), 'shared/protocol.js');
});

test('transformModule rejects an import form it cannot rewrite', () => {
  assert.throws(() => transformModule('shared/x.js', "import * as ns from './y.js';"), /unsupported import/);
});

test('single-file hub runs alone: one .cjs in an empty folder serves console, join page and agent bundle', async () => {
  assert.ok(fs.existsSync(SINGLE), 'run node scripts/build-single.js first');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swift-single-'));
  const file = path.join(dir, 'Swift-RMM.cjs');
  fs.copyFileSync(SINGLE, file);
  const port = await freePort();
  const child = spawn(process.execPath, [file, '--port', String(port), '--token', 'tok123', '--public-url', 'https://swift-test.tail1234.ts.net'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const base = 'http://127.0.0.1:' + port;
  const get = async (p) => { const r = await fetch(base + p); return { code: r.status, text: await r.text() }; };
  try {
    let health = null;
    for (let i = 0; i < 100; i++) {
      try { const r = await get('/api/health?token=tok123'); if (r.code === 200) { health = JSON.parse(r.text); break; } } catch { /* not listening yet */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(health && health.ok, 'server did not answer /api/health: ' + log);
    assert.equal(health.auth, 'ok');
    const index = await get('/?token=tok123');
    assert.equal(index.code, 200);
    assert.ok(index.text.includes('Swift RMM'));
    const join = await get('/join?token=tok123');
    assert.ok(join.text.includes('https://swift-test.tail1234.ts.net/join.cmd?token=tok123'));
    const boot = await get('/boot.js');
    assert.equal(boot.code, 200);
    assert.ok(boot.text.includes('fetchAgentBundle'));
    const agentFile = await get('/agent/agent.js');
    assert.equal(agentFile.code, 200);
    assert.equal(agentFile.text, fs.readFileSync(path.resolve('agent/agent.js'), 'utf8'));
    const bundle = JSON.parse((await get('/api/update/bundle?scope=agent&token=tok123')).text);
    assert.ok(bundle.files.some((f) => f.path === 'agent/agent.js'));
    // LiveFace ships inside the single file: gallery, MediaPipe vendor, session and the OBS module.
    assert.equal(health.liveface, true, 'single-file hub reports LiveFace as installed');
    const lfLink = await fetch(base + '/liveface/?token=tok123', { redirect: 'manual' });
    assert.equal(lfLink.status, 302);
    assert.equal(lfLink.headers.get('location'), '/liveface/');
    const cookie = String(lfLink.headers.get('set-cookie') || '').split(';')[0];
    const lfHtml = await fetch(base + '/liveface/', { headers: { cookie } });
    assert.equal(lfHtml.status, 200);
    assert.match(await lfHtml.text(), /id="st-role"/);
    const lfJs = await fetch(base + '/liveface/app.js', { headers: { cookie } });
    assert.equal(lfJs.status, 200);
    const lfWasm = await fetch(base + '/liveface/vendor/mediapipe/wasm/vision_wasm_internal.wasm', { headers: { cookie } });
    assert.equal(lfWasm.status, 200);
    assert.match(lfWasm.headers.get('content-type') || '', /wasm/);
    const lfHealth = await (await fetch(base + '/liveface/api/health')).json();
    assert.equal(lfHealth.name, 'LiveFace');
    assert.ok(lfHealth.version, 'embedded LiveFace version is readable');
    const lfPreset = await fetch(base + '/liveface/api/obs/preset', { headers: { cookie } });
    assert.equal(lfPreset.status, 200, 'OBS helper module loads from the single-file bundle');
    assert.ok((await lfPreset.text()).includes('"LiveFace"'));
    const cmd = await get('/join.cmd?token=tok123');
    assert.ok(cmd.text.includes('set "HUB=https://swift-test.tail1234.ts.net"'));
    // Nothing was unpacked next to the single file.
    const siblings = fs.readdirSync(dir).sort();
    assert.deepEqual(siblings.filter((n) => n !== 'data'), ['Swift-RMM.cjs']);
    assert.ok(log.includes('Link for a remote PC anywhere: https://swift-test.tail1234.ts.net/join?token=tok123'));
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
