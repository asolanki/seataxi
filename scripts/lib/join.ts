/**
 * Joining the map's pieces: the core, built in build-map.ts's own process, and the lattice
 * squares (scripts/lib/cellplan.ts), each built alone. A listed square owns its 2 km square less the
 * core's own tiles (the 500 m tiles wholly inside CORE_AREA, lattice.ts squareAt), and the core owns
 * everything else, so every stream tile, route node, street and signal pole comes from exactly one
 * piece. A square that holds core tiles shares its district's vector chunk (mergeVectorChunks) and
 * lists its blade atlas beside the core's. What spans pieces is redone over the joined map: the
 * route graph (joinGraphs), the district split and backbone, and the overview rasters (every piece
 * samples them on the core's lattice: lattice.ts GRID_LATTICE).
 */
import { readFile } from 'node:fs/promises';
import { openContainer, viewOf, type BufferView } from '../../src/binview.ts';
import type { CellId, Rect } from '../area.ts';
import type { StreetNetwork } from './streets.ts';
import type { GraphBuild } from './tables.ts';

type Vec3 = [number, number, number];
/** A grid of samples at x0 + c * cell, z0 + r * cell. */
export interface Grid { cols: number; rows: number; cell: number; x0: number; z0: number }
export interface TileEntry { id: string; x: number; z: number; bytes: number; terrain?: { x: number; z: number; cols: number; rows: number } }
export interface ChunkEntry { id: string; i: number; j: number; bytes: number }

/** What a square's build writes for the join (build-map.ts, join.bin): the inputs of the split and the overview. */
export interface JoinHeader {
  grid: Grid;
  coarse: { cols: number; rows: number; view: BufferView };
  ground: { cols: number; rows: number; view: BufferView };
  shore: { cols: number; rows: number; view: BufferView };
  graph: GraphBuild;
  places: { name: string; node: number }[];
  streets: StreetNetwork;
  signals: [number, number][];
  lakes: [number, number][][];
}

/** The overview rasters of one piece on its own grid. */
export interface Overview {
  grid: Grid;
  coarse: { cols: number; rows: number; values: Uint16Array };
  ground: { cols: number; rows: number; values: Uint8Array };
  shore: { cols: number; rows: number; values: Uint8Array };
}

/** A lattice square's piece as the join reads it. */
export interface CellPiece {
  id: CellId;
  dir: URL;
  owner: Rect;
  meta: {
    terrain: Grid & { y0: number; yScale: number };
    tiles: { size: number; list: TileEntry[] };
    vector: { size: number; x0: number; z0: number; list: ChunkEntry[] };
  };
  join: JoinHeader;
  overview: Overview;
}

export async function readCellPiece(id: CellId, dir: URL, owner: Rect): Promise<CellPiece> {
  const meta = JSON.parse(await readFile(new URL('map.json', dir), 'utf8')) as CellPiece['meta'];
  const file = await readFile(new URL('join.bin', dir));
  const bin = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer;
  const { header: join, base } = openContainer<JoinHeader>(bin);
  return {
    id, dir, owner, meta, join,
    overview: {
      grid: join.grid,
      coarse: { cols: join.coarse.cols, rows: join.coarse.rows, values: viewOf<Uint16Array>(bin, join.coarse.view, base) },
      ground: { cols: join.ground.cols, rows: join.ground.rows, values: viewOf<Uint8Array>(bin, join.ground.view, base) },
      shore: { cols: join.shore.cols, rows: join.shore.rows, values: viewOf<Uint8Array>(bin, join.shore.view, base) },
    },
  };
}

export const inRect = (r: Rect, x: number, z: number) => x >= r.x0 && x < r.x1 && z >= r.z0 && z < r.z1;

/**
 * One overview raster over the joined 2 m grid (`joined`): each sample from the piece owning its
 * point (`pieceAt`, the core where no square does), clamped into that piece's raster, which
 * reproduces the edge a whole-map build clamps to outside every piece. `cell` is the raster's
 * spacing and `extra` the samples it keeps past the grid's last (the coarse raster keeps two).
 * `outside`, when given, is the value of a sample past the edge of its piece's raster instead:
 * the joined grid is the box round every piece, so a square's corner of it (the Sound west of
 * the Ballard squares, Magnolia's shore south of them) would otherwise repeat the core's edge
 * across open water.
 */
