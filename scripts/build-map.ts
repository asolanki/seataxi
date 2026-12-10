/**
 * Turns data/cache/{osm.json,dem-*.tif} into the game's map: public/map/{map.json,map.bin} plus gzip
 * siblings for the wire, a streamed core city under public/map/tiles/, the streets and route graph
 * in 2 km districts under districts/, the vector map under vector/ and the street-name blade atlases
 * under signs/ (both per 2 km district), and a deferred public/map/far.bin for the surroundings.
 *
 * Layers, in build order: terrain (3DEP, blurred) → roads (OSM, smoothed, carved
 * into the terrain) → street strips (roadway + curbs + sidewalks + markings) →
 * buildings (styled by district, window grids in the shader) → parks → landmarks
 * → trees and props.
 *
 * map.bin keeps only whole-map overview rasters (16 m terrain for global consumers and unloaded
 * tiles, 16 m ground class and shore heights), the lake rings and the route backbone. The
 * encampments are placed here in every sweep state (scripts/lib/encampments.ts, in map.json). The
 * minimap and the full map draw from the vector chunks (scripts/lib/mapvector.ts); the street-name
 * blades from the district atlases rasterised here (scripts/lib/signatlas.ts).
 * Everything the eye sees of the core city is split into 500 m stream tiles, each its own packed
 * binary with a small JSON header. Each tile carries its collision mesh separately from what it
 * draws (scripts/lib/collision.ts: buildings, decks and landmarks welded and simplified, drawn-only
 * detail left out), its own 2 m heights (with a one-cell halo), ground class, the street-field
 * and surface-kind raster crops for its terrain chunk, and the instance poses of the trees,
 * street furniture and park kits of the 300 m prop cells centred in it (scripts/lib/scenery.ts),
 * which the page turns into instance matrices. The runtime builds a
 * heightfield collider per resident tile, fetches the spawn ring before the first frame, then
 * streams by distance and releases tiles behind the taxi, so the first drive stays small as the
 * city grows.
 *
 * Coordinates: meters, origin pinned at the original city centre, +x east, +z south, +y up (NAVD88).
 * Run: pnpm map:build (after scripts/data.sh pull; it refuses a data/cache that is not data/VERSION's snapshot)
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import * as THREE from 'three';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { assertPinnedData, BUILD_CELL, CACHE_DIR, MAP_AREAS, OUT_DIR, type CellId } from './area.ts';
import { buildPiecesApart, openEdges, writeCoreDecks } from './lib/cellplan.ts';
import { cutStreets, joinGraphs, joinLakes, joinRaster, mergeVectorChunks, readCellPiece, type Grid, type Overview } from './lib/join.ts';
import {
  buildTerrain, CELL, COLS, DEPTH, LAKE_LEVEL, MeshData, pointInRing, project, rawDem, ringBounds, ringMask, ROWS, sampleGrid, SEABED, signedArea, UPLAND_LAKE_DEPTH, uplandLakes, waterHoles, waterLevelRings, WIDTH, wayRing, X0, X1, Z0, Z1, loadOsm,
  type Ring, type UplandLake,
} from './lib/mapdata.ts';
import { BUILDINGS_FILE, BuildingIndex, decodeBuildings, ringCentroid } from './lib/buildingdata.ts';
import { buildCoreFreewayBarriers, buildEdgeBarricades, buildRoads, buildStreetMesh, carveRoads, closeSidewalks, exportStreets, freewayRoads, groundBridges, metroDecks, moveRoadbeds, parkRings, placeFurniture, roadRoughness, SegmentIndex, sinkCoveredFreeway, spanCovers, surfaceOf, type Road } from './lib/streets.ts';
import { buildPassages, buildPiers, buildPortals, buildTrusses, buildTubes, raiseLids } from './lib/structures.ts';
import { buildBuildings, collectFootprints, footprintRaster, NEIGHBORHOODS, placeTrees, residentialLand, SHOPFRONT_AREA, StreetPoints, trimToRoadways, type ResidentialLand } from './lib/city.ts';
import { loadFacades, splitOutlines } from './lib/facades.ts';
import { buildLandmarks, LANDMARK_BUILDING_NAMES, northSites, PARK_LANDMARK_WAYS, RESERVOIR_WAY, type ParkLandmarks, type PikeCorner, type PoolRing } from './lib/landmarks.ts';
import { trollReady } from './lib/troll.ts';
import { dicksAprons, dicksLotMarks, dicksSites } from './lib/dicks.ts';
import { footfallPoints } from './lib/footfall.ts';
import { starbucksArt, STARBUCKS_WAY } from './lib/starbucks.ts';
import { buildRoutes, poiSigns } from './lib/routes.ts';
import { buildParks } from './lib/parks.ts';
import { Prop } from './lib/parktypes.ts';
import { buildHouseboats, buildSeawall, isFloatingStructure, PROMENADE } from './lib/waterfront.ts';
import { waterTable, type WaterTable } from './lib/watertable.ts';
import { buildFarField, FAR_CACHE_FILES, standInFootprints, type FarBlock, type FarLayer } from './lib/farfield.ts';
import { buildRegion, REG_X0, REG_X1, REG_Z0, REG_Z1, type RegionBuild } from './lib/highways.ts';
import { buildVectorChunks, type VectorField, type VectorMapInput } from './lib/mapvector.ts';
import { buildSignAtlas, type SignAtlas } from './lib/signatlas.ts';
import { buildGlyphAtlas } from './lib/glyphatlas.ts';
import { drawStorefronts, loadZones, lookCredit, matchOverrides, packRuns, pageArt, wallColoursOf, type ArtPage, type LetterRun, type PlacedSign } from './lib/storefrontkit.ts';
import { builtUp, collectBusinesses, frontageHosts, matchFrontages, namedStreets, packNamedStreets, unpackNamedStreets } from './lib/storefronts.ts';
import { placeSitters } from './lib/sitters.ts';
import { buildStadiums, onStadiumSite, type StadiumBuild } from './lib/stadiums.ts';
import { meshEncoderReady, packMeshLayer, type SectionSink } from './lib/meshpack.ts';
import { MeshoptSimplifier } from 'meshoptimizer/simplifier';
import { buildCollision, COLLISION_BUILDING, COLLISION_GROUND, COLLISION_ROAD, COLLISION_SOLID, COLLISION_TERRAIN, COLLISION_WALL, collisionReady, writeColliders, type CollisionBound, type CollisionBuild, type CollisionPiece } from './lib/collision.ts';
import { auditGrades } from './lib/grades.ts';
import type { SignData, StreetNetwork } from './lib/streets.ts';
import type { Tree } from './lib/city.ts';
import { BinWriter, container, MAP_BUILD, packBits, packDeltas, restamped, stamped, type Section } from './lib/binpack.ts';
import { packLakes } from './lib/districts.ts';
import { type Crop, packOverview, writeDistricts } from './lib/mapindex.ts';
import { pedestrianPriority } from './lib/tables.ts';
import { cellOf, cellSpawn, CORE_TILES, inCoreTile, JOINED_HEIGHT_RANGE, METRO_X0, METRO_Z0, OPEN_EDGES, OWNER, owns, squareAt } from './lib/lattice.ts';
import { STAMP_BYTES } from '../src/binview.ts';
import { DISTRICT_SIZE, RESIDENT_RADIUS, STREAM_TILE } from '../src/streamconfig.ts';
import { solvedStreets } from './lib/heights-roads.ts';
import { seatRegionI90 } from './lib/i90cut.ts';
import { bakeScenery, packScenery, runCount, type SceneryCell, type SceneryTileView } from './lib/scenery.ts';
import { placeEncampments } from './lib/encampments.ts';
import { FeatureLog } from './lib/fidelity.ts';
import { loadStreetData } from './lib/streetdata.ts';
import { buildStreetscape, crosswalkStyles } from './lib/streetscape.ts';
import { buildHero, loadHeroZones } from './lib/hero.ts';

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

const UPLAND_WATER = new THREE.Color('#3f7d86');
/** Longest edge (m) of a water-sheet triangle: stream tiles take a triangle by its centroid. */
const SHEET_EDGE = 64;

/**
 * An upland lake's water (mapdata.ts uplandLakes): its shoreline and islands triangulated flat at
 * the lake's level, long triangles halved until they fit SHEET_EDGE so each stays in the tiles
 * around it, in the street-marks layer (no collider, no shadow).
 */
