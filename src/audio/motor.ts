import { clamp01, Nodes } from './nodes';

/**
 * The motor voice: an electric drivetrain, one graph, two voices. A pitch source drives a pair of
 * detuned harmonic-stack oscillators (a PeriodicWave per voice: the motor's electrical orders), a
 * sub, the inverter whine, the reduction-gear whine and a cooling-air band, all locked to one
 * ConstantSource so they move together. The stack runs through a soft clipper (drive rises with
 * load: magnetic growl), three fixed formants (the body: harmonics brighten and darken as they
 * sweep through them, which keeps a pitched motor from reading as a slide whistle), a lowpass that
 * opens with load, and a torque-ripple wobble that thickens under throttle.
 *
 *   pitch ─┬─> oscA, oscB ─> drive ─> shaper ─> F1 ─> F2 ─> F3 ─> lowpass ─> am ─> level ─┐
 *          ├─> sub ─────────────────────────────────────────────────────────> am         │
 *          ├─> inverter whine (load), gear whine (load + regen) ──────────────────────> fade ─> out
 *          └─> cooling air (noise band) ──────────────────────────────────────────────> ┘
 *   torque ripple ─> growl depth ─> am.gain
 *
 * Single speed, like the real car: pitch follows the rear wheels (wheelSpin: road speed on the
 * ground, free-revving in the air) in one sweep from the idle note to the top note, both on E,
 * the key of the chimes. No firing pulses, no exhaust, no shifts.
 */

export const MOTOR_VOICES = {
  turbine: 'Turbine (voids the lease)',
  robotaxi: 'SeaTaxi Hum™ (factory)',
} as const;
export type MotorVoice = keyof typeof MOTOR_VOICES;
export const DEFAULT_VOICE: MotorVoice = 'turbine';

/** What the motor hears each frame (CarAudio fills one, reused). */
export interface MotorState {
  /** Rear wheel surface speed, m/s. */
  spin: number;
  /** 0..1.2: pedal or drive torque, whichever is more; boost pushes past 1. */
  effort: number;
  /** 0..1: regenerative braking (lift-off and brake). */
  regen: number;
}

interface Spec {
  wave: (ctx: BaseAudioContext) => PeriodicWave;
  detune: number;
  /** Note at a standstill and at TOP_SPIN (Hz). */
  range: readonly [number, number];
  /** Free-rev ceiling, × the top note. */
  overRev: number;
  /** Pitch time constants rising / falling (s): the turbine spools. */
  spool: readonly [number, number];
  /** Pitch lean under full effort (fraction). */
  loadBend: number;
  formants: readonly (readonly [number, number, number])[];
  /** Lowpass cutoff in multiples of the note: coasting, plus this much more at full effort. */
  bright: readonly [number, number];
  /** Soft-clipper drive, coasting / extra at full effort. */
  drive: readonly [number, number];
  /** Sub oscillator: ratio to the note, level. */
  sub: readonly [number, number];
  /** Torque ripple: playback rate (×40 Hz), depth coasting, extra depth at full effort. */
  growl: readonly [number, number, number];
  /** Inverter whine (follows effort, fades at speed): ratio to the note, level. */
  inverter: readonly [number, number];
  /** Reduction-gear whine (load and regen; it falls with the car on lift-off): ratio to the note, level. */
  gear: readonly [number, number];
  /** Cooling air: band centre ratio to the note, Q, level coasting, extra at full effort. */
  air: readonly [number, number, number, number];
  /** Level at a standstill, coasting (fraction of full effort), overall level. */
  level: readonly [number, number, number];
}

const E2 = 82.41, E3 = 164.81, E4 = 329.63, E5 = 659.26;
const TOP_SPIN = 56; // m/s: the top note

/** A PeriodicWave from harmonic amplitudes (index 1 = fundamental), sine phase. */
function waveOf(ctx: BaseAudioContext, amps: Float32Array): PeriodicWave {
  return ctx.createPeriodicWave(new Float32Array(amps.length), amps);
}

/** Factory motor: a warm falling stack with the stator's slot orders (6th, 12th) standing out. */
function evWave(ctx: BaseAudioContext): PeriodicWave {
  const a = new Float32Array(49);
  for (let n = 1; n < a.length; n++) a[n] = n ** -1.2;
  a[2] *= 1.5; a[3] *= 1.3; a[6] *= 2; a[12] *= 1.3;
  return waveOf(ctx, a);
}

/**
 * The unlocked motor, spinning like a turbine: a thin fundamental under a cluster of slot orders
 * around the 6th. Kept below the 10th so the top of the sweep stays out of the harsh 2-5 kHz band.
 */
function turbineWave(ctx: BaseAudioContext): PeriodicWave {
  const a = new Float32Array(25);
  a[1] = 0.5; a[2] = 0.35; a[3] = 0.22;
  for (let n = 4; n < a.length; n++) a[n] = 0.04 / Math.sqrt(n - 3) + 0.4 * Math.exp(-(((n - 6) / 1.3) ** 2));
  return waveOf(ctx, a);
}

