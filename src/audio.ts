/**
 * Synthesized car audio: everything is generated with the Web Audio API at runtime.
 * Continuous layers (motor whine, road rumble, wind, tire squeal) are built once and
 * steered per frame with setTargetAtTime; one-shots (impacts, chimes) create short-lived
 * nodes that disconnect themselves when they end.
 * Graph: layers → DynamicsCompressor → master gain → destination.
 */

export interface DriveSound {
  /** m/s, 0..56 (top speed ~56 m/s). */
  speed: number;
  /** 0..1 accelerator. */
  throttle: number;
  /** m/s of sideways tire slip at the rear axle (0 when gripping, 5-20 when sliding/drifting). */
  slipSpeed: number;
  /** Handbrake drift active. */
  drifting: boolean;
  /** At least one wheel on the ground. */
  grounded: boolean;
}

type ChimeKind = 'pickup' | 'dropoff' | 'tick' | 'gameover' | 'start' | 'warning';

const MASTER_GAIN = 0.6;
const MUTE_TIME = 0.08; // setTargetAtTime time constant for mute/unmute
const SMOOTH = 0.06; // time constant for continuous layer parameters
const TOP_SPEED = 56;
const NOISE_SECONDS = 2;

// Motor whine: triangle fundamental + sine an octave up, slightly detuned for a soft beat.
const MOTOR_IDLE_HZ = 90;
const MOTOR_TOP_HZ = 900;
const MOTOR_PITCH_CURVE = 0.85; // <1 rises faster at low speed, like a single-gear EV
const MOTOR_DETUNE_CENTS = 9;
const MOTOR_IDLE_GAIN = 0.025;
const MOTOR_SPEED_GAIN = 0.07;
const MOTOR_THROTTLE_GAIN = 0.05;
const MOTOR_OCTAVE_MIX = 0.35;
const MOTOR_CUTOFF_IDLE = 350;
const MOTOR_CUTOFF_TOP = 2600;
const MOTOR_CUTOFF_THROTTLE = 700;

const ROAD_CUTOFF = 300;
const ROAD_GAIN = 0.22;
const WIND_HZ = 1400;
const WIND_Q = 0.7;
const WIND_GAIN = 0.16;

const SQUEAL_HZ = 1800;
const SQUEAL_HZ_PER_SLIP = 30; // slides get a touch higher-pitched as they get wilder
const SQUEAL_Q = 9;
const SQUEAL_LFO_HZ = 7;
const SQUEAL_LFO_DEPTH = 140;
const SQUEAL_MIN_SLIP = 3;
const SQUEAL_FULL_SLIP = 12;
const SQUEAL_GAIN = 0.12;
const SQUEAL_DRIFT_BOOST = 1.6;
const SQUEAL_ATTACK = 0.05;
const SQUEAL_RELEASE = 0.025;

const IMPACT_MIN_INTERVAL = 0.125; // ~8 per second max
const IMPACT_NOISE_GAIN = 0.7;
const IMPACT_THUMP_GAIN = 0.9;
const IMPACT_CUTOFF_MIN = 400;
const IMPACT_CUTOFF_MAX = 5000;
const IMPACT_THUMP_HZ = 85;
const IMPACT_THUMP_END_HZ = 45;

const CHIME_GAIN = 0.22;

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

export class CarAudio {
  private ctx: AudioContext | null = null;
  private master!: GainNode;
  private bus!: DynamicsCompressorNode;
  private noise!: AudioBuffer;
  private motorLow!: OscillatorNode;
  private motorHigh!: OscillatorNode;
  private motorFilter!: BiquadFilterNode;
  private motorGain!: GainNode;
  private roadGain!: GainNode;
  private windGain!: GainNode;
  private squealFilter!: BiquadFilterNode;
  private squealGain!: GainNode;
  private lastImpact = -Infinity;
  private isMuted = false;

  start(): void {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') void this.ctx.resume();
      return;
    }
    const ctx = new AudioContext();
    this.ctx = ctx;

