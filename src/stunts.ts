import * as THREE from 'three';
import type { CarTelemetry, Jolts } from './car';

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
 * Continuous ones (drift, air, shave, oncoming, wrong way, sidewalk) build while they last and
 * pay when they end; near misses pay on the spot; triple digits is a flat bonus.
 *
 * Streak: each clip raises the multiplier (×1 … ×5). The 3.5 s window to log the next one only
 * counts down while nothing is building, so a long run (drift into the oncoming lane, past a
 * lamp post, back out) chains instead of timing out mid-move. A crash or a pedestrian having to
 * jump clear (an incident report) ends the streak.
 */
export type StuntKind = 'drift' | 'air' | 'shave' | 'graze' | 'oncoming' | 'wrongWay' | 'sidewalk' | 'ton';

export interface Stunt {
  kind: StuntKind;
  label: string;
  /** Bounty before the streak multiplier, in dollars. */
  base: number;
  /** Streak multiplier applied to this log. */
  multiplier: number;
  amount: number;
}

/** Where the car is relative to traffic, from StreetLookup.laneAt. */
export type Lane = 'ok' | 'oncoming' | 'wrongWay' | 'offRoad';

export interface StuntContext {
  lane: Lane;
  /** Gap between the body's side and the nearest wall beside it (m), Infinity if none in range. */
  wallGap: number;
  /** Street furniture and traffic passed within the graze gap this frame (stable ids), with its kind. */
  grazes: { id: number; label: string }[];
  /** People (and their scooters, bikes, delivery robots) who just leapt out of the taxi's way. */
  people: { id: number; label: string }[];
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
  /** Plain-language rule, shown in the pause menu. */
  what: string;
  /** Continuous: $ per second at 45 mph. Instant: $ per event at 45 mph (ton: flat). */
  rate: number;
  continuous: boolean;
  /** Continuous ones must last this long (s) to pay. */
  minTime: number;
}

/** The whole price list, in one place: the tracker and the pause menu both read it. */
export const BOUNTIES: Record<StuntKind, BountyRule> = {
  drift: { label: 'Drift', what: 'Sliding sideways. A wider angle pays more.', rate: 1.2, continuous: true, minTime: 0.5 },
  air: { label: 'Airtime', what: 'All four wheels off the ground.', rate: 2.2, continuous: true, minTime: 0.35 },
  shave: { label: 'Close shave', what: 'A wall within 1.2 m of your side. Closer pays up to 3×.', rate: 1.6, continuous: true, minTime: 0 },
  oncoming: { label: 'Oncoming lane', what: 'Left of the center line on a two-way street.', rate: 0.9, continuous: true, minTime: 1 },
  wrongWay: { label: 'Wrong way', what: 'Against traffic on a one-way street.', rate: 1.2, continuous: true, minTime: 1 },
  sidewalk: { label: 'Sidewalk', what: 'Wheels on the sidewalk.', rate: 0.5, continuous: true, minTime: 0.8 },
  graze: { label: 'Near miss', what: 'Within a meter of a lamp post, signal, hydrant, bin, tree or another car.', rate: 1.2, continuous: false, minTime: 0 },
  ton: { label: 'Triple digits', what: 'Over 100 mph (flat, once per run over 90).', rate: 3, continuous: false, minTime: 0 },
};

