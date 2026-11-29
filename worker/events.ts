/** POST /api/events: a batch of client telemetry, one Analytics Engine data point per event (schema.ts). */
import { clientIp, error, finite, isRecord, readJson, targetFor, type Env } from './index';
import { EVENTS, type EventType } from './schema';

const MAX_EVENTS = 50;
const MAX_BYTES = 16 * 1024;
const MAX_STRING = 200;

interface Batch {
  session: string;
  v: string;
  device: { tier: 'desktop' | 'phone'; w: number; h: number; dpr: number; ua?: string };
  events: { t: string; at: number; [field: string]: unknown }[];
}

export const SESSION_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const VERSION_RE = /^[\w.+-]{1,40}$/;

/** The batch, or a reason it was refused. */
export function parseBatch(body: unknown): Batch | string {
  if (!isRecord(body)) return 'body must be a JSON object';
  const { session, v, device, events } = body;
  if (typeof session !== 'string' || !SESSION_RE.test(session)) return 'bad session';
  if (typeof v !== 'string' || !VERSION_RE.test(v)) return 'bad v';
  if (!isRecord(device) || (device.tier !== 'desktop' && device.tier !== 'phone')) return 'bad device.tier';
  if (!finite(device.w) || !finite(device.h) || !finite(device.dpr)) return 'bad device size';
  if (device.ua !== undefined && typeof device.ua !== 'string') return 'bad device.ua';
  if (!Array.isArray(events) || events.length === 0) return 'events must be a non-empty array';
  if (events.length > MAX_EVENTS) return `at most ${MAX_EVENTS} events per batch`;
  for (const e of events) if (!isRecord(e) || typeof e.t !== 'string' || !finite(e.at) || e.at < 0) return 'each event needs t and at';
  return body as unknown as Batch;
}

const str = (x: unknown) => (typeof x === 'string' ? x.slice(0, MAX_STRING) : typeof x === 'number' || typeof x === 'boolean' ? String(x) : '');
const num = (x: unknown) => (finite(x) ? x : typeof x === 'boolean' ? Number(x) : -1);

export async function handleEvents(request: Request, env: Env, url: URL): Promise<Response> {
  const ip = clientIp(request);
  if (!(await env.EVENT_LIMITER.limit({ key: ip })).success) return error(429, 'Too many requests');
  const body = await readJson(request, MAX_BYTES);
  if (body === null) return error(400, `body must be JSON under ${MAX_BYTES} bytes`);
  const batch = parseBatch(body);
  if (typeof batch === 'string') return error(400, batch);

  const { events: dataset } = targetFor(url, env);
  const country = (request as Request & { cf?: IncomingRequestCf }).cf?.country ?? '';
  const { device } = batch;
  let written = 0;
  for (const e of batch.events) {
    if (!Object.hasOwn(EVENTS, e.t)) continue; // unknown types are dropped, not fatal
    const t = e.t as EventType;
    const spec = EVENTS[t];
    // The device travels in the envelope; session_start records it once per session.
    const fields: Record<string, unknown> = t === 'session_start' ? { ua: device.ua, w: device.w, h: device.h, dpr: device.dpr, ...e } : e;
    dataset.writeDataPoint({
      indexes: [t],
      blobs: [t, batch.session, batch.v, device.tier, country, ...spec.blobs.map((f) => str(fields[f]))],
      doubles: [e.at, ...spec.doubles.map((f) => num(fields[f]))],
    });
    written++;
  }
  return new Response(null, { status: 204, headers: { 'x-events-written': String(written) } });
}
