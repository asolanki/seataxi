import type { Lane } from './stunts';

/**
 * Route optimization: SeaTaxi's router plans the ride on the street graph; a driver who leaves
 * that route (a jump, a cut across a sidewalk, plaza or park, an alley, the wrong side of the
 * road) and rejoins it further along, having driven fewer meters than the route would have,
 * has found a shortcut the map doesn't have. That's training data.
 *
 * The detector is pure geometry over the route polyline and one sample per frame:
 *
 *   on route ──(more than LEAVE m off it)──▶ away ──(grounded within REJOIN m, further along)──▶ on route
 *                                              │ crash, person, reset  ──▶ dead (voided)
 *                                              │ too long, too far     ──▶ dead (quietly)
 *   dead ──(back on the route)──▶ on route
 *
 * saved = route meters skipped (progress at the rejoin − progress at the last on-route frame)
 *         − meters actually driven off the route.
 * Driving the route, a parallel street or a loop back saves nothing; only a real cut does.
 */

/** One frame of the taxi, as the detector needs it. */
export interface ShortcutSample {
  x: number;
  y: number;
  z: number;
  speed: number;
  /** Wheels on the ground (0-4). */
  grounded: number;
  lane: Lane;
  /** On a service road (alley, parking aisle) the router doesn't use. */
  alley: boolean;
}

/** An excursion off the route, so far or finished. */
export interface ShortcutRun {
  /** Route meters skipped minus meters driven (an estimate while still away). */
  saved: number;
  /** Meters driven off the route. */
  driven: number;
  time: number;
  /** Seconds airborne, on the sidewalk/plaza/park, on the wrong side, in an alley. */
  air: number;
  offRoad: number;
  wrongSide: number;
  alley: number;
  /** Mean speed off the route (m/s). */
  speed: number;
}

export type VoidCause = 'crash' | 'person' | 'reset';

export type ShortcutEvent =
  | { type: 'bank'; run: ShortcutRun }
  | { type: 'void'; cause: VoidCause; run: ShortcutRun };

/** Farther than this from the route line (m) and the taxi has left it. */
const LEAVE = 14;
/** Back within this (m), on the ground, and the taxi has rejoined. */
const REJOIN = 9;
/** A route point more than this above or below the taxi (m) is another level (bridge, underpass). */
const HEIGHT_GATE = 6;
/** What a cut must save, cover and last to pay. */
export const MIN_SAVED = 30;
const MIN_DRIVEN = 20;
const MIN_TIME = 1;
/** An excursion this long, this far or this wide is just a different route: it ends quietly. */
const MAX_TIME = 45;
const MAX_DRIVEN = 1200;
const MAX_GAP = 250;
/** A jump between frames longer than this (m) is a teleport (reset, respawn), not driving. */
const TELEPORT = 15;
/** Style: seconds of each that make a detour creative (the matching clips' own minimums). */
const STYLE_MIN = { air: 0.35, offRoad: 0.8, wrongSide: 1, alley: 1 };
/** The HUD shows a shortcut once its estimated saving reaches ARM_ON and until it drops below ARM_OFF. */
const ARM_ON = 15;
const ARM_OFF = 5;
/** Segments behind and ahead of the cursor searched while on the route. */
const BEHIND = 8;
const AHEAD = 40;

type State = 'none' | 'on' | 'away' | 'dead';

/** Whether a run had any style at all: a plain detour on ordinary streets is just driving. */
export function creative(run: ShortcutRun): boolean {
  return run.air >= STYLE_MIN.air || run.offRoad >= STYLE_MIN.offRoad || run.wrongSide >= STYLE_MIN.wrongSide || run.alley >= STYLE_MIN.alley;
}

/** Whether a finished run pays. */
export function pays(run: ShortcutRun): boolean {
  return creative(run) && run.saved >= MIN_SAVED && run.driven >= MIN_DRIVEN && run.time >= MIN_TIME;
}

interface Hit { seg: number; d: number; s: number }

