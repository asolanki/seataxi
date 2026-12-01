import { clamp01, Nodes, Rng } from './nodes';

/**
 * The motor voice: one graph, three voices. A pitch source drives a pair of detuned harmonic-stack
 * oscillators (a PeriodicWave per voice), a sub, two whines and a noise band, all locked to one
 * ConstantSource so they move together. The stack runs through a soft clipper (drive rises with
 * load: the growl), three fixed formants (the body: harmonics brighten and darken as they sweep
 * through them, which is what keeps a pitched motor from reading as a slide whistle), a lowpass
 * that opens with load, and an amplitude wobble (roughness) that thickens under throttle.
 *
 *   pitch ─┬─> oscA, oscB ─> drive ─> shaper ─> F1 ─> F2 ─> F3 ─> lowpass ─> am ─> level ─┐
 *          ├─> sub ─────────────────────────────────────────────────────────> am         │
 *          ├─> whine (load), whine (regen) ───────────────────────────────────────────> shift ─> fade ─> out
 *          └─> rush band (noise) ─────────────────────────────────────────────────────> │
 *   roughness ─> growl depth ─> am.gain                       pops (noise) ───────────> ┘
 *
 * Pitch follows the rear wheels (wheelSpin: road speed on the ground, free-revving in the air)
 * through each voice's gear table. Gear tops and idles land on E and B, the key of the chimes.
 */

export const MOTOR_VOICES = {
  robotaxi: 'SeaTaxi Hum™ (factory)',
  cab: 'Yellow Cab (a V8, through the pedestrian speaker)',
  turbine: 'Turbine (voids the lease)',
} as const;
export type MotorVoice = keyof typeof MOTOR_VOICES;
export const DEFAULT_VOICE: MotorVoice = 'robotaxi';

/** What the motor hears each frame (CarAudio fills one, reused). */
export interface MotorState {
  /** Rear wheel surface speed, m/s. */
  spin: number;
  /** 0..1.2: pedal or drive torque, whichever is more; boost pushes past 1. */
  effort: number;
  /** 0..1: regenerative braking (lift-off and brake). */
  regen: number;
  grounded: boolean;
}

/** [top speed of the gear (m/s), note at its bottom (Hz), note at its top (Hz)]. */
type Gear = readonly [number, number, number];
interface Spec {
  wave: (ctx: BaseAudioContext) => PeriodicWave;
  /** Which harmonic of the oscillator is the perceived note (a V8's firing order is the 8th of its cam). */
  harmonic: number;
  detune: number;
  gears: readonly Gear[];
  /** Free-rev ceiling, × the gear's top note. */
  overRev: number;
  /** Chop the level at the ceiling (a rev limiter). */
  limiter: boolean;
  /** Pitch time constants rising / falling (s): the turbine spools. */
  spool: readonly [number, number];
  /** Pitch lean under full effort (fraction). */
  loadBend: number;
  formants: readonly (readonly [number, number, number])[];
  /** Lowpass cutoff in multiples of the note: coasting, plus this much more at full effort. */
  bright: readonly [number, number];
  /** Soft-clipper drive, coasting / extra at full effort. */
  drive: readonly [number, number];
  /** Sub oscillator: ratio to the oscillator fundamental, level. */
  sub: readonly [number, number];
  /** Roughness: playback rate (×40 Hz), depth coasting, extra depth at full effort. */
  growl: readonly [number, number, number];
  /** Whines: ratio to the oscillator fundamental, level. Load whine follows effort, regen whine follows regen. */
  whineLoad: readonly [number, number];
  whineRegen: readonly [number, number];
  /** Noise band: centre ratio to the note, Q, level coasting, extra at full effort. */
  rush: readonly [number, number, number, number];
  /** Overrun pops on lift-off from high revs (level, 0 = none). */
  pops: number;
  /** Level at a standstill, coasting (fraction of full effort), overall level. */
  level: readonly [number, number, number];
  /** Upshift: level dip and its recovery time (s). */
  shift: readonly [number, number];
}

const E1 = 41.2, E2 = 82.41, B2 = 123.47, E3 = 164.81, FS3 = 185.0, B3 = 246.94, E4 = 329.63, E5 = 659.26;

