/**
 * Turns data/cache/{osm.json,dem-*.tif} into the game's map: public/map/{map.json,map.bin}
 * plus gzip siblings for the wire and a deferred public/map/far.bin for the surroundings.
 *
 * Layers, in build order: terrain (3DEP, blurred) → roads (OSM, smoothed, carved
 * into the terrain) → street strips (roadway + curbs + sidewalks + markings) →
 * buildings (styled by district, window grids in the shader) → parks → landmarks
 * → trees and props.
 *
 * Geometry is split into 300 m tiles and stored as 16-bit quantized positions with per-tile
 * offsets (the runtime dequantizes to Float32), colours stay Uint8, indices Uint16 per tile.
 * Rasters are bit-packed; positions and the street field are stored planar so gzip can exploit
 * each channel's own continuity. The far field lives in far.bin and is fetched after the first
 * frame, so the core download is what gates the first drive.
 *
 * Coordinates: meters, origin pinned at the original city centre, +x east, +z south, +y up (NAVD88).
 * Run: pnpm map:build (after pnpm map:fetch)
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import * as THREE from 'three';
import { existsSync } from 'node:fs';
import { CACHE_DIR, OUT_DIR } from './area.ts';
import {
  buildTerrain, CELL, COLS, DEPTH, LAKE_LEVEL, lakeLevelRings, MeshData, ringMask, ROWS, sampleGrid, SEABED, WIDTH, X0, Z0, loadOsm,
  type Ring,
} from './lib/mapdata.ts';
import { buildRoads, buildStreetMesh, carveRoads, exportStreets, groundBridges, parkRings, placeFurniture, roadRoughness, SegmentIndex, type Road } from './lib/streets.ts';
import { buildPassages, buildPiers, buildPortals, buildTubes, raiseLids } from './lib/structures.ts';
import { buildBuildings, collectFootprints, footprintRaster, NEIGHBORHOODS, placeTrees, StreetPoints } from './lib/city.ts';
import { buildLandmarks, LANDMARK_BUILDING_NAMES, type PikeCorner } from './lib/landmarks.ts';
import { buildRoutes } from './lib/routes.ts';
import { buildSeawall, PROMENADE } from './lib/waterfront.ts';
import { buildFarField, FAR_CACHE_FILES, type FarBlock } from './lib/farfield.ts';
import { buildRegion, type RegionBuild } from './lib/highways.ts';
import type { StreetNetwork } from './lib/streets.ts';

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

/** Byte planes of cumulative integer deltas: gzip sees smooth high bytes instead of noise. */
interface PackedDelta {
  width: 2 | 4;
  count: number;
  signed: boolean;
}

interface Section {
  offset: number;
  length: number;
  type: string;
  packed?: PackedDelta;
}

/** Collects named typed-array sections into one binary, 4-byte aligned. */
class BinWriter {
  readonly sections: Record<string, Section> = {};
  private readonly chunks: Buffer[] = [];
  private offset = 0;

  add(name: string, array: Float32Array | Int32Array | Int16Array | Uint32Array | Uint16Array | Uint8Array, packed?: PackedDelta): Section {
    const bytes = Buffer.from(array.buffer, array.byteOffset, array.byteLength);
    const pad = (4 - (bytes.length % 4)) % 4;
    const section = { offset: this.offset, length: array.length, type: array.constructor.name, ...(packed ? { packed } : {}) };
    this.sections[name] = section;
    this.chunks.push(bytes, Buffer.alloc(pad));
    this.offset += bytes.length + pad;
    return section;
  }

  buffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

/** Pack 0/1 or 0..3 cell rasters at 1 or 2 bits per cell. */
function packBits(values: Uint8Array, bits: 1 | 2): Uint8Array {
  if (bits === 1) {
    const out = new Uint8Array(Math.ceil(values.length / 8));
    for (let i = 0; i < values.length; i++) out[i >> 3] |= (values[i] & 1) << (i & 7);
    return out;
  }
  const out = new Uint8Array(Math.ceil(values.length / 4));
  for (let i = 0; i < values.length; i++) out[i >> 2] |= (values[i] & 3) << ((i & 3) * 2);
  return out;
}

interface TileRecord {
  v: number;
  n: number;
  i: number;
  c: number;
  min: number[];
  scale: number[];
}

interface PackedLayer {
  pos: Int16Array;
  col: Uint8Array;
  attr?: Uint16Array;
  idx: Uint16Array | Uint32Array;
  tiles: TileRecord[];
}

const TILE = 300;
const tileKey = (x: number, z: number) => `${Math.floor(x / TILE)},${Math.floor(z / TILE)}`;
const clampI16 = (v: number) => Math.max(-32768, Math.min(32767, v));
const clampU16 = (v: number) => Math.max(0, Math.min(65535, v));

/**
 * Split one mesh into 300 m tiles (same rule the runtime used) and quantize each tile's
 * vertices to millimetre-scale Int16 with its own offset and scale. The result is planar:
 * every tile's x values, then y, then z, so each tile views one plane by vertex index.
 */
function packLayer(m: MeshData, facade: boolean): PackedLayer {
  const { pos, col, attr, idx } = m;
  const byTile = new Map<string, number[]>();
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3;
    const b = idx[t + 1] * 3;
    const c = idx[t + 2] * 3;
    const key = tileKey((pos[a] + pos[b] + pos[c]) / 3, (pos[a + 2] + pos[b + 2] + pos[c + 2]) / 3);
    const list = byTile.get(key);
    if (list) list.push(t);
    else byTile.set(key, [t]);
  }

  const maxVerts = pos.length / 3;
  const remap = new Int32Array(maxVerts).fill(-1);
  // First pass: per-tile vertex lists and the exact total. Tiles duplicate vertices on their
  // seams, so the tiled vertex count is larger than the source mesh's.
  const groups: { tris: number[]; used: number[] }[] = [];
  let total = 0;
  for (const tris of byTile.values()) {
    const used: number[] = [];
    for (const t of tris) {
      for (let k = 0; k < 3; k++) {
        const v = idx[t + k];
        if (remap[v] < 0) remap[v] = used.push(v) - 1;
      }
    }
    for (const v of used) remap[v] = -1;
    groups.push({ tris, used });
    total += used.length;
  }

  const xs = new Int16Array(total);
  const ys = new Int16Array(total);
  const zs = new Int16Array(total);
  const cols = new Uint8Array(total * 3);
  const attrs = facade ? new Uint16Array(total * 4) : null;
  const indices = new Uint32Array(idx.length);
  const tiles: TileRecord[] = [];
  let vbase = 0;
  let ibase = 0;
  let fits = true;

