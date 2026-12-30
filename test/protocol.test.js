import test from 'node:test';
import assert from 'node:assert/strict';
import { validateMessage, encodeFrame, decodeFrame, readFrameHeader, randomCode, PROTOCOL_VERSION, MESSAGES, APP_NAME, APP_VERSION, QUALITY_PRESETS, jpegQualityFor, compareVersions, pongIsStale } from '../shared/protocol.js';

test('validateMessage accepts minimal valid messages of every type', () => {
  const samples = {
    hello: { t: 'hello', role: 'agent' },
    registered: { t: 'registered', nodeId: 'n1', code: 'ABC234' },
    roster: { t: 'roster', nodes: [] },
    you: { t: 'you', role: 'operator', name: 'sam' },
    claim: { t: 'claim', code: 'ABC234' },
    claimed: { t: 'claimed', nodeId: 'n1' },
    watch: { t: 'watch', nodeId: 'n1' },
    watchset: { t: 'watchset', cam: true, screen: true, fps: 8, quality: 'lan' },
    release: { t: 'release', nodeId: 'n1' },
    hold: { t: 'hold', on: true, nodeId: 'n1' },
    stats: { t: 'stats', stats: {} },
    input: { t: 'input', nodeId: 'n1', ev: { kind: 'move', x: 0.5, y: 0.5 } },
    cmd: { t: 'cmd', nodeId: 'n1', id: 'c1', name: 'lock' },
    cmdResult: { t: 'cmdResult', id: 'c1', ok: true },
    chat: { t: 'chat', text: 'hi' },
    meta: { t: 'meta', nodeId: 'n1' },
    audit: { t: 'audit', entry: { ts: 1, type: 'pair', text: 'paired' } },
    ping: { t: 'ping' },
    pong: { t: 'pong' },
    update: { t: 'update', version: '0.3.0' },
    error: { t: 'error', message: 'bad' },
  };
  assert.deepEqual(Object.keys(samples).sort(), Object.keys(MESSAGES).sort());
  for (const msg of Object.values(samples)) {
    const res = validateMessage(JSON.stringify(msg));
    assert.equal(res.ok, true, JSON.stringify(msg));
    assert.equal(res.msg.t, msg.t);
  }
});

test('validateMessage rejects bad input', () => {
  assert.equal(validateMessage('{not json').ok, false);
  assert.equal(validateMessage('[]').ok, false);
  assert.equal(validateMessage({ t: 'nope' }).ok, false);
  assert.equal(validateMessage({ t: 'hello', role: 'root' }).ok, false);
  assert.equal(validateMessage({ t: 'watch' }).error.includes('nodeId'), true);
  assert.equal(validateMessage({ t: 'claim', code: 'abc' }).ok, false);
  assert.equal(validateMessage({ t: 'claim', code: 'abc234' }).ok, true);
  assert.equal(validateMessage({ t: 'claim' }).error.includes('code'), true);
  assert.equal(validateMessage({ t: 'claim', nodeId: 'n1abc' }).ok, true);
  assert.equal(validateMessage({ t: 'claim', nodeId: 'n1abc', code: 'abc' }).ok, false);
  assert.equal(validateMessage({ t: 'cmd', nodeId: 'n1', id: '1' }).error.includes('name'), true);
  assert.equal(validateMessage({ t: 'meta' }).error.includes('nodeId'), true);
  assert.equal(validateMessage({ t: 'meta', nodeId: 'n1', tags: 'office' }).ok, false);
  assert.equal(validateMessage({ t: 'meta', nodeId: 'n1', tags: ['office', 3] }).ok, false);
  assert.equal(validateMessage({ t: 'meta', nodeId: 'n1', tags: ['office'], note: 'hi' }).ok, true);
  assert.equal(validateMessage({ t: 'update' }).error.includes('version'), true);
  assert.equal(validateMessage({ t: 'hold' }).error.includes('on'), true);
  assert.equal(validateMessage({ t: 'hold', on: 'yes' }).ok, false);
  assert.equal(validateMessage({ t: 'hold', on: false }).ok, true);
});

test('pongIsStale starts the clock at the newest connection, not the last pong', () => {
  const now = 1_000_000;
  assert.equal(pongIsStale({ now, lastPong: now - 400000, connectedAt: now - 500, graceMs: 30000 }), false);
  assert.equal(pongIsStale({ now, lastPong: now - 400000, connectedAt: now - 31000, graceMs: 30000 }), true);
  assert.equal(pongIsStale({ now, lastPong: now - 1000, connectedAt: now - 90000, graceMs: 30000 }), false);
  assert.equal(pongIsStale({ now, lastPong: 0, connectedAt: 0, graceMs: 30000 }), true);
});

test('agent heartbeat resets its pong clock on every fresh connection (flap-loop regression)', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../agent/agent.js', import.meta.url), 'utf8');
  const open = src.slice(src.indexOf("ws.addEventListener('open'"), src.indexOf("ws.addEventListener('message'"));
  assert.ok(open.includes('lastPong = lastConnectAt'), 'open handler must reset lastPong');
  assert.ok(open.includes("t: 'ping'"), 'open handler must ping right away');
  assert.ok(src.includes('pongIsStale('), 'heartbeat tick must use the connection-aware stale check');
});