    this.master = ctx.createGain();
    this.master.gain.value = this.isMuted ? 0 : MASTER_GAIN;
    this.master.connect(ctx.destination);
    this.bus = ctx.createDynamicsCompressor();
    this.bus.threshold.value = -18;
    this.bus.ratio.value = 4;
    this.bus.connect(this.master);

    this.noise = ctx.createBuffer(1, ctx.sampleRate * NOISE_SECONDS, ctx.sampleRate);
    const data = this.noise.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;

    // Motor whine.
    this.motorFilter = ctx.createBiquadFilter();
    this.motorFilter.type = 'lowpass';
    this.motorFilter.frequency.value = MOTOR_CUTOFF_IDLE;
    this.motorGain = this.gain(0, this.bus);
    this.motorFilter.connect(this.motorGain);
    this.motorLow = this.osc('triangle', MOTOR_IDLE_HZ, this.motorFilter);
    const octaveMix = this.gain(MOTOR_OCTAVE_MIX, this.motorFilter);
    this.motorHigh = this.osc('sine', MOTOR_IDLE_HZ * 2, octaveMix);
    this.motorHigh.detune.value = MOTOR_DETUNE_CENTS;

    // Road rumble and wind: separate loops of the same buffer at different offsets so they don't correlate.
    this.roadGain = this.gain(0, this.bus);
    this.noiseLoop(0, this.filter('lowpass', ROAD_CUTOFF, 0.7, this.roadGain));
    this.windGain = this.gain(0, this.bus);
    this.noiseLoop(NOISE_SECONDS / 3, this.filter('bandpass', WIND_HZ, WIND_Q, this.windGain));