  for (const { tris, used } of groups) {
    const n = used.length;
    // Inverse map for this tile's indices, then reset so the map is empty for the next tile.
    used.forEach((v, i) => (remap[v] = i));
    tris.forEach((t, i) => {
      for (let k = 0; k < 3; k++) indices[ibase + i * 3 + k] = remap[idx[t + k]];
    });
    if (n > 65535) fits = false;
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const v of used) {
      const x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    const scale = [maxX - minX, maxY - minY, maxZ - minZ].map((extent) => (extent > 0 ? extent / 65535 : 1));
    const origin = [minX, minY, minZ];
    used.forEach((v, i) => {
      const x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2];
      xs[vbase + i] = clampI16(Math.round((x - origin[0]) / scale[0]) - 32768);
      ys[vbase + i] = clampI16(Math.round((y - origin[1]) / scale[1]) - 32768);
      zs[vbase + i] = clampI16(Math.round((z - origin[2]) / scale[2]) - 32768);
      cols[(vbase + i) * 3] = col[v * 3];
      cols[(vbase + i) * 3 + 1] = col[v * 3 + 1];
      cols[(vbase + i) * 3 + 2] = col[v * 3 + 2];
      if (attrs) {
        // Same facade packing the old build wrote: u, v in 0.1 m (v biased by +100 m), seed
        // in 0.001, kind verbatim. The window shader reads all four as unnormalized Uint16.
        attrs[(vbase + i) * 4] = clampU16(Math.round(Math.abs(attr[v * 4]) * 10));
        attrs[(vbase + i) * 4 + 1] = clampU16(Math.round((attr[v * 4 + 1] + 100) * 10));
        attrs[(vbase + i) * 4 + 2] = clampU16(Math.round(attr[v * 4 + 2] * 1000));
        attrs[(vbase + i) * 4 + 3] = attr[v * 4 + 3];
      }
    });
    tiles.push({ v: vbase, n, i: ibase, c: tris.length * 3, min: origin, scale });
    vbase += n;
    ibase += tris.length * 3;
    for (const v of used) remap[v] = -1;
  }

  const posOut = new Int16Array(vbase * 3);
  posOut.set(xs.subarray(0, vbase), 0);
  posOut.set(ys.subarray(0, vbase), vbase);
  posOut.set(zs.subarray(0, vbase), vbase * 2);
  return {
    pos: posOut,
    col: cols.slice(0, vbase * 3),
    attr: attrs ? attrs.slice(0, vbase * 4) : undefined,
    idx: fits ? Uint16Array.from(indices.subarray(0, ibase)) : indices.slice(0, ibase),
    tiles,
  };
}

/**
 * Byte-plane the cumulative deltas of an integer array: each output plane holds one byte of
 * the difference from the previous element. Position and index arrays are locally continuous,
 * so their high bytes become almost constant and gzip shrinks the core roughly by a third.
 */
function packDeltas(values: Int16Array | Uint16Array | Uint32Array): { data: Uint8Array; packed: PackedDelta } {
  const width = values instanceof Uint32Array ? 4 : 2;
  const mask = width === 2 ? 0xffff : 0xffffffff;
  const count = values.length;
  const data = new Uint8Array(count * width);
  let previous = 0;
  for (let i = 0; i < count; i++) {
    const raw = (width === 2 ? values[i] & 0xffff : values[i] >>> 0) >>> 0;
    const delta = (raw - previous) & mask;
    previous = raw;
    for (let b = 0; b < width; b++) data[b * count + i] = (delta >>> (8 * b)) & 0xff;
  }
  return { data, packed: { width, count, signed: values instanceof Int16Array } };
}

/** Core and region street networks in one table, with the region's name indices shifted. */
function mergeStreets(core: StreetNetwork, region: StreetNetwork): StreetNetwork {
  const offset = core.names.length;
  return {
    names: [...core.names, ...region.names],
    roads: [...core.roads, ...region.roads.map((road) => (road.n < 0 ? road : { ...road, n: road.n + offset }))],
  };
}

/** Quantize a whole far-field layer to Int16 with one city-scale offset and scale. */
function quantizeGlobal(pos: Float32Array): { data: Int16Array; min: number[]; scale: number[] } {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      if (pos[i + k] < min[k]) min[k] = pos[i + k];
      if (pos[i + k] > max[k]) max[k] = pos[i + k];
    }
  }
  const scale = min.map((lo, k) => (max[k] > lo ? (max[k] - lo) / 65535 : 1));
  const data = new Int16Array(pos.length);
  for (let i = 0; i < pos.length; i += 3) {
    for (let k = 0; k < 3; k++) data[i + k] = clampI16(Math.round((pos[i + k] - min[k]) / scale[k]) - 32768);
  }
  return { data, min, scale };
}


/**
 * A far building's box collider may not reach onto a drivable road. OSM footprints near a tunnel
 * portal can stand on the ridge while their box dips through the bore; a car inside must never
 * find an invisible building wall in the tube.
 */
