import { clamp01, NOISE_SECONDS, Nodes, Rng } from './nodes';

/**
 * Everything the road and the air make: tire roar and rumble, wind (with slow gusts), thumps over
 * pavement joints (front then rear axle), rain and wet-tire spray on the road bus; tire squeal and
 * the wall-scrape grind on the effects bus. Built once, steered per frame with setTargetAtTime;
 * joint thumps are scheduled on one persistent envelope, so nothing is created while driving.
 */

export interface RoadState {
  speed: number;
  grounded: boolean;
  /** Rear-axle slip (m/s). */
  slip: number;
  drifting: boolean;
  /** 0..1 sliding along a wall. */
  scrape: number;
  rain: number;
  wet: number;
}

const TOP_SPEED = 56;
const SMOOTH = 0.06;

const TIRE_HZ_LO = 380; // tire roar band centre, rising with speed…
const TIRE_HZ_HI = 1050;
const TIRE_Q = 0.7;
const TIRE_GAIN = 0.16;
const RUMBLE_HZ = 170;
const RUMBLE_GAIN = 0.32;
const WIND_HZ_LO = 650;
const WIND_HZ_HI = 2300;
const WIND_Q = 0.6;
const WIND_GAIN = 0.2;
const GUST_HZ = 0.23;
const GUST_DEPTH = 0.3; // fraction of the wind level

// Joints: expansion gaps every few metres, felt as a pair (front axle, then rear one wheelbase later).
const JOINT_MIN = 6; // m between joints…
const JOINT_SPREAD = 9; // …plus up to this
const WHEELBASE = 2.7;
const JOINT_GAIN = 0.5;
const JOINT_HZ = 61.7; // B1
const JOINT_DECAY = 0.035;

// Squeal: noise through two narrow bands a fifth apart (E6, B6) and a broad scrub band, chattering
// at stick-slip rate. Bends up as the slide gets wilder; never a sine.
const SQUEAL_HZ_A = 1318.5;
const SQUEAL_HZ_B = 1975.5;
const SQUEAL_BEND = 0.006; // fraction per m/s of slip
const SQUEAL_WOBBLE_HZ = 6.5;
const SQUEAL_WOBBLE = 0.025; // fraction
const SQUEAL_CHATTER_RATE = 0.8; // roughness playback (×40 Hz)
const SQUEAL_MIN_SLIP = 3;
const SQUEAL_FULL_SLIP = 12;
const SQUEAL_GAIN = 1.2;
const SQUEAL_DRIFT_BOOST = 1.5;
const SQUEAL_ATTACK = 0.04;
const SQUEAL_RELEASE = 0.03;

// Wall scrape: metal on concrete. Inharmonic panel bands plus a spark hiss, grinding at a slow rough rate.
const SCRAPE_BANDS: readonly (readonly [number, number, number])[] = [[640, 9, 1], [1370, 11, 0.8], [2890, 8, 0.6]];
const SCRAPE_SPARK_HZ = 5200;
const SCRAPE_GAIN = 0.9;
const SCRAPE_GRIND_RATE = 0.45;

const RAIN_HISS_HZ = 5200;
const RAIN_PATTER_HZ = 1100;
const RAIN_GAIN = 0.05;
const SPRAY_HZ = 3200;
const SPRAY_GAIN = 0.12;

export class Road {
  private readonly tireBand: BiquadFilterNode;
  private readonly tireGain: GainNode;
  private readonly rumbleGain: GainNode;
  private readonly windBand: BiquadFilterNode;
  private readonly windGain: GainNode;
  private readonly gustDepth: GainNode;
  private readonly jointEnv: GainNode;
  private readonly squealA: BiquadFilterNode;
  private readonly squealB: BiquadFilterNode;
  private readonly squealGain: GainNode;
  private readonly scrapeGain: GainNode;
  private readonly rainGain: GainNode;
  private readonly sprayGain: GainNode;
  private readonly rng = new Rng(31);
  private travelled = 0;
  private nextJoint = JOINT_MIN;

