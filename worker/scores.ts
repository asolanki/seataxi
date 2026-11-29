/**
 * Leaderboards in D1 (migrations/0001_scores.sql).
 *
 *   POST /api/scores       { board, handle, score, stats, seed, v, session } -> { rank, best }
 *   GET  /api/leaderboard  ?board=<id>&limit=<1..100> -> { board, entries: { rank, handle, score, at, stats }[] }
 *
 * Boards: `daily-YYYY-MM-DD` (Seattle's date; score = shift take-home in cents, higher first) and
 * `challenge-<id>` (score = run time in ms, lower first). One best per (board, handle).
 */
import { SESSION_RE, VERSION_RE } from './events';
import { clientIp, error, finite, isRecord, json, readJson, targetFor, type Env } from './index';
import { isProfane } from './profanity';

const DAILY_RE = /^daily-(\d{4}-\d{2}-\d{2})$/;
const CHALLENGE_RE = /^challenge-[A-Za-z0-9]{1,24}$/;
const HANDLE_RE = /^[A-Za-z0-9_\-. ]{2,16}$/;
/** Accepted submissions per IP or session per hour, on top of the per-minute SCORE_LIMITER. */
const HOURLY_CAP = 30;

/** Plausibility bounds: a shift is 180 s plus a time bonus per ride; a challenge run is minutes. */
const DAILY = { minScore: -100_000, centsPerSecond: 300, slackCents: 30_000, minSeconds: 30, maxSeconds: 3600 };
const CHALLENGE = { minMs: 20_000, maxMs: 3_600_000 };
const STAT_MAX = { rides: 200, clips: 5000, crashes: 1000 };

interface Stats { rides: number; earnings: number; clips: number; crashes: number; seconds: number }

/** Seattle's calendar date, YYYY-MM-DD, `offsetDays` from now. */
export function seattleDate(offsetDays = 0, now = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(now + offsetDays * 86_400_000);
}

/** True when higher scores rank first. */
const higherFirst = (board: string) => board.startsWith('daily-');
const validBoard = (board: unknown): board is string => typeof board === 'string' && (DAILY_RE.test(board) || CHALLENGE_RE.test(board));

interface Submission { board: string; handle: string; score: number; stats: Stats; seed: string; v: string; session: string }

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
  if (daily && seed !== board) return 'seed does not match the board';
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

/** A salted hash prefix: enough to rate-limit an address without storing it. */
async function hashIp(ip: string, now: number): Promise<string> {
  const day = new Date(now).toISOString().slice(0, 10);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`seataxi|${day}|${ip}`));
  return [...new Uint8Array(digest, 0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function handleScores(request: Request, env: Env, url: URL): Promise<Response> {
  const ip = clientIp(request);
  if (!(await env.SCORE_LIMITER.limit({ key: ip })).success) return error(429, 'Too many submissions; try again in a minute');
  const body = await readJson(request, 4096);
  if (body === null) return error(400, 'body must be JSON under 4 KB');
  const now = Date.now();
  const sub = parseSubmission(body, now);
  if (typeof sub === 'string') return error(400, sub);

  const { db } = targetFor(url, env);
  const ipHash = await hashIp(ip, now);
  const recent = await db.prepare('SELECT count(*) AS n FROM submissions WHERE at > ?1 AND (ip = ?2 OR session = ?3)')
    .bind(now - 3_600_000, ipHash, sub.session).first<{ n: number }>();
  if ((recent?.n ?? 0) >= HOURLY_CAP) return error(429, 'Too many submissions this hour');

  const better = higherFirst(sub.board) ? '>' : '<';
  const key = sub.handle.toLowerCase();
  const upsert = await db.prepare(
    `INSERT INTO scores (board, handle_key, handle, score, stats, seed, v, session, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
     ON CONFLICT (board, handle_key) DO UPDATE SET handle = excluded.handle, score = excluded.score, stats = excluded.stats,
       seed = excluded.seed, v = excluded.v, session = excluded.session, at = excluded.at
     WHERE excluded.score ${better} scores.score`,
  ).bind(sub.board, key, sub.handle, sub.score, JSON.stringify(sub.stats), sub.seed, sub.v, sub.session, now).run();
  const best = upsert.meta.changes > 0;
  const [, ranked] = await db.batch([
    db.prepare('INSERT INTO submissions (board, handle, score, best, session, ip, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)')
      .bind(sub.board, sub.handle, sub.score, best ? 1 : 0, sub.session, ipHash, now),
    // Where this score places: behind every better score and every equal one set earlier.
    db.prepare(`SELECT count(*) AS ahead FROM scores WHERE board = ?1 AND handle_key != ?2 AND (score ${better} ?3 OR (score = ?3 AND at < ?4))`)
      .bind(sub.board, key, sub.score, now),
  ]);
  const ahead = (ranked.results[0] as { ahead: number } | undefined)?.ahead ?? 0;
  return json({ rank: ahead + 1, best });
}

export async function handleLeaderboard(request: Request, env: Env, url: URL): Promise<Response> {
  if (!(await env.READ_LIMITER.limit({ key: clientIp(request) })).success) return error(429, 'Too many requests');
  const board = url.searchParams.get('board');
  if (!validBoard(board)) return error(400, 'unknown board');
  const limit = Math.min(100, Math.max(1, Math.floor(Number(url.searchParams.get('limit') ?? 20)) || 20));
  const order = higherFirst(board) ? 'DESC' : 'ASC';
  const { db } = targetFor(url, env);
  const rows = await db.prepare(`SELECT handle, score, at, stats FROM scores WHERE board = ?1 ORDER BY score ${order}, at ASC LIMIT ?2`)
    .bind(board, limit).all<{ handle: string; score: number; at: number; stats: string }>();
  const entries = rows.results.map((r, i) => ({ rank: i + 1, handle: r.handle, score: r.score, at: r.at, stats: JSON.parse(r.stats) as Stats }));
  return json({ board, entries });
}
