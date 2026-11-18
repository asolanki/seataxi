/**
 * Synthesized robotaxi audio: everything is generated with the Web Audio API at runtime.
 * An EV has no engine to hear, so it is built from what an electric car actually emits:
 * - "The banshee": the pedestrian-warning synth (AVAS) EVs pipe out at low speed, a detuned
 *   saw pad with a resonant filter that opens up into a wail as the taxi pulls away. Its pitch
 *   only rises a fourth; the motion is carried by the filter, so it never glides like a whistle.
 * - Motor rush: band-limited noise that swells under load (accelerating or regenerating) and
 *   brightens with speed. Deliberately unpitched: a sine tracking speed sounds like a slide whistle.
 * - Tire roar, road rumble and wind, which dominate an EV at speed; tire squeal; impacts; chimes.
 * Continuous layers are built once and steered per frame with setTargetAtTime; one-shots create
 * short-lived nodes that disconnect themselves. Graph: layers → compressor → master → output.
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
  /** 0..1 rainfall (the bed of rain on the roof and the street). */
  rain: number;
  /** 0..1 street wetness: tires hiss on wet pavement, louder with speed. */
  wet: number;
  /**
   * OVERRIDE boost held (the meter gated it on). The boost layer ignites on the rising edge,
   * roars while true and lets go with a vent on the falling edge.
   */
  boosting?: boolean;
}

type ChimeKind = 'pickup' | 'dropoff' | 'tick' | 'gameover' | 'start' | 'warning' | 'disengage';

/** Bounty blips climb a major pentatonic with the streak multiplier (×1 … ×5). */
const BOUNTY_STEPS = [0, 2, 4, 7, 9];
const BOUNTY_HZ = 880; // A5

const MASTER_GAIN = 0.6;
const MUTE_TIME = 0.08; // setTargetAtTime time constant for mute/unmute
const SMOOTH = 0.06; // time constant for continuous layer parameters
const TOP_SPEED = 56;
const NOISE_SECONDS = 2;

// The banshee (AVAS): two detuned saws and a soft fifth through a resonant lowpass. Loudest at
// walking pace, where real cars must sound; it thins out to a faint wail at speed.
const BANSHEE_HZ_IDLE = 138; // ~C#3
const BANSHEE_HZ_TOP = 184; // a fourth up, reached at BANSHEE_TOP_SPEED
const BANSHEE_TOP_SPEED = 22;
const BANSHEE_DETUNE_CENTS = 9;
const BANSHEE_FIFTH_MIX = 0.22;
const BANSHEE_SUB_MIX = 0.35;
const BANSHEE_Q = 6;
const BANSHEE_CUTOFF_HARMONIC = 3; // cutoff at this multiple of the pitch…
const BANSHEE_CUTOFF_LOAD = 5; // …plus this many more under full torque (the wail opening up)
const BANSHEE_LFO_HZ = 0.35;
const BANSHEE_LFO_DEPTH = 0.18; // fraction of cutoff
const BANSHEE_LOAD_BEND = 0.02; // pitch leans up this much under full torque
const BANSHEE_IDLE_GAIN = 0.03;
const BANSHEE_LOW_SPEED_GAIN = 0.075; // peak, at AVAS speeds (to ~20 km/h)
const BANSHEE_HIGHWAY_GAIN = 0.02;

// Motor rush: noise through a wide bandpass whose center rises with speed.
const RUSH_HZ_IDLE = 450;
const RUSH_HZ_PER_MS = 16; // ~1.35 kHz at top speed
const RUSH_Q = 1.3;
const RUSH_GAIN = 0.05;
const RUSH_COAST_GAIN = 0.004;

const TIRE_HZ = 900;
const TIRE_Q = 0.8;
const TIRE_GAIN = 0.11;

const ROAD_CUTOFF = 300;
const ROAD_GAIN = 0.22;
const WIND_HZ = 1400;
const WIND_Q = 0.7;
const WIND_GAIN = 0.16;

