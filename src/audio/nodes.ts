/**
 * Shared Web Audio builders for the drive sound. Every persistent node goes through `Nodes`, so
 * the graph's size is one number (`count`). Noise comes from fixed seeds, so an offline render of
 * the same drive is the same file every time.
 */

/** Stop a one-shot source at `when` and disconnect its private chain once it has ended. */
export function dispose(src: AudioScheduledSourceNode, when: number, chain: AudioNode[]): void {
  src.stop(when);
  src.onended = () => {
    src.disconnect();
    for (const node of chain) node.disconnect();
  };
}

export const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

/** The last target each steered param was sent (see `glide`). */
const targets = new WeakMap<AudioParam, { value: number; timeConstant: number }>();

/**
 * `param.setTargetAtTime(value, t, timeConstant)`, skipped when the param's last target was this
 * same value and time constant: the curve it is on already heads there, so the sound is the same,
 * and each call is an automation event the audio thread must take in (about a millisecond a frame
 * for the drive sound on a phone). Only for params nothing else schedules events on.
 */
export function glide(param: AudioParam, value: number, t: number, timeConstant: number): void {
  const last = targets.get(param);
  if (last && last.value === value && last.timeConstant === timeConstant) return;
  param.setTargetAtTime(value, t, timeConstant);
  if (last) {
    last.value = value;
    last.timeConstant = timeConstant;
  } else targets.set(param, { value, timeConstant });
}

/** Small fast PRNG (mulberry32): deterministic, allocation-free. */
export class Rng {
  constructor(private s: number) {}
  next(): number {
    this.s = (this.s + 0x6d2b79f5) | 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
}

export const NOISE_SECONDS = 2;
/** Points per second of the roughness buffer: played at rate r it wobbles at ~r × this. */
export const ROUGH_HZ = 40;

export class Nodes {
  /** Persistent nodes built so far (one-shots are not counted). */
  count = 0;
  readonly noise: AudioBuffer;
  /**
   * Smooth random wobble in -1..1 (cosine-interpolated points at ROUGH_HZ): the stick-slip and
   * combustion roughness that modulates gains. Played back faster or slower to set its rate.
   */
  readonly rough: AudioBuffer;

  constructor(readonly ctx: BaseAudioContext) {
    const sr = ctx.sampleRate;
    const rng = new Rng(0x5ea7a1);
    this.noise = ctx.createBuffer(1, sr * NOISE_SECONDS, sr);
    const n = this.noise.getChannelData(0);
    for (let i = 0; i < n.length; i++) n[i] = rng.next() * 2 - 1;

    this.rough = ctx.createBuffer(1, sr * NOISE_SECONDS, sr);
    const r = this.rough.getChannelData(0);
    const points = ROUGH_HZ * NOISE_SECONDS;
    const p = new Float32Array(points);
    for (let i = 0; i < points; i++) p[i] = rng.next() * 2 - 1;
    const per = r.length / points;
    for (let i = 0; i < r.length; i++) {
      const x = i / per;
      const k = Math.floor(x);
      const w = (1 - Math.cos((x - k) * Math.PI)) / 2;
      r[i] = p[k % points] * (1 - w) + p[(k + 1) % points] * w; // wraps, so the loop is seamless
    }
  }

  gain(value: number, dest?: AudioNode | AudioParam): GainNode {
    const g = this.ctx.createGain();
    g.gain.value = value;
    if (dest instanceof AudioNode) g.connect(dest);
    else if (dest) g.connect(dest);
    this.count++;
    return g;
  }

  filter(type: BiquadFilterType, hz: number, q: number, dest: AudioNode, gainDb = 0): BiquadFilterNode {
    const f = this.ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = hz;
    f.Q.value = q;
    f.gain.value = gainDb;
    f.connect(dest);
    this.count++;
    return f;
  }

  osc(type: OscillatorType | PeriodicWave, hz: number, dest: AudioNode | AudioParam): OscillatorNode {
    const o = this.ctx.createOscillator();
    if (type instanceof PeriodicWave) o.setPeriodicWave(type);
    else o.type = type;
    o.frequency.value = hz;
    if (dest instanceof AudioNode) o.connect(dest);
    else o.connect(dest);
    o.start(0);
    this.count++;
    return o;
  }

  /** Looping noise (or `buffer`) from `offset` s; separate loops at different offsets don't correlate. */
  loop(offset: number, dest?: AudioNode | AudioParam, buffer = this.noise, rate = 1): AudioBufferSourceNode {
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = true;
    src.playbackRate.value = rate;
    if (dest instanceof AudioNode) src.connect(dest);
    else if (dest) src.connect(dest);
    src.start(0, offset);
    this.count++;
    return src;
  }

  constant(value: number): ConstantSourceNode {
    const c = this.ctx.createConstantSource();
    c.offset.value = value;
    c.start(0);
    this.count++;
    return c;
  }
}
