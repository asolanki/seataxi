import type { CarTelemetry } from './car';
import { bountyRate, DELUXE_THANKS, DELUXE_TIP, DRIVER_COSTS, DRIVER_CUT, isHome, loadAutonomy, RIDERS, saveAutonomy, SLOTS, type Rider, type Slot } from './lore';
import { PEDESTRIAN_ROUTE_SPEED, type Place, type Router } from './routing';
import type { Footing } from './streetlife';
import type { Stunt } from './stunts';

/**
 * Crazy Taxi's rules (http://www.crazytaxi.net/rules.html). Riders wait on the streets around the
 * taxi in rings whose colour says how far they're going; stop in one to pick them up. Each rider
 * gives you a time to get them there: arrive with plenty left (Speedy) and the shift clock gets
 * more time, run out and they get out without paying. Tips come only from clips sold with a rider
 * aboard and are paid only at the drop-off.
 */

/** The shift clock at the start; drop-offs add to it. */
const START_SECONDS = 90;
export const STOP_RADIUS = 10;
const STOP_SPEED = 4.5; // m/s (~10 mph): a rolling stop counts
const STOP_DWELL = 0.5;
/** Odometer ignores jumps longer than this in one step (teleports, resets). */
const MAX_ODOMETER_STEP = 20;
const NAMES = [
  'Alex', 'Morgan', 'Sam', 'Casey', 'Robin', 'Jamie', 'Priya', 'Theo', 'June', 'Marco', 'Dana', 'Kai', 'Noor', 'Eli',
  'Mei', 'Tomás', 'Aisha', 'Hiro', 'Fatima', 'Darnell', 'Linh', 'Rosa', 'Yusuf', 'Ingrid', 'Malia', 'Diego', 'Bao', 'Siobhan',
];
/** Riders who go anywhere: whoever waits for a destination no rider names. */
const ANYONE = RIDERS.filter((r) => !r.to.length);
type Phase = 'idle' | 'pickup' | 'dropoff' | 'ended';
type Event = 'start' | 'pickup' | 'dropoff' | 'late' | 'warning' | 'gameover';

/** How far a ride goes, shown by the colour of the rider's ring: red is round the corner, dark green across town. */
export type Tier = 'red' | 'orange' | 'yellow' | 'green' | 'darkGreen';
/** Metres by road from pickup to destination for each colour, and how often each comes up. */
const TIERS: [Tier, number, number, number][] = [
  ['red', 200, 500, 3], ['orange', 500, 1000, 2.5], ['yellow', 1000, 1700, 2], ['green', 1700, 2800, 1.5], ['darkGreen', 2800, 5600, 1],
];
/** Streets run between this much and this much longer than the straight line: where to look for a colour's places. */
const DETOUR: [number, number] = [1.1, 1.6];
/** Places tried by road for a rider's ride before settling. */
const DEAL_TRIES = 6;
/** A route's first hop this far against the taxi's heading (cosine) turns back on it. */
const U_TURN = 0.5;
/** The most (m) a route goes out of its way to go round rather than turn back. */
const ROUND_MAX = 500;
/** Nodes a way-round search may settle (a few ms) before the taxi turns back after all. */
const ROUND_BUDGET = 30_000;

/** A rider waiting for a pickup: who, where to, and roughly what it pays. */
export interface Offer {
  id: number;
  /** Where they wait: a street near the taxi. */
  place: Place;
  dest: Place;
  tier: Tier;
  /** Route length (m) to the destination, and the fare it is quoted at before tips and the speed bonus. */
  rideDistance: number;
  fare: number;
  name: string;
  rider: Rider;
  /** Their portrait's seed. */
  seed: number;
}

/** Riders waiting at once, all within reach of the taxi. */
const OFFER_COUNT = 5;
/** Riders wait this far from the taxi, on street lanes, not pedestrian links or freeways. */
const SPAWN_MIN = 60;
const SPAWN_MAX = 400;
const SPAWN_SPEED = 18;
/** While no rider waits this close (m by road), the next one does, on a short ride. */
const SPAWN_NEAR = 200;
/** Metres between two waiting riders. */
const SPAWN_GAP = 50;
/** Weight a spot straight ahead of the taxi gets over one behind it. */
const AHEAD = 3;
/** The close rider waits within this of straight ahead (cosine), where the start's street allows: in the first frame. */
const AHEAD_IN_SIGHT = 0.8;
/** Seconds without anyone jumping clear of the taxi before the next one is a new incident (a new licence strike). */
const STRIKE_QUIET = 4;
/** A newcomer who hasn't picked anyone up this long into the shift is told how. */
const HINT_AFTER = 8;
/** A waiting rider this far from the taxi (straight line, m) is gone; someone nearer takes their place. */
const GONE = 600;
/** Places the shift's recent rides went to come up again at this fraction of their weight. */
const RECENT_PLACES = 8;
const RECENT_WEIGHT = 0.15;

/** Fare = flag drop + distance on the route, plus a bonus for the rider's time left. */
const FLAG_DROP = 5;
const PER_METER = 0.012;
const SPEED_BONUS = 8;
/** Share of each clip's bounty the rider adds to the meter as a tip while aboard. */
export const TIP_SHARE = 0.5;
/** A rider's time: this many seconds plus the route at RIDE_PACE (m/s). */
const RIDE_SECONDS = 15;
const RIDE_PACE = 9;
/** Drop-off ratings by the share of the rider's time left: seconds added to the shift and stars. */
export type Grade = 'Speedy' | 'Normal' | 'Slow';
const GRADES: { grade: Grade; left: number; bonus: number; stars: number }[] = [
  { grade: 'Speedy', left: 0.4, bonus: 12, stars: 5 },
  { grade: 'Normal', left: 0.15, bonus: 5, stars: 4 },
  { grade: 'Slow', left: 0, bonus: 0, stars: 3 },
];
/**
 * The route look-ahead starts this long (s) before each route check on a ride, once the guess of
 * where the taxi will be is close, and may settle this many nodes a frame (about 0.15 ms on a desktop).
 */
