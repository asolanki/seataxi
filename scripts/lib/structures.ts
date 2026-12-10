/**
 * Structures the bare-earth DEM cannot hold. USGS 3DEP strips bridges, lids and overpasses,
 * so Freeway Park and the Convention Center come back as an open I-5 trench. What is built
 * over or under the ground comes from OSM instead:
 *
 * - Tunnels are never driven or drawn (streets.ts isDrivable). Freeway tunnels just below the
 *   surface get their lid back as solid ground over the tube, and every tunnel mouth that
 *   meets a street, with ground standing over it, gets a portal headwall.
 * - Bridge decks run between their ends (streets.ts solveBridges) and stand on piers.
 */
import * as THREE from 'three';
import { CELL, COLS, ROWS, X0, Z0, MeshData, pointInRing, sampleGrid, type OsmWay, type Ring } from './mapdata.ts';
import { centerlineRuns, endKey, isDrivableCover, isRoadway, isTunnel, roadWidth, solveEnds, type Road, type SegmentIndex } from './streets.ts';
import { stationNormal } from './barriers.ts';

/** Ways that run in the I-5 trench: the only tubes the DEM shows uncovered. */
const FREEWAY = /^(motorway|motorway_link|trunk|trunk_link)$/;
/** Deeper bores (SR 99 at layer -3…-8) run under undisturbed ground, which the DEM already has right. */
const LID_MIN_LAYER = -2;
/**
 * A freeway OSM marks as below something (layer<0, covered) that mostly runs inside a park is
 * under a lid park — I-5 under Freeway Park — even where nobody tagged it a tunnel.
 */
const UNDER_PARK = 0.4;
/** Roadway to top of lid: 16 ft (4.9 m) vertical clearance plus the deck structure. */
const LID_CLEARANCE = 6.5;
/** The lid is held up to clearance this far past the tube's roadway edge… */
const LID_SOLID = 1.5;
/** …and eases down to the surrounding ground out to here. */
const LID_MARGIN = 6;
/** Tubes longer than this that run beside open lanes for most of their length are stacked under them. */
const STACKED_MIN_LENGTH = 50;
const STACKED_SHARE = 0.5;
/** Open freeway lanes beside or between tubes stay this far clear of the lid. */
const OPEN_MARGIN = 1;
/** Lid cells this close (in cells) to open lanes keep their height through carving. */
const LOCK_CELLS = 3;
/** Projected SOR on the lid surface: a membrane over the tubes, pinned to the trench rims. */
const LID_ITERATIONS = 400;
const LID_OMEGA = 1.85;

const PORTAL_OPENING = 5.2;
/** A tunnel end is a portal only where this much ground stands over the roadway just inside it. */
const PORTAL_MIN_COVER = 4;
const PORTAL_FRONT = CELL + 0.6; // headwall face sits out past the terrain's one-cell step
const PORTAL_BACK = 1.5;
const PORTAL_RECESS = 0.8;
const PORTAL_PARAPET = 1.1;

/** Headroom in a building passage: enough for a truck, low enough to read as a ceiling. */
const PASSAGE_CLEARANCE = 5.4;
const PASSAGE_MARGIN = 0.5;
const PASSAGE_LAMP_SPACING = 8;
const PASSAGE_FACE_HEIGHT = 1;
const PASSAGE_CEILING_COLOR = new THREE.Color('#f2f4f1');
const PASSAGE_COVE = new THREE.Color('#fff8e2');
const PASSAGE_FACE = new THREE.Color('#cfc6b1');
const PASSAGE_LAMP = new THREE.Color('#fffbe8');

const PIER_SPACING = 26;
/** Deck underside (fascia bottom) above ground before a pier is needed. */
const PIER_MIN_GAP = 3;
const FASCIA_DEPTH = 1.3;
const PIER_SIZE = 1.2;

const CONCRETE = new THREE.Color('#b3ada2');
const CONCRETE_DARK = new THREE.Color('#8f897f');
const TUNNEL_DARK = new THREE.Color('#16181b');

export interface Tube {
  way: OsmWay;
  pts: [number, number][];
  width: number;
  /** Shallow freeway tube under a lid the DEM lost. */
  lid: boolean;
  /** Roadway height along pts. */
  heights: number[];
}

