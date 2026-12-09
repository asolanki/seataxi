import type { CarTelemetry } from './car';

/**
 * Jumps. A flight is one event, not a clip that accrues by the second: it starts on the step
 * the last wheel leaves the ground, tracks the peak, what it passed over and how long it hung,
 * and is graded a moment after touchdown, once the landing has had time to show what it was:
 *
 * - clean: all four wheels down within LEVEL_WINDOW of the first, the nose pointing where the
 *   car is going (within ALIGN_SLIP) and nothing hit;
 * - sketchy: anything else that stays on its wheels;
 * - a crash (or a reset, or the water) voids it.
 *
 * Its bounty grows faster than the flight: hang time to the 1.5 and a share for height, ×2 for a
 * clean landing, plus a share each for clearing a road below, water or a car, and a chain bonus
 * for jumps taken back to back without touching anything else. The tracker is stepped with the
 * physics (fixed steps), so what a flight scores does not depend on the frame rate or on slow-mo.
 */

/** $ for a clean-or-not 1 s, 0 m jump at 45 mph, before the landing, extras and chain. */
export const JUMP_RATE = 1.4;
/** Shorter than this (s of all four wheels off the ground) is a bump, not a jump. */
export const MIN_HANG = 0.35;
/** Hang time's exponent: a 2 s jump is worth 2.8 one-second jumps. */
const HANG_POWER = 1.5;
/** Each this many metres of peak height adds the hang time's worth again. */
const HEIGHT_SCALE = 10;
/** A clean landing pays this many times a sketchy one. */
export const CLEAN_BONUS = 2;
/** Shares added for what the flight cleared. */
const OVER_BONUS = { road: 0.25, water: 0.5, car: 0.5 };
/** Each jump in a chain after the first adds this share, up to CHAIN_MAX. */
const CHAIN_STEP = 0.25;
const CHAIN_MAX = 2;
/** The next takeoff within this many seconds on the ground keeps the chain going. */
export const CHAIN_GAP = 2.5;
/** After first touch: all four wheels down within this (s) reads as a level landing. */
const LEVEL_WINDOW = 0.1;
/** Slip angle at touchdown (rad, ~20°) beyond which the car is not pointing where it goes. */
const ALIGN_SLIP = 0.35;
/** Seconds after touchdown before the landing is graded (a crash in them voids the jump). */
const SETTLE = 0.2;
/** Air steps between looks at what is below (the probe casts a ray). */
const PROBE_EVERY = 2;
/** Moments kept for the highlight reel. */
const MOMENTS_MAX = 32;

/** What a flight cleared, as bits. */
export const OVER_ROAD = 1;
export const OVER_WATER = 2;
export const OVER_CAR = 4;

/** What the tracker asks the world about the ground under a flight (wired by main, see makeJumpProbe in jumpfx.ts). */
export interface JumpProbe {
  /** The road under (x, z) heading (dx, dz), or -1. */
  road(x: number, z: number, dx: number, dz: number): number;
  /** OVER_* bits for what lies under (x, y, z): `road` is the road the flight left (not counted). */
  below(x: number, y: number, z: number, dx: number, dz: number, road: number): number;
  /** The landing point is in the water (the tow will void the jump). */
  wet(x: number, z: number): boolean;
}

export interface Jump {
  /** Seconds with all four wheels off the ground. */
  hang: number;
  /** Peak height (m) above the lower of the takeoff and the landing. */
  height: number;
  /** Takeoff to touchdown, over the ground (m). */
  distance: number;
  /** Speed at takeoff (m/s): the bounty's risk. */
  speed: number;
  clean: boolean;
  /** OVER_* bits. */
  over: number;
  /** 1 for a lone jump, 2 for the second back to back, ... */
  chain: number;
  /** Bounty before the streak ($), filled in by the price the tracker was given. */
  value: number;
  /** The apex, and the sim seconds from it to the report. */
  apex: { x: number; y: number; z: number };
  peakAgo: number;
}

/**
 * A highlight for the shift reel (results.ts, ShareKit): one per jump, at the moment it is
 * graded. `time` is sim seconds since the tracker was reset (the shift start).
 */
export interface Moment {
  kind: 'jump' | 'nearMiss' | 'shortcut' | 'fare' | string;
  /** Comparable within a kind: for a jump its bounty before the streak ($). */
  score: number;
  /** Seconds it lasted, ending at the report (a jump: its hang time; 0 = instant). */
  duration: number;
  /** Seconds before the report of its peak (a jump: the apex). */
  peakAgo: number;
  /** Short caption: "2.1 s air · 9 m up". */
  label: string;
  time?: number;
  /** Where it peaked. */
  at?: { x: number; y: number; z: number };
  /** How it was shot live: the side the bullet-time camera swung to, and whether it slowed. */
  camera?: { side: 1 | -1; slowMo: boolean };
}

