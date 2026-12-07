import type { CarTelemetry, Jolts } from './car';
import { bountyRate, COMFORT_ROUTING_FEE, DELUXE_THANKS, DELUXE_TIP, DRIVER_COSTS, DRIVER_CUT, HOME, HOME_SHARE, isHome, loadAutonomy, saveAutonomy, SCENARIOS, SLOTS, type Scenario, type Slot } from './lore';
import { Router, type Place } from './routing';
import type { Footing } from './streetlife';
import type { Stunt } from './stunts';
import { track } from './telemetry';

const SHIFT_SECONDS = 180;
export const STOP_RADIUS = 10;
const STOP_SPEED = 4.5; // m/s (~10 mph): a rolling stop counts
const STOP_DWELL = 0.5;
/** Odometer ignores jumps longer than this in one step (teleports, resets). */
const MAX_ODOMETER_STEP = 20;
const RIDERS = [
  'Alex', 'Morgan', 'Sam', 'Casey', 'Robin', 'Jamie', 'Priya', 'Theo', 'June', 'Marco', 'Dana', 'Kai', 'Noor', 'Eli',
  'Mei', 'Tomás', 'Aisha', 'Hiro', 'Fatima', 'Darnell', 'Linh', 'Rosa', 'Yusuf', 'Ingrid', 'Malia', 'Diego', 'Bao', 'Siobhan',
];
type Phase = 'idle' | 'pickup' | 'dropoff' | 'ended';
type Event = 'start' | 'pickup' | 'dropoff' | 'warning' | 'gameover';

/** How long a ride is, shown by the color of its stop ring and its row in the HUD. */
export type Tier = 'short' | 'medium' | 'long';

/** A rider waiting for a pickup: who, where to, and what it pays. */
export interface Offer {
  id: number;
  place: Place;
  dest: Place;
  /** Route length (m) from pickup to destination. */
  rideDistance: number;
  /** Estimated fare before tips and the speed bonus. */
  fare: number;
  tier: Tier;
  scenario: Scenario;
  rider: string;
  age: number;
  bio: string;
  seed: number;
  /** Seconds left before they give up. */
  patience: number;
  maxPatience: number;
}

/** Fare = flag drop + distance on the quoted route; the speed bonus decays as the ride runs long. */
const FLAG_DROP = 5;
const PER_METER = 0.012;
const SPEED_BONUS = 8;
const COMFORT_TIP = 0.6; // of the fare, at 100% comfort
/** A cheer replaces the last remark once it has been up this long (s of its cooldown left). */
const CHEER_GAP = 2;
/** Pickups: riders wait within this straight-line reach of the taxi (they give up in about a minute). */
const PICKUP_REACH = 1300;
/** Nearest pickup places dispatch falls back to when none is in reach (the edge of the map). */
const FALLBACK_PICKUPS = 6;
/** Riders waiting at once (Crazy Taxi: pick the fare you want). */
const OFFER_COUNT = 3;
/**
 * The route look-ahead starts this long (s) before each route check, once the guess of where the
 * taxi will be is close, and may settle this many nodes a frame (about 0.15 ms on a desktop):
 * enough for three cross-town searches by the check.
 */
const LOOKAHEAD_WINDOW = 0.4;
const LOOKAHEAD_BUDGET = 1500;
/**
 * Metres a road may come out shorter than the straight line between its ends: each jump across an
 * unloaded district counts its street length rounded to the metre (up to 0.5 m short), and no
 * cross-town route takes 64 of them.
 */
const JUMP_SLACK = 32;
/** Seconds a rider waits before giving up, [min, max]. */
const OFFER_PATIENCE: [number, number] = [55, 90];
/** Ride length tiers (m): the stop ring's color tells you which before you commit. */
const SHORT_RIDE = 800;
const LONG_RIDE = 1600;
const CANCEL_LINES = ['took the 49. It was late.', 'is walking. In the rain.', 'booked a rival robotaxi. It is stuck on Pine.', 'gave up and bought a scooter.'];
const MIN_RIDE = 150; // m
/** A rider with nowhere on the map in mind goes somewhere within this (straight-line m). */
const LOCAL_RIDE = 2000;
/** Ride-length mix dispatch aims for, by share of offers. */
const TIER_MIX: [Tier, number][] = [['short', 0.35], ['medium', 0.38], ['long', 0.27]];
/**
 * Straight-line distance (m) that usually routes into each tier: streets run ~1.4x the crow's
 * distance here (hills, one bridge per canal). Long stops at ~4.5 km of road unless the rider
 * asked for somewhere farther by name (Mercer Island, Kirkland).
 */