const SPECS: Record<MotorVoice, Spec> = {
  // The safety limiter's off: two octaves E3 → E5, slow to spool up and slower to wind down,
  // with a big rush of cooling air under load.
  turbine: {
    wave: turbineWave, detune: 6, range: [E3, E5],
    overRev: 1.15, spool: [0.35, 0.7], loadBend: 0.12,
    formants: [[700, 1.2, 4], [1500, 2, 3], [3500, 1.4, -6]],
    bright: [7, 9], drive: [0.12, 0.25], sub: [0.25, 0.5], growl: [0.6, 0.1, 0.25],
    inverter: [4, 0.018], gear: [2.5, 0.025], air: [2.5, 0.8, 0.1, 0.25],
    level: [0.5, 0.55, 1.2],
  },
  // Refined and low: two octaves E2 → E4, quick to answer the pedal.
  robotaxi: {
    wave: evWave, detune: 7, range: [E2, E4],
    overRev: 1.12, spool: [0.03, 0.05], loadBend: 0.02,
    formants: [[320, 1.6, 7], [1100, 2.5, 6], [3200, 1.4, -5]],
    bright: [8, 10], drive: [0.12, 0.3], sub: [0.5, 0.25], growl: [1, 0.05, 0.3],
    inverter: [8, 0.02], gear: [5.5, 0.03], air: [8, 1.2, 0.02, 0.1],
    level: [0.75, 0.7, 0.86],
  },
};

const SMOOTH = 0.05;
const FADE = 0.02; // voice switch: fade out with this time constant…
const SWAP_AFTER = 0.12; // …swap the voice this long after, then fade back in
const SHAPER_K = 3;
// Higher notes push more harmonics into the ear's sensitive range; trim them so a cruise at
// 120 mph is about as loud as one at 30 (the road and wind carry the speed).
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
  private readonly inverterRatio: GainNode;
  private readonly inverterGain: GainNode;
  private readonly gearRatio: GainNode;
  private readonly gearGain: GainNode;
  private readonly airRatio: GainNode;
  private readonly airBand: BiquadFilterNode;
  private readonly airGain: GainNode;
  private readonly drive: GainNode;
  private readonly formants: BiquadFilterNode[];
  private readonly lowpass: BiquadFilterNode;
  private readonly growlSrc: AudioBufferSourceNode;
  private readonly growlDepth: GainNode;
  private readonly level: GainNode;
  private readonly fade: GainNode;
  private readonly waves = new Map<MotorVoice, PeriodicWave>();
  private spec: Spec;
  private note = 0;
  private pending: MotorVoice | null = null;
  private swapAt = 0;

  constructor(private readonly n: Nodes, out: AudioNode, private voiceId: MotorVoice) {
    this.spec = SPECS[voiceId];
    const ctx = n.ctx;
    this.fade = n.gain(1, out);
    this.level = n.gain(0, this.fade);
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

    this.inverterGain = n.gain(0, this.fade);
    this.inverterRatio = n.gain(0, n.osc('triangle', 0, this.inverterGain).frequency);
    this.pitch.connect(this.inverterRatio);
    this.gearGain = n.gain(0, this.fade);
    this.gearRatio = n.gain(0, n.osc('sine', 0, this.gearGain).frequency);
    this.pitch.connect(this.gearRatio);

    this.airGain = n.gain(0, this.fade);
    this.airBand = n.filter('bandpass', 0, 1, this.airGain);
    this.airBand.frequency.value = 0;
    this.airRatio = n.gain(0, this.airBand.frequency);
    this.pitch.connect(this.airRatio);
    n.loop(0.37, this.airBand);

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
    this.inverterRatio.gain.setValueAtTime(sp.inverter[0], t);
    this.gearRatio.gain.setValueAtTime(sp.gear[0], t);
    this.airRatio.gain.setValueAtTime(sp.air[0], t);
    this.airBand.Q.setValueAtTime(sp.air[1], t);
    this.growlSrc.playbackRate.setValueAtTime(sp.growl[0], t);
    this.note = sp.range[0];
    this.pitch.offset.cancelScheduledValues(t);
    this.pitch.offset.setValueAtTime(this.note, t);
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
    const [lo, hi] = sp.range;
    const v = Math.abs(s.spin);
    const effort = s.effort;
    const load = Math.min(1, effort);

    const note = Math.min(hi * sp.overRev, (lo + ((hi - lo) * v) / TOP_SPIN) * (1 + sp.loadBend * load));
    this.pitch.offset.setTargetAtTime(note, t, note > this.note ? sp.spool[0] : sp.spool[1]);
    this.note = note;

    const comp = Math.min(LEVEL_COMP_MAX, Math.max(LEVEL_COMP_MIN, (note / LEVEL_REF_HZ) ** -LEVEL_COMP));
    const rolling = clamp01(v / 8);
    const level = comp * sp.level[2] * (sp.level[0] + (1 - sp.level[0]) * rolling) * (sp.level[1] + (1 - sp.level[1]) * effort + 0.25 * s.regen);
    this.level.gain.setTargetAtTime(level, t, SMOOTH);
    this.drive.gain.setTargetAtTime(sp.drive[0] + sp.drive[1] * effort, t, SMOOTH);
    this.lowpass.frequency.setTargetAtTime(Math.min(12000, note * (sp.bright[0] + sp.bright[1] * effort)), t, SMOOTH);
    this.growlDepth.gain.setTargetAtTime(sp.growl[1] + sp.growl[2] * effort, t, SMOOTH * 2);
    this.inverterGain.gain.setTargetAtTime(sp.inverter[1] * load * (1 - 0.6 * clamp01(v / 40)), t, SMOOTH);
    this.gearGain.gain.setTargetAtTime(sp.gear[1] * (0.4 * load + s.regen) * clamp01(v / 4), t, SMOOTH * 2);
    this.airGain.gain.setTargetAtTime((sp.air[2] + sp.air[3] * effort) * (0.4 + 0.6 * rolling), t, SMOOTH);
  }
}