export function joinRaster<T extends Uint16Array | Uint8Array>(
  joined: Grid,
  cell: number,
  extra: number,
  pieceAt: (x: number, z: number) => { overview: Overview },
  of: (o: Overview) => { cols: number; rows: number; values: T },
  make: (n: number) => T,
  outside?: number,
): { cols: number; rows: number; values: T } {
  const cols = Math.floor(((joined.cols - 1) * joined.cell) / cell) + extra;
  const rows = Math.floor(((joined.rows - 1) * joined.cell) / cell) + extra;
  const values = make(cols * rows);
  for (let r = 0; r < rows; r++) {
    const z = joined.z0 + r * cell;
    for (let c = 0; c < cols; c++) {
      const x = joined.x0 + c * cell;
      const { overview } = pieceAt(x, z);
      const src = of(overview);
      const uc = Math.round((x - overview.grid.x0) / cell);
      const ur = Math.round((z - overview.grid.z0) / cell);
      if (outside !== undefined && (uc < 0 || uc >= src.cols || ur < 0 || ur >= src.rows)) {
        values[r * cols + c] = outside;
        continue;
      }
      const sc = Math.min(src.cols - 1, Math.max(0, uc));
      const sr = Math.min(src.rows - 1, Math.max(0, ur));
      values[r * cols + c] = src.values[sr * src.cols + sc];
    }
  }
  return { cols, rows, values };
}

/** How far (m) a fare stop may move onto the joined graph: routes.ts HOME_SNAP. */
const PLACE_RESNAP_M = 80;
/**
 * How far (m, planar) the far end of a hop crossing a piece line may be from the neighbour's node
 * it lands on. Junctions are OSM nodes at the same position in both builds; resampled centreline
 * points are counted from the way's start (streets.ts alongStart) but the core counts from its
 * clipped run, so they land up to half a ROUTE_STEP (8 m) apart.
 */
const RESOLVE_M = 6;
/** ... and how far apart in height: a hop never lands on the road over or under it. */
const RESOLVE_DY = 2.5;

/**
 * Join the pieces' route graphs into one. Each piece's graph covers its halo too; a node is taken
 * from the piece that owns its position, and an edge from the piece that owns its first node. The
 * far end of an edge that crosses a piece line is found in the neighbour by position: exactly
 * (OSM junctions, rounded to the centimetre) or else the nearest node within RESOLVE_M. Islands
 * are dropped here, once the pieces are joined (each square keeps all of its nodes).
 */
