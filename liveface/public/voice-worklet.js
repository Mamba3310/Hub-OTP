// LiveFace AudioWorklet: dual-grain overlap-add pitch shifter + robot carrier + drive + mix.
// Registered as 'voice-fx'. Settings arrive over the port with workletParams().

class VoiceFx extends AudioWorkletProcessor {
  constructor() {
    super();
    this.sr = sampleRate;
    this.p = { pitch: 0, robot: 0, robotHz: 85, drive: 0, mix: 1, gain: 1, room: 0 };
    this.N = Math.ceil(this.sr * 2.2);
    this.buf = new Float32Array(this.N);
    this.w = 0;
    this.G = Math.round(this.sr * 0.055); // grain length ~55 ms
    this.phase = 0;
    this.carrier = 0;
    this.env = 0;
    this.envK = 1 - Math.exp(-1 / (this.sr * 0.008));
    this.port.onmessage = (e) => {
      const d = e.data || {};
      for (const k of Object.keys(this.p)) if (Number.isFinite(+d[k])) this.p[k] = +d[k];
    };
  }

  read(idx) {
    const N = this.N;
    let i = idx % N; if (i < 0) i += N;
    const i0 = Math.floor(i), f = i - i0;
    const a = this.buf[i0], b = this.buf[(i0 + 1) % N];
    return a + (b - a) * f;
  }

  process(inputs, outputs) {
    const inp = inputs[0] && inputs[0][0];
    const out = outputs[0] && outputs[0][0];
    if (!out) return true;
    if (!inp) { out.fill(0); return true; }
    const N = this.N, buf = this.buf, G = this.G;
    const ratio = Math.pow(2, this.p.pitch / 12);
    const delay = Math.ceil(G * Math.max(ratio, 1)) + 8;
    const twoPi = Math.PI * 2;
    const robot = Math.min(1, Math.max(0, this.p.robot));
    const robotPhaseInc = twoPi * this.p.robotHz / this.sr;
    const drive = Math.min(1, Math.max(0, this.p.drive));
    const mix = Math.min(1, Math.max(0, this.p.mix));
    const gain = this.p.gain;
    const attack = Math.tanh;
    const driveAmount = 1 + drive * 6;
    const driveNorm = 1 / Math.tanh(driveAmount || 1) || 1;

    for (let i = 0; i < out.length; i++) {
      const dry = inp[i] || 0;
      buf[this.w] = dry;
      this.phase += 1;
      if (this.phase >= G) this.phase -= G;
      const p1 = this.phase;
      const p2 = p1 + G * 0.5 >= G ? p1 - G * 0.5 : p1 + G * 0.5;
      const w1 = 0.5 - 0.5 * Math.cos(twoPi * p1 / G);
      const w2 = 1 - w1;
      const base = this.w - delay;
      const s1 = this.read(base + p1 * ratio);
      const s2 = this.read(base + p2 * ratio);
      let wet = s1 * w1 + s2 * w2;

      // Robot: envelope-follower driving a sine carrier, blended over the shifted voice.
      if (robot > 0) {
        const rect = Math.abs(dry);
        this.env += (rect - this.env) * this.envK;
        this.carrier += robotPhaseInc;
        if (this.carrier > twoPi) this.carrier -= twoPi;
        const buzz = this.env * Math.sin(this.carrier) * 2.2;
        wet = wet * (1 - robot) + buzz * robot;
      }
      if (drive > 0) wet = attack(wet * driveAmount) * driveNorm;
      let y = (dry * (1 - mix) + wet * mix) * gain;
      if (y > 1) y = 1; else if (y < -1) y = -1;
      out[i] = y;
      this.w = (this.w + 1) % N;
    }
    return true;
  }
}

registerProcessor('voice-fx', VoiceFx);
