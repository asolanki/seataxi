/**
 * Turns data/cache/{osm.json,dem-*.tif} into the game's map: public/map/{map.json,map.bin,tables.bin,
 * vector.bin,signs.bin} plus gzip siblings for the wire, a streamed core city under
 * public/map/tiles/, and a deferred public/map/far.bin for the surroundings.
 *
 * Layers, in build order: terrain (3DEP, blurred) → roads (OSM, smoothed, carved
 * into the terrain) → street strips (roadway + curbs + sidewalks + markings) →
 * buildings (styled by district, window grids in the shader) → parks → landmarks
 * → trees and props.
 *
 * map.bin keeps only whole-map rasters: 8 m terrain (global consumers and unloaded tiles), 4 m
 * ground class for unloaded tiles and 2 m shoreline heights for the water. tables.bin carries the
 * lookup tables the game used to rebuild at load: the route graph, street polylines, traffic and
 * street-life graphs, segment and prop grids (scripts/lib/tables.ts). The encampments are placed
 * here in every sweep state (scripts/lib/encampments.ts, in map.json). The minimap and the full map draw from vector.bin (scripts/lib/mapvector.ts);
 * the street-name blades from signs.bin, an atlas rasterised here (scripts/lib/signatlas.ts).
 * Everything the eye sees of the core city is split into 500 m stream tiles, each its own packed
 * binary with a small JSON header. Each tile carries its collision mesh separately from what it
 * draws (scripts/lib/collision.ts: buildings, decks and landmarks welded and simplified, drawn-only
 * detail left out), its own 2 m heights (with a one-cell halo), ground class, the street-field
 * and surface-kind raster crops for its terrain chunk, and the instance matrices of the trees,
 * street furniture and park kits of the 300 m prop cells centred in it (scripts/lib/scenery.ts),
 * which the page uploads as they are. The runtime builds a
 * heightfield collider per resident tile, fetches the spawn ring before the first frame, then
 * streams by distance and releases tiles behind the taxi, so the first drive stays small as the
 * city grows.
 *
 * Coordinates: meters, origin pinned at the original city centre, +x east, +z south, +y up (NAVD88).
 * Run: pnpm map:build (after pnpm map:fetch)
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import * as THREE from 'three';
import { existsSync } from 'node:fs';
import { CACHE_DIR, OUT_DIR } from './area.ts';
import {
  buildTerrain, CELL, COLS, DEPTH, LAKE_LEVEL, lakeLevelRings, MeshData, pointInRing, project, rawDem, ringBounds, ringMask, ROWS, sampleGrid, SEABED, waterHoles, WIDTH, wayRing, X0, X1, Z0, Z1, loadOsm,
  type Ring,
} from './lib/mapdata.ts';
import { BUILDINGS_FILE, BuildingIndex, decodeBuildings, ringCentroid } from './lib/buildingdata.ts';
import { buildCoreFreewayBarriers, buildEdgeBarricades, buildRoads, buildStreetMesh, carveRoads, closeSidewalks, exportStreets, freewayRoads, groundBridges, moveRoadbeds, parkRings, placeFurniture, roadRoughness, SegmentIndex, sinkCoveredFreeway, spanCovers, surfaceOf, type Road } from './lib/streets.ts';
import { buildPassages, buildPiers, buildPortals, buildTrusses, buildTubes, raiseLids } from './lib/structures.ts';
import { buildBuildings, collectFootprints, footprintRaster, NEIGHBORHOODS, placeTrees, residentialLand, SHOPFRONT_AREA, StreetPoints, type ResidentialLand } from './lib/city.ts';
import { loadFacades, splitOutlines } from './lib/facades.ts';
import { buildLandmarks, LANDMARK_BUILDING_NAMES, northSites, PARK_LANDMARK_WAYS, RESERVOIR_WAY, type ParkLandmarks, type PikeCorner, type PoolRing } from './lib/landmarks.ts';
import { trollReady } from './lib/troll.ts';
import { dicksAprons, dicksLotMarks, dicksSites } from './lib/dicks.ts';
import { buildRoutes, poiSigns } from './lib/routes.ts';
import { buildParks } from './lib/parks.ts';
import { Prop } from './lib/parktypes.ts';
import { buildHouseboats, buildSeawall, isFloatingStructure, PROMENADE } from './lib/waterfront.ts';
import { waterTable, type WaterTable } from './lib/watertable.ts';
import { buildFarField, FAR_CACHE_FILES, type FarBlock, type FarLayer } from './lib/farfield.ts';
import { buildRegion, REG_X0, REG_X1, REG_Z0, REG_Z1, type RegionBuild } from './lib/highways.ts';
import { buildVectorMap, type VectorField, type VectorMapInput } from './lib/mapvector.ts';
import { buildSignAtlas } from './lib/signatlas.ts';
import { buildGlyphAtlas } from './lib/glyphatlas.ts';
import { drawStorefronts, loadZones, lookCredit, matchOverrides, packRuns, pageArt, wallColoursOf, type ArtPage, type LetterRun } from './lib/storefrontkit.ts';
import { collectBusinesses, frontageHosts, matchFrontages, namedStreets, packNamedStreets } from './lib/storefronts.ts';
import { placeSitters } from './lib/sitters.ts';
import { buildStadiums, onStadiumSite, type StadiumBuild } from './lib/stadiums.ts';
import { meshEncoderReady, packMeshLayer, type SectionSink } from './lib/meshpack.ts';
import { MeshoptSimplifier } from 'meshoptimizer/simplifier';
import { buildCollision, COLLISION_BUILDING, COLLISION_GROUND, COLLISION_ROAD, COLLISION_SOLID, COLLISION_TERRAIN, COLLISION_WALL, collisionReady, writeColliders, type CollisionBound, type CollisionBuild, type CollisionPiece } from './lib/collision.ts';
import { auditGrades } from './lib/grades.ts';
import { seatRegionI90 } from './lib/i90cut.ts';
import { BinWriter, packDeltas, type Section } from './lib/binpack.ts';
import type { StreetNetwork } from './lib/streets.ts';
import { buildTables } from './lib/tables.ts';
import { bakeScenery, packScenery, type SceneryCell, type SceneryTileView } from './lib/scenery.ts';
import { placeEncampments } from './lib/encampments.ts';
import { decodeTables, type TablesMeta } from '../src/tables.ts';
import { FeatureLog } from './lib/fidelity.ts';

/**
 * Terrain ground classes, 2 bits per cell in map.bin (src/materials.ts GROUND_COLORS paints them).
 * Lawn is the residential yard/front-garden class: Seattle's house blocks are lawns and hedges,
 * not the downtown pavement slab the old three-class map painted them.
 */
const enum Ground { Urban = 0, Park = 1, Water = 2, Lawn = 3 }

/** Slopes steeper than this (rise/run) are greenbelt: Seattle's bluffs are ivy and trees, not dirt. */
const GREENBELT_SLOPE = 0.42;

/** A block this house-dominated is residential ground (see residentialLand in city.ts). */
const LAWN_SCORE = 0.5;
/** Lawns start this far (m) outside the walk edge; the walk mesh covers the boundary cells. */
const LAWN_SETBACK = 0.3;

/**
 * Land, water, greenbelt and the house-block yards. `lid`: rebuilt freeway lids (structures.ts),
 * whose edges are retaining walls, not greenbelt. `walk`: the street field's RGBA8 sidewalk SDF
 * channel, in the same 128 + m/0.05 encoding the terrain shader samples. `lots`: cells inside a
 * mapped surface parking lot, never yard.
 */
function classifyGround(parks: Ring[], terrain: Float32Array, lid: Uint8Array, land: ResidentialLand, walk: Uint8Array, lots: Uint8Array): Uint8Array {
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
  // House-block yards and front gardens. The residential context (city.ts) reads the block's
  // building mix; the sidewalk SDF keeps the parking strip, curb cuts and driveway aprons paved,
  // and mapped driveways, parking aisles and surface lots cut the lawn where they run between houses.
  for (let r = 1; r < ROWS - 1; r++) {
    for (let c = 1; c < COLS - 1; c++) {
      const k = r * COLS + c;
      if (cls[k] !== Ground.Urban || lid[k] || lots[k]) continue;
      if ((walk[k * 4 + 1] - 128) * 0.05 < LAWN_SETBACK) continue;
      const x = X0 + c * CELL;
      const z = Z0 + r * CELL;
      if (land.paved(x, z)) continue;
      // Commercial frontages stay paved: 34th Ave's two blocks of shops are not front gardens.
      if (land.shops(x, z) > SHOPFRONT_AREA) continue;
      if (land.zoned(x, z) || land.score(x, z) >= LAWN_SCORE) cls[k] = Ground.Lawn;
    }
  }
  return cls;
}

/** Mark every 2 m cell whose centre lies inside a water ring: trunks never stand in a pond. */
function blockRing(mask: Uint8Array, ring: Ring) {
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
      if (pointInRing(X0 + c * CELL, Z0 + r * CELL, ring)) mask[r * COLS + c] = 1;
    }
  }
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
  key: string;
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
  /** Vertex count across all tiles (the position planes are this long). */
  total: number;
}

/** Stream tiles: 500 m squares, shared with src/streamtiles.ts (RESIDENT_RADIUS 800 m there). */
const TILE = 500;
const RESIDENT_RADIUS = 800;
/**
 * Whole-map coarse terrain in map.bin: every DETAIL_PER_COARSE-th node of the 2 m grid. Exact
 * samples, never averaged, so a detailed tile's crop and its unloaded neighbours' coarse chunk
 * share every boundary vertex height.
 */
const COARSE_CELL = 8;
const DETAIL_PER_COARSE = COARSE_CELL / CELL;
/** Whole-map ground class: unloaded tiles' vertex colours, and the vector map's park outlines. */
const GROUND_CELL = 4;
const GROUND_STEP = GROUND_CELL / CELL;
/**
 * Whole-map shoreline heights: the water shader's foam and depth tint (the vector map's coast is
 * contoured from the same terrain at the same level, MAP_WATER_LEVEL).
 * One byte per 2 m cell, SHORE_STEP metres from SHORE_BASE, clamped above 27.9 m (everything
 * higher is land and gzips away). Mirrored by src/map.ts.
 */
