/**
 * The career: a driver file kept on this device (localStorage, no account), carried across shifts.
 * Every shift adds its contribution (take-home plus the training data you sold, a little extra for
 * a clean shift) and climbs the partner ladder in lore.ts; each promotion unlocks something small
 * and hands your data to the fleet (promoteAutonomy).
 *
 * Fairness: perks (priority dispatch, the Override pre-charge) only ever reach a free shift. The
 * daily shift asks for the standard loadout, so its riders and its board are the same for
 * everyone; challenge runs never ask (they charge the Override themselves). Cosmetics go anywhere.
 */
import type { FareGame } from './fares';
import { CAREER_TIERS, LIVERIES, promoteAutonomy, UNLOCKS, type LiveryId, type UnlockId } from './lore';

const KEY = 'seataxi.career';
/** Stored files carry this; a file of another version is started over, not misread. */
const VERSION = 1;
/** A clean shift (rides, no crash, no licence strike) adds this share of its contribution. */
export const CLEAN_BONUS = 0.15;
/** Priority dispatch: riders wait this much longer before cancelling. */
const PRIORITY_PATIENCE = 1.25;

export interface DriverFile {
  v: typeof VERSION;
  /** Lifetime contribution: what the ladder counts. */
  points: number;
  shifts: number;
  rides: number;
  /** Take-home summed over every shift (a losing shift counts against it). */
  takeHome: number;
  trainingData: number;
  incidents: number;
  crashes: number;
  cleanShifts: number;
  bestStreak: number;
  livery: LiveryId;
}

/** What a finished shift adds to the file. */
export interface ShiftRecord {
  takeHome: number;
  trainingData: number;
  rides: number;
  crashes: number;
  incidents: number;
  bestStreak: number;
}

/** A shift's contribution, line by line: the parts that count, the clean-shift bonus and the total. */
export interface Credit {
  takeHome: number;
  trainingData: number;
  clean: boolean;
  bonus: number;
  total: number;
}

export interface Promotion {
  /** Index into CAREER_TIERS. */
  tier: number;
  autonomy: { before: number; after: number; memos: string[] };
}

/** What the statement shows: the file's contribution before and after this shift, and any promotions. */
export interface Filed {
  before: number;
  after: number;
  credit: Credit;
  promotions: Promotion[];
}

/** What a shift starts with. */
export interface Loadout {
  /** Rider patience multiplier. */
  patience: number;
  /** Start with a full Override meter (else half). */
  fullOverride: boolean;
}

export const STANDARD_LOADOUT: Loadout = { patience: 1, fullOverride: false };

const fresh = (): DriverFile => ({
  v: VERSION, points: 0, shifts: 0, rides: 0, takeHome: 0, trainingData: 0, incidents: 0, crashes: 0, cleanShifts: 0, bestStreak: 0, livery: 'fleet',
});

const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** The driver file on this device; a missing, corrupt or older file is a fresh one. */
export function loadDriverFile(): DriverFile {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<DriverFile> | null;
    if (!raw || typeof raw !== 'object' || raw.v !== VERSION) return fresh();
    const file: DriverFile = {
      v: VERSION,
      points: count(raw.points), shifts: count(raw.shifts), rides: count(raw.rides),
      takeHome: typeof raw.takeHome === 'number' && Number.isFinite(raw.takeHome) ? raw.takeHome : 0,
      trainingData: count(raw.trainingData), incidents: count(raw.incidents), crashes: count(raw.crashes),
      cleanShifts: count(raw.cleanShifts), bestStreak: count(raw.bestStreak),
      livery: typeof raw.livery === 'string' && raw.livery in LIVERIES ? raw.livery : 'fleet',
    };
    // A livery the file has not earned (an edited file, a lowered threshold) falls back to the fleet's.
    if (!liveryUnlocked(file.points, file.livery)) file.livery = 'fleet';
    return file;
  } catch {
    return fresh();
  }
}