function waterSheet(mesh: MeshData, lake: UplandLake) {
  const contour = (signedArea(lake.ring) < 0 ? lake.ring : lake.ring.slice().reverse()).map(([x, z]) => new THREE.Vector2(x, z));
  const holes = lake.holes.map((h) => h.map(([x, z]) => new THREE.Vector2(x, z)));
  const emit = (a: THREE.Vector2, b: THREE.Vector2, c: THREE.Vector2) => {
    const ab = a.distanceTo(b);
    const bc = b.distanceTo(c);
    const ca = c.distanceTo(a);
    const longest = Math.max(ab, bc, ca);
    if (longest > SHEET_EDGE) {
      // Halve the longest edge: the two halves share the midpoint, so the sheet stays watertight.
      if (longest === ab) { const m = a.clone().lerp(b, 0.5); emit(a, m, c); emit(m, b, c); }
      else if (longest === bc) { const m = b.clone().lerp(c, 0.5); emit(a, b, m); emit(a, m, c); }
      else { const m = c.clone().lerp(a, 0.5); emit(a, b, m); emit(m, b, c); }
      return;
    }
    const v = [a, b, c].map((p) => mesh.vert(p.x, lake.level, p.y, UPLAND_WATER));
    // Facing up: a second, flipped copy z-fights it and the marks material is two-sided anyway.
    const up = (b.y - a.y) * (c.x - a.x) - (b.x - a.x) * (c.y - a.y) > 0;
    mesh.tri(v[0], up ? v[1] : v[2], up ? v[2] : v[1]);
  };
  // triangulateShape drops a closing point that repeats the first, so index the rings after it.
  const tris = THREE.ShapeUtils.triangulateShape(contour, holes);
  const points = [contour, ...holes].flat();
  for (const [a, b, c] of tris) emit(points[a], points[b], points[c]);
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

/**
 * Whole-map coarse terrain in map.bin: every DETAIL_PER_COARSE-th node of the 2 m grid. Exact
 * samples, never averaged, so a detailed tile's crop and its unloaded neighbours' coarse chunk
 * share every boundary vertex height: the stream tiles' 2 m crops are cut on this lattice, so it
 * stays at 8 m (the collision ground ends where main's did); its heights ship on a coarser step.
 */
const COARSE_CELL = 8;
const DETAIL_PER_COARSE = COARSE_CELL / CELL;
/** Whole-map ground class: unloaded tiles' vertex colours (the vector map's park outlines come from the 2 m class at build time). */
const GROUND_CELL = 16;
const GROUND_STEP = GROUND_CELL / CELL;
/**
 * Whole-map shoreline heights for the water away from the taxi (the vector map's coast is
 * contoured from the same terrain at the same level, MAP_WATER_LEVEL): one byte per SHORE_CELL,
 * SHORE_STEP metres from SHORE_BASE, clamped above 27.9 m (everything higher is land and gzips
 * away). Near the taxi the water reads the same bytes off the resident tiles' 2 m heights.
 * Mirrored by src/map.ts.
 */
const SHORE_CELL = 16;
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
  /**
   * The tile's own 2 m heights, row-major with a one-cell halo (see tileCrop). A lattice square's
   * tiles carry their quantization (`y0`, `yScale`: lattice.ts JOINED_HEIGHT_RANGE); the core's
   * are map.json `terrain`'s.
   */
  heights?: Section & { cols: number; rows: number; x0: number; z0: number; y0?: number; yScale?: number };
  /** The tile's own ground class, one byte per 2 m cell over the crop. */
  ground?: Section & { cols: number; rows: number; x0: number; z0: number };
  /** Building footprints over the ground rect, one bit per 2 m cell. */
  footprints?: Section & { cols: number; rows: number; x0: number; z0: number };
  /** The props standing in the tile (packProps). */
  props?: Record<string, unknown>;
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
  /** Instance poses and colours of the prop cells centred in the tile (scripts/lib/scenery.ts). */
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
  const c0 = clampC(Math.round((i * STREAM_TILE - X0) / COARSE_CELL) * DETAIL_PER_COARSE);
  const c1 = clampC(Math.round(((i + 1) * STREAM_TILE - X0) / COARSE_CELL) * DETAIL_PER_COARSE);
  const r0 = clampR(Math.round((j * STREAM_TILE - Z0) / COARSE_CELL) * DETAIL_PER_COARSE);
  const r1 = clampR(Math.round(((j + 1) * STREAM_TILE - Z0) / COARSE_CELL) * DETAIL_PER_COARSE);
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
const tileKey = (x: number, z: number) => `${Math.floor(x / STREAM_TILE)},${Math.floor(z / STREAM_TILE)}`;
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
 * Everything standing in one stream tile: the street furniture, canopy and park kit it creates and drops with the tile.
 */
interface TileProps {
  trees: Tree[];
  signals: Post[];
  lamps: Post[];
  hydrants: Post[];
  bins: Post[];
  /** Flat [kind, x, y, z, yaw, size] tuples. */
  parkProps: number[];
  signs: SignData[];
  /** The blade atlas of the district the tile lies in (public/map/signs/<id>.bin). */
  signAtlas?: { id: string; atlas: SignAtlas };
}
interface Post { x: number; y: number; z: number; r: number }
const emptyProps = (): TileProps => ({ trees: [], signals: [], lamps: [], hydrants: [], bins: [], parkProps: [], signs: [] });

/**
 * A tile's props as typed planes, mirrored by src/streamtiles.ts: positions are whole centimetres
 * (x, z from the tile's min corner as Uint16, y as Int32), sorted by z so the planes stay smooth.
 * Trees keep their size and seed exactly (the seed picks the canopy colour); posts keep their
 * heading to the milliradian.
 */
function packProps(writer: BinWriter, i: number, j: number, props: TileProps): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  const local = (v: number, origin: number, what: string) => {
    const q = Math.round((v - origin) * 100);
    if (q < 0 || q > 65535) throw new Error(`props: ${what} ${v} outside tile ${i},${j}`);
    return q;
  };
  const planes = (list: Post[], name: string) => {
    list.sort((a, b) => a.z - b.z || a.x - b.x);
    return {
      x: writer.add(`${name}.x`, Uint16Array.from(list, (p) => local(p.x, i * STREAM_TILE, name))),
      z: writer.addDeltas(`${name}.z`, Uint16Array.from(list, (p) => local(p.z, j * STREAM_TILE, name))),
      y: writer.addDeltas(`${name}.y`, Int32Array.from(list, (p) => Math.round(p.y * 100))),
    };
  };
  if (props.trees.length) {
    const trees = props.trees;
    const view = planes(trees, 'trees');
    for (const t of trees) {
      if (t.r < 0 || t.r * 1000 > 65535 || t.s * 1000 > 65535) throw new Error(`props: tree r ${t.r} s ${t.s} out of range`);
    }
    out.trees = {
      ...view,
      s: writer.add('trees.s', Uint16Array.from(trees, (t) => Math.round(t.s * 1000))),
      r: writer.add('trees.r', Uint16Array.from(trees, (t) => Math.round(t.r * 1000))),
      t: writer.add('trees.t', Uint8Array.from(trees, (t) => t.t)),
      c: writer.add('trees.c', Uint8Array.from(trees, (t) => t.c ?? 255)),
    };
  }
  for (const name of ['signals', 'lamps', 'hydrants', 'bins'] as const) {
    const list = props[name];
    if (!list.length) continue;
    const view = planes(list, name);
    out[name] = { ...view, r: writer.add(`${name}.r`, Int16Array.from(list, (p) => Math.round(p.r * 1000))) };
  }
  if (props.parkProps.length) out.parkProps = writer.add('parkProps', Float32Array.from(props.parkProps));
  if (props.signs.length && props.signAtlas) {
    const { id, atlas } = props.signAtlas;
    // Each blade carries its slot in the district's atlas, so the tile builds its quads before the
    // atlas pixels arrive.
    out.signAtlas = { id, width: atlas.width, height: atlas.height, slot: atlas.slot };
    out.signs = props.signs.map((s) => ({ x: s.x, y: s.y, z: s.z, blades: s.blades.map((b) => ({ text: b.text, yaw: b.yaw, slot: atlas.slots[b.text] })) }));
  }
  return Object.keys(out).length ? out : undefined;
}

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
 * binary holding this tile's slice of every core layer, its street-field/kind crop, its 2 m
 * heights/ground/footprints and the props standing in it. The header's section offsets are
 * relative to the binary, so the client decodes from one buffer without copying.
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
  footprints: Uint8Array,
  holes: Uint8Array | null,
  props: TileProps | undefined,
  runs: LetterRun[] | undefined,
  art: ArtPage | undefined,
  scenery: SceneryCell[] | undefined,
  water: WaterTable,
): { payload: Buffer; collisionBytes: number; letterBytes: number } {
  const writer = new BinWriter();
  const header: TileHeader = { id, x: i * STREAM_TILE, z: j * STREAM_TILE, layers: {} };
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
      ...(BUILD_CELL ? { y0: quant.y0, yScale: quant.yScale } : {}),
    };
    const classes = new Uint8Array(cols * rows);
    for (let r = 0; r < rows; r++) {
      classes.set(ground.subarray((r0 + r) * COLS + c0, (r0 + r) * COLS + c0 + cols), r * cols);
    }
    header.ground = { ...writer.add('ground', classes), cols, rows, x0: crop.x, z0: crop.z };
    // Undilated building footprints over the same rect, one bit per cell (minimap, camps).
    const bits = new Uint8Array(cols * rows);
    for (let r = 0; r < rows; r++) {
      bits.set(footprints.subarray((r0 + r) * COLS + c0, (r0 + r) * COLS + c0 + cols), r * cols);
    }
    header.footprints = { ...writer.add('footprints', packBits(bits, 1)), cols, rows, x0: crop.x, z0: crop.z };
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
  const packedProps = props ? packProps(writer, i, j, props) : undefined;
  if (packedProps) header.props = packedProps;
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
  return { payload: stamped(container(header, writer)), collisionBytes, letterBytes };
}

/**
 * A lattice square's own stretches of each road (lattice.ts `owns`): the station-to-station segments
 * whose middle lies in its square, as runs. A road crossing into the neighbour ends at the station
 * where the neighbour's run begins: both squares resample the whole way from its first node, so
 * the two runs share that station exactly. The core keeps every road whole.
 */
function ownedRuns(roads: Road[]): Road[] {
  if (!OWNER) return roads;
  const out: Road[] = [];
  for (const r of roads) {
    let start = -1;
    for (let i = 1; i <= r.pts.length; i++) {
      const mine = i < r.pts.length && owns((r.pts[i - 1][0] + r.pts[i][0]) / 2, (r.pts[i - 1][1] + r.pts[i][1]) / 2);
      if (mine && start < 0) start = i - 1;
      if (mine || start < 0) continue;
      out.push({ ...r, pts: r.pts.slice(start, i), heights: r.heights.slice(start, i), ...(r.walkClosed ? { walkClosed: r.walkClosed.slice(start, i) } : {}) });
      start = -1;
    }
  }
  return out;
}

/**
 * Lattice squares built at once beside the core's own build. One: on CI's 2-core, 7 GB runner the
 * core and one square (up to 1.3 GB) peak at 6.5 GB in use; two at a time reached 7.4 GB and swapped.
 */
const PIECE_JOBS = 1;

