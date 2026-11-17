import * as THREE from 'three';
import type { CarTelemetry, Jolts } from './car';

/**
 * Edge-case detection. SeaTaxi's autopilot is in beta, and its training team pays a bounty for
 * every edge case a safety driver logs: drifts, airtime, close shaves, the oncoming lane.
 * Consecutive logs build a streak multiplier; a collision is a disengagement and ends the streak.
 *
 * Continuous stunts (drift, air, close shave, oncoming, wrong way, sidewalk) accrue while they
 * last and are banked when they end; prop near misses and triple digits bank on the spot.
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
  /** Street furniture passed within the graze gap this frame (stable ids), with its kind. */
  grazes: { id: number; label: string }[];
  /** People (and their scooters, bikes, delivery robots) who just leapt out of the taxi's way. */
  people: { id: number; label: string }[];
}

const LABELS: Record<StuntKind, string> = {
  drift: 'Drift',
  air: 'Airtime',
  shave: 'Close shave',
  graze: 'Near miss',
  oncoming: 'Oncoming lane',
  wrongWay: 'Wrong way',
  sidewalk: 'Sidewalk survey',
  ton: 'Triple digits',
};

/** A new log within this many seconds of the last one keeps the streak going. */
export const STREAK_WINDOW = 3.5;
const MAX_MULTIPLIER = 5;
/** Velocity jolt (m/s) from hitting something that counts as a disengagement. */
const CRASH_IMPACT = 4;
/** After a disengagement nothing accrues (and no further report fires) for this long. */
const CRASH_COOLDOWN = 1.5;
/** A voided stunt worth less than this isn't worth a report on its own. */
const VOID_REPORT_MIN = 0.5;

const MIN_SPEED = 8; // m/s: nothing below ~18 mph is an edge case
const DRIFT_MIN_TIME = 0.5;
const DRIFT_RATE = 0.0025; // $ per (degree × m/s × s)
const AIR_MIN_TIME = 0.35;
const AIR_RATE = 2.2; // $ per second airborne
const SHAVE_GAP = 1.2; // m between the body and a wall
const SHAVE_SPEED = 12;
const SHAVE_RATE = 1.6; // $ per second, scaled up by how close
const LANE_MIN_TIME = 1;
const ONCOMING_RATE = 0.7;
const WRONG_WAY_RATE = 1.0;
const SIDEWALK_MIN_TIME = 0.8;
const SIDEWALK_RATE = 0.5;
const GRAZE_BOUNTY = 0.9;
/** What one scared pedestrian is worth to SeaTaxi's training set at 15 m/s (never to you). */
const INCIDENT_DATA_VALUE = 2.2;
const GRAZE_COOLDOWN = 4; // s before the same prop pays again
const TON_SPEED = 44.7; // 100 mph
const TON_RESET = 40;
const TON_BOUNTY = 3;

interface Running { kind: StuntKind; time: number; value: number }

