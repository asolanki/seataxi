import * as THREE from 'three';
import type { CarTelemetry, Jolts } from './car';
import { JumpTracker, JUMP_RATE, MIN_HANG, jumpDetail, jumpName, jumpValue, type Jump } from './jumps';
import { MIN_SAVED, ShortcutDetector, type ShortcutEvent, type ShortcutRun, type VoidCause } from './shortcut';
import type { Footing, PersonEvent } from './streetlife';

/**
 * Training data. SeaTaxi tells riders the car drives itself; really its autopilot watches the
 * human driver and learns. Every risky moment the driver pulls off is a clip SeaTaxi pays for.
 * One rule prices all of them:
 *
 *   bounty = rate (the table below, quoted at 45 mph) × how hard you're doing it × risk(speed)
 *
 * `risk` grows with the square of speed, like the energy in a crash: half the speed is a
 * quarter of the bounty, and nothing under 18 mph counts at all. So the oncoming lane at walking
 * pace is worth nothing, and the same lane at 70 mph is worth more than twice the 45 mph rate.
 *
 * Continuous ones (drift, shave, oncoming, wrong way, sidewalk) build while they last and
 * pay when they end; a jump pays once it has landed, priced by its flight (jumps.ts); near misses
 * pay on the spot; triple digits is a flat bonus; a route optimization (a creative shortcut, see
 * shortcut.ts) pays when the taxi rejoins the route.
 *
 * Streak: each clip raises the multiplier (×1 … ×5). The 3.5 s window to log the next one only
 * counts down while nothing is building, so a long run (drift into the oncoming lane, past a
 * lamp post, back out) chains instead of timing out mid-move. As in Crazy Taxi, touching another
 * car ends the streak (walls and props don't, though a crash still voids the clip building), and
 * so does a person who had to jump clear of a taxi that would have hit them in a crosswalk or on
 * a sidewalk or plaza (an incident report); the sidewalk kind also voids any shortcut under way.
 */
export type StuntKind = 'drift' | 'air' | 'shave' | 'graze' | 'oncoming' | 'wrongWay' | 'sidewalk' | 'ton' | 'shortcut';

export interface Stunt {
  kind: StuntKind;
  label: string;
  /** Bounty before the streak multiplier, in dollars. */
  base: number;
  /** Streak multiplier applied to this log. */
  multiplier: number;
  amount: number;
  /** What earned it, in a few words ("142 m saved · 0.9 s air"), if more than the label. */
  detail?: string;
  /** The flight, for a jump. */
  jump?: Jump;
}

/** Where the car is relative to traffic, from StreetLookup.laneAt. */
export type Lane = 'ok' | 'oncoming' | 'wrongWay' | 'offRoad';

export interface StuntContext {
  lane: Lane;
  /** Gap between the body's side and the nearest wall beside it (m), Infinity if none in range. */
  wallGap: number;
  /** Street furniture and traffic passed within the graze gap this frame (stable ids), with its kind. */
  grazes: { id: number; label: string }[];
  /** People (and their scooters, bikes, delivery robots) passed close or who leapt clear this frame. */
  people: PersonEvent[];
  /** The taxi's position, and whether it's on a service road (alley) right now. */
  x: number;
  y: number;
  z: number;
  alley: boolean;
}

/** Every rate below is quoted at this speed (45 mph). */
export const REF_SPEED = 20; // m/s
/** Nothing under this counts (18 mph). */
export const MIN_SPEED = 8; // m/s
/** Risk stops growing here (about 100 mph). */
const MAX_RISK = 5;

/** Bounty scale for a speed: 0 below MIN_SPEED, 1 at REF_SPEED, growing with speed squared. */
export function risk(speed: number): number {
  return speed < MIN_SPEED ? 0 : Math.min(MAX_RISK, (speed / REF_SPEED) ** 2);
}

export interface BountyRule {
  label: string;
  /** Short form for the live chip, if the label is long. */
  short?: string;
  /** Plain-language rule, shown in the pause menu. */
  what: string;
  /** Continuous: $ per second at 45 mph. Instant: $ per event at 45 mph (ton: flat). Shortcut: $ per meter saved. */
  rate: number;
  continuous: boolean;
  /** Continuous ones must last this long (s) to pay. */
  minTime: number;
  /** The rate's unit in the price list, if not per second or per event. */
  unit?: string;
}