/** A PeriodicWave from harmonic amplitudes (index 1 = fundamental), sine phase. */
function waveOf(ctx: BaseAudioContext, amps: Float32Array): PeriodicWave {
  return ctx.createPeriodicWave(new Float32Array(amps.length), amps);
}

/** EV motor: a warm falling stack with the stator's slot orders (6th, 12th) standing out. */
function evWave(ctx: BaseAudioContext): PeriodicWave {
  const a = new Float32Array(49);
  for (let n = 1; n < a.length; n++) a[n] = n ** -1.15;
  a[2] *= 1.5; a[3] *= 1.3; a[6] *= 2.2; a[12] *= 2.0;
  return waveOf(ctx, a);
}

/**
 * Cross-plane V8 exhaust over one cam cycle (720° of crank): eight damped pulses whose banks
 * alternate unevenly (L R L L R L R R), each cylinder a little different. The unevenness puts
 * energy between the firing harmonics: the burble.
 */
function cabWave(ctx: BaseAudioContext): PeriodicWave {
  const N = 1024, H = 384;
  const x = new Float32Array(N);
  const bank = [1, 0.78, 1, 1, 0.78, 1, 0.78, 0.78];
  const rng = new Rng(8);
  for (let c = 0; c < 8; c++) {
    const start = (c + (rng.next() - 0.5) * 0.08) / 8;
    const amp = bank[c] * (0.88 + rng.next() * 0.24);
    for (let i = 0; i < N; i++) {
      let u = i / N - start;
      if (u < 0) u += 1;
      const p = u * 8; // in firing intervals
      x[i] += amp * Math.exp(-p * 3.2) * Math.sin(2 * Math.PI * 2.6 * p);
    }
  }
  const re = new Float32Array(H + 1), im = new Float32Array(H + 1);
  for (let h = 1; h <= H; h++) {
    let c = 0, s = 0;
    const w = (2 * Math.PI * h) / N;
    for (let i = 0; i < N; i++) { c += x[i] * Math.cos(w * i); s += x[i] * Math.sin(w * i); }
    re[h] = c / N;
    im[h] = s / N;
  }
  return ctx.createPeriodicWave(re, im);
}

/** Turbine: a thin shaft fundamental under a bright cluster of blade-pass harmonics around the 10th. */
function turbineWave(ctx: BaseAudioContext): PeriodicWave {
  const a = new Float32Array(41);
  a[1] = 0.5; a[2] = 0.35; a[3] = 0.2;
  for (let n = 4; n < a.length; n++) a[n] = 0.05 / Math.sqrt(n - 3) + 0.6 * Math.exp(-(((n - 10) / 1.5) ** 2));
  a[20] += 0.25;
  return waveOf(ctx, a);
}

const SPECS: Record<MotorVoice, Spec> = {
  // Refined EV with three soft virtual gears: each sweeps an octave and drops a fourth (E → B → F#),
  // so a launch has a rhythm without ever sounding like a gearbox.
  robotaxi: {
    wave: evWave, harmonic: 1, detune: 7,
    gears: [[15, E2, E3], [32, B2, B3], [56, FS3, E4]],
    overRev: 1.12, limiter: false, spool: [0.03, 0.05], loadBend: 0.02,
    formants: [[320, 1.6, 7], [1100, 2.5, 7], [2600, 3, 4]],
    bright: [8, 12], drive: [0.12, 0.35], sub: [0.5, 0.25], growl: [1, 0.05, 0.35],
    whineLoad: [12, 0.03], whineRegen: [16, 0.035], rush: [8, 1.2, 0.02, 0.12], pops: 0,
    level: [0.75, 0.6, 1], shift: [0.55, 0.12],
  },
  // A cross-plane V8 with five short gears, a lumpy E1 idle, a blower whine and overrun pops: the
  // fleet's joke, piped through the robotaxi's pedestrian speaker. Shifts land on B3 and drop to E3.
  cab: {
    wave: cabWave, harmonic: 8, detune: 4,
    gears: [[11.9, E1, B3], [17.8, E3, B3], [26.8, E3, B3], [40.2, E3, B3], [60.3, E3, B3]],
    overRev: 1.1, limiter: true, spool: [0.035, 0.05], loadBend: 0,
    formants: [[160, 1.4, 8], [520, 2, 5], [1500, 3, 3]],
    bright: [5, 14], drive: [0.2, 0.55], sub: [8, 0.35], growl: [1.5, 0.25, 0.35],
    whineLoad: [36, 0.012], whineRegen: [36, 0], rush: [6, 1, 0.04, 0.1], pops: 0.5,
    level: [0.6, 0.5, 1], shift: [0.3, 0.09],
  },
  // A jet turbine: no gears, two octaves E3 → E5, slow to spool and slower to wind down, with a
  // big intake whoosh and a low combustor rumble under it.
  turbine: {
    wave: turbineWave, harmonic: 1, detune: 6,
    gears: [[56, E3, E5]],
    overRev: 1.15, limiter: false, spool: [0.35, 0.7], loadBend: 0.12,
    formants: [[700, 1.2, 4], [2200, 2, 6], [4800, 2, 4]],
    bright: [14, 24], drive: [0.12, 0.3], sub: [0.25, 0.5], growl: [0.6, 0.1, 0.3],
    whineLoad: [4, 0.03], whineRegen: [6, 0.03], rush: [3, 0.7, 0.15, 0.35], pops: 0,
    level: [0.5, 0.55, 1], shift: [1, 0.1],
  },
};