    // Tire squeal: resonant bandpass with an LFO wobbling its center.
    this.squealGain = this.gain(0, this.bus);
    this.squealFilter = this.filter('bandpass', SQUEAL_HZ, SQUEAL_Q, this.squealGain);
    this.noiseLoop((NOISE_SECONDS * 2) / 3, this.squealFilter);
    const lfoDepth = this.gain(SQUEAL_LFO_DEPTH, this.squealFilter.frequency);
    this.osc('sine', SQUEAL_LFO_HZ, lfoDepth);
  }

  // dt is unused: setTargetAtTime already smooths frame-rate independently on the audio clock.
  update(_dt: number, s: DriveSound): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const t = ctx.currentTime;
    const f = clamp01(Math.abs(s.speed) / TOP_SPEED);
    const throttle = clamp01(s.throttle);

    const hz = MOTOR_IDLE_HZ + (MOTOR_TOP_HZ - MOTOR_IDLE_HZ) * f ** MOTOR_PITCH_CURVE;
    this.motorLow.frequency.setTargetAtTime(hz, t, SMOOTH);
    this.motorHigh.frequency.setTargetAtTime(hz * 2, t, SMOOTH);
    const cutoff =
      MOTOR_CUTOFF_IDLE + (MOTOR_CUTOFF_TOP - MOTOR_CUTOFF_IDLE) * f + MOTOR_CUTOFF_THROTTLE * throttle;
    this.motorFilter.frequency.setTargetAtTime(cutoff, t, SMOOTH);
    const motor = MOTOR_IDLE_GAIN + MOTOR_SPEED_GAIN * f + MOTOR_THROTTLE_GAIN * throttle;
    this.motorGain.gain.setTargetAtTime(motor, t, SMOOTH);

    this.roadGain.gain.setTargetAtTime(s.grounded ? ROAD_GAIN * f : 0, t, SMOOTH);
    this.windGain.gain.setTargetAtTime(WIND_GAIN * f * f, t, SMOOTH);

    const slip = s.grounded ? clamp01((s.slipSpeed - SQUEAL_MIN_SLIP) / (SQUEAL_FULL_SLIP - SQUEAL_MIN_SLIP)) : 0;
    const squeal = Math.min(1, slip * (s.drifting ? SQUEAL_DRIFT_BOOST : 1)) * SQUEAL_GAIN;
    const current = this.squealGain.gain.value;
    this.squealGain.gain.setTargetAtTime(squeal, t, squeal > current ? SQUEAL_ATTACK : SQUEAL_RELEASE);
    this.squealFilter.frequency.setTargetAtTime(SQUEAL_HZ + SQUEAL_HZ_PER_SLIP * Math.max(0, s.slipSpeed), t, SMOOTH);
  }

  impact(strength: number): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const t = ctx.currentTime;
    if (t - this.lastImpact < IMPACT_MIN_INTERVAL) return;
    this.lastImpact = t;
    const k = clamp01(strength);
    if (k <= 0) return;

    // Noise crack, brighter for harder hits.
    const env = this.gain(0, this.bus);
    env.gain.setValueAtTime(IMPACT_NOISE_GAIN * k, t);
    env.gain.exponentialRampToValueAtTime(0.0001, t + 0.12 + 0.15 * k);
    const lp = this.filter('lowpass', IMPACT_CUTOFF_MIN + (IMPACT_CUTOFF_MAX - IMPACT_CUTOFF_MIN) * k, 0.8, env);
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    src.connect(lp);
    src.start(t, Math.random() * (NOISE_SECONDS - 0.5));
    this.disposeAt(src, t + 0.35, [lp, env]);

    // Body thump with a falling pitch.
    const thumpEnv = this.gain(0, this.bus);
    thumpEnv.gain.setValueAtTime(IMPACT_THUMP_GAIN * k, t);
    thumpEnv.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
    const thump = this.osc('sine', IMPACT_THUMP_HZ, thumpEnv, t);
    thump.frequency.exponentialRampToValueAtTime(IMPACT_THUMP_END_HZ, t + 0.2);
    this.disposeAt(thump, t + 0.3, [thumpEnv]);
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
        this.disposeAt(sweep, t + 0.55, [env]);
        this.bell(1046.5, t + 0.38, 0.6); // C6
        break;
      }
      case 'gameover':
        this.bell(523.25, t, 0.5); // C5
        this.bell(415.3, t + 0.22, 0.5); // Ab4
        this.bell(329.63, t + 0.44, 1.0); // E4
        break;
    }
  }

  setMuted(muted: boolean): void {
    this.isMuted = muted;
    if (this.ctx) this.master.gain.setTargetAtTime(muted ? 0 : MASTER_GAIN, this.ctx.currentTime, MUTE_TIME);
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
    this.disposeAt(carrier, t + dur + 0.05, [env]);
    this.disposeAt(mod, t + dur + 0.05, [index]);
  }

  private beep(type: OscillatorType, hz: number, t: number, dur: number, level: number): void {
    const env = this.gain(0, this.bus);
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(CHIME_GAIN * level, t + 0.004);
    env.gain.setTargetAtTime(0, t + dur * 0.6, dur * 0.2);
    const o = this.osc(type, hz, env, t);
    this.disposeAt(o, t + dur * 2, [env]);
  }

  private gain(value: number, dest: AudioNode | AudioParam): GainNode {
    const g = this.ctx!.createGain();
    g.gain.value = value;
    if (dest instanceof AudioNode) g.connect(dest);
    else g.connect(dest);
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

  private osc(type: OscillatorType, hz: number, dest: AudioNode, when = 0): OscillatorNode {
    const o = this.ctx!.createOscillator();
    o.type = type;
    o.frequency.value = hz;
    o.connect(dest);
    o.start(when);
    return o;
  }

  private noiseLoop(offset: number, dest: AudioNode): void {
    const src = this.ctx!.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    src.connect(dest);
    src.start(0, offset);
  }

  /** Stop a one-shot source at `when` and disconnect its private chain once it has ended. */
  private disposeAt(src: AudioScheduledSourceNode, when: number, chain: AudioNode[]): void {
    src.stop(when);
    src.onended = () => {
      src.disconnect();
      for (const n of chain) n.disconnect();
    };
  }
}