/** The whole price list, in one place: the tracker and the pause menu both read it. */
export const BOUNTIES: Record<StuntKind, BountyRule> = {
  drift: { label: 'Drift', what: 'Sliding sideways. A wider angle pays more.', rate: 1.2, continuous: true, minTime: 0.5 },
  air: {
    label: 'Air', unit: ' per 1 s jump', rate: JUMP_RATE, continuous: false, minTime: MIN_HANG,
    what: 'All four wheels off the ground, paid on landing. Longer and higher pays more than in proportion (2 s pays 2.8× a 1 s jump). ' +
      'A clean landing (all four wheels at once, pointing where you are going) pays double; clearing a road below, water or a car pays extra; ' +
      'jumps back to back without touching anything stack up to 2×. A crash on landing voids it.',
  },
  shave: { label: 'Close shave', what: 'A wall within 1.2 m of your side. Closer pays up to 3×.', rate: 1.6, continuous: true, minTime: 0 },
  oncoming: { label: 'Oncoming lane', what: 'Left of the center line on a two-way street.', rate: 0.9, continuous: true, minTime: 1 },
  wrongWay: { label: 'Wrong way', what: 'Against traffic on a one-way street.', rate: 1.2, continuous: true, minTime: 1 },
  sidewalk: { label: 'Sidewalk', what: 'Wheels on the sidewalk.', rate: 0.5, continuous: true, minTime: 0.8 },
  graze: { label: 'Near miss', what: 'Within a meter of a lamp post, bench, bus shelter or other street furniture, a tree or another car.', rate: 1.2, continuous: false, minTime: 0 },
  ton: { label: 'Triple digits', what: 'Over 100 mph (flat, once per run over 90).', rate: 3, continuous: false, minTime: 0 },
  shortcut: {
    label: 'Route optimization', short: 'Shortcut', unit: '/m saved', rate: 0.035, continuous: false, minTime: 0,
    what: 'Rider aboard: leave the planned route by a jump, the sidewalk, a plaza or park, an alley or the wrong side, ' +
      `and rejoin it further along having driven at least ${MIN_SAVED} m less. Style (air, sidewalk, alley, wrong side) pays up to 2×. ` +
      'A crash, a person or a reset on the way voids it. SeaTaxi files it as a map update.',
  },
};

/** Meters saved that stop adding to a shortcut's price. */
const SHORTCUT_MAX_SAVED = 300;

/** Style multiplier for a shortcut: 1 for any creative cut, up to 2 for air, sidewalk, alley and wrong side. */
export function shortcutStyle(run: ShortcutRun): number {
  const part = (seconds: number, full: number, weight: number) => weight * Math.min(1, seconds / full);
  return 1 + part(run.air, 1.2, 0.4) + part(run.offRoad, 2.5, 0.25) + part(run.alley, 3, 0.15) + part(run.wrongSide, 2.5, 0.2);
}

/** A shortcut's bounty before the streak: rate × meters saved × risk(mean speed) × style. */
export function shortcutValue(run: ShortcutRun): number {
  return BOUNTIES.shortcut.rate * Math.min(SHORTCUT_MAX_SAVED, Math.max(0, run.saved)) * risk(run.speed) * shortcutStyle(run);
}

/** "142 m saved · 0.9 s air · sidewalk 2.1 s": what a shortcut did, for the feed. */
export function shortcutDetail(run: ShortcutRun): string {
  const parts = [`${Math.round(Math.max(0, run.saved))} m saved`];
  if (run.air >= 0.35) parts.push(`${run.air.toFixed(1)} s air`);
  if (run.offRoad >= 0.8) parts.push(`sidewalk ${run.offRoad.toFixed(1)} s`);
  if (run.alley >= 1) parts.push('alley');
  if (run.wrongSide >= 1) parts.push('wrong side');
  return parts.join(' · ');
}

