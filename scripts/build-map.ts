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
import * as THREE from 'three';
import { existsSync } from 'node:fs';
import { AREA, CACHE_DIR, OUT_DIR } from './area.ts';
import {
  buildTerrain, CELL, COLS, DEPTH, LAT0, LON0, MeshData, ROWS, sampleGrid, SEABED, WIDTH, X0, Z0, loadOsm,
  type Ring,
} from './lib/mapdata.ts';
import { buildRoads, buildStreetMesh, carveRoads, exportStreets, groundBridges, parkRings, placeFurniture, roadRoughness, SegmentIndex, type Road } from './lib/streets.ts';
import { buildPiers, buildPortals, buildTubes, raiseLids } from './lib/structures.ts';
import { buildBuildings, collectFootprints, footprintRaster, NEIGHBORHOODS, placeTrees, StreetPoints } from './lib/city.ts';
import { buildLandmarks, LANDMARK_BUILDING_NAMES, type PikeCorner } from './lib/landmarks.ts';
import { buildRoutes } from './lib/routes.ts';
import { buildSeawall, PROMENADE } from './lib/waterfront.ts';
import { buildFarField, FAR_CACHE_FILES } from './lib/farfield.ts';

const enum Ground { Urban = 0, Park = 1, Water = 2 }

/** Slopes steeper than this (rise/run) are greenbelt: Seattle's bluffs are ivy and trees, not dirt. */
const GREENBELT_SLOPE = 0.42;

