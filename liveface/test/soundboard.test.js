import test from 'node:test';
import assert from 'node:assert/strict';
import { SOUNDBOARD, FX_DEFAULTS, normalizeFx, createSoundboard, duckLevel, soundboardIds } from '../public/soundboard.js';

function fakeCtx() {
  const nodes = [];
  const param = (v = 0) => ({ value: v, setValueAtTime(x) { this.value = x; }, setTargetAtTime(x) { this.value = x; }, exponentialRampToValueAtTime(x) { this.value = x; } });
  const node = (extra = {}) => {
    const n = { connections: [], disconnected: 0, started: 0, stopped: 0, ...extra,
      connect(d) { this.connections.push(d); }, disconnect() { this.disconnected++; },
      start() { this.started++; }, stop() { this.stopped++; } };
    nodes.push(n); return n;
  };
  const ctx = {
    sampleRate: 8000, currentTime: 1, nodes,
    destination: node(),
    createGain() { return node({ gain: param(1) }); },
    createOscillator() { return node({ type: 'sine', frequency: param(440) }); },
    createBiquadFilter() { return node({ type: 'lowpass', frequency: param(1000), Q: param(1) }); },
    createBuffer(ch, len) { const data = new Float32Array(len); return { getChannelData: () => data }; },
    createBufferSource() { return node({ buffer: null, loop: false }); },
  };
  return ctx;
}

test('soundboard lists 8 unique synthesised pads with hints and hotkey order', () => {
  assert.equal(SOUNDBOARD.length, 8);
  assert.equal(new Set(soundboardIds()).size, 8);
  for (const s of SOUNDBOARD) {
    assert.ok(s.id && s.name && s.hint);
    assert.ok(s.hint.length > 4, s.id + ' hint');
  }
});

test('normalizeFx clamps volume, duck depth and fills defaults', () => {
  assert.deepEqual(normalizeFx(null), FX_DEFAULTS);
  assert.deepEqual(normalizeFx({ volume: 5, ptt: true, duck: false, duckDepth: 9 }), { volume: 1, ptt: true, duck: false, duckDepth: 0.95 });
  assert.deepEqual(normalizeFx({ volume: -1, duckDepth: 0.1 }), { volume: 0, ptt: false, duck: true, duckDepth: 0.2 });
  assert.equal(normalizeFx({ volume: 'abc' }).volume, FX_DEFAULTS.volume);
});

test('duckLevel drops ambience only when enabled and speaking', () => {
  assert.equal(duckLevel(false, true, 0.6), 1);
  assert.equal(duckLevel(true, false, 0.6), 1);
  assert.equal(duckLevel(true, true, 0.6), 0.4);
  assert.equal(duckLevel(true, true, 0), 1);
  assert.ok(duckLevel(true, true, 5) >= 0.05, 'never fully mutes past 95%');
});

test('engine plays every pad, mixes into its output, respects volume and rejects unknown ids', () => {
  const ctx = fakeCtx();
  const eng = createSoundboard(ctx, { volume: 0.7 });
  eng.connect(ctx.destination);
  assert.equal(eng.out.gain.value, 0.7);
  assert.equal(eng.volume, 0.7);
  assert.equal(eng.has('applause'), true);
  assert.equal(eng.has('nope'), false);
  assert.equal(eng.play('nope'), false);
  for (const id of soundboardIds()) {
    const before = ctx.nodes.length;
    assert.equal(eng.play(id), true, id + ' plays');
    assert.ok(ctx.nodes.length > before, id + ' creates audio nodes');
  }
  assert.ok(ctx.nodes.some((n) => n.started > 0), 'sources were started');
  assert.ok(ctx.nodes.some((n) => n.connections.includes(eng.out)), 'nodes connect to the soundboard bus');
  eng.setVolume(2);
  assert.equal(eng.volume, 1);
  eng.setVolume(-3);
  assert.equal(eng.volume, 0);
  eng.dispose();
});