export class ShortcutDetector {
  /** Route polyline: x, y, z per point, and the distance along it at each point. */
  private pts: number[] = [];
  private along: number[] = [];
  private pending: number[] | null = null;
  private state: State = 'none';
  private cursor = 0;
  /** Progress along the route (m) at the last on-route frame. */
  private s = 0;
  private startSeg = 0;
  private start = 0;
  private distance = 0;
  private time = 0;
  private air = 0;
  private offRoad = 0;
  private wrongSide = 0;
  private alleyTime = 0;
  private speedTime = 0;
  /** Estimated saving so far: the best route point ahead, reached in a straight line from here. */
  private estimate = 0;
  private x = NaN;
  private y = NaN;
  private z = NaN;
  /** A creative cut worth showing is under way (a void now gets reported). */
  armed = false;

  /** Off the route right now. */
  get away(): boolean {
    return this.state === 'away';
  }

  /** The excursion under way (saved is the live estimate), or null. */
  get run(): ShortcutRun | null {
    return this.state === 'away' ? this.snapshot(this.estimate) : null;
  }

  /**
   * The route to follow, as x, y, z points (null: no ride). A new route while the taxi is away
   * waits until the excursion ends: the excursion is measured against the route it left.
   */
  setRoute(points: ArrayLike<number> | null) {
    const next = points && points.length >= 6 ? Array.from(points) : null;
    if (!next) {
      this.pts = []; this.along = []; this.pending = null;
      this.state = 'none'; this.armed = false;
      return;
    }
    if (this.state === 'away') { this.pending = next; return; }
    this.adopt(next, this.state === 'on' ? LEAVE : REJOIN);
  }

  /** Advance one frame. Returns a banked shortcut or a voided one (reported only if it was armed). */
  update(dt: number, p: ShortcutSample): ShortcutEvent | null {
    if (dt <= 0) return null;
    const step = Math.hypot(p.x - this.x, p.z - this.z);
    const teleport = !(step <= TELEPORT); // NaN (first frame) counts as a teleport
    this.x = p.x; this.y = p.y; this.z = p.z;
    if (this.state === 'none') return null;
    if (teleport) {
      const ev = this.state === 'away' ? this.void('reset') : null;
      this.seek(REJOIN, p.grounded);
      return ev;
    }
    if (this.state === 'dead') {
      this.seek(REJOIN, p.grounded);
      return null;
    }
    if (this.state === 'on') {
      const hit = this.nearest(Math.max(0, this.cursor - BEHIND), Math.min(this.segments, this.cursor + AHEAD), p);
      if (hit && hit.d <= LEAVE) {
        this.cursor = hit.seg;
        this.s = hit.s;
        return null;
      }
      // Left the route: measure from the last on-route frame.
      this.state = 'away';
      this.startSeg = this.cursor;
      this.start = this.s;
      this.distance = this.time = this.air = this.offRoad = this.wrongSide = this.alleyTime = this.speedTime = 0;
      this.estimate = -Infinity;
      this.armed = false;
    }

    // Away.
    this.distance += step;
    this.time += dt;
    this.speedTime += p.speed * dt;
    if (p.grounded === 0) this.air += dt;
    else if (p.lane === 'offRoad') this.offRoad += dt;
    else if (p.alley) this.alleyTime += dt;
    if (p.grounded > 0 && (p.lane === 'wrongWay' || p.lane === 'oncoming')) this.wrongSide += dt;

    let near: Hit | null = null;
    let rejoin: Hit | null = null;
    // Best "drive straight to route point k, then follow the route": max over points of s_k − d_k.
    let reach = -Infinity;
    for (let i = this.startSeg; i < this.segments; i++) {
      const hit = this.project(i, p);
      const o = (i + 1) * 3;
      reach = Math.max(reach, this.along[i + 1] - Math.hypot(p.x - this.pts[o], p.z - this.pts[o + 2]));
      if (!hit) continue;
      if (!near || hit.d < near.d) near = hit;
      if (hit.d <= REJOIN && (!rejoin || hit.s > rejoin.s)) rejoin = hit;
    }
    if (rejoin && p.grounded >= 2) {
      const run = this.snapshot(rejoin.s - this.start - this.distance);
      this.state = 'on';
      this.cursor = rejoin.seg;
      this.s = rejoin.s;
      this.armed = false;
      this.takePending();
      return pays(run) ? { type: 'bank', run } : null;
    }
    if (this.time > MAX_TIME || this.distance > MAX_DRIVEN || !near || near.d > MAX_GAP) {
      this.die();
      return null;
    }
    this.estimate = reach - this.start - this.distance;
    const style = creative(this.snapshot(this.estimate));
    this.armed = style && this.estimate >= (this.armed ? ARM_OFF : ARM_ON);
    return null;
  }