/** A new log within this many seconds of the last one keeps the streak going. */
export const STREAK_WINDOW = 3.5;
export const MAX_MULTIPLIER = 5;
/** Velocity jolt (m/s) from hitting something that counts as a crash. */
const CRASH_IMPACT = 4;
/** After a crash nothing accrues (and no further crash fires) for this long. */
const CRASH_COOLDOWN = 1.5;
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
   * A near miss with a person (they had to leap clear): it generates `dataValue` of training
   * data for SeaTaxi, the driver is fined and loses any streak (`lostStreak` > 1).
   */
  onIncident?: (label: string, dataValue: number, lostStreak: number) => void;

  private readonly running = new Map<StuntKind, Running>();
  private readonly grazed = new Map<number, number>();
  private tonArmed = true;
  private clock = 0;
  private crashCooldown = 0;

  update(dt: number, t: CarTelemetry, jolts: Jolts, ctx: StuntContext) {
    if (dt <= 0) return;
    this.clock += dt;

    if (this.crashCooldown > 0) {
      // Still grinding along whatever we hit: nothing accrues, nothing more is reported.
      this.crashCooldown -= dt;
      this.running.clear();
      this.active = null;
      this.building = false;
      this.tickStreak(dt);
      return;
    }
    if (jolts.impact > CRASH_IMPACT) {
      // A crash voids whatever was accruing and ends the streak.
      const voided = this.active && this.active.value >= VOID_REPORT_MIN ? this.active.kind : null;
      const streak = this.streakAlive ? this.multiplier : 1;
      this.running.clear();
      this.active = null;
      this.building = false;
      this.endStreak();
      this.crashCooldown = CRASH_COOLDOWN;
      this.onCrash?.(jolts.impact, streak, voided);
      return;
    }

    const r = risk(t.speed);
    const fast = r > 0;
    const slipDeg = THREE.MathUtils.radToDeg(t.slipAngle);
    const closeness = 1 + 2 * (1 - THREE.MathUtils.clamp(ctx.wallGap / SHAVE_GAP, 0, 1));
    this.accrue('drift', dt, fast && t.grounded > 0 && (t.drifting || t.slipSpeed > 6), r * Math.min(2, slipDeg / DRIFT_FULL_DEG));
    this.accrue('air', dt, fast && t.grounded === 0, r);
    this.accrue('shave', dt, fast && ctx.wallGap < SHAVE_GAP, r * closeness);
    this.accrue('oncoming', dt, fast && ctx.lane === 'oncoming', r);
    this.accrue('wrongWay', dt, fast && ctx.lane === 'wrongWay', r);
    this.accrue('sidewalk', dt, fast && ctx.lane === 'offRoad' && t.grounded > 0, r);

    if (fast) {
      for (const { id, label } of ctx.grazes) {
        if ((this.grazed.get(id) ?? -Infinity) > this.clock - GRAZE_COOLDOWN) continue;
        this.grazed.set(id, this.clock);
        this.bank('graze', `${BOUNTIES.graze.label} · ${label}`, BOUNTIES.graze.rate * r);
      }
      // People are the long tail the model most needs, so SeaTaxi bills for them: the data
      // value goes to the company and the driver gets an incident report. Nobody is hit.
      for (const person of ctx.people) {
        const lostStreak = this.streakAlive ? this.multiplier : 1;
        this.endStreak();
        this.onIncident?.(person.label, Math.round(INCIDENT_DATA_VALUE * r * 100) / 100, lostStreak);
      }
    }
    if (this.tonArmed && t.speed > TON_SPEED) { this.tonArmed = false; this.bank('ton', BOUNTIES.ton.label, BOUNTIES.ton.rate); }
    if (t.speed < TON_RESET) this.tonArmed = true;

    // The HUD shows the most valuable clip building; the streak clock holds while any clip that
    // will pay is building.
    let best: Running | null = null;
    let building = false;
    for (const run of this.running.values()) {
      if (!best || run.value > best.value) best = run;
      if (run.time >= BOUNTIES[run.kind].minTime) building = true;
    }
    this.active = best;
    this.building = building;
    if (!building) this.tickStreak(dt);
  }

  /** The streak multiplier still applies to the next log. */
  get streakAlive(): boolean {
    return this.sinceLast <= STREAK_WINDOW;
  }

  label(kind: StuntKind) {
    return BOUNTIES[kind].label;
  }

  reset() {
    this.running.clear();
    this.grazed.clear();
    this.active = null;
    this.building = false;
    this.endStreak();
    this.crashCooldown = 0;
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
      const detail = kind === 'drift' || kind === 'sidewalk' ? '' : ` ${run.time.toFixed(1)}s`;
      this.bank(kind, `${rule.label}${detail}`, run.value);
    }
  }

  private bank(kind: StuntKind, label: string, base: number) {
    if (!this.streakAlive) this.multiplier = 1;
    const multiplier = this.multiplier;
    const amount = Math.round(base * multiplier * 100) / 100;
    this.multiplier = Math.min(MAX_MULTIPLIER, multiplier + 1);
    this.sinceLast = 0;
    this.onBank?.({ kind, label, base, multiplier, amount });
  }
}
