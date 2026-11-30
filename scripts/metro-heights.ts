/**
 * OSM building-height coverage for the metro, and the sample polygons used to check Overture's
 * heights against OSM's explicit tags. Analysis tool for the plan, not part of the map build.
 *
 * Run: `pnpm -s exec tsx scripts/metro-heights.ts`
 * Writes /tmp/metro-osm-heights.json (sample footprints with lon/lat rings + tags).
 */
import { writeFile } from 'node:fs/promises';
import { AREA } from './area.ts';
import { unproject, type OsmData, type OsmWay, type Ring } from './lib/mapdata.ts';
import { loadOsmPbf, type OsmFilter } from './lib/osmpbf.ts';
import { DISTRICTS, METRO } from './lib/metro.ts';

/** The same sample boxes the Overture/Microsoft coverage table uses. */
const BOXES: Record<string, [number, number, number, number]> = {
  downtown: [-122.345, 47.598, -122.325, 47.615],
  ballard: [-122.395, 47.661, -122.375, 47.676],
  bellevue: [-122.212, 47.603, -122.192, 47.618],
  redmond_ms: [-122.150, 47.635, -122.125, 47.650],
  seatac: [-122.320, 47.440, -122.295, 47.460],
  alki: [-122.415, 47.570, -122.390, 47.585],
  // today's AREA (scripts/area.ts): the one place the core build's own estimator log can be compared
  metro: [METRO.west, METRO.south, METRO.east, METRO.north],
  area: [AREA.west, AREA.south, AREA.east, AREA.north],
};

/** `height=12`, `height=12 m`, `height=40 ft`: metres, or null when absent/unparseable. */
function heightOf(tags: Record<string, string>): number | null {
  const h = tags.height;
  if (h) {
    const m = /^\s*([0-9]+(?:\.[0-9]+)?)\s*(m|ft|')?/i.exec(h);
    if (m) {
      const v = Number(m[1]) * (/ft|'/i.test(m[2] ?? '') ? 0.3048 : 1);
      if (v > 0 && v < 700) return v;
    }
  }
  const levels = Number(tags['building:levels']);
  if (levels > 0 && levels < 200) return levels * 3.2;
  return null;
}

function ringOf(way: OsmWay, osm: OsmData): Ring | null {
  if (way.nodes.length < 4 || way.nodes[0] !== way.nodes[way.nodes.length - 1]) return null;
  const pts = way.nodes.slice(0, -1).map((id) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p);
  return pts.length >= 3 ? pts : null;
}

function centroid(ring: Ring): [number, number] {
  let x = 0;
  let z = 0;
  for (const [px, pz] of ring) { x += px; z += pz; }
  return [x / ring.length, z / ring.length];
}

const filter: OsmFilter = {
  node: () => false,
  way: (t) => t.building !== undefined,
  relation: () => false,
};
const pbf = new URL('../data/cache/metro/metro.osm.pbf', import.meta.url);
const t0 = performance.now();
const osm = loadOsmPbf(pbf.pathname, filter);
console.log(`buildings: loaded ${osm.ways.length} ways in ${((performance.now() - t0) / 1000).toFixed(1)}s, ${osm.nodes.size} nodes`);

const ways = osm.ways
  .filter((w) => w.tags.building && w.tags['building:part'] === undefined)
  .map((w) => ({ way: w, ring: ringOf(w, osm) }))
  .filter((x): x is { way: OsmWay; ring: Ring } => !!x.ring);
console.log(`outlines: ${ways.length}, with height: ${ways.filter((x) => x.way.tags.height).length}, with building:levels: ${ways.filter((x) => Number(x.way.tags['building:levels']) > 0).length}, with either: ${ways.filter((x) => heightOf(x.way.tags) !== null).length}`);

for (const d of DISTRICTS) {
  let n = 0;
  let h = 0;
  for (const { way, ring } of ways) {
    const [lon, lat] = unproject(...centroid(ring));
    if (lon > d.bounds.west && lon < d.bounds.east && lat > d.bounds.south && lat < d.bounds.north) {
      n++;
      if (heightOf(way.tags) !== null) h++;
    }
  }
  console.log(`  ${d.id.padEnd(12)} ${String(n).padStart(6)} outlines, ${h} with height (${n ? ((h / n) * 100).toFixed(1) : '0'}%)`);
}

const out: Record<string, unknown[]> = {};
for (const { way, ring } of ways) {
  const [lon, lat] = unproject(...centroid(ring));
  for (const [name, [w, s, e, n]] of Object.entries(BOXES)) {
    if (lon < w || lon > e || lat < s || lat > n) continue;
    out[name] ??= [];
    out[name].push({
      id: way.id,
      height: way.tags.height ?? null,
      levels: way.tags['building:levels'] ?? null,
      heightM: heightOf(way.tags),
      lonlat: ring.map(([x, z]) => unproject(x, z)),
    });
  }
}
await writeFile('/tmp/metro-osm-heights.json', JSON.stringify(out));
console.log(`samples: ${Object.entries(out).map(([k, v]) => `${k} ${v.length}`).join(', ')}`);

