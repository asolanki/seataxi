/**
 * Leaderboards in D1 (migrations/0001_scores.sql).
 *
 *   POST /api/scores       { board, handle, score, stats, seed, v, session } -> { rank, best }
 *   GET  /api/leaderboard  ?board=<id>&limit=<1..100> -> { board, entries: { rank, handle, score, at, stats }[] }
 *
 * Boards and the submission rules live in submission.ts. One best per (board, handle).
 */
import { clientIp, error, json, readJson, targetFor, type Env } from './index';
import { higherFirst, parseSubmission, validBoard, type Stats } from './submission';

/** Accepted submissions per IP or session per hour, on top of the per-minute SCORE_LIMITER. */
const HOURLY_CAP = 30;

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
