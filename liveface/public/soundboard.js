// Soundboard: 8 synthesised stage effects mixed into the call output, plus FX settings normaliser.
import { noiseSamples } from './ambience.js';

export const FX_DEFAULTS = { volume: 0.85, ptt: false, duck: true, duckDepth: 0.55 };

export function normalizeFx(input) {
  const out = { ...FX_DEFAULTS };
  if (!input || typeof input !== 'object') return out;
  const v = Number(input.volume);
  if (Number.isFinite(v)) out.volume = Math.max(0, Math.min(1, Math.round(v * 100) / 100));
  if (typeof input.ptt === 'boolean') out.ptt = input.ptt;
  if (typeof input.duck === 'boolean') out.duck = input.duck;
  const d = Number(input.duckDepth);
  if (Number.isFinite(d)) out.duckDepth = Math.max(0.2, Math.min(0.95, Math.round(d * 100) / 100));
  return out;
}

export const SOUNDBOARD = [
  { id: 'applause', name: 'Applause', hint: 'clapping crowd' },
  { id: 'rimshot', name: 'Rimshot', hint: 'ba-dum-tss' },
  { id: 'airhorn', name: 'Air horn', hint: 'loud blast' },
  { id: 'ding', name: 'Ding', hint: 'bright chime' },
  { id: 'whoosh', name: 'Whoosh', hint: 'fast swoosh' },
  { id: 'drumroll', name: 'Drum roll', hint: 'snare roll' },
  { id: 'trombone', name: 'Sad trombone', hint: 'wah, wah' },
  { id: 'cheer', name: 'Crowd cheer', hint: 'room cheer' },
];

export function soundboardIds() {
  return SOUNDBOARD.map((s) => s.id);
}

