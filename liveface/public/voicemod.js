// LiveFace voice presets + DSP helpers (pure, shared by browser and node tests).

export const VOICE_DEFAULTS = {
  pitch: 0,      // semitones -12..12
  formant: 1,    // resonance scale 0.7..1.4
  tilt: 0,       // dB low shelf / high shelf warmth -6..6
  presence: 2,   // dB peak around 3.2 kHz -6..9
  robot: 0,      // 0..1 ring-mod/vocoder mix
  robotHz: 85,   // carrier Hz 40..200
  drive: 0,      // 0..1 saturation
  room: 0,       // 0..0.6 reverb wet
  mix: 1,        // 0..1 processed vs dry
  gain: 1,       // 0.2..2 output trim
};

export const VOICE_RANGES = {
  pitch: [-12, 12], formant: [0.7, 1.4], tilt: [-6, 6], presence: [-6, 9],
  robot: [0, 1], robotHz: [40, 200], drive: [0, 1], room: [0, 0.6], mix: [0, 1], gain: [0.2, 2],
};

const v = (id, name, hint, settings, group = 'classic') => ({ id, name, hint, group, settings: { ...VOICE_DEFAULTS, ...settings } });

export const VOICE_GROUPS = [
  { id: 'all', name: 'All' },
  { id: 'classic', name: 'Classic' },
  { id: 'us-f', name: 'US Women' },
  { id: 'us-m', name: 'US Men' },
  { id: 'mine', name: 'Mine' },
];

export const VOICE_PRESETS = [
  v('natural', 'Natural', 'clean studio tone', { presence: 2, tilt: 0.5 }),
  v('smooth', 'Smooth', 'slightly brighter, radio-clean', { pitch: 1, formant: 1.08, presence: 3.5, tilt: 1 }),
  v('feminine', 'Feminine', 'higher register, lighter resonance', { pitch: 4.5, formant: 1.16, presence: 3, tilt: 0.5 }),
  v('brightfem', 'Bright', 'noticeably female, playful', { pitch: 7, formant: 1.22, presence: 4 }),
  v('deep', 'Deep', 'lower register, chesty', { pitch: -4.5, formant: 0.88, tilt: 2.5, presence: 1 }),
  v('baritone', 'Baritone', 'movie-trailer voice', { pitch: -7, formant: 0.82, tilt: 3, drive: 0.12, presence: 1.5 }),
  v('chipmunk', 'Chipmunk', 'cartoon-high', { pitch: 11, formant: 1.35, presence: 2, tilt: -1 }),
  v('monster', 'Monster', 'huge and growly', { pitch: -9, formant: 0.72, tilt: 3.5, drive: 0.35, presence: -1 }),
  v('robot', 'Robot', 'old-school vocoder buzz', { pitch: -1, robot: 0.85, robotHz: 85, drive: 0.2, tilt: 1 }),
  v('announcer', 'Announcer', 'punchy broadcast mic', { pitch: -2, formant: 0.93, tilt: 2, presence: 4.5, drive: 0.15, room: 0.08 }),
  v('airy', 'Airy', 'soft, breathy top end', { pitch: 2, formant: 1.1, presence: 5, tilt: -2 }),
  // ----- American women (10) -----
  v('us-f-valley', 'Valley Girl', 'US · California, bright and bubbly', { pitch: 4.5, formant: 1.18, presence: 5, tilt: 0.5, room: 0.04 }, 'us-f'),
  v('us-f-nyc', 'New York', 'US · metro, quick and sharp', { pitch: 3, formant: 1.11, presence: 4.5, tilt: 1.5, drive: 0.18, room: 0.05 }, 'us-f'),
  v('us-f-south', 'Southern Belle', 'US · Deep South, warm drawl', { pitch: 3.5, formant: 1.07, tilt: 1.5, presence: 2.5, room: 0.14 }, 'us-f'),
  v('us-f-texas', 'Texas Sweetheart', 'US · Texas, bright with twang', { pitch: 2.5, formant: 1.05, tilt: 2, presence: 2.5, drive: 0.12, room: 0.08 }, 'us-f'),
  v('us-f-midwest', 'Midwest Friendly', 'US · Great Lakes, plain and clear', { pitch: 2, formant: 1.06, presence: 2.5, tilt: 0.5, room: 0.06 }, 'us-f'),
  v('us-f-chicago', 'Chicago', 'US · Chicago, flat and direct', { pitch: 1.5, formant: 1.04, presence: 3.5, tilt: 0, drive: 0.12, room: 0.05 }, 'us-f'),
  v('us-f-boston', 'Boston', 'US · New England, clipped vowels', { pitch: 2.2, formant: 1.12, presence: 4.5, tilt: -1, drive: 0.14, room: 0.04 }, 'us-f'),
  v('us-f-cali', 'California Cool', 'US · West Coast, relaxed', { pitch: 1, formant: 1.02, presence: 3, tilt: 0.8, room: 0.12 }, 'us-f'),
  v('us-f-anchor', 'US News Anchor', 'US · broadcast-neutral, crisp', { pitch: 2.8, formant: 1.08, presence: 5, drive: 0.12, room: 0.06 }, 'us-f'),
  v('us-f-soul', 'Detroit Soul', 'US · Motown, rich and smooth', { pitch: 1.2, formant: 1.02, tilt: 1.5, presence: 4, drive: 0.22, room: 0.18 }, 'us-f'),
  // ----- American men (10) -----
  v('us-m-brooklyn', 'Brooklyn', 'US · New York, fast and brassy', { pitch: -2.5, formant: 0.94, tilt: 2, presence: 3.5, drive: 0.22, room: 0.05 }, 'us-m'),
  v('us-m-south', 'Southern Gentleman', 'US · slow Savannah drawl', { pitch: -3.5, formant: 0.9, tilt: 2.5, presence: 2, room: 0.16 }, 'us-m'),
  v('us-m-texas', 'Texas Cowboy', 'US · dry West Texas twang', { pitch: -4.5, formant: 0.86, tilt: 3, drive: 0.18, presence: 2.5, room: 0.1 }, 'us-m'),
  v('us-m-surfer', 'Surfer Dude', 'US · SoCal, laid-back', { pitch: -1.5, formant: 0.97, tilt: 0.5, presence: 3.5, room: 0.08 }, 'us-m'),
  v('us-m-chicago', 'Chicago Guy', 'US · Midwest, big and flat', { pitch: -3, formant: 0.9, tilt: 1.5, presence: 4, drive: 0.16, room: 0.05 }, 'us-m'),
  v('us-m-midwest', 'Midwest Dad', 'US · plain-spoken and steady', { pitch: -2.5, formant: 0.93, tilt: 2, presence: 2.5, room: 0.06 }, 'us-m'),
  v('us-m-boston', 'Boston Guy', 'US · Southie, dropped r', { pitch: -3.2, formant: 0.91, tilt: 1, presence: 4, drive: 0.2, room: 0.04 }, 'us-m'),
  v('us-m-trailer', 'US Trailer Voice', 'US · movie-trailer, epic', { pitch: -6.5, formant: 0.83, tilt: 3.2, presence: 3, drive: 0.2, room: 0.14 }, 'us-m'),
  v('us-m-radio', 'US Radio Host', 'US · FM drive-time, punchy', { pitch: -2.8, formant: 0.9, tilt: 1.5, presence: 5, drive: 0.18, room: 0.06 }, 'us-m'),
  v('us-m-gravel', 'Gravel Rock DJ', 'US · FM rock, rough edges', { pitch: -5, formant: 0.85, tilt: 3, presence: 4, drive: 0.35, room: 0.08 }, 'us-m'),
];