/** "Air", "Big air", "Huge air": the jump's name by its hang time. */
export function jumpName(hang: number): string {
  return hang >= 1.8 ? 'Huge air' : hang >= 1 ? 'Big air' : 'Air';
}

/** Multiplier for what a flight cleared. */
export function overBonus(over: number): number {
  return 1 + (over & OVER_ROAD ? OVER_BONUS.road : 0) + (over & OVER_WATER ? OVER_BONUS.water : 0) + (over & OVER_CAR ? OVER_BONUS.car : 0);
}

export function chainBonus(chain: number): number {
  return Math.min(CHAIN_MAX, 1 + CHAIN_STEP * Math.max(0, chain - 1));
}

/** A jump's size before speed: hang^1.5 × (1 + height / 10). */
export function jumpSize(hang: number, height: number): number {
  return hang ** HANG_POWER * (1 + Math.max(0, height) / HEIGHT_SCALE);
}

/** Bounty before the streak, given the risk of the takeoff speed (stunts.ts `risk`). */
export function jumpValue(j: Pick<Jump, 'hang' | 'height' | 'clean' | 'over' | 'chain'>, risk: number): number {
  return JUMP_RATE * risk * jumpSize(j.hang, j.height) * (j.clean ? CLEAN_BONUS : 1) * overBonus(j.over) * chainBonus(j.chain);
}

/** "1.6 s · 5 m up · 38 m · clean landing · over the road · 2 in a row": what a jump did, for the feed. */
export function jumpDetail(j: Jump): string {
  const parts = [`${j.hang.toFixed(1)} s`];
  if (j.height >= 1) parts.push(`${Math.round(j.height)} m up`);
  if (j.distance >= 10) parts.push(`${Math.round(j.distance)} m`);
  parts.push(j.clean ? 'clean landing' : 'sketchy landing');
  if (j.over & OVER_WATER) parts.push('over the water');
  if (j.over & OVER_CAR) parts.push('over a car');
  if (j.over & OVER_ROAD) parts.push('over the road');
  if (j.chain > 1) parts.push(`${j.chain} in a row`);
  return parts.join(' · ');
}

type Phase = 'ground' | 'air' | 'landing';

export class JumpTracker {
  /** Every graded jump this shift, oldest first (at most MOMENTS_MAX): the highlight reel reads it. */
  readonly moments: Moment[] = [];
  /** A jump was graded and banked (main's stunt feed has the money; this is for the reel). */
  onMoment?: (m: Moment) => void;

  /** The live flight, for the HUD, camera and bullet time (valid while `flying`). */
  readonly flight = {
    /** Counts up once per takeoff. */
    id: 0,
    /** Seconds in the air so far, and the predicted hang at takeoff (s). */
    time: 0,
    predicted: 0,
    /** Seconds to touchdown, as the car's arc march sees it now (Infinity: beyond its reach). */
    landIn: Infinity,
    /** Vertical speed now (m/s), and the takeoff speed. */
    vy: 0,
    speed: 0,
    /** Height above the takeoff so far, at its peak (m), and what was cleared. */
    peak: 0,
    over: 0,
    /** Which jump of a chain this would be. */
    chain: 1,
  };

  private phase: Phase = 'ground';
  private clock = 0;
  /** No new flight counts until this (sim s): a crash tumbles the car through the air. */
  private stunnedUntil = 0;
  private steps = 0;
  private lastY = 0;
  /** Any wheel was down on the previous step: a flight only starts from the ground. */
  private wasDown = true;
  private readonly start = { x: 0, y: 0, z: 0, road: -1, dx: 0, dz: 0 };
  private readonly apex = { x: 0, y: -Infinity, z: 0, t: 0 };
  private readonly land = { x: 0, y: 0, z: 0, t: 0, hang: 0, aligned: false, level: false, bounced: false };
  /** Chain: jumps so far in it, and the clock at the last graded landing. */
  private chain = 0;
  private landedAt = -Infinity;
  private side: 1 | -1 = 1;
  private slowed = false;
  private readonly done: Jump[] = [];

  /** What lies under a flight (main wires it once the world is up; without it nothing counts as cleared). */
  probe: JumpProbe | null = null;

  /** `price` turns a graded jump into its bounty before the streak (StuntTracker wires `jumpValue` with `risk`). */
  constructor(private readonly price: (j: Jump) => number) {}

  get flying(): boolean {
    return this.phase === 'air';
  }

