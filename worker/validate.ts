/**
 * Request-body guards shared by the Worker's routes. Pure: no Worker runtime imports, so the game's own
 * checks (scripts/daily-check.ts, through submission.ts) can load them under Node.
 */

/** The one object guard for request bodies: the fields stay `unknown` until each is checked. */
export const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
export const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

export const SESSION_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const VERSION_RE = /^[\w.+-]{1,40}$/;