// Rain: a soft high hiss on the roof plus a lower patter, both from the shared noise buffer.
const RAIN_HISS_HZ = 5200;
const RAIN_PATTER_HZ = 1100;
const RAIN_GAIN = 0.05;
// Wet tires: a bright spray hiss that grows with speed on wet pavement.
const SPRAY_HZ = 3200;
const SPRAY_GAIN = 0.12;

// OVERRIDE boost. The sustain is noise through filters that open with speed: its colour and
// loudness rise, but nothing about it is pitched, so it cannot glide like a motor whistle.
const BOOST_DUCK = 0.6; // other drive layers while boosting, so the boost owns the mix
const BOOST_ATTACK = 0.03; // s: the sustain slams in with the ignition…
const BOOST_RELEASE = 0.14; // …and lets go
const BOOST_ROAR_HZ_LO = 520; // band centre at a standstill
const BOOST_ROAR_HZ_HI = 2400; // at BOOST_ROAR_TOP_SPEED
const BOOST_ROAR_TOP_SPEED = 56;
const BOOST_ROAR_Q = 0.9;
const BOOST_ROAR_GAIN = 0.3;
const BOOST_AIR_HZ = 6200; // high air layer over the roar, brighter with speed
const BOOST_AIR_GAIN = 0.08;
const BOOST_RUMBLE_HZ = 95; // resonant low-passed noise: the body of the thrust, no fixed pitch
const BOOST_RUMBLE_Q = 2.2;
const BOOST_RUMBLE_GAIN = 0.45;
const BOOST_WHUMP_HZ = 140; // sine body of the ignition, dropping fast…
const BOOST_WHUMP_END_HZ = 38; // …to here
const BOOST_WHUMP_DUR = 0.25;
const BOOST_WHUMP_GAIN = 0.7;
const BOOST_CRACK_HZ = 900; // low-passed noise burst on top of the whump
const BOOST_CRACK_GAIN = 0.4;
const BOOST_CRACK_DUR = 0.2;
const BOOST_IGNITE_MIN = 0.35; // s between WHUMPs: tapping must not machine-gun them
const BOOST_PSSH_HZ_HI = 2800; // release vent, sweeping down…
const BOOST_PSSH_HZ_LO = 700; // …to here
const BOOST_PSSH_GAIN = 0.28;
const BOOST_PSSH_DUR = 0.4;
const BOOST_PSSH_MIN = 0.2; // s between vents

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
const HONK_HZ = 392; // G4, with a B♭4 partner
const HONK_GAIN = 0.06;
const HONK_MIN_INTERVAL = 1.2; // s: a block of angry drivers still reads as a few horns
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
  private bansheeA!: OscillatorNode;
  private bansheeB!: OscillatorNode;
  private bansheeFifth!: OscillatorNode;
  private bansheeSub!: OscillatorNode;
  private bansheeFilter!: BiquadFilterNode;
  private bansheeLfo!: GainNode;
  private bansheeGain!: GainNode;
  private rushFilter!: BiquadFilterNode;
  private rushGain!: GainNode;
  private tireGain!: GainNode;
  private roadGain!: GainNode;
  private windGain!: GainNode;
  private rainGain!: GainNode;
  private sprayGain!: GainNode;
  private squealFilter!: BiquadFilterNode;
  private squealGain!: GainNode;
  private boostGain!: GainNode;
  private boostBand!: BiquadFilterNode;
  private boostAir!: BiquadFilterNode;
  private lastImpact = -Infinity;
  private lastHonk = -Infinity;
  private boostOn = false;
  private lastBoostIgnite = -Infinity;
  private lastBoostVent = -Infinity;
  private isMuted = false;
  private volume = 1;

  start(): void {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') void this.ctx.resume();
      return;
    }
    const ctx = new AudioContext();
    this.ctx = ctx;

    this.master = ctx.createGain();
    this.master.gain.value = this.isMuted ? 0 : MASTER_GAIN * this.volume;
    this.master.connect(ctx.destination);
    this.bus = ctx.createDynamicsCompressor();
    this.bus.threshold.value = -18;
    this.bus.ratio.value = 4;
    this.bus.connect(this.master);

    this.noise = ctx.createBuffer(1, ctx.sampleRate * NOISE_SECONDS, ctx.sampleRate);
    const data = this.noise.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;

    // The banshee.
    this.bansheeGain = this.gain(0, this.bus);
    this.bansheeFilter = this.filter('lowpass', BANSHEE_HZ_IDLE * BANSHEE_CUTOFF_HARMONIC, BANSHEE_Q, this.bansheeGain);
    this.bansheeA = this.osc('sawtooth', BANSHEE_HZ_IDLE, this.bansheeFilter);
    this.bansheeA.detune.value = -BANSHEE_DETUNE_CENTS;
    this.bansheeB = this.osc('sawtooth', BANSHEE_HZ_IDLE, this.bansheeFilter);
    this.bansheeB.detune.value = BANSHEE_DETUNE_CENTS;
    this.bansheeFifth = this.osc('triangle', BANSHEE_HZ_IDLE * 1.5, this.gain(BANSHEE_FIFTH_MIX, this.bansheeFilter));
    this.bansheeSub = this.osc('sine', BANSHEE_HZ_IDLE / 2, this.gain(BANSHEE_SUB_MIX, this.bansheeGain));
    // A slow filter sweep keeps the pad breathing while parked.
    this.bansheeLfo = this.gain(BANSHEE_HZ_IDLE * BANSHEE_CUTOFF_HARMONIC * BANSHEE_LFO_DEPTH, this.bansheeFilter.frequency);
    this.osc('sine', BANSHEE_LFO_HZ, this.bansheeLfo);

    // Motor rush under load.
    this.rushGain = this.gain(0, this.bus);
    this.rushFilter = this.filter('bandpass', RUSH_HZ_IDLE, RUSH_Q, this.rushGain);
    this.noiseLoop(NOISE_SECONDS / 6, this.rushFilter);

    // Tire roar: the loudest thing about an EV at speed.
    this.tireGain = this.gain(0, this.bus);
    this.noiseLoop(NOISE_SECONDS / 2, this.filter('bandpass', TIRE_HZ, TIRE_Q, this.tireGain));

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

    // Rain and wet-road spray.
    this.rainGain = this.gain(0, this.bus);
    this.noiseLoop(NOISE_SECONDS / 5, this.filter('highpass', RAIN_HISS_HZ, 0.5, this.rainGain));
    this.noiseLoop((NOISE_SECONDS * 3) / 5, this.filter('bandpass', RAIN_PATTER_HZ, 0.6, this.gain(0.6, this.rainGain)));
    this.sprayGain = this.gain(0, this.bus);
    this.noiseLoop((NOISE_SECONDS * 4) / 5, this.filter('bandpass', SPRAY_HZ, 0.9, this.sprayGain));

    // Boost sustain: one envelope under a band-passed roar, a bright air layer and a resonant
    // low rumble. All of it is noise whose filters open with speed: no tone tracks the taxi.
    this.boostGain = this.gain(0, this.bus);
    this.boostBand = this.filter('bandpass', BOOST_ROAR_HZ_LO, BOOST_ROAR_Q, this.gain(BOOST_ROAR_GAIN, this.boostGain));
    this.noiseLoop(NOISE_SECONDS * 0.09, this.boostBand);
    this.boostAir = this.filter('highpass', BOOST_AIR_HZ * 0.55, 0.7, this.gain(BOOST_AIR_GAIN, this.boostGain));
    this.noiseLoop(NOISE_SECONDS * 0.22, this.boostAir);
    this.noiseLoop(NOISE_SECONDS * 0.42, this.filter('lowpass', BOOST_RUMBLE_HZ, BOOST_RUMBLE_Q, this.gain(BOOST_RUMBLE_GAIN, this.boostGain)));
  }

  // dt is unused: setTargetAtTime already smooths frame-rate independently on the audio clock.
  update(_dt: number, s: DriveSound): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const t = ctx.currentTime;
    const f = clamp01(Math.abs(s.speed) / TOP_SPEED);
    const speed = Math.abs(s.speed);
    const load = clamp01(Math.abs(s.torque));
    const drive = clamp01(s.torque);

    // OVERRIDE boost. One-shots on the edges; the sustain's filters open with speed, and the
    // ordinary drive layers duck under it so the boost owns the mix while it fires.
    const boosting = s.boosting === true;
    if (boosting !== this.boostOn) {
      this.boostOn = boosting;
      if (boosting) this.igniteBoost(t);
      else this.ventBoost(t);
    }
    const bs = clamp01(speed / BOOST_ROAR_TOP_SPEED);
    this.boostGain.gain.setTargetAtTime(boosting ? 1 : 0, t, boosting ? BOOST_ATTACK : BOOST_RELEASE);
    this.boostBand.frequency.setTargetAtTime(BOOST_ROAR_HZ_LO + (BOOST_ROAR_HZ_HI - BOOST_ROAR_HZ_LO) * bs, t, SMOOTH * 2);
    this.boostAir.frequency.setTargetAtTime(BOOST_AIR_HZ * (0.55 + 0.45 * bs), t, SMOOTH * 2);
    const duck = boosting ? BOOST_DUCK : 1;

    // The banshee: pitch rises with speed and leans up under torque; louder at AVAS speeds.
    const bf = clamp01(speed / BANSHEE_TOP_SPEED) ** 0.7;
    const bhz = (BANSHEE_HZ_IDLE + (BANSHEE_HZ_TOP - BANSHEE_HZ_IDLE) * bf) * (1 + BANSHEE_LOAD_BEND * drive);
    for (const o of [this.bansheeA, this.bansheeB]) o.frequency.setTargetAtTime(bhz, t, SMOOTH);
    this.bansheeFifth.frequency.setTargetAtTime(bhz * 1.5, t, SMOOTH);
    this.bansheeSub.frequency.setTargetAtTime(bhz / 2, t, SMOOTH);
    const cutoff = bhz * (BANSHEE_CUTOFF_HARMONIC + BANSHEE_CUTOFF_LOAD * drive);
    this.bansheeFilter.frequency.setTargetAtTime(cutoff, t, SMOOTH * 2);
    this.bansheeLfo.gain.setTargetAtTime(cutoff * BANSHEE_LFO_DEPTH, t, SMOOTH * 2);
    const avas = speed < 6
      ? BANSHEE_IDLE_GAIN + (BANSHEE_LOW_SPEED_GAIN - BANSHEE_IDLE_GAIN) * (speed / 6)
      : BANSHEE_LOW_SPEED_GAIN + (BANSHEE_HIGHWAY_GAIN - BANSHEE_LOW_SPEED_GAIN) * clamp01((speed - 6) / 14);
    this.bansheeGain.gain.setTargetAtTime(avas * (0.8 + 0.4 * drive) * duck, t, SMOOTH * 2);

    // Motor rush: swells with load (drive or regen), barely there coasting, brighter with speed.
    const spinning = clamp01(speed / 2);
    this.rushFilter.frequency.setTargetAtTime(RUSH_HZ_IDLE + speed * RUSH_HZ_PER_MS, t, SMOOTH * 2);
    this.rushGain.gain.setTargetAtTime((RUSH_COAST_GAIN + RUSH_GAIN * load ** 0.8) * spinning * duck, t, SMOOTH);

    this.tireGain.gain.setTargetAtTime(s.grounded ? TIRE_GAIN * f ** 1.2 * duck : 0, t, SMOOTH);
    this.roadGain.gain.setTargetAtTime(s.grounded ? ROAD_GAIN * f * duck : 0, t, SMOOTH);
    this.windGain.gain.setTargetAtTime(WIND_GAIN * f * f * duck, t, SMOOTH);
    this.rainGain.gain.setTargetAtTime(RAIN_GAIN * s.rain * duck, t, SMOOTH * 8);
    this.sprayGain.gain.setTargetAtTime(s.grounded ? SPRAY_GAIN * s.wet * f ** 0.8 * duck : 0, t, SMOOTH);

    const slip = s.grounded ? clamp01((s.slipSpeed - SQUEAL_MIN_SLIP) / (SQUEAL_FULL_SLIP - SQUEAL_MIN_SLIP)) : 0;
    const squeal = Math.min(1, slip * (s.drifting ? SQUEAL_DRIFT_BOOST : 1)) * SQUEAL_GAIN;
    const current = this.squealGain.gain.value;
    this.squealGain.gain.setTargetAtTime(squeal, t, squeal > current ? SQUEAL_ATTACK : SQUEAL_RELEASE);
    this.squealFilter.frequency.setTargetAtTime(SQUEAL_HZ + SQUEAL_HZ_PER_SLIP * Math.max(0, s.slipSpeed), t, SMOOTH);
  }

  /**
   * Rising edge: a punchy WHUMP. A sine body drops from 140 to 38 Hz in a quarter second, a
   * triangle an octave up adds grit, and a short low-passed noise burst is the shove itself.
   * Rate-limited, so holding then tapping cannot machine-gun it.
   */
  private igniteBoost(t: number): void {
    if (t - this.lastBoostIgnite < BOOST_IGNITE_MIN) return;
    this.lastBoostIgnite = t;
    const ctx = this.ctx!;

    const env = this.gain(0, this.bus);
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(BOOST_WHUMP_GAIN, t + 0.012);
    env.gain.exponentialRampToValueAtTime(0.0001, t + BOOST_WHUMP_DUR + 0.2);
    const body = this.osc('sine', BOOST_WHUMP_HZ, env, t);
    body.frequency.exponentialRampToValueAtTime(BOOST_WHUMP_END_HZ, t + BOOST_WHUMP_DUR);
    const gritEnv = this.gain(0.22, env);
    const grit = this.osc('triangle', BOOST_WHUMP_HZ * 2, gritEnv, t);
    grit.frequency.exponentialRampToValueAtTime(BOOST_WHUMP_END_HZ * 2, t + BOOST_WHUMP_DUR);
    this.disposeAt(body, t + BOOST_WHUMP_DUR + 0.25, [env]);
    this.disposeAt(grit, t + BOOST_WHUMP_DUR + 0.25, [gritEnv]);

    // The crack of air being shoved: low-passed noise, gone almost as soon as it is heard.
    const crackEnv = this.gain(0, this.bus);
    crackEnv.gain.setValueAtTime(BOOST_CRACK_GAIN, t);
    crackEnv.gain.exponentialRampToValueAtTime(0.0001, t + BOOST_CRACK_DUR);
    const lp = this.filter('lowpass', BOOST_CRACK_HZ, 0.8, crackEnv);
    const air = ctx.createBufferSource();
    air.buffer = this.noise;
    air.connect(lp);
    air.start(t, Math.random() * (NOISE_SECONDS - 0.4));
    this.disposeAt(air, t + BOOST_CRACK_DUR + 0.05, [lp, crackEnv]);
  }

  /** Falling edge: a venting PSSH — high-passed noise sweeping down over ~0.4 s. */
  private ventBoost(t: number): void {
    if (t - this.lastBoostVent < BOOST_PSSH_MIN) return;
    this.lastBoostVent = t;
    const ctx = this.ctx!;
    const env = this.gain(0, this.bus);
    env.gain.setValueAtTime(BOOST_PSSH_GAIN, t);
    env.gain.exponentialRampToValueAtTime(0.0001, t + BOOST_PSSH_DUR);
    const hp = this.filter('highpass', BOOST_PSSH_HZ_HI, 0.7, env);
    hp.frequency.setValueAtTime(BOOST_PSSH_HZ_HI, t);
    hp.frequency.exponentialRampToValueAtTime(BOOST_PSSH_HZ_LO, t + BOOST_PSSH_DUR);
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    src.connect(hp);
    src.start(t, Math.random() * (NOISE_SECONDS - 0.6));
    this.disposeAt(src, t + BOOST_PSSH_DUR + 0.05, [hp, env]);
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
    this.disposeAt(a, t + dur + 0.3, []);
    this.disposeAt(b, t + dur + 0.3, [lp, env]);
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

  private applyGain(): void {
    if (this.ctx) this.master.gain.setTargetAtTime(this.isMuted ? 0 : MASTER_GAIN * this.volume, this.ctx.currentTime, MUTE_TIME);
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
