/**
 * Map files asked for by the boot script (src/boot.ts) while the game's code is still downloading,
 * so the index and the overview arrive in parallel with the script instead of after it. map.ts
 * takes each response once; a file nobody prefetched is fetched as usual.
 */

/**
 * Map files keep their names across rebuilds, so the HTTP cache must revalidate them: unchanged
 * files cost a 304, a rebuilt map is never served stale (a normal reload used to show the old map).
 */
export const MAP_CACHE: RequestCache = 'no-cache';

const early = new Map<string, Promise<Response>>();

/** Start fetching `path` now. */
export function prefetch(path: string) {
  early.set(path, fetch(path, { cache: MAP_CACHE }));
}

/** The prefetched response for `path`, once; undefined if it was never prefetched or already taken. */
export function takePrefetched(path: string): Promise<Response> | undefined {
  const response = early.get(path);
  early.delete(path);
  return response;
}
