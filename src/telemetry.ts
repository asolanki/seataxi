/**
 * Anonymous gameplay telemetry for the owner's dashboard (worker/: POST /api/events, stored in
 * Workers Analytics Engine; field layout in worker/schema.ts). No cookies or storage: the session id
 * is random per page load. Events are batched and sent every 15 s and when the page is hidden.
 * Nothing here identifies a person (no ids beyond the per-load session, no cookies), so gameplay
 * events are sent with Do Not Track on too; DNT drops the user agent and the referrer.
 *
 * Also loads the Cloudflare Web Analytics beacon (cookieless page views) on the production hosts
 * when the build has a token (VITE_CF_BEACON_TOKEN; scripts/setup-analytics.sh).
 *
 * Off in `vite dev` (no Worker there) and outside the browser (headless scripts import game modules).
 */
import type { EventType } from '../worker/schema';

export type Fields = Record<string, string | number | boolean | null | undefined>;

const FLUSH_MS = 15_000;
const MAX_BATCH = 50;
/** The Worker refuses bodies over 16 KB; stay under it with room for the envelope. */
const MAX_BYTES = 15_000;
const MAX_QUEUE = 500;
const MAX_ERRORS = 20;
const PROD_HOSTS = ['seataxi.adarshsolanki.com', 'seataxi.advrsh.com'];

interface QueuedEvent { t: string; at: number; [field: string]: string | number | boolean }

let state: {
  session: string;
  dnt: boolean;
  device: { tier: 'desktop' | 'phone'; w: number; h: number; dpr: number; ua?: string };
  queue: QueuedEvent[];
  errors: Set<string>;
} | null = null;
const enabled = typeof window !== 'undefined' && !import.meta.env.DEV;

function init() {
  const dnt = navigator.doNotTrack === '1';
  state = {
    session: crypto.randomUUID().replace(/-/g, ''),
    dnt,
    device: {
      tier: matchMedia('(pointer: coarse)').matches ? 'phone' : 'desktop',
      w: innerWidth, h: innerHeight, dpr: devicePixelRatio,
      ua: dnt ? undefined : navigator.userAgent.slice(0, 200),
    },
    queue: [],
    errors: new Set(),
  };
  setInterval(() => flush(false), FLUSH_MS);
  addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(true); });
  addEventListener('pagehide', () => flush(true));
  addEventListener('error', (e) => trackError(e.message || String(e.error), e.filename ? `${e.filename.split('/').pop()}:${e.lineno}:${e.colno}` : 'window'));
  addEventListener('unhandledrejection', (e) => trackError(e.reason instanceof Error ? e.reason.message : String(e.reason), 'promise'));
  const token = import.meta.env.VITE_CF_BEACON_TOKEN as string | undefined;
  if (token && PROD_HOSTS.includes(location.hostname)) {
    const beacon = document.createElement('script');
    beacon.defer = true;
    beacon.src = 'https://static.cloudflareinsights.com/beacon.min.js';
    beacon.dataset.cfBeacon = JSON.stringify({ token });
    document.head.append(beacon);
  }
  track('session_start', {
    ref: !dnt && document.referrer ? new URL(document.referrer).hostname : '',
    dnt: dnt ? 1 : 0,
  });
}

/** Records an event; `at` is ms since the page loaded. The Worker drops types its table lacks, so `t` is typed against it. */
export function track(t: EventType, fields: Fields = {}) {
  const s = state;
  if (!s) return;
  if (s.queue.length >= MAX_QUEUE) return;
  const event: QueuedEvent = { t, at: Math.round(performance.now()) };
  for (const [k, v] of Object.entries(fields)) {
    if (v === null || v === undefined) continue;
    event[k] = typeof v === 'number' ? Math.round(v * 1000) / 1000 : typeof v === 'string' ? v.slice(0, 200) : v;
  }
  s.queue.push(event);
}

/** An error, once per distinct message and at most MAX_ERRORS per session. */
function trackError(message: string, where: string) {
  if (!state) return;
  const key = `${message}@${where}`;
  if (state.errors.has(key) || state.errors.size >= MAX_ERRORS) return;
  state.errors.add(key);
  track('error', { message, where });
}

/** Sends the queue in batches the Worker accepts; `leaving` uses sendBeacon, which survives unload. */
function flush(leaving: boolean) {
  const s = state;
  if (!s || !s.queue.length) return;
  const v = (import.meta.env.VITE_BUILD_SHA as string | undefined)?.slice(0, 12) || 'local';
  while (s.queue.length) {
    let n = Math.min(MAX_BATCH, s.queue.length);
    let body = '';
    for (;;) {
      body = JSON.stringify({ session: s.session, v, device: s.device, events: s.queue.slice(0, n) });
      if (body.length <= MAX_BYTES || n === 1) break;
      n = Math.ceil(n / 2);
    }
    s.queue.splice(0, n);
    if (leaving && navigator.sendBeacon(new URL('/api/events', location.href), new Blob([body], { type: 'text/plain' }))) continue;
    void fetch('/api/events', { method: 'POST', body, keepalive: true, headers: { 'content-type': 'text/plain' } }).catch(() => {});
  }
}

// Started on import, so errors during loading are caught and session_start comes first.
if (enabled) init();
