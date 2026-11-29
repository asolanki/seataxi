/**
 * The SeaTaxi Worker. Static assets (dist/) are served by Cloudflare without running this script;
 * only /api/* and /dash* reach it (`assets.run_worker_first` in wrangler.jsonc):
 *
 *   POST /api/events       client telemetry batches -> Analytics Engine (events.ts)
 *   POST /api/scores       leaderboard submissions -> D1 (scores.ts)
 *   GET  /api/leaderboard  a board's top entries from D1 (scores.ts)
 *   GET  /dash, /api/dash/* the owner's dashboard, behind Cloudflare Access (dash.ts)
 *
 * Production data is written only from the production hostnames (PROD_HOSTS). Everywhere else
 * (PR preview URLs, version URLs, wrangler dev) uses the preview D1 database and dataset.
 */
import { handleDash } from './dash';
import { handleEvents } from './events';
import { handleLeaderboard, handleScores } from './scores';

export interface Env {
  DB: D1Database;
  DB_PREVIEW: D1Database;
  EVENTS: AnalyticsEngineDataset;
  EVENTS_PREVIEW: AnalyticsEngineDataset;
  EVENT_LIMITER: RateLimit;
  SCORE_LIMITER: RateLimit;
  READ_LIMITER: RateLimit;
  /** Comma-separated hostnames that read and write production data. */
  PROD_HOSTS: string;
  /** The account that owns the Analytics Engine dataset (for the SQL API). */
  ACCOUNT_ID: string;
  /** The only identity the dashboard accepts, besides Access's own policy. */
  OWNER_EMAIL: string;
  /** Secrets (scripts/setup-analytics.sh): Zero Trust team domain, the Access app's AUD tag, an Account Analytics Read token. */
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ANALYTICS_TOKEN?: string;
  /** Local development only (.dev.vars): skip the Access check on localhost. */
  DASH_DEV_BYPASS?: string;
}

/** The bindings a request may write to: production only from a production hostname. */
export interface Target {
  prod: boolean;
  db: D1Database;
  events: AnalyticsEngineDataset;
  /** The Analytics Engine dataset behind `events`, as the SQL API names it (wrangler.jsonc). */
  dataset: string;
}

export function targetFor(url: URL, env: Env): Target {
  const prod = env.PROD_HOSTS.split(',').map((h) => h.trim()).includes(url.hostname);
  return prod
    ? { prod, db: env.DB, events: env.EVENTS, dataset: 'seataxi_events' }
    : { prod, db: env.DB_PREVIEW, events: env.EVENTS_PREVIEW, dataset: 'seataxi_events_preview' };
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

/** The one object guard for request bodies: the fields stay `unknown` until each is checked. */
export const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
export const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

export const error = (status: number, message: string) => json({ error: message }, status);

/** The client's IP (Cloudflare sets this header; wrangler dev sets it to the loopback address). */
export const clientIp = (request: Request) => request.headers.get('cf-connecting-ip') ?? 'unknown';

/** Reads a JSON body of at most `limit` bytes; null if it's too big or not JSON. */
export async function readJson(request: Request, limit: number): Promise<unknown> {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > limit) return null;
  const text = await request.text();
  if (new TextEncoder().encode(text).length > limit) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    try {
      if (path === '/api/events') return method === 'POST' ? await handleEvents(request, env, url) : error(405, 'POST only');
      if (path === '/api/scores') return method === 'POST' ? await handleScores(request, env, url) : error(405, 'POST only');
      if (path === '/api/leaderboard') return method === 'GET' ? await handleLeaderboard(request, env, url) : error(405, 'GET only');
      if (path === '/dash' || path.startsWith('/dash/') || path.startsWith('/api/dash/')) return await handleDash(request, env, url);
      return error(404, 'Not found');
    } catch (e) {
      console.error(path, e);
      return error(500, 'Internal error');
    }
  },
};
