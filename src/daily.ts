/**
 * The daily shift: one shift per Seattle calendar day, the same for everyone. The date (in
 * America/Los_Angeles) hashes to a seed; named streams off that seed pick the start place, the
 * slot, the weather, the theme of the day, and drive every random draw in the shift (dispatch
 * and chatter), so the same day and the same driving give the same riders. Also the daily
 * leaderboard's client: handle rules and the /api/scores and /api/leaderboard calls.
 */
import { DAILY_STARTS, DAILY_THEMES, DAILY_WEATHER, SCENARIOS, SLOTS, type DailyTheme, type DailyWeather, type Scenario, type Slot } from './lore';
import type { Place } from './routing';
import type { RouteGraph } from './tables';

const ZONE = 'America/Los_Angeles';

/** Seattle's calendar date for `now`, as YYYY-MM-DD. */
export function seattleDate(now = new Date()): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** `date` (YYYY-MM-DD) moved by `days`. */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** "Sun, Nov 29" for a YYYY-MM-DD date. */
export function dateLabel(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(Date.UTC(y, m - 1, d)));
}

/** FNV-1a, 32-bit. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32: a small, fast, well-mixed 32-bit generator; [0, 1). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** An independent random stream named `name` off `seed`: same seed and name, same numbers. */
export function stream(seed: string, name: string): () => number {
  return mulberry32(hash(`${seed}/${name}`));
}

function weighted<T extends { weight?: number }>(list: readonly T[], random: () => number): T {
  let roll = random() * list.reduce((s, c) => s + (c.weight ?? 1), 0);
  return list.find((c) => (roll -= c.weight ?? 1) < 0) ?? list[list.length - 1];
}

/**
 * Which of `count` options `day` gets, dealt like a rota: each run of `count` days uses every
 * option once, in an order shuffled per run (stream `name`), and a run never opens with the
 * option the last one ended on, so no option comes up two days running.
 */
function rota(count: number, name: string, day: number): number {
  const order = (run: number) => {
    const out = Array.from({ length: count }, (_, i) => i);
    const random = stream(`seataxi-daily-${name}`, String(run));
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };
  const run = Math.floor(day / count);
  const now = order(run);
  if (count > 1 && now[0] === order(run - 1)[count - 1]) [now[0], now[1]] = [now[1], now[0]];
  return now[day - run * count];
}

export interface DailyShift {
  /** Seattle date, YYYY-MM-DD. */
  date: string;
  /** Leaderboard id. */
  board: string;
  seed: string;
  start: { label: string; place: Place; x: number; y: number; z: number; yaw: number };
  slot: Slot;
  weather: DailyWeather;
  theme: DailyTheme;
  /** Rider weight multiplier for the theme. */
  boost: (scenario: Scenario) => number;
  /** Fresh streams for one run of the shift (a retry calls these again to replay it). */
  dispatch: () => () => number;
  chatter: () => () => number;
}

/**
 * The daily shift for `date` on this map. Start places that the map lacks are skipped; the car
 * faces along the first street leaving the start node.
 */
export function dailyShift(date: string, places: readonly Place[], graph: RouteGraph): DailyShift {
  const seed = `seataxi-daily-${date}`;
  const byName = new Map(places.map((p) => [p.name, p]));
  const starts = DAILY_STARTS.flatMap((s) => {
    const place = byName.get(s.place);
    return place ? [{ ...s, place }] : [];
  });
  if (!starts.length) throw new Error('daily: no start place on this map');
  // Start place and slot each come round like a rota, so a fortnight visits the whole map.
  const [yy, mm, dd] = date.split('-').map(Number);
  const day = Math.round(Date.UTC(yy, mm - 1, dd) / 86_400_000);
  const chosen = starts[rota(starts.length, 'starts', day)];
  const { pos, first, next } = graph;
  const node = chosen.place.node;
  const x = pos[node * 3], y = pos[node * 3 + 1], z = pos[node * 3 + 2];
  // Face along the first hop out of the start node.
  const q = first[node] < first[node + 1] ? next[first[node]] * 3 : -1;
  const yaw = q >= 0 ? Math.atan2(pos[q] - x, pos[q + 2] - z) : 0;

  const slot = SLOTS[rota(SLOTS.length, 'slots', day)];
  const weather = weighted(DAILY_WEATHER, stream(seed, 'weather'));
  // Only themes that tilt someone who works the slot (or the ordinary day) can come up, and not
  // the theme yesterday would have drawn.
  const themeOn = (d: number, avoid: DailyTheme | null) => {
    const inSlot = new Set(SCENARIOS.filter((s) => s.slots.includes(SLOTS[rota(SLOTS.length, 'slots', d)].id)).map((s) => s.label));
    const themes = DAILY_THEMES.filter((t) => {
      const named = Object.keys(t.boost);
      return t !== avoid && (!named.length || named.some((label) => inSlot.has(label)));
    });
    return weighted(themes, stream(`seataxi-daily-${addDays(date, d - day)}`, 'theme'));
  };
  const theme = themeOn(day, themeOn(day - 1, null));

  return {
    date, board: `daily-${date}`, seed,
    start: { label: chosen.label, place: chosen.place, x, y, z, yaw },
    slot, weather, theme,
    boost: (scenario) => theme.boost[scenario.label] ?? 1,
    dispatch: () => stream(seed, 'dispatch'),
    chatter: () => stream(seed, 'chatter'),
  };
}