test('agent stops every stream not in the keep-set — including cam on Stop all (LED regression)', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../agent/agent.js', import.meta.url), 'utf8');
  const sync = src.slice(src.indexOf('function syncStreams()'), src.indexOf('function stopAllStreams()'));
  assert.ok(sync.includes('wantedStreamKeys('), 'syncStreams must use the shared keep-set');
  assert.ok(sync.includes("if (keep.has(key)) continue;") && sync.includes('handle.stop()'), 'every stream key (cam included) is stopped when unwanted');
  assert.ok(sync.includes("if (keep.has('cam')) startStream('cam'"), 'cam only starts when wanted');
});

test('compareVersions orders dotted versions numerically', () => {
  assert.equal(compareVersions('0.3.0', '0.3.0'), 0);
  assert.equal(compareVersions('0.3.1', '0.3.0'), 1);
  assert.equal(compareVersions('0.9.9', '0.10.0'), -1);
  assert.equal(compareVersions('v1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('1.2', '1.2.0'), 0);
  assert.equal(compareVersions('0.2.0', '0.3.0'), -1);
  assert.equal(APP_VERSION, '0.23.7');
});

test('jpegQualityFor maps preset names and raw numbers', () => {
  assert.equal(jpegQualityFor('lan'), QUALITY_PRESETS.lan.jpeg);
  assert.equal(jpegQualityFor('wan'), 55);
  assert.equal(jpegQualityFor('low'), 35);
  assert.equal(jpegQualityFor('WAN'), 55);
  assert.equal(jpegQualityFor('ultra'), QUALITY_PRESETS.ultra.jpeg);
  assert.equal(jpegQualityFor(70), 70);
  assert.equal(jpegQualityFor(200), 95);
  assert.equal(jpegQualityFor(undefined, 70), 70);
  assert.equal(jpegQualityFor('bogus', 70), 70);
});

test('quality presets step up in both JPEG quality and frame rate, with ultra on top', () => {
  const order = ['low', 'wan', 'lan', 'ultra'];
  for (let i = 1; i < order.length; i++) {
    assert.ok(QUALITY_PRESETS[order[i]].jpeg > QUALITY_PRESETS[order[i - 1]].jpeg, order[i] + ' jpeg');
    assert.ok(QUALITY_PRESETS[order[i]].fps > QUALITY_PRESETS[order[i - 1]].fps, order[i] + ' fps');
  }
  assert.equal(QUALITY_PRESETS.ultra.jpeg, 95);
  assert.equal(QUALITY_PRESETS.lan.jpeg, 85);
  assert.equal(QUALITY_PRESETS.low.jpeg, 35);
});

test('readFrameHeader parses the JSON header without touching the payload', () => {
  const payload = new Uint8Array([0xff, 0xd8, 1, 2, 3]);
  const frame = encodeFrame({ k: 'cam', w: 640, h: 480, note: 'héllo' }, payload);
  assert.deepEqual(readFrameHeader(frame), { k: 'cam', w: 640, h: 480, note: 'héllo' });
  assert.equal(readFrameHeader(frame.subarray(0, 3)), null);
  assert.equal(readFrameHeader(new Uint8Array(0)), null);
  assert.equal(APP_NAME, 'Swift RMM');
  assert.equal(PROTOCOL_VERSION, 6);
});

test('encodeFrame/decodeFrame round-trips header + binary payload', () => {
  const payload = new Uint8Array([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
  const frame = encodeFrame({ k: 'screen', w: 1920, h: 1080 }, payload);
  const out = decodeFrame(frame);
  assert.deepEqual(out.header, { k: 'screen', w: 1920, h: 1080 });
  assert.deepEqual(Array.from(out.payload), Array.from(payload));
});

test('decodeFrame returns null on truncated frames and handles utf8 headers', () => {
  assert.equal(decodeFrame(new Uint8Array([0])), null);
  const frame = encodeFrame({ k: 'cam', name: 'café-监控' }, new Uint8Array([1]));
  assert.equal(decodeFrame(new Uint8Array([0, 255, 1])), null);
  assert.equal(decodeFrame(frame).header.name, 'café-监控');
});

test('randomCode produces 6 unambiguous alphanumerics', () => {
  assert.equal(PROTOCOL_VERSION >= 1, true);
  const rng = () => 0;
  assert.equal(randomCode(rng), 'AAAAAA');
  for (let i = 0; i < 50; i++) {
    const c = randomCode();
    assert.match(c, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
  }
});

test('watch and watchset accept the optional camMode field', () => {
  assert.equal(validateMessage({ t: 'watch', nodeId: 'n1', camMode: 'hd' }).ok, true);
  assert.equal(validateMessage({ t: 'watch', nodeId: 'n1' }).ok, true, 'old consoles without camMode still validate');
  assert.equal(validateMessage({ t: 'watchset', cam: true, screen: true, fps: 15, quality: 'lan', camMode: 'smooth' }).ok, true);
  assert.equal(validateMessage({ t: 'watchset', cam: true, screen: true, fps: 15, quality: 'lan' }).ok, true);
});
