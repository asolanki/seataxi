/**
 * The owner's dashboard: GET /dash (dash.html) and GET /api/dash/<section>?days=<1..90>, where a
 * section is summary (the headline numbers), perf, quality, game or users. Each section runs its
 * queries against the Analytics Engine SQL API (ANALYTICS_TOKEN: Account Analytics Read) and D1, and
 * returns `{ section, days, dataset, queries: { [name]: { title, rows } | { title, error } } }`.
 *
 * Both need a session from the password gate (password.ts): GET /dash without one shows the login
 * form, which posts to POST /dash/login; POST /dash/logout ends the session. The API answers 401 without
 * one. With no DASH_PASSWORD secret everything stays closed.
 */
import page from './dash.html';
import { clientIp, error, json, targetFor, type Env, type Target } from './index';
import { CLEAR_SESSION, hasSession, loginPage, newSession, passwordMatches } from './password';
import { col } from './schema';

type Rows = Record<string, unknown>[];
type Result = { title: string; rows: Rows } | { title: string; error: string };
interface Query { title: string; run: (ctx: QueryContext) => Promise<Rows> }
interface QueryContext { env: Env; target: Target; days: number; since: number }

/** Runs one Analytics Engine SQL query; numeric columns come back as numbers. */
async function sql(env: Env, query: string): Promise<Rows> {
  if (!env.ANALYTICS_TOKEN) throw new Error('ANALYTICS_TOKEN secret is not set');
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.ACCOUNT_ID}/analytics_engine/sql`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.ANALYTICS_TOKEN}` },
    body: `${query} FORMAT JSON`,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Analytics Engine ${res.status}: ${text.slice(0, 300)}`);
  const body = JSON.parse(text) as { meta: { name: string; type: string }[]; data: Rows };
  const numeric = body.meta.filter((m) => /Int|Float|Decimal/.test(m.type)).map((m) => m.name);
  for (const row of body.data) for (const k of numeric) if (typeof row[k] === 'string') row[k] = Number(row[k]);
  return body.data;
}

// SQL building blocks. Analytics Engine samples at high volume: every count and quantile is
// weighted by _sample_interval so the numbers stay estimates of the real totals.
const N = 'sum(_sample_interval) AS n';
const SESSIONS = 'count(DISTINCT blob2) AS sessions';
const q = (p: number, column: string, as: string) => `round(quantileExactWeighted(${p})(${column}, _sample_interval), 1) AS ${as}`;
const DAY = "toStartOfInterval(timestamp, INTERVAL '1' DAY) AS day";
/** Rows of the given event types within the window. */
const of = (c: QueryContext, ...types: string[]) =>
  `FROM ${c.target.dataset} WHERE (${types.map((t) => `blob1 = '${t}'`).join(' OR ')}) AND timestamp > NOW() - INTERVAL '${c.days}' DAY`;
const ae = (title: string, build: (c: QueryContext) => string): Query => ({ title, run: (c) => sql(c.env, build(c)) });
const d1 = (title: string, query: string): Query => ({ title, run: async (c) => (await c.target.db.prepare(query).bind(c.since).all()).results });

const HOTSPOTS = ['crash', 'incident', 'stuck', 'reset', 'tow'];
/** Hotspots snap to a 50 m grid so nearby events count together. */
const GRID = 50;
/** Events counted in the headline numbers. */
const HEADLINE = ['session_start', 'shift_start', 'shift_end', 'ride', 'crash'];

const SECTIONS: Record<string, Record<string, Query>> = {
  summary: {
    totals: ae('Headline counts', (c) => `SELECT blob1 AS event, ${N}, ${SESSIONS} ${of(c, ...HEADLINE)} GROUP BY event`),
    daily: ae('Headline counts per day', (c) => `SELECT ${DAY}, blob1 AS event, ${N}, ${SESSIONS} ${of(c, ...HEADLINE)} GROUP BY day, event ORDER BY day`),
    fps: ae('Median fps', (c) => `SELECT ${N}, ${q(0.5, col('perf', 'fps'), 'fps_p50')} ${of(c, 'perf')}`),
    fpsDaily: ae('Median fps per day', (c) => `SELECT ${DAY}, ${N}, ${q(0.5, col('perf', 'fps'), 'fps_p50')} ${of(c, 'perf')} GROUP BY day ORDER BY day`),
    load: ae('Median load time', (c) => `SELECT ${N}, ${q(0.5, col('load', 'ms'), 'ms_p50')} ${of(c, 'load')}`),
    loadDaily: ae('Median load time per day', (c) => `SELECT ${DAY}, ${N}, ${q(0.5, col('load', 'ms'), 'ms_p50')} ${of(c, 'load')} GROUP BY day ORDER BY day`),
  },
  perf: {
    byTier: ae('Frame rate and CPU by tier and quality setting', (c) =>
      `SELECT blob4 AS tier, ${col('perf', 'quality')} AS quality, ${N}, ${SESSIONS}, ${q(0.1, col('perf', 'fps'), 'fps_p10')}, ${q(0.5, col('perf', 'fps'), 'fps_p50')}, ${q(0.9, col('perf', 'fps'), 'fps_p90')}, ${q(0.5, col('perf', 'cpu'), 'cpu_p50')}, ${q(0.95, col('perf', 'cpu'), 'cpu_p95')}, ${q(0.5, col('perf', 'calls'), 'calls_p50')} ${of(c, 'perf')} GROUP BY tier, quality ORDER BY n DESC LIMIT 20`),
    gpu: ae('GPU ms by tier (devices with timer queries)', (c) =>
      `SELECT blob4 AS tier, ${N}, ${q(0.5, col('perf', 'gpu'), 'gpu_p50')}, ${q(0.95, col('perf', 'gpu'), 'gpu_p95')} ${of(c, 'perf')} AND ${col('perf', 'gpu')} >= 0 GROUP BY tier ORDER BY n DESC`),
    byDevice: ae('By device (GPU renderer)', (c) =>
      `SELECT blob4 AS tier, ${col('perf', 'renderer')} AS renderer, ${N}, ${SESSIONS}, ${q(0.1, col('perf', 'fps'), 'fps_p10')}, ${q(0.5, col('perf', 'fps'), 'fps_p50')}, ${q(0.5, col('perf', 'cpu'), 'cpu_p50')}, ${q(0.5, col('perf', 'gpu'), 'gpu_p50')} ${of(c, 'perf')} GROUP BY tier, renderer ORDER BY n DESC LIMIT 25`),
    daily: ae('Median and 10th-percentile fps per day', (c) =>
      `SELECT ${DAY}, blob4 AS tier, ${N}, ${q(0.1, col('perf', 'fps'), 'fps_p10')}, ${q(0.5, col('perf', 'fps'), 'fps_p50')}, ${q(0.95, col('perf', 'cpu'), 'cpu_p95')} ${of(c, 'perf')} GROUP BY day, tier ORDER BY day`),
  },
  quality: {
    hotspots: ae(`Crash, near-miss, stuck, reset and tow hotspots (${GRID} m grid, game meters)`, (c) =>
      `SELECT blob1 AS event, blob6 AS hood, round(double2 / ${GRID}) * ${GRID} AS x, round(double3 / ${GRID}) * ${GRID} AS z, ${N}, ${SESSIONS} ${of(c, ...HOTSPOTS)} GROUP BY event, hood, x, z ORDER BY n DESC LIMIT 40`),
    daily: ae('Hotspot events per day', (c) => `SELECT ${DAY}, blob1 AS event, ${N} ${of(c, ...HOTSPOTS)} GROUP BY day, event ORDER BY day`),
    errors: ae('Errors', (c) =>
      `SELECT ${col('error', 'message')} AS message, ${col('error', 'where')} AS source, ${N}, ${SESSIONS}, argMax(blob3, timestamp) AS latest_build ${of(c, 'error')} GROUP BY message, source ORDER BY n DESC LIMIT 30`),
  },
  game: {
    daily: ae('Shifts, rides, fare skips and challenge runs per day', (c) =>
      `SELECT ${DAY}, blob1 AS event, ${N} ${of(c, 'shift_start', 'shift_end', 'ride', 'fare_skip', 'challenge')} GROUP BY day, event ORDER BY day`),
    shifts: ae('Finished shifts by kind', (c) =>
      `SELECT ${col('shift_end', 'daily')} AS daily, ${N}, ${q(0.1, col('shift_end', 'earnings'), 'earnings_p10')}, ${q(0.5, col('shift_end', 'earnings'), 'earnings_p50')}, ${q(0.9, col('shift_end', 'earnings'), 'earnings_p90')}, ${q(0.5, col('shift_end', 'rides'), 'rides_p50')}, ${q(0.5, col('shift_end', 'clips'), 'clips_p50')}, ${q(0.5, col('shift_end', 'crashes'), 'crashes_p50')}, ${q(0.5, col('shift_end', 'seconds'), 'seconds_p50')} ${of(c, 'shift_end')} GROUP BY daily`),
    slots: ae('Shifts started by slot', (c) => `SELECT ${col('shift_start', 'slot')} AS slot, ${N} ${of(c, 'shift_start')} GROUP BY slot ORDER BY n DESC`),
    rides: ae('Rides', (c) =>
      `SELECT ${N}, ${q(0.5, col('ride', 'km'), 'km_p50')}, ${q(0.9, col('ride', 'km'), 'km_p90')}, ${q(0.5, col('ride', 'seconds'), 'seconds_p50')}, round(avg(${col('ride', 'fare')}), 2) AS fare_avg, round(avg(${col('ride', 'tip')}), 2) AS tip_avg, round(avg(${col('ride', 'stars')}), 2) AS stars_avg ${of(c, 'ride')}`),
    rideLengths: ae('Ride lengths (km, floored)', (c) => `SELECT floor(${col('ride', 'km')}) AS km, ${N} ${of(c, 'ride')} GROUP BY km ORDER BY km`),
    skips: ae('Fare skips (riders who gave up waiting) by pickup', (c) =>
      `SELECT ${col('fare_skip', 'place')} AS place, ${N} ${of(c, 'fare_skip')} GROUP BY place ORDER BY n DESC LIMIT 15`),
    challenges: ae('Challenge runs by medal', (c) =>
      `SELECT ${col('challenge', 'id')} AS challenge, ${col('challenge', 'medal')} AS medal, ${N}, ${q(0.5, col('challenge', 'seconds'), 'seconds_p50')}, min(${col('challenge', 'seconds')}) AS best ${of(c, 'challenge')} GROUP BY challenge, medal ORDER BY challenge, n DESC`),
    submissions: d1('Leaderboard submissions per day (D1)',
      "SELECT date(at / 1000, 'unixepoch') AS day, count(*) AS submissions, sum(best) AS new_bests, count(DISTINCT handle) AS handles FROM submissions WHERE at > ?1 GROUP BY day ORDER BY day"),
    boards: d1('Busiest boards (D1)',
      'SELECT board, count(*) AS players, max(score) AS top_score, min(score) AS low_score FROM scores WHERE at > ?1 GROUP BY board ORDER BY players DESC LIMIT 10'),
  },
  users: {
    daily: ae('Sessions per day', (c) => `SELECT ${DAY}, blob4 AS tier, ${N} ${of(c, 'session_start')} GROUP BY day, tier ORDER BY day`),
    tiers: ae('Phone vs desktop', (c) => `SELECT blob4 AS tier, ${N} ${of(c, 'session_start')} GROUP BY tier ORDER BY n DESC`),
    countries: ae('Countries', (c) => `SELECT blob5 AS country, ${N} ${of(c, 'session_start')} GROUP BY country ORDER BY n DESC LIMIT 20`),
    load: ae('Load time to first frame', (c) =>
      `SELECT blob4 AS tier, ${N}, ${q(0.5, col('load', 'ms'), 'ms_p50')}, ${q(0.9, col('load', 'ms'), 'ms_p90')}, ${q(0.5, col('load', 'mb'), 'mb_p50')} ${of(c, 'load')} GROUP BY tier`),
    screens: ae('Viewports', (c) =>
      `SELECT blob4 AS tier, ${col('session_start', 'w')} AS w, ${col('session_start', 'h')} AS h, ${col('session_start', 'dpr')} AS dpr, ${N} ${of(c, 'session_start')} GROUP BY tier, w, h, dpr ORDER BY n DESC LIMIT 15`),
    referrers: ae('Referrers', (c) => `SELECT ${col('session_start', 'ref')} AS referrer, ${N} ${of(c, 'session_start')} GROUP BY referrer ORDER BY n DESC LIMIT 15`),
    privacy: ae('Do Not Track (on: no user agent or referrer is recorded)', (c) =>
      `SELECT ${col('session_start', 'dnt')} AS dnt, ${N} ${of(c, 'session_start')} GROUP BY dnt`),
    builds: ae('Builds in use', (c) => `SELECT blob3 AS build, ${N}, min(timestamp) AS first_seen ${of(c, 'session_start')} GROUP BY build ORDER BY first_seen DESC LIMIT 10`),
  },
};

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-robots-tag': 'noindex',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
};

const html = (body: string, status = 200) => new Response(body, { status, headers: PAGE_HEADERS });
const toDash = (headers: Record<string, string> = {}) =>
  new Response(null, { status: 303, headers: { location: '/dash', 'cache-control': 'no-store', ...headers } });

/** POST /dash/login. Attempts count against SCORE_LIMITER per IP, under their own key. */
async function login(request: Request, env: Env, secret: string): Promise<Response> {
  if (!(await env.SCORE_LIMITER.limit({ key: `dash-login:${clientIp(request)}` })).success) {
    return html(loginPage('Too many attempts. Try again in a minute.'), 429);
  }
  const body = await request.text();
  const given = (body.length <= 4096 && new URLSearchParams(body).get('password')) || '';
  if (!(await passwordMatches(given, secret))) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    return html(loginPage('Wrong password.'), 401);
  }
  return toDash({ 'set-cookie': await newSession(secret) });
}

export async function handleDash(request: Request, env: Env, url: URL): Promise<Response> {
  // Sessions live on the canonical hostname; the alias forwards there before anything else.
  const canonical = env.PROD_HOSTS.split(',')[0].trim();
  const prodHosts = env.PROD_HOSTS.split(',').map((h) => h.trim());
  if (prodHosts.includes(url.hostname) && url.hostname !== canonical) {
    return Response.redirect(`https://${canonical}${url.pathname}${url.search}`, 302);
  }
  const secret = env.DASH_PASSWORD;
  if (!secret) return error(403, 'Dashboard: the DASH_PASSWORD secret is not set');
  const path = url.pathname;
  if (path === '/dash/login') return request.method === 'POST' ? await login(request, env, secret) : toDash();
  if (path === '/dash/logout') return request.method === 'POST' ? toDash({ 'set-cookie': CLEAR_SESSION }) : error(405, 'POST only');
  if (request.method !== 'GET') return error(405, 'GET only');

  const isPage = path === '/dash' || path === '/dash/';
  if (!(await hasSession(request, secret))) return isPage ? html(loginPage()) : error(401, 'Not signed in: open /dash');
  if (isPage) return html(page);
  const name = url.pathname.slice('/api/dash/'.length);
  const section = Object.hasOwn(SECTIONS, name) ? SECTIONS[name] : null;
  if (!section) return error(404, 'Sections: summary, perf, quality, game, users');
  const days = Math.min(90, Math.max(1, Math.floor(Number(url.searchParams.get('days') ?? 7)) || 7));
  const target = targetFor(url, env);
  const context: QueryContext = { env, target, days, since: Date.now() - days * 86_400_000 };
  const entries = await Promise.all(Object.entries(section).map(async ([key, query]): Promise<[string, Result]> => {
    try {
      return [key, { title: query.title, rows: await query.run(context) }];
    } catch (e) {
      return [key, { title: query.title, error: e instanceof Error ? e.message : String(e) }];
    }
  }));
  return json({ section: name, days, dataset: target.dataset, queries: Object.fromEntries(entries) });
}