const SHORE_BASE = -4;
const SHORE_STEP = 0.125;
/**
 * Collision triangles per trimesh. Rapier builds a BVH when a trimesh collider is created; each
 * collider is one loader job in the page, so a group stays a few milliseconds even on a phone.
 * Groups are connected components where they fit (one building each where possible), so a seam
 * rarely splits a solid's walls.
 */
const COLLIDER_TRIS = 2500;
/** One tile payload: header JSON describing the sections, then the 4-byte aligned binary. */
interface TileHeader {
  id: string;
  x: number;
  z: number;
  /** `lod`: the layer's simplified triangles over the same vertices, within `error` m (tileLod). */
  layers: Record<string, { pos: Section; col: Section; attr?: Section; idx: Section; lod?: Section & { error: number }; min: number[]; scale: number[] }>;
  /** The tile's collision mesh: COLLISION_WORDS Int32 per trimesh collider (src/meshpack.ts). */
  collision?: Section;
  field?: Section & { cols: number; rows: number };
  kind?: Section & { cols: number; rows: number };
  /** The tile's own 2 m heights, row-major with a one-cell halo (see tileCrop). */
  heights?: Section & { cols: number; rows: number; x0: number; z0: number };
  /** The tile's own ground class, one byte per 2 m cell over the crop. */
  ground?: Section & { cols: number; rows: number; x0: number; z0: number };
  /** Crop cells cut out of the chunk and its collider (the region's I-90 tunnel mouths). */
  holes?: number[];
  /**
   * Where water stands over the ground (watertable.ts), one byte per 2 m cell over the crop: 0 dry,
   * else 1 + the index in `levels` of its surface (m). Only tiles with water carry it.
   */
  water?: Section & { cols: number; rows: number; x0: number; z0: number; levels: number[] };
  /**
   * With holes, the tile's ground collision mesh in place of a heightfield (which cannot leave a
   * cell out): COLLISION_WORDS Int32 per trimesh collider, like `collision`.
   */
  groundCollision?: Section;
  /** Storefront lettering runs (storefrontkit.ts packRuns; src/lettering.ts reads them). */
  letters?: { lines: number; origin: Section; line: Section; ink: Section; kind: Section; glyph: Section };
  /** The tile's traced-sign fields, one byte per texel (storefrontkit.ts pageArt). */
  art?: Section & { width: number; height: number };
  /** Instance matrices and colours of the prop cells centred in the tile (scripts/lib/scenery.ts). */
  scenery?: SceneryTileView;
}

/** One tile's 2 m terrain crop, in detail-grid cells plus its world origin. */
interface TileCrop { c0: number; r0: number; c1: number; r1: number; cols: number; rows: number; x: number; z: number }

/**
 * The 2 m crop of one 500 m tile, edges snapped to the coarse 8 m lattice so a detailed tile and
 * its unloaded neighbours' 8 m chunks meet at exactly the same boundary vertices. That lets the
 * crop stick up to half a coarse cell past the tile rect; consecutive tiles share the edge row.
 * The heights carry one extra halo cell for the chunk's edge normals (see packTile).
 */
function tileCrop(i: number, j: number): TileCrop | null {
  const clampC = (v: number) => Math.max(0, Math.min(COLS - 1, v));
  const clampR = (v: number) => Math.max(0, Math.min(ROWS - 1, v));
  const c0 = clampC(Math.round((i * TILE - X0) / COARSE_CELL) * DETAIL_PER_COARSE);
  const c1 = clampC(Math.round(((i + 1) * TILE - X0) / COARSE_CELL) * DETAIL_PER_COARSE);
  const r0 = clampR(Math.round((j * TILE - Z0) / COARSE_CELL) * DETAIL_PER_COARSE);
  const r1 = clampR(Math.round(((j + 1) * TILE - Z0) / COARSE_CELL) * DETAIL_PER_COARSE);
  if (c1 <= c0 || r1 <= r0) return null;
  return { c0, r0, c1, r1, cols: c1 - c0 + 1, rows: r1 - r0 + 1, x: X0 + c0 * CELL, z: Z0 + r0 * CELL };
}

/**
 * The collision mesh of a crop with holes: the 2 m ground the runtime's heightfield would be,
 * quantized the same way, minus the hole cells, simplified within COLLISION_TERRAIN. The crop's
 * edge and every hole's rim stay where they are, so the mesh meets its neighbours' heightfields
 * and the region's portal headwalls exactly.
 */
function holedGround(crop: TileCrop, heights: Uint16Array, holes: Uint8Array, y0: number, yScale: number): CollisionPiece {
  const { c0, r0, cols, rows } = crop;
  const pos = new Float32Array(cols * rows * 3);
  const pin = new Uint8Array(cols * rows);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const v = r * cols + c;
      pos[v * 3] = X0 + (c0 + c) * CELL;
      pos[v * 3 + 1] = y0 + heights[(r0 + r) * COLS + c0 + c] * yScale;
      pos[v * 3 + 2] = Z0 + (r0 + r) * CELL;
      if (r === 0 || c === 0 || r === rows - 1 || c === cols - 1) pin[v] = 1;
    }
  }
  const idx: number[] = [];
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c;
      if (holes[(r0 + r) * COLS + c0 + c]) {
        pin[a] = pin[a + 1] = pin[a + cols] = pin[a + cols + 1] = 1;
        continue;
      }
      idx.push(a, a + cols, a + 1, a + 1, a + cols, a + cols + 1);
    }
  }
  const built = buildCollision([{ pos, idx, bound: COLLISION_TERRAIN, lockVertex: (v) => pin[v] === 1 }], () => 'ground', COLLIDER_TRIS);
  const piece = built.pieces[0];
  console.log(`holed ground @ ${crop.x},${crop.z}: ${built.sourceTriangles} tris -> ${piece.triangles} in ${piece.colliders.length} colliders`);
  return piece;
}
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
  const groups: { key: string; tris: number[]; used: number[] }[] = [];
  let total = 0;
  for (const [key, tris] of byTile) {
    const used: number[] = [];
    for (const t of tris) {
      for (let k = 0; k < 3; k++) {
        const v = idx[t + k];
        if (remap[v] < 0) remap[v] = used.push(v) - 1;
      }
    }
    for (const v of used) remap[v] = -1;
    groups.push({ key, tris, used });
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

  for (const { key, tris, used } of groups) {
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
    tiles.push({ key, v: vbase, n, i: ibase, c: tris.length * 3, min: origin, scale });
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
    total: vbase,
  };
}

/** Core and region street networks in one table, with the region's name indices shifted. */
function mergeStreets(core: StreetNetwork, region: StreetNetwork): StreetNetwork {
  const offset = core.names.length;
  return {
    names: [...core.names, ...region.names],
    roads: [...core.roads, ...region.roads.map((road) => (road.n < 0 ? road : { ...road, n: road.n + offset }))],
  };
}

/** Terrain below this (m) is water on the maps: the 2 m shore cells the water shader also reads. */
const MAP_WATER_LEVEL = 0.8;
/** Past the region, the full map's widest view (a wide screen fitting the region's height) still
 * shows this much more; it repeats the region's edge land and water, as the map always has. */
const MAP_EXTEND = 6000;
/**
 * Map buildings are merged per block: footprints closed by this many 2 m cells (8 m) before they
 * are outlined. Single footprints cost ~450 KB gzip; merged blocks fit the ~300 KB map budget.
 */
const MAP_BUILDING_CLOSE = 4;

/** Morphological closing (square, `r` cells) of a 0/1 raster on the core grid. */
function closeCells(raw: Uint8Array, r: number): Uint8Array {
  const pass = (src: Uint8Array, dilate: boolean, step: number, n: number, lines: number, stride: number) => {
    const out = new Uint8Array(src.length);
    for (let line = 0; line < lines; line++) {
      for (let i = 0; i < n; i++) {
        let v = dilate ? 0 : 1;
        for (let d = -r; d <= r && v === (dilate ? 0 : 1); d++) {
          const k = i + d;
          const s = k < 0 || k >= n ? 0 : src[line * stride + k * step];
          v = dilate ? s : s & v;
        }
        out[line * stride + i * step] = v;
      }
    }
    return out;
  };
  // Rows (step 1 along a row of COLS), then columns (step COLS along a column of ROWS).
  const morph = (src: Uint8Array, dilate: boolean) => pass(pass(src, dilate, 1, COLS, ROWS, COLS), dilate, COLS, ROWS, COLS, 1);
  return morph(morph(raw, true), false);
}

/**
 * The vector map's sources: water from the core's 2 m terrain and the region's ground (its
 * seabed: the Sound, and the lakes with their islands left out), parks from the ground class,
 * buildings from the undilated footprints merged per block, and the merged street network.
 */