export interface Portal {
  x: number;
  z: number;
  /** Unit direction into the tube. */
  dx: number;
  dz: number;
  half: number;
  reach: number;
}

export interface Lids {
  /** 1 where the terrain is a rebuilt lid: greenbelt slopes leave it alone. */
  mask: Uint8Array;
  /** Lid cells by open lanes (retaining walls, portal faces): street shoulders never ramp them. */
  locked: Uint8Array;
  portals: Portal[];
  tubes: Tube[];
  cells: number;
  maxRaise: number;
}

const layerOf = (way: OsmWay) => {
  const layer = parseInt(way.tags.layer ?? '0', 10);
  return Number.isFinite(layer) ? layer : 0;
};

/** Share of a run's points that lie inside any of `rings`. */
function insideShare(pts: [number, number][], rings: Ring[]): number {
  let n = 0;
  for (const [x, z] of pts) if (rings.some((r) => pointInRing(x, z, r))) n++;
  return n / pts.length;
}

/** Every drivable-class tunnel in the map, plus covered freeway under parks, as resampled centerlines. */
export function buildTubes(ways: OsmWay[], nodes: Map<number, [number, number]>, parks: Ring[]): Tube[] {
  const tubes: Tube[] = [];
  for (const way of ways) {
    if (!isRoadway(way.tags) || (way.tags.bridge && way.tags.bridge !== 'no')) continue;
    const freeway = FREEWAY.test(way.tags.highway);
    const below = layerOf(way) < 0 || (!!way.tags.covered && way.tags.covered !== 'no');
    const runs = centerlineRuns(way, nodes);
    if (!isTunnel(way.tags) && !(freeway && below && runs.length && insideShare(runs.flat(), parks) >= UNDER_PARK)) continue;
    // Covered freeway the core keeps drivable at grade (I-5 and its express lanes under Freeway Park
    // and the Convention Center, SR 520 under the Montlake lid): a raised lid has no bore, so
    // lidding it would sever the corridor and spray portals at every OSM way joint.
    if (isDrivableCover(way.tags)) continue;
    // Untagged tunnel depth: assume just below the surface.
    const lid = freeway && (way.tags.layer === undefined || layerOf(way) >= LID_MIN_LAYER);
    for (const pts of runs) tubes.push({ way, pts, width: roadWidth(way.tags), lid, heights: [] });
  }
  return tubes;
}

/** Visit every terrain cell within `reach` of segment a→b, with the clamped and raw projection. */
function eachNear(a: [number, number], b: [number, number], reach: number, visit: (k: number, t: number, raw: number, d: number) => void) {
  const [ax, az] = a;
  const [bx, bz] = b;
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz || 1;
  const c0 = Math.max(0, Math.floor((Math.min(ax, bx) - reach - X0) / CELL));
  const c1 = Math.min(COLS - 1, Math.ceil((Math.max(ax, bx) + reach - X0) / CELL));
  const r0 = Math.max(0, Math.floor((Math.min(az, bz) - reach - Z0) / CELL));
  const r1 = Math.min(ROWS - 1, Math.ceil((Math.max(az, bz) + reach - Z0) / CELL));
  for (let r = r0; r <= r1; r++) {
    const z = Z0 + r * CELL;
    for (let c = c0; c <= c1; c++) {
      const x = X0 + c * CELL;
      const raw = ((x - ax) * dx + (z - az) * dz) / len2;
      const t = THREE.MathUtils.clamp(raw, 0, 1);
      const d = Math.hypot(x - (ax + dx * t), z - (az + dz * t));
      if (d <= reach) visit(r * COLS + c, t, raw, d);
    }
  }
}

/**
 * Tube profiles and portals, then the lids: cells over a shallow freeway tube are lifted to at
 * least LID_CLEARANCE over its roadway, and the lid surface spans smoothly to the trench rims.
 * Open freeway lanes are never covered, and the lid stops square at each portal, so the road
 * drops into a mouth instead of ramping up onto the park. Run before carveRoads.
 */
