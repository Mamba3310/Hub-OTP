import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AMBIENCE, AMBIENCE_DEFAULTS, AMBIENCE_GROUPS, SOUND_SPECS, ambienceLabel, normalizeAmbience,
  ambienceInGroup, ambienceSpec, noiseSamples, createAmbienceEngine,
} from '../public/ambience.js';

test('ambience library lists 12 switchable sounds in public, office and indoor groups', () => {
  assert.equal(AMBIENCE.length, 12);
  assert.equal(new Set(AMBIENCE.map((a) => a.id)).size, 12);
  assert.equal(new Set(AMBIENCE.map((a) => a.name)).size, 12);
  for (const a of AMBIENCE) {
    assert.ok(['public', 'office', 'indoor'].includes(a.group), a.id + ' group');
    assert.ok(a.hint && a.hint.length > 4, a.id + ' hint');
    assert.ok(SOUND_SPECS[a.id], a.id + ' has a synth spec');
  }
  assert.equal(Object.keys(SOUND_SPECS).length, 12);
  assert.equal(ambienceInGroup('all').length, 12);
  assert.equal(ambienceInGroup('public').length, 7);
  assert.equal(ambienceInGroup('office').length, 2);
  assert.equal(ambienceInGroup('indoor').length, 3);
  assert.ok(AMBIENCE_GROUPS.some((g) => g.id === 'all'));
});

test('normalizeAmbience accepts saved settings and clamps garbage', () => {
  assert.deepEqual(normalizeAmbience(null), AMBIENCE_DEFAULTS);
  assert.deepEqual(normalizeAmbience({ enabled: true, sound: 'rain', volume: 0.6 }), { enabled: true, sound: 'rain', volume: 0.6 });
  assert.deepEqual(normalizeAmbience({ enabled: 'yes', sound: 'nope', volume: 9 }), { enabled: false, sound: 'cafe', volume: 1 });
  assert.equal(normalizeAmbience({ volume: -4 }).volume, 0);
  assert.equal(normalizeAmbience({ volume: 'x' }).volume, AMBIENCE_DEFAULTS.volume);
  assert.equal(ambienceLabel('subway'), 'Subway');
  assert.equal(ambienceLabel('off'), 'Off');
  assert.equal(ambienceLabel('missing'), 'Off');
  assert.equal(ambienceSpec('rain').noise.length >= 1, true);
  assert.equal(ambienceSpec('nope'), null);
});

test('every sound spec stays inside safe synth ranges', () => {
  const types = ['lowpass', 'highpass', 'bandpass'];
  const colors = ['white', 'pink', 'brown'];
  const kinds = ['clink', 'click', 'chirp', 'crackle', 'horn', 'chime', 'clack'];
  for (const [id, spec] of Object.entries(SOUND_SPECS)) {
    assert.ok((spec.noise || []).length + (spec.tones || []).length > 0, id + ' has a source');
    for (const n of spec.noise || []) {
      assert.ok(colors.includes(n.color), id + ' color');
      assert.ok(types.includes(n.type), id + ' filter');
      assert.ok(n.freq >= 100 && n.freq <= 8000, id + ' noise freq ' + n.freq);
      assert.ok(n.q >= 0.1 && n.q <= 3, id + ' Q');
      assert.ok(n.gain > 0 && n.gain <= 1, id + ' gain');
      if (n.lfo) { assert.ok(n.lfo.hz > 0.01 && n.lfo.hz < 2, id + ' lfo hz'); assert.ok(n.lfo.depth > 0 && n.lfo.depth < n.freq, id + ' lfo depth'); }
    }
    for (const t of spec.tones || []) {
      assert.ok(t.hz >= 40 && t.hz <= 600, id + ' tone');
      assert.ok(t.gain > 0 && t.gain <= 0.2, id + ' tone gain');
      assert.ok(['sine', 'triangle', 'sawtooth'].includes(t.type), id + ' tone type');
    }
    if (spec.events) {
      const e = spec.events;
      assert.ok(kinds.includes(e.kind), id + ' event kind');
      assert.ok(e.every[0] > 30 && e.every[0] < e.every[1], id + ' event gap');
      assert.ok(e.gain > 0 && e.gain <= 0.5, id + ' event gain');
      assert.ok(e.hz[0] > 100 && e.hz[0] <= e.hz[1] && e.hz[1] < 8000, id + ' event hz');
      assert.ok(e.dur > 0.01 && e.dur <= 1.5, id + ' event dur');
    }
  }
});