/* Leaderboard handle: 2-16 of letters, digits, space, _ - . after trimming. */

const HANDLE_KEY = 'seataxi.handle';
const HANDLE_CHARS = /^[A-Za-z0-9_\-. ]{2,16}$/;
/** A light client-side screen; the server filters properly. Matched on letters only, leet undone. */
const BLOCKED = ['fuck', 'shit', 'cunt', 'nigg', 'fag', 'bitch', 'whore', 'slut', 'rape', 'nazi', 'kike', 'retard', 'twat', 'wank'];
const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '9': 'g' };

/** The handle as it will be posted (trimmed, inner spaces collapsed), or why not. */
export function checkHandle(raw: string): { handle: string } | { error: string } {
  const handle = raw.trim().replace(/\s+/g, ' ');
  if (handle.length < 2) return { error: 'At least 2 characters.' };
  if (handle.length > 16) return { error: 'At most 16 characters.' };
  if (!HANDLE_CHARS.test(handle)) return { error: 'Letters, digits, spaces, _ - . only.' };
  const letters = handle.toLowerCase().replace(/[0-9]/g, (d) => LEET[d] ?? d).replace(/[^a-z]/g, '');
  if (BLOCKED.some((word) => letters.includes(word))) return { error: 'SeaTaxi HR has flagged that handle.' };
  return { handle };
}

export function loadHandle(): string | null {
  try {
    const saved = localStorage.getItem(HANDLE_KEY);
    const ok = saved ? checkHandle(saved) : null;
    return ok && 'handle' in ok ? ok.handle : null;
  } catch {
    return null;
  }
}

export function saveHandle(handle: string) {
  try { localStorage.setItem(HANDLE_KEY, handle); } catch { /* private mode: ask again next time */ }
}

/** The last Seattle date this device finished today's shift: until then, Go online plays the daily. */
const PLAYED_KEY = 'seataxi.dailyPlayed';

export function dailyPlayed(date: string): boolean {
  try { return localStorage.getItem(PLAYED_KEY) === date; } catch { return false; }
}

export function markDailyPlayed(date: string) {
  try { localStorage.setItem(PLAYED_KEY, date); } catch { /* private mode: the daily stays the default */ }
}

/* The leaderboard API (same origin; see the Worker). Scores are take-home in integer cents. */

export interface BoardEntry {
  rank: number;
  handle: string;
  /** Cents. */
  score: number;
  at: number;
  stats: { rides: number; earnings: number; clips: number; crashes: number; seconds: number };
}

export interface ScoreSubmission {
  board: string;
  handle: string;
  /** Take-home, integer cents. */
  score: number;
  stats: BoardEntry['stats'];
  seed: string;
  v: string;
  session: string;
}

/** Why a leaderboard call failed, worded for the player; `status` is the HTTP status (0 offline). */
export class BoardError extends Error {
  constructor(message: string, readonly status = 0) { super(message); }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { ...init, headers: { 'content-type': 'application/json', ...init?.headers } });
  } catch {
    throw new BoardError('Leaderboard offline.');
  }
  let body: unknown = null;
  try { body = await res.json(); } catch { /* the dev server answers HTML: no API here */ }
  if (!res.ok || body === null || typeof body !== 'object') {
    const error = body && typeof body === 'object' && 'error' in body ? String(body.error) : '';
    if (res.status === 429) throw new BoardError('Too many submissions. Dispatch says breathe.', 429);
    if (res.status === 400 && error) throw new BoardError(`Rejected: ${error}`, 400);
    throw new BoardError('Leaderboard offline.');
  }
  return body as T;
}

export async function fetchBoard(board: string, limit: number): Promise<BoardEntry[]> {
  const out = await call<{ entries?: BoardEntry[] }>(`/api/leaderboard?board=${encodeURIComponent(board)}&limit=${limit}`);
  return Array.isArray(out.entries) ? out.entries : [];
}

export async function postScore(submission: ScoreSubmission): Promise<{ rank: number; best: boolean }> {
  return call<{ rank: number; best: boolean }>('/api/scores', { method: 'POST', body: JSON.stringify(submission) });
}