  /** Call after every fixed physics step with the car's telemetry and body position. */
  step(dt: number, t: CarTelemetry, x: number, y: number, z: number, dx: number, dz: number): void {
    this.clock += dt;
    const vy = (y - this.lastY) / dt;
    this.lastY = y;
    const wasDown = this.wasDown;
    this.wasDown = t.grounded > 0;
    const f = this.flight;
    if (this.phase === 'ground') {
      if (t.grounded > 0 || !wasDown || this.clock < this.stunnedUntil) return;
      // The step the last wheel leaves.
      this.phase = 'air';
      this.steps = 0;
      Object.assign(this.start, { x, y, z, dx, dz, road: this.probe ? this.probe.road(x, z, dx, dz) : -1 });
      Object.assign(this.apex, { x, y, z, t: this.clock });
      if (this.clock - this.landedAt > CHAIN_GAP) this.chain = 0;
      f.id++;
      f.time = t.airTime;
      f.predicted = t.airTime + t.landIn;
      f.landIn = t.landIn;
      f.vy = vy;
      f.speed = t.speed;
      f.peak = 0;
      f.over = 0;
      f.chain = this.chain + 1;
      this.side = f.id % 2 ? 1 : -1;
      this.slowed = false;
      return;
    }
    if (this.phase === 'air') {
      if (t.grounded === 0) {
        f.time = t.airTime;
        f.landIn = t.landIn;
        f.vy = vy;
        if (y > this.apex.y) Object.assign(this.apex, { x, y, z, t: this.clock });
        f.peak = this.apex.y - this.start.y;
        if (this.probe && ++this.steps % PROBE_EVERY === 0) f.over |= this.probe.below(x, y, z, this.start.dx, this.start.dz, this.start.road);
        return;
      }
      // Touchdown: the hang is the last air step's.
      if (f.time < MIN_HANG) { this.phase = 'ground'; return; }
      this.phase = 'landing';
      Object.assign(this.land, { x, y, z, t: this.clock, hang: f.time, aligned: t.slipAngle < ALIGN_SLIP, level: t.grounded === 4, bounced: false });
      return;
    }
    // Landing: watch it settle.
    const l = this.land;
    const since = this.clock - l.t;
    if (t.grounded === 0) l.bounced = true;
    if (t.grounded === 4 && since <= LEVEL_WINDOW) l.level = true;
    if (since < SETTLE) return;
    this.phase = 'ground';
    if (this.probe?.wet(l.x, l.z)) { this.chain = 0; return; }
    this.chain++;
    this.landedAt = this.clock;
    const s = this.start;
    const jump: Jump = {
      hang: l.hang,
      height: this.apex.y - Math.min(s.y, l.y),
      distance: Math.hypot(l.x - s.x, l.z - s.z),
      speed: f.speed,
      clean: l.level && l.aligned && !l.bounced,
      over: f.over,
      chain: this.chain,
      value: 0,
      apex: { x: this.apex.x, y: this.apex.y, z: this.apex.z },
      peakAgo: this.clock - this.apex.t,
    };
    jump.value = this.price(jump);
    // Too slow to be worth anything (under 18 mph): a drop, not a jump.
    if (jump.value > 0) this.done.push(jump);
  }

  /** The bullet-time camera shot this flight from `side` (and slowed time if `slowMo`): the reel's hint. */
  shoot(side: 1 | -1, slowMo: boolean): void {
    this.side = side;
    this.slowed ||= slowMo;
  }

  /** Which side the camera should swing to for this flight. */
  get cameraSide(): 1 | -1 {
    return this.side;
  }

  /** Graded jumps since the last call, each recorded as a moment (call once per frame). */
  take(): Jump | null {
    const j = this.done.shift();
    if (!j) return null;
    const m: Moment = {
      kind: 'jump', score: j.value, duration: j.hang, peakAgo: j.peakAgo,
      label: `${j.hang.toFixed(1)} s air${j.height >= 1 ? ` · ${Math.round(j.height)} m up` : ''}${j.clean ? ' · clean' : ''}`,
      time: this.clock, at: j.apex, camera: { side: this.side, slowMo: this.slowed },
    };
    this.moments.push(m);
    if (this.moments.length > MOMENTS_MAX) this.moments.shift();
    this.onMoment?.(m);
    return j;
  }

  /** Something solid was touched on the ground: the chain is over (the flight, if any, goes on). */
  touch(): void {
    if (this.phase !== 'air') this.chain = 0;
  }

  /** A crash, a reset or a tow: the flight or landing under way is void, and so is the chain. */
  crash(stunned = 0): void {
    this.phase = 'ground';
    this.done.length = 0;
    this.chain = 0;
    this.stunnedUntil = this.clock + stunned;
  }

  /** A new shift: no flight, no chain, no moments, the clock from zero. */
  reset(): void {
    this.crash();
    this.moments.length = 0;
    this.clock = 0;
    this.stunnedUntil = 0;
    this.landedAt = -Infinity;
  }
}
