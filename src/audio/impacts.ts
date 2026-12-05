import { clamp01, Rng } from './nodes';

/**
 * Collision one-shots, by what was hit. Each kind is a few variants synthesized once into
 * AudioBuffers (in JS, in a worker after the context starts: on the main thread each variant cost
 * a 20–45 ms task at the phone tier as the shift began), layered from:
 * - a body thump with a falling pitch (mass),
 * - a noise burst (the hit itself),
 * - crackle: sparse impulses through a band (crunching metal, plastic, glass),
 * - damped modes (panels ringing; a lamp post's bar modes for props).
 * A hit plays one buffer through a gain and a lowpass that opens with strength: three nodes,
 * disconnected when it ends.
 */

export type ImpactKind = 'wall' | 'car' | 'prop' | 'land' | 'scrape';

type Mode = readonly [hz: number, decay: number, amp: number];
interface Recipe {
  dur: number;
  variants: number;
  level: number;
  /** Body thump: start Hz, end Hz, length (s), amplitude. */
  thump?: readonly [number, number, number, number];
  /** Noise burst: band centre, Q, decay (s), amplitude. */
  burst?: readonly [number, number, number, number];
  /** Crackle: band centre, Q, impulses/s at the start, decay of that rate (s), amplitude, start (s). */
  crackle?: readonly (readonly [number, number, number, number, number, number])[];
  modes?: readonly Mode[];
}

// A free-free bar (lamp post, sign pole): partials at 1, 2.76, 5.40, 8.93 × the fundamental.
const BAR = [1, 2.76, 5.4, 8.93];
const RECIPES: Record<ImpactKind, Recipe> = {
  wall: {
    dur: 0.8, variants: 3, level: 0.95,
    thump: [78, 40, 0.3, 1],
    burst: [800, 0.6, 0.09, 0.8],
    crackle: [[2200, 1, 700, 0.1, 0.9, 0], [4200, 1.2, 45, 0.25, 0.35, 0.05]],
    modes: [[230, 0.12, 0.25], [510, 0.1, 0.2], [870, 0.08, 0.18], [1460, 0.06, 0.12]],
  },
  car: {
    dur: 0.9, variants: 3, level: 0.85,
    thump: [96, 55, 0.2, 0.75],
    burst: [1200, 0.8, 0.06, 0.6],
    crackle: [[2600, 1, 500, 0.07, 0.6, 0], [6000, 1.5, 70, 0.3, 0.2, 0.04]],
    modes: [[180, 0.35, 0.3], [395, 0.3, 0.3], [640, 0.25, 0.25], [1080, 0.2, 0.2], [1720, 0.15, 0.15], [2650, 0.1, 0.1]],
  },
  prop: {
    dur: 1.1, variants: 3, level: 0.6,
    thump: [140, 90, 0.1, 0.45],
    burst: [3000, 0.9, 0.02, 0.5],
    modes: BAR.map((r, i) => [415 * r, [0.6, 0.45, 0.3, 0.2][i], [0.35, 0.25, 0.18, 0.1][i]] as const),
  },
  land: {
    dur: 0.6, variants: 2, level: 0.9,
    thump: [58, 34, 0.38, 1],
    burst: [380, 0.7, 0.06, 0.45],
    crackle: [[1600, 4, 220, 0.04, 0.2, 0.01]],
    modes: [[118, 0.07, 0.35]],
  },
  scrape: {
    dur: 0.45, variants: 2, level: 0.6,
    thump: [90, 60, 0.1, 0.3],
    burst: [1370, 6, 0.25, 0.5],
    crackle: [[5200, 0.8, 320, 0.2, 0.35, 0], [2890, 6, 260, 0.2, 0.4, 0]],
  },
};
const KINDS = Object.keys(RECIPES) as ImpactKind[];

const MIN_INTERVAL = 0.1; // s between hits of one kind
const CUTOFF_MIN = 700;
const CUTOFF_MAX = 14000;
const IMPACT_GAIN = 2.2;

/** RBJ biquad, run in place over `x` (bandpass at constant peak gain, or lowpass). */
function biquad(x: Float32Array, sr: number, type: 'bandpass' | 'lowpass', hz: number, q: number): void {
  const w = (2 * Math.PI * Math.min(hz, sr * 0.45)) / sr;
  const alpha = Math.sin(w) / (2 * q);
  const cos = Math.cos(w);
  const a0 = 1 + alpha;
  const b0 = (type === 'bandpass' ? alpha : (1 - cos) / 2) / a0;
  const b1 = (type === 'bandpass' ? 0 : 1 - cos) / a0;
  const b2 = (type === 'bandpass' ? -alpha : (1 - cos) / 2) / a0;
  const a1 = (-2 * cos) / a0, a2 = (1 - alpha) / a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const y = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = y;
    x[i] = y;
  }
}