/** `lid`: rebuilt freeway lids (structures.ts). Their edges are retaining walls, not greenbelt. */
function classifyGround(parks: Ring[], terrain: Float32Array, lid: Uint8Array): Uint8Array {
  const cls = new Uint8Array(ROWS * COLS);
  for (let k = 0; k < cls.length; k++) if (terrain[k] <= SEABED) cls[k] = Ground.Water;
  for (let r = 1; r < ROWS - 1; r++) {
    for (let c = 1; c < COLS - 1; c++) {
      const k = r * COLS + c;
      if (cls[k] !== Ground.Urban) continue;
      if (lid[k] || lid[k - 1] || lid[k + 1] || lid[k - COLS] || lid[k + COLS]) continue;
      const gx = (terrain[k + 1] - terrain[k - 1]) / (2 * CELL);
      const gz = (terrain[k + COLS] - terrain[k - COLS]) / (2 * CELL);
      // Low slopes by the water are seawall and riprap, not greenbelt.
      if (Math.hypot(gx, gz) > GREENBELT_SLOPE && terrain[k] > 6) cls[k] = Ground.Park;
    }
  }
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

/** Where Pike Street meets Pike Place, and the direction up Pike toward 1st Ave. */
function pikeCorner(roads: Road[], nodes: Map<number, [number, number]>): PikeCorner {
  const nodesOf = (name: string) => new Set(roads.filter((r) => r.name === name).flatMap((r) => r.way.nodes));
  const pikePlace = nodesOf('Pike Place');
  const first = nodesOf('1st Avenue');
  const pike = roads.filter((r) => r.name === 'Pike Street');
  const corner = pike.flatMap((r) => r.way.nodes).find((n) => pikePlace.has(n));
  const toward = pike.flatMap((r) => r.way.nodes).find((n) => first.has(n));
  if (corner === undefined || toward === undefined) throw new Error('Pike St / Pike Pl / 1st Ave corner not found in OSM');
  const [x, z] = nodes.get(corner)!;
  const [tx, tz] = nodes.get(toward)!;
  const len = Math.hypot(tx - x, tz - z);
  return { x, z, dx: (tx - x) / len, dz: (tz - z) / len };
}

/** Start on Pike Street's centerline ~35 m past 1st Ave, looking down the hill at the Market sign. */
function spawnPoint(roads: Road[], pike: PikeCorner) {
  const first = new Set(roads.filter((r) => r.name === '1st Avenue').flatMap((r) => r.way.nodes));
  const pts = roads
    .filter((r) => r.name === 'Pike Street' && !r.bridge && r.way.nodes.some((n) => first.has(n)))
    .flatMap((r) => r.pts);
  // The centerline point closest to "35 m past 1st Ave" along the corner's heading.
  const target = { x: pike.x + pike.dx * 80, z: pike.z + pike.dz * 80 };
  const best = pts.reduce((a, b) => (Math.hypot(b[0] - target.x, b[1] - target.z) < Math.hypot(a[0] - target.x, a[1] - target.z) ? b : a));
  return { x: best[0], z: best[1], yaw: Math.atan2(pike.x - best[0], pike.z - best[1]) };
}

async function main() {
  const t0 = performance.now();
  const osm = await loadOsm();
  const terrain = await buildTerrain();
  console.log(`terrain: ${COLS}x${ROWS} @ ${CELL} m (${WIDTH.toFixed(0)} x ${DEPTH.toFixed(0)} m) in ${((performance.now() - t0) / 1000).toFixed(1)}s`);

  const byId = new Map(osm.ways.map((w) => [w.id, w]));
  const parks = parkRings(osm.ways, osm.relations, byId, osm.nodes);
  const tubes = buildTubes(osm.ways, osm.nodes, parks);
  const underground = new Set(tubes.map((t) => t.way));
  const roads = buildRoads(osm.ways, osm.nodes).filter((r) => !underground.has(r.way));
  const lids = raiseLids(terrain, tubes, roads);
  console.log(`tunnels: ${lids.tubes.length} tubes (${lids.tubes.filter((t) => t.lid).length} lidded), ${lids.cells} lid cells, raised up to ${lids.maxRaise.toFixed(1)} m, ${lids.portals.length} mouths`);
  const grounded = groundBridges(roads, terrain);
  const rough = roadRoughness(roads, terrain);
  const streetField = carveRoads(terrain, roads, lids.locked);
  console.log(`street surface roughness: natural ${rough} → carved ${roadRoughness(roads, terrain)}`);
  console.log(`roads: ${roads.length} ways (${roads.filter((r) => r.bridge).length} bridges, ${grounded} OSM bridges on the ground), ${parks.length} parks`);

  const marks = new MeshData();
  const decks = new MeshData();
  buildStreetMesh(roads, marks, decks);
  const streetIndex = new SegmentIndex();
  for (const r of roads) streetIndex.add(r);
  const portalCount = buildPortals(lids.portals, terrain, decks);
  const pierCount = buildPiers(roads, terrain, streetIndex, decks);
  const piers = osm.ways
    .filter((w) => w.tags.man_made === 'pier' || w.tags.man_made === 'breakwater')
    .map((w) => ({ ring: w.nodes.slice(0, -1).map((id) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p), tags: w.tags }))
    .filter((p) => p.ring.length >= 3);
  const seawall = buildSeawall(terrain, osm.ways, osm.nodes, decks, piers.map((p) => p.ring));
  console.log(`seawall: ${seawall.toFixed(0)} m`);
  console.log(`markings ${(marks.idx.length / 3 / 1000).toFixed(0)}k tris, decks ${(decks.idx.length / 3 / 1000).toFixed(1)}k tris (${portalCount} portals, ${pierCount} bridge piers)`);

  const { outlines, parts } = collectFootprints(osm.ways, osm.relations, osm.nodes, byId);
  const skip = new Set(LANDMARK_BUILDING_NAMES);
  const buildings = buildBuildings(outlines, parts, terrain, streetIndex, new StreetPoints(roads), (f) => skip.has(f.tags.name ?? ''));
  console.log(`buildings: ${buildings.total} solids (${buildings.estimated} heights estimated, ${buildings.lifted} lifted over streets) from ${outlines.length} outlines + ${parts.length} parts`);

  const pike = pikeCorner(roads, osm.nodes);
  const monorailLines = osm.ways
    .filter((w) => w.tags.railway === 'monorail')
    .map((w) => w.nodes.map((id) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p));
  // Columns and other landmark footings never stand in a roadway.
  const canStand = (x: number, z: number) => streetIndex.clearance(x, z, -1) > 0.8;
  const pergolaWay = osm.ways.find((w) => w.tags.name === 'Pioneer Square Pergola');
  const pioneer = {
    pergola: pergolaWay ? pergolaWay.nodes.slice(0, -1).map((id) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p) : null,
    totems: [...osm.nodeTags].filter(([, t]) => t.artwork_type === 'totem_pole').map(([id]) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p),
  };
  // OSM ponds, reflecting pools and fountain basins on land (the bay comes from the DEM).
  const poolRings = osm.ways
    .filter((w) => w.tags.natural === 'water' && w.nodes[0] === w.nodes[w.nodes.length - 1])
    .map((w) => w.nodes.slice(0, -1).map((id) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p))
    .filter((r) => r.length >= 3 && Math.min(...r.map(([x, z]) => sampleGrid(terrain, x, z))) > PROMENADE - 1);
  const landmarks = buildLandmarks(terrain, piers, pike, monorailLines, canStand, pioneer, poolRings);
  console.log(`landmarks: ${landmarks.names.join(', ')}`);

  const ground = classifyGround(parks, terrain, lids.mask);
  // Low-detail land and building masses around the playable map, so no direction shows open sea.
  const farReady = FAR_CACHE_FILES.every((f) => existsSync(new URL(f, CACHE_DIR)));
  const far = farReady ? await buildFarField(terrain, ground) : null;
  console.log(far ? far.summary : 'far field: SKIPPED, its data is not fetched (MAP_FETCH=far pnpm map:fetch)');
  const occupied = footprintRaster([...outlines, ...parts], true);
  const trees = placeTrees(osm, byId, roads, ground, occupied, streetIndex, terrain);
  const { signs, signals, lamps, hydrants, bins } = placeFurniture(roads, osm.nodes, osm.nodeTags, terrain, streetIndex);
  // Tree grates: a dark square of soil and iron under each street tree, aligned to the street.
  const GRATE = new THREE.Color('#3f3a33');
  for (const t of trees) {
    if (t.g === undefined) continue;
    const c = Math.cos(t.g) * 0.65;
    const s2 = Math.sin(t.g) * 0.65;
    const y = t.y + 0.04;
    marks.quad(
      marks.vert(t.x - s2 - c, y, t.z - c + s2, GRATE), marks.vert(t.x - s2 + c, y, t.z - c - s2, GRATE),
      marks.vert(t.x + s2 + c, y, t.z + c - s2, GRATE), marks.vert(t.x + s2 - c, y, t.z + c + s2, GRATE),
    );
  }
  console.log(`trees: ${trees.length}, signals: ${signals.length}, lamps: ${lamps.length}, signs: ${signs.length}, hydrants: ${hydrants.length}, bins: ${bins.length}`);

  const chunks: Buffer[] = [];
  const buffers: Record<string, { offset: number; length: number; type: string }> = {};
  let offset = 0;
  const add = (name: string, arr: Float32Array | Uint32Array | Uint16Array | Uint8Array) => {
    const bytes = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
    buffers[name] = { offset, length: arr.length, type: arr.constructor.name };
    chunks.push(bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4));
    offset += bytes.length + ((4 - (bytes.length % 4)) % 4);
  };
  const clampU16 = (v: number) => Math.max(0, Math.min(65535, v));
  add('terrain', terrain);
  add('ground', ground);
  add('streetField', streetField.field);
  add('streetKind', streetField.kind);
  // Undilated building footprints, for the minimap.
  add('footprints', footprintRaster(outlines, false));
  for (const [name, layer] of far ? [['far', far.ground], ['farBuildings', far.buildings]] as const : []) {
    add(`${name}.pos`, layer.pos);
    add(`${name}.col`, layer.col);
    add(`${name}.idx`, layer.idx);
    add(`${name}.tiles`, layer.tiles);
  }
  for (const [name, m] of [['buildings', buildings.mesh], ['marks', marks], ['decks', decks], ['landmarks', landmarks.mesh]] as const) {
    if (m.empty) continue;
    add(`${name}.pos`, new Float32Array(m.pos));
    add(`${name}.col`, new Uint8Array(m.col));
    add(`${name}.idx`, new Uint32Array(m.idx));
    // Facade attributes: u, v in 0.1 m, seed in 0.001, kind — only buildings need them.
    if (name === 'buildings') {
      const attr = new Uint16Array(m.attr.length);
      for (let i = 0; i < m.attr.length; i += 4) {
        attr[i] = Math.min(65535, Math.round(Math.abs(m.attr[i]) * 10));
        // v can be negative (walls running below grade on hillsides): stored with a +100 m bias.
        attr[i + 1] = clampU16(Math.round((m.attr[i + 1] + 100) * 10));
        attr[i + 2] = Math.round(m.attr[i + 2] * 1000);
        attr[i + 3] = m.attr[i + 3];
      }
      add(`${name}.attr`, attr);
    }
  }


  const spawn = spawnPoint(roads, pike);
  const routes = buildRoutes(roads, osm, spawn);
  const meta = {
    origin: { lat: LAT0, lon: LON0 },
    area: AREA,
    terrain: { cols: COLS, rows: ROWS, cell: CELL, x0: X0, z0: Z0 },
    buffers,
    spawn,
    ...routes,
    signs,
    trees,
    signals,
    lamps,
    hydrants,
    bins,
    streets: exportStreets(roads),
    neighborhoods: NEIGHBORHOODS,
    monorail: landmarks.monorail,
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
