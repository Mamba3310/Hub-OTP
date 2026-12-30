// Ambience library: switchable background soundscapes, synthesised locally with Web Audio.
// Pure metadata + specs (shared by browser and node tests) plus a small engine.

export const AMBIENCE_DEFAULTS = { enabled: false, sound: 'cafe', volume: 0.35 };

export const AMBIENCE = [
  { id: 'cafe', name: 'Coffee shop', group: 'public', hint: 'low chatter, cups, steam' },
  { id: 'restaurant', name: 'Restaurant', group: 'public', hint: 'dinner murmur and glasses' },
  { id: 'office', name: 'Office hum', group: 'office', hint: 'HVAC drone and soft keys' },
  { id: 'keyboard', name: 'Typing room', group: 'office', hint: 'quiet room, steady keys' },
  { id: 'lobby', name: 'Hotel lobby', group: 'indoor', hint: 'murmur, warm piano notes' },
  { id: 'city', name: 'City street', group: 'public', hint: 'traffic wash, distant horns' },
  { id: 'subway', name: 'Subway', group: 'public', hint: 'rail rumble and clacks' },
  { id: 'airport', name: 'Airport gate', group: 'public', hint: 'crowd wash and chimes' },
  { id: 'rain', name: 'Rain on window', group: 'indoor', hint: 'steady rain and drips' },
  { id: 'fireplace', name: 'Fireplace', group: 'indoor', hint: 'low fire and crackles' },
  { id: 'park', name: 'Park birds', group: 'public', hint: 'breeze and birdsong' },
  { id: 'airplane', name: 'Airplane cabin', group: 'public', hint: 'cabin rumble and hiss' },
];

export const AMBIENCE_GROUPS = [
  { id: 'all', name: 'All' },
  { id: 'public', name: 'Public' },
  { id: 'office', name: 'Office' },
  { id: 'indoor', name: 'Indoor' },
];

export function ambienceLabel(id) {
  const a = AMBIENCE.find((x) => x.id === id);
  return a ? a.name : 'Off';
}

export function normalizeAmbience(input) {
  const out = { ...AMBIENCE_DEFAULTS };
  if (!input || typeof input !== 'object') return out;
  if (typeof input.enabled === 'boolean') out.enabled = input.enabled;
  if (typeof input.sound === 'string' && AMBIENCE.some((a) => a.id === input.sound)) out.sound = input.sound;
  const v = Number(input.volume);
  if (Number.isFinite(v)) out.volume = Math.max(0, Math.min(1, v));
  return out;
}

export function ambienceInGroup(group) {
  if (!group || group === 'all') return AMBIENCE.slice();
  return AMBIENCE.filter((a) => a.group === group);
}