export function raiseLids(terrain: Float32Array, tubes: Tube[], roads: Road[]): Lids {
  const N = terrain.length;
  const ground = new Map<string, number>();
  for (const r of roads) {
    if (r.bridge) continue;
    for (const [x, z] of [r.pts[0], r.pts[r.pts.length - 1]]) ground.set(endKey(x, z), sampleGrid(terrain, x, z));
  }
  const ends = solveEnds(tubes, terrain, (k) => ground.get(k));
  const portals: Portal[] = [];
  const portalAt = new Map<Tube, [boolean, boolean]>();
  // Open freeway lanes (1): never lidded, and the membrane neither pins to nor leaks into them.
  // Freeway viaducts (2) only tell stacked tubes apart.
  const open = new Uint8Array(N);
  for (const r of roads) {
    if (!FREEWAY.test(r.way.tags.highway)) continue;
    const mark = r.bridge ? 2 : 1;
    for (let i = 1; i < r.pts.length; i++) eachNear(r.pts[i - 1], r.pts[i], r.width / 2 + OPEN_MARGIN, (k) => (open[k] = Math.min(open[k] || mark, mark)));
  }
  const freewayAt = (x: number, z: number) => {
    const c = Math.round((x - X0) / CELL);
    const r = Math.round((z - Z0) / CELL);
    return c >= 0 && c < COLS && r >= 0 && r < ROWS && open[r * COLS + c] > 0;
  };

  for (const tube of tubes) {
    const [h0, h1] = ends.get(tube)!;
    const last = tube.pts.length - 1;
    // Where the DEM still has the lid (or the street over a bored tunnel), the straight profile wins.
    tube.heights = tube.pts.map(([x, z], i) => Math.min(THREE.MathUtils.lerp(h0, h1, i / last), sampleGrid(terrain, x, z)));
    if (tube.lid) {
      // A long tube that hugs open lanes the whole way runs under them (I-5 express lanes under
      // the mainline): the ground over it is that roadway, not a lid.
      let length = 0;
      let beside = 0;
      const half = tube.width / 2;
      tube.pts.forEach(([x, z], i) => {
        const [ax, az] = tube.pts[Math.max(0, i - 1)];
        const [bx, bz] = tube.pts[Math.min(last, i + 1)];
        const len = Math.hypot(bx - ax, bz - az) || 1;
        const nx = (-(bz - az) / len) * half;
        const nz = ((bx - ax) / len) * half;
        if (i) length += Math.hypot(x - ax, z - az);
        if (freewayAt(x, z) || freewayAt(x + nx, z + nz) || freewayAt(x - nx, z - nz)) beside++;
      });
      if (length >= STACKED_MIN_LENGTH && beside / tube.pts.length >= STACKED_SHARE) tube.lid = false;
    }
    const at: [boolean, boolean] = [false, false];
    for (const [end, i, j] of [[0, 0, Math.min(last, 2)], [1, last, Math.max(0, last - 2)]] as const) {
      const [x, z] = tube.pts[i];
      if (!ground.has(endKey(x, z)) || i === j) continue;
      const len = Math.hypot(tube.pts[j][0] - x, tube.pts[j][1] - z);
      const half = tube.width / 2;
      portals.push({ x, z, dx: (tube.pts[j][0] - x) / len, dz: (tube.pts[j][1] - z) / len, half, reach: tube.lid ? half + LID_SOLID : half + 1.5 });
      at[end] = true;
    }
    portalAt.set(tube, at);
  }

  // Cells over the tube must clear it; the rest of the lid's reach is free membrane that eases
  // down to the rims, so lid edges read as banks rather than a staircase of 2 m cells.
  const need = new Float32Array(N).fill(-Infinity);
  const mask = new Uint8Array(N);
  for (const tube of tubes) {
    if (!tube.lid) continue;
    const [p0, p1] = portalAt.get(tube)!;
    const last = tube.pts.length - 1;
    const solid = tube.width / 2 + LID_SOLID;
    for (let i = 1; i <= last; i++) {
      const ha = tube.heights[i - 1];
      const hb = tube.heights[i];
      eachNear(tube.pts[i - 1], tube.pts[i], tube.width / 2 + LID_MARGIN, (k, t, raw, d) => {
        // Square end at a portal: nothing past the mouth.
        if ((p0 && i === 1 && raw < 0) || (p1 && i === last && raw > 1) || open[k] === 1) return;
        mask[k] = 1;
        if (d <= solid) need[k] = Math.max(need[k], THREE.MathUtils.lerp(ha, hb, t) + LID_CLEARANCE);
      });
    }
  }

  const cells: number[] = [];
  for (let k = 0; k < N; k++) if (mask[k]) cells.push(k);
  const floor = new Float32Array(N);
  const v = terrain.slice();
  for (const k of cells) v[k] = floor[k] = Math.max(terrain[k], need[k]);
  for (let iter = 0; iter < LID_ITERATIONS; iter++) {
    for (const k of cells) {
      const c = k % COLS;
      let sum = 0;
      let n = 0;
      for (const nk of [c > 0 ? k - 1 : -1, c < COLS - 1 ? k + 1 : -1, k - COLS, k + COLS]) {
        if (nk < 0 || nk >= N || open[nk] === 1) continue;
        sum += v[nk];
        n++;
      }
      if (n) v[k] = Math.max(floor[k], v[k] + LID_OMEGA * (sum / n - v[k]));
    }
  }
  let maxRaise = 0;
  for (const k of cells) {
    maxRaise = Math.max(maxRaise, v[k] - terrain[k]);
    terrain[k] = v[k];
  }
  // Lid cells next to open lanes are retaining walls and portal faces: carving must not ramp them.
  const locked = new Uint8Array(N);
  for (const k of cells) {
    const c = k % COLS;
    const r = (k - c) / COLS;
    for (let dr = -LOCK_CELLS; dr <= LOCK_CELLS && !locked[k]; dr++) {
      for (let dc = -LOCK_CELLS; dc <= LOCK_CELLS; dc++) {
        const rr = r + dr;
        const cc = c + dc;
        if (rr >= 0 && rr < ROWS && cc >= 0 && cc < COLS && open[rr * COLS + cc] === 1) {
          locked[k] = 1;
          break;
        }
      }
    }
  }
  return { mask, locked, portals, tubes, cells: cells.length, maxRaise };
}