export function createSoundboard(ctx, { volume = FX_DEFAULTS.volume } = {}) {
  const out = ctx.createGain();
  out.gain.value = Math.max(0, Math.min(1, Number(volume) || 0));
  let vol = out.gain.value;
  const timers = new Set();

  function later(fn, ms) {
    const id = setTimeout(() => { timers.delete(id); try { fn(); } catch { /* ignore */ } }, ms);
    if (id && typeof id.unref === 'function') id.unref();
    timers.add(id);
    return id;
  }

  function noiseBurst(t0, dur, freq, type, gain, q = 0.8, slideTo = 0) {
    const sr = ctx.sampleRate, len = Math.max(64, Math.floor(sr * Math.min(dur, 1.5)));
    const buf = ctx.createBuffer(1, len, sr);
    buf.getChannelData(0).set(noiseSamples('white', len, Math.floor(freq + dur * 100)));
    const src = ctx.createBufferSource(); src.buffer = buf;
    const f = ctx.createBiquadFilter(); f.type = type; f.frequency.setValueAtTime(freq, t0); f.Q.value = q;
    if (slideTo) f.frequency.exponentialRampToValueAtTime(Math.max(80, slideTo), t0 + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.001, gain), t0 + Math.min(0.02, dur * 0.25));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(f); f.connect(g); g.connect(out);
    src.start(t0); src.stop(t0 + dur + 0.02);
    later(() => { try { f.disconnect(); g.disconnect(); } catch { /* ignore */ } }, (t0 - ctx.currentTime + dur + 0.1) * 1000);
  }

  function tone(t0, dur, hz, type, gain, { slideTo = 0, vibrato = 0 } = {}) {
    const o = ctx.createOscillator(); o.type = type;
    o.frequency.setValueAtTime(hz, t0);
    if (slideTo) o.frequency.exponentialRampToValueAtTime(Math.max(30, slideTo), t0 + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.001, gain), t0 + Math.min(0.025, dur * 0.2));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    if (vibrato) {
      const lfo = ctx.createOscillator(); lfo.frequency.value = 6.5;
      const lg = ctx.createGain(); lg.gain.value = vibrato;
      lfo.connect(lg); lg.connect(o.frequency);
      lfo.start(t0); lfo.stop(t0 + dur + 0.02);
    }
    o.connect(g); g.connect(out);
    o.start(t0); o.stop(t0 + dur + 0.02);
    later(() => { try { g.disconnect(); } catch { /* ignore */ } }, (t0 - ctx.currentTime + dur + 0.1) * 1000);
  }

  const builders = {
    applause(t0) {
      for (let i = 0; i < 46; i++) {
        const at = t0 + (i / 46) * 2.2 + (i % 5) * 0.01;
        noiseBurst(at, 0.05 + (i % 3) * 0.01, 900 + (i % 7) * 240, 'bandpass', 0.16 + (i % 4) * 0.02, 1.4);
      }
    },
    rimshot(t0) {
      noiseBurst(t0, 0.07, 1800, 'bandpass', 0.4, 1.1);
      noiseBurst(t0 + 0.14, 0.09, 1400, 'bandpass', 0.45, 1.1);
      tone(t0 + 0.3, 0.9, 5200, 'triangle', 0.16, { slideTo: 3800 });
      noiseBurst(t0 + 0.3, 0.5, 6200, 'highpass', 0.2, 0.6);
    },
    airhorn(t0) {
      for (const [hz, g] of [[392, 0.16], [415, 0.12], [494, 0.12]]) {
        tone(t0, 1.15, hz, 'sawtooth', g, { slideTo: hz * 0.985 });
      }
      tone(t0 + 0.1, 1.05, 784, 'square', 0.05);
    },
    ding(t0) {
      tone(t0, 0.9, 880, 'sine', 0.3);
      tone(t0, 0.75, 1760, 'sine', 0.14);
      tone(t0 + 0.02, 0.5, 2637, 'sine', 0.06);
    },
    whoosh(t0) {
      noiseBurst(t0, 0.65, 320, 'bandpass', 0.45, 0.7, 3600);
      noiseBurst(t0 + 0.1, 0.45, 900, 'highpass', 0.12, 0.5);
    },
    drumroll(t0) {
      for (let i = 0; i < 42; i++) {
        const p = i / 42;
        noiseBurst(t0 + p * 1.7, 0.045, 1100 + p * 900, 'bandpass', 0.13 + p * 0.22, 1.2);
      }
      noiseBurst(t0 + 1.78, 0.2, 900, 'bandpass', 0.42, 1.0);
    },
    trombone(t0) {
      const notes = [[233.1, 0], [220, 0.42], [207.7, 0.84], [196, 1.26]];
      for (const [hz, at] of notes) {
        tone(t0 + at, at > 1 ? 0.95 : 0.36, hz, 'sawtooth', 0.22, { vibrato: at > 1 ? 7 : 3 });
        tone(t0 + at, at > 1 ? 0.95 : 0.36, hz / 2, 'triangle', 0.09);
      }
    },
    cheer(t0) {
      noiseBurst(t0, 1.9, 700, 'bandpass', 0.28, 0.6, 1500);
      noiseBurst(t0 + 0.15, 1.4, 1600, 'highpass', 0.12, 0.5);
      for (let i = 0; i < 14; i++) noiseBurst(t0 + 0.1 + i * 0.09, 0.05, 1200 + (i % 4) * 400, 'bandpass', 0.12, 1.3);
      tone(t0 + 0.2, 1.1, 659, 'sine', 0.05, { slideTo: 880 });
    },
  };

  return {
    out,
    connect(dest) { try { out.disconnect(); } catch { /* ignore */ } out.connect(dest); },
    setVolume(v) { vol = Math.max(0, Math.min(1, Number(v) || 0)); out.gain.value = vol; },
    get volume() { return vol; },
    has(id) { return typeof builders[id] === 'function'; },
    play(id) {
      const fn = builders[id];
      if (!fn) return false;
      fn(ctx.currentTime + 0.01);
      return true;
    },
    dispose() {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      try { out.disconnect(); } catch { /* ignore */ }
    },
  };
}

// How much ambience should duck for a speaking state (1 = full volume, duckDepth = max cut).
export function duckLevel(speaking, enabled, depth) {
  if (!enabled) return 1;
  if (!speaking) return 1;
  const d = Math.max(0, Math.min(0.95, Number(depth) || 0));
  return Math.max(0.05, 1 - d);
}
