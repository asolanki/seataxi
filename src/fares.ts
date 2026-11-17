import type { CarTelemetry, Jolts } from './car';
import { Router, type Place } from './routing';
import type { Stunt } from './stunts';

const SHIFT_SECONDS = 180;
export const STOP_RADIUS = 10;
const STOP_SPEED = 4.5; // m/s (~10 mph): a rolling stop counts
const STOP_DWELL = 0.5;
const RIDERS = ['Alex', 'Morgan', 'Sam', 'Casey', 'Robin', 'Jamie', 'Priya', 'Theo', 'June', 'Marco'];
type Phase = 'idle' | 'pickup' | 'dropoff' | 'ended';
type Event = 'start' | 'pickup' | 'dropoff' | 'warning' | 'gameover';

/** Fare = flag drop + distance on the quoted route; the speed bonus decays as the ride runs long. */
const FLAG_DROP = 5;
const PER_METER = 0.012;
const SPEED_BONUS = 8;
const COMFORT_TIP = 0.6; // of the fare, at 100% comfort
/** A cheer replaces the last remark once it has been up this long (s of its cooldown left). */
const CHEER_GAP = 2;

/**
 * Who's in the back. Riders pay the fare and tip; how they feel about edge cases varies.
 * `tipShare`: fraction of each logged bounty the rider adds as a tip. `comfortLoss` scales how
 * much rough driving costs comfort; `stuntComfort` is what each logged edge case does to it
 * (thrill-seekers love them); `comfortTip` scales the comfort tip at drop-off.
 * `bountyBoost` multiplies bounties while they're aboard (the training team rides along).
 */
interface Persona {
  label: string;
  weight: number;
  tipShare: number;
  comfortLoss: number;
  stuntComfort: number;
  comfortTip: number;
  bountyBoost: number;
  hello: string[];
  cheer: string[];
  crash: string[];
}
const PERSONAS: Persona[] = [
  {
    label: 'Commuter', weight: 0.35, tipShare: 0.1, comfortLoss: 1, stuntComfort: -4, comfortTip: 1, bountyBoost: 1,
    hello: ['{place}, please. My coffee has no lid.', '{place}. I have a standup in nine minutes.', 'Just {place}. No podcast, no small talk.'],
    cheer: ['Please log that quietly.', 'Is that… allowed?', 'I am filling out the feedback form right now.'],
    crash: ['That was not a parking assist.', 'My coffee is now a lap.'],
  },
  {
    label: 'Thrill-seeker', weight: 0.25, tipShare: 0.6, comfortLoss: 0.3, stuntComfort: 12, comfortTip: 0.5, bountyBoost: 1,
    hello: ['{place}, and do NOT drive like a robot.', 'Take me to {place}. The long way. The loud way.', '{place}! I paid for the beta. Show me the beta.'],
    cheer: ['AGAIN!', 'That is going in the group chat.', 'Five stars. Six if you jump something.', 'This is better than the Great Wheel.'],
    crash: ['Ow. Worth it.', 'Okay, the wall won that one.'],
  },
  {
    label: 'Fleet ML engineer', weight: 0.2, tipShare: 0.25, comfortLoss: 0.6, stuntComfort: 4, comfortTip: 0.8, bountyBoost: 2,
    hello: ['{place}. I\'m on the training team: show me something the model hasn\'t seen.', 'Heading to {place}. Pretend I\'m not labeling this.'],
    cheer: ['Oh, that\'s a gorgeous edge case.', 'Labeled. Long tail, baby.', 'The loss curve just flinched.', 'Nobody in South Lake Union has this one.'],
    crash: ['…and that\'s a disengagement. I have to file that.', 'Collision data is still data. Technically.'],
  },
  {
    label: 'First-time rider', weight: 0.2, tipShare: 0, comfortLoss: 2, stuntComfort: -10, comfortTip: 2, bountyBoost: 1,
    hello: ['Is this the self-driving one? {place}, please. Gently.', '{place}. My mom said these are safe.'],
    cheer: ['WHY ARE WE SIDEWAYS', 'I would like to speak to the algorithm.', 'Please. Please. Please.'],
    crash: ['I want my mom.', 'Is the car okay? Am I okay?'],
  },
];

/** Pure shift state; only the caller advances time, so map/background pauses are exact. */
export class FareGame {
  phase: Phase = 'idle';
  timeLeft = SHIFT_SECONDS;
  earnings = 0;
  completed = 0;
  comfort = 100;
  target: Place | null = null;
  rider = '';
  persona: Persona = PERSONAS[0];
  message = 'Free drive, or start a three-minute shift.';
  lastReceipt = '';
  route: number[] = [];
  /** Shift totals for the summary. */
  fares = 0;
  tips = 0;
  bounties = 0;
  edgeCases = 0;
  bestStreak = 1;
  onEvent?: (kind: Event) => void;
  private dwell = 0;
  /** Taxi is inside the stop ring (any speed). */
  inZone = false;
  /** 0..1 progress of the current stop. */
  get stopProgress() { return Math.min(1, this.dwell / STOP_DWELL); }
  private routeTimer = 0;
  private from = -1;
  private rideTime = 0;
  private rideDistance = 0;
  private rideBase = 0;
  private rideTips = 0;
  private chatCooldown = 0;
  private warned = false;
  private lastPlace: Place | null = null;

