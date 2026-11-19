import type { CarTelemetry, Jolts } from './car';
import { bountyRate, COMFORT_ROUTING_FEE, DRIVER_COSTS, DRIVER_CUT, loadAutonomy, saveAutonomy, SCENARIOS, SLOTS, type Scenario, type Slot } from './lore';
import { Router, type Place } from './routing';
import type { Stunt } from './stunts';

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
/** New offers come from the nearest few pickup places, not always the nearest. */
const DISPATCH_CHOICES = 6;
/** Riders waiting at once (Crazy Taxi: pick the fare you want). */
const OFFER_COUNT = 3;
/** Seconds a rider waits before giving up, [min, max]. */
const OFFER_PATIENCE: [number, number] = [55, 90];
/** Ride length tiers (m): the stop ring's color tells you which before you commit. */
const SHORT_RIDE = 800;
const LONG_RIDE = 1600;
const CANCEL_LINES = ['took the 49. It was late.', 'is walking. In the rain.', 'booked a rival robotaxi. It is stuck on Pine.', 'gave up and bought a scooter.'];
const MIN_RIDE = 150; // m
const LOCAL_RIDE = 2000; // m: rides this long or shorter are preferred
/** Clips on one ride that make a thrill-seeking rider's day; a clean ride gets them to 3 stars. */
const STUNTS_FOR_FIVE_STARS = 4;
/** Comfort a rider loses when someone has to leap out of the way. */
const INCIDENT_COMFORT = 25;
const INCIDENT_LINES = [
  'Did we just... is that a bounty?',
  'That man was holding a latte.',
  "I'm leaving a review. A long one.",
  'Do they get a cut of the training data?',
  'Is that a Seattle thing or a you thing?',
];
const THRILL_COMFORT_SHARE = 0.55;

/** What driving the shift cost you, in dollars (billed on the shift statement). */
export interface ShiftCosts {
  /** Vehicle lease, per hour on the shift clock. */
  lease: number;
  /** Charging: per km driven, plus every second of boost. */
  charging: number;
  /** Commercial rideshare insurance, per hour. */
  insurance: number;
  /** Fines for near misses with people (already taken from your cut when they happened). */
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
  route: number[] = [];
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
  /** Incident reports filed against you, and what SeaTaxi sold those clips for. */
  incidents = 0;
  incidentData = 0;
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
  private from = -1;
  private rideTime = 0;
  private rideDistance = 0;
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
  /** Meters driven and seconds boosted this shift (charging), and the per-event bills. */
  private odometer = 0;
  private boostSeconds = 0;
  private lastX = NaN;
  private lastZ = NaN;
  private fines = 0;
  private cleaning = 0;
  private damage = 0;
  private readonly byName: Map<string, Place>;