export function joinGraphs(
  pieces: { owns: (x: number, z: number) => boolean; graph: GraphBuild; places: { name: string; node: number }[] }[],
  spawn: { x: number; z: number },
  /** Whether (x, z) is on the map at all: a hop to a point off it leaves through an open edge, toward a barricade. */
  mapped: (x: number, z: number) => boolean,
) {
  const key = (p: Vec3) => `${p[0]},${p[2]}`;
  const nodes: Vec3[] = [];
  const speed: number[] = [];
  const index = new Map<string, number>();
  const BUCKET = 8;
  const buckets = new Map<string, number[]>();
  const bucketKey = (x: number, z: number) => `${Math.floor(x / BUCKET)},${Math.floor(z / BUCKET)}`;
  for (const { owns, graph } of pieces) {
    graph.nodes.forEach((p, i) => {
      if (!owns(p[0], p[2]) || index.has(key(p))) return;
      index.set(key(p), nodes.length);
      const bk = bucketKey(p[0], p[2]);
      const list = buckets.get(bk) ?? [];
      list.push(nodes.length);
      buckets.set(bk, list);
      nodes.push(p);
      speed.push(graph.speed[i]);
    });
  }
  const nearest = (p: Vec3) => {
    let at = -1;
    let best = RESOLVE_M;
    const bx = Math.floor(p[0] / BUCKET);
    const bz = Math.floor(p[2] / BUCKET);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const n of buckets.get(`${bx + dx},${bz + dz}`) ?? []) {
          const q = nodes[n];
          const d = Math.hypot(q[0] - p[0], q[2] - p[2]);
          if (d < best && Math.abs(q[1] - p[1]) < RESOLVE_DY) { best = d; at = n; }
        }
      }
    }
    return at;
  };
  const edges = new Set<string>();
  let crossing = 0;
  let snapped = 0;
  let offMap = 0;
  const unresolved: string[] = [];
  for (const { owns, graph } of pieces) {
    for (const [a, b] of graph.edges) {
      const pa = graph.nodes[a];
      const pb = graph.nodes[b];
      if (!owns(pa[0], pa[2])) continue;
      let ib = index.get(key(pb));
      if (ib === undefined) {
        ib = nearest(pb);
        if (ib < 0) {
          if (mapped(pb[0], pb[2])) unresolved.push(`${pb[0].toFixed(1)},${pb[2].toFixed(1)}`);
          else offMap++;
          continue;
        }
        snapped++;
      }
      if (!owns(pb[0], pb[2])) crossing++;
      const ia = index.get(key(pa))!;
      if (ia !== ib) edges.add(`${ia},${ib}`);
    }
  }
  // Islands are a global decision: the squares kept every node (routes.ts), the joined graph keeps
  // the component holding the node nearest the spawn, as buildRoutes does for the core alone.
  const adjacency = nodes.map(() => [] as number[]);
  const edgeList = [...edges].map((e) => e.split(',').map(Number) as [number, number]);
  for (const [a, b] of edgeList) adjacency[a].push(b);
  let root = -1;
  for (let i = 0, d = Infinity; i < nodes.length; i++) {
    const e = (nodes[i][0] - spawn.x) ** 2 + (nodes[i][2] - spawn.z) ** 2;
    if (e < d) { d = e; root = i; }
  }
  const reached = new Set<number>([root]);
  const queue = [root];
  for (let i = 0; i < queue.length; i++) for (const next of adjacency[queue[i]]) {
    if (!reached.has(next)) { reached.add(next); queue.push(next); }
  }
  const remap = new Map<number, number>();
  const order = [...reached];
  order.forEach((id, k) => remap.set(id, k));
  const graph: GraphBuild = { nodes: order.map((i) => nodes[i]), edges: [], speed: order.map((i) => speed[i]) };
  for (const [a, b] of edgeList) if (remap.has(a) && remap.has(b)) graph.edges.push([remap.get(a)!, remap.get(b)!]);
  // Places: one stop per name and per node, as buildRoutes' `taken` keeps within one build. A
  // place whose node the joined graph dropped (another piece owns it, or an island) moves to the
  // nearest kept node within PLACE_RESNAP_M, as buildRoutes would have snapped it.
  const places: { name: string; node: number }[] = [];
  const names = new Set<string>();
  const taken = new Set<number>();
  let lost = 0;
  let moved = 0;
  const nearestKept = (p: Vec3) => {
    let at = -1;
    let d = PLACE_RESNAP_M;
    graph.nodes.forEach((q, i) => {
      const e = Math.hypot(q[0] - p[0], q[2] - p[2]);
      if (e < d && !taken.has(i)) { d = e; at = i; }
    });
    return at;
  };
  for (const piece of pieces) {
    for (const p of piece.places) {
      if (names.has(p.name)) continue;
      const at = piece.graph.nodes[p.node];
      let node = remap.get(index.get(key(at)) ?? -1);
      if (node === undefined || taken.has(node)) {
        const near = nearestKept(at);
        if (near < 0) { lost++; continue; }
        node = near;
        moved++;
      }
      names.add(p.name);
      taken.add(node);
      places.push({ name: p.name, node });
    }
  }
  return { graph, places, audit: { nodes: nodes.length, kept: graph.nodes.length, edges: graph.edges.length, crossing, snapped, offMap, unresolved, lostPlaces: lost, movedPlaces: moved } };
}

/** Lakes from every piece: a lake is the same OSM polygon in each piece that sees it, so one copy per extent. */
export function joinLakes(lists: [number, number][][][]): [number, number][][] {
  const lakes: [number, number][][] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const ring of list) {
      const xs = ring.map((q) => q[0]);
      const zs = ring.map((q) => q[1]);
      const k = [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)].map((v) => Math.round(v / 50)).join(',');
      if (seen.has(k)) continue;
      seen.add(k);
      lakes.push(ring);
    }
  }
  return lakes;
}

/** Ownership is sampled this often (m) along a segment for the places it changes: a piece's tiles are 500 m. */
const CUT_PROBE = 25;