/** One flat-colored quad with its own vertices. */
function face(m: MeshData, a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3, color: THREE.Color) {
  m.quad(m.vert(a.x, a.y, a.z, color), m.vert(b.x, b.y, b.z, color), m.vert(c.x, c.y, c.z, color), m.vert(d.x, d.y, d.z, color));
}

/**
 * Box spanning [u0,u1] along unit (ux,uz) and [v0,v1] across it, from y0 to y1, about (x,z).
 * Bottom left open: it always stands in the ground.
 */
function box(m: MeshData, x: number, z: number, ux: number, uz: number, u0: number, u1: number, v0: number, v1: number, y0: number, y1: number, color: THREE.Color, top = color) {
  const p = (u: number, v: number, y: number) => new THREE.Vector3(x + ux * u - uz * v, y, z + uz * u + ux * v);
  face(m, p(u0, v0, y0), p(u1, v0, y0), p(u1, v0, y1), p(u0, v0, y1), color);
  face(m, p(u1, v1, y0), p(u0, v1, y0), p(u0, v1, y1), p(u1, v1, y1), color);
  face(m, p(u0, v1, y0), p(u0, v0, y0), p(u0, v0, y1), p(u0, v1, y1), color);
  face(m, p(u1, v0, y0), p(u1, v1, y0), p(u1, v1, y1), p(u1, v0, y1), color);
  face(m, p(u0, v0, y1), p(u1, v0, y1), p(u1, v1, y1), p(u0, v1, y1), top);
}

/**
 * Concrete headwalls with a dark mouth at each tunnel portal. Built after carving, so the
 * opening starts at the street the car drives on. Goes into the deck mesh: it is solid.
 * Returns how many were built.
 */