function vectorInput(terrain: Float32Array, ground: Uint8Array, footprints: Uint8Array, region: RegionBuild | null, streets: StreetNetwork): VectorMapInput {
  const core = { x0: X0, z0: Z0, x1: X1, z1: Z1 };
  const area = region
    ? { x0: Math.min(X0, REG_X0), z0: Math.min(Z0, REG_Z0), x1: Math.max(X1, REG_X1), z1: Math.max(Z1, REG_Z1) }
    : core;
  const bounds = { x0: area.x0 - MAP_EXTEND, z0: area.z0 - MAP_EXTEND, x1: area.x1 + MAP_EXTEND, z1: area.z1 + MAP_EXTEND };
  const clampTo = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  // Both rasters below share the terrain's 2 m node lattice; the 4 m fields read every other node.
  const water: VectorField = {
    cell: 4, x0: X0, z0: Z0, tolerance: 3, minArea: 40, bounds,
    at(i, j) {
      const x = X0 + i * 4;
      const z = Z0 + j * 4;
      // Clamped to ±2 m so a contour crossing sits between its nodes, not hard against the seabed one.
      if (x >= X0 && x <= X1 && z >= Z0 && z <= Z1) return clampTo(MAP_WATER_LEVEL - terrain[j * 2 * COLS + i * 2], -2, 2);
      if (!region) return -1;
      return clampTo(SEABED + 0.3 - region.groundAt(clampTo(x, area.x0, area.x1), clampTo(z, area.z0, area.z1)), -2, 2);
    },
  };
  const coreCell = (raw: Uint8Array, value: number, step: number): VectorField['at'] => (i, j) => {
    const c = i * step;
    const r = j * step;
    return c >= 0 && r >= 0 && c < COLS && r < ROWS && raw[r * COLS + c] === value ? 1 : -1;
  };
  return {
    bounds,
    layers: {
      water,
      park: { cell: 4, x0: X0, z0: Z0, tolerance: 4, minArea: 150, bounds: core, at: coreCell(ground, Ground.Park, 2) },
      building: { cell: CELL, x0: X0, z0: Z0, tolerance: 4, minArea: 150, bounds: core, at: coreCell(closeCells(footprints, MAP_BUILDING_CLOSE), 1, 1) },
    },
    roads: streets.roads,
  };
}

/**
 * Region tiles are 300 m, so a freeway view crosses dozens of them per layer. Tiles are merged into
 * draw units of this size (m): the whole region costs a handful of draws instead of 1,400, and the
 * unit bounds still frustum cull and obey each layer's draw range.
 */
const REGION_UNIT = 1500;
/**
 * Region layers that ship smooth normals: the ground, and the barriers, whose shared vertices
 * round their profile. Decks, markings, structures and the stadiums are flat-shaded in the page.
 */
const REGION_SMOOTH: Record<string, true> = { ground: true, walls: true };
/** How far each colliding region layer's collision mesh may depart from what it draws. */
const REGION_COLLISION: Record<string, CollisionBound> = { ground: COLLISION_GROUND, roads: COLLISION_ROAD, walls: COLLISION_WALL, stadiums: COLLISION_SOLID };
/** The region's own tiling (scripts/lib/highways.ts packs and picks colliding tiles on it). */
const REGION_TILE = 300;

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

/** The four heavy core layers, in the order the runtime adds them. */
type CoreLayer = 'buildings' | 'marks' | 'decks' | 'landmarks';
const CORE_LAYERS: CoreLayer[] = ['buildings', 'marks', 'decks', 'landmarks'];

/**
 * Error bound (m) of a tile layer's simplified triangles, which a tier that cannot resolve the
 * full meshes draws from far enough away (RenderTier.farLodAngle: from ~455 m on a phone). Colour
 * and facade changes count against it, so walls keep their window grid, kind and wall height.
 * Seams stay seams (no 'Permissive'): the page computes normals from the full triangles, so a
 * collapse across a crease would light the simplified faces with the wrong normals.
 */
const TILE_LOD_ERROR = 1;
/**
 * The layers that ship simplified triangles. Landmarks are left out: they are flat-shaded triangle
 * soups, all seams, and keep 95% of their triangles.
 */
const TILE_LOD_LAYERS: CoreLayer[] = ['buildings', 'decks', 'marks'];
/** Facade attribute weights against TILE_LOD_ERROR: u, v (m along the wall), seed (0..65), kind + 16 × wall height. */
const TILE_LOD_FACADE = [0.1, 0.1, 1, 10];
const tileLodTriangles = new Map<CoreLayer, { full: number; lod: number }>();

/** One tile layer simplified within TILE_LOD_ERROR: indices into the tile's own vertices. */
function tileLod(name: CoreLayer, pos: Int16Array, rec: TileRecord, col: Uint8Array, attr: Uint16Array | undefined, idx: Uint16Array | Uint32Array): Uint16Array | Uint32Array {
  const n = rec.n;
  const stride = attr ? 7 : 3;
  const p = new Float32Array(n * 3);
  const a = new Float32Array(n * stride);
  for (let v = 0; v < n; v++) {
    for (let k = 0; k < 3; k++) {
      p[v * 3 + k] = (pos[k * n + v] + 32768) * rec.scale[k] + rec.min[k];
      a[v * stride + k] = col[v * 3 + k] / 255;
    }
    if (!attr) continue;
    a[v * 7 + 3] = attr[v * 4] / 10;
    a[v * 7 + 4] = attr[v * 4 + 1] / 10;
    a[v * 7 + 5] = attr[v * 4 + 2] / 1000;
    a[v * 7 + 6] = attr[v * 4 + 3];
  }
  const weights = attr ? [1, 1, 1, ...TILE_LOD_FACADE] : [1, 1, 1];
  const [out] = MeshoptSimplifier.simplifyWithAttributes(Uint32Array.from(idx), p, 3, a, stride, weights, null, 0, TILE_LOD_ERROR, ['ErrorAbsolute']);
  const count = tileLodTriangles.get(name) ?? { full: 0, lod: 0 };
  count.full += idx.length / 3;
  count.lod += out.length / 3;
  tileLodTriangles.set(name, count);
  return idx instanceof Uint16Array ? Uint16Array.from(out) : out;
}

/**
 * Pack one 500 m stream tile: uint32 header length + JSON header, then the 4-byte aligned
 * binary holding this tile's slice of every core layer and its street-field/kind crop. The
 * header's section offsets are relative to the binary, so the client decodes from one buffer
 * without copying.
 */