function synth(r: Recipe, sr: number, rng: Rng): Float32Array<ArrayBuffer> {
  const len = Math.ceil(r.dur * sr);
  const out = new Float32Array(len);
  const jit = () => 1 + (rng.next() - 0.5) * 0.16;
  if (r.thump) {
    const [f0, f1, d, a] = r.thump;
    const fs = f0 * jit(), fe = f1 * jit();
    let ph = 0;
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      const f = fe + (fs - fe) * Math.exp(-t / (d * 0.35));
      ph += (2 * Math.PI * f) / sr;
      const env = Math.min(1, t / 0.002) * Math.exp(-t / (d * 0.4));
      out[i] += a * env * Math.sin(ph);
    }
  }
  if (r.burst) {
    const [hz, q, d, a] = r.burst;
    const tmp = new Float32Array(len);
    for (let i = 0; i < len; i++) tmp[i] = (rng.next() * 2 - 1) * Math.exp(-i / sr / d);
    biquad(tmp, sr, 'bandpass', hz * jit(), q);
    const norm = Math.sqrt(q) * 1.5;
    for (let i = 0; i < len; i++) out[i] += a * norm * tmp[i];
  }
  for (const [hz, q, rate, d, a, start] of r.crackle ?? []) {
    const tmp = new Float32Array(len);
    for (let i = Math.floor(start * sr); i < len; i++) {
      const t = i / sr - start;
      if (rng.next() < (rate * Math.exp(-t / d)) / sr) tmp[i] = (rng.next() * 2 - 1) * 4;
    }
    biquad(tmp, sr, 'bandpass', hz * jit(), q);
    for (let i = 0; i < len; i++) out[i] += a * tmp[i];
  }
  for (const [hz, d, a] of r.modes ?? []) {
    const f = hz * jit(), dd = d * jit(), ph0 = rng.next() * Math.PI;
    const w = (2 * Math.PI * f) / sr;
    for (let i = 0; i < len; i++) out[i] += a * Math.exp(-i / sr / dd) * Math.sin(w * i + ph0);
  }
  // Normalize the variant, then fade the last 10 ms so the buffer ends on silence.
  let peak = 0;
  for (let i = 0; i < len; i++) peak = Math.max(peak, Math.abs(out[i]));
  const fade = Math.floor(0.01 * sr);
  for (let i = 0; i < len; i++) out[i] *= (1 / (peak || 1)) * Math.min(1, (len - i) / fade);
  return out;
}

/** Every variant of every kind, in KINDS order: what the worker (impacts.worker.ts) computes. */
export function synthBank(sr: number): Float32Array<ArrayBuffer>[][] {
  return KINDS.map((kind) => {
    const r = RECIPES[kind];
    return Array.from({ length: r.variants }, (_, v) => synth(r, sr, new Rng(kind.length * 977 + v * 131)));
  });
}

export class Impacts {
  private readonly bank = new Map<ImpactKind, AudioBuffer[]>();
  private readonly last = new Map<ImpactKind, number>();
  private readonly rng = new Rng(4242);
  /** Resolves when every variant is built; hits before then are silent. */
  readonly ready: Promise<void>;

  constructor(private readonly ctx: BaseAudioContext, private readonly out: AudioNode) {
    this.ready = this.build();
  }

  private build(): Promise<void> {
    const sr = this.ctx.sampleRate;
    const worker = new Worker(new URL('./impacts.worker.ts', import.meta.url), { type: 'module' });
    return new Promise((resolve) => {
      worker.onmessage = (e: MessageEvent<Float32Array<ArrayBuffer>[][]>) => {
        worker.terminate();
        KINDS.forEach((kind, k) => {
          this.bank.set(kind, e.data[k].map((data) => {
            const buf = this.ctx.createBuffer(1, data.length, sr);
            buf.copyToChannel(data, 0);
            return buf;
          }));
        });
        resolve();
      };
      worker.onerror = (e) => {
        worker.terminate();
        console.warn('SeaTaxi: impact sounds failed to build', e.message);
        resolve();
      };
      worker.postMessage(sr);
    });
  }

  play(kind: ImpactKind, strength: number, t: number): void {
    const k = clamp01(strength);
    const variants = this.bank.get(kind);
    if (k <= 0 || !variants) return;
    if (t - (this.last.get(kind) ?? -Infinity) < MIN_INTERVAL) return;
    this.last.set(kind, t);
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = variants[Math.floor(this.rng.next() * variants.length)];
    src.playbackRate.value = 0.94 + this.rng.next() * 0.12;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = CUTOFF_MIN + (CUTOFF_MAX - CUTOFF_MIN) * k ** 1.5;
    const g = ctx.createGain();
    g.gain.value = IMPACT_GAIN * RECIPES[kind].level * (0.15 + 0.85 * k ** 0.8);
    src.connect(lp).connect(g).connect(this.out);
    src.start(t);
    src.onended = () => {
      src.disconnect();
      lp.disconnect();
      g.disconnect();
    };
  }
}