async function main() {
  assertPinnedData();
  const t0 = performance.now();
  // A joined map (scripts/area.ts MAP_AREAS lists lattice squares): their pieces build in their own
  // processes beside the core's (scripts/lib/cellplan.ts, cached by their inputs) and join with it
  // in the output section.
  if (!BUILD_CELL && MAP_AREAS[0] !== 'core') throw new Error(`scripts/area.ts MAP_AREAS must start with the core (got ${MAP_AREAS.join(', ')})`);
  const piecesReady = BUILD_CELL ? Promise.resolve([]) : buildPiecesApart(MAP_AREAS.filter((a): a is CellId => a !== 'core'), PIECE_JOBS);
  // Awaited in the output section; a failing piece must not surface first as an unhandled rejection.
  piecesReady.catch(() => {});
  const osm = await loadOsm();
  // The City's street inventories and the OSM street supplement (scripts/lib/streetdata.ts).
  const street = await loadStreetData();
  // What the street rules and hero records drew, for the fidelity report (scripts/fidelity.ts); never shipped.
  const features = new FeatureLog();
  console.log(street ? `street data: fetched ${street.fetched}, ${Object.entries(street.city).map(([k, v]) => `${k} ${v.length}`).join(', ')}, OSM ${street.osm.length}` : 'street data: none (MAP_FETCH=street pnpm map:fetch); street furniture by the old dice');
  const terrain = await buildTerrain();
  console.log(`terrain: ${COLS}x${ROWS} @ ${CELL} m (${WIDTH.toFixed(0)} x ${DEPTH.toFixed(0)} m) in ${((performance.now() - t0) / 1000).toFixed(1)}s`);

  // Lake Union and the Ship Canal are hydro-flattened in 3DEP at ~5 m, so without this they read
  // as land. Drop their cells to the bay floor and give the runtime the polygons; it raises a
  // second water surface over them at LAKE_LEVEL. The tidal Duwamish, flattened at ~1.6 m, is the
  // sea's: its cells drop to the bed too, under the bay's own surface.
  const { lakes, tidal } = waterLevelRings(osm, terrain);
  const lakeCells = ringMask(lakes);
  const tidalCells = ringMask(tidal);
  // Islands and marsh inside a lake are inner rings of its multipolygon: their terrain stays, and
  // the lake plane covers only the part of them that really lies below the surface.
  const lakeHoles = ringMask(waterHoles(osm));
  let lakeArea = 0;
  let tidalArea = 0;
  for (let k = 0; k < terrain.length; k++) {
    if (lakeHoles[k] || !(lakeCells[k] || tidalCells[k])) continue;
    terrain[k] = SEABED;
    if (lakeCells[k]) lakeArea++;
    else tidalArea++;
  }
  console.log(`lakes: ${lakes.length} lake-level polygons, ${lakeArea} cells dropped to the lake bed`);
  if (tidal.length) console.log(`tidal water: ${tidal.length} polygons at sea level, ${tidalArea} cells dropped to the sea bed`);
  // Lakes above lake level (Green Lake) are hydro-flattened at their own surface, well above the
  // runtime's lake plane: each gets a water sheet at its level (waterSheet, with the markings) and
  // the terrain under it drops UPLAND_LAKE_DEPTH, so the sheet never fights the flat DEM.
  const upland = uplandLakes(osm, terrain);
  for (const lake of upland) for (const k of lake.cells) terrain[k] = Math.min(terrain[k], lake.level - UPLAND_LAKE_DEPTH);
  if (upland.length) console.log(`upland lakes: ${upland.map((l) => `${l.name || 'unnamed'} at ${l.level.toFixed(2)} m over ${l.cells.length} cells`).join(', ')}`);

  const byId = new Map(osm.ways.map((w) => [w.id, w]));
  const parks = parkRings(osm.ways, osm.relations, byId, osm.nodes);
  const tubes = buildTubes(osm.ways, osm.nodes, parks);
  const underground = new Set(tubes.map((t) => t.way));
  const roads = buildRoads(osm.ways, osm.nodes).filter((r) => !underground.has(r.way));
  const beds = moveRoadbeds(terrain, roads);
  console.log(`roadbeds: ${beds.roads} roads moved off their OSM line carry their DEM roadbed, ${beds.cells} cells resampled`);
  const lids = raiseLids(terrain, tubes, roads);
  console.log(`tunnels: ${lids.tubes.length} tubes (${lids.tubes.filter((t) => t.lid).length} lidded), ${lids.cells} lid cells, raised up to ${lids.maxRaise.toFixed(1)} m, ${lids.portals.length} mouths`);
  // Every road's heights from one network solve (scripts/lib/heights-roads.ts), which also sets
  // the covered freeway's grade and keeps every street span over it clear: the core's build, each
  // lattice square's and each long-structure solve's, whose decks a square that sees part of the
  // structure holds. ROAD_SOLVER=0 builds every piece with the chain below instead (the rollback
  // until that chain is deleted).
  const solver = process.env.ROAD_SOLVER !== '0';
  let coverSpans: number;
  if (solver) coverSpans = spanCovers(roads);
  else {
    const sunk = sinkCoveredFreeway(roads, terrain);
    console.log(`covered freeway: ${sunk.chains} chains profiled from their open ends, ${sunk.cells} cells cut, up to ${sunk.maxCut.toFixed(1)} m @ ${sunk.at}`);
    coverSpans = spanCovers(roads, sunk.cut);
  }
  const grounded = groundBridges(roads, terrain, solver);
  const rough = roadRoughness(roads, terrain);
  const streetField = carveRoads(terrain, roads, lids.locked, lids.tubes, solver ? solvedStreets : undefined);
  console.log(`street surface roughness: natural ${rough} → carved ${roadRoughness(roads, terrain)}`);
  console.log(`roads: ${roads.length} ways (${roads.filter((r) => r.bridge).length} bridges, ${grounded} OSM bridges on the ground, ${coverSpans} street spans over covered freeway), ${parks.length} parks`);
  // A long-structure solve (CellPlan.solve) wants its structures' solved decks only.
  if (BUILD_CELL?.solve) {
    const ways = new Set(BUILD_CELL.solve.ways);
    const decks = metroDecks(roads, ways);
    await mkdir(OUT_DIR, { recursive: true });
    await writeFile(new URL('decks.json', OUT_DIR), JSON.stringify(decks));
    console.log(`metro decks: ${Object.keys(decks).length} of ${ways.size} ways solved (${Object.values(decks).filter((d) => d === 'ground').length} grounded)`);
    return;
  }
  // A joined map's core: the decks it solved across its tile lines, for the squares beyond to lay
  // as it did (cellplan.ts writeCoreDecks); they wait for them.
  if (!BUILD_CELL && MAP_AREAS.length > 1) {
    const squares = MAP_AREAS.filter((a): a is CellId => a !== 'core');
    console.log(`areas: the core hands ${await writeCoreDecks(roads, osm.nodes, squares)} decks across its tile lines to the squares`);
  }

  const marks = new MeshData();
  for (const lake of upland) waterSheet(marks, lake);
  const decks = new MeshData();
  // I-5 and its ramps: the walls and markings that must continue the region's at E Roanoke.
  const freeways = freewayRoads(roads);
  const crosswalks: { x: number; z: number; kind: string }[] = [];
  const deckGaps = buildStreetMesh(roads, marks, decks, freeways, crosswalks, street ? crosswalkStyles(street, osm) : undefined);
  const barrierAudit = buildCoreFreewayBarriers(roads, freeways, decks);
  console.log(
    `core freeway barriers: ${freeways.size} roads in the set, ${Math.round(barrierAudit.walls / 1000)}k tris, ` +
      `${barrierAudit.passes} re-layout passes (${barrierAudit.reopened} lane tris reopened); ` +
      `core freeway lane audit: ${Object.entries(barrierAudit.counts).map(([k, v]) => `${k} ${v}`).join(', ') || 'clear'} ` +
      `(${barrierAudit.left} live-lane barrier triangles)${barrierAudit.samples.length ? ` — ${barrierAudit.samples.join(' | ')}` : ''}`,
  );
  // Where no region continues past the map (north and west today), roads end at a barricade; in a
  // lattice square's build, where they cross a side of the square with no map beyond it (CellPlan.edges).
  const edgeBarricades = buildEdgeBarricades(roads, decks);
  console.log(`map-edge barricades: ${edgeBarricades.ends}${OPEN_EDGES.length ? `, ${edgeBarricades.sides} where roads cross the cell's open sides` : ''}`);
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
      && w.nodes[0] === w.nodes[w.nodes.length - 1] && !upland.some((l) => l.way === w.id))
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
  // A lattice square reads its own (CellPlan.buildings, data/cache/areas/buildings/<id>.bin).
  const measuredFile = BUILD_CELL ? (BUILD_CELL.buildings ? pathToFileURL(BUILD_CELL.buildings) : null) : new URL(BUILDINGS_FILE, CACHE_DIR);
  const measured = measuredFile && existsSync(measuredFile) ? new BuildingIndex(decodeBuildings(await readFile(measuredFile)).records, project) : null;
  let matched = 0;
  if (measured) {
    for (const f of outlines) {
      f.data = measured.find(f.outer) ?? undefined;
      if (f.data) matched++;
    }
  }
  // Walls out of the drivable roadways beside them (city.ts trimToRoadways), parts with their outlines.
  const trim = trimToRoadways(outlines, parts, roads);
  console.log(`roadway trim: ${trim.trimmed} footprints cut back to their roadway's edge, ${trim.kept} kept whole (more than the trim's share in the road)`);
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
    new Set(fronts.frontages.map((f) => f.run.host)), wallColoursOf(fronts.frontages, looks.records), solver,
  );
  const glyphAtlas = buildGlyphAtlas();
  // Traced art on the hand-built landmarks (the Starbucks Center's Sirens) is paged with the storefronts'.
  const landmarkArt = starbucksArt(outlines.find((o) => o.id === STARBUCKS_WAY)?.outer ?? null);
  const kit = drawStorefronts(buildings.mesh, fronts.frontages, looks.records, glyphAtlas, terrain, buildings.hosts, buildings.grounds, builtUp([...outlines, ...parts]), landmarkArt);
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
  console.log(
    `portals: ${buildings.portals.length} buildings over a freeway or a covered road, drawn as its tunnel: ` +
      buildings.portals.map((p) => `${p.name || `way ${p.id}`} @${p.x.toFixed(0)},${p.z.toFixed(0)}`).join('; '),
  );
  // Houseboats and marina pontoons float at the lake surface; the building pass never saw them.
  const houseboats = buildHouseboats(floating, marks);
  if (floating.length) console.log(`floating homes: ${houseboats} structures at the lake surface (${floating.filter((f) => !!f.tags.building).length} houseboats)`);

  // A lattice square's build (lattice.ts OWNER) has no Pike Place corner; it spawns in its own square.
  const pike = OWNER ? null : pikeCorner(roads, osm.nodes);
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
  // Hero records (scripts/data/hero): the one-of-a-kind things where the player starts.
  const hero = buildHero(loadHeroZones(), { osm, byId, terrain, mesh: landmarks.mesh, features });
  console.log(`hero: ${hero.names.join('; ')}`);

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
  // A lattice square's build skips both: they are passes over the core's map edge, not square work.
  const regionReady = !OWNER && existsSync(new URL('region-osm.json', CACHE_DIR)) && existsSync(new URL('region-dem.json', CACHE_DIR));
  const region: RegionBuild | null = regionReady ? await buildRegion(terrain, roads, lakes, ground) : null;
  console.log(region ? region.summary : OWNER ? 'region: skipped (lattice square)' : 'region: SKIPPED, its data is not fetched (MAP_FETCH=region pnpm map:fetch)');
  // Lumen Field and T-Mobile Park stand in the core now, on its terrain and beside its streets,
  // but stay one deferred region layer: they draw to 8 km like the far masses around them, where
  // core tiles only draw near the taxi. The core building pass skipped the OSM blocks on their sites.
  const stadiums = region ? buildStadiums((x, z) => sampleGrid(terrain, x, z), roads) : null;
  if (stadiums) console.log(stadiums.summary);
  // The region's I-90 east of its cut (REGION_I90) runs over core ground: seat its ribbons in the
  // terrain and cut its mouths out of the tiles, before anything else stands on that terrain.
  const i90 = region ? seatRegionI90(terrain, region.roads, roads) : null;
  for (const line of i90?.lines ?? []) console.log(line);
  // Low-detail land and building masses around the playable map, so no direction shows open sea,
  // and over it: the core's (and the squares') buildings as masses, for its tiles not yet streamed in.
  const farReady = !OWNER && FAR_CACHE_FILES.every((f) => existsSync(new URL(f, CACHE_DIR)));
  const far = farReady ? await buildFarField(terrain, ground, region ?? undefined, measured ?? undefined, standInFootprints(outlines, skip)) : null;
  console.log(far ? far.summary : OWNER ? 'far field: skipped (lattice square)' : 'far field: SKIPPED, its data is not fetched (MAP_FETCH=far pnpm map:fetch)');
  const occupied = footprintRaster([...outlines, ...parts], true);
  for (const { ring } of poolRings) blockRing(occupied, ring);
  if (i90) for (let k = 0; k < occupied.length; k++) occupied[k] |= i90.ribbon[k];
  const scape = street
    ? buildStreetscape({ data: street, osm, byId, roads, regionRoads: region?.roads ?? [], index: streetIndex, terrain, footprints: footprintCells, parkProps: parkPass.props, marks, features, historic: hero.historic, heroProps: hero.props, owns })
    : null;
  for (const line of scape?.log ?? []) console.log(`streetscape: ${line}`);
  // The survey's trees another build owns: an OSM tree beside one is left to that build's surveyed tree.
  const elsewhereTrees = street ? street.city.trees.filter((r) => !owns(r.x, r.z)).map((r) => [r.x, r.z] as const) : [];
  const trees = placeTrees(osm, byId, roads, decks, ground, occupied, streetIndex, terrain, land, parkPass.blocked, scape?.trees ?? null, elsewhereTrees);
  // Park trees were placed before the region existed; none may stand on its I-90.
  trees.push(...(i90 ? parkPass.trees.filter((t) => !i90.ribbon[Math.round((t.z - Z0) / CELL) * COLS + Math.round((t.x - X0) / CELL)]) : parkPass.trees));
  const furniture = placeFurniture(roads, osm.nodes, osm.nodeTags, terrain, streetIndex, freeways, !!scape);
  if (scape) {
    furniture.lamps.push(...scape.lamps);
    furniture.bins.push(...scape.bins);
  }
  // Lamps and signal masts under a building over a covered road (I-5 under the Convention Center)
  // would stand through its tunnel's soffit: the tunnel has its own lights.
  const underPortal = (p: { x: number; y: number; z: number }) =>
    buildings.portals.some((b) => p.y < b.ceiling && pointInRing(p.x, p.z, b.outer) && !b.holes.some((h) => pointInRing(p.x, p.z, h)));
  const lamps = furniture.lamps.filter((p) => !underPortal(p));
  const signals = furniture.signals.filter((p) => !underPortal(p));
  const { signs, hydrants, bins } = furniture;
  console.log(`portals: ${furniture.lamps.length - lamps.length} lamps and ${furniture.signals.length - signals.length} signals left out under them`);
  bins.push(...parkPass.bins);
  // A park lamp within a few metres of a street light is the same light.
  const parkProps: number[] = [];
  for (let i = 0; i < parkPass.props.length; i += 6) {
    const [kind, x, , z] = parkPass.props.slice(i, i + 6);
    if (kind === Prop.Globe && lamps.some((l) => Math.hypot(l.x - x, l.z - z) < 4)) continue;
    parkProps.push(...parkPass.props.slice(i, i + 6));
  }
  parkProps.push(...(scape?.seats ?? []));
  const streetProps = scape?.props ?? hero.props;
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
  // The fidelity report (scripts/fidelity.ts) only needs what was drawn: stop before packing the map.
  if (process.env.MAP_FEATURES_ONLY) {
    features.write(`${new Date().toISOString().slice(0, 16)}Z`);
    console.log('MAP_FEATURES_ONLY: feature log written, map not packed');
    return;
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
  // A lattice square's piece quantizes on one fixed range (lattice.ts JOINED_HEIGHT_RANGE), which
  // its tiles carry, and a joined map's coarse overview uses it too, so the pieces' overviews join.
  // The core keeps its own range, so its tiles are the same in a joined map as in the core alone.
  const joinedMap = BUILD_CELL || MAP_AREAS.length > 1;
  if (joinedMap && (y0 < JOINED_HEIGHT_RANGE.y0 || y1 > JOINED_HEIGHT_RANGE.y1)) throw new Error(`terrain ${y0.toFixed(1)}..${y1.toFixed(1)} m is outside JOINED_HEIGHT_RANGE`);
  const joinedQuant = { y0: JOINED_HEIGHT_RANGE.y0, yScale: (JOINED_HEIGHT_RANGE.y1 - JOINED_HEIGHT_RANGE.y0) / 65535 };
  if (BUILD_CELL) ({ y0, y1 } = JOINED_HEIGHT_RANGE);
  const yScale = y1 > y0 ? (y1 - y0) / 65535 : 1;
  const heights = new Uint16Array(terrain.length);
  for (let i = 0; i < terrain.length; i++) heights[i] = Math.round((terrain[i] - y0) / yScale);
  // Whole-map coarse terrain: COARSE_CELL samples of the detail grid (a detailed tile's crop edges
  // sit on this lattice, so coarse and detail chunks share their boundary vertices), on a
  // COARSE_STEP-times coarser height step: 3.6 cm is invisible beyond the load radius and the
  // skirts close it at a tile edge, and it saves a third of the grid's gzip. Plus the ground
  // class overview. Both are all the unloaded city needs to draw.
  const COARSE_STEP = 16;
  const coarseQuant = joinedMap ? joinedQuant : { y0, yScale };
  const CCOLS = Math.floor((COLS - 1) / DETAIL_PER_COARSE) + 2;
  const CROWS = Math.floor((ROWS - 1) / DETAIL_PER_COARSE) + 2;
  const coarse = new Uint16Array(CCOLS * CROWS);
  for (let r = 0; r < CROWS; r++) {
    const sr = Math.min(r * DETAIL_PER_COARSE, ROWS - 1) * COLS;
    for (let c = 0; c < CCOLS; c++) {
      // The 2 m sample as `heights` quantizes it, on the coarse grid's range.
      const q = Math.round((terrain[sr + Math.min(c * DETAIL_PER_COARSE, COLS - 1)] - coarseQuant.y0) / coarseQuant.yScale);
      coarse[r * CCOLS + c] = Math.round(q / COARSE_STEP);
    }
  }
  const GCOLS = Math.floor(((COLS - 1) * CELL) / GROUND_CELL) + 1;
  const GROWS = Math.floor(((ROWS - 1) * CELL) / GROUND_CELL) + 1;
  const coarseGround = new Uint8Array(GCOLS * GROWS);
  for (let r = 0; r < GROWS; r++) {
    const sr = Math.min(r * GROUND_STEP, ROWS - 1) * COLS;
    for (let c = 0; c < GCOLS; c++) coarseGround[r * GCOLS + c] = ground[sr + Math.min(c * GROUND_STEP, COLS - 1)];
  }
  // Shoreline heights overview: the water's depth tint away from the taxi (resident tiles give the
  // 2 m truth near it). Exact samples, like the coarse heights.
  const SCOLS = Math.floor(((COLS - 1) * CELL) / SHORE_CELL) + 1;
  const SROWS = Math.floor(((ROWS - 1) * CELL) / SHORE_CELL) + 1;
  const shore = new Uint8Array(SCOLS * SROWS);
  for (let r = 0; r < SROWS; r++) {
    const sr = Math.min((r * SHORE_CELL) / CELL, ROWS - 1) * COLS;
    for (let c = 0; c < SCOLS; c++) {
      const v = Math.round((terrain[sr + Math.min((c * SHORE_CELL) / CELL, COLS - 1)] - SHORE_BASE) / SHORE_STEP);
      shore[r * SCOLS + c] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
  }
  // A joined map: the lattice squares' pieces, and the overview rasters over the 2 m grid that
  // holds them all and the core, each sample from the piece that owns its point.
  const cellPieces = await Promise.all((await piecesReady).map((p) => readCellPiece(p.id, p.dir, p.owner)));
  // The piece that owns (x, z): a listed square's, less the core's own tiles (lattice.ts squareAt).
  const cellAt = (x: number, z: number) => {
    const id = squareAt(x, z);
    return id ? cellPieces.find((p) => p.id === id) : undefined;
  };
  const coreOverview: Overview = {
    grid: { cols: COLS, rows: ROWS, cell: CELL, x0: X0, z0: Z0 },
    coarse: { cols: CCOLS, rows: CROWS, values: coarse },
    ground: { cols: GCOLS, rows: GROWS, values: coarseGround },
    shore: { cols: SCOLS, rows: SROWS, values: shore },
  };
  let overview = coreOverview;
  if (cellPieces.length) {
    for (const p of cellPieces) {
      if ((p.join.grid.x0 - X0) % COARSE_CELL || (p.join.grid.z0 - Z0) % COARSE_CELL) throw new Error(`${p.id}: grid origin off the core's ${COARSE_CELL} m overview lattice (lattice.ts GRID_LATTICE)`);
      if (p.meta.terrain.y0 !== joinedQuant.y0 || p.meta.terrain.yScale !== joinedQuant.yScale) throw new Error(`${p.id}: height quantization is not lattice.ts JOINED_HEIGHT_RANGE`);
    }
    const grids = [coreOverview.grid, ...cellPieces.map((p) => p.join.grid)];
    const gx0 = Math.min(...grids.map((g) => g.x0));
    const gz0 = Math.min(...grids.map((g) => g.z0));
    const gx1 = Math.max(...grids.map((g) => g.x0 + (g.cols - 1) * CELL));
    const gz1 = Math.max(...grids.map((g) => g.z0 + (g.rows - 1) * CELL));
    const joined: Grid = { cols: (gx1 - gx0) / CELL + 1, rows: (gz1 - gz0) / CELL + 1, cell: CELL, x0: gx0, z0: gz0 };
    const source = (x: number, z: number) => cellAt(x, z) ?? { overview: coreOverview };
    overview = {
      grid: joined,
      coarse: joinRaster(joined, COARSE_CELL, 2, source, (o) => o.coarse, (n) => new Uint16Array(n)),
      ground: joinRaster(joined, GROUND_CELL, 1, source, (o) => o.ground, (n) => new Uint8Array(n)),
      // Past the core's grid where no square owns the point, open sea: the water there reads as it
      // does beyond the grid (src/water.ts openBay), not as foam along the core's edge column.
      shore: joinRaster(joined, SHORE_CELL, 1, source, (o) => o.shore, (n) => new Uint8Array(n), Math.round((SEABED - SHORE_BASE) / SHORE_STEP)),
    };
    console.log(`areas: ${cellPieces.map((p) => p.id).join(' ')} joined with the core on a ${joined.cols}x${joined.rows} grid from ${gx0},${gz0}`);
  }
  // A joined map's first drive carries the overview over the core's grid alone (each raster's
  // cells within one of its cells of that rect); the squares' share, and the cliques of districts
  // off the core (writeDistricts below), ride in areas.bin, which the page fetches after the first
  // frame: the first drive stays the core's however many squares join.
  const later = cellPieces.length ? new BinWriter() : null;
  const cropOf = (raster: { cols: number; rows: number }, cell: number): Crop => {
    const c0 = Math.max(0, Math.ceil((X0 - cell - overview.grid.x0) / cell));
    const r0 = Math.max(0, Math.ceil((Z0 - cell - overview.grid.z0) / cell));
    const c1 = Math.min(raster.cols - 1, Math.floor((X1 + cell - overview.grid.x0) / cell));
    const r1 = Math.min(raster.rows - 1, Math.floor((Z1 + cell - overview.grid.z0) / cell));
    return [c0, r0, c1 - c0 + 1, r1 - r0 + 1];
  };
  const crops = later ? { coarse: cropOf(overview.coarse, COARSE_CELL), ground: cropOf(overview.ground, GROUND_CELL), shore: cropOf(overview.shore, SHORE_CELL) } : null;
  const { coarseBytes } = packOverview(core, { coarse: overview.coarse.values, ground: overview.ground.values, shore: overview.shore.values }, later && crops
    ? { later, crops, cols: { coarse: overview.coarse.cols, ground: overview.ground.cols, shore: overview.shore.cols } }
    : undefined);
  // Building footprints ride in each stream tile (the encampments); the maps draw the vector chunks.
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


  const spawn = pike
    ? spawnPoint(roads, pike)
    : cellSpawn(OWNER!, roads.filter((r) => r.rank >= 1 && !r.bridge && r.way.tags.highway !== 'pedestrian').map((r) => r.pts));
  // The region's roads are not in `roads` (they are built and packed separately); the route graph
  // reads them so the freeways, ramps and exit stubs join the city at the 11 joinCore ends.
  const routes = buildRoutes(roads, osm, spawn, region?.roads ?? []);
  // Whole centimetres on route nodes and trees, tenths on node speeds and thousandths on tree sizes
  // and yaws: finer than anything procedural uses, and exactly what the packed planes carry.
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

  // Sidewalks on a freeway's shoulder, at a jersey wall or deck edge, or on water: nobody walks them.
  // Lake-level and tidal water stand on their dropped beds; an upland lake's bed sits under its own level.
  const lakeBounds = lakes.map((ring) => ({ ring, ...ringBounds(ring) }));
  const walks = closeSidewalks(roads, terrain, freeways, (x, z, h) => h < MAP_WATER_LEVEL
    || (h < LAKE_LEVEL && lakeBounds.some((l) => x >= l.minX && x <= l.maxX && z >= l.minZ && z <= l.maxZ && pointInRing(x, z, l.ring)))
    || upland.some((l) => h < l.level && pointInRing(x, z, l.ring)));
  console.log(
    `sidewalks: ${walks.closed} of ${walks.sides} street sides lose a stretch (${Math.round(walks.length)} m: freeway ${walks.by.freeway}, deck ${walks.by.deck}, water ${walks.by.water} sides)` +
      `${walks.where.length ? ` — ${walks.where.slice(0, 8).join(' | ')}` : ''}`,
  );
  if (process.env.SIDEWALK_AUDIT) for (const line of walks.where) console.log(`closed sidewalk: ${line}`);

  // ---------- districts: the street network and the route graph, cut into 2 km cells ----------
  // A lattice square's build exports only the stretches of streets in its square (ownedRuns; the
  // core exports every street whole); the joined map's build joins the pieces' streets and graphs.
  // Each street carries its pedestrian-priority flag (`pp`) through the cuts and the join.
  const ownStreets = exportStreets(ownedRuns(roads), (r) => pedestrianPriority(r.way.tags));
  const coreStreets = region ? mergeStreets(ownStreets, region.streets) : ownStreets;
  // A joined map's streets, signal poles and route graph: each piece's own, the core's outside the
  // squares (a street by its first point), the graphs joined across the piece lines (join.ts).
  let streets = coreStreets;
  let mapSignals: { x: number; z: number }[] = signals;
  let graph = routes.graph;
  let places = routes.places;
  if (cellPieces.length) {
    const coreOwns = (x: number, z: number) => !cellAt(x, z);
    const names = [...coreStreets.names];
    const roadsOut = cutStreets(coreStreets.roads, coreOwns);
    mapSignals = signals.filter((p) => coreOwns(p.x, p.z));
    for (const p of cellPieces) {
      const offset = names.length;
      names.push(...p.join.streets.names);
      for (const r of p.join.streets.roads) roadsOut.push(r.n < 0 ? r : { ...r, n: r.n + offset });
      for (const [x, z] of p.join.signals) if (cellAt(x, z) === p) mapSignals.push({ x, z });
    }
    streets = { names, roads: roadsOut };
    const joined = joinGraphs([
      { owns: coreOwns, graph: routes.graph, places: routes.places },
      ...cellPieces.map((p) => ({ owns: (x: number, z: number) => cellAt(x, z) === p, graph: p.join.graph, places: p.join.places })),
    ], spawn, (x, z) => !!cellAt(x, z) || (x >= X0 && x <= X1 && z >= Z0 && z <= Z1));
    ({ graph, places } = joined);
    const a = joined.audit;
    console.log(
      `areas: route graph ${a.kept}/${a.nodes} nodes reachable, ${a.edges} edges (${a.crossing} cross a piece line, ${a.snapped} landed by position, ${a.offMap} off the map's open edges, ` +
        `${a.unresolved.length} unresolved${a.unresolved.length ? ` at ${a.unresolved.slice(0, 8).join(' ')}` : ''}, ${a.turned} dead-end turnarounds); ${places.length} places (${a.movedPlaces} moved onto the joined graph, ${a.lostPlaces} lost)`,
    );
  }
  // What draws people onto the streets: the core's OSM (a joined map's squares have none yet).
  const footfall = footfallPoints(osm);
  const priority = new Set(streets.roads.flatMap((r, i) => (r.pp ? [i] : [])));
  console.log(`footfall: ${footfall.length} places that draw people; ${priority.size} pedestrian-priority alleys`);
  const grids = [coreOverview.grid, ...cellPieces.map((p) => ({ cols: (p.owner.x1 - p.owner.x0) / CELL + 1, rows: (p.owner.z1 - p.owner.z0) / CELL + 1, cell: CELL, x0: p.owner.x0, z0: p.owner.z0 }))];
  const districts = await writeDistricts(new URL('districts/', OUT_DIR), core, graph, places, { streets, signals: mapSignals, footfall, priority, grids }, later ? { later, core: { x0: X0, z0: Z0, x1: X1, z1: Z1 } } : undefined);
  console.log(districts.summary);
  const districtList = districts.meta.list;
  // A lattice square's build also writes what the join needs to redo the split and the overview
  // over the joined map: the pre-split graph, places, streets and signal poles, and the overview
  // rasters on this build's grid.
  if (BUILD_CELL) {
    const join = new BinWriter();
    const header = {
      grid: { x0: X0, z0: Z0, cols: COLS, rows: ROWS, cell: CELL },
      coarse: { cols: CCOLS, rows: CROWS, view: join.add('coarse', coarse) },
      ground: { cols: GCOLS, rows: GROWS, view: join.add('ground', coarseGround) },
      shore: { cols: SCOLS, rows: SROWS, view: join.add('shore', shore) },
      graph: routes.graph,
      places: routes.places,
      streets,
      signals: signals.map((s) => [Math.round(s.x * 100) / 100, Math.round(s.z * 100) / 100]),
      lakes: [...lakes, ...(region?.lakes ?? [])],
    };
    await mkdir(OUT_DIR, { recursive: true });
    await writeFile(new URL('join.bin', OUT_DIR), container(header, join));
  }

  // The scenery, placed once here: each 300 m prop cell rides in the stream tile that holds its
  // centre. A lattice square's build places only what stands in its own square, and a prop cell
  // the square cuts rides in an owned tile (bakeScenery's `owner`); its neighbour places the rest.
  // Posts are Float32 x, y, z, yaw, as the runtime's tables carried them (`+ 0` turns -0 into 0,
  // as the JSON the page used to read did).
  const posts = (list: { x: number; y: number; z: number; r: number }[]) =>
    Float32Array.from(list.filter((p) => owns(p.x, p.z)).flatMap((p) => [p.x + 0, p.y + 0, p.z + 0, p.r + 0]));
  const ownParkProps: number[] = [];
  for (let k = 0; k + 5 < parkProps.length; k += 6) if (owns(parkProps[k + 1], parkProps[k + 3])) ownParkProps.push(...parkProps.slice(k, k + 6));
  const ownStreetProps: number[] = [];
  for (let k = 0; k + 5 < streetProps.length; k += 6) if (owns(streetProps[k + 1], streetProps[k + 3])) ownStreetProps.push(...streetProps.slice(k, k + 6));
  const scenery = bakeScenery(
    trees.filter((t) => owns(t.x, t.z)),
    { lamps: posts(lamps), signals: posts(signals), hydrants: posts(hydrants), bins: posts(bins) },
    ownParkProps,
    ownStreetProps,
    STREAM_TILE,
    owns,
  );
  // The encampments, in every sweep state, on the streets this build exports.
  const encampments = placeEncampments({
    streets: coreStreets,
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
  const sceneryInstances = [...scenery.values()].flat().reduce((n, cell) => n + cell.groups.reduce((m, g) => m + runCount(g), 0), 0);
  console.log(`scenery: ${sceneryInstances} instances in ${[...scenery.values()].flat().length} prop cells over ${scenery.size} tiles; encampments: ${encampments.sites.map((site) => site.states.map((state) => state.items.length).join('/')).join(', ')} items per sweep state`);
  // ---------- streamed core city: one small binary per 500 m tile ----------
  const tileDir = new URL('tiles/', OUT_DIR);
  await rm(tileDir, { recursive: true, force: true });
  await mkdir(tileDir, { recursive: true });
  // Every 500 m cell the heightfield touches, plus any mesh- or prop-bearing tile that reaches past it.
  const cells = new Set<string>();
  for (let j = Math.floor(Z0 / STREAM_TILE); j <= Math.floor((Z0 + (ROWS - 1) * CELL) / STREAM_TILE); j++) {
    for (let i = Math.floor(X0 / STREAM_TILE); i <= Math.floor((X0 + (COLS - 1) * CELL) / STREAM_TILE); i++) cells.add(`${i},${j}`);
  }
  for (const packed of Object.values(layerPacks)) {
    if (packed) for (const rec of packed.tiles) cells.add(rec.key);
  }
  // Every prop goes to the tile containing its foot: it is created and dropped with that tile.
  const tileProps = new Map<string, TileProps>();
  const propsAt = (x: number, z: number) => {
    const key = tileKey(x, z);
    let bucket = tileProps.get(key);
    if (!bucket) {
      bucket = emptyProps();
      tileProps.set(key, bucket);
      cells.add(key);
    }
    return bucket;
  };
  for (const t of trees) propsAt(t.x, t.z).trees.push(t);
  for (const [name, list] of [['signals', signals], ['lamps', lamps], ['hydrants', hydrants], ['bins', bins]] as const) {
    for (const p of list) propsAt(p.x, p.z)[name].push(p);
  }
  for (let k = 0; k + 5 < parkProps.length; k += 6) propsAt(parkProps[k + 1], parkProps[k + 3]).parkProps.push(...parkProps.slice(k, k + 6));
  for (const s of signs) propsAt(s.x, s.z).signs.push(s);
  // Street-name blades: one atlas per 2 km district (public/map/signs/<id>.bin), rasterised from
  // the texts of the signs standing in it; a tile's signs use the atlas of the district it lies in.
  // A lattice square's atlas is its district's id and `-sq` with the signs of its own tiles only: a
  // joined map keeps the core's atlas beside it where the district holds core tiles too.
  const atlasId = (i: number, j: number) => (OWNER ? `d${i}_${j}-sq` : `d${i}_${j}`);
  const signGroups = new Map<string, string[]>();
  for (const s of signs) {
    if (OWNER && !owns(s.x, s.z)) continue;
    const { i, j } = cellOf(s.x, s.z);
    const id = atlasId(i, j);
    const texts = signGroups.get(id) ?? [];
    texts.push(...s.blades.map((b) => b.text));
    signGroups.set(id, texts);
  }
  const signAtlases = new Map([...signGroups].map(([id, texts]) => [id, buildSignAtlas([...new Set(texts)])]));
  for (const [key, bucket] of tileProps) {
    if (!bucket.signs.length) continue;
    const [i, j] = key.split(',').map(Number);
    if (OWNER && !owns(i * STREAM_TILE, j * STREAM_TILE)) continue;
    const cell = cellOf((i + 0.5) * STREAM_TILE, (j + 0.5) * STREAM_TILE);
    const id = atlasId(cell.i, cell.j);
    bucket.signAtlas = { id, atlas: signAtlases.get(id)!.atlas };
  }
  for (const key of corePieces.keys()) cells.add(key);
  for (const key of [...tileRuns.keys(), ...artPages.keys(), ...scenery.keys()]) cells.add(key);
  // A lattice square's build writes only its own 4x4 tiles (props included: each stands in its tile);
  // the halo's tiles belong to its neighbours.
  const cellsSorted = [...cells].map((key) => key.split(',').map(Number)).filter(([i, j]) => owns(i * STREAM_TILE, j * STREAM_TILE)).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  const tileList: { id: string; x: number; z: number; bytes: number; terrain?: { x: number; z: number; cols: number; rows: number } }[] = [];
  let tileGzTotal = 0;
  let tileTerrainRaw = 0;
  let tileCollisionBytes = 0;
  const letterTiles: string[] = [];
  let letterRaw = 0;
  let letterGz = 0;
  let artGz = 0;
  const allLakes = [...lakes, ...(region?.lakes ?? [])];
  // The water sensor's marks (watertable.ts): the bay wherever the ground is under sea level, the
  // lake-level water in its rings (Lake Union, Portage Bay, the ship canal and the region's lakes).
  const water = waterTable(terrain, [{ level: MAP_WATER_LEVEL }, { level: LAKE_LEVEL, rings: allLakes }]);
  console.log(`water table: ${water.cells.reduce((n, v) => n + (v ? 1 : 0), 0)} wet 2 m cells at ${water.levels.join(', ')} m`);
  for (const [i, j] of cellsSorted) {
    // A joined map's lattice squares bring their own tiles (below).
    if (cellAt((i + 0.5) * STREAM_TILE, (j + 0.5) * STREAM_TILE)) continue;
    const id = `x${i}z${j}`;
    const runs = tileRuns.get(`${i},${j}`);
    const art = artPages.get(`${i},${j}`);
    const { payload, collisionBytes, letterBytes } = packTile(id, i, j, layerPacks, corePieces.get(`${i},${j}`), streetField, heights, { y0, yScale }, ground, footprintCells, i90?.holes ?? null, tileProps.get(`${i},${j}`), runs, art, scenery.get(`${i},${j}`), water);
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
    tileList.push({ id, x: i * STREAM_TILE, z: j * STREAM_TILE, bytes: gz.length, ...(terrain ? { terrain } : {}) });
    tileGzTotal += gz.length;
  }
  // The squares' tiles, from their pieces (each wrote only the tiles in its square), as this build's.
  for (const p of cellPieces) {
    for (const t of p.meta.tiles.list) {
      const payload = restamped(await readFile(new URL(`tiles/${t.id}.bin`, p.dir)));
      const gz = gzipSync(payload, { level: 9 });
      await writeFile(new URL(`${t.id}.bin`, tileDir), payload);
      await writeFile(new URL(`${t.id}.bin.gz`, tileDir), gz);
      tileList.push({ ...t, bytes: gz.length });
      tileGzTotal += gz.length;
    }
  }
  if (cellPieces.length) tileList.sort((a, b) => a.z - b.z || a.x - b.x);
  console.log(`tile LOD within ${TILE_LOD_ERROR} m: ${[...tileLodTriangles].map(([name, t]) => `${name} keeps ${Math.round((100 * t.lod) / t.full)}% of ${(t.full / 1000).toFixed(0)}k triangles`).join(', ')}`);
  console.log(`storefront lettering in tiles: ${(letterRaw / 1024).toFixed(0)} KB raw, ${(letterGz / 1024).toFixed(0)} KB gzip; art pages ${(artGz / 1024).toFixed(0)} KB gzip; ${letterTiles.join('; ')}`);

  // Lake Union and Portage Bay from the core, then Lake Washington, the ship canal and the cut,
  // packed into map.bin as integers.
  const lakeRings = packLakes(cellPieces.length ? joinLakes([allLakes, ...cellPieces.map((p) => p.join.lakes)]) : allLakes, core);
  const coreBytes = stamped(core.buffer());
  const laterBytes = later ? stamped(later.buffer()) : null;
  const farBytes = stamped(farBin.buffer());
  const regionBytes = stamped(regionBin.buffer());
  // The region's sparse props and collider boxes ride with region.bin, fetched after the first frame.
  const regionExtra = region ? { build: MAP_BUILD, signs: region.signs, lamps: region.lamps, blocks: far ? farBlocksClearOfRoads(far.blocks, region.roads) : [] } : null;
  // The minimap's and full map's vector data, in 2 km chunks fetched as the views need them.
  const vector = buildVectorChunks(vectorInput(terrain, ground, footprintCells, region, coreStreets), { size: DISTRICT_SIZE, x0: METRO_X0, z0: METRO_Z0 });
  // A joined map's vector chunks and sign atlases, one per 2 km district (the squares' own lattice):
  // the core's where no square is listed, a listed square's from its piece, and both in a square that
  // also holds core tiles (CORE_TILES): the chunk merged tile by tile and street by street, the core's
  // atlas beside the piece's (`-sq`) one, each lettering its own tiles.
  const pieceOf = (i: number, j: number) => cellPieces.find((p) => p.id === `d${i}_${j}`);
  const holdsCore = (i: number, j: number) => {
    const per = DISTRICT_SIZE / STREAM_TILE;
    const ti = (METRO_X0 + i * DISTRICT_SIZE) / STREAM_TILE;
    const tj = (METRO_Z0 + j * DISTRICT_SIZE) / STREAM_TILE;
    return ti < CORE_TILES.i1 && ti + per > CORE_TILES.i0 && tj < CORE_TILES.j1 && tj + per > CORE_TILES.j0;
  };
  const vectorChunks = vector.chunks.filter((c) => !pieceOf(c.i, c.j));
  const atlasFiles = [...signAtlases]
    .filter(([id]) => {
      const [i, j] = id.slice(1).split('_').map(Number);
      return !pieceOf(i, j) || holdsCore(i, j);
    })
    .map(([id, a]) => ({ id, bytes: a.bytes, gzip: a.gzip }));
  const unstamped = (bytes: Uint8Array) => bytes.subarray(0, bytes.length - STAMP_BYTES);
  for (const p of cellPieces) {
    const [i, j] = p.id.slice(1).split('_').map(Number);
    const id = `v${i}_${j}`;
    const own = p.meta.vector.list.some((c) => c.id === id) ? unstamped(await readFile(new URL(`vector/${id}.bin`, p.dir))) : null;
    const core = holdsCore(i, j) ? vector.chunks.find((c) => c.id === id) : undefined;
    // The piece also drew the core tiles of its square, from its own inputs: merged away there.
    const merged = holdsCore(i, j) ? (own || core ? mergeVectorChunks(core ? unstamped(core.bytes) : null, own, inCoreTile) : null) : own;
    if (merged) {
      const bytes = stamped(merged);
      vectorChunks.push({ id, i, j, bytes, gzip: gzipSync(bytes, { level: 9 }) });
    }
    const atlas = new URL(`signs/${p.id}-sq.bin`, p.dir);
    if (existsSync(atlas)) {
      const bytes = restamped(await readFile(atlas));
      atlasFiles.push({ id: `${p.id}-sq`, bytes, gzip: gzipSync(bytes, { level: 9 }) });
    }
  }
  const meta = {
    // Every file this build writes ends in this id (src/binview.ts stampOf); the page refuses to mix builds.
    build: MAP_BUILD,
    terrain: { ...overview.grid, y0, yScale },
    // The whole-map overview grids in map.bin, all on world axes: coarse heights for unloaded
    // tiles and the height fallback, ground class for their colours, shore heights for the water
    // away from the taxi. Each grid's samples sit at x0 + c * cell.
    // Coarse heights are `y0 + q * yScale` on a COARSE_STEP-times coarser step than the 2 m grid
    // (a joined map's on JOINED_HEIGHT_RANGE, the core's tiles on their own: TileHeader.heights).
    coarse: { cols: overview.coarse.cols, rows: overview.coarse.rows, cell: COARSE_CELL, x0: overview.grid.x0, z0: overview.grid.z0, y0: coarseQuant.y0, yScale: coarseQuant.yScale * COARSE_STEP },
    ground: { cols: overview.ground.cols, rows: overview.ground.rows, cell: GROUND_CELL, x0: overview.grid.x0, z0: overview.grid.z0 },
    shore: { base: SHORE_BASE, step: SHORE_STEP },
    shoreGrid: { cols: overview.shore.cols, rows: overview.shore.rows, cell: SHORE_CELL, x0: overview.grid.x0, z0: overview.grid.z0 },
    bytes: coreBytes.length,
    // A joined map's areas.bin, fetched after the first frame: each overview raster whole, its
    // crop over the core zeroed (map.bin's rasters are those crops), and the cliques of the
    // districts off the core (route.deferred).
    ...(laterBytes && crops && {
      areas: { bytes: laterBytes.length, crops, buffers: Object.fromEntries(Object.entries(later!.sections).filter(([name]) => !name.includes('.'))) },
    }),
    // Lake planes' rings (decoded into `lakes` by the page); every lake plane is flat.
    lakeRings,
    lakeLevel: LAKE_LEVEL,
    // Whole-map rasters; the streamed geometry, 2 m rasters and props live in map/tiles/.
    buffers: Object.fromEntries(Object.entries(core.sections).filter(([name]) => !name.includes('.'))),
    tiles: { size: STREAM_TILE, list: tileList },
    // Streets, signal poles and the local route graph live in map/districts/; the transit graph
    // and its cliques ride in map.bin.
    districts: districts.meta,
    route: districts.route,
    far: farLayers.length ? farLayers : null,
    spawn,
    places: districts.places,
    // The core grid and every street's extent: what the full map fits at its widest.
    streetBounds: streets.roads.reduce(
      (b, road) => {
        for (let i = 0; i < road.p.length; i += 2) {
          b.x0 = Math.min(b.x0, road.p[i]);
          b.x1 = Math.max(b.x1, road.p[i]);
          b.z0 = Math.min(b.z0, road.p[i + 1]);
          b.z1 = Math.max(b.z1, road.p[i + 1]);
        }
        return b;
      },
      { x0: overview.grid.x0, z0: overview.grid.z0, x1: overview.grid.x0 + (overview.grid.cols - 1) * CELL, z1: overview.grid.z0 + (overview.grid.rows - 1) * CELL },
    ),
    vector: { size: DISTRICT_SIZE, x0: METRO_X0, z0: METRO_Z0, list: vectorChunks.map(({ id, i, j, gzip }) => ({ id, i, j, bytes: gzip.length })) },
    // The storefront glyph atlas (glyphs.bin): where each character's field sits, per sign font.
    glyphs: glyphAtlas.meta,
    // People on the pilot blocks' sidewalks (8 numbers a spot), but not where a square stands in for the core.
    sitters: cellPieces.length ? Array.from({ length: sitters.spots.length / 8 }, (_, k) => sitters.spots.slice(k * 8, k * 8 + 8)).filter((spot) => !cellAt(spot[0], spot[2])).flat() : sitters.spots,
    encampments,
    neighborhoods: NEIGHBORHOODS,
    monorail: landmarks.monorail,
    // Each Dick's place's lots (a drop-off in one pays a Deluxe) and the lines at its windows.
    dicks: dicksSites(),
    // Where people stand at the hero records' stalls and walls.
    crowds: hero.crowds,
    // The deferred highway region's geometry layers and collision mesh; its props follow in region.json.
    region: region ? { layers: regionLayers, collision: regionCollisionTable } : null,
    // A joined map's squares: the far ground and the highway region step aside there (src/farfield.ts,
    // src/highways.ts; the far building masses only over resident tiles). And where it ends at a barricade (roads:check leaves those out): the core's
    // open sides with no listed square beyond, and each square's own (CellPlan.edges).
    ...(cellPieces.length
      ? {
          farHoles: cellPieces.map((p) => p.owner),
          openEdges: [...openEdges({ x0: X0, z0: Z0, x1: X1, z1: Z1 }, cellPieces.map((p) => p.owner)), ...(await piecesReady).flatMap((p) => p.edges)],
        }
      : {}),
    // Building heights, roofs and colours (buildings.bin): USGS 3DEP lidar and USDA NAIP are public
    // domain; King County lets its assessor data be copied and redistributed but not sold.
    attribution: `© OpenStreetMap contributors (ODbL) · Elevation: USGS 3DEP${measured ? ' · Buildings: USGS 3DEP lidar, USDA NAIP, King County Assessor' : ''}${lookCredit(looks.zones)}`,
  };

  const json = Buffer.from(JSON.stringify(meta));
  const coreGz = gzipSync(coreBytes, { level: 9 });
  const laterGz = laterBytes ? gzipSync(laterBytes, { level: 9 }) : null;
  const jsonGz = gzipSync(json, { level: 9 });
  const farGz = gzipSync(farBytes, { level: 9 });
  const regionGz = gzipSync(regionBytes, { level: 9 });
  const regionJson = Buffer.from(JSON.stringify(regionExtra));
  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(new URL('map.bin', OUT_DIR), coreBytes);
  await writeFile(new URL('map.bin.gz', OUT_DIR), coreGz);
  await writeFile(new URL('map.json', OUT_DIR), json);
  await writeFile(new URL('map.json.gz', OUT_DIR), jsonGz);
  if (laterBytes && laterGz) {
    await writeFile(new URL('areas.bin', OUT_DIR), laterBytes);
    await writeFile(new URL('areas.bin.gz', OUT_DIR), laterGz);
  } else {
    await rm(new URL('areas.bin', OUT_DIR), { force: true });
    await rm(new URL('areas.bin.gz', OUT_DIR), { force: true });
  }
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
    await writeFile(new URL('region.json', OUT_DIR), regionJson);
    await writeFile(new URL('region.json.gz', OUT_DIR), gzipSync(regionJson, { level: 9 }));
  } else {
    for (const name of ['region.bin', 'region.bin.gz', 'region.json', 'region.json.gz']) await rm(new URL(name, OUT_DIR), { force: true });
  }
  for (const dir of ['vector/', 'signs/']) {
    await rm(new URL(dir, OUT_DIR), { recursive: true, force: true });
    await mkdir(new URL(dir, OUT_DIR), { recursive: true });
  }
  // Whole-map files older builds wrote; the vector map, sign atlases and lookup tables now stream.
  for (const name of ['vector.bin', 'vector.bin.gz', 'signs.bin', 'signs.bin.gz', 'tables.bin', 'tables.bin.gz']) await rm(new URL(name, OUT_DIR), { force: true });
  for (const chunk of vectorChunks) {
    await writeFile(new URL(`vector/${chunk.id}.bin`, OUT_DIR), chunk.bytes);
    await writeFile(new URL(`vector/${chunk.id}.bin.gz`, OUT_DIR), chunk.gzip);
  }
  console.log(vector.summary);
  let signGz = 0;
  let signMax = 0;
  for (const { id, ...atlas } of atlasFiles) {
    await writeFile(new URL(`signs/${id}.bin`, OUT_DIR), atlas.bytes);
    await writeFile(new URL(`signs/${id}.bin.gz`, OUT_DIR), atlas.gzip);
    signGz += atlas.gzip.length;
    signMax = Math.max(signMax, atlas.gzip.length);
  }
  console.log(`sign atlases: ${atlasFiles.length} districts, ${(signGz / 1e6).toFixed(2)} MB gzip total (largest ${(signMax / 1e3).toFixed(0)} KB), ${new Set(signs.flatMap((s) => s.blades.map((b) => b.text))).size} distinct blade texts`);
  await writeFile(new URL('glyphs.bin', OUT_DIR), glyphAtlas.bytes);
  await writeFile(new URL('glyphs.bin.gz', OUT_DIR), glyphAtlas.gzip);
  // The streets the storefront matcher fronts buildings on, for world:check's letters-off-street; the game never loads it.
  // A joined map's: the core's and every square's (their storefronts front on their own streets).
  const named = [...shopStreets];
  for (const p of cellPieces) {
    const file = await readFile(new URL('named-streets.bin', p.dir));
    for (const pts of unpackNamedStreets(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer)) {
      named.push({ name: '', pts: Array.from({ length: pts.length / 2 }, (_, k): [number, number] => [pts[k * 2], pts[k * 2 + 1]]) });
    }
  }
  const namedBytes = packNamedStreets(named);
  await writeFile(new URL('named-streets.bin', OUT_DIR), namedBytes);
  await writeFile(new URL('named-streets.bin.gz', OUT_DIR), gzipSync(namedBytes, { level: 9 }));
  // Every recorded storefront sign as drawn, or why it was not, for world:check's signs section; the game never loads it.
  // (The matcher also lists a business that fronts another street than its own as unmatched: it has a frontage.)
  const fronted = new Set(fronts.frontages.map((f) => f.business.key));
  const unplaced = fronts.unmatched.filter(({ business: b }) => !fronted.has(b.key)).flatMap(({ business: b, reason }) => (looks.records[b.key]?.signs ?? []).map((s, i): PlacedSign => ({
    key: b.key, name: b.name, sign: i, kind: s.kind, text: s.lines?.map((l) => l.text).join(' / ') || 'art', x: b.x, z: b.z, nx: 0, nz: 0, why: `on no frontage: ${reason}`,
  })));
  const placedBytes = new TextEncoder().encode(JSON.stringify([...kit.placed, ...unplaced], (_, v) => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v)));
  await writeFile(new URL('storefront-signs.json', OUT_DIR), placedBytes);
  await writeFile(new URL('storefront-signs.json.gz', OUT_DIR), gzipSync(placedBytes, { level: 9 }));
  features.write(`${new Date().toISOString().slice(0, 16)}Z`);

  const mb = (n: number) => (n / 1e6).toFixed(2);
  const kb = (n: number) => (n / 1e3).toFixed(1);
  const gzLength = (bytes: Uint8Array) => gzipSync(bytes, { level: 9 }).length;
  // The first drive is what must be on screen before the loading screen lifts: the index, the
  // overview rasters and backbone, the 500 m tiles within RESIDENT_RADIUS of the spawn and the
  // districts under them (the same rules src/streamtiles.ts and src/districts.ts apply at boot).
  const rectDistance = (x0: number, z0: number, size: number, x: number, z: number) =>
    Math.hypot(Math.max(x0 - x, 0, x - (x0 + size)), Math.max(z0 - z, 0, z - (z0 + size)));
  const resident = tileList.filter((tile) => rectDistance(tile.x, tile.z, STREAM_TILE, spawn.x, spawn.z) <= RESIDENT_RADIUS);
  const residentBytes = resident.reduce((sum, tile) => sum + tile.bytes, 0);
  const residentDistricts = districtList.filter((d) => rectDistance(districts.meta.x0 + d.i * DISTRICT_SIZE, districts.meta.z0 + d.j * DISTRICT_SIZE, DISTRICT_SIZE, spawn.x, spawn.z) <= RESIDENT_RADIUS);
  const residentDistrictBytes = residentDistricts.reduce((sum, d) => sum + d.bytes, 0);
  const firstDrive = coreGz.length + jsonGz.length + residentBytes + residentDistrictBytes;
  // Byte table: every map.json key and map.bin section, raw and gzip, and whether it grows with
  // the map's area. The fixed part does not; the rest is measured per km² of today's grid and
  // projected onto METRO.
  const FIXED_KEYS = new Set(['terrain', 'coarse', 'ground', 'shore', 'shoreGrid', 'bytes', 'lakeLevel', 'buffers', 'route', 'far', 'spawn', 'neighborhoods', 'monorail', 'region', 'attribution']);
  const proportionalJson: Record<string, unknown> = {};
  const fixedJson: Record<string, unknown> = {};
  console.log('bytes: section | raw KB | gzip KB | scales with area');
  for (const [key, value] of Object.entries(meta)) {
    const raw = Buffer.from(JSON.stringify(value));
    const fixed = FIXED_KEYS.has(key);
    (fixed ? fixedJson : proportionalJson)[key] = value;
    console.log(`bytes: map.json ${key} | ${kb(raw.length)} | ${kb(gzLength(raw))} | ${fixed ? 'fixed' : 'area'}`);
  }
  for (const [name, section] of Object.entries(core.sections)) {
    const width = section.type === 'Uint16Array' || section.type === 'Int16Array' ? 2 : section.type === 'Uint8Array' ? 1 : 4;
    const bytes = coreBytes.subarray(section.offset, section.offset + section.length * width);
    console.log(`bytes: map.bin ${name} | ${kb(bytes.length)} | ${kb(gzLength(bytes))} | area`);
  }
  if (later && laterBytes) {
    for (const [name, section] of Object.entries(later.sections)) {
      const width = section.type === 'Uint16Array' || section.type === 'Int16Array' ? 2 : section.type === 'Uint8Array' ? 1 : 4;
      const bytes = laterBytes.subarray(section.offset, section.offset + section.length * width);
      console.log(`bytes: areas.bin ${name} | ${kb(bytes.length)} | ${kb(gzLength(bytes))} | area`);
    }
  }
  const areaKm2 = ((COLS - 1) * (ROWS - 1) * CELL * CELL) / 1e6;
  const METRO_KM2 = 793.3;
  const scaling = coreGz.length + gzLength(Buffer.from(JSON.stringify(proportionalJson)));
  const fixedFirst = gzLength(Buffer.from(JSON.stringify(fixedJson))) + residentBytes + residentDistrictBytes;
  const perKm2 = scaling / areaKm2;
  console.log(
    `bytes: what still scales with area: ${kb(scaling)} KB gzip over ${areaKm2.toFixed(2)} km² = ${(perKm2 / 1e3).toFixed(2)} KB/km²; ` +
      `fixed first-drive part ${mb(fixedFirst)} MB (map.json fixed keys + ${resident.length} resident tiles + ${residentDistricts.length} resident districts); ` +
      `METRO ${METRO_KM2} km² projection ${mb(fixedFirst + perKm2 * METRO_KM2)} MB gzip (assumes METRO's per-km² overview, backbone and index bytes equal today's grid's)`,
  );
  const coarseGz = gzLength(coarseBytes);
  console.log(
    `terrain: ${mb(coarseBytes.length)} MB raw / ${mb(coarseGz)} MB gzip (whole ${CCOLS}x${CROWS} ${COARSE_CELL} m grid; ` +
      `the ${COLS}x${ROWS} 2 m detail rides in the tiles, ${mb(tileTerrainRaw)} MB raw)`,
  );
  console.log(
    `tiles: ${tileList.length} at ${STREAM_TILE} m, ${mb(tileGzTotal)} MB gzip total (mean ${(tileGzTotal / 1024 / tileList.length).toFixed(0)} KB, ` +
      `max ${(Math.max(...tileList.map((t) => t.bytes)) / 1024).toFixed(0)} KB); ` +
      `resident ring ${resident.length} tiles ${mb(residentBytes)} MB gzip; deferred core ${mb(tileGzTotal - residentBytes)} MB gzip`,
  );
  console.log(
    `districts: ${districtList.length} at ${DISTRICT_SIZE} m, ${mb(districts.gzTotal)} MB gzip total (max ${kb(Math.max(...districtList.map((d) => d.bytes)))} KB), ` +
      `${districts.roads} road entries for ${streets.roads.length} roads; resident ${residentDistricts.map((d) => d.id).join(' ')} ${mb(residentDistrictBytes)} MB gzip`,
  );
  console.log(`deferred: far.bin ${mb(farGz.length)} MB gzip, region.bin ${mb(regionGz.length)} MB gzip (fetched after the near ring)${laterGz ? `; areas.bin ${mb(laterGz.length)} MB gzip (the squares' overview and cliques, fetched after the first frame)` : ''}`);
  // Neither the vector map nor the sign atlases load at boot: their chunks follow the views and the tiles.
  const vectorGz = vectorChunks.reduce((n, c) => n + c.gzip.length, 0);
  console.log(`streamed, not at boot: vector chunks ${mb(vectorGz)} MB gzip (${(vectorGz / 1e3 / areaKm2).toFixed(2)} KB/km² of today's grid), sign atlases ${mb(signGz)} MB gzip`);
  const collisionLine = (build: CollisionBuild, bytes: number) =>
    `${(build.sourceTriangles / 1000).toFixed(0)}k drawn tris -> ${(build.triangles / 1000).toFixed(0)}k in ${build.pieces.reduce((n, p) => n + p.colliders.length, 0)} colliders`
    + `${build.skirts ? ` (${(build.skirts / 1000).toFixed(0)}k skirt tris dropped)` : ''}, ${mb(bytes)} MB encoded`;
  console.log(`collision: core ${collisionLine(coreCollision, tileCollisionBytes)}; region ${collisionLine(regionCollision, regionCollisionBytes)}`);
  console.log(
    `wrote map.bin ${mb(coreBytes.length)} MB raw / ${mb(coreGz.length)} MB gzip; map.json ${mb(json.length)} / ${mb(jsonGz.length)} gzip; ` +
      `first drive ${mb(firstDrive)} MB gzip (map.bin ${mb(coreGz.length)} + map.json ${mb(jsonGz.length)} + ${resident.length} resident tiles ${mb(residentBytes)} + ` +
      `${residentDistricts.length} resident districts ${mb(residentDistrictBytes)}) in ${((performance.now() - t0) / 1000).toFixed(1)}s`,
  );
}

await main();