/** A new log within this many seconds of the last one keeps the streak going. */
export const STREAK_WINDOW = 3.5;
export const MAX_MULTIPLIER = 5;
/** Velocity jolt (m/s) from hitting something that counts as a crash. */
const CRASH_IMPACT = 4;
/** After a crash nothing accrues (and no further crash fires) for this long. */
const CRASH_COOLDOWN = 1.5;
/** A knock this hard (m/s) that is not a crash still ends a jump chain: it touched something. */
const CHAIN_TOUCH = 1;
/** A voided stunt worth less than this isn't worth a report on its own. */
const VOID_REPORT_MIN = 0.5;
/** Continuous clips below this are noise, not worth paying. */
const BANK_MIN = 0.05;
/** Slip angle that counts as a full-strength drift. */
const DRIFT_FULL_DEG = 30;
const SHAVE_GAP = 1.2; // m between the body and a wall
/** Seconds before the same prop or car pays again. */
const GRAZE_COOLDOWN = 4;
const TON_SPEED = 44.7; // 100 mph
const TON_RESET = 40; // drop under ~90 mph to re-arm
/** What one scared pedestrian is worth to SeaTaxi's training set at 45 mph (never to you). */
const INCIDENT_DATA_VALUE = 2.2;

interface Running { kind: StuntKind; time: number; value: number }

export class StuntTracker {
  multiplier = 1;
  /** Seconds the streak window has been counting down (it holds while a clip is building). */
  sinceLast = Infinity;
  /** The stunt accruing right now, for the HUD. */
  active: Running | null = null;
  /** A clip long enough to pay is building right now (the streak clock is held). */
  building = false;
  onBank?: (stunt: Stunt) => void;
  /** Every crash: its impact (m/s), the streak it ended (1 if none) and any clip it voided. */
  onCrash?: (impact: number, lostStreak: number, voided: StuntKind | null) => void;
  /**
   * Someone leapt clear of a taxi that would have hit them in a crosswalk or on a sidewalk or
   * plaza: it generates `dataValue` of training data for SeaTaxi, the driver is fined and loses
   * any streak (`lostStreak` > 1); on a sidewalk or plaza the clip building there is `voided`.
   */
  onIncident?: (label: string, where: Footing, dataValue: number, lostStreak: number, voided: StuntKind | null) => void;
  /** Someone leapt clear and the driver isn't at fault: SeaTaxi still sells the footage. */
  onScare?: (label: string, where: Footing, dataValue: number) => void;
  /**
   * A shortcut under way was voided by a crash, a person or a reset: `value` is the bounty it
   * would have paid so far (before the streak), `run` what it had done.
   */
  onShortcutVoid?: (cause: VoidCause, value: number, run: ShortcutRun) => void;
  /** Route optimization: watches the ride's route for creative shortcuts. */
  readonly shortcut = new ShortcutDetector();
  /** Jumps: stepped with the physics by main (`jumps.step`); graded flights are banked here. */
  readonly jumps = new JumpTracker((j) => jumpValue(j, risk(j.speed)));

  private readonly running = new Map<StuntKind, Running>();
  /** The flight under way, as a building clip for the HUD. */
  private readonly flight: Running = { kind: 'air', time: 0, value: 0 };
  private readonly grazed = new Map<number, number>();
  private tonArmed = true;
  private clock = 0;
  private crashCooldown = 0;
  private readonly sample = { x: 0, y: 0, z: 0, speed: 0, grounded: 0, lane: 'ok' as Lane, alley: false };
  /** A voided shortcut waiting for its cause (crash, incident) to be reported first. */
  private voided: Extract<ShortcutEvent, { type: 'void' }> | null = null;

