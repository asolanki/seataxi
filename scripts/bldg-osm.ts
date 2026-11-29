/**
 * Buildings prototype (analysis only, not part of the map build): the OSM footprints in a few test
 * boxes with today's estimator output (height, roof shape, house flag) so scripts/bldg-proto.py
 * can compare them with lidar, Overture and aerial imagery.
 *
 * Run: `pnpm -s exec tsx scripts/bldg-osm.ts` → /tmp/bldg-osm.json
 */
import { writeFile } from 'node:fs/promises';
import { buildingHeight, collectFootprints, districtAt, houseAt, residentialLand, roofFrame } from './lib/city.ts';
import { loadOsm, pointInRing, signedArea, unproject, type Ring } from './lib/mapdata.ts';

/** Test boxes [west, south, east, north]; shared with bldg-proto.py. */
export const BOXES: Record<string, [number, number, number, number]> = {
  capitol: [-122.3110, 47.6290, -122.3060, 47.6320], // 17th–19th Ave E between E Galer and E Highland
  wallingford: [-122.3345, 47.6555, -122.3295, 47.6585], // Meridian–Bagley Ave N around N 42nd–44th
  madrona: [-122.2965, 47.6110, -122.2915, 47.6140], // 29th–32nd Ave around E Spring–E Union (CD/Madrona edge)
  downtown: [-122.3380, 47.6085, -122.3330, 47.6115], // 4th–6th Ave, Pike–Olive
};

const centroid = (r: Ring): [number, number] => [r.reduce((s, p) => s + p[0], 0) / r.length, r.reduce((s, p) => s + p[1], 0) / r.length];
const KEEP = /^(building|building:part|height|min_height|building:levels|building:min_level|roof:.*|building:colour|building:material|colour|addr:housenumber|addr:street|name|amenity|shop)$/;

const osm = await loadOsm();
const byId = new Map(osm.ways.map((w) => [w.id, w]));
const { outlines, parts } = collectFootprints(osm.ways, osm.relations, osm.nodes, byId);
const land = residentialLand(osm, outlines);
const partCentroids = parts.map((p) => centroid(p.outer));
const out: Record<string, unknown[]> = {};
for (const f of [...outlines, ...parts]) {
  const [cx, cz] = centroid(f.outer);
  const [lon, lat] = unproject(cx, cz);
  const box = Object.entries(BOXES).find(([, [w, s, e, n]]) => lon >= w && lon <= e && lat >= s && lat <= n)?.[0];
  if (!box) continue;
  const part = f.tags['building:part'] !== undefined && !f.tags.building;
  const area = Math.abs(signedArea(f.outer));
  const house = !part && houseAt(f, area, land);
  const h = buildingHeight(f, area, districtAt(cx, cz), roofFrame(f.outer, f.tags), house);
  (out[box] ??= []).push({
    id: f.id,
    tags: Object.fromEntries(Object.entries(f.tags).filter(([k]) => KEEP.test(k))),
    area: Math.round(area),
    house,
    part,
    // An outline with parts is drawn by its parts; its own height is not what the game shows.
    hasParts: !part && partCentroids.some(([px, pz]) => pointInRing(px, pz, f.outer)),
    top: Math.round(h.top * 10) / 10,
    estimated: h.estimated,
    roof: h.roof.shape,
    // Ridge direction of today's roof frame, compass degrees (0 north, 90 east), mod 180.
    ridge: Math.round(((Math.atan2(h.roof.frame.rx, -h.roof.frame.rz) * 180) / Math.PI + 360) % 180),
    ring: f.outer.map(([x, z]) => unproject(x, z)),
  });
}
await writeFile('/tmp/bldg-osm.json', JSON.stringify(out));
console.log(Object.entries(out).map(([k, v]) => `${k} ${v.length}`).join(', '));