const LOOKAHEAD_WINDOW = 0.4;
const LOOKAHEAD_BUDGET = 1500;
/** A cheer replaces the last remark once it has been up this long (s of its cooldown left). */
const CHEER_GAP = 2;
const CHEERS = ['Do that again.', 'Is that… allowed?', 'Put that in the training set. Name it after me.', 'I am telling everyone about this.', 'Faster than Link!'];
const THANKS: Record<Grade, string[]> = {
  Speedy: ['That was faster than the app said. The app is never right.', 'Five stars. Don\'t tell anyone how.'],
  Normal: ['Thanks. Right on time, which in Seattle is early.', 'Made it. I\'ll rate you when my hands stop shaking.'],
  Slow: ['I could have taken the 49.', 'We got here. I\'ll say that.'],
};
const LATE_LINES = ['I\'ll walk. It\'s faster.', 'Let me out here. I\'m taking the 49.', 'I\'m getting a scooter.'];
/** What a rider says after someone had to leap clear; only at-fault leaps get a reaction. */
const INCIDENT_LINES: Record<'crosswalk' | 'walk', string[]> = {
  crosswalk: ['They had the little walking man. I saw the little walking man.', 'That man was holding a latte.', "I'm leaving a review. A long one."],
  walk: ['Sidewalks are for people. That was a person.', 'That woman was holding a latte. She is still holding the latte. Respect.', 'Is that a Seattle thing or a you thing?'],
};
/** What a rider says on the tow truck's hook. */
const TOW_LINES = ['I asked for a taxi. Not a ferry.', 'I have lived in Seattle nine years. My socks have never been this wet.', 'Is this the scenic route?'];
/** How the notices and the money feed say where it happened. */
export const FOOTING_TEXT: Record<Footing, string> = {
  crosswalk: 'in a crosswalk', jaywalk: 'mid-block', kerb: 'stepping off the kerb', sidewalk: 'on the sidewalk', plaza: 'on a pedestrian street', road: 'in the roadway',
};

/** What driving the shift cost you, in dollars (billed on the shift statement). */
export interface ShiftCosts {
  /** Vehicle lease, per hour on the shift clock. */
  lease: number;
  /** Charging: per km driven, plus every second of boost. */
  charging: number;
  /** Commercial rideshare insurance, per hour. */
  insurance: number;
  /** Licence-strike fines (already taken from your cut when they happened). */
  fines: number;
  /** Body work after crashes. */
  damage: number;
}

/** A rider's line, shown as a speech bubble. */
export interface Speech { who: string; text: string; seq: number }

/** What the meter prints at drop-off. */
export interface RideReceipt {
  /** Ride number this shift. */
  n: number;
  /** Where the rider was picked up. */
  from: string;
  /** Route length (km) and seconds from pickup to drop-off. */
  km: number;
  seconds: number;
  rider: string;
  place: string;
  fare: number;
  tips: number;
  paid: number;
  kept: number;
  yours: number;
  grade: Grade;
  stars: number;
  /** Seconds added to the shift. */
  timeBonus: number;
  /** A Deluxe the rider bought the driver for pulling into a Dick's lot (0 elsewhere); counted in `tips`. */
  deluxe: number;
}

/** How a seeded shift (the daily) is dealt; see `FareGame.start`. */
export interface ShiftOptions {
  slot?: Slot;
  /** Draws dispatch makes: where riders wait, where they go, who they are. */
  dispatch?: () => number;
  /** Draws for what gets said: rider lines, crash notices. */
  chatter?: () => number;
  /** Destination weight multiplier (the theme of the day). */
  boost?: (place: Place) => number;
  /** Bounty dollars per logged dollar; default: what SeaTaxi's autonomy memos left you. */
  bountyRate?: number;
  /** Rider time multiplier (the career's priority dispatch on a free shift); default 1. */
  patience?: number;
  /** The way the taxi faces at the start (x, z), so the first riders wait ahead of it. */
  heading?: [number, number];
}

const cents = (v: number) => Math.round(v * 100) / 100;