function packTile(
  id: string,
  i: number,
  j: number,
  packs: Partial<Record<CoreLayer, PackedLayer>>,
  collision: CollisionPiece | undefined,
  streetField: { field: Uint8Array; kind: Uint8Array },
  heights: Uint16Array,
  quant: { y0: number; yScale: number },
  ground: Uint8Array,
  holes: Uint8Array | null,
  runs: LetterRun[] | undefined,
  art: ArtPage | undefined,
  scenery: SceneryCell[] | undefined,
  water: WaterTable,
): { payload: Buffer; collisionBytes: number; letterBytes: number } {
  const writer = new BinWriter();
  const header: TileHeader = { id, x: i * TILE, z: j * TILE, layers: {} };
  for (const name of CORE_LAYERS) {
    const packed = packs[name];
    const rec = packed?.tiles.find((t) => t.key === `${i},${j}`);
    if (!packed || !rec) continue;
    const n = rec.n;
    // Planar x, then y, then z for this tile's copied vertices, delta-packed like the old core.
    const pos = new Int16Array(n * 3);
    pos.set(packed.pos.subarray(rec.v, rec.v + n), 0);
    pos.set(packed.pos.subarray(packed.total + rec.v, packed.total + rec.v + n), n);
    pos.set(packed.pos.subarray(2 * packed.total + rec.v, 2 * packed.total + rec.v + n), 2 * n);
    const posPacked = packDeltas(pos);
    const idx = packed.idx.subarray(rec.i, rec.i + rec.c);
    const idxPacked = packDeltas(idx);
    const col = packed.col.subarray(rec.v * 3, (rec.v + n) * 3);
    const attr = packed.attr?.subarray(rec.v * 4, (rec.v + n) * 4);
    // A layer whose simplification removes nothing ships no copy.
    const simplified = TILE_LOD_LAYERS.includes(name) ? tileLod(name, pos, rec, col, attr, idx) : null;
    const lod = simplified && simplified.length < idx.length ? packDeltas(simplified) : null;
    header.layers[name] = {
      pos: writer.add(`${name}.pos`, posPacked.data, posPacked.packed),
      col: writer.add(`${name}.col`, col),
      ...(attr ? { attr: writer.add(`${name}.attr`, attr) } : {}),
      idx: writer.add(`${name}.idx`, idxPacked.data, idxPacked.packed),
      ...(lod ? { lod: { ...writer.add(`${name}.lod`, lod.data, lod.packed), error: TILE_LOD_ERROR } } : {}),
      min: rec.min,
      scale: rec.scale,
    };
  }
  let collisionBytes = 0;
  if (collision) {
    const table = writeColliders('collision', collision.colliders, (name, data) => {
      collisionBytes += data.length;
      return writer.add(name, data).offset;
    });
    header.collision = writer.add('collision', table);
    collisionBytes += table.byteLength;
  }
  // The tile's own ground: the 2 m detail chunk's heights (with a one-cell halo so edge normals
  // are the same central differences the whole-grid mesh computed) and ground class. Bounds snap
  // to the coarse lattice (tileCrop); the street rasters below use the same rect so the shader's
  // street surface lines up with the chunk's vertices.
  const crop = tileCrop(i, j);
  if (crop) {
    const { c0, r0, cols, rows } = crop;
    const hc = cols + 2;
    const hr = rows + 2;
    const hq = new Uint16Array(hc * hr);
    for (let r = 0; r < hr; r++) {
      const sr = Math.max(0, Math.min(ROWS - 1, r0 + r - 1)) * COLS;
      const dr = r * hc;
      for (let c = 0; c < hc; c++) hq[dr + c] = heights[sr + Math.max(0, Math.min(COLS - 1, c0 + c - 1))];
    }
    const heightsPacked = packDeltas(hq);
    header.heights = {
      ...writer.add('heights', heightsPacked.data, heightsPacked.packed),
      cols: hc, rows: hr, x0: X0 + (c0 - 1) * CELL, z0: Z0 + (r0 - 1) * CELL,
    };
    const classes = new Uint8Array(cols * rows);
    for (let r = 0; r < rows; r++) {
      classes.set(ground.subarray((r0 + r) * COLS + c0, (r0 + r) * COLS + c0 + cols), r * cols);
    }
    header.ground = { ...writer.add('ground', classes), cols, rows, x0: crop.x, z0: crop.z };
    // The water sensor's crop, on the ground class's cells.
    const wet = new Uint8Array(cols * rows);
    let any = false;
    for (let r = 0; r < rows; r++) {
      const row = water.cells.subarray((r0 + r) * COLS + c0, (r0 + r) * COLS + c0 + cols);
      wet.set(row, r * cols);
      any ||= row.some((v) => v > 0);
    }
    if (any) header.water = { ...writer.add('water', wet), cols, rows, x0: crop.x, z0: crop.z, levels: water.levels };
    // Cells cut out under the region's I-90 tunnel mouths (i90cut.ts), indexed over the crop's
    // (cols - 1) x (rows - 1) cells: the runtime leaves them out of the chunk, and its ground
    // collides as the mesh built here instead of a heightfield.
    if (holes) {
      const list: number[] = [];
      for (let r = 0; r < rows - 1; r++) {
        for (let c = 0; c < cols - 1; c++) if (holes[(r0 + r) * COLS + c0 + c]) list.push(r * (cols - 1) + c);
      }
      if (list.length) {
        header.holes = list;
        const piece = holedGround(crop, heights, holes, quant.y0, quant.yScale);
        const table = writeColliders('ground', piece.colliders, (name, data) => {
          collisionBytes += data.length;
          return writer.add(name, data).offset;
        });
        header.groundCollision = writer.add('groundCollision', table);
        collisionBytes += table.byteLength;
      }
    }
  }
  // The terrain shader's street surface, as the interleaved RGBA sampler input, cut to the same
  // rect as the detail crop (the chunk's edge vertices sample the shared cell exactly).
  if (crop) {
    const { c0, r0, cols, rows } = crop;
    const field = new Uint8Array(cols * rows * 4);
    const kind = new Uint8Array(cols * rows * 4);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const src = ((r0 + r) * COLS + c0 + c) * 4;
        const dst = (r * cols + c) * 4;
        for (let k = 0; k < 4; k++) {
          field[dst + k] = streetField.field[src + k];
          kind[dst + k] = streetField.kind[src + k];
        }
      }
    }
    header.field = { ...writer.add('field', field), cols, rows };
    header.kind = { ...writer.add('kind', kind), cols, rows };
  }
  // Storefront lettering (a few bytes a letter) and the traced signs' art page.
  let letterBytes = 0;
  if (runs?.length) {
    const p = packRuns(runs);
    letterBytes = p.origin.byteLength + p.line.byteLength + p.ink.byteLength + p.kind.byteLength + p.glyph.byteLength;
    header.letters = {
      lines: runs.length, origin: writer.add('letters.origin', p.origin), line: writer.add('letters.line', p.line),
      ink: writer.add('letters.ink', p.ink), kind: writer.add('letters.kind', p.kind), glyph: writer.add('letters.glyph', p.glyph),
    };
  }
  if (art) header.art = { ...writer.add('art', art.bytes), width: art.width, height: art.height };
  if (scenery) header.scenery = packScenery(scenery, writer);
  const head = Buffer.from(JSON.stringify(header));
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32LE(head.length, 0);
  const pad = Buffer.alloc((4 - ((4 + head.length) % 4)) % 4);
  return { payload: Buffer.concat([prefix, head, pad, writer.buffer()]), collisionBytes, letterBytes };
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
  // Islands and marsh inside a lake are inner rings of its multipolygon: their terrain stays, and
  // the lake plane covers only the part of them that really lies below the surface.
  const lakeHoles = ringMask(waterHoles(osm));
  let lakeArea = 0;
  for (let k = 0; k < terrain.length; k++) {
    if (!lakeCells[k] || lakeHoles[k]) continue;
    terrain[k] = SEABED;
    lakeArea++;
  }
  console.log(`lakes: ${lakes.length} lake-level polygons, ${lakeArea} cells dropped to the lake bed`);

  const byId = new Map(osm.ways.map((w) => [w.id, w]));
  const parks = parkRings(osm.ways, osm.relations, byId, osm.nodes);
  const tubes = buildTubes(osm.ways, osm.nodes, parks);
  const underground = new Set(tubes.map((t) => t.way));
  const roads = buildRoads(osm.ways, osm.nodes).filter((r) => !underground.has(r.way));
  const beds = moveRoadbeds(terrain, roads);
  console.log(`roadbeds: ${beds.roads} roads moved off their OSM line carry their DEM roadbed, ${beds.cells} cells resampled`);
  const lids = raiseLids(terrain, tubes, roads);
  console.log(`tunnels: ${lids.tubes.length} tubes (${lids.tubes.filter((t) => t.lid).length} lidded), ${lids.cells} lid cells, raised up to ${lids.maxRaise.toFixed(1)} m, ${lids.portals.length} mouths`);
  const sunk = sinkCoveredFreeway(roads, terrain);
  console.log(`covered freeway: ${sunk.chains} chains profiled from their open ends, ${sunk.cells} cells cut, up to ${sunk.maxCut.toFixed(1)} m @ ${sunk.at}`);
  const coverSpans = spanCovers(roads, sunk.cut);
  const grounded = groundBridges(roads, terrain);
  const rough = roadRoughness(roads, terrain);
  const streetField = carveRoads(terrain, roads, lids.locked, lids.tubes);
  console.log(`street surface roughness: natural ${rough} → carved ${roadRoughness(roads, terrain)}`);
  console.log(`roads: ${roads.length} ways (${roads.filter((r) => r.bridge).length} bridges, ${grounded} OSM bridges on the ground, ${coverSpans} street spans over covered freeway), ${parks.length} parks`);

  const marks = new MeshData();
  const decks = new MeshData();
  // I-5 and its ramps: the walls and markings that must continue the region's at E Roanoke.
  const freeways = freewayRoads(roads);
  const crosswalks: { x: number; z: number; kind: string }[] = [];
  const deckGaps = buildStreetMesh(roads, marks, decks, freeways, crosswalks);
  const barrierAudit = buildCoreFreewayBarriers(roads, freeways, decks);
  console.log(
    `core freeway barriers: ${freeways.size} roads in the set, ${Math.round(barrierAudit.walls / 1000)}k tris, ` +
      `${barrierAudit.passes} re-layout passes (${barrierAudit.reopened} lane tris reopened); ` +
      `core freeway lane audit: ${Object.entries(barrierAudit.counts).map(([k, v]) => `${k} ${v}`).join(', ') || 'clear'} ` +
      `(${barrierAudit.left} live-lane barrier triangles)${barrierAudit.samples.length ? ` — ${barrierAudit.samples.join(' | ')}` : ''}`,
  );
  // Where no region continues past the map (north and west today), roads end at a barricade.
  console.log(`map-edge barricades: ${buildEdgeBarricades(roads, decks)}`);
  const streetIndex = new SegmentIndex();
  for (const r of roads) streetIndex.add(r);
  const portalCount = buildPortals(lids.portals, terrain, decks);
  const passageCount = buildPassages(lids.tubes, terrain, decks);
  const pierCount = buildPiers(roads, terrain, streetIndex, decks);
  const trussPanels = buildTrusses(roads, marks);
  const piers = osm.ways
    .filter((w) => w.tags.man_made === 'pier' || w.tags.man_made === 'breakwater')
    .map((w) => ({ ring: w.nodes.slice(0, -1).map((id) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p), tags: w.tags }))
    .filter((p) => p.ring.length >= 3);
  const seawall = buildSeawall(terrain, osm.ways, osm.nodes, decks, piers.map((p) => p.ring));
  console.log(`seawall: ${seawall.toFixed(0)} m`);
  console.log(`markings ${(marks.idx.length / 3 / 1000).toFixed(0)}k tris, decks ${(decks.idx.length / 3 / 1000).toFixed(1)}k tris (${portalCount} portals, ${passageCount} lit passages, ${pierCount} bridge piers, ${trussPanels} truss panels, ${deckGaps.openings} deck junction openings on ${deckGaps.runs} runs)`);

  // OSM ponds, reflecting pools and fountain basins on land (the bay comes from the DEM).
  // The Volunteer Park Reservoir is flagged so landmarks.ts gives it the 22-ft basin and
  // parapet walkway rather than a generic 0.35 m pool curb. A navigation cut (the Fremont Cut is
  // one closed water way) is the ship canal, not a pond: its water is the lake plane's, and a
  // pool curb across it would be both invisible and wrong.
  const poolRings: PoolRing[] = osm.ways
    .filter((w) => w.tags.natural === 'water' && w.tags.water !== 'canal' && w.tags.waterway !== 'canal'
      && w.nodes[0] === w.nodes[w.nodes.length - 1])
    .map((w) => ({
      ring: w.nodes.slice(0, -1).map((id) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p),
      reservoir: w.id === RESERVOIR_WAY,
    }))
    .filter((p) => p.ring.length >= 3 && Math.min(...p.ring.map(([x, z]) => sampleGrid(terrain, x, z))) > PROMENADE - 1);
  const poolAt = (x: number, z: number) => poolRings.some((p) => pointInRing(x, z, p.ring));
  // A footprint inside an inland water polygon is a pump house or utility whose OSM outline the
  // water covers; extruding it puts a building in the reservoir. Piers are not poolRings (the
  // filter above keeps only water above the promenade), so the waterfront keeps its sheds.
  const outsidePools = (f: { outer: Ring }) => {
    const ring = f.outer;
    return !poolAt(
      ring.reduce((s, p) => s + p[0], 0) / ring.length,
      ring.reduce((s, p) => s + p[1], 0) / ring.length,
    );
  };
  const collected = collectFootprints(osm.ways, osm.relations, osm.nodes, byId);
  const poolOutlines = collected.outlines.filter(outsidePools);
  const poolParts = collected.parts.filter(outsidePools);
  // Houseboats, floating homes and marina pontoons: their OSM footprint sits on the water, and the
  // building pipeline would extrude them from the lake bed. waterfront.ts builds them at the lake
  // surface instead. A `floating=yes` structure on dry land (a boatyard shed) stays a building.
  const floating: { id: number; ring: Ring; tags: Record<string, string> }[] = [];
  const floatRings: Ring[] = [];
  const centroidOnWater = (ring: Ring) => {
    let x = 0;
    let z = 0;
    for (const [px, pz] of ring) { x += px; z += pz; }
    return sampleGrid(terrain, x / ring.length, z / ring.length) <= LAKE_LEVEL - 0.5;
  };
  let outlines = poolOutlines.filter((f) => {
    if (isFloatingStructure(f.tags) && centroidOnWater(f.outer)) {
      floating.push({ id: f.id, ring: f.outer, tags: f.tags });
      floatRings.push(f.outer);
      return false;
    }
    return true;
  });
  const parts = poolParts.filter((p) => {
    if (isFloatingStructure(p.tags)) {
      if (!centroidOnWater(p.outer)) return true;
      floating.push({ id: p.id, ring: p.outer, tags: p.tags });
      return false;
    }
    // An untagged building:part of a floating home stands on that home's float.
    let x = 0;
    let z = 0;
    for (const [px, pz] of p.outer) { x += px; z += pz; }
    return !floatRings.some((ring) => pointInRing(x / p.outer.length, z / p.outer.length, ring));
  });
  const skippedInPools = collected.outlines.length + collected.parts.length - outlines.length - parts.length - floating.length;
  const skip = new Set(LANDMARK_BUILDING_NAMES);
  // The house-block context: the block footprint mix and the shop clusters, read once and shared
  // by the building styler, the ground class and the tree pass.
  const land = residentialLand(osm, outlines);
  // Measured heights, roof shapes and colours (MAP_FETCH=buildings pnpm map:fetch), keyed by the
  // footprint's centroid; without the file every building keeps its tags and estimates.
  const measuredFile = new URL(BUILDINGS_FILE, CACHE_DIR);
  const measured = existsSync(measuredFile) ? new BuildingIndex(decodeBuildings(await readFile(measuredFile)).records, project) : null;
  let matched = 0;
  if (measured) {
    for (const f of outlines) {
      f.data = measured.find(f.outer) ?? undefined;
      if (f.data) matched++;
    }
  }
  // Facade zones (scripts/lib/facades.ts): outlines cut into their buildings along parcel lines, and
  // each building's facade record (scripts/data/facades/).
  const facades = loadFacades();
  if (facades.problems.length) throw new Error(`scripts/data/facades/:\n  ${facades.problems.join('\n  ')}`);
  const facadeSplit = splitOutlines(outlines, facades.zones, project, (f) => parts.some((p) => pointInRing(...ringCentroid(p.outer), f.outer)));
  outlines = facadeSplit.outlines;
  // A recorded building drawn by its building:parts: each part wears the building's record.
  for (const p of parts) {
    const [px, pz] = ringCentroid(p.outer);
    const o = outlines.find((f) => f.facade?.record && pointInRing(px, pz, f.outer));
    if (o) p.facade = { ...o.facade!, host: o.id };
  }
  const facadeReport = facadeSplit.report;
  console.log(`facades: ${facades.zones.length} zones, ${facadeReport.outlines} outlines, ${facadeReport.split} cut into ${facadeReport.pieces} buildings by parcel, ${facadeReport.recorded} recorded`);
  // Commercial-zone storefronts (scripts/lib/storefronts.ts): every named business on its own
  // frontage, its sign, awning and shopfront from its zone's look records (scripts/data/storefronts/).
  const looks = loadZones();
  if (looks.problems.length) throw new Error(`scripts/data/storefronts/:\n  ${looks.problems.join('\n  ')}`);
  const businesses = collectBusinesses(osm, looks.zones);
  const shopStreets = namedStreets(osm);
  const fronts = matchFrontages(businesses, frontageHosts(outlines, parts), shopStreets, matchOverrides(looks.records));
  // Named shops from the POI passes: their buildings get shopfronts and painted signs, unless the
  // business now has its own frontage.
  const shopSigns = poiSigns(osm).filter((s) => !fronts.frontages.some((f) => Math.hypot(f.business.x - s.x, f.business.z - s.z) < 3));
  // Lumen Field and T-Mobile Park are built whole by stadiums.ts: their OSM blocks are skipped.
  const buildings = buildBuildings(
    outlines, parts, terrain, streetIndex, new StreetPoints(roads), land,
    (f) => skip.has(f.tags.name ?? '') || onStadiumSite(...ringCentroid(f.outer)), shopSigns,
    new Set(fronts.frontages.map((f) => f.run.host)), wallColoursOf(fronts.frontages, looks.records),
  );
  const glyphAtlas = buildGlyphAtlas();
  const kit = drawStorefronts(buildings.mesh, fronts.frontages, looks.records, glyphAtlas, terrain, buildings.hosts, buildings.grounds);
  // Lettering rides in the tile holding the middle of its line; traced fields in their tile's art page.
  const artPages = pageArt(buildings.mesh, kit.layers, kit.artVerts, tileKey);
  const tileRuns = new Map<string, LetterRun[]>();
  for (const run of kit.runs) {
    const key = tileKey(run.cx, run.cz);
    const list = tileRuns.get(key);
    if (list) list.push(run);
    else tileRuns.set(key, [run]);
  }
  console.log(
    `storefronts: ${businesses.length} businesses in ${looks.zones.length} zones, ${fronts.frontages.length} on a frontage, ${fronts.skipped.length} skipped as duplicates; ` +
      `${kit.drawn} drawn (${kit.recorded} from look records, ${kit.traced} with traced signs), ${kit.quads} quads, ` +
      `${kit.runs.length} lettering lines of ${kit.runs.reduce((n, r) => n + r.glyphs.length, 0)} glyphs, ${kit.layers.length} art fields on ${artPages.size} tile pages; ${glyphAtlas.summary}`,
  );
  // People sitting on the pilot blocks' sidewalks (sitters.ts); the runtime rolls who is there.
  const sitters = placeSitters(fronts.frontages, terrain, streetIndex);
  console.log(`sitters: ${sitters.spots.length / 8} spots${sitters.dropped.length ? `; dropped ${sitters.dropped.join(', ')}` : ''}`);
  const s = buildings.sources;
  console.log(
    `buildings: ${buildings.total} solids, ${(buildings.mesh.idx.length / 3 / 1000).toFixed(0)}k tris (${buildings.estimated} heights estimated, ${buildings.lifted} lifted over streets) ` +
      `from ${outlines.length} outlines + ${parts.length} parts, ${buildings.houses} houses, ${buildings.storefronts} storefronts, ` +
      `${shopSigns.length} shop signs, ${skippedInPools} skipped inside inland water; ` +
      (measured
        ? `${matched} outlines measured (${BUILDINGS_FILE}), heights from lidar ${s.lidar}, assessor ${s.assessor}, tags ${s.tagged}, estimated ${s.estimated}`
        : `${BUILDINGS_FILE} not fetched (MAP_FETCH=buildings pnpm map:fetch): heights from tags and estimates`),
  );
  // BUILDINGS_AUDIT=<file>: what was drawn for every addressed building, to check blocks against the real ones.
  if (process.env.BUILDINGS_AUDIT) await writeFile(process.env.BUILDINGS_AUDIT, JSON.stringify(buildings.audit));
  // Houseboats and marina pontoons float at the lake surface; the building pass never saw them.
  const houseboats = buildHouseboats(floating, marks);
  if (floating.length) console.log(`floating homes: ${houseboats} structures at the lake surface (${floating.filter((f) => !!f.tags.building).length} houseboats)`);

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
  // Volunteer Park and the chapel: their hand-built versions stand at the OSM outlines they
  // replace (see landmarks.ts). Black Sun is a node, so its OSM position comes straight from OSM.
  const parkWay = (id: number) => {
    const w = byId.get(id);
    return w ? wayRing(w, osm.nodes) : null;
  };
  const blackSunNode = osm.nodeTags.get(772402830) ? osm.nodes.get(772402830) : undefined;
  const park: ParkLandmarks = {
    conservatory: parkWay(PARK_LANDMARK_WAYS.conservatory),
    waterTower: parkWay(PARK_LANDMARK_WAYS.waterTower),
    blackSun: blackSunNode ?? null,
    chapel: parkWay(PARK_LANDMARK_WAYS.chapel),
    cemetery: parkWay(PARK_LANDMARK_WAYS.cemetery),
  };
  for (const [name, ring] of Object.entries(park)) {
    if (!ring) console.log(`landmarks: no OSM outline for ${name}, the hand-built version is skipped`);
  }
  // 3DEP bare earth: the troll's bank is laid back on it, and the grade audit reads it.
  const dem = await rawDem();
  await trollReady;
  const landmarks = buildLandmarks(terrain, piers, monorailLines, canStand, pioneer, poolRings, park, northSites(osm, roads), { mesh: buildings.mesh, dem });
  console.log(`landmarks: ${landmarks.names.join(', ')}`);

  // The park pass: footpaths, plazas, courts, playgrounds, furniture and the hand-built park sites.
  // Decals go to the street marks, solids to the landmarks layer; props and canopy ride in map.json.
  const footprintCells = footprintRaster(outlines, false);
  const parkPass = buildParks({ osm, byId, terrain, roads, streetIndex, footprints: footprintCells, poolAt, marks, solids: landmarks.mesh });
  for (const line of parkPass.log) console.log(`parks: ${line}`);

  // Surface parking lots are asphalt even on a house block (the Dick's lot on N 45th St was
  // lawn), and so is the walk under each Dick's canopy.
  const surfaceLots = new Uint8Array(ROWS * COLS);
  for (const w of osm.ways) {
    if (w.tags.amenity !== 'parking' || /^(underground|multi-storey|rooftop)$/.test(w.tags.parking ?? '')) continue;
    const ring = wayRing(w, osm.nodes);
    if (ring) blockRing(surfaceLots, ring);
  }
  for (const ring of dicksAprons()) blockRing(surfaceLots, ring);
  const ground = classifyGround(parks, terrain, lids.mask, land, streetField.field, surfaceLots);
  {
    const counts = [0, 0, 0, 0];
    for (let k = 0; k < ground.length; k++) counts[ground[k]]++;
    const pct = (n: number) => ((n / ground.length) * 100).toFixed(1);
    console.log(`ground: urban ${pct(counts[0])}%, park ${pct(counts[1])}%, water ${pct(counts[2])}%, lawn ${pct(counts[3])}% (${counts[3]} cells)`);
  }
  // The highway region outside AREA: roads, bridges, the tunnel, the lakes and their ground.
  // Built before the far field so far buildings inside REGION can stand on the region ground.
  const regionReady = existsSync(new URL('region-osm.json', CACHE_DIR)) && existsSync(new URL('region-dem.json', CACHE_DIR));
  const region: RegionBuild | null = regionReady ? await buildRegion(terrain, roads, lakes, ground) : null;
  console.log(region ? region.summary : 'region: SKIPPED, its data is not fetched (MAP_FETCH=region pnpm map:fetch)');
  // Lumen Field and T-Mobile Park stand in the core now, on its terrain and beside its streets,
  // but stay one deferred region layer: they draw to 8 km like the far masses around them, where
  // core tiles only draw near the taxi. The core building pass skipped the OSM blocks on their sites.
  const stadiums = region ? buildStadiums((x, z) => sampleGrid(terrain, x, z), roads) : null;
  if (stadiums) console.log(stadiums.summary);
  // The region's I-90 east of its cut (REGION_I90) runs over core ground: seat its ribbons in the
  // terrain and cut its mouths out of the tiles, before anything else stands on that terrain.
  const i90 = region ? seatRegionI90(terrain, region.roads, roads) : null;
  for (const line of i90?.lines ?? []) console.log(line);
  // Low-detail land and building masses around the playable map, so no direction shows open sea.
  const farReady = FAR_CACHE_FILES.every((f) => existsSync(new URL(f, CACHE_DIR)));
  const far = farReady ? await buildFarField(terrain, ground, region ?? undefined, measured ?? undefined) : null;
  console.log(far ? far.summary : 'far field: SKIPPED, its data is not fetched (MAP_FETCH=far pnpm map:fetch)');
  const occupied = footprintRaster([...outlines, ...parts], true);
  for (const { ring } of poolRings) blockRing(occupied, ring);
  if (i90) for (let k = 0; k < occupied.length; k++) occupied[k] |= i90.ribbon[k];
  const trees = placeTrees(osm, byId, roads, ground, occupied, streetIndex, terrain, land, parkPass.blocked);
  // Park trees were placed before the region existed; none may stand on its I-90.
  trees.push(...(i90 ? parkPass.trees.filter((t) => !i90.ribbon[Math.round((t.z - Z0) / CELL) * COLS + Math.round((t.x - X0) / CELL)]) : parkPass.trees));
  const { signs, signals, lamps, hydrants, bins } = placeFurniture(roads, osm.nodes, osm.nodeTags, terrain, streetIndex, freeways);
  bins.push(...parkPass.bins);
  // A park lamp within a few metres of a street light is the same light.
  const parkProps: number[] = [];
  for (let i = 0; i < parkPass.props.length; i += 6) {
    const [kind, x, , z] = parkPass.props.slice(i, i + 6);
    if (kind === Prop.Globe && lamps.some((l) => Math.hypot(l.x - x, l.z - z) < 4)) continue;
    parkProps.push(...parkPass.props.slice(i, i + 6));
  }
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
  // Dick's lots: the stall lines, painted after every terrain edit like the grates.
  console.log(`Dick's: ${dicksLotMarks(marks, terrain)} stall lines on ${dicksSites().length} lots`);
  console.log(`trees: ${trees.length}, signals: ${signals.length}, lamps: ${lamps.length}, signs: ${signs.length}, hydrants: ${hydrants.length}, bins: ${bins.length}`);
  // What the street rules drew, for the fidelity report (scripts/fidelity.ts); never shipped.
  const features = new FeatureLog();
  for (const t of trees) if (t.t !== 2) features.add('trees', t.t === 1 ? 'conifer' : 'broadleaf', t.x, t.z);
  for (const [cat, kind, list] of [['lights', 'cobra', lamps], ['signals', 'mast arm', signals], ['hydrants', 'hydrant', hydrants], ['bins', 'can', bins]] as const) {
    for (const p of list) features.add(cat, kind, p.x, p.z);
  }
  for (let i = 0; i < parkProps.length; i += 6) {
    const [kind, x, , z] = parkProps.slice(i, i + 6);
    if (kind === Prop.Bench || kind === Prop.Table) features.add('benches', kind === Prop.Bench ? 'bench' : 'table', x, z);
    else if (kind === Prop.Globe) features.add('lights', 'park globe', x, z);
  }
  for (const c of crosswalks) features.add('crosswalks', c.kind, c.x, c.z);
  const SURFACES = ['asphalt', 'pavers', 'concrete', 'alley'];
  for (const road of roads) {
    if (road.bridge || road.pts.length < 2) continue;
    const mid = road.pts[Math.floor(road.pts.length / 2)];
    const len = road.pts.reduce((s, p, i) => (i ? s + Math.hypot(p[0] - road.pts[i - 1][0], p[1] - road.pts[i - 1][1]) : 0), 0);
    features.add('roadSurface', SURFACES[surfaceOf(road.way.tags)], mid[0], mid[1], len);
  }
  // Every terrain edit is done: compare the street grades the car drives against the raw lidar.
  const grades = auditGrades(roads, terrain, dem);
  console.log(grades.summary);
  if (process.env.GRADE_DETAIL) console.log(grades.lines.join('\n'));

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
  // Whole-map coarse terrain: exact 8 m samples of the detail grid (a detailed tile's crop edges
  // sit on this lattice, so coarse and detail chunks share their boundary vertex heights), and
  // 4 m ground class. Both are all the unloaded city needs to draw.
  const CCOLS = Math.floor((COLS - 1) / DETAIL_PER_COARSE) + 2;
  const CROWS = Math.floor((ROWS - 1) / DETAIL_PER_COARSE) + 2;
  const coarse = new Uint16Array(CCOLS * CROWS);
  for (let r = 0; r < CROWS; r++) {
    const sr = Math.min(r * DETAIL_PER_COARSE, ROWS - 1) * COLS;
    for (let c = 0; c < CCOLS; c++) coarse[r * CCOLS + c] = heights[sr + Math.min(c * DETAIL_PER_COARSE, COLS - 1)];
  }
  const coarsePacked = packDeltas(coarse);
  core.add('heights', coarsePacked.data, coarsePacked.packed);
  const GCOLS = Math.floor(((COLS - 1) * CELL) / GROUND_CELL) + 1;
  const GROWS = Math.floor(((ROWS - 1) * CELL) / GROUND_CELL) + 1;
  const coarseGround = new Uint8Array(GCOLS * GROWS);
  for (let r = 0; r < GROWS; r++) {
    const sr = Math.min(r * GROUND_STEP, ROWS - 1) * COLS;
    for (let c = 0; c < GCOLS; c++) coarseGround[r * GCOLS + c] = ground[sr + Math.min(c * GROUND_STEP, COLS - 1)];
  }
  core.add('ground', packBits(coarseGround, 2));
  // Shoreline heights at the full 2 m resolution: the water shader's depth tint and foam follow
  // the real seawall. Everything above the highest water surface clamps to one value, so most of
  // the map gzips to a constant.
  const shore = new Uint8Array(terrain.length);
  for (let i = 0; i < terrain.length; i++) {
    const v = Math.round((terrain[i] - SHORE_BASE) / SHORE_STEP);
    shore[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  core.add('shore', shore);
  // ---------- deferred far field: own file, fetched after the first frame ----------
  // Both deferred files are draw units of meshopt-encoded streams (scripts/lib/meshpack.ts).
  await meshEncoderReady;
  const farBin = new BinWriter();
  const farSink: SectionSink = (name, data) => farBin.add(name, data);
  // The horizon ring is its own layer: its 60 km extent would coarsen the far ground's own
  // Int16 quantisation past the precision its stitched inner edge needs. The two ground layers
  // ship smooth normals; the buildings are flat-shaded in the page. The two ground layers also
  // ship simplified units (error bound in m, last field) for a tier that can't resolve the full grid
  // that far out (RenderTier.farLodAngle): the far ground is seen from a few hundred metres, the
  // horizon from 7 km on. Buildings are boxes already.
  const farParts: [string, FarLayer, boolean, boolean, number][] = far
    ? [['far', far.ground, true, true, 2], ['farBuildings', far.buildings, false, false, 0]]
    : [];
  if (far?.horizon) farParts.push(['farHorizon', far.horizon, false, true, 8]);
  const farLayers = farParts.map(([name, layer, receiveShadow, normals, error]) =>
    packMeshLayer(layer, { name, receiveShadow, normals, ...(error > 0 && { lod: { error } }) }, farSink));
  console.log(`far field LOD: ${farLayers.filter((l) => l.lod).map((l) => `${l.name} keeps ${Math.round(l.lod!.share * 100)}% of its triangles within ${l.lod!.error} m`).join(', ')}`);
  // ---------- deferred highway region: own file, fetched with the far field ----------
  const regionBin = new BinWriter();
  const regionSink: SectionSink = (name, data) => regionBin.add(name, data);
  const packedRegion: Pick<StadiumBuild, 'layer' | 'collideTiles'>[] = region ? region.layers.map((layer, i) => ({ layer, collideTiles: region.collideTiles[i] })) : [];
  if (stadiums) packedRegion.push(stadiums);
  const regionLayers = packedRegion.map(({ layer }) =>
    packMeshLayer(layer, {
      name: layer.name,
      receiveShadow: layer.receiveShadow,
      normals: REGION_SMOOTH[layer.name] === true,
      unitKey: (x0, z0, x1, z1) => `${Math.floor((x0 + x1) / 2 / REGION_UNIT)},${Math.floor((z0 + z1) / 2 / REGION_UNIT)}`,
    }, regionSink),
  );
  // The region's collision mesh: the colliding tiles of each layer, pieced on the region's own
  // 300 m tiling, after the draw units in region.bin.
  await collisionReady;
  const regionCollision = buildCollision(
    packedRegion.filter(({ collideTiles }) => collideTiles.length).map(({ layer, collideTiles }) => {
      const bound = REGION_COLLISION[layer.name];
      if (!bound) throw new Error(`region layer ${layer.name} collides but has no collision bound`);
      return { pos: layer.pos, idx: layer.idx, runs: collideTiles.map((t): [number, number] => [layer.tiles[t * 9], layer.tiles[t * 9 + 1]]), bound };
    }),
    (x, z) => `${Math.floor(x / REGION_TILE)},${Math.floor(z / REGION_TILE)}`,
    COLLIDER_TRIS,
  );
  let regionCollisionBytes = 0;
  const regionColliders = writeColliders('collision', regionCollision.pieces.flatMap((piece) => piece.colliders), (name, data) => {
    regionCollisionBytes += data.length;
    return regionBin.add(name, data).offset;
  });
  const regionCollisionTable = regionBin.add('collision', regionColliders);
  regionCollisionBytes += regionColliders.byteLength;
  const layerPacks: Partial<Record<CoreLayer, PackedLayer>> = {};
  for (const [name, mesh] of [['buildings', buildings.mesh], ['marks', marks], ['decks', decks], ['landmarks', landmarks.mesh]] as const) {
    if (mesh.empty) continue;
    layerPacks[name] = packLayer(mesh, name === 'buildings');
  }
  // The core's collision mesh, pieced by stream tile the way packLayer tiles what it draws.
  const coreCollision = buildCollision(
    ([[buildings.mesh, COLLISION_BUILDING], [decks, COLLISION_ROAD], [landmarks.mesh, COLLISION_ROAD]] as const).map(([mesh, bound]) => ({ pos: mesh.pos, idx: mesh.idx, runs: mesh.collisionRuns(), bound })),
    tileKey,
    COLLIDER_TRIS,
  );
  const corePieces = new Map(coreCollision.pieces.map((piece) => [piece.key, piece]));


  const spawn = spawnPoint(roads, pike);
  // The region's roads are not in `roads` (they are built and packed separately); the route graph
  // reads them so the freeways, ramps and exit stubs join the city at the 11 joinCore ends.
  const routes = buildRoutes(roads, osm, spawn, region?.roads ?? []);
  // Whole centimetres on route nodes and trees, tenths on node speeds and thousandths on tree sizes
  // and yaws are finer than anything procedural uses; tables.bin stores them as exact integers.
  const round = (v: number, places: number) => Math.round(v * places) / places;
  for (const node of routes.graph.nodes) {
    node[0] = round(node[0], 100);
    node[1] = round(node[1], 100);
    node[2] = round(node[2], 100);
  }
  routes.graph.speed = routes.graph.speed.map((v) => round(v, 10));
  for (const tree of trees) {
    tree.x = round(tree.x, 100);
    tree.y = round(tree.y, 100);
    tree.z = round(tree.z, 100);
    tree.s = round(tree.s, 1000);
    tree.r = round(tree.r, 1000);
  }
  // Lake Union and Portage Bay from the core, then Lake Washington, the ship canal and the cut.
  const allLakes = [...lakes, ...(region?.lakes ?? [])];
  // Sidewalks on a freeway's shoulder, at a jersey wall or deck edge, or on water: nobody walks them.
  const lakeBounds = lakes.map((ring) => ({ ring, ...ringBounds(ring) }));
  const walks = closeSidewalks(roads, terrain, freeways, (x, z, h) => h < MAP_WATER_LEVEL
    || (h < LAKE_LEVEL && lakeBounds.some((l) => x >= l.minX && x <= l.maxX && z >= l.minZ && z <= l.maxZ && pointInRing(x, z, l.ring))));
  console.log(
    `sidewalks: ${walks.closed} of ${walks.sides} street sides lose a stretch (${Math.round(walks.length)} m: freeway ${walks.by.freeway}, deck ${walks.by.deck}, water ${walks.by.water} sides)` +
      `${walks.where.length ? ` — ${walks.where.slice(0, 8).join(' | ')}` : ''}`,
  );
  if (process.env.SIDEWALK_AUDIT) for (const line of walks.where) console.log(`closed sidewalk: ${line}`);
  const streets = region ? mergeStreets(exportStreets(roads), region.streets) : exportStreets(roads);
  const signAtlas = buildSignAtlas([...new Set(signs.flatMap((sign) => sign.blades.map((blade) => blade.text)))]);
  const tablesBin = new BinWriter();
  const tables = buildTables({
    graph: routes.graph, places: routes.places, streets, trees, signals, lamps, hydrants, bins,
    terrain: { cols: COLS, rows: ROWS, cell: CELL, x0: X0, z0: Z0 },
  }, tablesBin);
  const tablesBytes = tablesBin.buffer();
  // The scenery and the encampments are placed from tables.bin as the page decodes it, so they
  // stand on the same numbers the runtime reads. Each 300 m prop cell rides in the stream tile that
  // holds its centre.
  const tablesMeta = { ...tables.meta, sections: tablesBin.sections, bytes: tablesBytes.length };
  // BinWriter names each section's array type as a plain string; it is one of BufferView's.
  const decoded = decodeTables(tablesMeta as TablesMeta, new Uint8Array(tablesBytes).buffer);
  const scenery = bakeScenery(trees, decoded.props, parkProps, TILE);
  const encampments = placeEncampments({
    net: decoded.streets,
    grid: decoded.lookup,
    footprints: footprintCells,
    terrain: { cols: COLS, rows: ROWS, cell: CELL, x0: X0, z0: Z0 },
    // Bilinear on the quantized 2 m grid, as a resident stream tile answers heightAt.
    heightAt: (x, z) => {
      const fx = Math.min(Math.max((x - X0) / CELL, 0), COLS - 1);
      const fz = Math.min(Math.max((z - Z0) / CELL, 0), ROWS - 1);
      const c = Math.min(Math.floor(fx), COLS - 2);
      const r = Math.min(Math.floor(fz), ROWS - 2);
      const tx = fx - c;
      const tz = fz - r;
      const k = r * COLS + c;
      const a = y0 + heights[k] * yScale, b = y0 + heights[k + 1] * yScale;
      const d = y0 + heights[k + COLS] * yScale, e = y0 + heights[k + COLS + 1] * yScale;
      return (a * (1 - tx) + b * tx) * (1 - tz) + (d * (1 - tx) + e * tx) * tz;
    },
  });
  const sceneryInstances = [...scenery.values()].flat().reduce((n, cell) => n + cell.groups.reduce((m, g) => m + g.matrices.length / 16, 0), 0);
  console.log(`scenery: ${sceneryInstances} instances in ${[...scenery.values()].flat().length} prop cells over ${scenery.size} tiles; encampments: ${encampments.sites.map((site) => site.states.map((state) => state.items.length).join('/')).join(', ')} items per sweep state`);
  // ---------- streamed core city: one small binary per 500 m tile ----------
  const tileDir = new URL('tiles/', OUT_DIR);
  await rm(tileDir, { recursive: true, force: true });
  await mkdir(tileDir, { recursive: true });
  // Every 500 m cell the heightfield touches, plus any mesh-bearing tile that reaches past it.
  const cells = new Set<string>();
  for (let j = Math.floor(Z0 / TILE); j <= Math.floor((Z0 + (ROWS - 1) * CELL) / TILE); j++) {
    for (let i = Math.floor(X0 / TILE); i <= Math.floor((X0 + (COLS - 1) * CELL) / TILE); i++) cells.add(`${i},${j}`);
  }
  for (const packed of Object.values(layerPacks)) {
    if (packed) for (const rec of packed.tiles) cells.add(rec.key);
  }
  for (const key of corePieces.keys()) cells.add(key);
  for (const key of [...tileRuns.keys(), ...artPages.keys(), ...scenery.keys()]) cells.add(key);
  const cellsSorted = [...cells].map((key) => key.split(',').map(Number)).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  const tileList: { id: string; x: number; z: number; bytes: number; terrain?: { x: number; z: number; cols: number; rows: number } }[] = [];
  let tileGzTotal = 0;
  let tileTerrainRaw = 0;
  let tileCollisionBytes = 0;
  const letterTiles: string[] = [];
  let letterRaw = 0;
  let letterGz = 0;
  let artGz = 0;
  // The water sensor's marks (watertable.ts): the bay wherever the ground is under sea level, the
  // lake-level water in its rings (Lake Union, Portage Bay, the ship canal and the region's lakes).
  const water = waterTable(terrain, [{ level: MAP_WATER_LEVEL, rings: [] }, { level: LAKE_LEVEL, rings: allLakes }]);
  console.log(`water table: ${water.cells.reduce((n, v) => n + (v ? 1 : 0), 0)} wet 2 m cells at ${water.levels.join(', ')} m`);
  for (const [i, j] of cellsSorted) {
    const id = `x${i}z${j}`;
    const runs = tileRuns.get(`${i},${j}`);
    const art = artPages.get(`${i},${j}`);
    const { payload, collisionBytes, letterBytes } = packTile(id, i, j, layerPacks, corePieces.get(`${i},${j}`), streetField, heights, { y0, yScale }, ground, i90?.holes ?? null, runs, art, scenery.get(`${i},${j}`), water);
    tileCollisionBytes += collisionBytes;
    if (runs || art) {
      // What lettering and traced art cost this tile on the wire, gzipped on their own.
      const p = runs ? packRuns(runs) : null;
      const runGz = p ? gzipSync(Buffer.concat([p.origin, p.line, p.ink, p.kind, p.glyph].map((a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength))), { level: 9 }).length : 0;
      const pageGz = art ? gzipSync(art.bytes, { level: 9 }).length : 0;
      letterRaw += letterBytes;
      letterGz += runGz;
      artGz += pageGz;
      letterTiles.push(`${id} ${runs?.length ?? 0} lines/${runs?.reduce((n, r) => n + r.glyphs.length, 0) ?? 0} glyphs ${(runGz / 1024).toFixed(1)} KB` +
        (art ? `, art ${art.width}x${art.height} (${art.layers} fields) ${(pageGz / 1024).toFixed(1)} KB` : ''));
    }
    const gz = gzipSync(payload, { level: 9 });
    await writeFile(new URL(`${id}.bin`, tileDir), payload);
    await writeFile(new URL(`${id}.bin.gz`, tileDir), gz);
    // The runtime builds this tile's chunk and collider from the crop's rect; the coarse chunks
    // it starts with derive their edges from the same rect.
    const crop = tileCrop(i, j);
    const terrain = crop ? { x: crop.x, z: crop.z, cols: crop.cols, rows: crop.rows } : undefined;
    if (crop) tileTerrainRaw += (crop.cols + 2) * (crop.rows + 2) * 2 + crop.cols * crop.rows;
    tileList.push({ id, x: i * TILE, z: j * TILE, bytes: gz.length, ...(terrain ? { terrain } : {}) });
    tileGzTotal += gz.length;
  }
  console.log(`tile LOD within ${TILE_LOD_ERROR} m: ${[...tileLodTriangles].map(([name, t]) => `${name} keeps ${Math.round((100 * t.lod) / t.full)}% of ${(t.full / 1000).toFixed(0)}k triangles`).join(', ')}`);
  console.log(`storefront lettering in tiles: ${(letterRaw / 1024).toFixed(0)} KB raw, ${(letterGz / 1024).toFixed(0)} KB gzip; art pages ${(artGz / 1024).toFixed(0)} KB gzip; ${letterTiles.join('; ')}`);

  const coreBytes = core.buffer();
  const farBytes = farBin.buffer();
  const regionBytes = regionBin.buffer();
  const meta = {
    terrain: { cols: COLS, rows: ROWS, cell: CELL, x0: X0, z0: Z0, y0, yScale },
    // The whole-map grids shipped in map.bin: coarse heights for unloaded tiles and the global
    // height sampler, ground class for unloaded tiles and shore heights for the water, all on world axes.
    coarse: { cols: CCOLS, rows: CROWS, cell: COARSE_CELL, x0: X0, z0: Z0 },
    ground: { cols: GCOLS, rows: GROWS, cell: GROUND_CELL, x0: X0, z0: Z0 },
    shore: { base: SHORE_BASE, step: SHORE_STEP },
    bytes: coreBytes.length,
    // Centimetre rounding keeps the polygons small; every lake plane is flat, so it cannot show.
    lakes: allLakes.map((ring) => ring.map(([x, z]) => [Math.round(x * 10) / 10, Math.round(z * 10) / 10])),
    lakeLevel: LAKE_LEVEL,
    // Raster sections only; the streamed geometry and street rasters live in map/tiles/.
    buffers: Object.fromEntries(Object.entries(core.sections).filter(([name]) => !name.includes('.'))),
    tiles: { size: TILE, list: tileList },
    far: farLayers.length ? farLayers : null,
    spawn,
    places: tables.places,
    // The route graph, streets, traffic and street-life graphs, their grids and the street props.
    tables: tablesMeta,
    signs,
    signAtlas: signAtlas.atlas,
    // The storefront glyph atlas (glyphs.bin): where each character's field sits, per sign font.
    glyphs: glyphAtlas.meta,
    sitters: sitters.spots,
    encampments,
    neighborhoods: NEIGHBORHOODS,
    monorail: landmarks.monorail,
    // Each Dick's place's lots (a drop-off in one pays a Deluxe) and the lines at its windows.
    dicks: dicksSites(),
    // The deferred highway region: geometry layers, the collision mesh, and the sparse props and
    // collider boxes.
    region: region
      ? { layers: regionLayers, collision: regionCollisionTable, signs: region.signs, lamps: region.lamps, blocks: far ? farBlocksClearOfRoads(far.blocks, region.roads) : [] }
      : null,
    // Building heights, roofs and colours (buildings.bin): USGS 3DEP lidar and USDA NAIP are public
    // domain; King County lets its assessor data be copied and redistributed but not sold.
    attribution: `© OpenStreetMap contributors (ODbL) · Elevation: USGS 3DEP${measured ? ' · Buildings: USGS 3DEP lidar, USDA NAIP, King County Assessor' : ''}${lookCredit(looks.zones)}`,
  };

  const json = Buffer.from(JSON.stringify(meta));
  const coreGz = gzipSync(coreBytes, { level: 9 });
  const jsonGz = gzipSync(json, { level: 9 });
  const tablesGz = gzipSync(tablesBytes, { level: 9 });
  const farGz = gzipSync(farBytes, { level: 9 });
  const regionGz = gzipSync(regionBytes, { level: 9 });
  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(new URL('map.bin', OUT_DIR), coreBytes);
  await writeFile(new URL('map.bin.gz', OUT_DIR), coreGz);
  await writeFile(new URL('map.json', OUT_DIR), json);
  await writeFile(new URL('map.json.gz', OUT_DIR), jsonGz);
  await writeFile(new URL('tables.bin', OUT_DIR), tablesBytes);
  await writeFile(new URL('tables.bin.gz', OUT_DIR), tablesGz);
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
  const vector = buildVectorMap(vectorInput(terrain, ground, footprintCells, region, streets));
  await writeFile(new URL('vector.bin', OUT_DIR), vector.bytes);
  await writeFile(new URL('vector.bin.gz', OUT_DIR), vector.gzip);
  console.log(vector.summary);
  await writeFile(new URL('signs.bin', OUT_DIR), signAtlas.bytes);
  await writeFile(new URL('signs.bin.gz', OUT_DIR), signAtlas.gzip);
  console.log(signAtlas.summary);
  await writeFile(new URL('glyphs.bin', OUT_DIR), glyphAtlas.bytes);
  await writeFile(new URL('glyphs.bin.gz', OUT_DIR), glyphAtlas.gzip);
  // The streets the storefront matcher fronts buildings on, for world:check's letters-off-street; the game never loads it.
  const namedBytes = packNamedStreets(shopStreets);
  await writeFile(new URL('named-streets.bin', OUT_DIR), namedBytes);
  await writeFile(new URL('named-streets.bin.gz', OUT_DIR), gzipSync(namedBytes, { level: 9 }));
  features.write(`${new Date().toISOString().slice(0, 16)}Z`);

  const mb = (n: number) => (n / 1e6).toFixed(2);
  const sectionMb = (section: Section) => {
    const bytes = section.type === 'Uint16Array' || section.type === 'Int16Array' ? 2 : section.type === 'Uint8Array' ? 1 : 4;
    return (section.length * bytes) / 1e6;
  };
  // The first drive is what must be on screen before the loading screen lifts: the index, the
  // heightfield/rasters, the lookup tables, and the 500 m tiles within RESIDENT_RADIUS of the
  // spawn (same rule src/streamtiles.ts applies at runtime).
  const tileDistance = (tile: { x: number; z: number }, x: number, z: number) =>
    Math.hypot(Math.max(tile.x - x, 0, x - (tile.x + TILE)), Math.max(tile.z - z, 0, z - (tile.z + TILE)));
  const resident = tileList.filter((tile) => tileDistance(tile, spawn.x, spawn.z) <= RESIDENT_RADIUS);
  const residentBytes = resident.reduce((sum, tile) => sum + tile.bytes, 0);
  const firstDrive = coreGz.length + jsonGz.length + tablesGz.length + residentBytes;
  const coarseGz = gzipSync(coarsePacked.data, { level: 9 }).length;
  console.log(`sizes core ${Object.entries(core.sections).map(([name, section]) => `${name}:${sectionMb(section).toFixed(2)}`).join(' ')}`);
  console.log(
    `terrain: ${mb(coarsePacked.data.length)} MB raw / ${mb(coarseGz)} MB gzip (whole ${CCOLS}x${CROWS} ${COARSE_CELL} m grid; ` +
      `the ${COLS}x${ROWS} 2 m detail rides in the tiles, ${mb(tileTerrainRaw)} MB raw)`,
  );
  console.log(
    `tiles: ${tileList.length} at ${TILE} m, ${mb(tileGzTotal)} MB gzip total (mean ${(tileGzTotal / 1024 / tileList.length).toFixed(0)} KB, ` +
      `max ${(Math.max(...tileList.map((t) => t.bytes)) / 1024).toFixed(0)} KB); ` +
      `resident ring ${resident.length} tiles ${mb(residentBytes)} MB gzip; deferred core ${mb(tileGzTotal - residentBytes)} MB gzip`,
  );
  console.log(`deferred: far.bin ${mb(farGz.length)} MB gzip, region.bin ${mb(regionGz.length)} MB gzip (fetched after the near ring)`);
  const collisionLine = (build: CollisionBuild, bytes: number) =>
    `${(build.sourceTriangles / 1000).toFixed(0)}k drawn tris -> ${(build.triangles / 1000).toFixed(0)}k in ${build.pieces.reduce((n, p) => n + p.colliders.length, 0)} colliders`
    + `${build.skirts ? ` (${(build.skirts / 1000).toFixed(0)}k skirt tris dropped)` : ''}, ${mb(bytes)} MB encoded`;
  console.log(`collision: core ${collisionLine(coreCollision, tileCollisionBytes)}; region ${collisionLine(regionCollision, regionCollisionBytes)}`);
  console.log(
    `wrote map.bin ${mb(coreBytes.length)} MB raw / ${mb(coreGz.length)} MB gzip; map.json ${mb(json.length)} / ${mb(jsonGz.length)} gzip; ` +
      `tables.bin ${mb(tablesBytes.length)} / ${mb(tablesGz.length)} gzip; ` +
      `first drive ${mb(firstDrive)} MB gzip (map.bin ${mb(coreGz.length)} + map.json ${mb(jsonGz.length)} + tables.bin ${mb(tablesGz.length)} + ${resident.length} resident tiles ${mb(residentBytes)}) ` +
      `in ${((performance.now() - t0) / 1000).toFixed(1)}s`,
  );
}

await main();
