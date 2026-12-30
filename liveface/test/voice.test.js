import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VOICE_DEFAULTS, VOICE_RANGES, VOICE_PRESETS, VOICE_GROUPS, normalizeVoice, sanitizePreset, semitonesToRatio,
  chainSpecs, workletParams, estimateF0, estimateBrightness, sampleToVoice, allVoices, voicesInGroup, clampNum,
} from '../public/voicemod.js';

function sine(freq, sr, seconds, amp = 0.5) {
  const out = new Float32Array(Math.floor(sr * seconds));
  for (let i = 0; i < out.length; i++) out[i] = Math.sin(2 * Math.PI * freq * i / sr) * amp;
  return out;
}

test('every built-in voice preset is unique and stays inside the slider ranges', () => {
  const ids = new Set(), names = new Set();
  for (const p of VOICE_PRESETS) {
    assert.ok(!ids.has(p.id), 'duplicate id ' + p.id);
    assert.ok(!names.has(p.name), 'duplicate name ' + p.name);
    ids.add(p.id); names.add(p.name);
    for (const k of Object.keys(VOICE_DEFAULTS)) {
      assert.equal(typeof p.settings[k], 'number', p.id + '.' + k);
      const [lo, hi] = VOICE_RANGES[k];
      assert.ok(p.settings[k] >= lo && p.settings[k] <= hi, p.id + '.' + k + ' out of range');
    }
  }
  assert.ok(VOICE_PRESETS.length >= 8);
  assert.ok(ids.has('robot') && ids.has('deep') && ids.has('feminine'));
});

test('normalizeVoice clamps garbage and fills missing keys', () => {
  const v = normalizeVoice({ pitch: 999, formant: 'x', robot: -2, gain: 0 });
  assert.equal(v.pitch, 12);
  assert.equal(v.formant, 1);
  assert.equal(v.robot, 0);
  assert.equal(v.gain, 0.2);
  assert.equal(v.mix, VOICE_DEFAULTS.mix);
});

test('semitonesToRatio matches octave and fifth ratios', () => {
  assert.equal(semitonesToRatio(0), 1);
  assert.ok(Math.abs(semitonesToRatio(12) - 2) < 1e-12);
  assert.ok(Math.abs(semitonesToRatio(-12) - 0.5) < 1e-12);
  assert.ok(Math.abs(semitonesToRatio(7) - 1.498307) < 1e-5);
});

test('chainSpecs builds a sane biquad chain and shifts formants with the formant slider', () => {
  const base = chainSpecs(normalizeVoice({}), 48000);
  const top = chainSpecs(normalizeVoice({ formant: 1.3 }), 48000);
  assert.equal(base.length, 7);
  assert.equal(base[0].type, 'highpass');
  assert.equal(base[base.length - 1].type, 'highshelf');
  for (const s of base.concat(top)) {
    assert.ok(s.frequency > 20 && s.frequency < 22000, 'freq ' + s.frequency);
    assert.ok(Number.isFinite(s.Q) && Number.isFinite(s.gain));
  }
  assert.ok(top[2].frequency > base[2].frequency, 'formant peaks move up');
  // 96 kHz sample rate must stay under Nyquist
  for (const s of chainSpecs(normalizeVoice({ formant: 1.4 }), 96000)) assert.ok(s.frequency < 96000 * 0.46);
});

test('workletParams carries pitch, robot, drive, mix and gain', () => {
  const p = workletParams({ pitch: -4, robot: 0.5, robotHz: 110, drive: 0.3, mix: 0.8, gain: 1.2 });
  assert.deepEqual(p, { pitch: -4, robot: 0.5, robotHz: 110, drive: 0.3, mix: 0.8, gain: 1.2, room: 0 });
});

test('estimateF0 reads synthetic sine pitches from 90 to 320 Hz', () => {
  for (const f of [90, 120, 155, 220, 320]) {
    const got = estimateF0(sine(f, 48000, 0.6), 48000);
    assert.ok(Math.abs(got - f) < f * 0.06, f + ' Hz -> ' + got);
  }
});