  constructor(private readonly router: Router, private readonly places: Place[], private readonly random = Math.random) {}

  start(x: number, z: number) {
    this.timeLeft = SHIFT_SECONDS; this.earnings = this.completed = 0; this.comfort = 100;
    this.fares = this.tips = this.bounties = this.edgeCases = 0; this.bestStreak = 1;
    this.lastReceipt = ''; this.lastPlace = null; this.warned = false; this.chatCooldown = 0;
    this.dispatch(x, z);
    if (this.phase !== 'ended') this.onEvent?.('start');
  }

  /** The running meter while a rider is aboard: fare, what's left of the speed bonus, tips so far. */
  get meter(): number {
    if (this.phase !== 'dropoff') return 0;
    return this.rideBase + this.speedBonus() + this.rideTips + this.comfortTip();
  }

  private speedBonus() {
    return Math.max(0, 1 - this.rideTime / (this.rideDistance / 12 + 25)) * SPEED_BONUS;
  }

  private comfortTip() {
    return this.rideBase * COMFORT_TIP * (this.comfort / 100) * this.persona.comfortTip;
  }

  private pick<T>(list: T[]): T {
    return list[Math.floor(this.random() * list.length) % list.length];
  }

  /**
   * An edge case was logged. The training team pays the bounty straight into earnings (doubled
   * with an ML engineer aboard); the rider may tip on top, paid with the fare. Returns the bounty.
   */
  logStunt(stunt: Stunt): number {
    if (this.phase !== 'pickup' && this.phase !== 'dropoff') return 0;
    const aboard = this.phase === 'dropoff';
    const bounty = Math.round(stunt.amount * (aboard ? this.persona.bountyBoost : 1) * 100) / 100;
    this.earnings = Math.round((this.earnings + bounty) * 100) / 100;
    this.bounties += bounty;
    this.edgeCases++;
    this.bestStreak = Math.max(this.bestStreak, stunt.multiplier);
    if (aboard) {
      this.rideTips += bounty * this.persona.tipShare;
      this.comfort = Math.max(0, Math.min(100, this.comfort + this.persona.stuntComfort));
      // A logged edge case is worth talking about even right after a rough-driving remark.
      if (this.chatCooldown < CHEER_GAP) { this.message = `${this.rider}: “${this.pick(this.persona.cheer)}”`; this.chatCooldown = 4; }
    }
    return bounty;
  }

  /** A collision ended a streak. */
  disengaged(streak: number) {
    if (this.phase !== 'pickup' && this.phase !== 'dropoff') return;
    this.message = this.phase === 'dropoff' && this.persona.tipShare >= 0.5
      ? `${this.rider}: “Booo. You had a ×${streak} going.”`
      : `Disengagement report filed. ×${streak} streak lost.`;
    this.chatCooldown = 4;
  }

  private dispatch(x: number, z: number) {
    const from = this.router.nearest(x, z);
    const choices = this.places.filter((p) => p !== this.lastPlace).map((place) => {
      const path = this.router.route(from, place.node);
      return { place, path, distance: path.length ? this.router.distance(path) : Infinity };
    }).filter((c) => Number.isFinite(c.distance)).sort((a, b) => a.distance - b.distance);
    const next = choices[0];
    if (!next) { this.end('No reachable pickup from here. Return to a city street and restart.'); return; }
    this.phase = 'pickup'; this.target = next.place; this.route = next.path; this.from = from;
    this.routeTimer = this.dwell = 0;
    this.rider = this.pick(RIDERS);
    let roll = this.random();
    this.persona = PERSONAS.find((p) => (roll -= p.weight) < 0) ?? PERSONAS[0];
    this.message = `${this.rider} (${this.persona.label}) is waiting at ${next.place.name}.`;
  }

  private pickup() {
    const pickup = this.target!;
    const candidates = this.places.filter((p) => p.node !== pickup.node).map((place) => {
      const path = this.router.route(pickup.node, place.node);
      return { place, path, distance: path.length ? this.router.distance(path) : Infinity };
    }).filter((c) => Number.isFinite(c.distance) && c.distance > 150);
    const nearby = candidates.filter((c) => c.distance < 2000);
    const pool = nearby.length ? nearby : candidates;
    if (!pool.length) { this.end('No reachable destination. Dispatch is unavailable.'); return; }
    const next = pool[Math.floor(this.random() * pool.length) % pool.length];
    this.phase = 'dropoff'; this.target = next.place; this.route = next.path;
    this.from = pickup.node; this.routeTimer = this.dwell = this.rideTime = 0;
    this.rideDistance = next.distance; this.comfort = 100;
    this.rideBase = FLAG_DROP + next.distance * PER_METER; this.rideTips = 0;
    this.message = `${this.rider}: “${this.pick(this.persona.hello).replace('{place}', next.place.name)}”`;
    this.chatCooldown = 4;
    this.onEvent?.('pickup');
  }

