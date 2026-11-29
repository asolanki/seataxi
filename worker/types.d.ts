/**
 * The slice of the Workers runtime API this Worker uses, typed by hand so the Worker stays
 * dependency-free (no @cloudflare/workers-types). Fetch, Request, Response, URL and crypto.subtle come
 * from the DOM lib.
 */

interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: { changes: number; last_row_id: number; duration: number };
}

interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}

interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<D1Result[]>;
}

interface AnalyticsEngineDataPoint {
  indexes?: string[];
  blobs?: (string | null)[];
  doubles?: number[];
}

interface AnalyticsEngineDataset {
  writeDataPoint(point: AnalyticsEngineDataPoint): void;
}

/** Workers Rate Limiting binding (`ratelimits` in wrangler.jsonc). */
interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** request.cf: Cloudflare's per-request metadata (absent in some local runs). */
interface IncomingRequestCf {
  country?: string;
}

declare module '*.html' {
  const text: string;
  export default text;
}