export class StuntTracker {
  multiplier = 1;
  /** Seconds since the last log (the streak ends at STREAK_WINDOW). */
  sinceLast = Infinity;
  /** The stunt accruing right now, for the HUD. */
  active: Running | null = null;
  onBank?: (stunt: Stunt) => void;
  onLost?: (multiplier: number, voided: StuntKind | null) => void;
  /**
   * Someone had to leap clear: the company keeps `dataValue`, the driver gets the report and
   * loses any streak (`lostStreak` > 1).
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
    this.sinceLast += dt;
    if (this.sinceLast > STREAK_WINDOW) this.multiplier = 1;

    if (this.crashCooldown > 0) {
      // Still grinding along whatever we hit: nothing accrues, nothing more is reported.
      this.crashCooldown -= dt;
      this.running.clear();
      this.active = null;
      return;
    }
    if (jolts.impact > CRASH_IMPACT) {
      // A collision is a disengagement: whatever was accruing is void and the streak is over.
      const voided = this.active && this.active.value >= VOID_REPORT_MIN ? this.active.kind : null;
      const streak = this.multiplier;
      this.running.clear();
      this.active = null;
      this.multiplier = 1;
      this.sinceLast = Infinity;
      this.crashCooldown = CRASH_COOLDOWN;
      if (streak > 1 || voided) this.onLost?.(streak, voided);
      return;
    }

    const fast = t.speed > MIN_SPEED;
    const deg = THREE.MathUtils.radToDeg(t.slipAngle);
    this.accrue('drift', dt, fast && t.grounded > 0 && (t.drifting || t.slipSpeed > 6), DRIFT_MIN_TIME, deg * t.speed * DRIFT_RATE);
    this.accrue('air', dt, t.grounded === 0 && t.speed > 4, AIR_MIN_TIME, AIR_RATE);
    const shave = t.speed > SHAVE_SPEED && ctx.wallGap < SHAVE_GAP;
    this.accrue('shave', dt, shave, 0, SHAVE_RATE * (1 + 2 * (1 - Math.max(0, ctx.wallGap) / SHAVE_GAP)));
    this.accrue('oncoming', dt, fast && ctx.lane === 'oncoming', LANE_MIN_TIME, ONCOMING_RATE);
    this.accrue('wrongWay', dt, fast && ctx.lane === 'wrongWay', LANE_MIN_TIME, WRONG_WAY_RATE);
    this.accrue('sidewalk', dt, fast && ctx.lane === 'offRoad' && t.grounded > 0, SIDEWALK_MIN_TIME, SIDEWALK_RATE);

    if (t.speed > MIN_SPEED) {
      for (const { id, label } of ctx.grazes) {
        if ((this.grazed.get(id) ?? -Infinity) > this.clock - GRAZE_COOLDOWN) continue;
        this.grazed.set(id, this.clock);
        this.bank('graze', `${LABELS.graze} · ${label}`, GRAZE_BOUNTY * (t.speed / 15));
      }
      // People are the long tail the model most needs, so SeaTaxi bills for them: the data
      // value goes to the company and the driver gets an incident report. Nobody is hit.
      for (const person of ctx.people) {
        const lostStreak = this.sinceLast <= STREAK_WINDOW ? this.multiplier : 1;
        this.multiplier = 1;
        this.sinceLast = Infinity;
        this.onIncident?.(person.label, Math.round(INCIDENT_DATA_VALUE * (t.speed / 15) * 100) / 100, lostStreak);
      }
    }
    if (this.tonArmed && t.speed > TON_SPEED) { this.tonArmed = false; this.bank('ton', LABELS.ton, TON_BOUNTY); }
    if (t.speed < TON_RESET) this.tonArmed = true;

    // The HUD shows the longest-running stunt that already counts.
    let best: Running | null = null;
    for (const r of this.running.values()) if (!best || r.value > best.value) best = r;
    this.active = best;
  }

  /** Accrue a continuous stunt while `on`; bank it when it ends, if it lasted `minTime`. */
  private accrue(kind: StuntKind, dt: number, on: boolean, minTime: number, rate: number) {
    const r = this.running.get(kind);
    if (on) {
      if (r) { r.time += dt; r.value += rate * dt; } else this.running.set(kind, { kind, time: dt, value: rate * dt });
      return;
    }
    if (!r) return;
    this.running.delete(kind);
    if (r.time >= minTime && r.value >= 0.05) {
      const detail = kind === 'air' || kind === 'oncoming' || kind === 'wrongWay' || kind === 'shave' ? ` ${r.time.toFixed(1)}s` : '';
      this.bank(kind, `${LABELS[kind]}${detail}`, r.value);
    }
  }

  private bank(kind: StuntKind, label: string, base: number) {
    if (this.sinceLast > STREAK_WINDOW) this.multiplier = 1;
    const multiplier = this.multiplier;
    const amount = Math.round(base * multiplier * 100) / 100;
    this.multiplier = Math.min(MAX_MULTIPLIER, multiplier + 1);
    this.sinceLast = 0;
    this.onBank?.({ kind, label, base, multiplier, amount });
  }

  label(kind: StuntKind) {
    return LABELS[kind];
  }

  reset() {
    this.running.clear();
    this.grazed.clear();
    this.active = null;
    this.multiplier = 1;
    this.sinceLast = Infinity;
    this.crashCooldown = 0;
  }
}
