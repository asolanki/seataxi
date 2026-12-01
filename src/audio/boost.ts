import { clamp01, dispose, NOISE_SECONDS, Nodes, Rng } from './nodes';

/**
 * OVERRIDE boost, on top of the motor (which takes the boost as effort past full throttle). The
 * ignition is a WHUMP (a sine dropping two octaves, E3 → E1, with a crack of noise), the sustain a
 * roar of noise whose filters open with speed, and the release a venting PSSH. Edge sounds are
 * rate-limited so tapping cannot machine-gun them.
 */

const ATTACK = 0.03;
const RELEASE = 0.14;
const ROAR_HZ_LO = 520;
const ROAR_HZ_HI = 2400;
const ROAR_TOP_SPEED = 56;
const ROAR_Q = 0.9;
const ROAR_GAIN = 0.22;
const AIR_HZ = 6200;
const AIR_GAIN = 0.06;
const RUMBLE_HZ = 95;
const RUMBLE_Q = 2.2;
const RUMBLE_GAIN = 0.4;
const WHUMP_HZ = 164.81; // E3…
const WHUMP_END_HZ = 41.2; // …down to E1
const WHUMP_DUR = 0.25;
const WHUMP_GAIN = 0.6;
const CRACK_HZ = 900;
const CRACK_GAIN = 0.35;
const CRACK_DUR = 0.2;
const IGNITE_MIN = 0.35;
const PSSH_HZ_HI = 2800;
const PSSH_HZ_LO = 700;
const PSSH_GAIN = 0.24;
const PSSH_DUR = 0.4;
const PSSH_MIN = 0.2;
const SMOOTH = 0.12;

export class Boost {
  private readonly gain: GainNode;
  private readonly band: BiquadFilterNode;
  private readonly air: BiquadFilterNode;
  private readonly rng = new Rng(9);
  private on = false;
  private lastIgnite = -Infinity;
  private lastVent = -Infinity;

  constructor(private readonly n: Nodes, private readonly out: AudioNode) {
    this.gain = n.gain(0, out);
    this.band = n.filter('bandpass', ROAR_HZ_LO, ROAR_Q, n.gain(ROAR_GAIN, this.gain));
    n.loop(NOISE_SECONDS * 0.09, this.band);
    this.air = n.filter('highpass', AIR_HZ * 0.55, 0.7, n.gain(AIR_GAIN, this.gain));
    n.loop(NOISE_SECONDS * 0.22, this.air);
    n.loop(NOISE_SECONDS * 0.42, n.filter('lowpass', RUMBLE_HZ, RUMBLE_Q, n.gain(RUMBLE_GAIN, this.gain)));
  }

  update(t: number, boosting: boolean, speed: number): void {
    if (boosting !== this.on) {
      this.on = boosting;
      if (boosting) this.ignite(t);
      else this.vent(t);
    }
    const f = clamp01(speed / ROAR_TOP_SPEED);
    this.gain.gain.setTargetAtTime(boosting ? 1 : 0, t, boosting ? ATTACK : RELEASE);
    this.band.frequency.setTargetAtTime(ROAR_HZ_LO + (ROAR_HZ_HI - ROAR_HZ_LO) * f, t, SMOOTH);
    this.air.frequency.setTargetAtTime(AIR_HZ * (0.55 + 0.45 * f), t, SMOOTH);
  }

  private ignite(t: number): void {
    if (t - this.lastIgnite < IGNITE_MIN) return;
    this.lastIgnite = t;
    const ctx = this.n.ctx;
    const env = ctx.createGain();
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(WHUMP_GAIN, t + 0.012);
    env.gain.exponentialRampToValueAtTime(0.0001, t + WHUMP_DUR + 0.2);
    env.connect(this.out);
    const body = ctx.createOscillator();
    body.frequency.setValueAtTime(WHUMP_HZ, t);
    body.frequency.exponentialRampToValueAtTime(WHUMP_END_HZ, t + WHUMP_DUR);
    body.connect(env);
    const gritEnv = ctx.createGain();
    gritEnv.gain.value = 0.22;
    gritEnv.connect(env);
    const grit = ctx.createOscillator();
    grit.type = 'triangle';
    grit.frequency.setValueAtTime(WHUMP_HZ * 2, t);
    grit.frequency.exponentialRampToValueAtTime(WHUMP_END_HZ * 2, t + WHUMP_DUR);
    grit.connect(gritEnv);
    body.start(t);
    grit.start(t);
    dispose(body, t + WHUMP_DUR + 0.25, [env]);
    dispose(grit, t + WHUMP_DUR + 0.25, [gritEnv]);
    this.noiseBurst(t, 'lowpass', CRACK_HZ, CRACK_HZ, CRACK_GAIN, CRACK_DUR);
  }

  private vent(t: number): void {
    if (t - this.lastVent < PSSH_MIN) return;
    this.lastVent = t;
    this.noiseBurst(t, 'highpass', PSSH_HZ_HI, PSSH_HZ_LO, PSSH_GAIN, PSSH_DUR);
  }

  private noiseBurst(t: number, type: BiquadFilterType, from: number, to: number, level: number, dur: number): void {
    const ctx = this.n.ctx;
    const env = ctx.createGain();
    env.gain.setValueAtTime(level, t);
    env.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    env.connect(this.out);
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.Q.value = 0.7;
    f.frequency.setValueAtTime(from, t);
    if (to !== from) f.frequency.exponentialRampToValueAtTime(to, t + dur);
    f.connect(env);
    const src = ctx.createBufferSource();
    src.buffer = this.n.noise;
    src.connect(f);
    src.start(t, this.rng.next() * (NOISE_SECONDS - dur - 0.1));
    dispose(src, t + dur + 0.05, [f, env]);
  }
}