// Layer specs: noise beds (looped filtered noise with optional slow LFO), tones (fixed oscillators), events (random blips).
export const SOUND_SPECS = {
  cafe: {
    noise: [
      { color: 'pink', type: 'bandpass', freq: 520, q: 0.6, gain: 0.55, lfo: { hz: 0.13, depth: 140 } },
      { color: 'white', type: 'highpass', freq: 3800, q: 0.5, gain: 0.05 },
    ],
    tones: [{ hz: 110, type: 'sine', gain: 0.04 }],
    events: { kind: 'clink', every: [900, 2600], gain: 0.12, hz: [1700, 2900], dur: 0.09 },
  },
  restaurant: {
    noise: [
      { color: 'pink', type: 'bandpass', freq: 380, q: 0.7, gain: 0.6, lfo: { hz: 0.09, depth: 110 } },
      { color: 'brown', type: 'lowpass', freq: 220, q: 0.5, gain: 0.35 },
    ],
    tones: [{ hz: 92, type: 'sine', gain: 0.03 }],
    events: { kind: 'clink', every: [1200, 3400], gain: 0.11, hz: [1400, 2600], dur: 0.1 },
  },
  office: {
    noise: [
      { color: 'brown', type: 'lowpass', freq: 340, q: 0.4, gain: 0.5 },
      { color: 'pink', type: 'bandpass', freq: 1200, q: 0.5, gain: 0.12, lfo: { hz: 0.07, depth: 200 } },
    ],
    tones: [{ hz: 120, type: 'sine', gain: 0.05 }, { hz: 60, type: 'sine', gain: 0.04 }],
    events: { kind: 'click', every: [140, 420], gain: 0.07, hz: [900, 1800], dur: 0.025 },
  },
  keyboard: {
    noise: [
      { color: 'pink', type: 'lowpass', freq: 900, q: 0.5, gain: 0.16 },
    ],
    tones: [{ hz: 100, type: 'sine', gain: 0.025 }],
    events: { kind: 'click', every: [70, 190], gain: 0.14, hz: [1200, 2400], dur: 0.022 },
  },
  lobby: {
    noise: [
      { color: 'pink', type: 'bandpass', freq: 600, q: 0.5, gain: 0.34, lfo: { hz: 0.05, depth: 80 } },
    ],
    tones: [{ hz: 196, type: 'sine', gain: 0.03 }, { hz: 293.7, type: 'sine', gain: 0.02 }],
    events: { kind: 'chime', every: [2600, 6200], gain: 0.1, hz: [392, 587], dur: 0.7 },
  },
  city: {
    noise: [
      { color: 'brown', type: 'lowpass', freq: 520, q: 0.4, gain: 0.6, lfo: { hz: 0.16, depth: 160 } },
      { color: 'white', type: 'bandpass', freq: 2200, q: 0.4, gain: 0.08 },
    ],
    tones: [{ hz: 74, type: 'sine', gain: 0.04 }],
    events: { kind: 'horn', every: [3500, 9000], gain: 0.1, hz: [310, 420], dur: 0.32 },
  },
  subway: {
    noise: [
      { color: 'brown', type: 'lowpass', freq: 190, q: 0.6, gain: 0.7, lfo: { hz: 0.22, depth: 60 } },
      { color: 'white', type: 'bandpass', freq: 1400, q: 0.8, gain: 0.06 },
    ],
    tones: [{ hz: 55, type: 'sawtooth', gain: 0.035 }],
    events: { kind: 'clack', every: [260, 520], gain: 0.16, hz: [180, 420], dur: 0.07 },
  },
  airport: {
    noise: [
      { color: 'pink', type: 'bandpass', freq: 480, q: 0.45, gain: 0.5, lfo: { hz: 0.11, depth: 120 } },
      { color: 'brown', type: 'lowpass', freq: 260, q: 0.4, gain: 0.35 },
    ],
    tones: [{ hz: 130, type: 'sine', gain: 0.03 }],
    events: { kind: 'chime', every: [4500, 9500], gain: 0.13, hz: [659, 880], dur: 0.9 },
  },
  rain: {
    noise: [
      { color: 'white', type: 'bandpass', freq: 1800, q: 0.4, gain: 0.42, lfo: { hz: 0.08, depth: 260 } },
      { color: 'pink', type: 'lowpass', freq: 700, q: 0.4, gain: 0.24 },
    ],
    tones: [],
    events: { kind: 'clink', every: [420, 1400], gain: 0.09, hz: [900, 2200], dur: 0.05 },
  },
  fireplace: {
    noise: [
      { color: 'brown', type: 'lowpass', freq: 280, q: 0.5, gain: 0.48, lfo: { hz: 0.42, depth: 70 } },
      { color: 'pink', type: 'bandpass', freq: 900, q: 0.6, gain: 0.1 },
    ],
    tones: [],
    events: { kind: 'crackle', every: [90, 520], gain: 0.16, hz: [1200, 4200], dur: 0.035 },
  },
  park: {
    noise: [
      { color: 'pink', type: 'bandpass', freq: 900, q: 0.4, gain: 0.3, lfo: { hz: 0.12, depth: 260 } },
      { color: 'white', type: 'highpass', freq: 5000, q: 0.5, gain: 0.05 },
    ],
    tones: [],
    events: { kind: 'chirp', every: [1100, 3600], gain: 0.1, hz: [2200, 3800], dur: 0.14 },
  },
  airplane: {
    noise: [
      { color: 'brown', type: 'lowpass', freq: 230, q: 0.5, gain: 0.66 },
      { color: 'white', type: 'highpass', freq: 5200, q: 0.4, gain: 0.07 },
    ],
    tones: [{ hz: 87, type: 'sine', gain: 0.05 }, { hz: 174, type: 'sine', gain: 0.02 }],
    events: { kind: 'click', every: [1400, 3600], gain: 0.05, hz: [700, 1200], dur: 0.03 },
  },
};