export function saveDriverFile(file: DriverFile) {
  try { localStorage.setItem(KEY, JSON.stringify(file)); } catch { /* private mode: the career lasts the session */ }
}

/** The tier (index into CAREER_TIERS) a lifetime contribution has reached. */
export function tierAt(points: number): number {
  let tier = 0;
  while (tier + 1 < CAREER_TIERS.length && points >= CAREER_TIERS[tier + 1].at) tier++;
  return tier;
}

/** The tier that unlocks `id`. */
export function unlockTier(id: UnlockId): number {
  return CAREER_TIERS.findIndex((t) => t.unlocks.includes(id));
}

export function unlocked(points: number, id: UnlockId): boolean {
  return tierAt(points) >= unlockTier(id);
}

export function liveryUnlocked(points: number, id: LiveryId): boolean {
  const unlock = LIVERIES[id].unlock;
  return !unlock || unlocked(points, unlock);
}

/** Take-home after every cost, as the statement prints it. */
export function shiftRecord(game: FareGame): ShiftRecord {
  const c = game.costs;
  return {
    takeHome: game.fares + game.tips + game.trainingData - (c.lease + c.charging + c.insurance + c.fines + c.cleaning + c.damage),
    trainingData: game.trainingData, rides: game.completed, crashes: game.crashes, incidents: game.incidents, bestStreak: game.bestStreak,
  };
}

/** A losing shift adds nothing (and takes nothing away); a clean one adds CLEAN_BONUS. */
export function creditFor(r: ShiftRecord): Credit {
  const takeHome = Math.max(0, r.takeHome);
  const trainingData = Math.max(0, r.trainingData);
  const clean = r.rides > 0 && r.crashes === 0 && r.incidents === 0;
  const bonus = clean ? Math.round((takeHome + trainingData) * CLEAN_BONUS * 100) / 100 : 0;
  return { takeHome, trainingData, clean, bonus, total: Math.round((takeHome + trainingData + bonus) * 100) / 100 };
}

/**
 * File a finished shift: add it to the driver file, save it, and run any promotions it earned
 * (each one moves the fleet's autonomy; the last takes it to 100%).
 */
export function fileShift(r: ShiftRecord): Filed {
  const file = loadDriverFile();
  const credit = creditFor(r);
  const before = file.points;
  const after = Math.round((before + credit.total) * 100) / 100;
  saveDriverFile({
    ...file,
    points: after,
    shifts: file.shifts + 1,
    rides: file.rides + r.rides,
    takeHome: Math.round((file.takeHome + r.takeHome) * 100) / 100,
    trainingData: Math.round((file.trainingData + credit.trainingData) * 100) / 100,
    incidents: file.incidents + r.incidents,
    crashes: file.crashes + r.crashes,
    cleanShifts: file.cleanShifts + (credit.clean ? 1 : 0),
    bestStreak: Math.max(file.bestStreak, r.bestStreak),
  });
  const promotions: Promotion[] = [];
  const last = CAREER_TIERS.length - 1;
  for (let tier = tierAt(before) + 1; tier <= tierAt(after); tier++) promotions.push({ tier, autonomy: promoteAutonomy(tier === last) });
  return { before, after, credit, promotions };
}

/**
 * What a shift starts with: the file's perks on a free shift, the standard loadout on the daily
 * (ranked: everyone plays the same shift).
 */
export function loadout(file: DriverFile, ranked: boolean): Loadout {
  if (ranked) return STANDARD_LOADOUT;
  return {
    patience: unlocked(file.points, 'priority') ? PRIORITY_PATIENCE : 1,
    fullOverride: unlocked(file.points, 'override'),
  };
}

/** Every unlock, in ladder order, with the tier that grants it. */
export const UNLOCK_LIST = CAREER_TIERS.flatMap((t, tier) => t.unlocks.map((id) => ({ id, tier, ...UNLOCKS[id] })));