/** The fractions (0..1, in order) along a→b where `owns` changes, each found to under a centimetre. */
function ownershipCuts(ax: number, az: number, bx: number, bz: number, owns: (x: number, z: number) => boolean): number[] {
  const at = (t: number) => owns(ax + (bx - ax) * t, az + (bz - az) * t);
  const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / CUT_PROBE));
  const cuts: number[] = [];
  let was = at(0);
  for (let s = 1; s <= steps; s++) {
    let hi = s / steps;
    const now = at(hi);
    if (now === was) continue;
    let lo = (s - 1) / steps;
    for (let k = 0; k < 24; k++) {
      const mid = (lo + hi) / 2;
      if (at(mid) === was) lo = mid;
      else hi = mid;
    }
    cuts.push(hi);
    was = now;
  }
  return cuts;
}

/**
 * The stretches of `roads` (exported streets, flat x, z points) that `owns`, as runs cut exactly
 * where ownership changes along a segment: the core's streets end on the lines where the squares
 * take over, to meet the squares' runs, which end at their first station past it. A run's
 * closed-sidewalk bits (`c`, one per segment) and its stretch of the height profile (`y`) go with it.
 */
export function cutStreets(roads: StreetNetwork['roads'], owns: (x: number, z: number) => boolean): StreetNetwork['roads'] {
  const out: StreetNetwork['roads'] = [];
  const tenth = (v: number) => Math.round(v * 10) / 10;
  const cent = (v: number) => Math.round(v * 100) / 100;
  for (const r of roads) {
    const { c: closed, y: profile, ...rest } = r;
    let p: number[] = [];
    let c: number[] = [];
    // The run's start and end, in metres along the road.
    let ua = 0;
    let ub = 0;
    /** The profile `y` (m along, height pairs) from ua to ub, measured from ua. */
    const stretch = (y: number[]) => {
      const at = (u: number) => {
        let k = 2;
        while (k < y.length - 2 && y[k] < u) k += 2;
        const f = Math.min(1, Math.max(0, (u - y[k - 2]) / (y[k] - y[k - 2] || 1)));
        return y[k - 1] + (y[k + 1] - y[k - 1]) * f;
      };
      const piece = [0, cent(at(ua))];
      for (let k = 0; k < y.length; k += 2) if (y[k] > ua && y[k] < ub) piece.push(cent(y[k] - ua), y[k + 1]);
      piece.push(cent(ub - ua), cent(at(ub)));
      return piece;
    };
    const close = () => {
      if (p.length >= 4) out.push({ ...rest, p, ...(c.some((v) => v) ? { c } : {}), ...(profile ? { y: stretch(profile) } : {}) });
      p = [];
      c = [];
    };
    let along = 0;
    for (let i = 1; i < r.p.length / 2; i++) {
      const ax = r.p[i * 2 - 2], az = r.p[i * 2 - 1], bx = r.p[i * 2], bz = r.p[i * 2 + 1];
      const len = Math.hypot(bx - ax, bz - az);
      const ts = [0, ...ownershipCuts(ax, az, bx, bz, owns), 1];
      for (let k = 1; k < ts.length; k++) {
        const [t0, t1] = [ts[k - 1], ts[k]];
        if (!owns(ax + (bx - ax) * ((t0 + t1) / 2), az + (bz - az) * ((t0 + t1) / 2))) {
          close();
          continue;
        }
        if (!p.length) {
          p.push(tenth(ax + (bx - ax) * t0), tenth(az + (bz - az) * t0));
          ua = along + len * t0;
        }
        p.push(tenth(ax + (bx - ax) * t1), tenth(az + (bz - az) * t1));
        ub = along + len * t1;
        c.push(closed?.[i - 1] ?? 0);
      }
      along += len;
    }
    close();
  }
  return out;
}

/** One SMV2 vector chunk (scripts/lib/mapvector.ts), parsed as far as a merge needs: roads decoded, tiles as raw byte ranges. */
interface ParsedChunk {
  x0: number;
  z0: number;
  tile: number;
  cols: number;
  rows: number;
  roads: { cls: number; width: number; pts: [number, number][] }[];
  /** Each tile's three layers as one byte range, row-major: self-contained (vertices count from the tile's corner). */
  tiles: Uint8Array[];
}