  /** A crash, a person having to jump clear, or a reset: whatever cut was under way is void. */
  void(cause: VoidCause): ShortcutEvent | null {
    if (this.state !== 'away') return null;
    const ev: ShortcutEvent | null = this.armed ? { type: 'void', cause, run: this.snapshot(this.estimate) } : null;
    this.die();
    return ev;
  }

  /**
   * The rider was delivered. A cut still under way ends at the destination (the last route
   * point): the taxi is already in the stop ring. Then the detector waits for the next route.
   */
  finish(): ShortcutEvent | null {
    let ev: ShortcutEvent | null = null;
    if (this.state === 'away' && this.segments > 0) {
      const n = this.pts.length - 3;
      const rest = Math.hypot(this.x - this.pts[n], this.z - this.pts[n + 2]);
      const run = this.snapshot(this.along[this.along.length - 1] - this.start - this.distance - rest);
      if (pays(run)) ev = { type: 'bank', run };
    }
    this.setRoute(null);
    return ev;
  }

  private get segments() {
    return this.along.length - 1;
  }

  private snapshot(saved: number): ShortcutRun {
    return {
      saved, driven: this.distance, time: this.time, air: this.air, offRoad: this.offRoad,
      wrongSide: this.wrongSide, alley: this.alleyTime, speed: this.time > 0 ? this.speedTime / this.time : 0,
    };
  }

  private die() {
    this.state = 'dead';
    this.armed = false;
    this.takePending();
  }

  private takePending() {
    if (!this.pending) return;
    const next = this.pending;
    this.pending = null;
    this.adopt(next, this.state === 'on' ? LEAVE : REJOIN);
  }

  /** Switch to a new route; on it (within `reach`) or dead until the taxi gets there. */
  private adopt(points: number[], reach: number) {
    this.pts = points;
    this.along = [0];
    for (let i = 3; i < points.length; i += 3) {
      this.along.push(this.along[this.along.length - 1] + Math.hypot(points[i] - points[i - 3], points[i + 2] - points[i - 1]));
    }
    this.armed = false;
    this.state = 'dead';
    this.seek(reach, 4);
  }

  /** Find the taxi on the whole route: on it if within `reach` (and grounded), else dead. */
  private seek(reach: number, grounded: number) {
    if (Number.isNaN(this.x)) { this.state = 'dead'; return; }
    const hit = this.nearest(0, this.segments, { x: this.x, y: this.y, z: this.z });
    if (hit && hit.d <= reach && grounded >= 2) {
      this.state = 'on';
      this.cursor = hit.seg;
      this.s = hit.s;
    } else this.state = 'dead';
  }

  private nearest(from: number, to: number, p: { x: number; y: number; z: number }): Hit | null {
    let best: Hit | null = null;
    for (let i = from; i < to; i++) {
      const hit = this.project(i, p);
      if (hit && (!best || hit.d < best.d)) best = hit;
    }
    return best;
  }

  /** The taxi projected onto segment i (horizontal distance and route progress), or null on another level. */
  private project(i: number, p: { x: number; y: number; z: number }): Hit | null {
    const o = i * 3, pts = this.pts;
    const ax = pts[o], ay = pts[o + 1], az = pts[o + 2];
    const vx = pts[o + 3] - ax, vy = pts[o + 4] - ay, vz = pts[o + 5] - az;
    const len2 = vx * vx + vz * vz;
    const t = len2 > 0 ? Math.max(0, Math.min(1, ((p.x - ax) * vx + (p.z - az) * vz) / len2)) : 0;
    if (Math.abs(p.y - (ay + vy * t)) > HEIGHT_GATE) return null;
    const d = Math.hypot(p.x - (ax + vx * t), p.z - (az + vz * t));
    return { seg: i, d, s: this.along[i] + Math.sqrt(len2) * t };
  }
}