const TIER_BAND: Record<Tier, [number, number]> = { short: [MIN_RIDE, 520], medium: [520, 1050], long: [1050, 3200] };
/** Places this shift's recent rides used: offered again only at this fraction of their weight. */
const RECENT_PLACES = 8;
const RECENT_WEIGHT = 0.12;
/** Clips on one ride that make a thrill-seeking rider's day; a clean ride gets them to 3 stars. */
const STUNTS_FOR_FIVE_STARS = 4;
/** Comfort a rider loses when someone has to leap clear of a taxi that would have hit them. */
const INCIDENT_COMFORT = 25;
/** What a rider says after one; only at-fault leaps get a reaction. */
const INCIDENT_LINES: Record<'crosswalk' | 'walk', string[]> = {
  crosswalk: [
    'They had the little walking man. I saw the little walking man.',
    'That man was holding a latte.',
    "I'm leaving a review. A long one.",
    'Do they get a cut of the training data?',
  ],
  walk: [
    'Sidewalks are for people. That was a person.',
    'That woman was holding a latte. She is still holding the latte. Respect.',
    "I'm leaving a review. A long one.",
    'Is that a Seattle thing or a you thing?',
  ],
};
/** Comfort a rider loses riding into the water and back out on a hook. */
const TOW_COMFORT = 30;
/** What a rider says on the tow truck's hook. */
const TOW_LINES = [
  'I asked for a taxi. Not a ferry.',
  'I have lived in Seattle nine years. My socks have never been this wet.',
  'Is this the scenic route?',
  "I'm leaving a review. A wet one.",
];
/** How the notices and the money feed say where it happened. */
export const FOOTING_TEXT: Record<Footing, string> = {
  crosswalk: 'in a crosswalk', jaywalk: 'mid-block', kerb: 'stepping off the kerb', sidewalk: 'on the sidewalk', plaza: 'on a pedestrian street', road: 'in the roadway',
};
const THRILL_COMFORT_SHARE = 0.55;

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
  /** Cleaning fees for rides that ended with a rattled rider. */
  cleaning: number;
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
  /** Quoted route length (km) and seconds from pickup to drop-off. */
  km: number;
  seconds: number;
  rider: string;
  place: string;
  fare: number;
  tips: number;
  /** Comfort Routing™ fee (0 unless the rider bought it). */
  comfortFee: number;
  paid: number;
  kept: number;
  yours: number;
  stars: number;
  /** Seconds added to the shift. */
  timeBonus: number;
  /** Cleaning fee this ride added to the shift's costs (0 if the rider was fine). */
  cleaning: number;
  /** A Deluxe the rider bought the driver for pulling into a Dick's lot (0 elsewhere); counted in `tips`. */
  deluxe: number;
}

/** How a seeded shift (the daily) is dealt; see `FareGame.start`. */
export interface ShiftOptions {
  slot?: Slot;
  /** Draws dispatch makes: who waits where, where they go, their patience, names and faces. */
  dispatch?: () => number;
  /** Draws for what gets said: rider lines, cancellations, crash notices. */
  chatter?: () => number;
  /** Rider weight multiplier (the theme of the day). */
  boost?: (scenario: Scenario) => number;
  /** Bounty dollars per logged dollar; default: what SeaTaxi's autonomy memos left you. */
  bountyRate?: number;
  /** Rider patience multiplier (the career's priority dispatch on a free shift); default 1. */
  patience?: number;
}

/** Pure shift state; only the caller advances time, so map/background pauses are exact. */
export class FareGame {
  phase: Phase = 'idle';
  slot: Slot = SLOTS[0];
  timeLeft = SHIFT_SECONDS;
  /** Seconds of shift played; the status clock runs a game minute per second. */
  elapsed = 0;
  earnings = 0;
  completed = 0;
  comfort = 100;
  target: Place | null = null;
  rider = '';
  /** The current rider's card: age, a bio from their kind of ride, and a seed for their portrait. */
  riderAge = 0;
  riderBio = '';
  riderSeed = 0;
  scenario: Scenario = SCENARIOS[0];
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
  /** Riders waiting right now. During pickup, `target` and the rider card follow the focused one. */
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
  /** Seconds left of the retraining module: dispatch deals no new riders until it ends. */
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
  private rideStunts = 0;
  private rideIncidents = 0;
  private chatCooldown = 0;
  private warned = false;
  private lastPlace: Place | null = null;
  private nextOfferId = 1;
  /** The player chose the focus (Tab); otherwise it follows the nearest offer. */
  private manualFocus = false;
  /** The look-ahead's last finished guess: its node and the riders it ranked. */
  private aheadFrom = -1;
  private aheadPlaces: Place[] = [];
  /** Meters driven and seconds boosted this shift (charging), and the per-event bills. */
  private odometer = 0;
  private boostSeconds = 0;
  private lastX = NaN;
  private lastZ = NaN;
  private fines = 0;
  private cleaning = 0;
  private damage = 0;
  private readonly byName: Map<string, Place>;
  /** Parking lots (flat [x, z, ...] rings) by place name: the Dick's lots, where a drop-off buys the driver a Deluxe. */
  private readonly lots: Map<string, number[][]>;
  /** The taxi is in the target's lot rather than at its curb. */
  private inLot = false;
  /** The map's home addresses: what a HOME entry in a from/to list stands for. */
  private readonly homes: Place[];
  /** Each scenario list resolved to weighted places, once per list. */
  private readonly resolved = new Map<readonly string[], { place: Place; weight: number }[]>();
  /** Names of the places this shift's latest rides started and ended at, newest last. */
  private recent: string[] = [];
  /** This shift's random streams: dispatch (who waits where, going where) and chatter (what anyone says). */
  private rng: () => number;
  private chatter: () => number;
  /** Rider weight multiplier for this shift (the daily theme); 1 for everyone otherwise. */
  private boost: ((scenario: Scenario) => number) | null = null;
  /** Rider patience multiplier for this shift. */
  private patience = 1;

