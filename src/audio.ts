import { Boost } from './audio/boost';
import { Impacts, type ImpactKind } from './audio/impacts';
import { DEFAULT_VOICE, Motor, type MotorState, type MotorVoice } from './audio/motor';
import { clamp01, dispose, Nodes } from './audio/nodes';
import { Road, type RoadState } from './audio/road';

/**
 * Synthesized robotaxi audio: everything is generated with the Web Audio API at runtime, no samples.
 * - Motor (audio/motor.ts): a pitched voice with weight, following the rear wheels through a gear
 *   table, growling under load and whining on regen. Three voices, picked in Settings.
 * - Road (audio/road.ts): tire roar, rumble, wind, pavement joints, squeal, wall scrape, rain.
 * - Boost (audio/boost.ts) and collisions by kind (audio/impacts.ts).
 * - Chimes, bounty blips and honks (here).
 * Graph: motor / road / fx buses → glue compressor → master (volume, mute) → soft clipper → out.
 * A voice preview bypasses the mute (the menu pauses, and pausing mutes) on its own gain.
 * update() steers persistent nodes with setTargetAtTime and allocates nothing.
 */

export interface DriveSound {
  /** m/s, 0..56 (top speed ~56 m/s). */
  speed: number;
  /** m/s of sideways tire slip at the rear axle (0 when gripping, 5-20 when sliding/drifting). */
  slipSpeed: number;
  /** Handbrake drift active. */
  drifting: boolean;
  /** At least one wheel on the ground. */
  grounded: boolean;
  /** Motor load, -1..1: drive torque positive, regen negative. */
  torque: number;
  /** 0..1 accelerator pedal (defaults to positive torque). */
  throttle?: number;
  /** 0..1 rainfall (the bed of rain on the roof and the street). */
  rain: number;
  /** 0..1 street wetness: tires hiss on wet pavement, louder with speed. */
  wet: number;
  /**
   * OVERRIDE boost held (the meter gated it on). The boost layer ignites on the rising edge,
   * roars while true and lets go with a vent on the falling edge.
   */
  boosting?: boolean;
  /** All wheels off the ground for real (a jump, not a bump). Holds the gear; wind takes over. */
  airborne?: boolean;
  /** Rear wheel surface speed (m/s): equals speed on the ground, free-revs in the air. Defaults to speed. */
  wheelSpin?: number;
  /** 0..1 while sliding along a wall: the scrape loop. */
  scrape?: number;
}

type ChimeKind = 'pickup' | 'dropoff' | 'tick' | 'gameover' | 'start' | 'warning' | 'disengage';

/** Bounty blips climb a major pentatonic with the streak multiplier (×1 … ×5). */
const BOUNTY_STEPS = [0, 2, 4, 7, 9];
const BOUNTY_HZ = 880; // A5

const MASTER_GAIN = 0.6;
const MUTE_TIME = 0.08; // setTargetAtTime time constant for mute/unmute
// Soft clipper after the master: linear up to CLIP_KNEE of full scale, then bends smoothly to CLIP_CEIL.
// It reads its input at half scale, so it never hard-clips below 2× full scale.
const CLIP_KNEE = 0.7;
const CLIP_CEIL = 0.97;
const MOTOR_BUS = 0.25;
const ROAD_BUS = 0.22;
const FX_BUS = 0.4;
const BOOST_DUCK = 0.75; // road while boosting, so the boost and the motor own the mix
const AIR_WIND = 1.35; // wind in the air, where it is all there is
const PREVIEW_SECONDS = 1.9;

const HONK_HZ = 392; // G4, with a B♭4 partner
const HONK_GAIN = 0.06;
const HONK_MIN_INTERVAL = 1.2; // s: a block of angry drivers still reads as a few horns
const CHIME_GAIN = 0.3;

export class CarAudio {
  private ctx: AudioContext | null = null;
  private master!: GainNode;
  private preview!: GainNode;
  private bus!: DynamicsCompressorNode;
  private n!: Nodes;
  private motorBus!: GainNode;
  private roadBus!: GainNode;
  private fxBus!: GainNode;
  private motor!: Motor;
  private road!: Road;
  private boost!: Boost;
  private impacts!: Impacts;
  private readonly ms: MotorState = { spin: 0, effort: 0, regen: 0, grounded: true };
  private readonly rs: RoadState = { speed: 0, grounded: true, slip: 0, drifting: false, scrape: 0, rain: 0, wet: 0 };
  private voiceId: MotorVoice = DEFAULT_VOICE;
  private previewStart = -Infinity;
  private lastHonk = -Infinity;
  private isMuted = false;
  private volume = 1;

  start(): void {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') void this.ctx.resume();
      return;
    }
    const ctx = new AudioContext();
    this.ctx = ctx;
    const n = new Nodes(ctx);
    this.n = n;