const DOWNSHIFT = 0.82; // downshift below this fraction of the lower gear's top
const SHIFT_GLIDE = 0.02; // s: the pitch drop on an upshift is quick…
const SHIFT_GLIDE_TIME = 0.08; // …for this long
const SMOOTH = 0.05;
const FADE = 0.02; // voice switch: fade out with this time constant…
const SWAP_AFTER = 0.12; // …swap the voice this long after, then fade back in
const CHOP_LEVEL = 0.25;
const SHAPER_K = 3;
const LEVEL_REF_HZ = 150;
const LEVEL_COMP = 0.9;
const LEVEL_COMP_MIN = 0.45;
const LEVEL_COMP_MAX = 1.5;

export class Motor {
  private readonly pitch: ConstantSourceNode;
  private readonly oscA: OscillatorNode;
  private readonly oscB: OscillatorNode;
  private readonly subRatio: GainNode;
  private readonly subGain: GainNode;
  private readonly whineLoadRatio: GainNode;
  private readonly whineLoadGain: GainNode;
  private readonly whineRegenRatio: GainNode;
  private readonly whineRegenGain: GainNode;
  private readonly rushRatio: GainNode;
  private readonly rushBand: BiquadFilterNode;
  private readonly rushGain: GainNode;
  private readonly popGain: GainNode;
  private readonly drive: GainNode;
  private readonly formants: BiquadFilterNode[];
  private readonly lowpass: BiquadFilterNode;
  private readonly growlSrc: AudioBufferSourceNode;
  private readonly growlDepth: GainNode;
  private readonly level: GainNode;
  private readonly shift: GainNode;
  private readonly fade: GainNode;
  private readonly waves = new Map<MotorVoice, PeriodicWave>();
  private readonly rng = new Rng(77);
  private spec: Spec;
  private gear = 0;
  private note = 0;
  private glideUntil = 0;
  private chopFrame = 0;
  private chopping = false;
  private pending: MotorVoice | null = null;
  private swapAt = 0;

