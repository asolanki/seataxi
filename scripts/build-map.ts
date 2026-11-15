/**
 * Turns data/cache/{osm.json,dem-*.tif} into the game's map: public/map/map.json + map.bin.
 *
 * Layers, in build order: terrain (3DEP, blurred) → roads (OSM, smoothed, carved
 * into the terrain) → street strips (roadway + curbs + sidewalks + markings) →
 * buildings (styled by district, window grids in the shader) → parks → landmarks
 * → trees and props.
 *
 * Coordinates: meters, origin at the AREA center, +x east, +z south, +y up (NAVD88).
 * Run: pnpm map:build (after pnpm map:fetch)
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { AREA, OUT_DIR } from './area.ts';
import {
  buildTerrain, CELL, COLS, DEPTH, LAT0, LON0, MeshData, ROWS, SEABED, WIDTH, X0, Z0, loadOsm,
  type Ring,
} from './lib/mapdata.ts';
import { buildRoads, buildStreetMesh, carveRoads, parkRings, placeSigns, type Road } from './lib/streets.ts';
import { buildBuildings, collectFootprints, placeProps, placeTrees } from './lib/city.ts';
import { buildLandmarks, LANDMARK_BUILDING_NAMES } from './lib/landmarks.ts';

const enum Ground { Urban = 0, Park = 1, Water = 2 }

function classifyGround(parks: Ring[], terrain: Float32Array): Uint8Array {
  const cls = new Uint8Array(ROWS * COLS);
  for (let k = 0; k < cls.length; k++) if (terrain[k] <= SEABED) cls[k] = Ground.Water;
  for (const ring of parks) {
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (const [x, z] of ring) {
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
    }
    const c0 = Math.max(0, Math.floor((minX - X0) / CELL));
    const c1 = Math.min(COLS - 1, Math.ceil((maxX - X0) / CELL));
    const r0 = Math.max(0, Math.floor((minZ - Z0) / CELL));
    const r1 = Math.min(ROWS - 1, Math.ceil((maxZ - Z0) / CELL));
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const k = r * COLS + c;
        if (cls[k] !== Ground.Urban) continue;
        const x = X0 + c * CELL;
        const z = Z0 + r * CELL;
        let inside = false;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const [xi, zi] = ring[i];
          const [xj, zj] = ring[j];
          if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
        }
        if (inside) cls[k] = Ground.Park;
      }
    }
  }
  return cls;
}

function spawnPoint(roads: Road[]) {
  const first = new Set(roads.filter((r) => r.name === '1st Avenue').flatMap((r) => r.way.nodes));
  const road = roads.find((r) => r.name === 'Pike Street' && !r.bridge && r.way.nodes.some((n) => first.has(n)) && r.pts[r.pts.length - 1][0] > r.pts[0][0]);
  if (!road) throw new Error('spawn: eastbound Pike St way starting at 1st Ave not found');
  const pts = road.pts;
  let i = 1;
  for (let walked = 0; i < pts.length - 1 && walked < 8; i++) walked += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  return { x: pts[i - 1][0], z: pts[i - 1][1], yaw: Math.atan2(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]) };
}

async function main() {
  const t0 = performance.now();
  const osm = await loadOsm();
  const terrain = await buildTerrain();
  console.log(`terrain: ${COLS}x${ROWS} @ ${CELL} m (${WIDTH.toFixed(0)} x ${DEPTH.toFixed(0)} m) in ${((performance.now() - t0) / 1000).toFixed(1)}s`);

  const byId = new Map(osm.ways.map((w) => [w.id, w]));
  const parks = parkRings(osm.ways, osm.relations, byId, osm.nodes);
  const roads = buildRoads(osm.ways, osm.nodes, terrain);
  carveRoads(terrain, roads);
  console.log(`roads: ${roads.length} ways (${roads.filter((r) => r.bridge).length} bridges), ${parks.length} parks`);

  const street = new MeshData();
  const marks = new MeshData();
  buildStreetMesh(roads, street, marks);
  console.log(`street ${(street.idx.length / 3 / 1000).toFixed(0)}k tris, markings ${(marks.idx.length / 3 / 1000).toFixed(0)}k tris`);

  const { outlines, parts } = collectFootprints(osm.ways, osm.relations, osm.nodes, byId);
  const skip = new Set(LANDMARK_BUILDING_NAMES);
  const buildings = buildBuildings(outlines, parts, terrain, (f) => skip.has(f.tags.name ?? ''));
  console.log(`buildings: ${buildings.total} solids (${buildings.estimated} heights estimated) from ${outlines.length} outlines + ${parts.length} parts`);

  const piers = osm.ways
    .filter((w) => w.tags.man_made === 'pier' || w.tags.man_made === 'breakwater')
    .map((w) => ({ ring: w.nodes.slice(0, -1).map((id) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p), tags: w.tags }))
    .filter((p) => p.ring.length >= 3);

  const landmarks = buildLandmarks(terrain, osm.nodes, osm.ways, piers);
  console.log(`landmarks: ${landmarks.names.join(', ')}`);

  const trees = placeTrees(osm.nodes, osm.nodeTags, roads, parks, terrain);
  const { signals, lamps } = placeProps(osm.nodes, osm.nodeTags, terrain);
  const signs = placeSigns(roads, osm.nodes, terrain);
  console.log(`trees: ${trees.length}, signals: ${signals.length}, lamps: ${lamps.length}, signs: ${signs.length}`);

  const ground = classifyGround(parks, terrain);

  const chunks: Buffer[] = [];
  const buffers: Record<string, { offset: number; length: number; type: string }> = {};
  let offset = 0;
  const add = (name: string, arr: Float32Array | Uint32Array | Uint16Array | Uint8Array) => {
    const bytes = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
    buffers[name] = { offset, length: arr.length, type: arr.constructor.name };
    chunks.push(bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4));
    offset += bytes.length + ((4 - (bytes.length % 4)) % 4);
  };
  add('terrain', terrain);
  add('ground', ground);
  for (const [name, m] of [['buildings', buildings.mesh], ['streets', street], ['marks', marks], ['landmarks', landmarks.mesh]] as const) {
    if (m.empty) continue;
    add(`${name}.pos`, new Float32Array(m.pos));
    add(`${name}.col`, new Uint8Array(m.col));
    add(`${name}.idx`, new Uint32Array(m.idx));
    // Facade attributes: u, v in 0.1 m, seed in 0.001, kind — only buildings need them.
    if (name === 'buildings') {
      const attr = new Uint16Array(m.attr.length);
      for (let i = 0; i < m.attr.length; i += 4) {
        attr[i] = Math.min(65535, Math.round(Math.abs(m.attr[i]) * 10));
        attr[i + 1] = Math.min(65535, Math.round(Math.abs(m.attr[i + 1]) * 10));
        attr[i + 2] = Math.round(m.attr[i + 2] * 1000);
        attr[i + 3] = m.attr[i + 3];
      }
      add(`${name}.attr`, attr);
    }
  }

  const meta = {
    origin: { lat: LAT0, lon: LON0 },
    area: AREA,
    terrain: { cols: COLS, rows: ROWS, cell: CELL, x0: X0, z0: Z0 },
    buffers,
    spawn: spawnPoint(roads),
    signs,
    trees,
    signals,
    lamps,
    attribution: '© OpenStreetMap contributors (ODbL) · Elevation: USGS 3DEP',
  };
  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(new URL('map.bin', OUT_DIR), Buffer.concat(chunks));
  await writeFile(new URL('map.json', OUT_DIR), JSON.stringify(meta));
  const sizes = Object.entries(buffers).map(([k, b]) => `${k.split('.')[0]}:${((b.length * (b.type === 'Float32Array' ? 4 : b.type === 'Uint16Array' ? 2 : 1)) / 1e6).toFixed(1)}`).join(' ');
  console.log(`sizes ${sizes}`);
  console.log(`wrote map.bin ${(offset / 1e6).toFixed(1)} MB, map.json ${((JSON.stringify(meta).length) / 1e6).toFixed(2)} MB in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
}

await main();