    const clip = ctx.createWaveShaper();
    const curve = new Float32Array(2049);
    for (let i = 0; i < curve.length; i++) {
      const x = (i / 1024 - 1) * 2;
      const a = Math.abs(x);
      curve[i] = Math.sign(x) * (a < CLIP_KNEE ? a : CLIP_KNEE + (CLIP_CEIL - CLIP_KNEE) * Math.tanh((a - CLIP_KNEE) / (CLIP_CEIL - CLIP_KNEE)));
    }
    clip.curve = curve;
    clip.oversample = '2x';
    clip.connect(ctx.destination);
    n.count++;
    this.master = n.gain(this.masterLevel(), clip);
    this.preview = n.gain(0, clip);
    this.bus = ctx.createDynamicsCompressor();
    this.bus.threshold.value = -16;
    this.bus.knee.value = 8;
    this.bus.ratio.value = 4;
    this.bus.attack.value = 0.003;
    this.bus.release.value = 0.15;
    this.bus.connect(this.master);
    n.count++;

    this.motorBus = n.gain(MOTOR_BUS, this.bus);
    this.motorBus.connect(this.preview);
    this.roadBus = n.gain(ROAD_BUS, this.bus);
    this.fxBus = n.gain(FX_BUS, this.bus);
    this.motor = new Motor(n, this.motorBus, this.voiceId);
    this.road = new Road(n, this.roadBus, this.fxBus);
    this.boost = new Boost(n, this.fxBus);
    this.impacts = new Impacts(ctx, this.fxBus);
  }

  /** Persistent nodes in the graph (one-shots excluded). */
  get nodeCount(): number {
    return this.ctx ? this.n.count : 0;
  }

  // dt drives the joint spacing; everything else is smoothed on the audio clock.
  update(dt: number, s: DriveSound): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const t = ctx.currentTime;
    const speed = Math.abs(s.speed);
    const boosting = s.boosting === true;
    const airborne = s.airborne === true;

    const ms = this.ms;
    const p = t - this.previewStart;
    if (p < PREVIEW_SECONDS) {
      // Voice preview: a launch through two gears, then a lift-off.
      const rev = p < 1.2;
      ms.spin = rev ? 32 * (p / 1.2) ** 0.85 : 32 - 14 * (p - 1.2);
      ms.effort = rev ? 1 : 0;
      ms.regen = rev ? 0 : 0.45;
      ms.grounded = true;
    } else {
      const drive = Math.max(0, s.torque);
      ms.spin = s.wheelSpin ?? speed;
      ms.effort = boosting ? 1.2 : Math.max(drive, s.throttle ?? drive);
      ms.regen = clamp01(-s.torque);
      ms.grounded = s.grounded && !airborne;
    }
    this.motor.update(t, ms);

    const rs = this.rs;
    rs.speed = speed;
    rs.grounded = s.grounded;
    rs.slip = s.slipSpeed;
    rs.drifting = s.drifting;
    rs.scrape = s.scrape ?? 0;
    rs.rain = s.rain;
    rs.wet = s.wet;
    this.road.update(t, dt, rs);
    this.boost.update(t, boosting, speed);
    this.roadBus.gain.setTargetAtTime(ROAD_BUS * (boosting ? BOOST_DUCK : 1) * (airborne ? AIR_WIND : 1), t, 0.1);
  }

  /** A collision: strength 0..1, by what was hit (a bare call is a wall). */
  impact(strength: number, kind: ImpactKind = 'wall'): void {
    if (this.ctx) this.impacts.play(kind, strength, this.ctx.currentTime);
  }

  get voice(): MotorVoice {
    return this.voiceId;
  }

  /** Pick the motor voice (crossfaded, so switching mid-drive does not click). */
  setVoice(voice: MotorVoice): void {
    this.voiceId = voice;
    if (this.ctx) this.motor.setVoice(voice, this.ctx.currentTime);
  }

  /** Play the motor alone for a moment, past the pause mute: the Settings menu's audition. */
  previewVoice(): void {
    const ctx = this.ctx;
    if (!ctx || !this.isMuted) return;
    const t = ctx.currentTime + 0.15; // after the voice swap
    this.previewStart = t;
    const g = this.preview.gain;
    g.cancelScheduledValues(ctx.currentTime);
    g.setTargetAtTime(this.masterLevel(true), t, 0.02);
    g.setTargetAtTime(0, t + PREVIEW_SECONDS - 0.2, 0.06);
  }

  chime(kind: ChimeKind): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const t = ctx.currentTime + 0.01;
    switch (kind) {
      case 'pickup':
        this.bell(659.25, t, 0.35); // E5
        this.bell(987.77, t + 0.1, 0.5); // B5
        break;
      case 'dropoff':
        this.bell(783.99, t, 0.3); // G5
        this.bell(987.77, t + 0.08, 0.3); // B5
        this.bell(1318.5, t + 0.16, 0.6); // E6
        break;
      case 'tick':
        this.beep('square', 1500, t, 0.03, 0.25);
        break;
      case 'warning':
        this.beep('sine', 620, t, 0.12, 0.8);
        this.beep('sine', 620, t + 0.18, 0.12, 0.8);
        break;
      case 'start': {
        const env = this.gain(0, this.bus);
        env.gain.setValueAtTime(0, t);
        env.gain.linearRampToValueAtTime(CHIME_GAIN * 0.7, t + 0.05);
        env.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
        const sweep = this.osc('triangle', 260, env, t);
        sweep.frequency.exponentialRampToValueAtTime(1040, t + 0.4);
        dispose(sweep, t + 0.55, [env]);
        this.bell(1046.5, t + 0.38, 0.6); // C6
        break;
      }
      case 'disengage':
        this.beep('sawtooth', 196, t, 0.16, 0.45);
        this.beep('sawtooth', 147, t + 0.14, 0.3, 0.45);
        break;
      case 'gameover':
        this.bell(523.25, t, 0.5); // C5
        this.bell(415.3, t + 0.22, 0.5); // Ab4
        this.bell(329.63, t + 0.44, 1.0); // E4
        break;
    }
  }

  /** A clip was sold as training data: a bright two-note blip, higher the longer the streak. */
  bounty(multiplier: number): void {
    if (!this.ctx) return;
    const t = this.ctx.currentTime + 0.005;
    const hz = BOUNTY_HZ * 2 ** (BOUNTY_STEPS[Math.min(BOUNTY_STEPS.length - 1, multiplier - 1)] / 12);
    this.bell(hz, t, 0.22);
    this.bell(hz * 1.5, t + 0.06, 0.3);
  }

  /** Somebody honked at the taxi: a two-tone car horn, through a lowpass so it sounds a block away. */
  honk(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const t = ctx.currentTime + 0.01;
    if (t - this.lastHonk < HONK_MIN_INTERVAL) return;
    this.lastHonk = t;
    const dur = 0.28 + Math.random() * 0.35;
    const env = this.gain(0, this.bus);
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(HONK_GAIN, t + 0.015);
    env.gain.setTargetAtTime(0, t + dur, 0.03);
    const lp = this.filter('lowpass', 1800, 0.7, env);
    const a = this.osc('square', HONK_HZ, lp, t);
    const b = this.osc('square', HONK_HZ * 1.19, lp, t); // a minor third: the classic two-tone horn
    dispose(a, t + dur + 0.3, []);
    dispose(b, t + dur + 0.3, [lp, env]);
  }

  setMuted(muted: boolean): void {
    this.isMuted = muted;
    this.applyGain();
  }

  /** Master volume, 0..1 (the menu's slider). */
  setVolume(volume: number): void {
    this.volume = volume;
    this.applyGain();
  }

  /** The clipper reads its input at half scale, so every path into it carries a factor of 0.5. */
  private masterLevel(ignoreMute = false): number {
    return (this.isMuted && !ignoreMute ? 0 : MASTER_GAIN * this.volume) * 0.5;
  }

  private applyGain(): void {
    if (this.ctx) this.master.gain.setTargetAtTime(this.masterLevel(), this.ctx.currentTime, MUTE_TIME);
  }

  get muted(): boolean {
    return this.isMuted;
  }

  /** Two-operator FM bell: modulator at 3.5× carrier, index decaying faster than amplitude. */
  private bell(hz: number, t: number, dur: number): void {
    const ctx = this.ctx!;
    const env = this.gain(0, this.bus);
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(CHIME_GAIN, t + 0.005);
    env.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    const carrier = this.osc('sine', hz, env, t);
    const index = ctx.createGain();
    index.gain.setValueAtTime(hz * 1.2, t);
    index.gain.exponentialRampToValueAtTime(hz * 0.05, t + dur * 0.6);
    index.connect(carrier.frequency);
    const mod = this.osc('sine', hz * 3.5, index, t);
    dispose(carrier, t + dur + 0.05, [env]);
    dispose(mod, t + dur + 0.05, [index]);
  }

  private beep(type: OscillatorType, hz: number, t: number, dur: number, level: number): void {
    const env = this.gain(0, this.bus);
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(CHIME_GAIN * level, t + 0.004);
    env.gain.setTargetAtTime(0, t + dur * 0.6, dur * 0.2);
    const o = this.osc(type, hz, env, t);
    dispose(o, t + dur * 2, [env]);
  }

  // One-shot builders (not counted in nodeCount: they disconnect themselves when done).
  private gain(value: number, dest: AudioNode): GainNode {
    const g = this.ctx!.createGain();
    g.gain.value = value;
    g.connect(dest);
    return g;
  }

  private filter(type: BiquadFilterType, hz: number, q: number, dest: AudioNode): BiquadFilterNode {
    const f = this.ctx!.createBiquadFilter();
    f.type = type;
    f.frequency.value = hz;
    f.Q.value = q;
    f.connect(dest);
    return f;
  }

  private osc(type: OscillatorType, hz: number, dest: AudioNode, when: number): OscillatorNode {
    const o = this.ctx!.createOscillator();
    o.type = type;
    o.frequency.value = hz;
    o.connect(dest);
    o.start(when);
    return o;
  }
}