function farBlocksClearOfRoads(blocks: FarBlock[], roads: RegionBuild['roads']): FarBlock[] {
  const boxes = roads.map((r) => {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const [x, z] of r.pts) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
    return { r, x0, x1, z0, z1 };
  });
  return blocks.filter((b) => {
    const rad = Math.hypot(b.hx, b.hz) + 1.5;
    for (const { r, x0, x1, z0, z1 } of boxes) {
      if (b.x < x0 - rad || b.x > x1 + rad || b.z < z0 - rad || b.z > z1 + rad) continue;
      const reach = r.width / 2 + rad;
      for (let i = 1; i < r.pts.length; i++) {
        const [ax, az] = r.pts[i - 1];
        const [bx, bz] = r.pts[i];
        const dx = bx - ax, dz = bz - az;
        const len = dx * dx + dz * dz;
        const t = len ? Math.max(0, Math.min(1, ((b.x - ax) * dx + (b.z - az) * dz) / len)) : 0;
        if (Math.hypot(ax + dx * t - b.x, az + dz * t - b.z) < reach) return false;
      }
    }
    return true;
  });
}

async function main() {
  const t0 = performance.now();
  const osm = await loadOsm();
  const terrain = await buildTerrain();
  console.log(`terrain: ${COLS}x${ROWS} @ ${CELL} m (${WIDTH.toFixed(0)} x ${DEPTH.toFixed(0)} m) in ${((performance.now() - t0) / 1000).toFixed(1)}s`);

  // Lake Union and the Ship Canal are hydro-flattened in 3DEP at ~5 m, so without this they read
  // as land. Drop their cells to the bay floor and give the runtime the polygons; it raises a
  // second water surface over them at LAKE_LEVEL.
  const lakes = lakeLevelRings(osm, terrain);
  const lakeCells = ringMask(lakes);
  let lakeArea = 0;
  for (let k = 0; k < terrain.length; k++) {
    if (!lakeCells[k]) continue;
    terrain[k] = SEABED;
    lakeArea++;
  }
  console.log(`lakes: ${lakes.length} lake-level polygons, ${lakeArea} cells dropped to the lake bed`);

  const byId = new Map(osm.ways.map((w) => [w.id, w]));
  const parks = parkRings(osm.ways, osm.relations, byId, osm.nodes);
  const tubes = buildTubes(osm.ways, osm.nodes, parks);
  const underground = new Set(tubes.map((t) => t.way));
  const roads = buildRoads(osm.ways, osm.nodes).filter((r) => !underground.has(r.way));
  const lids = raiseLids(terrain, tubes, roads);
  console.log(`tunnels: ${lids.tubes.length} tubes (${lids.tubes.filter((t) => t.lid).length} lidded), ${lids.cells} lid cells, raised up to ${lids.maxRaise.toFixed(1)} m, ${lids.portals.length} mouths`);
  const grounded = groundBridges(roads, terrain);
  const rough = roadRoughness(roads, terrain);
  const streetField = carveRoads(terrain, roads, lids.locked, lids.tubes);
  console.log(`street surface roughness: natural ${rough} → carved ${roadRoughness(roads, terrain)}`);
  console.log(`roads: ${roads.length} ways (${roads.filter((r) => r.bridge).length} bridges, ${grounded} OSM bridges on the ground), ${parks.length} parks`);

  const marks = new MeshData();
  const decks = new MeshData();
  const deckGaps = buildStreetMesh(roads, marks, decks);
  const streetIndex = new SegmentIndex();
  for (const r of roads) streetIndex.add(r);
  const portalCount = buildPortals(lids.portals, terrain, decks);
  const passageCount = buildPassages(lids.tubes, terrain, decks);
  const pierCount = buildPiers(roads, terrain, streetIndex, decks);
  const piers = osm.ways
    .filter((w) => w.tags.man_made === 'pier' || w.tags.man_made === 'breakwater')
    .map((w) => ({ ring: w.nodes.slice(0, -1).map((id) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p), tags: w.tags }))
    .filter((p) => p.ring.length >= 3);
  const seawall = buildSeawall(terrain, osm.ways, osm.nodes, decks, piers.map((p) => p.ring));
  console.log(`seawall: ${seawall.toFixed(0)} m`);
  console.log(`markings ${(marks.idx.length / 3 / 1000).toFixed(0)}k tris, decks ${(decks.idx.length / 3 / 1000).toFixed(1)}k tris (${portalCount} portals, ${passageCount} lit passages, ${pierCount} bridge piers, ${deckGaps.openings} deck junction openings on ${deckGaps.runs} runs)`);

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
  // The highway region outside AREA: roads, bridges, the tunnel, the lakes and their ground.
  // Built before the far field so far buildings inside REGION can stand on the region ground.
  const regionReady = existsSync(new URL('region-osm.json', CACHE_DIR)) && existsSync(new URL('region-dem.json', CACHE_DIR));
  const region: RegionBuild | null = regionReady ? await buildRegion(terrain, roads, lakes, ground) : null;
  console.log(region ? region.summary : 'region: SKIPPED, its data is not fetched (MAP_FETCH=region pnpm map:fetch)');
  // Low-detail land and building masses around the playable map, so no direction shows open sea.
  const farReady = FAR_CACHE_FILES.every((f) => existsSync(new URL(f, CACHE_DIR)));
  const far = farReady ? await buildFarField(terrain, ground, region ?? undefined) : null;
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

  // ---------- output: pack core geometry, defer the far field, write gzip siblings ----------
  const core = new BinWriter();
  // Terrain heights: 16-bit deltas around the elevation minimum, decoded back to Float32 in the page.
  let y0 = Infinity;
  let y1 = -Infinity;
  for (const h of terrain) {
    if (h < y0) y0 = h;
    if (h > y1) y1 = h;
  }
  const yScale = y1 > y0 ? (y1 - y0) / 65535 : 1;
  const heights = new Uint16Array(terrain.length);
  for (let i = 0; i < terrain.length; i++) heights[i] = Math.round((terrain[i] - y0) / yScale);
  const terrainDeltas = new Uint16Array(terrain.length);
  let previous = 0;
  for (let i = 0; i < heights.length; i++) {
    const height = heights[i];
    terrainDeltas[i] = (height - previous) & 0xffff;
    previous = height;
  }
  const terrainPacked = packDeltas(terrainDeltas);
  core.add('terrain', terrainPacked.data, terrainPacked.packed);
  core.add('ground', packBits(ground, 2));
  // Street field: planar distance, distance, cos 2θ, sin 2θ. Each channel compresses far better
  // beside its own rows than interleaved with three unrelated channels.
  const N = terrain.length;
  const field = new Uint8Array(N * 4);
  for (let i = 0; i < N; i++) {
    const k = i * 4;
    field[i] = streetField.field[k];
    field[N + i] = streetField.field[k + 1];
    field[2 * N + i] = streetField.field[k + 2];
    field[3 * N + i] = streetField.field[k + 3];
  }
  core.add('streetField', field);
  // One-hot surface kinds carry only the active channel: store the index at 2 bits per cell.
  const kinds = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    const k = i * 4;
    kinds[i] = streetField.kind[k] ? 0 : streetField.kind[k + 1] ? 1 : streetField.kind[k + 2] ? 2 : 3;
  }
  core.add('streetKind', packBits(kinds, 2));
  // Undilated building footprints, for the minimap: one bit per cell.
  core.add('footprints', packBits(footprintRaster(outlines, false), 1));
  // ---------- deferred far field: own file, fetched after the first frame ----------
  const farBin = new BinWriter();
  const farLayers: Record<string, unknown>[] = [];
  for (const [name, layer, receiveShadow] of far
    ? ([['far', far.ground, true], ['farBuildings', far.buildings, false]] as const)
    : []) {
    const quantized = quantizeGlobal(layer.pos);
    farLayers.push({
      pos: farBin.add(`${name}.pos`, quantized.data),
      col: farBin.add(`${name}.col`, layer.col),
      idx: farBin.add(`${name}.idx`, layer.idx),
      tiles: farBin.add(`${name}.tiles`, layer.tiles),
      min: quantized.min,
      scale: quantized.scale,
      receiveShadow,
    });
  }
  // ---------- deferred highway region: own file, fetched with the far field ----------
  const regionBin = new BinWriter();
  const regionLayers: Record<string, unknown>[] = [];
  for (let i = 0; i < (region?.layers.length ?? 0); i++) {
    const layer = region!.layers[i];
    const quantized = quantizeGlobal(layer.pos);
    regionLayers.push({
      name: layer.name,
      pos: regionBin.add(`${layer.name}.pos`, quantized.data),
      col: regionBin.add(`${layer.name}.col`, layer.col),
      idx: regionBin.add(`${layer.name}.idx`, layer.idx),
      tiles: regionBin.add(`${layer.name}.tiles`, layer.tiles),
      min: quantized.min,
      scale: quantized.scale,
      range: layer.range,
      receiveShadow: layer.receiveShadow,
      collideTiles: region!.collideTiles[i],
    });
  }
  const layers: Record<string, unknown> = {};
  for (const [name, mesh] of [['buildings', buildings.mesh], ['marks', marks], ['decks', decks], ['landmarks', landmarks.mesh]] as const) {
    if (mesh.empty) continue;
    const packed = packLayer(mesh, name === 'buildings');
    const pos = packDeltas(packed.pos);
    const idx = packDeltas(packed.idx);
    layers[name] = {
      pos: core.add(`${name}.pos`, pos.data, pos.packed),
      col: core.add(`${name}.col`, packed.col),
      ...(packed.attr ? { attr: core.add(`${name}.attr`, packed.attr) } : {}),
      idx: core.add(`${name}.idx`, idx.data, idx.packed),
      tiles: packed.tiles,
    };
  }


  const spawn = spawnPoint(roads, pike);
  // The region's roads are not in `roads` (they are built and packed separately); the route graph
  // reads them so the freeways, ramps and exit stubs join the city at the 11 joinCore ends.
  const routes = buildRoutes(roads, osm, spawn, region?.roads ?? []);
  // Three decimals on graph heights and tree sizes is finer than anything procedural uses, and
  // whole-centimetre coordinates stop JSON.stringify from writing 16 digits per road node.
  const round = (v: number, places: number) => Math.round(v * places) / places;
  for (const node of routes.graph.nodes) {
    node[0] = round(node[0], 100);
    node[1] = round(node[1], 100);
    node[2] = round(node[2], 100);
  }
  if (routes.graph.speed) routes.graph.speed = routes.graph.speed.map((v) => round(v, 10));
  for (const tree of trees) {
    tree.x = round(tree.x, 100);
    tree.y = round(tree.y, 100);
    tree.z = round(tree.z, 100);
    tree.s = round(tree.s, 1000);
    tree.r = round(tree.r, 1000);
  }
  const coreBytes = core.buffer();
  const farBytes = farBin.buffer();
  const regionBytes = regionBin.buffer();
  // Lake Union and Portage Bay from the core, then Lake Washington, the ship canal and the cut.
  const allLakes = [...lakes, ...(region?.lakes ?? [])];
  const meta = {
    terrain: { cols: COLS, rows: ROWS, cell: CELL, x0: X0, z0: Z0, y0, yScale },
    bytes: coreBytes.length,
    // Centimetre rounding keeps the polygons small; every lake plane is flat, so it cannot show.
    lakes: allLakes.map((ring) => ring.map(([x, z]) => [Math.round(x * 10) / 10, Math.round(z * 10) / 10])),
    lakeLevel: LAKE_LEVEL,
    // Raster sections only; tiled mesh sections are described by `layers`.
    buffers: Object.fromEntries(Object.entries(core.sections).filter(([name]) => !name.includes('.'))),
    layers,
    far: farLayers.length ? farLayers : null,
    spawn,
    ...routes,
    signs,
    trees,
    signals,
    lamps,
    hydrants,
    bins,
    streets: region ? mergeStreets(exportStreets(roads), region.streets) : exportStreets(roads),
    neighborhoods: NEIGHBORHOODS,
    monorail: landmarks.monorail,
    // The deferred highway region: geometry layers plus the sparse props and collider boxes.
    region: region
      ? { layers: regionLayers, signs: region.signs, lamps: region.lamps, blocks: far ? farBlocksClearOfRoads(far.blocks, region.roads) : [] }
      : null,
    attribution: '© OpenStreetMap contributors (ODbL) · Elevation: USGS 3DEP',
  };

  const json = Buffer.from(JSON.stringify(meta));
  const coreGz = gzipSync(coreBytes, { level: 9 });
  const jsonGz = gzipSync(json, { level: 9 });
  const farGz = gzipSync(farBytes, { level: 9 });
  const regionGz = gzipSync(regionBytes, { level: 9 });
  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(new URL('map.bin', OUT_DIR), coreBytes);
  await writeFile(new URL('map.bin.gz', OUT_DIR), coreGz);
  await writeFile(new URL('map.json', OUT_DIR), json);
  await writeFile(new URL('map.json.gz', OUT_DIR), jsonGz);
  if (farLayers.length) {
    await writeFile(new URL('far.bin', OUT_DIR), farBytes);
    await writeFile(new URL('far.bin.gz', OUT_DIR), farGz);
  } else {
    await rm(new URL('far.bin', OUT_DIR), { force: true });
    await rm(new URL('far.bin.gz', OUT_DIR), { force: true });
  }
  if (region) {
    await writeFile(new URL('region.bin', OUT_DIR), regionBytes);
    await writeFile(new URL('region.bin.gz', OUT_DIR), regionGz);
  } else {
    await rm(new URL('region.bin', OUT_DIR), { force: true });
    await rm(new URL('region.bin.gz', OUT_DIR), { force: true });
  }

  const mb = (n: number) => (n / 1e6).toFixed(2);
  const sectionMb = (section: Section) => {
    const bytes = section.type === 'Uint16Array' || section.type === 'Int16Array' ? 2 : section.type === 'Uint8Array' ? 1 : 4;
    return (section.length * bytes) / 1e6;
  };
  const layerSizes = Object.values(layers).map((layer) => {
    const l = layer as { pos: Section; col: Section; attr?: Section; idx: Section };
    return (
      sectionMb(l.pos) + sectionMb(l.col) + (l.attr ? sectionMb(l.attr) : 0) + sectionMb(l.idx)
    ).toFixed(1);
  });
  console.log(`sizes core ${Object.entries(core.sections).map(([name, section]) => `${name}:${sectionMb(section).toFixed(2)}`).join(' ')}`);
  console.log(`sizes layers ${layerSizes.join(' ')}${farLayers.length ? ' (far deferred)' : ''}`);
  console.log(
    `wrote map.bin ${mb(coreBytes.length)} MB raw / ${mb(coreGz.length)} MB gzip; map.json ${mb(json.length)} / ${mb(jsonGz.length)} gzip; ` +
      `far.bin ${mb(farBytes.length)} / ${mb(farGz.length)} gzip; region.bin ${mb(regionBytes.length)} / ${mb(regionGz.length)} gzip; ` +
      `first drive ${mb(coreGz.length + jsonGz.length)} MB gzip in ${((performance.now() - t0) / 1000).toFixed(1)}s`,
  );
}

await main();
