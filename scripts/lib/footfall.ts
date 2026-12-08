/**
 * Footfall: what draws people onto a street, from OSM — shops, cafés, restaurants, bars,
 * attractions, and markets — as weighted points. The street-life tables turn them into each
 * road's busyness (scripts/lib/tables.ts lifeGraph `busy`), which src/streetlife.ts spawns its
 * walkers by. A marketplace (amenity=marketplace) draws along its whole outline, so a market's
 * frontage is the busiest walk in town wherever OSM maps one.
 */
import type { OsmData } from './mapdata.ts';

export interface Footfall {
  x: number;
  z: number;
  w: number;
}

/** amenity values that draw walk-in trade (one point each). */
const AMENITY: Record<string, true> = {
  restaurant: true, cafe: true, fast_food: true, bar: true, pub: true, ice_cream: true, food_court: true,
  biergarten: true, nightclub: true, theatre: true, cinema: true, marketplace: true,
};
const TOURISM: Record<string, true> = { attraction: true, museum: true, gallery: true };
/** A marketplace's outline draws this much per MARKET_STEP metres of it. */
const MARKET_WEIGHT = 1.5;
const MARKET_STEP = 8;

type Tags = Record<string, string | undefined>;

/** A tagged place's pull: 0 for none. */
function weight(t: Tags): number {
  if (t.shop && t.shop !== 'vacant' && t.disused !== 'yes') return 1;
  if (t.amenity && AMENITY[t.amenity]) return t.amenity === 'marketplace' ? 3 : 1;
  if (t.tourism && TOURISM[t.tourism]) return 2;
  return 0;
}

export function footfallPoints(osm: OsmData): Footfall[] {
  const out: Footfall[] = [];
  for (const [id, tags] of osm.nodeTags) {
    const w = weight(tags as Tags);
    const p = w ? osm.nodes.get(id) : undefined;
    if (p) out.push({ x: p[0], z: p[1], w });
  }
  for (const way of osm.ways) {
    const t = (way.tags ?? {}) as Tags;
    const w = weight(t);
    if (!w) continue;
    const pts = way.nodes.map((n) => osm.nodes.get(n)).filter((p): p is [number, number] => !!p);
    if (!pts.length) continue;
    if (t.amenity === 'marketplace' && pts.length > 2) {
      for (let i = 1; i < pts.length; i++) {
        const [ax, az] = pts[i - 1], [bx, bz] = pts[i];
        const n = Math.max(1, Math.round(Math.hypot(bx - ax, bz - az) / MARKET_STEP));
        for (let k = 0; k < n; k++) out.push({ x: ax + ((bx - ax) * (k + 0.5)) / n, z: az + ((bz - az) * (k + 0.5)) / n, w: MARKET_WEIGHT });
      }
      continue;
    }
    let x = 0, z = 0;
    for (const p of pts) {
      x += p[0];
      z += p[1];
    }
    out.push({ x: x / pts.length, z: z / pts.length, w });
  }
  return out;
}