export function buildPortals(portals: Portal[], terrain: Float32Array, decks: MeshData): number {
  let n = 0;
  for (const p of portals) {
    const road = sampleGrid(terrain, p.x - p.dx * (PORTAL_FRONT + 1), p.z - p.dz * (PORTAL_FRONT + 1));
    // Ground over the tube just inside the mouth, across the headwall's width.
    let cover = -Infinity;
    for (let s = -1; s <= 1; s += 0.25) {
      cover = Math.max(cover, sampleGrid(terrain, p.x + p.dx * (CELL + 1) - p.dz * s * p.reach, p.z + p.dz * (CELL + 1) + p.dx * s * p.reach));
    }
    if (cover < road + PORTAL_MIN_COVER) continue;
    const top = Math.max(cover, road + PORTAL_OPENING + 1) + PORTAL_PARAPET;
    const open = p.half - 0.3;
    const y0 = road - 1;
    const y1 = road + PORTAL_OPENING;
    // u runs into the tube, v across it (+v = left of the way in).
    const f = -PORTAL_FRONT;
    box(decks, p.x, p.z, p.dx, p.dz, f, PORTAL_BACK, -p.reach, -open, y0, top, CONCRETE);
    box(decks, p.x, p.z, p.dx, p.dz, f, PORTAL_BACK, open, p.reach, y0, top, CONCRETE);
    box(decks, p.x, p.z, p.dx, p.dz, f, PORTAL_BACK, -open, open, y1, top, CONCRETE);
    // The mouth: dark reveal and back, recessed behind the face.
    box(decks, p.x, p.z, p.dx, p.dz, f + PORTAL_RECESS, PORTAL_BACK, -open, open, y0, y1, TUNNEL_DARK);
    // A darker band where the face meets the lid reads as the parapet coping.
    box(decks, p.x, p.z, p.dx, p.dz, f - 0.15, f + 0.6, -p.reach - 0.15, p.reach + 0.15, top - 0.35, top, CONCRETE_DARK);
    n++;
  }
  return n;
}

/**
 * Ceilings for drivable building passages. Where a street runs under a building, the only
 * geometry overhead is the building's dark underside: the Convention Center passage reads as a
 * black void. One ceiling, a row of lights and a lit portal face at each mouth — all in the
 * existing deck mesh, so no extra draw call — make it read as a passage. Tunnels through rock
 * are skipped: the DEM is the drivable surface only where the passage is open at street level.
 * Returns how many passages were lit.
 */