  update(dt: number, t: CarTelemetry, jolts: Jolts, ctx: StuntContext) {
    if (dt <= 0) return;
    this.clock += dt;
    const crashed = this.crashCooldown <= 0 && jolts.impact > CRASH_IMPACT;
    if (crashed) this.jumps.crash(CRASH_COOLDOWN);
    else if (jolts.impact > CHAIN_TOUCH) this.jumps.touch();
    if (crashed) this.settle(this.shortcut.void('crash'));
    else {
      Object.assign(this.sample, { x: ctx.x, y: ctx.y, z: ctx.z, speed: t.speed, grounded: t.grounded, lane: ctx.lane, alley: ctx.alley });
      this.settle(this.shortcut.update(dt, this.sample));
      this.reportVoid(); // a teleport (respawn) mid-shortcut
    }
    const lostStreak = jolts.kind === 'car' && this.streakAlive ? this.multiplier : 1;
    if (jolts.kind === 'car') this.endStreak();

    if (this.crashCooldown > 0) {
      // Still grinding along whatever we hit: nothing accrues, nothing more is reported.
      this.crashCooldown -= dt;
      this.running.clear();
      this.active = null;
      this.building = false;
      this.tickStreak(dt);
      return;
    }
    if (crashed) {
      // A crash voids whatever was accruing.
      const voided = this.active && this.active.value >= VOID_REPORT_MIN && this.active.kind !== 'shortcut' ? this.active.kind : null;
      this.running.clear();
      this.active = null;
      this.building = false;
      this.crashCooldown = CRASH_COOLDOWN;
      this.onCrash?.(jolts.impact, lostStreak, voided);
      this.reportVoid();
      return;
    }

    const r = risk(t.speed);
    const fast = r > 0;
    const slipDeg = THREE.MathUtils.radToDeg(t.slipAngle);
    const closeness = 1 + 2 * (1 - THREE.MathUtils.clamp(ctx.wallGap / SHAVE_GAP, 0, 1));
    this.accrue('drift', dt, fast && t.grounded > 0 && (t.drifting || t.slipSpeed > 6), r * Math.min(2, slipDeg / DRIFT_FULL_DEG));
    this.accrue('shave', dt, fast && ctx.wallGap < SHAVE_GAP, r * closeness);
    this.accrue('oncoming', dt, fast && ctx.lane === 'oncoming', r);
    this.accrue('wrongWay', dt, fast && ctx.lane === 'wrongWay', r);
    this.accrue('sidewalk', dt, fast && ctx.lane === 'offRoad' && t.grounded > 0, r);

    if (fast) {
      for (const { id, label } of ctx.grazes) {
        if ((this.grazed.get(id) ?? -Infinity) > this.clock - GRAZE_COOLDOWN) continue;
        this.grazed.set(id, this.clock);
        this.bank('graze', BOUNTIES.graze.label, BOUNTIES.graze.rate * r, label);
      }
      // People are the long tail the model most needs, so SeaTaxi bills for them. A close pass
      // on the roadway pays like a lamp post (on a sidewalk or plaza it pays nothing).
      for (const p of ctx.people) if (p.event === 'pass' && ctx.lane !== 'offRoad') this.bank('graze', BOUNTIES.graze.label, BOUNTIES.graze.rate * r, p.label);
    }
    // A leap sells its clip to SeaTaxi either way. The driver is at fault only for a taxi that
    // would have hit them in a crosswalk or on a sidewalk or plaza: not a rider in the roadway,
    // not someone who stepped out mid-block or off the kerb into it. Nobody is ever actually hit.
    for (const p of ctx.people) {
      if (p.event === 'pass') continue;
      const dataValue = Math.round(INCIDENT_DATA_VALUE * risk(Math.max(t.speed, MIN_SPEED)) * 100) / 100;
      if (p.event === 'jump' || p.where === 'road' || p.where === 'jaywalk' || p.where === 'kerb') {
        this.onScare?.(p.label, p.where, dataValue);
        continue;
      }
      const lostStreak = this.streakAlive ? this.multiplier : 1;
      this.endStreak();
      const offWalk = p.where === 'sidewalk' || p.where === 'plaza';
      const walk = offWalk ? this.running.get('sidewalk') : undefined;
      if (walk) {
        this.running.delete('sidewalk');
        if (this.active === walk) this.active = null;
      }
      this.onIncident?.(p.label, p.where, dataValue, lostStreak, walk && walk.value >= VOID_REPORT_MIN ? 'sidewalk' : null);
      if (offWalk) {
        this.settle(this.shortcut.void('person'));
        this.reportVoid();
      }
    }
    for (let j = this.jumps.take(); j; j = this.jumps.take()) {
      if (j.value >= BANK_MIN) this.bank('air', jumpName(j.hang), j.value, jumpDetail(j), j);
    }
    if (this.tonArmed && t.speed > TON_SPEED) { this.tonArmed = false; this.bank('ton', BOUNTIES.ton.label, BOUNTIES.ton.rate); }
    if (t.speed < TON_RESET) this.tonArmed = true;

    // The HUD shows the most valuable clip building (a shortcut under way counts once it's armed);
    // the streak clock holds while any clip that will pay is building.
    let best: Running | null = null;
    let building = false;
    for (const run of this.running.values()) {
      if (!best || run.value > best.value) best = run;
      if (run.time >= BOUNTIES[run.kind].minTime) building = true;
    }
    const f = this.jumps.flight;
    if (this.jumps.flying && f.time >= MIN_HANG) {
      // What the flight would pay landed sketchy, so far.
      this.flight.time = f.time;
      this.flight.value = jumpValue({ hang: f.time, height: f.peak, clean: false, over: f.over, chain: f.chain }, risk(f.speed));
      if (!best || this.flight.value > best.value) best = this.flight;
      building = true;
    }
    const cut = this.shortcut.armed ? this.shortcut.run : null;
    if (cut) {
      const value = shortcutValue(cut);
      if (!best || value > best.value) best = { kind: 'shortcut', time: cut.time, value };
      building = true;
    }
    this.active = best;
    this.building = building;
    if (!building) this.tickStreak(dt);
  }