  /** `random` drives shifts started without their own streams (free shifts); `lots` are the Dick's lots. */
  constructor(
    private readonly router: Router,
    private readonly places: Place[],
    private readonly random = Math.random,
    lots: readonly { place: string; lots: number[][] }[] = [],
  ) {
    this.lots = new Map(lots.map((l) => [l.place, l.lots]));
    this.byName = new Map(places.map((p) => [p.name, p]));
    this.homes = places.filter((p) => isHome(p.name));
    this.rng = this.chatter = random;
  }

  /**
   * A from/to list as weighted places: each named entry weighs 1 and each HOME entry HOME_SHARE,
   * spread over every home address, so a list with a home in it does not become all homes.
   * Names missing from this map are dropped.
   */
  private resolve(list: readonly string[]) {
    let out = this.resolved.get(list);
    if (out) return out;
    out = [];
    for (const name of list) {
      if (name === HOME) {
        for (const place of this.homes) out.push({ place, weight: HOME_SHARE / this.homes.length });
        continue;
      }
      const place = this.byName.get(name);
      if (place) out.push({ place, weight: 1 });
    }
    this.resolved.set(list, out);
    return out;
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
    const cents = (v: number) => Math.round(v * 100) / 100;
    return {
      lease: cents(this.hours * DRIVER_COSTS.LEASE_PER_HOUR),
      charging: cents(km * DRIVER_COSTS.CHARGING_PER_KM + this.boostSeconds * DRIVER_COSTS.CHARGING_PER_BOOST_SECOND),
      insurance: cents(this.hours * DRIVER_COSTS.INSURANCE_PER_HOUR),
      fines: this.fines,
      cleaning: this.cleaning,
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
   * passes its slot, streams, rider mix and a fixed bounty rate so a replay deals the same riders.
   */
  start(x: number, z: number, options: ShiftOptions = {}) {
    this.rng = options.dispatch ?? this.random;
    this.chatter = options.chatter ?? this.random;
    this.boost = options.boost ?? null;
    this.patience = options.patience ?? 1;
    this.slot = options.slot ?? this.pick(SLOTS.filter((s) => s !== this.slot));
    this.timeLeft = SHIFT_SECONDS; this.elapsed = 0; this.earnings = this.completed = 0; this.comfort = 100;
    this.fares = this.tips = this.trainingData = this.kept = this.clips = this.incidents = this.incidentData = this.crashes = 0; this.bestStreak = 1; this.ratings = [];
    this.strikeFines = []; this.retraining = this.retrainings = this.scares = this.scareData = 0;
    this.odometer = this.boostSeconds = this.fines = this.cleaning = this.damage = 0; this.lastX = this.lastZ = NaN;
    this.autonomy = null; this.lastRide = null; this.lastPlace = null; this.warned = false; this.chatCooldown = 0;
    this.offers = []; this.focused = null; this.manualFocus = false; this.recent = []; this.rider = '';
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
    if (this.phase !== 'dropoff') return 0;
    return this.rideBase + this.speedBonus() + this.rideTips + this.comfortTip();
  }

  /** Route length (m) of the current ride, for the meter's progress bar. */
  get rideLength(): number {
    return this.rideDistance;
  }

  private speedBonus() {
    return Math.max(0, 1 - this.rideTime / (this.rideDistance / 12 + 25)) * SPEED_BONUS * this.scenario.temperament.urgency;
  }

  private comfortTip() {
    return this.rideBase * COMFORT_TIP * (this.comfort / 100) * this.scenario.temperament.comfortTip;
  }

  private pick<T>(list: T[], random = this.rng): T {
    return list[Math.floor(random() * list.length) % list.length];
  }

  private say(lines: string[]) {
    this.speak(this.pick(lines, this.chatter).replace('{place}', this.target?.name ?? 'there'));
  }

  private speak(text: string) {
    this.speech = { who: this.rider, text, seq: this.speech.seq + 1 };
  }

  /**
   * A clip was logged. SeaTaxi pays for the training data straight into earnings (doubled with an
   * insider aboard); the rider may tip on top, paid with the fare. Returns what it paid.
   */
  logStunt(stunt: Stunt): number {
    if (this.phase !== 'pickup' && this.phase !== 'dropoff') return 0;
    const aboard = this.phase === 'dropoff';
    const mood = this.scenario.temperament;
    const bounty = Math.round(stunt.amount * this.bountyRate * (aboard ? mood.bountyBoost : 1) * 100) / 100;
    this.earnings = Math.round((this.earnings + bounty) * 100) / 100;
    this.trainingData += bounty;
    this.clips++;
    this.bestStreak = Math.max(this.bestStreak, stunt.multiplier);
    if (aboard) {
      this.rideStunts++;
      this.rideTips += bounty * mood.tipShare;
      this.comfort = Math.max(0, Math.min(100, this.comfort + mood.stuntComfort));
      // A clip is worth talking about even right after a rough-driving remark.
      if (this.chatCooldown < CHEER_GAP) { this.say(this.scenario.cheer); this.chatCooldown = 4; }
    }
    return bounty;
  }

  /**
   * Someone had to leap clear of a taxi that would have hit them in a crosswalk or on a sidewalk
   * or plaza. It generates training data (for SeaTaxi, not you), you get a licence strike (the
   * first each shift a warning, then an escalating fine on the spot), the rider gets a story and
   * the ride loses a star; from the RETRAINING_STRIKE-th strike on, dispatch pauses for a
   * retraining module. Returns the fine.
   */
  incident(label: string, where: Footing, dataValue: number): number {
    if (this.phase !== 'pickup' && this.phase !== 'dropoff') return 0;
    const fines = DRIVER_COSTS.STRIKE_FINES;
    const fine = fines[Math.min(this.strikeFines.length, fines.length - 1)];
    this.strikeFines.push(fine);
    this.incidents++;
    this.incidentData = Math.round((this.incidentData + dataValue) * 100) / 100;
    this.earnings = Math.round((this.earnings - fine) * 100) / 100;
    this.fines += fine;
    const strike = this.strikeFines.length;
    const retrain = strike >= DRIVER_COSTS.RETRAINING_STRIKE;
    if (retrain) {
      this.retraining = DRIVER_COSTS.RETRAINING_SECONDS;
      this.retrainings++;
    }
    const next = fines[Math.min(strike, fines.length - 1)];
    this.notify(`Incident report: a ${label} had to jump clear ${FOOTING_TEXT[where]}. SeaTaxi sold the footage for $${dataValue.toFixed(2)}. ` +
      (fine ? `Licence strike ${strike}: you're fined $${fine}.` : `Warning: licence strike ${strike}. No fine this time; the next one is $${next}.`) +
      (retrain ? ` Dispatch paused for a mandatory retraining module (${DRIVER_COSTS.RETRAINING_SECONDS} s).` : ''), 'alert');
    if (this.phase === 'dropoff') {
      this.rideIncidents++;
      this.comfort = Math.max(0, this.comfort - INCIDENT_COMFORT);
      this.say(INCIDENT_LINES[where === 'crosswalk' ? 'crosswalk' : 'walk']);
    }
    this.chatCooldown = 5;
    return fine;
  }

  /** Someone leapt clear and you weren't at fault: SeaTaxi sells the footage, you get nothing. */
  scare(dataValue: number) {
    if (this.phase !== 'pickup' && this.phase !== 'dropoff') return;
    this.scares++;
    this.scareData = Math.round((this.scareData + dataValue) * 100) / 100;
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
    if (this.phase === 'dropoff' && lostStreak > 1 && this.scenario.temperament.stuntComfort > 0) this.speak(`Booo. You had a ×${lostStreak} going.`);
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
    this.notify(`Autopilot disengaged ${before} s before the ${water === 'bay' ? 'bay' : 'lake'}. Tow and water-ingress inspection: $${fee}, billed at the end of your shift. The taxi is not rated for marine use.`, 'alert');
    if (this.phase === 'dropoff') {
      this.comfort = Math.max(0, this.comfort - TOW_COMFORT);
      this.say(TOW_LINES);
    }
    this.chatCooldown = 5;
    return fee;
  }

  /**
   * The candidate nearest `from` by road, the first listed on a tie; null if none routes. A road
   * is never shorter than the straight line, so candidates are routed nearest-first in a straight
   * line and the ones farther away than the best road so far are never routed. With a `budget`,
   * the same searches are only prefetched, and undefined means it ran out before the answer.
   */
  private closest(from: number, candidates: Place[], budget?: number): Place | null | undefined {
    const home = this.router.node(from);
    if (!home) return null;
    const crow = candidates.map((p) => { const q = this.router.node(p.node)!; return Math.hypot(q[0] - home[0], q[1] - home[1], q[2] - home[2]); });
    let best = -1, distance = Infinity;
    for (const i of candidates.map((_, i) => i).sort((a, b) => crow[a] - crow[b] || a - b)) {
      // The margin covers rounding in both sums, and a jump's street length stored to the metre
      // (half a metre short at worst per jump), so a road that could tie is still routed.
      if (crow[i] - JUMP_SLACK > distance * (1 + 1e-9)) break;
      const to = candidates[i].node;
      if (budget !== undefined && (budget = this.router.prefetch(from, to, budget)) < 0) return undefined;
      const path = this.router.route(from, to);
      if (!path.length) continue;
      const d = this.router.distance(path);
      if (d < distance || (d === distance && i < best)) { best = i; distance = d; }
    }
    return best < 0 ? null : candidates[best];
  }

  /**
   * Between route checks, a slice of the next check's searches each frame: from the node the taxi
   * will be nearest at the check if it holds its pace, to the riders refocus will rank (or to the
   * drop-off). When the guess holds, the check finds its routes cached instead of costing one frame
   * all of them; the routes are the same either way.
   */
  private lookAhead(x: number, z: number) {
    const from = this.router.nearest(x, z);
    if (this.phase === 'dropoff') {
      if (this.target && (from !== this.from || this.router.version !== this.routeVersion)) this.router.prefetch(from, this.target.node, LOOKAHEAD_BUDGET);
      return;
    }
    if (this.manualFocus && this.focused && this.offers.includes(this.focused)) {
      this.router.prefetch(from, this.focused.place.node, LOOKAHEAD_BUDGET);
      return;
    }
    const places = this.aheadPlaces;
    if (from === this.aheadFrom && places.length === this.offers.length && this.offers.every((o, i) => o.place === places[i])) return;
    const candidates = this.offers.map((o) => o.place);
    if (this.closest(from, candidates, LOOKAHEAD_BUDGET) !== undefined) { this.aheadFrom = from; this.aheadPlaces = candidates; }
  }

  /** A ride length to aim for, drawn by TIER_MIX, then the other tiers nearest in length first. */
  private tierOrder(): Tier[] {
    const aim = this.draw(TIER_MIX.map(([tier, weight]) => ({ tier, weight })))?.tier ?? 'medium';
    if (aim === 'short') return ['short', 'medium', 'long'];
    if (aim === 'long') return ['long', 'medium', 'short'];
    return this.rng() < 0.5 ? ['medium', 'short', 'long'] : ['medium', 'long', 'short'];
  }

  /**
   * Draw from `list` by weight until one routes longer than MIN_RIDE (a few tries); null if none
   * does. Ride lengths come from the router's first-drive graph only (Router.ride), so an offer
   * never depends on which districts happen to be streamed in.
   */
  private routeOne(from: Place, list: { place: Place; weight: number }[], tries: number) {
    const left = [...list];
    while (left.length && tries-- > 0) {
      const c = this.draw(left);
      if (!c) return null;
      left.splice(left.indexOf(c), 1);
      const { distance } = this.router.ride(from.node, c.place.node);
      if (Number.isFinite(distance) && distance > MIN_RIDE) return { place: c.place, distance };
    }
    return null;
  }

  /**
   * Somewhere this kind of rider wants to go from `from`, with the route length; null if nowhere
   * is reachable. The destination is drawn among the rider's places in the band of the ride
   * length dispatch aimed for (`tiers`, best first), so a rider with places all over the map takes
   * short and long rides alike, and the places this shift just visited rarely come up again.
   */
  private destinationFor(from: Place, scenario: Scenario, tiers: Tier[]) {
    const [fx, fz] = this.at(from);
    const recent = new Set(this.recent);
    const options = (list: { place: Place; weight: number }[]) => list.flatMap((c) => {
      if (c.place === from) return [];
      const [x, z] = this.at(c.place);
      const crow = Math.hypot(x - fx, z - fz);
      return crow < MIN_RIDE * 0.7 ? [] : [{ place: c.place, crow, weight: c.weight * (recent.has(c.place.name) ? RECENT_WEIGHT : 1) }];
    });
    let pool = options(this.resolve(scenario.to));
    if (!pool.length) pool = options(this.places.map((place) => ({ place, weight: 1 }))).filter((c) => c.crow < LOCAL_RIDE);
    for (const tier of tiers) {
      const [lo, hi] = TIER_BAND[tier];
      const ride = this.routeOne(from, pool.filter((c) => c.crow >= lo && c.crow < hi), 3);
      if (ride) return ride;
    }
    // Only the far exits (a Mercer Island commuter): whichever of them routes.
    return this.routeOne(from, pool, 4);
  }

  /**
   * Top up the waiting riders to OFFER_COUNT near `from`. Each of the slot's scenarios spreads its
   * weight over its pickup places and the ones within PICKUP_REACH compete, so a kind of rider
   * turns up as often as its slot weight says wherever its places are, and every neighbourhood
   * with places has riders. Recently used places, far ones and riders like the ones already
   * waiting come up less.
   */
  private fillOffers(from: number) {
    // A retraining module holds new riders back; the dispatch stream is only drawn later, not differently.
    if (this.offers.length >= OFFER_COUNT || this.retraining > 0) return;
    const home = this.router.node(from);
    if (!home) return;
    const [hx, , hz] = home;
    const recent = new Set(this.recent);
    const candidates: { scenario: Scenario; place: Place; crow: number; weight: number }[] = [];
    for (const scenario of SCENARIOS) {
      if (!scenario.slots.includes(this.slot.id)) continue;
      const list = this.resolve(scenario.from);
      const total = list.reduce((s, c) => s + c.weight, 0);
      for (const c of list) {
        if (c.place === this.lastPlace) continue;
        const [x, z] = this.at(c.place);
        const share = (scenario.weight * (this.boost?.(scenario) ?? 1) * c.weight) / total;
        candidates.push({ scenario, place: c.place, crow: Math.hypot(x - hx, z - hz), weight: share * (recent.has(c.place.name) ? RECENT_WEIGHT : 1) });
      }
    }
    let pool = candidates.filter((c) => c.crow < PICKUP_REACH);
    if (!pool.length) {
      // Out past the last places (a far exit): the nearest few pickup places, whoever waits there.
      const nearest = new Set<Place>();
      for (const c of [...candidates].sort((a, b) => a.crow - b.crow)) {
        if (nearest.size >= FALLBACK_PICKUPS) break;
        nearest.add(c.place);
      }
      pool = candidates.filter((c) => nearest.has(c.place));
    }
    for (let tries = 0; this.offers.length < OFFER_COUNT && tries < OFFER_COUNT * 4; tries++) {
      const taken = new Set(this.offers.map((o) => o.place));
      // Aim each offer at a ride length first, and favour riders who have somewhere to go at that
      // length from where they stand: a stadium fan far from the stadium makes a long ride, so
      // they wait when a long ride is due, and a bar-hopper with a bar round the corner when a
      // short one is.
      const tiers = this.tierOrder();
      const [lo, hi] = TIER_BAND[tiers[0]];
      const fits = (c: (typeof pool)[number]) => {
        const [px, pz] = this.at(c.place);
        return this.resolve(c.scenario.to).some((t) => {
          if (t.place === c.place) return false;
          const [x, z] = this.at(t.place);
          const crow = Math.hypot(x - px, z - pz);
          return crow >= lo && crow < hi;
        });
      };
      const pick = this.draw(pool.filter((c) => !taken.has(c.place)).map((c) => ({
        c,
        weight: c.weight * (this.offers.some((o) => o.scenario === c.scenario) ? 0.25 : 1) * Math.max(0.25, 1 - (0.6 * c.crow) / PICKUP_REACH) * (fits(c) ? 1 : 0.15),
      })))?.c;
      if (!pick) return;
      const at = pick.place;
      if (at.node !== from && !this.router.route(from, at.node).length) { pool = pool.filter((c) => c.place !== at); continue; }
      const { scenario } = pick;
      const ride = this.destinationFor(at, scenario, tiers);
      if (!ride) { pool = pool.filter((c) => c !== pick); continue; }
      const names = new Set([this.rider, ...this.offers.map((o) => o.rider)]);
      const [youngest, oldest] = scenario.profile.age;
      const patience = (OFFER_PATIENCE[0] + this.rng() * (OFFER_PATIENCE[1] - OFFER_PATIENCE[0])) * this.patience;
      this.offers.push({
        id: this.nextOfferId++, place: at, dest: ride.place, rideDistance: ride.distance,
        fare: FLAG_DROP + ride.distance * PER_METER,
        tier: ride.distance < SHORT_RIDE ? 'short' : ride.distance < LONG_RIDE ? 'medium' : 'long',
        scenario, rider: this.pick(RIDERS.filter((n) => !names.has(n))),
        age: youngest + Math.floor(this.rng() * (oldest - youngest + 1)),
        bio: this.pick(scenario.profile.bios), seed: Math.floor(this.rng() * 2 ** 31),
        patience, maxPatience: patience,
      });
    }
  }

  /** Lead the route (and the rider card) to `offer`. */
  private setFocus(offer: Offer) {
    if (offer !== this.focused) this.dwell = 0;
    this.focused = offer;
    this.target = offer.place;
    this.route = this.from >= 0 ? this.router.route(this.from, offer.place.node) : [];
    this.scenario = offer.scenario;
    this.rider = offer.rider; this.riderAge = offer.age; this.riderBio = offer.bio; this.riderSeed = offer.seed;
  }

  /** Focus the nearest waiting rider by road, unless the player picked one. */
  private refocus() {
    if (this.manualFocus && this.focused && this.offers.includes(this.focused)) { this.setFocus(this.focused); return; }
    this.manualFocus = false;
    const nearest = this.closest(this.from, this.offers.map((o) => o.place));
    const offer = nearest ? this.offers.find((o) => o.place === nearest) : this.offers[0];
    if (offer) this.setFocus(offer);
  }

  private dispatch(x: number, z: number) {
    this.from = this.router.nearest(x, z);
    this.fillOffers(this.from);
    this.phase = 'pickup';
    this.dwell = 0;
    this.manualFocus = false;
    if (!this.offers.length) {
      // At the edge of the service area (or after a reset) no rider is reachable from here.
      // Stay online: the shift clock keeps running and dispatch retries as the taxi drives back.
      this.target = null;
      this.route = [];
      this.focused = null;
      this.routeTimer = 0.8;
      this.notify(this.retraining > 0
        ? 'Dispatch paused: finish your mandatory retraining module. Riders will be offered again shortly.'
        : 'No riders reachable from here. Drive back onto the map and dispatch will find you.');
      return;
    }
    this.routeTimer = 0;
    this.refocus();
    if (!this.completed) this.notify(`Dispatch: ${this.offers.length} riders waiting. Stop in any ring. Tab picks which one the route leads to.`);
  }

  /** The retraining module is done: top the waiting riders back up from where dispatch last placed the taxi. */
  private resumeDispatch(x: number, z: number) {
    if (this.from < 0) this.from = this.router.nearest(x, z);
    this.fillOffers(this.from);
    if (this.phase === 'pickup') {
      this.routeTimer = 0;
      this.refocus();
    }
    this.notify(`Retraining module complete: ${this.strikeFines.length} licence strikes this shift. Dispatch is back online.`);
  }

  private pickup(offer: Offer) {
    this.offers.splice(this.offers.indexOf(offer), 1);
    this.focused = null;
    this.scenario = offer.scenario;
    this.rider = offer.rider; this.riderAge = offer.age; this.riderBio = offer.bio; this.riderSeed = offer.seed;
    this.phase = 'dropoff'; this.target = offer.dest; this.route = this.router.route(offer.place.node, offer.dest.node);
    this.from = offer.place.node; this.ridePickup = offer.place.name; this.routeTimer = this.dwell = this.rideTime = this.rideStunts = this.rideIncidents = 0;
    this.rideDistance = offer.rideDistance; this.comfort = 100;
    this.recent = [...this.recent, offer.place.name, offer.dest.name].slice(-RECENT_PLACES);
    this.rideBase = FLAG_DROP + offer.rideDistance * PER_METER; this.rideTips = 0;
    // Someone else starts waiting while you drive this one.
    this.fillOffers(offer.place.node);
    this.say(this.scenario.hello);
    this.chatCooldown = 4;
    this.onEvent?.('pickup');
  }

  /** Stars for this ride: thrill-seekers rate the show, everyone else the comfort. */
  private stars(): number {
    const comfort = this.comfort / 100;
    const score = this.scenario.temperament.stuntComfort > 0
      ? THRILL_COMFORT_SHARE * comfort + (1 - THRILL_COMFORT_SHARE) * Math.min(1, this.rideStunts / STUNTS_FOR_FIVE_STARS)
      : comfort;
    return Math.max(1, Math.min(5, Math.round(1 + 4 * score) - this.rideIncidents));
  }

  update(dt: number, x: number, y: number, z: number, t: CarTelemetry, jolts: Jolts, offRoad: boolean) {
    if ((this.phase !== 'pickup' && this.phase !== 'dropoff') || dt <= 0) return;
    this.timeLeft = Math.max(0, this.timeLeft - dt);
    this.elapsed += dt;
    // Charging: distance driven (teleports and resets don't count) and seconds of boost.
    const step = Math.hypot(x - this.lastX, z - this.lastZ);
    const paced = step < MAX_ODOMETER_STEP;
    if (paced) this.odometer += step;
    // The taxi's pace for the route look-ahead (none across a teleport or a reset).
    const vx = paced ? (x - this.lastX) / dt : 0, vz = paced ? (z - this.lastZ) / dt : 0;
    this.lastX = x; this.lastZ = z;
    if (t.boosting) this.boostSeconds += dt;
    // Expiry wins over arrival: a late delivery never earns money or rescues an expired run.
    if (this.timeLeft === 0) { this.end('Shift complete. Dispatch has logged off. Please remain available.'); return; }
    if (!this.warned && this.timeLeft <= 20) { this.warned = true; this.onEvent?.('warning'); }
    this.chatCooldown = Math.max(0, this.chatCooldown - dt);
    if (this.phase === 'dropoff') {
      this.rideTime += dt;
      const mood = this.scenario.temperament;
      const impact = (Math.max(0, jolts.impact - 1.5) * 2.5 + Math.max(0, jolts.landing - 5) * 0.8) * Math.max(1, mood.comfortLoss);
      const rough = ((t.braking && t.speed > 9 ? 4 : 0) + (t.slipSpeed > 5 ? 2.5 : 0) +
        (t.grounded === 0 ? 5 : 0) + (offRoad && t.speed > 3 ? 5 : 0)) * mood.comfortLoss;
      this.comfort = Math.max(0, Math.min(100, this.comfort + (rough ? -rough : 1.2) * dt - impact));
      if (!this.chatCooldown && (rough > 2 || impact > 3)) {
        if (impact > 3) this.say(this.scenario.crash);
        else if (mood.stuntComfort > 0) this.say(this.scenario.cheer);
        else this.say([t.grounded === 0 ? 'Is the flight upgrade included?' : offRoad ? 'I think this is the sidewalk.' : t.slipSpeed > 5 ? 'The scenic route has a lot of sideways.' : 'My coffee just reached the front seat.']);
        this.chatCooldown = 5;
      }
    }
    // The retraining module: when it ends, dispatch deals the riders it held back.
    const held = this.retraining > 0;
    if (held && (this.retraining = Math.max(0, this.retraining - dt)) === 0) this.resumeDispatch(x, z);
    // Waiting riders give up; someone else takes their place. They hold while dispatch is paused.
    for (let i = this.offers.length - 1; i >= 0 && !held; i--) {
      const o = this.offers[i];
      if ((o.patience -= dt) > 0) continue;
      this.offers.splice(i, 1);
      track('fare_skip', { place: o.place.name, waited: o.maxPatience });
      if (o === this.focused) { this.focused = null; this.manualFocus = false; this.routeTimer = 0; }
      if (!this.chatCooldown) this.notify(`${o.rider} cancelled: ${this.pick(CANCEL_LINES, this.chatter)}`);
      this.fillOffers(this.from >= 0 ? this.from : this.router.nearest(x, z));
    }
    this.routeTimer -= dt;
    if (this.routeTimer <= 0) {
      this.routeTimer = 0.8;
      const from = this.router.nearest(x, z);
      const moved = from !== this.from;
      this.from = from;
      if (this.phase === 'pickup') {
        if (!this.offers.length) {
          // Off the mapped network (the barricades, a reset): riders appear again only once the
          // taxi is back on it, so keep trying instead of ending the shift at the edge.
          this.fillOffers(from);
          if (this.offers.length) this.notify(`Dispatch: ${this.offers.length} riders waiting. Stop in any ring. Tab picks which one the route leads to.`);
        }
        this.refocus();
      } else if ((moved || this.router.version !== this.routeVersion) && this.target) this.route = this.router.route(from, this.target.node);
      this.routeVersion = this.router.version;
    } else if (this.routeTimer <= LOOKAHEAD_WINDOW) {
      // The check runs on the first frame that takes the timer to 0: that many frames of this one.
      const ahead = Math.ceil(this.routeTimer / dt) * dt;
      this.lookAhead(x + vx * ahead, z + vz * ahead);
    }
    if (this.phase === 'pickup') {
      // Any waiting rider can be picked up, not just the one the route leads to.
      let at: Offer | null = null;
      for (const o of this.offers) {
        const p = this.router.node(o.place.node)!;
        if (Math.hypot(x - p[0], z - p[2]) <= STOP_RADIUS && Math.abs(y - p[1]) < 3) { at = o; break; }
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
    const fare = this.rideBase + this.speedBonus();
    // Pulled into a Dick's lot: the rider comes back from the window with a Deluxe for the driver.
    const deluxe = this.inLot ? DELUXE_TIP : 0;
    const tips = this.rideTips + this.comfortTip() + deluxe;
    // Comfort Routing™: the rider pays to see less of the city; the route is the same one.
    const comfortFee = this.scenario.comfortRouting ? COMFORT_ROUTING_FEE : 0;
    const paid = fare + tips + comfortFee;
    const yours = fare * DRIVER_CUT + tips;
    const stars = this.stars();
    const timeBonus = Math.round(15 + this.speedBonus() * 2);
    // A rattled rider leaves the car needing a clean; that's on the driver.
    const cleaning = this.comfort < DRIVER_COSTS.CLEANING_COMFORT ? DRIVER_COSTS.CLEANING_FEE : 0;
    this.cleaning += cleaning;
    this.earnings = Math.round((this.earnings + yours) * 100) / 100;
    this.fares += fare * DRIVER_CUT;
    this.kept += fare - fare * DRIVER_CUT + comfortFee;
    this.tips += tips;
    this.ratings.push(stars);
    this.completed++;
    this.timeLeft += timeBonus;
    this.lastRide = {
      n: this.completed, rider: this.rider, place: this.target?.name ?? '', from: this.ridePickup, km: this.rideDistance / 1000, seconds: this.rideTime,
      fare, tips, comfortFee, paid,
      kept: fare - fare * DRIVER_CUT + comfortFee, yours, stars, timeBonus, cleaning, deluxe,
    };
    this.rideSeq++;
    this.say(deluxe ? DELUXE_THANKS : this.scenario.thanks);
    this.chatCooldown = 4;
    this.lastPlace = this.target;
    this.onEvent?.('dropoff');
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
    if (this.phase === 'dropoff') this.comfort = Math.max(0, this.comfort - 15);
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