test('estimateF0 returns 0 for silence and short buffers', () => {
  assert.equal(estimateF0(new Float32Array(48000), 48000), 0);
  assert.equal(estimateF0(new Float32Array(100), 48000), 0);
  assert.equal(estimateF0(null, 48000), 0);
});

test('estimateBrightness separates low and high frequency content', () => {
  const low = estimateBrightness(sine(100, 48000, 0.2));
  const high = estimateBrightness(sine(2000, 48000, 0.2));
  assert.ok(low < 0.02 && high > 0.05, low + ' / ' + high);
});

test('sampleToVoice maps a low voice to negative pitch and a high voice to positive pitch', () => {
  const low = sampleToVoice({ f0: 85, zcr: 0.02, name: 'Deep sample' });
  const high = sampleToVoice({ f0: 260, zcr: 0.14, name: 'High sample' });
  assert.ok(low.settings.pitch < 0, 'low ' + low.settings.pitch);
  assert.ok(high.settings.pitch > 0, 'high ' + high.settings.pitch);
  assert.ok(low.settings.formant < 1 && high.settings.formant > 1);
  assert.ok(high.settings.presence > low.settings.presence);
  assert.equal(low.name, 'Deep sample');
  assert.ok(low.custom);
  const noPitch = sampleToVoice({ f0: 0, zcr: 0.1, name: 'Noise' });
  assert.equal(noPitch.settings.pitch, 0);
});

test('sanitizePreset trims names, rejects empties, and allVoices appends custom voices', () => {
  assert.equal(sanitizePreset({ name: '   ' }), null);
  assert.equal(sanitizePreset(null), null);
  const p = sanitizePreset({ name: '  My radio voice with a very long name beyond thirty two chars  ', settings: { pitch: 99 } });
  assert.ok(p.name.length <= 32);
  assert.equal(p.settings.pitch, 12);
  assert.ok(p.custom);
  const all = allVoices([{ name: 'Zed', settings: { pitch: 2 } }, null]);
  assert.equal(all.length, VOICE_PRESETS.length + 1);
  assert.equal(all[all.length - 1].name, 'Zed');
});

test('clampNum handles non-finite values safely', () => {
  assert.equal(clampNum('nope', -1, 1), -1);
  assert.equal(clampNum(Infinity, -1, 1), -1);
  assert.equal(clampNum(0.5, -1, 1), 0.5);
});

test('American voice packs add 10 women and 10 men with their own groups', () => {
  const women = VOICE_PRESETS.filter((p) => p.group === 'us-f');
  const men = VOICE_PRESETS.filter((p) => p.group === 'us-m');
  assert.equal(women.length, 10);
  assert.equal(men.length, 10);
  assert.equal(VOICE_PRESETS.length, 31, '11 classic + 20 US');
  for (const p of VOICE_PRESETS) assert.ok(VOICE_GROUPS.some((g) => g.id === p.group), p.id + ' has a known group');
  for (const p of women) assert.ok(p.settings.pitch >= 0 && p.settings.formant > 1, p.id + ' reads feminine');
  for (const p of men) assert.ok(p.settings.pitch <= 0 && p.settings.formant < 1, p.id + ' reads masculine');
  for (const p of women.concat(men)) assert.match(p.hint, /^US · /, p.id + ' names its region');
  assert.equal(voicesInGroup([], 'us-f').length, 10);
  assert.equal(voicesInGroup([], 'us-m').length, 10);
  assert.equal(voicesInGroup([], 'classic').length, 11);
  assert.equal(voicesInGroup([], 'all').length, 31);
  assert.equal(voicesInGroup([], 'mine').length, 0);
  const custom = [{ id: 'c1', name: 'Mine', settings: { pitch: 3 } }];
  assert.equal(voicesInGroup(custom, 'mine').length, 1);
  assert.equal(voicesInGroup(custom, 'all').length, 32);
  assert.equal(voicesInGroup(custom, 'us-f').some((v) => v.custom), false);
});