  /** The ride's route as x, y, z points (null: nobody aboard, no shortcuts). */
  setRoute(points: ArrayLike<number> | null) {
    this.shortcut.setRoute(points);
  }

  /** The rider was delivered: a shortcut still under way ends at the door. */
  finishRide() {
    this.settle(this.shortcut.finish());
  }

  /** The driver hit reset: any shortcut under way is void. */
  noteReset() {
    this.jumps.crash();
    this.settle(this.shortcut.void('reset'));
    this.reportVoid();
  }

  /** Bank a finished shortcut now; hold a voided one until its cause has been reported. */
  private settle(ev: ShortcutEvent | null) {
    if (!ev) return;
    if (ev.type === 'void') { this.voided = ev; return; }
    const value = shortcutValue(ev.run);
    if (value >= BANK_MIN) this.bank('shortcut', BOUNTIES.shortcut.label, value, shortcutDetail(ev.run));
  }

  private reportVoid() {
    const ev = this.voided;
    this.voided = null;
    if (ev) this.onShortcutVoid?.(ev.cause, shortcutValue(ev.run), ev.run);
  }

  /** The streak multiplier still applies to the next log. */
  get streakAlive(): boolean {
    return this.sinceLast <= STREAK_WINDOW;
  }

  /** The clip's name on the live chip. */
  label(kind: StuntKind) {
    return BOUNTIES[kind].short ?? BOUNTIES[kind].label;
  }

  reset() {
    this.jumps.reset();
    this.running.clear();
    this.grazed.clear();
    this.active = null;
    this.building = false;
    this.endStreak();
    this.crashCooldown = 0;
    this.shortcut.setRoute(null);
    this.voided = null;
  }

  private tickStreak(dt: number) {
    this.sinceLast += dt;
    if (this.sinceLast > STREAK_WINDOW) this.multiplier = 1;
  }

  private endStreak() {
    this.multiplier = 1;
    this.sinceLast = Infinity;
  }

  /** Accrue a continuous clip while `on` (at `scale` × its rate); bank it when it ends. */
  private accrue(kind: StuntKind, dt: number, on: boolean, scale: number) {
    const rule = BOUNTIES[kind];
    const run = this.running.get(kind);
    if (on) {
      const add = rule.rate * scale * dt;
      if (run) { run.time += dt; run.value += add; } else this.running.set(kind, { kind, time: dt, value: add });
      return;
    }
    if (!run) return;
    this.running.delete(kind);
    if (run.time >= rule.minTime && run.value >= BANK_MIN) {
      this.bank(kind, rule.label, run.value, kind === 'drift' || kind === 'sidewalk' ? undefined : `${run.time.toFixed(1)} s`);
    }
  }

  private bank(kind: StuntKind, label: string, base: number, detail?: string, jump?: Jump) {
    if (!this.streakAlive) this.multiplier = 1;
    const multiplier = this.multiplier;
    const amount = Math.round(base * multiplier * 100) / 100;
    this.multiplier = Math.min(MAX_MULTIPLIER, multiplier + 1);
    this.sinceLast = 0;
    this.onBank?.({ kind, label, base, multiplier, amount, detail, jump });
  }
}