function parseChunk(bytes: Uint8Array): ParsedChunk {
  let at = 4;
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== 'SMV2') throw new Error('join: not an SMV2 vector chunk');
  const u = () => {
    let v = 0;
    let scale = 1;
    for (;;) {
      const b = bytes[at++];
      v += (b & 0x7f) * scale;
      if (b < 0x80) return v;
      scale *= 0x80;
    }
  };
  const s = () => {
    const v = u();
    return v % 2 ? -(v + 1) / 2 : v / 2;
  };
  const x0 = s(), z0 = s(), tile = u(), cols = u(), rows = u();
  const roads: ParsedChunk['roads'] = [];
  for (let n = u(); n > 0; n--) {
    const cls = u(), width = u();
    const pts: [number, number][] = [];
    let x = 0, z = 0;
    for (let k = u(); k > 0; k--) {
      x += s();
      z += s();
      pts.push([x0 + x, z0 + z]);
    }
    roads.push({ cls, width, pts });
  }
  const tiles: Uint8Array[] = [];
  for (let t = 0; t < cols * rows; t++) {
    const start = at;
    for (let layer = 0; layer < 3; layer++) {
      for (let n = u() * 2; n > 0; n--) u();
      for (let n = u() * 3; n > 0; n--) u();
    }
    tiles.push(bytes.subarray(start, at));
  }
  return { x0, z0, tile, cols, rows, roads, tiles };
}

/**
 * One district's vector chunk from two pieces' (unstamped SMV2, either missing): each 500 m tile's
 * polygons from the piece that owns the tile (`firstOwns` at its corner, else `second`), and each
 * street run cut to the segments whose middles the piece owns, merged into draw order (minor
 * classes first, as rank ascending draws them). Null when nothing is left.
 */
export function mergeVectorChunks(first: Uint8Array | null, second: Uint8Array | null, firstOwns: (x: number, z: number) => boolean): Uint8Array | null {
  const a = first ? parseChunk(first) : null;
  const b = second ? parseChunk(second) : null;
  const g = (a ?? b)!;
  if (a && b && (a.x0 !== b.x0 || a.z0 !== b.z0 || a.tile !== b.tile || a.cols !== b.cols || a.rows !== b.rows)) throw new Error('join: vector chunks on different grids');
  const out: number[] = [];
  const u = (v: number) => {
    while (v >= 0x80) {
      out.push((v % 0x80) | 0x80);
      v = Math.floor(v / 0x80);
    }
    out.push(v);
  };
  const s = (v: number) => u(v < 0 ? -2 * v - 1 : 2 * v);
  const runs: (ParsedChunk['roads'][number] & { order: number })[] = [];
  for (const [chunk, mine] of [[a, true], [b, false]] as const) {
    if (!chunk) continue;
    for (const road of chunk.roads) {
      let run: [number, number][] = [];
      const flush = () => {
        if (run.length >= 2) runs.push({ cls: road.cls, width: road.width, pts: run, order: runs.length });
        run = [];
      };
      for (let k = 1; k < road.pts.length; k++) {
        const [ax, az] = road.pts[k - 1];
        const [bx, bz] = road.pts[k];
        if (firstOwns((ax + bx) / 2, (az + bz) / 2) !== mine) {
          flush();
          continue;
        }
        if (!run.length) run.push(road.pts[k - 1]);
        run.push(road.pts[k]);
      }
      flush();
    }
  }
  runs.sort((p, q) => q.cls - p.cls || p.order - q.order);
  for (const ch of 'SMV2') out.push(ch.charCodeAt(0));
  s(g.x0);
  s(g.z0);
  u(g.tile);
  u(g.cols);
  u(g.rows);
  u(runs.length);
  for (const road of runs) {
    u(road.cls);
    u(road.width);
    u(road.pts.length);
    let px = 0, pz = 0;
    for (const [wx, wz] of road.pts) {
      s(wx - g.x0 - px);
      s(wz - g.z0 - pz);
      px = wx - g.x0;
      pz = wz - g.z0;
    }
  }
  // An empty tile: three layers of no vertices and no triangles.
  const none = new Uint8Array(6);
  let filled = false;
  for (let t = 0; t < g.cols * g.rows; t++) {
    const tx = g.x0 + (t % g.cols) * g.tile;
    const tz = g.z0 + Math.floor(t / g.cols) * g.tile;
    const tile = (firstOwns(tx, tz) ? a : b)?.tiles[t] ?? none;
    if (tile.length !== none.length || tile.some((v) => v)) filled = true;
    for (const v of tile) out.push(v);
  }
  return runs.length || filled ? Uint8Array.from(out) : null;
}