export function buildPassages(tubes: Tube[], terrain: Float32Array, decks: MeshData): number {
  let n = 0;
  for (const tube of tubes) {
    if (tube.lid || FREEWAY.test(tube.way.tags.highway) || !isRoadway(tube.way.tags) || !isTunnel(tube.way.tags)) continue;
    if (tube.pts.length < 4) continue;
    let shallow = true;
    for (let i = 0; i < tube.pts.length; i++) {
      if (Math.abs(sampleGrid(terrain, tube.pts[i][0], tube.pts[i][1]) - tube.heights[i]) > 4) {
        shallow = false;
        break;
      }
    }
    if (!shallow) continue;

    const last = tube.pts.length - 1;
    const half = tube.width / 2 + PASSAGE_MARGIN;
    const along = new Float64Array(tube.pts.length);
    for (let i = 1; i <= last; i++) along[i] = along[i - 1] + Math.hypot(tube.pts[i][0] - tube.pts[i - 1][0], tube.pts[i][1] - tube.pts[i - 1][1]);
    const ceiling = tube.pts.map(([x, z]) => sampleGrid(terrain, x, z) + PASSAGE_CLEARANCE);
    const normalAt = (i: number): [number, number] => {
      const [ax, az] = tube.pts[Math.max(0, i - 1)];
      const [bx, bz] = tube.pts[Math.min(last, i + 1)];
      const len = Math.hypot(bx - ax, bz - az) || 1;
      return [-(bz - az) / len, (bx - ax) / len];
    };

    // The ceiling itself: a strip over the roadway, its underside the lighter colour, with a
    // warm cove strip down each edge so the passage is lit without a light for every metre.
    for (let i = 1; i <= last; i++) {
      const [ax, az] = tube.pts[i - 1];
      const [bx, bz] = tube.pts[i];
      const [nax, naz] = normalAt(i - 1);
      const [nbx, nbz] = normalAt(i);
      decks.quad(
        decks.vert(ax + nax * half, ceiling[i - 1], az + naz * half, PASSAGE_CEILING_COLOR),
        decks.vert(bx + nbx * half, ceiling[i], bz + nbz * half, PASSAGE_CEILING_COLOR),
        decks.vert(bx - nbx * half, ceiling[i], bz - nbz * half, PASSAGE_CEILING_COLOR),
        decks.vert(ax - nax * half, ceiling[i - 1], az - naz * half, PASSAGE_CEILING_COLOR),
      );
      for (const side of [1, -1]) {
        decks.quad(
          decks.vert(ax + nax * half * side, ceiling[i - 1], az + naz * half * side, PASSAGE_COVE),
          decks.vert(bx + nbx * half * side, ceiling[i], bz + nbz * half * side, PASSAGE_COVE),
          decks.vert(bx + nbx * half * side, ceiling[i] - 0.35, bz + nbz * half * side, PASSAGE_COVE),
          decks.vert(ax + nax * half * side, ceiling[i - 1] - 0.35, az + naz * half * side, PASSAGE_COVE),
        );
        // A second band at shoulder height on the wall: two bright lines read as a lit passage.
        decks.quad(
          decks.vert(ax + nax * half * side, ceiling[i - 1] - 1.7, az + naz * half * side, PASSAGE_COVE),
          decks.vert(bx + nbx * half * side, ceiling[i] - 1.7, bz + nbz * half * side, PASSAGE_COVE),
          decks.vert(bx + nbx * half * side, ceiling[i] - 2, bz + nbz * half * side, PASSAGE_COVE),
          decks.vert(ax + nax * half * side, ceiling[i - 1] - 2, az + naz * half * side, PASSAGE_COVE),
        );
      }
    }

    // A row of warm lights down the middle, just under it.
    for (let lamp = PASSAGE_LAMP_SPACING; lamp < along[last]; lamp += PASSAGE_LAMP_SPACING) {
      let i = 1;
      while (i < last && along[i] < lamp) i++;
      const [nx, nz] = normalAt(i);
      const [ux, uz] = [nz, -nx];
      const [x, z] = tube.pts[i];
      const y = ceiling[i] - 0.03;
      const a = 0.8;
      const b = 0.35;
      decks.quad(
        decks.vert(x + ux * a + nx * b, y, z + uz * a + nz * b, PASSAGE_LAMP),
        decks.vert(x + ux * a - nx * b, y, z + uz * a - nz * b, PASSAGE_LAMP),
        decks.vert(x - ux * a - nx * b, y, z - uz * a - nz * b, PASSAGE_LAMP),
        decks.vert(x - ux * a + nx * b, y, z - uz * a + nz * b, PASSAGE_LAMP),
      );
    }

    // A lit header across each mouth, so the opening reads as a portal from outside and in.
    for (const end of [0, last] as const) {
      const [x, z] = tube.pts[end];
      const [nx, nz] = normalAt(end);
      const [ux, uz] = end === 0 ? [nz, -nx] : [-nz, nx]; // inward along the passage
      const w = half + 0.6;
      const base = ceiling[end];
      face(
        decks,
        new THREE.Vector3(x - nx * w, base, z - nz * w),
        new THREE.Vector3(x + nx * w, base, z + nz * w),
        new THREE.Vector3(x + nx * w, base + PASSAGE_FACE_HEIGHT, z + nz * w),
        new THREE.Vector3(x - nx * w, base + PASSAGE_FACE_HEIGHT, z - nz * w),
        PASSAGE_FACE,
      );
      face(
        decks,
        new THREE.Vector3(x + ux * 0.04 - nx * (w - 0.25), base + 0.06, z + uz * 0.04 - nz * (w - 0.25)),
        new THREE.Vector3(x + ux * 0.04 + nx * (w - 0.25), base + 0.06, z + uz * 0.04 + nz * (w - 0.25)),
        new THREE.Vector3(x + ux * 0.04 + nx * (w - 0.25), base + 0.36, z + uz * 0.04 + nz * (w - 0.25)),
        new THREE.Vector3(x + ux * 0.04 - nx * (w - 0.25), base + 0.36, z + uz * 0.04 - nz * (w - 0.25)),
        PASSAGE_LAMP,
      );
    }
    n++;
  }
  return n;
}