/** Pure shift state; only the caller advances time, so map/background pauses are exact. */
export class FareGame {
  phase: Phase = 'idle';
  slot: Slot = SLOTS[0];
  timeLeft = START_SECONDS;
  /** Seconds of shift played; the status clock runs a game minute per second. */
  elapsed = 0;
  earnings = 0;
  completed = 0;
  target: Place | null = null;
  /** The focused or aboard rider: name, kind and portrait seed. */
  rider = '';
  riderKind: Rider | null = null;
  riderSeed = 0;
  /** Seconds the rider aboard has left, out of `rideAllowance`. */
  rideLeft = 0;
  rideAllowance = 0;
  /** System notices (dispatch, crashes, incident reports, resets): the windshield notification. */
  message = "You're offline. Riders can't see you. Neither can SeaTaxi, for now.";
  /** 'alert' for notices that cost you (crashes, incidents, resets); `noticeSeq` increments on each. */
  messageTone: 'info' | 'alert' = 'info';
  noticeSeq = 0;
  /** The rider's last line; `seq` increments on every new one. */
  speech: Speech = { who: '', text: '', seq: 0 };
  /** The last drop-off's receipt (null until one); `rideSeq` increments on every drop-off. */
  lastRide: RideReceipt | null = null;
  rideSeq = 0;
  route: readonly number[] = [];
  /** Riders waiting right now. During pickup, `target` and the rider follow the focused one. */
  offers: Offer[] = [];
  /** The offer the route and arrow lead to (null aboard or idle). */
  focused: Offer | null = null;
  /** Shift totals for the statement. */
  fares = 0;
  tips = 0;
  /** What SeaTaxi paid for your clips (training data). */
  trainingData = 0;
  /** What SeaTaxi kept of the fares. */
  kept = 0;
  /** Clips sold as training data. */
  clips = 0;
  /** Incident reports filed against you (leaps you were at fault for), and what SeaTaxi sold those clips for. */
  incidents = 0;
  incidentData = 0;
  /** Each licence strike's fine this shift, in order (one per incident). */
  strikeFines: number[] = [];
  /** Seconds left of the retraining module: no riders wait until it ends. */
  retraining = 0;
  /** Retraining modules taken this shift. */
  retrainings = 0;
  /** People who leapt clear when you weren't at fault, and what SeaTaxi sold that footage for. */
  scares = 0;
  scareData = 0;
  crashes = 0;
  bestStreak = 1;
  ratings: number[] = [];
  autonomy: { before: number; after: number; memos: string[] } | null = null;
  /** Bounty dollars per logged dollar, after SeaTaxi's autonomy memos (see lore.ts). */
  bountyRate = 1;
  onEvent?: (kind: Event) => void;
  /** Taxi is inside the stop ring (any speed). */
  inZone = false;
  private dwell = 0;
  private routeTimer = 0;
  /** Router version the current route was planned on: a district arriving refines it (jumps become streets). */
  private routeVersion = -1;
  private from = -1;
  private rideTime = 0;
  private rideDistance = 0;
  private ridePickup = '';
  private rideBase = 0;
  private rideTips = 0;
  private rideIncidents = 0;
  private chatCooldown = 0;
  private warned = false;
  private lastPlace: Place | null = null;
  private nextOfferId = 1;
  /** The player chose the focus (Tab); otherwise it follows the nearest offer. */
  private manualFocus = false;
  /** Meters driven and seconds boosted this shift (charging), and the per-event bills. */
  private odometer = 0;
  private boostSeconds = 0;
  private lastX = NaN;
  private lastZ = NaN;
  /** The way the taxi last faced on the move (unit): riders are dealt ahead of it, and rides go on that way. */
  private hx = 0;
  private hz = 0;
  private fines = 0;
  private damage = 0;
  /** Where riders go: the map's named places (never a home address). */
  private readonly dests: Place[];
  /** Parking lots (flat [x, z, ...] rings) by place name: the Dick's lots, where a drop-off buys the driver a Deluxe. */
  private readonly lots: Map<string, number[][]>;
  /** The taxi is in the target's lot rather than at its curb. */
  private inLot = false;
  /** Names of the places this shift's latest rides went to, newest last. */
  private recent: string[] = [];
  /** This shift's random streams: dispatch (who waits where, going where) and chatter (what anyone says). */
  private rng: () => number;
  private chatter: () => number;
  private boost: ((place: Place) => number) | null = null;
  private patience = 1;
  /** Seconds left until someone jumping clear is a new incident (and strike), not the same one. */
  private quiet = 0;
  /** The pickup hint has been shown this shift. */
  private hinted = false;

  /** `random` drives shifts started without their own streams (free shifts); `lots` are the Dick's lots. */
  constructor(
    private readonly router: Router,
    places: Place[],
    private readonly random = Math.random,
    lots: readonly { place: string; lots: number[][] }[] = [],
  ) {
    this.lots = new Map(lots.map((l) => [l.place, l.lots]));
    this.dests = places.filter((p) => !isHome(p.name));
    this.rng = this.chatter = random;
  }

  /** Plan position of a place's street node. */
  private at(place: Place): [number, number] {
    const p = this.router.node(place.node)!;
    return [p[0], p[2]];
  }

  /** Weighted draw; null for an empty or weightless list. */
  private draw<T extends { weight: number }>(list: T[]): T | null {
    const total = list.reduce((s, c) => s + c.weight, 0);
    if (!(total > 0)) return null;
    let roll = this.rng() * total;
    return list.find((c) => (roll -= c.weight) < 0) ?? list[list.length - 1];
  }

  /** 0..1 progress of the current stop. */
  get stopProgress() { return Math.min(1, this.dwell / STOP_DWELL); }

  /** Driver rating this shift (riders' average), or null before the first drop-off. */
  get rating(): number | null {
    return this.ratings.length ? this.ratings.reduce((s, r) => s + r, 0) / this.ratings.length : null;
  }

  /** Shift length so far on the game clock (a game minute per second played), in hours. */
  get hours(): number { return this.elapsed / 60; }

  /** What the shift has cost the driver so far. */
  get costs(): ShiftCosts {
    const km = this.odometer / 1000;
    return {
      lease: cents(this.hours * DRIVER_COSTS.LEASE_PER_HOUR),
      charging: cents(km * DRIVER_COSTS.CHARGING_PER_KM + this.boostSeconds * DRIVER_COSTS.CHARGING_PER_BOOST_SECOND),
      insurance: cents(this.hours * DRIVER_COSTS.INSURANCE_PER_HOUR),
      fines: this.fines,
      damage: this.damage,
    };
  }

