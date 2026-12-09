/**
 * How each client event lands in Analytics Engine (dataset `seataxi_events`). One data point per event:
 *
 *   index1   event type
 *   blob1-5  t, session, v (build), tier (desktop|phone), country (from Cloudflare, '' when unknown)
 *   blob6+   the event's string fields, in the order listed below
 *   double1  at (ms since the session started)
 *   double2+ the event's number fields, in the order listed below (missing numbers are written as -1)
 *
 * Analytics Engine columns are positional, so this table is the one place that maps names to
 * columns: the ingest (events.ts) writes through it and the dashboard (dash.ts) reads through it.
 * Append new fields at the end of a list; never reorder, or old rows change meaning.
 */
export const EVENTS = {
  session_start: { blobs: ['ua', 'ref'], doubles: ['w', 'h', 'dpr', 'dnt'] },
  load: { blobs: [], doubles: ['ms', 'mb'] },
  perf: { blobs: ['quality', 'renderer'], doubles: ['fps', 'cpu', 'gpu', 'calls', 'scale'] },
  shift_start: { blobs: ['slot', 'place'], doubles: ['daily'] },
  ride: { blobs: ['from', 'to'], doubles: ['km', 'seconds', 'fare', 'tip', 'stars'] },
  fare_skip: { blobs: ['place'], doubles: ['waited'] },
  // Hotspot events share x, z as their first two numbers and the neighborhood as a blob.
  crash: { blobs: ['hood'], doubles: ['x', 'z', 'mph', 'impact'] },
  incident: { blobs: ['hood', 'label'], doubles: ['x', 'z', 'mph'] },
  stuck: { blobs: ['hood'], doubles: ['x', 'z', 'mph'] },
  reset: { blobs: ['hood'], doubles: ['x', 'z', 'mph'] },
  tow: { blobs: ['hood', 'water'], doubles: ['x', 'z', 'mph'] },
  shift_end: { blobs: ['slot'], doubles: ['earnings', 'rides', 'clips', 'crashes', 'seconds', 'daily'] },
  error: { blobs: ['message', 'where'], doubles: [] },
  challenge: { blobs: ['id', 'medal'], doubles: ['seconds'] },
  start: { blobs: ['start', 'mode'], doubles: ['wait'] },
} as const satisfies Record<string, { blobs: readonly string[]; doubles: readonly string[] }>;

export type EventType = keyof typeof EVENTS;

/** Blob columns before the per-event ones. */
export const FIXED_BLOBS = 5;
/** Double columns before the per-event ones (double1 is `at`). */
export const FIXED_DOUBLES = 1;

/** The column holding `field` of event `t`, e.g. col('perf', 'fps') === 'double2'. */
export function col<T extends EventType>(t: T, field: (typeof EVENTS)[T]['blobs'][number] | (typeof EVENTS)[T]['doubles'][number]): string {
  const spec = EVENTS[t];
  const b = (spec.blobs as readonly string[]).indexOf(field);
  if (b >= 0) return `blob${FIXED_BLOBS + b + 1}`;
  const d = (spec.doubles as readonly string[]).indexOf(field);
  if (d >= 0) return `double${FIXED_DOUBLES + d + 1}`;
  throw new Error(`${t} has no field ${field}`);
}