/**
 * Piers under bridge decks that stand clear of the ground: a pair of columns (one on narrow
 * decks) and a cap beam every PIER_SPACING. Columns never stand in a ground roadway, nor rise
 * through another deck under this one.
 * Returns how many piers were built.
 */
export function buildPiers(roads: Road[], terrain: Float32Array, index: SegmentIndex, decks: MeshData): number {
  let n = 0;
  for (const road of roads) {
    if (!road.bridge) continue;
    const half = road.width / 2;
    let along = 0;
    let next = PIER_SPACING / 2;
    let total = 0;
    for (let i = 1; i < road.pts.length; i++) total += Math.hypot(road.pts[i][0] - road.pts[i - 1][0], road.pts[i][1] - road.pts[i - 1][1]);
    for (let i = 1; i < road.pts.length - 1; i++) {
      along += Math.hypot(road.pts[i][0] - road.pts[i - 1][0], road.pts[i][1] - road.pts[i - 1][1]);
      if (along < next || total - along < PIER_SPACING / 3) continue;
      const [x, z] = road.pts[i];
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i + 1];
      const len = Math.hypot(bx - ax, bz - az) || 1;
      const ux = (bx - ax) / len;
      const uz = (bz - az) / len;
      const bank = road.bank?.[i] ?? 0;
      /** The deck's underside over lateral offset o (a banked deck is lower on one side). */
      const soffitAt = (o: number) => road.heights[i] + bank * o - FASCIA_DEPTH;
      const offsets = road.width >= 10 ? [-(half - 1.5), half - 1.5] : [0];
      const cols = offsets
        .map((o) => ({ o, x: x - uz * o, z: z + ux * o }))
        .filter((c) => index.clearance(c.x, c.z, -1) > PIER_SIZE)
        .map((c) => ({ ...c, g: sampleGrid(terrain, c.x, c.z) }))
        .filter((c) => soffitAt(c.o) - c.g > PIER_MIN_GAP)
        // A column rising to an upper deck would spear a deck under it: OSM draws the Ship Canal
        // Bridge's express lanes beside the mainline, not under it, so the mainline's piers landed on
        // the lower roadway, and SR 99's stood in the West Seattle Bridge's eastbound lanes at x -424.
        // The lower deck's own columns carry the stack.
        .filter((c) => !roads.some((o) => o !== road && o.bridge && o.heights.length === o.pts.length && o.pts.some((_, j) => {
          if (j === 0) return false;
          const [px, pz] = o.pts[j - 1];
          const [qx, qz] = o.pts[j];
          const t = Math.min(1, Math.max(0, ((c.x - px) * (qx - px) + (c.z - pz) * (qz - pz)) / ((qx - px) ** 2 + (qz - pz) ** 2 || 1)));
          const h = o.heights[j - 1] + (o.heights[j] - o.heights[j - 1]) * t;
          return Math.hypot(px + (qx - px) * t - c.x, pz + (qz - pz) * t - c.z) < o.width / 2 + PIER_SIZE && h > c.g && h < soffitAt(c.o);
        })));
      if (!cols.length) continue;
      next = along + PIER_SPACING;
      const s = PIER_SIZE / 2;
      for (const c of cols) box(decks, c.x, c.z, ux, uz, -s, s, -s, s, c.g - 0.5, soffitAt(c.o) - 0.5, CONCRETE);
      if (Math.abs(bank) < 0.005) {
        const v0 = Math.min(...cols.map((c) => c.o)) - s - 0.4;
        const v1 = Math.max(...cols.map((c) => c.o)) + s + 0.4;
        box(decks, x, z, ux, uz, -s - 0.1, s + 0.1, v0, v1, soffitAt(0) - 0.6, soffitAt(0), CONCRETE_DARK);
      } else {
        // A cross beam would have to tilt with the deck: each column takes a cap of its own.
        for (const c of cols) box(decks, c.x, c.z, ux, uz, -s - 0.1, s + 0.1, -s - 0.4, s + 0.4, soffitAt(c.o) - 0.6, soffitAt(c.o), CONCRETE_DARK);
      }
      n++;
    }
  }
  return n;
}

