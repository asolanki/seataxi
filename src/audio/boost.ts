import { clamp01, NOISE_SECONDS, Nodes } from './nodes';

/**
 * OVERRIDE boost. The motor carries it (it takes the boost as effort past full throttle: a stronger
 * surge of the same hum); this adds only a rush of air on top, band-passed noise that swells in on
 * the rising edge, opens with speed and lets go on the falling edge. Nothing in it is an engine.
 */

const ATTACK = 0.06;
const RELEASE = 0.25;
const RUSH_HZ_LO = 400;
const RUSH_HZ_HI = 1400;
const RUSH_TOP_SPEED = 56;
const RUSH_Q = 0.8;
const RUSH_GAIN = 0.15;
const BODY_HZ = 160; // the low half of the rush: weight without a pitch
const BODY_GAIN = 0.12;
const SMOOTH = 0.12;

export class Boost {
  private readonly gain: GainNode;
  private readonly band: BiquadFilterNode;

  constructor(n: Nodes, out: AudioNode) {
    this.gain = n.gain(0, out);
    this.band = n.filter('bandpass', RUSH_HZ_LO, RUSH_Q, n.gain(RUSH_GAIN, this.gain));
    n.loop(NOISE_SECONDS * 0.09, this.band);
    n.loop(NOISE_SECONDS * 0.42, n.filter('lowpass', BODY_HZ, 0.7, n.gain(BODY_GAIN, this.gain)));
  }

  update(t: number, boosting: boolean, speed: number): void {
    this.gain.gain.setTargetAtTime(boosting ? 1 : 0, t, boosting ? ATTACK : RELEASE);
    const f = clamp01(speed / RUSH_TOP_SPEED);
    this.band.frequency.setTargetAtTime(RUSH_HZ_LO + (RUSH_HZ_HI - RUSH_HZ_LO) * f, t, SMOOTH);
  }
}
