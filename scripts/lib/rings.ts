/**
 * OSM multipolygon members are open way fragments: a lake relation's shoreline is 89 separate
 * pieces whose endpoints meet exactly, not 89 rings. Anything that fills a relation's area has to
 * join those pieces head to tail first, or even-odd filling paints the lake as land and its
 * islands as water. Both the far field and the highway region read water and buildings this way.
 */
export type Line = [number, number][];

const samePoint = (a: Line[number], b: Line[number]) => Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9;

/**
 * Join open fragments into closed rings by matching endpoints. Already-closed rings pass through
 * (without their repeated last point); fragments that cannot close are dropped.
 */
export function joinLines(lines: Line[]): Line[] {
  const pending = lines.filter((l) => l.length > 1).map((l) => l.slice());
  const rings: Line[] = [];
  while (pending.length) {
    let line = pending.shift()!;
    if (samePoint(line[0], line[line.length - 1])) {
      rings.push(line.slice(0, -1));
      continue;
    }
    let closed = false;
    for (let guard = 0; guard < 10_000 && !closed; guard++) {
      const end = line[line.length - 1];
      let found = -1;
      let reverse = false;
      for (let i = 0; i < pending.length; i++) {
        const s = pending[i];
        if (samePoint(s[0], end)) {
          found = i;
          break;
        }
        if (samePoint(s[s.length - 1], end)) {
          found = i;
          reverse = true;
          break;
        }
      }
      if (found < 0) break;
      const next = pending.splice(found, 1)[0];
      line = line.concat((reverse ? next.slice(0, -1).reverse() : next.slice(1)));
      closed = samePoint(line[0], line[line.length - 1]);
    }
    if (closed && line.length >= 4) rings.push(line.slice(0, -1));
  }
  return rings;
}