/** One square-section steel member, as four flat faces between its ends. */
function member(m: MeshData, a: [number, number, number], b: [number, number, number], r: number, color: THREE.Color) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const dz = b[2] - a[2];
  const len = Math.hypot(dx, dy, dz) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const uz = dz / len;
  // Two perpendiculars for the section: the world up (unless the member is vertical) and its cross.
  let sx = -uz;
  let sy = 0;
  let sz = ux;
  if (Math.hypot(sx, sz) < 1e-3) {
    sx = 1;
    sz = 0;
  }
  const sn = Math.hypot(sx, sy, sz);
  sx /= sn;
  sz /= sn;
  const tx = uy * sz - uz * sy;
  const ty = uz * sx - ux * sz;
  const tz = ux * sy - uy * sx;
  const corner = (p: [number, number, number], i: number, j: number) => m.vert(
    p[0] + sx * r * i + tx * r * j,
    p[1] + sy * r * i + ty * r * j,
    p[2] + sz * r * i + tz * r * j,
    color,
  );
  const quads: [number, number][] = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
  for (let k = 0; k < 4; k++) {
    const [i0, j0] = quads[k];
    const [i1, j1] = quads[(k + 1) % 4];
    m.quad(corner(a, i0, j0), corner(b, i0, j0), corner(b, i1, j1), corner(a, i1, j1));
  }
}

const TRUSS_PANEL = 12;
/** Truss depth (m): a mainline's road deck to its top chord, and the Ship Canal lower deck's. */
const TRUSS_HEIGHT = 6.4;
const TRUSS_HEIGHT_LOWER = 4.6;
const TRUSS_STEEL = new THREE.Color('#8d979c');
const TRUSS_STEEL_DARK = new THREE.Color('#67737a');

/**
 * Steel trusses along the high bridges' deck edges. Their parapets alone read as a concrete
 * viaduct; the Ship Canal Bridge and the Aurora Bridge are steel truss spans, and the chords and
 * Warren diagonals are what makes them recognisable from the water or the opposite shore.
 * `highway` way names carry the structure name on some ways and `bridge:name` on others.
 */
export function buildTrusses(roads: Road[], marks: MeshData): number {
  let panels = 0;
  for (const road of roads) {
    if (!road.bridge || road.heights.length !== road.pts.length) continue;
    const tags = road.way.tags;
    const name = `${tags.name ?? ''} ${tags['bridge:name'] ?? ''}`;
    const lower = /Ship Canal Bridge/.test(name) && /Express/.test(tags.ref ?? '');
    if (!/Ship Canal Bridge|Aurora Bridge/.test(name)) continue;
    const height = lower ? TRUSS_HEIGHT_LOWER : TRUSS_HEIGHT;
    const along = [0];
    for (let i = 1; i < road.pts.length; i++) along.push(along[i - 1] + Math.hypot(road.pts[i][0] - road.pts[i - 1][0], road.pts[i][1] - road.pts[i - 1][1]));
    const total = along[along.length - 1];
    const half = road.width / 2 + 0.55;
    for (const side of [1, -1] as const) {
      let prevBase: [number, number, number] | null = null;
      let prevTop: [number, number, number] | null = null;
      for (let station = 0; station <= total; station += TRUSS_PANEL) {
        let i = 1;
        while (i < road.pts.length - 1 && along[i] < station) i++;
        const [nx, nz] = stationNormal(road, i);
        const [x, z] = road.pts[i];
        const y = road.heights[i];
        const base: [number, number, number] = [x + nx * half * side, y + 0.1, z + nz * half * side];
        const top: [number, number, number] = [base[0], y + height, base[2]];
        member(marks, base, top, 0.15, TRUSS_STEEL_DARK);
        if (prevBase && prevTop) {
          // Top chord and one diagonal per panel: a Warren truss reads at a glance.
          member(marks, prevTop, top, 0.13, TRUSS_STEEL);
          member(marks, prevBase, top, 0.11, TRUSS_STEEL);
        }
        prevBase = base;
        prevTop = top;
        panels++;
      }
    }
  }
  return panels;
}