  constructor(n: Nodes, road: AudioNode, fx: AudioNode) {
    this.tireGain = n.gain(0, road);
    this.tireBand = n.filter('bandpass', TIRE_HZ_LO, TIRE_Q, this.tireGain);
    n.loop(NOISE_SECONDS / 2, this.tireBand);
    this.rumbleGain = n.gain(0, road);
    n.loop(0, n.filter('lowpass', RUMBLE_HZ, 0.9, this.rumbleGain));
    this.windGain = n.gain(0, road);
    this.windBand = n.filter('bandpass', WIND_HZ_LO, WIND_Q, this.windGain);
    n.loop(NOISE_SECONDS / 3, this.windBand);
    this.gustDepth = n.gain(0, this.windGain.gain);
    n.osc('sine', GUST_HZ, this.gustDepth);

    // Joint thump: a low sine and a puff of low noise under one envelope.
    this.jointEnv = n.gain(0, road);
    n.osc('sine', JOINT_HZ, this.jointEnv);
    n.loop(NOISE_SECONDS * 0.7, n.filter('lowpass', 240, 0.7, n.gain(1.6, this.jointEnv)));

    this.squealGain = n.gain(0, fx);
    const chatter = n.gain(0.65, this.squealGain);
    n.loop(0.3, n.gain(0.35, chatter.gain), n.rough, SQUEAL_CHATTER_RATE);
    const squealSrc = n.loop((NOISE_SECONDS * 2) / 3);
    this.squealA = n.filter('bandpass', SQUEAL_HZ_A, 16, chatter);
    this.squealB = n.filter('bandpass', SQUEAL_HZ_B, 20, n.gain(0.55, chatter));
    const scrub = n.filter('bandpass', 3400, 0.9, n.gain(0.12, chatter));
    squealSrc.connect(this.squealA);
    squealSrc.connect(this.squealB);
    squealSrc.connect(scrub);
    const wobble = n.gain(SQUEAL_HZ_A * SQUEAL_WOBBLE);
    wobble.connect(this.squealA.frequency);
    const wobbleB = n.gain(SQUEAL_HZ_B / SQUEAL_HZ_A, this.squealB.frequency);
    wobble.connect(wobbleB);
    n.osc('sine', SQUEAL_WOBBLE_HZ, wobble);

    this.scrapeGain = n.gain(0, fx);
    const grind = n.gain(0.6, this.scrapeGain);
    n.loop(0.9, n.gain(0.45, grind.gain), n.rough, SCRAPE_GRIND_RATE);
    const scrapeSrc = n.loop(NOISE_SECONDS * 0.55, n.filter('highpass', SCRAPE_SPARK_HZ, 0.7, n.gain(0.35, grind)));
    for (const [hz, q, g] of SCRAPE_BANDS) scrapeSrc.connect(n.filter('bandpass', hz, q, n.gain(g, grind)));

    this.rainGain = n.gain(0, road);
    n.loop(NOISE_SECONDS / 5, n.filter('highpass', RAIN_HISS_HZ, 0.5, this.rainGain));
    n.loop((NOISE_SECONDS * 3) / 5, n.filter('bandpass', RAIN_PATTER_HZ, 0.6, n.gain(0.6, this.rainGain)));
    this.sprayGain = n.gain(0, road);
    n.loop((NOISE_SECONDS * 4) / 5, n.filter('bandpass', SPRAY_HZ, 0.9, this.sprayGain));
  }

  update(t: number, dt: number, s: RoadState): void {
    const speed = Math.abs(s.speed);
    const f = clamp01(speed / TOP_SPEED);
    const on = s.grounded ? 1 : 0;

    this.tireBand.frequency.setTargetAtTime(TIRE_HZ_LO + (TIRE_HZ_HI - TIRE_HZ_LO) * f, t, SMOOTH * 2);
    this.tireGain.gain.setTargetAtTime(on * TIRE_GAIN * f, t, SMOOTH);
    this.rumbleGain.gain.setTargetAtTime(on * RUMBLE_GAIN * f ** 0.8, t, SMOOTH);
    const wind = WIND_GAIN * f * f;
    this.windBand.frequency.setTargetAtTime(WIND_HZ_LO + (WIND_HZ_HI - WIND_HZ_LO) * f, t, SMOOTH * 2);
    this.windGain.gain.setTargetAtTime(wind, t, SMOOTH);
    this.gustDepth.gain.setTargetAtTime(wind * GUST_DEPTH, t, SMOOTH * 4);
    this.rainGain.gain.setTargetAtTime(RAIN_GAIN * s.rain, t, SMOOTH * 8);
    this.sprayGain.gain.setTargetAtTime(on * SPRAY_GAIN * s.wet * f ** 0.8, t, SMOOTH);

    // Joints: front axle now, rear axle a wheelbase later; softer at walking pace and at highway speed.
    if (s.grounded && speed > 1) {
      this.travelled += speed * dt;
      if (this.travelled >= this.nextJoint) {
        this.nextJoint = this.travelled + JOINT_MIN + JOINT_SPREAD * this.rng.next();
        const k = JOINT_GAIN * clamp01(speed / 8) * (1 - 0.5 * clamp01((speed - 25) / 30));
        const env = this.jointEnv.gain;
        const rear = t + WHEELBASE / speed;
        env.setTargetAtTime(k, t, 0.003);
        env.setTargetAtTime(0, t + 0.012, JOINT_DECAY);
        if (rear > t + 0.05) {
          env.setTargetAtTime(k * 0.8, rear, 0.003);
          env.setTargetAtTime(0, rear + 0.012, JOINT_DECAY);
        }
      }
    }

    const slip = s.grounded ? clamp01((s.slip - SQUEAL_MIN_SLIP) / (SQUEAL_FULL_SLIP - SQUEAL_MIN_SLIP)) : 0;
    const squeal = Math.min(1, slip * (s.drifting ? SQUEAL_DRIFT_BOOST : 1)) * SQUEAL_GAIN;
    this.squealGain.gain.setTargetAtTime(squeal, t, squeal > this.squealGain.gain.value ? SQUEAL_ATTACK : SQUEAL_RELEASE);
    const bend = 1 + SQUEAL_BEND * Math.max(0, s.slip);
    this.squealA.frequency.setTargetAtTime(SQUEAL_HZ_A * bend, t, SMOOTH);
    this.squealB.frequency.setTargetAtTime(SQUEAL_HZ_B * bend, t, SMOOTH);

    this.scrapeGain.gain.setTargetAtTime(SCRAPE_GAIN * clamp01(s.scrape) * (0.35 + 0.65 * clamp01(speed / 15)), t, 0.03);
  }
}