test('noiseSamples are deterministic per seed and differ between colours', () => {
  const a = noiseSamples('pink', 4000, 7), b = noiseSamples('pink', 4000, 7), c = noiseSamples('pink', 4000, 8);
  assert.deepEqual(Array.from(a), Array.from(b));
  assert.notDeepEqual(Array.from(a), Array.from(c));
  for (const color of ['white', 'pink', 'brown']) {
    const s = noiseSamples(color, 8000, 3);
    assert.equal(s.length, 8000);
    let sum = 0, bad = 0;
    for (const x of s) { if (!Number.isFinite(x)) bad++; sum += x * x; }
    assert.equal(bad, 0, color + ' finite');
    assert.ok(Math.sqrt(sum / s.length) > 0.005, color + ' audible rms');
  }
  assert.equal(noiseSamples('white', 0, 1).length, 0);
});

function fakeCtx() {
  const nodes = [], gains = [];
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
    createGain() { const g = node({ gain: param(1) }); gains.push(g); return g; },
    createOscillator() { return node({ type: 'sine', frequency: param(440) }); },
    createBiquadFilter() { return node({ type: 'lowpass', frequency: param(1000), Q: param(1) }); },
    createBuffer(ch, len) { const data = new Float32Array(len); return { getChannelData: () => data }; },
    createBufferSource() { return node({ buffer: null, loop: false }); },
  };
  return ctx;
}

test('engine switches sounds, toggles on and off and follows the volume', async () => {
  const ctx = fakeCtx();
  const eng = createAmbienceEngine(ctx);
  eng.connect(ctx.destination);
  assert.equal(eng.out.gain.value, 0);
  eng.setVolume(0.5);
  eng.setSound('cafe');
  assert.equal(eng.sound, 'cafe');
  eng.setEnabled(true);
  assert.ok(eng.out.gain.value > 0.3 && eng.out.gain.value <= 0.5);
  const sourcesAfterCafe = ctx.nodes.filter((n) => n.buffer).length;
  assert.ok(sourcesAfterCafe >= 2, 'cafe builds its noise beds');
  const cafeNodes = ctx.nodes.slice();
  eng.setSound('rain');
  assert.equal(eng.sound, 'rain');
  assert.ok(cafeNodes.some((n) => n.stopped > 0), 'switching stops the old sound');
  eng.setVolume(0.1);
  assert.ok(eng.out.gain.value <= 0.1);
  eng.setEnabled(false);
  await new Promise((r) => setTimeout(r, 260));
  assert.ok(ctx.nodes.slice(-6).some((n) => n.stopped > 0), 'turn off stops the sound');
  eng.setSound('off');
  assert.equal(eng.sound, null);
  eng.dispose();
});

test('setDuck lowers the ambience gain while enabled and rises back at full duck', async () => {
  const ctx = fakeCtx();
  const eng = createAmbienceEngine(ctx);
  eng.setVolume(0.5);
  eng.setSound('rain');
  eng.setEnabled(true);
  const full = eng.out.gain.value;
  eng.setDuck(0.4);
  assert.equal(eng.duck, 0.4);
  assert.ok(eng.out.gain.value < full * 0.5, 'ducked level is noticeably quieter');
  eng.setDuck(1);
  assert.ok(Math.abs(eng.out.gain.value - full) < 1e-6, 'full level restored');
  eng.setDuck(-4);
  assert.equal(eng.duck, 0.05, 'duck clamps to 5%');
  eng.dispose();
});