  constructor(private readonly router: Router, private readonly places: Place[], private readonly random = Math.random) {
    this.byName = new Map(places.map((p) => [p.name, p]));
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

  /** Start a shift in `slot` (a random different one if omitted). */
  start(x: number, z: number, slot?: Slot) {
    this.slot = slot ?? this.pick(SLOTS.filter((s) => s !== this.slot));
    this.timeLeft = SHIFT_SECONDS; this.elapsed = 0; this.earnings = this.completed = 0; this.comfort = 100;
    this.fares = this.tips = this.trainingData = this.kept = this.clips = this.incidents = this.incidentData = this.crashes = 0; this.bestStreak = 1; this.ratings = [];
    this.odometer = this.boostSeconds = this.fines = this.cleaning = this.damage = 0; this.lastX = this.lastZ = NaN;
    this.autonomy = null; this.lastRide = null; this.lastPlace = null; this.warned = false; this.chatCooldown = 0;
    this.offers = []; this.focused = null; this.manualFocus = false;
    this.bountyRate = bountyRate(loadAutonomy());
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

  private pick<T>(list: T[]): T {
    return list[Math.floor(this.random() * list.length) % list.length];
  }

  private say(lines: string[]) {
    this.speak(this.pick(lines).replace('{place}', this.target?.name ?? 'there'));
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
   * A near miss with a person: they had to jump out of the taxi's way. It generates training data
   * (for SeaTaxi, not you), you're fined for the incident on the spot, the rider gets a story and
   * the ride loses a star. Returns the fine.
   */
  incident(label: string, dataValue: number): number {
    if (this.phase !== 'pickup' && this.phase !== 'dropoff') return 0;
    const fine = DRIVER_COSTS.INCIDENT_FINE;
    this.incidents++;
    this.incidentData = Math.round((this.incidentData + dataValue) * 100) / 100;
    this.earnings = Math.round((this.earnings - fine) * 100) / 100;
    this.fines += fine;
    this.notify(`Near miss with a ${label}: it generated $${dataValue.toFixed(2)} of training data for SeaTaxi. However, you're fined $${fine} for the incident.`, 'alert');
    if (this.phase === 'dropoff') {
      this.rideIncidents++;
      this.comfort = Math.max(0, this.comfort - INCIDENT_COMFORT);
      this.say(INCIDENT_LINES);
    }
    this.chatCooldown = 5;
    return fine;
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
    const before = (0.2 + this.random() * 0.5).toFixed(1);
    this.notify(`Autopilot disengaged ${before} s before impact. This one's yours. Damage: $${damage}, billed at the end of your shift.`, 'alert');
    if (this.phase === 'dropoff' && lostStreak > 1 && this.scenario.temperament.stuntComfort > 0) this.speak(`Booo. You had a ×${lostStreak} going.`);
    this.chatCooldown = 4;
    return damage;
  }

  /** Routes from `from` to each candidate place, nearest first. */
  private ranked(from: number, candidates: Place[]) {
    return candidates.map((place) => {
      const path = this.router.route(from, place.node);
      return { place, path, distance: path.length ? this.router.distance(path) : Infinity };
    }).filter((c) => Number.isFinite(c.distance)).sort((a, b) => a.distance - b.distance);
  }

  /** Somewhere this kind of rider wants to go from `from`, with the route length; null if nowhere is reachable. */
  private destinationFor(from: Place, scenario: Scenario) {
    const wanted = scenario.to.map((n) => this.byName.get(n)).filter((p): p is Place => !!p && p !== from);
    const usable = (list: Place[]) => this.ranked(from.node, list).filter((c) => c.distance > MIN_RIDE);
    let pool = usable(wanted);
    if (!pool.length) {
      const any = usable(this.places.filter((p) => p !== from));
      pool = any.filter((c) => c.distance < LOCAL_RIDE);
      if (!pool.length) pool = any;
    }
    return pool.length ? this.pick(pool) : null;
  }

  /** Top up the waiting riders to OFFER_COUNT, at pickup places near `from`. */
  private fillOffers(from: number) {
    if (this.offers.length >= OFFER_COUNT) return;
    const scenarios = SCENARIOS.filter((s) => s.slots.includes(this.slot.id));
    const starts = new Set(scenarios.flatMap((s) => s.from).map((n) => this.byName.get(n)).filter((p): p is Place => !!p && p !== this.lastPlace));
    const reachable = this.ranked(from, [...starts]);
    while (this.offers.length < OFFER_COUNT) {
      const taken = new Set(this.offers.map((o) => o.place));
      const near = reachable.filter((r) => !taken.has(r.place)).slice(0, DISPATCH_CHOICES);
      if (!near.length) return;
      const at = this.pick(near).place;
      // Somebody different from who's already waiting, when the place allows it.
      const here = scenarios.filter((s) => s.from.includes(at.name));
      const fresh = here.filter((s) => !this.offers.some((o) => o.scenario === s));
      const pool = fresh.length ? fresh : here;
      let roll = this.random() * pool.reduce((s, sc) => s + sc.weight, 0);
      const scenario = pool.find((s) => (roll -= s.weight) < 0) ?? pool[0];
      const ride = this.destinationFor(at, scenario);
      if (!ride) { reachable.splice(reachable.findIndex((r) => r.place === at), 1); continue; }
      const names = new Set([this.rider, ...this.offers.map((o) => o.rider)]);
      const [youngest, oldest] = scenario.profile.age;
      const patience = OFFER_PATIENCE[0] + this.random() * (OFFER_PATIENCE[1] - OFFER_PATIENCE[0]);
      this.offers.push({
        id: this.nextOfferId++, place: at, dest: ride.place, rideDistance: ride.distance,
        fare: FLAG_DROP + ride.distance * PER_METER,
        tier: ride.distance < SHORT_RIDE ? 'short' : ride.distance < LONG_RIDE ? 'medium' : 'long',
        scenario, rider: this.pick(RIDERS.filter((n) => !names.has(n))),
        age: youngest + Math.floor(this.random() * (oldest - youngest + 1)),
        bio: this.pick(scenario.profile.bios), seed: Math.floor(this.random() * 2 ** 31),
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
    const nearest = this.ranked(this.from, this.offers.map((o) => o.place))[0];
    const offer = nearest ? this.offers.find((o) => o.place === nearest.place) : this.offers[0];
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
      this.notify('No riders reachable from here. Drive back onto the map and dispatch will find you.');
      return;
    }
    this.routeTimer = 0;
    this.refocus();
    if (!this.completed) this.notify(`Dispatch: ${this.offers.length} riders waiting. Stop in any ring. Tab picks which one the route leads to.`);
  }

  private pickup(offer: Offer) {
    this.offers.splice(this.offers.indexOf(offer), 1);
    this.focused = null;
    this.scenario = offer.scenario;
    this.rider = offer.rider; this.riderAge = offer.age; this.riderBio = offer.bio; this.riderSeed = offer.seed;
    this.phase = 'dropoff'; this.target = offer.dest; this.route = this.router.route(offer.place.node, offer.dest.node);
    this.from = offer.place.node; this.routeTimer = this.dwell = this.rideTime = this.rideStunts = this.rideIncidents = 0;
    this.rideDistance = offer.rideDistance; this.comfort = 100;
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
    if (step < MAX_ODOMETER_STEP) this.odometer += step;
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
    // Waiting riders give up; someone else takes their place.
    for (let i = this.offers.length - 1; i >= 0; i--) {
      const o = this.offers[i];
      if ((o.patience -= dt) > 0) continue;
      this.offers.splice(i, 1);
      if (o === this.focused) { this.focused = null; this.manualFocus = false; this.routeTimer = 0; }
      if (!this.chatCooldown) this.notify(`${o.rider} cancelled: ${this.pick(CANCEL_LINES)}`);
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
      } else if (moved && this.target) this.route = this.router.route(from, this.target.node);
    }
    if (this.phase === 'pickup') {
      // Any waiting rider can be picked up, not just the one the route leads to.
      let at: Offer | null = null;
      for (const o of this.offers) {
        const p = this.router.graph.nodes[o.place.node];
        if (Math.hypot(x - p[0], z - p[2]) <= STOP_RADIUS && Math.abs(y - p[1]) < 3) { at = o; break; }
      }
      this.inZone = at !== null;
      if (at && at !== this.focused) this.setFocus(at);
      this.dwell = at && t.speed < STOP_SPEED && t.grounded >= 2 ? this.dwell + dt : 0;
      if (at && this.dwell >= STOP_DWELL) this.pickup(at);
      return;
    }
    if (!this.target || !this.route.length) { this.dwell = 0; this.inZone = false; return; }
    const p = this.router.graph.nodes[this.target.node];
    this.inZone = Math.hypot(x - p[0], z - p[2]) <= STOP_RADIUS && Math.abs(y - p[1]) < 3;
    const arrived = this.inZone && t.speed < STOP_SPEED && t.grounded >= 2;
    this.dwell = arrived ? this.dwell + dt : 0;
    if (this.dwell >= STOP_DWELL) this.dropoff(x, z);
  }

  /** Rider pays the meter; SeaTaxi keeps most of the fare; tips reach the driver in full. */
  private dropoff(x: number, z: number) {
    const fare = this.rideBase + this.speedBonus();
    const tips = this.rideTips + this.comfortTip();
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
      n: this.completed, rider: this.rider, place: this.target?.name ?? '', fare, tips, comfortFee, paid,
      kept: fare - fare * DRIVER_CUT + comfortFee, yours, stars, timeBonus, cleaning,
    };
    this.rideSeq++;
    this.say(this.scenario.thanks);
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