  update(dt: number, x: number, y: number, z: number, t: CarTelemetry, jolts: Jolts, offRoad: boolean) {
    if ((this.phase !== 'pickup' && this.phase !== 'dropoff') || dt <= 0) return;
    this.timeLeft = Math.max(0, this.timeLeft - dt);
    // Expiry wins over arrival: a late delivery never earns money or rescues an expired run.
    if (this.timeLeft === 0) { this.end('Shift complete. Dispatch has logged off.'); return; }
    if (!this.warned && this.timeLeft <= 20) { this.warned = true; this.onEvent?.('warning'); }
    this.chatCooldown = Math.max(0, this.chatCooldown - dt);
    if (this.phase === 'dropoff') {
      this.rideTime += dt;
      const loss = this.persona.comfortLoss;
      const impact = (Math.max(0, jolts.impact - 1.5) * 2.5 + Math.max(0, jolts.landing - 5) * 0.8) * Math.max(1, loss);
      const rough = ((t.braking && t.speed > 9 ? 4 : 0) + (t.slipSpeed > 5 ? 2.5 : 0) +
        (t.grounded === 0 ? 5 : 0) + (offRoad && t.speed > 3 ? 5 : 0)) * loss;
      this.comfort = Math.max(0, Math.min(100, this.comfort + (rough ? -rough : 1.2) * dt - impact));
      if (!this.chatCooldown && (rough > 2 || impact > 3)) {
        const remark = impact > 3 ? this.pick(this.persona.crash) : this.persona.stuntComfort > 0 ? this.pick(this.persona.cheer) : t.grounded === 0 ? 'Is the flight upgrade included?' : offRoad ? 'I think this is the sidewalk.' : t.slipSpeed > 5 ? 'The scenic route has a lot of sideways.' : 'My coffee just reached the front seat.';
        this.message = `${this.rider}: “${remark}”`; this.chatCooldown = 5;
      }
    }
    this.routeTimer -= dt;
    if (this.routeTimer <= 0 && this.target) {
      this.routeTimer = 0.8;
      const from = this.router.nearest(x, z);
      if (from !== this.from) { this.from = from; this.route = this.router.route(from, this.target.node); }
    }
    if (!this.target || !this.route.length) { this.dwell = 0; this.inZone = false; return; }
    const p = this.router.graph.nodes[this.target.node];
    this.inZone = Math.hypot(x - p[0], z - p[2]) <= STOP_RADIUS && Math.abs(y - p[1]) < 3;
    const arrived = this.inZone && t.speed < STOP_SPEED && t.grounded >= 2;
    this.dwell = arrived ? this.dwell + dt : 0;
    if (this.dwell < STOP_DWELL) return;
    if (this.phase === 'pickup') { this.pickup(); return; }
    const fare = this.rideBase;
    const speedBonus = this.speedBonus();
    const tips = this.rideTips + this.comfortTip();
    const paid = Math.round((fare + speedBonus + tips) * 100) / 100;
    const timeBonus = Math.round(15 + speedBonus * 2);
    this.earnings = Math.round((this.earnings + paid) * 100) / 100;
    this.fares += fare + speedBonus;
    this.tips += tips;
    this.completed++;
    this.timeLeft += timeBonus;
    this.lastReceipt = `$${paid.toFixed(2)} · fare $${fare.toFixed(2)} + speed $${speedBonus.toFixed(2)} + tips $${tips.toFixed(2)} · +${timeBonus}s`;
    this.lastPlace = this.target;
    this.onEvent?.('dropoff');
    this.dispatch(x, z);
  }

  resetPenalty() {
    if (this.phase !== 'pickup' && this.phase !== 'dropoff') return;
    this.timeLeft = Math.max(0, this.timeLeft - 5);
    if (this.phase === 'dropoff') this.comfort = Math.max(0, this.comfort - 15);
    this.dwell = 0; this.from = -1; this.routeTimer = 0;
    this.message = 'Recovery used: −5 seconds. Your rider noticed.';
    if (!this.timeLeft) this.end('Shift complete. Dispatch has logged off.');
  }

  private end(message: string) {
    this.phase = 'ended'; this.target = null; this.route = []; this.dwell = 0; this.inZone = false;
    this.message = message;
    this.onEvent?.('gameover');
  }
}