  /** The status clock: the slot's start time plus a game minute per second played. */
  get clock(): string {
    const minutes = Math.floor(this.slot.start + this.elapsed) % (24 * 60);
    const h = Math.floor(minutes / 60), m = minutes % 60;
    return `${this.slot.day} ${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
  }

  /**
   * Start a shift. Without options: a random slot different from the last, the game's random
   * source, and the bounty rate SeaTaxi's autonomy memos left you. A seeded shift (the daily)
   * passes its slot, streams, theme and a fixed bounty rate so a replay deals the same riders.
   */
  start(x: number, z: number, options: ShiftOptions = {}) {
    this.rng = options.dispatch ?? this.random;
    this.chatter = options.chatter ?? this.random;
    this.boost = options.boost ?? null;
    this.patience = options.patience ?? 1;
    [this.hx, this.hz] = options.heading ?? [0, 0];
    this.quiet = 0; this.hinted = false;
    this.slot = options.slot ?? this.pick(SLOTS.filter((s) => s !== this.slot));
    this.timeLeft = START_SECONDS; this.elapsed = 0; this.earnings = this.completed = 0;
    this.fares = this.tips = this.trainingData = this.kept = this.clips = this.incidents = this.incidentData = this.crashes = 0; this.bestStreak = 1; this.ratings = [];
    this.strikeFines = []; this.retraining = this.retrainings = this.scares = this.scareData = 0;
    this.odometer = this.boostSeconds = this.fines = this.damage = 0; this.lastX = this.lastZ = NaN;
    this.autonomy = null; this.lastRide = null; this.lastPlace = null; this.warned = false; this.chatCooldown = 0;
    this.offers = []; this.focused = null; this.manualFocus = false; this.recent = []; this.rider = ''; this.riderKind = null;
    this.bountyRate = options.bountyRate ?? bountyRate(loadAutonomy());
    this.dispatch(x, z);
    if (this.phase !== 'ended') this.onEvent?.('start');
  }

  /** Lead the route to the next waiting rider instead of the nearest one (Tab). */
  cycleFocus() {
    if (this.phase !== 'pickup' || this.offers.length < 2) return;
    const i = this.focused ? this.offers.indexOf(this.focused) : -1;
    this.manualFocus = true;
    this.setFocus(this.offers[(i + 1) % this.offers.length]);
  }

  /** What the rider is paying right now: fare, what's left of the speed bonus, tips so far. */
  get meter(): number {
    return this.phase === 'dropoff' ? this.rideBase + this.speedBonus() + this.rideTips : 0;
  }

  private speedBonus() {
    return this.rideAllowance > 0 ? SPEED_BONUS * (this.rideLeft / this.rideAllowance) : 0;
  }

  private pick<T>(list: readonly T[], random = this.rng): T {
    return list[Math.floor(random() * list.length) % list.length];
  }

  private say(lines: string[]) {
    this.speak(this.pick(lines, this.chatter));
  }

  private speak(text: string) {
    this.speech = { who: this.rider, text, seq: this.speech.seq + 1 };
  }

  /**
   * A clip was logged. SeaTaxi pays for the training data straight into earnings; a rider aboard
   * adds a tip to the meter, paid with the fare. Returns the bounty.
   */
  logStunt(stunt: Stunt): number {
    if (this.phase !== 'pickup' && this.phase !== 'dropoff') return 0;
    const bounty = cents(stunt.amount * this.bountyRate);
    this.earnings = cents(this.earnings + bounty);
    this.trainingData += bounty;
    this.clips++;
    this.bestStreak = Math.max(this.bestStreak, stunt.multiplier);
    if (this.phase === 'dropoff') {
      this.rideTips += bounty * TIP_SHARE;
      // A clip is worth talking about even right after another remark.
      if (this.chatCooldown < CHEER_GAP) { this.say(CHEERS); this.chatCooldown = 4; }
    }
    return bounty;
  }

  /**
   * Someone had to leap clear of a taxi that would have hit them in a crosswalk or on a sidewalk
   * or plaza. It generates training data (for SeaTaxi, not you), you get a licence strike (the
   * first each shift a warning, then an escalating fine on the spot), and the ride loses a star;
   * from the RETRAINING_STRIKE-th strike on, the waiting riders leave for a retraining module.
   * Ploughing through one crowd is one incident: people who jump clear before the taxi has gone
   * STRIKE_QUIET seconds without anyone jumping clear add footage, not strikes. Returns the fine,
   * or null when it was part of the incident already reported.
   */
  incident(label: string, where: Footing, dataValue: number): number | null {
    if (this.phase !== 'pickup' && this.phase !== 'dropoff') return 0;
    this.incidentData = cents(this.incidentData + dataValue);
    const same = this.quiet > 0;
    this.quiet = STRIKE_QUIET;
    if (same) return null;
    const fines = DRIVER_COSTS.STRIKE_FINES;
    const fine = fines[Math.min(this.strikeFines.length, fines.length - 1)];
    this.strikeFines.push(fine);
    this.incidents++;
    this.earnings = cents(this.earnings - fine);
    this.fines += fine;
    const strike = this.strikeFines.length;
    const retrain = strike >= DRIVER_COSTS.RETRAINING_STRIKE;
    if (retrain) {
      this.retraining = DRIVER_COSTS.RETRAINING_SECONDS;
      this.retrainings++;
      this.offers = []; this.focused = null; this.manualFocus = false;
      if (this.phase === 'pickup') { this.target = null; this.route = []; }
    }
    const next = fines[Math.min(strike, fines.length - 1)];
    this.notify(`Incident report: a ${label} had to jump clear ${FOOTING_TEXT[where]}. SeaTaxi sold the footage for $${dataValue.toFixed(2)}. ` +
      (fine ? `Licence strike ${strike}: you're fined $${fine}.` : `Warning: licence strike ${strike}. No fine this time; the next one is $${next}.`) +
      (retrain ? ` Dispatch paused for a mandatory retraining module (${DRIVER_COSTS.RETRAINING_SECONDS} s).` : ''), 'alert');
    if (this.phase === 'dropoff') {
      this.rideIncidents++;
      this.say(INCIDENT_LINES[where === 'crosswalk' ? 'crosswalk' : 'walk']);
    }
    this.chatCooldown = 5;
    return fine;
  }

  /** Someone leapt clear and you weren't at fault: SeaTaxi sells the footage, you get nothing. */
  scare(dataValue: number) {
    if (this.phase !== 'pickup' && this.phase !== 'dropoff') return;
    this.scares++;
    this.scareData = cents(this.scareData + dataValue);
    this.quiet = STRIKE_QUIET;
  }

  /**
   * A crash. SeaTaxi's autopilot "disengaged" a moment before impact, so it's the driver's crash:
   * body work is billed on the shift statement. Returns the damage.
   */
  crash(impact: number, lostStreak: number): number {
    if (this.phase !== 'pickup' && this.phase !== 'dropoff') return 0;
    const damage = Math.round(impact * DRIVER_COSTS.DAMAGE_PER_IMPACT);
    this.crashes++;
    this.damage += damage;
    const before = (0.2 + this.chatter() * 0.5).toFixed(1);
    this.notify(`Autopilot disengaged ${before} s before impact. This one's yours. Damage: $${damage}, billed at the end of your shift.`, 'alert');
    if (this.phase === 'dropoff' && lostStreak > 1) this.speak(`Booo. You had a ×${lostStreak} going.`);
    this.chatCooldown = 4;
    return damage;
  }

  /**
   * The taxi went into the water (`water`: 'bay' or 'lake') and was towed out to the nearest
   * street. The tow and the water-ingress inspection go on the shift's damage bill; the route
   * starts over from where the truck left you. Returns the fee.
   */
  tow(water: 'bay' | 'lake'): number {
    this.dwell = 0; this.from = -1; this.routeTimer = 0;
    if (this.phase !== 'pickup' && this.phase !== 'dropoff') return 0;
    const fee = DRIVER_COSTS.TOW_FEE;
    this.damage += fee;
    const before = (0.2 + this.chatter() * 0.5).toFixed(1);
    this.notify(`Autopilot disengaged ${before} s before the ${water}. Tow and water-ingress inspection: $${fee}, billed at the end of your shift. The taxi is not rated for marine use.`, 'alert');
    if (this.phase === 'dropoff') this.say(TOW_LINES);
    this.chatCooldown = 5;
    return fee;
  }

  /** The candidate nearest `from` by road (going on, the way the taxi faces), the first listed on a tie; null if none routes. */
  private closest(from: number, candidates: Place[]): Place | null {
    let best: Place | null = null, distance = Infinity;
    for (const c of candidates) {
      const path = this.onward(from, c.node);
      if (!path.length) continue;
      const d = this.router.distance(path);
      if (d < distance) { best = c; distance = d; }
    }
    return best;
  }

  /**
   * The route from `from` to `to` for a taxi heading (hx, hz): the cheapest, unless that starts by
   * turning back, a three-point turn on most streets. Then the cheapest that goes on and never
   * comes back through `from`: round the block, as a driver would, if that is at most ROUND_MAX
   * longer.
   */
  private onward(from: number, to: number): readonly number[] {
    const path = this.router.route(from, to);
    if (path.length < 2 || !(this.hx || this.hz) || this.heading(from, path[1]) > -U_TURN) return path;
    let best = path, cost = this.router.distance(path) + ROUND_MAX;
    for (const n of this.router.neighbours(from)) {
      if (!this.router.node(n) || this.heading(from, n) <= -U_TURN) continue;
      const rest = this.router.route(n, to, from, ROUND_BUDGET);
      if (!rest.length) continue;
      const d = this.router.distance([from, n]) + this.router.distance(rest);
      if (d < cost) { cost = d; best = [from, ...rest]; }
    }
    return best;
  }

  /** Cosine between the hop a→b and the taxi's heading. */
  private heading(a: number, b: number): number {
    const p = this.router.node(a)!, q = this.router.node(b)!;
    return ((q[0] - p[0]) * this.hx + (q[2] - p[2]) * this.hz) / (Math.hypot(q[0] - p[0], q[2] - p[2]) || 1);
  }

  /** Riders farther than GONE from (x, z), or on a district that has left, are gone. */
  private prune(x: number, z: number) {
    for (let i = this.offers.length - 1; i >= 0; i--) {
      const p = this.router.node(this.offers[i].place.node);
      if (p && Math.hypot(p[0] - x, p[2] - z) < GONE) continue;
      const [o] = this.offers.splice(i, 1);
      if (o === this.focused) { this.focused = null; this.manualFocus = false; }
    }
  }

  /**
   * Top up the waiting riders to OFFER_COUNT on the streets within SPAWN_MAX of the taxi by road,
   * more of them ahead of it, SPAWN_GAP apart; one always waits close, going round the corner, so a
   * newcomer's first ride is a short one.
   */
  private fillOffers() {
    if (this.retraining > 0 || this.offers.length >= OFFER_COUNT) return;
    const here = this.router.node(this.from);
    if (!here) return;
    const spots: { node: number; road: number; ahead: number; junction: boolean; weight: number }[] = [];
    const reach = this.router.within(this.from, SPAWN_MAX);
    for (const [node, road] of reach) {
      const speed = this.router.speedOf(node);
      if (road < SPAWN_MIN || speed <= PEDESTRIAN_ROUTE_SPEED || speed > SPAWN_SPEED) continue;
      const [x, , z] = this.router.node(node)!;
      const dx = x - here[0], dz = z - here[2];
      const ahead = (dx * this.hx + dz * this.hz) / (Math.hypot(dx, dz) || 1);
      spots.push({ node, road, ahead, junction: this.router.neighbours(node).length > 2, weight: 1 + AHEAD * Math.max(0, ahead) });
    }
    while (this.offers.length < OFFER_COUNT) {
      const waiting = this.offers.map((o) => this.router.node(o.place.node)!);
      const open = spots.filter((s) => {
        const [x, , z] = this.router.node(s.node)!;
        return waiting.every((q) => Math.hypot(q[0] - x, q[2] - z) >= SPAWN_GAP);
      });
      // Riders wait mid-block (no more than two ways on), not in the middle of a junction. The
      // close rider (a short ride) stands nearer by road than everyone else, down the street ahead
      // where there is one (at the next junction if nothing nearer is), else roughly ahead: the
      // nearest rider is always one a newcomer can see and deliver.
      const close = !this.offers.some((o) => (reach.get(o.place.node) ?? Infinity) < SPAWN_NEAR);
      let pool = open.filter((s) => close === s.road < SPAWN_NEAR && !s.junction);
      if (close) {
        const sight = this.straightAhead(SPAWN_NEAR);
        const inSight = pool.filter((s) => sight.has(s.node));
        const corner = open.filter((s) => s.road < SPAWN_NEAR && sight.has(s.node));
        const roughly = pool.filter((s) => s.ahead > AHEAD_IN_SIGHT);
        pool = inSight.length ? inSight : corner.length ? corner : roughly.length ? roughly : pool;
      }
      const first = close ? 1 : this.offers.some((o) => o.tier === 'red' || o.tier === 'orange') ? TIERS.length : 2;
      const spot = this.draw(pool.length ? pool : open.filter((s) => !s.junction));
      if (!spot) return;
      spots.splice(spots.indexOf(spot), 1);
      const offer = this.deal(spot, first, reach);
      if (offer) this.offers.push(offer);
    }
  }

  /** Street nodes straight down the road ahead of the taxi (bending no more than ~20° a hop), up to `max` m. */
  private straightAhead(max: number): Set<number> {
    const out = new Set<number>();
    let at = this.from, dx = this.hx, dz = this.hz, run = 0;
    while ((dx || dz) && run < max) {
      const p = this.router.node(at)!;
      let next = -1, best = 0.94, l = 0;
      for (const n of this.router.neighbours(at)) {
        const q = this.router.node(n);
        const len = q ? Math.hypot(q[0] - p[0], q[2] - p[2]) : 0;
        const dot = len ? ((q![0] - p[0]) * dx + (q![2] - p[2]) * dz) / len : 0;
        if (dot > best) { best = dot; next = n; l = len; }
      }
      if (next < 0) break;
      const q = this.router.node(next)!;
      dx = (q[0] - p[0]) / l; dz = (q[2] - p[2]) / l;
      run += l;
      at = next;
      out.add(at);
    }
    return out;
  }

  /**
   * A rider at `spot`: a ride length (one of the `first` shortest colours if any place is that
   * far, else red or orange, else any), a named place that far by road (or nearer, coloured by
   * the road it really is), and someone who would go there. Null if nowhere routes. The ride goes
   * on the way the taxi comes in where it can: a route that starts back toward the taxi (`reach`:
   * its distances by road) asks for a U-turn on the spot, a three-point turn on most streets.
   */
  private deal(spot: { node: number; road: number }, first: number, reach: ReadonlyMap<number, number>): Offer | null {
    const [sx, , sz] = this.router.node(spot.node)!;
    const here = this.router.node(this.from)!;
    // The way the taxi arrives, roughly: from where it is now to the spot.
    const inX = sx - here[0], inZ = sz - here[2];
    const bands: { place: Place; weight: number; on: boolean }[][] = TIERS.map(() => []);
    let nearest = this.dests[0], near = Infinity;
    for (const place of this.dests) {
      const [x, z] = this.at(place);
      const crow = Math.hypot(x - sx, z - sz);
      if (crow < near) { near = crow; nearest = place; }
      if (place === this.lastPlace) continue;
      const weight = (this.boost?.(place) ?? 1) * (this.recent.includes(place.name) ? RECENT_WEIGHT : 1);
      // On past the spot, the way the taxi comes in: tried first.
      const on = (x - sx) * inX + (z - sz) * inZ > 0;
      TIERS.forEach(([, lo, hi], i) => { if (crow * DETOUR[0] < hi && crow * DETOUR[1] >= lo) bands[i].push({ place, weight, on }); });
    }
    const weigh = (upTo: number) => TIERS.map(([, , , weight], i) => ({ i, weight: bands[i].length && i < upTo ? weight : 0 }));
    const aim = this.draw(weigh(first)) ?? this.draw(weigh(2)) ?? this.draw(weigh(TIERS.length));
    if (!aim) return null;
    const band = bands[aim.i], [, lo, hi] = TIERS[aim.i];
    // A few tries for a place that far by road, places on past the spot first; else the longest
    // ride tried that goes on and is no farther, else the longest tried.
    let ride: { place: Place; distance: number; onward: boolean } | null = null;
    for (let tries = 0; tries < DEAL_TRIES && !(ride && ride.onward && ride.distance >= lo); tries++) {
      const ahead = band.filter((b) => b.on);
      const c = this.draw(ahead.length ? ahead : band);
      if (!c) break;
      band.splice(band.indexOf(c), 1);
      const path = this.router.route(spot.node, c.place.node);
      const distance = path.length ? this.router.distance(path) : Infinity;
      if (distance < TIERS[0][1] || distance >= hi) continue;
      const onward = path.length < 2 || (reach.get(path[1]) ?? Infinity) >= spot.road;
      if (!ride || (onward && !ride.onward) || (onward === ride.onward && distance > ride.distance)) ride = { place: c.place, distance, onward };
    }
    if (!ride) return null;
    const { place, distance } = ride;
    const fits = RIDERS.filter((r) => r.to.includes(place.name));
    const names = new Set([this.rider, ...this.offers.map((o) => o.name)]);
    const next = this.router.neighbours(spot.node)[0];
    const face = (next === undefined ? undefined : this.router.node(next)) ?? [sx, 0, sz + 1];
    return {
      id: this.nextOfferId++,
      place: { name: `near ${nearest.name}`, node: spot.node, yaw: 0, face: [face[0], face[1], face[2]] },
      dest: place, tier: TIERS.find(([, , top]) => distance < top)![0],
      rideDistance: distance, fare: FLAG_DROP + distance * PER_METER,
      name: this.pick(NAMES.filter((n) => !names.has(n))),
      rider: this.pick(fits.length ? fits : ANYONE),
      seed: Math.floor(this.rng() * 2 ** 31),
    };
  }

  /** Lead the route (and the rider shown) to `offer`. */
  private setFocus(offer: Offer) {
    if (offer !== this.focused) this.dwell = 0;
    this.focused = offer;
    this.target = offer.place;
    this.route = this.from >= 0 ? this.onward(this.from, offer.place.node) : [];
    this.rider = offer.name; this.riderKind = offer.rider; this.riderSeed = offer.seed;
  }

  /** Focus the nearest waiting rider by road, unless the player picked one. */
  private refocus() {
    if (this.manualFocus && this.focused && this.offers.includes(this.focused)) { this.setFocus(this.focused); return; }
    this.manualFocus = false;
    const nearest = this.closest(this.from, this.offers.map((o) => o.place));
    const offer = nearest ? this.offers.find((o) => o.place === nearest) : this.offers[0];
    if (offer) this.setFocus(offer);
    else { this.focused = null; this.target = null; this.route = []; }
  }

  /** Back to looking for riders, from (x, z). */
  private dispatch(x: number, z: number) {
    this.from = this.router.nearest(x, z);
    this.phase = 'pickup';
    this.riderKind = null;
    this.dwell = 0;
    this.manualFocus = false;
    this.prune(x, z);
    this.fillOffers();
    this.routeTimer = this.offers.length ? 0 : 0.8;
    this.refocus();
    if (!this.offers.length && !this.completed && !this.ratings.length) this.notify('No riders reachable from here. Drive back onto the map and dispatch will find you.');
  }

  /** The retraining module is done: riders wait around the taxi again. */
  private resumeDispatch(x: number, z: number) {
    this.from = this.router.nearest(x, z);
    this.fillOffers();
    if (this.phase === 'pickup') { this.routeTimer = 0; this.refocus(); }
    this.notify(`Retraining module complete: ${this.strikeFines.length} licence strikes this shift. Dispatch is back online.`);
  }

  private pickup(offer: Offer) {
    this.offers.splice(this.offers.indexOf(offer), 1);
    this.focused = null;
    this.rider = offer.name; this.riderKind = offer.rider; this.riderSeed = offer.seed;
    this.phase = 'dropoff'; this.target = offer.dest; this.route = this.onward(offer.place.node, offer.dest.node);
    this.from = offer.place.node; this.ridePickup = offer.place.name; this.routeTimer = this.dwell = this.rideTime = this.rideIncidents = 0;
    this.rideDistance = this.router.distance(this.route);
    this.rideAllowance = this.rideLeft = (RIDE_SECONDS + this.rideDistance / RIDE_PACE) * this.patience;
    this.recent = [...this.recent, offer.dest.name].slice(-RECENT_PLACES);
    this.rideBase = FLAG_DROP + this.rideDistance * PER_METER; this.rideTips = 0;
    this.speak(offer.rider.line.replace('{place}', offer.dest.name));
    this.chatCooldown = 4;
    this.onEvent?.('pickup');
  }

  update(dt: number, x: number, y: number, z: number, t: CarTelemetry) {
    if ((this.phase !== 'pickup' && this.phase !== 'dropoff') || dt <= 0) return;
    this.timeLeft = Math.max(0, this.timeLeft - dt);
    this.elapsed += dt;
    // Charging: distance driven (teleports and resets don't count) and seconds of boost.
    const step = Math.hypot(x - this.lastX, z - this.lastZ);
    const paced = step < MAX_ODOMETER_STEP;
    if (paced) this.odometer += step;
    // The taxi's pace for the route look-ahead (none across a teleport or a reset), and the way it
    // faces (backing up, the other way to how it moves).
    const vx = paced ? (x - this.lastX) / dt : 0, vz = paced ? (z - this.lastZ) / dt : 0;
    const speed = Math.hypot(vx, vz);
    if (speed > 2) { const facing = t.forwardSpeed < 0 ? -speed : speed; this.hx = vx / facing; this.hz = vz / facing; }
    this.lastX = x; this.lastZ = z;
    if (t.boosting) this.boostSeconds += dt;
    // Expiry wins over arrival: a late delivery never earns money or rescues an expired run.
    if (this.timeLeft === 0) { this.end('Shift complete. Dispatch has logged off. Please remain available.'); return; }
    if (!this.warned && this.timeLeft <= 20) { this.warned = true; this.onEvent?.('warning'); }
    this.chatCooldown = Math.max(0, this.chatCooldown - dt);
    this.quiet = Math.max(0, this.quiet - dt);
    // The rings explain themselves; only a newcomer who hasn't stopped in one yet gets told.
    if (!this.hinted && this.elapsed >= HINT_AFTER && this.phase === 'pickup' && !this.completed && !this.ratings.length && this.offers.length) {
      this.hinted = true;
      this.notify('Stop in any ring to pick a rider up. Red rings are short rides; green ones cross town.');
    }
    if (this.phase === 'dropoff') {
      this.rideTime += dt;
      if ((this.rideLeft = Math.max(0, this.rideLeft - dt)) === 0) { this.late(x, z); return; }
    }
    if (this.retraining > 0 && (this.retraining = Math.max(0, this.retraining - dt)) === 0) this.resumeDispatch(x, z);
    this.routeTimer -= dt;
    if (this.routeTimer <= 0) {
      this.routeTimer = 0.8;
      const from = this.router.nearest(x, z);
      const moved = from !== this.from;
      this.from = from;
      // Riders left behind are gone; new ones wait ahead.
      this.prune(x, z);
      this.fillOffers();
      if (this.phase === 'pickup') this.refocus();
      else if (this.target && this.router.version !== this.routeVersion) this.route = this.onward(from, this.target.node);
      else if (this.target && moved) {
        // Still on the route, it just gets shorter (a fresh one could turn back on the taxi); off it, a new one.
        const k = this.route.indexOf(from);
        this.route = k >= 0 ? this.route.slice(k) : this.onward(from, this.target.node);
      }
      this.routeVersion = this.router.version;
    } else if (this.routeTimer <= LOOKAHEAD_WINDOW && this.phase === 'dropoff' && this.target) {
      // The check runs on the first frame that takes the timer to 0: that many frames of this one.
      const ahead = Math.ceil(this.routeTimer / dt) * dt;
      const next = this.router.nearest(x + vx * ahead, z + vz * ahead);
      if ((next !== this.from && !this.route.includes(next)) || this.router.version !== this.routeVersion) this.router.prefetch(next, this.target.node, LOOKAHEAD_BUDGET);
    }
    if (this.phase === 'pickup') {
      // Any waiting rider can be picked up, not just the one the route leads to.
      let at: Offer | null = null;
      for (const o of this.offers) {
        const p = this.router.node(o.place.node);
        if (p && Math.hypot(x - p[0], z - p[2]) <= STOP_RADIUS && Math.abs(y - p[1]) < 3) { at = o; break; }
      }
      this.inZone = at !== null;
      if (at && at !== this.focused) this.setFocus(at);
      this.dwell = at && t.speed < STOP_SPEED && t.grounded >= 2 ? this.dwell + dt : 0;
      if (at && this.dwell >= STOP_DWELL) this.pickup(at);
      return;
    }
    if (!this.target || !this.route.length) { this.dwell = 0; this.inZone = false; return; }
    const p = this.router.node(this.target.node)!;
    // A place with a lot also takes the drop-off anywhere in the lot.
    const lots = this.lots.get(this.target.name);
    this.inLot = !!lots && lots.some((ring) => inRing(x, z, ring));
    this.inZone = this.inLot || (Math.hypot(x - p[0], z - p[2]) <= STOP_RADIUS && Math.abs(y - p[1]) < 3);
    const arrived = this.inZone && t.speed < STOP_SPEED && t.grounded >= 2;
    this.dwell = arrived ? this.dwell + dt : 0;
    if (this.dwell >= STOP_DWELL) this.dropoff(x, z);
  }

  /** Rider pays the meter; SeaTaxi keeps most of the fare; tips reach the driver in full. */
  private dropoff(x: number, z: number) {
    const share = this.rideLeft / this.rideAllowance;
    const { grade, bonus, stars } = GRADES.find((g) => share >= g.left)!;
    const fare = this.rideBase + this.speedBonus();
    // Pulled into a Dick's lot: the rider comes back from the window with a Deluxe for the driver.
    const deluxe = this.inLot ? DELUXE_TIP : 0;
    const tips = this.rideTips + deluxe;
    const yours = fare * DRIVER_CUT + tips;
    const kept = fare - fare * DRIVER_CUT;
    const rating = Math.max(1, stars - this.rideIncidents);
    this.earnings = cents(this.earnings + yours);
    this.fares += fare * DRIVER_CUT;
    this.kept += kept;
    this.tips += tips;
    this.ratings.push(rating);
    this.completed++;
    this.timeLeft += bonus;
    this.lastRide = {
      n: this.completed, rider: this.rider, place: this.target?.name ?? '', from: this.ridePickup, km: this.rideDistance / 1000, seconds: this.rideTime,
      fare, tips, paid: fare + tips, kept, yours, grade, stars: rating, timeBonus: bonus, deluxe,
    };
    this.rideSeq++;
    this.say(deluxe ? DELUXE_THANKS : THANKS[grade]);
    this.chatCooldown = 4;
    this.lastPlace = this.target;
    this.onEvent?.('dropoff');
    this.dispatch(x, z);
  }

  /** The rider's time ran out: they get out where they are, without paying; tips go with them. */
  private late(x: number, z: number) {
    this.ratings.push(1);
    this.say(LATE_LINES);
    this.notify(`Out of time: ${this.rider} got out and walked. No fare, no tips.`, 'alert');
    this.chatCooldown = 4;
    this.onEvent?.('late');
    this.dispatch(x, z);
  }

  /** End the shift early; the statement bills the hours actually worked. */
  clockOut() {
    if (this.phase !== 'pickup' && this.phase !== 'dropoff') return;
    this.end('You clocked out early. SeaTaxi has noted your commitment level.');
  }

  private notify(text: string, tone: 'info' | 'alert' = 'info') {
    this.message = text;
    this.messageTone = tone;
    this.noticeSeq++;
  }

  resetPenalty() {
    if (this.phase !== 'pickup' && this.phase !== 'dropoff') return;
    this.timeLeft = Math.max(0, this.timeLeft - 5);
    this.dwell = 0; this.from = -1; this.routeTimer = 0;
    this.notify('Reset: −5 seconds. Your rider was told it was "a software thing."', 'alert');
    if (!this.timeLeft) this.end('Shift complete. Dispatch has logged off. Please remain available.');
  }

  private end(message: string) {
    if (this.phase === 'pickup' || this.phase === 'dropoff') this.autonomy = saveAutonomy(this.trainingData);
    this.phase = 'ended'; this.target = null; this.route = []; this.dwell = 0; this.inZone = false;
    this.offers = []; this.focused = null;
    this.notify(message);
    this.onEvent?.('gameover');
  }
}

/** Even-odd test of (x, z) against a flat [x, z, x, z, ...] ring. */
function inRing(x: number, z: number, ring: number[]) {
  let inside = false;
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
    const xi = ring[i], zi = ring[i + 1], xj = ring[j], zj = ring[j + 1];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}