  constructor(private readonly n: Nodes, out: AudioNode, private voiceId: MotorVoice) {
    this.spec = SPECS[voiceId];
    const ctx = n.ctx;
    this.fade = n.gain(1, out);
    this.shift = n.gain(1, this.fade);
    this.level = n.gain(0, this.shift);
    const am = n.gain(1, this.level);
    this.lowpass = n.filter('lowpass', 1000, 0.8, am);
    let next: AudioNode = this.lowpass;
    this.formants = [];
    for (let i = 2; i >= 0; i--) {
      const f = n.filter('peaking', 500, 1, next);
      this.formants[i] = f;
      next = f;
    }
    const shaper = ctx.createWaveShaper();
    n.count++;
    const curve = new Float32Array(1025);
    for (let i = 0; i < curve.length; i++) curve[i] = Math.tanh(SHAPER_K * (i / 512 - 1)) / Math.tanh(SHAPER_K);
    shaper.curve = curve;
    shaper.oversample = '2x';
    shaper.connect(next);
    this.drive = n.gain(0.1, shaper);
    const body = n.gain(0.5, this.drive);

    this.pitch = n.constant(E2);
    const unit = n.gain(1);
    this.pitch.connect(unit);
    const wave = this.waveFor(voiceId);
    this.oscA = n.osc(wave, 0, body);
    this.oscB = n.osc(wave, 0, body);
    unit.connect(this.oscA.frequency);
    unit.connect(this.oscB.frequency);

    this.subGain = n.gain(0, am);
    const sub = n.osc('sine', 0, this.subGain);
    this.subRatio = n.gain(0, sub.frequency);
    this.pitch.connect(this.subRatio);

    this.whineLoadGain = n.gain(0, this.shift);
    this.whineLoadRatio = n.gain(0, n.osc('triangle', 0, this.whineLoadGain).frequency);
    this.pitch.connect(this.whineLoadRatio);
    this.whineRegenGain = n.gain(0, this.shift);
    this.whineRegenRatio = n.gain(0, n.osc('triangle', 0, this.whineRegenGain).frequency);
    this.pitch.connect(this.whineRegenRatio);

    this.rushGain = n.gain(0, this.shift);
    this.rushBand = n.filter('bandpass', 0, 1, this.rushGain);
    this.rushBand.frequency.value = 0;
    this.rushRatio = n.gain(0, this.rushBand.frequency);
    this.pitch.connect(this.rushRatio);
    const rushSrc = n.loop(0.37, this.rushBand);
    this.popGain = n.gain(0, this.shift);
    rushSrc.connect(n.filter('bandpass', 1300, 0.9, this.popGain));

    this.growlDepth = n.gain(0, am.gain);
    this.growlSrc = n.loop(0.11, this.growlDepth, n.rough);
    this.apply(0);
  }

  get voice(): MotorVoice {
    return this.voiceId;
  }

  private waveFor(id: MotorVoice): PeriodicWave {
    let w = this.waves.get(id);
    if (!w) {
      w = SPECS[id].wave(this.n.ctx);
      this.waves.set(id, w);
    }
    return w;
  }

  /** Fade out, swap at the next update after SWAP_AFTER, fade back in: no click. */
  setVoice(id: MotorVoice, t: number): void {
    if (id === this.voiceId && this.pending === null) return;
    this.pending = id;
    this.swapAt = t + SWAP_AFTER;
    this.fade.gain.setTargetAtTime(0, t, FADE);
  }

  /** Static settings of the current spec (called while faded out, or at build). */
  private apply(t: number): void {
    const sp = this.spec;
    const wave = this.waveFor(this.voiceId);
    this.oscA.setPeriodicWave(wave);
    this.oscB.setPeriodicWave(wave);
    this.oscA.detune.setValueAtTime(-sp.detune, t);
    this.oscB.detune.setValueAtTime(sp.detune, t);
    for (let i = 0; i < 3; i++) {
      const [hz, q, db] = sp.formants[i];
      this.formants[i].frequency.setValueAtTime(hz, t);
      this.formants[i].Q.setValueAtTime(q, t);
      this.formants[i].gain.setValueAtTime(db, t);
    }
    this.subRatio.gain.setValueAtTime(sp.sub[0], t);
    this.subGain.gain.setValueAtTime(sp.sub[1], t);
    this.whineLoadRatio.gain.setValueAtTime(sp.whineLoad[0], t);
    this.whineRegenRatio.gain.setValueAtTime(sp.whineRegen[0], t);
    this.rushRatio.gain.setValueAtTime(sp.rush[0] * sp.harmonic, t);
    this.rushBand.Q.setValueAtTime(sp.rush[1], t);
    this.growlSrc.playbackRate.setValueAtTime(sp.growl[0], t);
    this.gear = 0;
    this.note = sp.gears[0][1];
    this.pitch.offset.cancelScheduledValues(t);
    this.pitch.offset.setValueAtTime(this.note / sp.harmonic, t);
  }