export const clampNum = (x, lo, hi) => (Number.isFinite(+x) ? Math.min(hi, Math.max(lo, +x)) : lo);

export function semitonesToRatio(st) { return Math.pow(2, st / 12); }

export function normalizeVoice(input = {}) {
  const out = { ...VOICE_DEFAULTS };
  for (const k of Object.keys(VOICE_DEFAULTS)) {
    if (input[k] === undefined) continue;
    const n = Number(input[k]);
    if (!Number.isFinite(n)) continue;
    const [lo, hi] = VOICE_RANGES[k];
    out[k] = clampNum(n, lo, hi);
  }
  return out;
}

export function sanitizePreset(p) {
  if (!p || typeof p !== 'object') return null;
  const name = String(p.name || '').trim().slice(0, 32);
  if (!name) return null;
  return {
    id: String(p.id || 'custom-' + name.toLowerCase().replace(/[^a-z0-9]+/g, '-')).slice(0, 48),
    name,
    hint: String(p.hint || 'custom voice').slice(0, 60),
    custom: true,
    settings: normalizeVoice(p.settings || {}),
  };
}

// Web Audio biquad chain description for the formant / tone section.
export function chainSpecs(settings, sampleRate = 48000) {
  const s = normalizeVoice(settings);
  const nyq = sampleRate * 0.45;
  const f = (hz) => clampNum(hz, 40, nyq);
  return [
    { type: 'highpass', frequency: f(85), Q: 0.7, gain: 0 },
    { type: 'lowshelf', frequency: f(190), Q: 0.7, gain: s.tilt },
    { type: 'peaking', frequency: f(560 * s.formant), Q: 1.1, gain: (s.formant - 1) * 16 },
    { type: 'peaking', frequency: f(1500 * s.formant), Q: 1.8, gain: (s.formant - 1) * 14 + 1.5 },
    { type: 'peaking', frequency: f(2650 * s.formant), Q: 2.2, gain: (s.formant - 1) * 10 },
    { type: 'peaking', frequency: f(3200), Q: 1.2, gain: s.presence },
    { type: 'highshelf', frequency: f(6000), Q: 0.7, gain: -s.tilt * 0.6 },
  ];
}

