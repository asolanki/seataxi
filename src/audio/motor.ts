import { clamp01, Nodes } from './nodes';

/**
 * The motor: what an EV's drivetrain sounds like from inside and just outside the car. A low,
 * smooth hum whose pitch rises with the wheels, a sub-octave under it for body, and a soft inverter
 * whine a couple of octaves up. Under regen (lift-off, braking) the whine comes forward a little and
 * falls with the car, fading out cleanly as it stops. Single speed: one continuous sweep, no gears,
 * no revs. Everything is low-passed hard so the energy sits below ~1.5 kHz; at speed the tyres and
 * wind do most of the work.
 *
 *   pitch ─┬─> hum ─> body (peaking) ─> lowpass ─> lowpass ─> am ─> level ──────────┐
 *          ├─> sub (½) ───────────────────────────────────────────> am             ├─> out
 *          └─> inverter whine (×4) ─> lowpass ─> whine level ─────────────────────── ┘
 *   torque ripple ─> am.gain
 *
 * Notes land on E (E2 at rest, E4 at top speed), the key of the chimes.
 */

/** What the motor hears each frame (CarAudio fills one, reused). */
export interface MotorState {
  /** Rear wheel surface speed, m/s. */
  spin: number;
  /** 0..1.5: pedal or drive torque, whichever is more; boost pushes past 1 (a stronger surge of the hum). */
  effort: number;
  /** 0..1: regenerative braking (lift-off and brake). */
  regen: number;
}

const NOTE_LO = 82.41; // E2 at a standstill…
const NOTE_HI = 329.63; // …E4 at TOP_SPIN
const TOP_SPIN = 56;
const OVER_REV = 1.1; // wheels spinning free in the air go a little past the top note
const SPOOL = 0.08; // s: pitch smoothing
const LOAD_BEND = 0.015; // pitch leans up under full load

const BODY_HZ = 220;
const BODY_Q = 0.9;
const BODY_DB = 5;
const CUTOFF_HZ = 600; // two cascaded lowpasses: 24 dB/oct above the larger of this…
const CUTOFF_HARMONIC = 3.5; // …and this multiple of the note (so the hum keeps its colour as it rises),
const CUTOFF_LOAD_HZ = 400; // opening this much more at full effort
const SUB_LEVEL = 0.55;
const RIPPLE_RATE = 0.8; // torque ripple (roughness buffer, ×40 Hz)
const RIPPLE = 0.03; // depth coasting…
const RIPPLE_LOAD = 0.1; // …extra at full effort

const WHINE_RATIO = 4;
const WHINE_CUTOFF_HZ = 1800;
const WHINE_LEVEL = 0.014;
const WHINE_REGEN = 2.2; // × the whine under full regen (lift-off, regen ~0.45, is ×1.5)
const WHINE_FADE_SPEED = 2; // m/s: the whine fades out below this, so a stop is clean

const LEVEL_REST = 0.12; // hum at a standstill (barely there, like a real EV)
const ROLL_SPEED = 6; // m/s: the hum reaches full level by here
const LEVEL_COAST = 0.4; // fraction of full effort while cruising light
const LEVEL_REGEN = 0.2; // extra under full regen
const SMOOTH = 0.05;
// Higher notes are louder to the ear; trim them so a cruise at 120 mph is about as loud as one at 30.
const LEVEL_REF_HZ = 150;
const LEVEL_COMP = 0.45;
const LEVEL_COMP_MIN = 0.5;
const LEVEL_COMP_MAX = 1.5;

/** The hum's waveform: a fundamental with a steep, smooth fall-off (no bright orders). */
function humWave(ctx: BaseAudioContext): PeriodicWave {
  const a = new Float32Array(13);
  for (let n = 1; n < a.length; n++) a[n] = n ** -2;
  a[2] = 0.4;
  a[3] = 0.16;
  return ctx.createPeriodicWave(new Float32Array(a.length), a);
}

export class Motor {
  private readonly pitch: ConstantSourceNode;
  private readonly lowpassA: BiquadFilterNode;
  private readonly lowpassB: BiquadFilterNode;
  private readonly rippleDepth: GainNode;
  private readonly level: GainNode;
  private readonly whine: GainNode;

  constructor(n: Nodes, out: AudioNode) {
    this.level = n.gain(0, out);
    const am = n.gain(1, this.level);
    this.lowpassB = n.filter('lowpass', CUTOFF_HZ, 0.6, am);
    this.lowpassA = n.filter('lowpass', CUTOFF_HZ, 0.6, this.lowpassB);
    const body = n.filter('peaking', BODY_HZ, BODY_Q, this.lowpassA, BODY_DB);

    this.pitch = n.constant(NOTE_LO);
    // One oscillator: a detuned pair beats, and with this few harmonics the beat is a loud wobble.
    this.pitch.connect(n.osc(humWave(n.ctx), 0, body).frequency);
    const sub = n.osc('sine', 0, n.gain(SUB_LEVEL, am));
    this.pitch.connect(n.gain(0.5, sub.frequency));

    this.whine = n.gain(0, out);
    const whine = n.osc('sine', 0, n.filter('lowpass', WHINE_CUTOFF_HZ, 0.7, this.whine));
    this.pitch.connect(n.gain(WHINE_RATIO, whine.frequency));

    this.rippleDepth = n.gain(RIPPLE, am.gain);
    n.loop(0.11, this.rippleDepth, n.rough, RIPPLE_RATE);
  }

  update(t: number, s: MotorState): void {
    const v = Math.abs(s.spin);
    const effort = s.effort;
    const load = Math.min(1, effort);

    const note = Math.min(NOTE_HI * OVER_REV, (NOTE_LO + ((NOTE_HI - NOTE_LO) * v) / TOP_SPIN) * (1 + LOAD_BEND * load));
    this.pitch.offset.setTargetAtTime(note, t, SPOOL);

    const comp = Math.min(LEVEL_COMP_MAX, Math.max(LEVEL_COMP_MIN, (note / LEVEL_REF_HZ) ** -LEVEL_COMP));
    const rolling = clamp01(v / ROLL_SPEED);
    const drive = LEVEL_COAST + (1 - LEVEL_COAST) * effort + LEVEL_REGEN * s.regen;
    this.level.gain.setTargetAtTime(comp * (LEVEL_REST + (1 - LEVEL_REST) * rolling) * drive, t, SMOOTH);
    const cutoff = Math.max(CUTOFF_HZ, note * CUTOFF_HARMONIC) + CUTOFF_LOAD_HZ * load;
    this.lowpassA.frequency.setTargetAtTime(cutoff, t, SMOOTH);
    this.lowpassB.frequency.setTargetAtTime(cutoff, t, SMOOTH);
    this.rippleDepth.gain.setTargetAtTime(RIPPLE + RIPPLE_LOAD * load, t, SMOOTH * 2);
    const whine = WHINE_LEVEL * comp * clamp01(v / WHINE_FADE_SPEED) * (0.6 + 0.4 * load) * (1 + (WHINE_REGEN - 1) * s.regen);
    this.whine.gain.setTargetAtTime(whine, t, SMOOTH);
  }
}