  update(t: number, s: MotorState): void {
    if (this.pending !== null && t >= this.swapAt) {
      this.voiceId = this.pending;
      this.spec = SPECS[this.pending];
      this.pending = null;
      this.apply(t);
      this.fade.gain.setTargetAtTime(1, t, FADE * 1.5);
    }
    const sp = this.spec;
    const gears = sp.gears;
    const v = Math.abs(s.spin);
    const effort = s.effort;
    const load = Math.min(1, effort);

    // Gear: only on the ground (in the air the wheels free-rev in whatever gear the car left in).
    let upshift = false;
    if (s.grounded) {
      while (this.gear < gears.length - 1 && v > gears[this.gear][0]) { this.gear++; upshift = true; }
      while (this.gear > 0 && v < gears[this.gear - 1][0] * DOWNSHIFT) this.gear--;
    }
    const g = gears[this.gear];
    const v0 = this.gear > 0 ? gears[this.gear - 1][0] : 0;
    const limit = g[2] * sp.overRev;
    let note = (g[1] + ((g[2] - g[1]) * (v - v0)) / (g[0] - v0)) * (1 + sp.loadBend * load);
    const limited = note >= limit;
    note = Math.min(limit, Math.max(gears[0][1], note));

    if (upshift && load > 0.25 && sp.shift[0] < 1) {
      const p = this.shift.gain;
      p.cancelScheduledValues(t);
      p.setValueAtTime(1, t);
      p.linearRampToValueAtTime(sp.shift[0], t + 0.025);
      p.linearRampToValueAtTime(1, t + 0.025 + sp.shift[1]);
      this.glideUntil = t + SHIFT_GLIDE_TIME;
    }
    const tau = t < this.glideUntil ? SHIFT_GLIDE : note > this.note ? sp.spool[0] : sp.spool[1];
    this.note = note;
    this.pitch.offset.setTargetAtTime(note / sp.harmonic, t, tau);

    // Rev limiter: chop the level at the ceiling under throttle (two frames on, two off).
    const chop = sp.limiter && limited && load > 0.5;
    if (chop) {
      this.chopFrame = (this.chopFrame + 1) & 3;
      this.shift.gain.setTargetAtTime(this.chopFrame < 2 ? CHOP_LEVEL : 1, t, 0.006);
    } else if (this.chopping) this.shift.gain.setTargetAtTime(1, t, 0.01);
    this.chopping = chop;

    // Higher notes push more harmonics into the ear's sensitive range; trim them so a cruise at
    // 120 mph is about as loud as one at 30 (the road and wind carry the speed).
    const comp = Math.min(LEVEL_COMP_MAX, Math.max(LEVEL_COMP_MIN, (note / LEVEL_REF_HZ) ** -LEVEL_COMP));
    const rolling = clamp01(v / 8);
    const level = comp * sp.level[2] * (sp.level[0] + (1 - sp.level[0]) * rolling) * (sp.level[1] + (1 - sp.level[1]) * effort + 0.25 * s.regen);
    this.level.gain.setTargetAtTime(level, t, SMOOTH);
    this.drive.gain.setTargetAtTime(sp.drive[0] + sp.drive[1] * effort, t, SMOOTH);
    this.lowpass.frequency.setTargetAtTime(Math.min(12000, note * (sp.bright[0] + sp.bright[1] * effort)), t, SMOOTH);
    this.growlDepth.gain.setTargetAtTime(sp.growl[1] + sp.growl[2] * effort, t, SMOOTH * 2);
    this.whineLoadGain.gain.setTargetAtTime(sp.whineLoad[1] * load * (1 - 0.6 * clamp01(v / 40)), t, SMOOTH);
    this.whineRegenGain.gain.setTargetAtTime(sp.whineRegen[1] * s.regen * clamp01(v / 4), t, SMOOTH * 2);
    this.rushGain.gain.setTargetAtTime((sp.rush[2] + sp.rush[3] * effort) * (0.4 + 0.6 * rolling), t, SMOOTH);

    // Overrun: pops and crackle off high revs.
    if (sp.pops > 0 && s.regen > 0.15 && note > 0.55 * limit && this.rng.next() < 0.22) {
      const at = t + this.rng.next() * 0.012;
      this.popGain.gain.setTargetAtTime(sp.pops * (0.4 + 0.6 * this.rng.next()), at, 0.002);
      this.popGain.gain.setTargetAtTime(0, at + 0.012, 0.01);
    }
  }
}