// Params pushed into the AudioWorklet (pitch shifter + robot + drive + mix).
export function workletParams(settings) {
  const s = normalizeVoice(settings);
  return { pitch: s.pitch, robot: s.robot, robotHz: s.robotHz, drive: s.drive, mix: s.mix, gain: s.gain, room: s.room };
}

// Autocorrelation pitch estimate over a mono float buffer. Returns Hz, or 0 when unvoiced.
export function estimateF0(samples, sampleRate) {
  const sr = +sampleRate;
  if (!samples || !sr || samples.length < 512) return 0;
  const minLag = Math.floor(sr / 450), maxLag = Math.min(Math.floor(sr / 65), samples.length - 1);
  if (maxLag <= minLag + 2) return 0;
  const win = Math.min(2048, samples.length);
  const hop = Math.max(256, Math.floor(win / 2));
  const found = [];
  for (let start = 0; start + win <= samples.length; start += hop) {
    let energy = 0;
    for (let i = 0; i < win; i++) { const x = samples[start + i]; energy += x * x; }
    if (energy / win < 1e-4) continue;
    let bestLag = 0, best = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let sum = 0, e1 = 0, e2 = 0;
      for (let i = 0; i + lag < win; i++) {
        const a = samples[start + i], b = samples[start + i + lag];
        sum += a * b; e1 += a * a; e2 += b * b;
      }
      const r = sum / (Math.sqrt(e1 * e2) || 1);
      if (r > best) { best = r; bestLag = lag; }
    }
    if (bestLag && best > 0.5) {
      // Parabolic refinement around the peak lag.
      let refined = bestLag;
      if (bestLag > minLag && bestLag < maxLag) {
        const ac = (lag) => {
          let sum = 0, e1 = 0, e2 = 0;
          for (let i = 0; i + lag < win; i++) {
            const a = samples[start + i], b = samples[start + i + lag];
            sum += a * b; e1 += a * a; e2 += b * b;
          }
          return sum / (Math.sqrt(e1 * e2) || 1);
        };
        const y0 = ac(bestLag - 1), y1 = best, y2 = ac(bestLag + 1);
        const denom = y0 - 2 * y1 + y2;
        if (Math.abs(denom) > 1e-9) refined = bestLag + 0.5 * (y0 - y2) / denom;
      }
      found.push(sr / refined);
    }
  }
  if (!found.length) return 0;
  found.sort((a, b) => a - b);
  return Math.round(found[Math.floor(found.length / 2)] * 10) / 10;
}

// Cheap brightness proxy: zero-crossing rate (0..1).
export function estimateBrightness(samples) {
  if (!samples || samples.length < 2) return 0;
  let zc = 0;
  for (let i = 1; i < samples.length; i++) if ((samples[i - 1] < 0) !== (samples[i] < 0)) zc++;
  return zc / (samples.length - 1);
}

// Turn measured sample voice stats into a starting preset ("add voice from sample").
export function sampleToVoice({ f0 = 0, zcr = 0, name = 'My voice' } = {}) {
  const ref = 145; // neutral speaking pitch used as the reference register
  let pitch = 0, formant = 1, tilt = 0, presence = 2;
  if (f0 > 40) {
    pitch = clampNum(Math.round(Math.log2(f0 / ref) * 12 * 2) / 2, -8, 10);
    formant = clampNum(Math.pow(f0 / ref, 0.42), 0.82, 1.28);
  }
  tilt = clampNum((0.2 - zcr) * 30, -4, 4);
  presence = clampNum(2 + (zcr - 0.1) * 30, -2, 7);
  const settings = normalizeVoice({ ...VOICE_DEFAULTS, pitch, formant, tilt, presence, drive: 0.1, room: 0.04, mix: 1, gain: 1 });
  return sanitizePreset({ name, hint: 'from sample' + (f0 > 40 ? ' · ' + Math.round(f0) + ' Hz' : ''), settings });
}

export function allVoices(custom = []) {
  const out = VOICE_PRESETS.slice();
  for (const c of custom) { const s = sanitizePreset(c); if (s) out.push(s); }
  return out;
}

export function voicesInGroup(custom = [], group = 'all') {
  const all = allVoices(custom);
  if (!group || group === 'all') return all;
  if (group === 'mine') return all.filter((x) => x.custom);
  return all.filter((x) => !x.custom && x.group === group);
}
