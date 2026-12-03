/**
 * What a leaderboard submission must look like (scores.ts files it). Pure, like validate.ts, so
 * scripts/daily-check.ts can run a game-built submission through it under Node.
 *
 * Boards: `daily-YYYY-MM-DD` (Seattle's date; score = shift take-home in cents, higher first) and
 * `challenge-<id>` (score = run time in ms, lower first).
 */
import { isProfane } from './profanity';
import { finite, isRecord, SESSION_RE, VERSION_RE } from './validate';

const DAILY_RE = /^daily-(\d{4}-\d{2}-\d{2})$/;
const CHALLENGE_RE = /^challenge-[A-Za-z0-9]{1,24}$/;
const HANDLE_RE = /^[A-Za-z0-9_\-. ]{2,16}$/;

/** Plausibility bounds: a shift is 180 s plus a time bonus per ride; a challenge run is minutes. */
const DAILY = { minScore: -100_000, centsPerSecond: 300, slackCents: 30_000, minSeconds: 30, maxSeconds: 3600 };
const CHALLENGE = { minMs: 20_000, maxMs: 3_600_000 };
const STAT_MAX = { rides: 200, clips: 5000, crashes: 1000 };

export interface Stats { rides: number; earnings: number; clips: number; crashes: number; seconds: number }

/** Seattle's calendar date, YYYY-MM-DD, `offsetDays` from now. */
export function seattleDate(offsetDays = 0, now = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(now + offsetDays * 86_400_000);
}

/** True when higher scores rank first. */
export const higherFirst = (board: string) => board.startsWith('daily-');
export const validBoard = (board: unknown): board is string => typeof board === 'string' && (DAILY_RE.test(board) || CHALLENGE_RE.test(board));

export interface Submission { board: string; handle: string; score: number; stats: Stats; seed: string; v: string; session: string }

/** The submission, or why it was refused. */
export function parseSubmission(body: unknown, now = Date.now()): Submission | string {
  if (!isRecord(body)) return 'body must be a JSON object';
  const { board, score, stats, seed, v, session } = body;
  if (!validBoard(board)) return 'unknown board';
  const daily = DAILY_RE.exec(board)?.[1];
  // Today's board, plus yesterday's for a shift that ends after midnight and tomorrow's for a fast clock.
  if (daily && ![-1, 0, 1].some((d) => seattleDate(d, now) === daily)) return 'that daily board is closed';
  if (typeof body.handle !== 'string') return 'handle required';
  const handle = body.handle.trim().replace(/\s+/g, ' ');
  if (!HANDLE_RE.test(handle)) return 'handle must be 2-16 letters, digits, spaces, _ - or .';
  if (isProfane(handle)) return 'handle not allowed';
  if (typeof session !== 'string' || !SESSION_RE.test(session)) return 'bad session';
  if (typeof v !== 'string' || !VERSION_RE.test(v)) return 'bad v';
  if (typeof seed !== 'string' || seed.length > 64) return 'bad seed';
  // The game seeds a day's shift with `seataxi-daily-<date>` (src/daily.ts dailyShift); scripts/daily-check.ts
  // runs a game-built submission through this function so the two can't drift apart again.
  if (daily && seed !== `seataxi-daily-${daily}`) return 'seed does not match the board';
  if (!Number.isSafeInteger(score)) return 'score must be an integer';
  if (!isRecord(stats)) return 'stats required';
  const { rides, earnings, clips, crashes, seconds } = stats;
  for (const [k, max] of Object.entries(STAT_MAX)) {
    const n = stats[k];
    if (!Number.isInteger(n) || (n as number) < 0 || (n as number) > max) return `stats.${k} out of range`;
  }
  if (!finite(earnings) || Math.abs(earnings) > 100_000) return 'stats.earnings out of range';
  if (!finite(seconds) || seconds < 0 || seconds > 3600) return 'stats.seconds out of range';
  const n = score as number;
  if (daily) {
    if (seconds < DAILY.minSeconds) return 'shift too short';
    if (n < DAILY.minScore || n > DAILY.centsPerSecond * seconds + DAILY.slackCents) return 'score is not plausible for that shift';
  } else if (n < CHALLENGE.minMs || n > CHALLENGE.maxMs) return 'run time is not plausible';
  return {
    board, handle, score: n, seed, v, session,
    stats: { rides: rides as number, earnings: Math.round(earnings * 100) / 100, clips: clips as number, crashes: crashes as number, seconds: Math.round(seconds) },
  };
}