export function ambienceSpec(id) {
  return AMBIENCE.some((a) => a.id === id) ? SOUND_SPECS[id] : null;
}

// Deterministic noise sample buffer (seeded) for looped beds.
export function noiseSamples(color, length, seed = 1) {
  const out = new Float32Array(Math.max(0, length | 0));
  let s = (Math.abs(seed) % 2147483646) + 1;
  const rnd = () => { s = (s * 16807) % 2147483647; return (s / 2147483647) * 2 - 1; };
  let b0 = 0, b1 = 0, b2 = 0, last = 0;
  for (let i = 0; i < out.length; i++) {
    const w = rnd();
    if (color === 'brown') { last = (last + 0.02 * w) / 1.02; out[i] = last * 3.5; }
    else if (color === 'pink') { b0 = 0.99765 * b0 + w * 0.099046; b1 = 0.963 * b1 + w * 0.2965164; b2 = 0.57 * b2 + w * 1.0526913; out[i] = (b0 + b1 + b2 + w * 0.1848) * 0.22; }
    else out[i] = w * 0.6;
  }
  return out;
}

// Browser engine: one active sound at a time on a shared output gain, so switching is instant.
export function createAmbienceEngine(ctx) {
  const out = ctx.createGain();
  out.gain.value = 0;
  let active = null, current = null, enabled = false, volume = AMBIENCE_DEFAULTS.volume, offTimer = 0, duck = 1;

  function teardown() {
    if (!active) return;
    for (const t of active.timers) clearTimeout(t);
    for (const n of active.nodes) { try { n.stop(); } catch { /* already stopped */ } try { n.disconnect(); } catch { /* ignore */ } }
    active = null;
  }

  function buildNoise(layer, dest, seed) {
    const sr = ctx.sampleRate, len = Math.floor(sr * 2);
    const buf = ctx.createBuffer(1, len, sr);
    buf.getChannelData(0).set(noiseSamples(layer.color, len, seed));
    const src = ctx.createBufferSource(); src.buffer = buf; src.loop = true;
    const filter = ctx.createBiquadFilter(); filter.type = layer.type; filter.frequency.value = layer.freq; filter.Q.value = layer.q;
    const g = ctx.createGain(); g.gain.value = layer.gain;
    src.connect(filter); filter.connect(g); g.connect(dest);
    const nodes = [src, filter, g];
    let lfo = null;
    if (layer.lfo) {
      lfo = ctx.createOscillator(); lfo.frequency.value = layer.lfo.hz;
      const lg = ctx.createGain(); lg.gain.value = layer.lfo.depth;
      lfo.connect(lg); lg.connect(filter.frequency);
      nodes.push(lfo, lg);
    }
    src.start(); if (lfo) lfo.start();
    return nodes;
  }

  function fireEvent(ev) {
    const kind = ev.kind, now = ctx.currentTime;
    const hz = ev.hz[0] + Math.random() * (ev.hz[1] - ev.hz[0]);
    const dur = ev.dur;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(Math.max(0.001, ev.gain), now + Math.min(0.015, dur * 0.3));
    g.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    g.connect(out);
    let src;
    if (kind === 'click' || kind === 'crackle') {
      const len = Math.max(64, Math.floor(ctx.sampleRate * dur));
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      buf.getChannelData(0).set(noiseSamples('white', len, Math.floor(hz)));
      src = ctx.createBufferSource(); src.buffer = buf;
      const f = ctx.createBiquadFilter(); f.type = kind === 'crackle' ? 'bandpass' : 'bandpass'; f.frequency.value = hz; f.Q.value = 1.2;
      src.connect(f); f.connect(g); src.start(now); setTimeout(() => { try { f.disconnect(); g.disconnect(); } catch { /* ignore */ } }, dur * 1000 + 80);
      return;
    }
    src = ctx.createOscillator();
    src.type = kind === 'horn' ? 'sawtooth' : kind === 'chirp' ? 'sine' : kind === 'clack' ? 'triangle' : 'sine';
    src.frequency.setValueAtTime(hz, now);
    if (kind === 'chirp') src.frequency.exponentialRampToValueAtTime(hz * 1.5, now + dur * 0.6);
    if (kind === 'clack') src.frequency.exponentialRampToValueAtTime(hz * 0.5, now + dur);
    if (kind === 'horn') { src.frequency.setValueAtTime(hz * 0.94, now + dur * 0.5); }
    src.connect(g); src.start(now); src.stop(now + dur + 0.02);
    src.onended = () => { try { g.disconnect(); } catch { /* ignore */ } };
  }

  function start(sound) {
    teardown();
    current = sound;
    const spec = SOUND_SPECS[sound];
    if (!spec) return;
    active = { nodes: [], timers: [] };
    let seed = 1;
    for (const layer of spec.noise || []) active.nodes.push(...buildNoise(layer, out, seed++));
    for (const t of spec.tones || []) {
      const o = ctx.createOscillator(); o.type = t.type; o.frequency.value = t.hz;
      const g = ctx.createGain(); g.gain.value = t.gain;
      o.connect(g); g.connect(out); o.start();
      active.nodes.push(o, g);
    }
    if (spec.events) {
      const [lo, hi] = spec.events.every;
      const tick = () => {
        if (!active) return;
        fireEvent(spec.events);
        const id = setTimeout(tick, lo + Math.random() * (hi - lo));
        active.timers.push(id);
      };
      const id = setTimeout(tick, lo + Math.random() * (hi - lo));
      active.timers.push(id);
    }
  }

  function applyGain(ramp = 0.15) {
    const target = enabled ? Math.max(0.0001, volume) * 0.9 * Math.max(0.05, Math.min(1, duck)) : 0.0001;
    if (ctx && ctx.currentTime !== undefined) out.gain.setTargetAtTime(target, ctx.currentTime, ramp / 3);
  }

  return {
    out,
    connect(dest) { try { out.disconnect(); } catch { /* ignore */ } out.connect(dest); },
    setSound(id) {
      if (id === 'off' || !SOUND_SPECS[id]) { teardown(); current = null; return; }
      if (current !== id || !active) start(id);
    },
    setEnabled(on) {
      enabled = !!on;
      clearTimeout(offTimer);
      if (!enabled) { applyGain(0.08); offTimer = setTimeout(() => { if (!enabled) teardown(); }, 180); }
      else { if (current) start(current); applyGain(); }
    },
    setVolume(v) { volume = Math.max(0, Math.min(1, Number(v) || 0)); if (enabled) applyGain(); },
    // Auto-duck multiplier (1 = full level, <1 = quieter while speaking / push-to-talk).
    setDuck(v) { duck = Math.max(0.05, Math.min(1, Number(v) || 0)); if (enabled) applyGain(0.12); },
    get duck() { return duck; },
    get sound() { return current; },
    get enabled() { return enabled; },
    get volume() { return volume; },
    dispose() { teardown(); try { out.disconnect(); } catch { /* ignore */ } },
  };
}
