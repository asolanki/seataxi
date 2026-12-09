// The shipped map, read in Node for the headless checks (scripts/check/*): map.json, map.bin,
// districts/, region.bin, region.json and the stream tiles, plain or .gz (CI keeps only the .gz
// files), and the static colliders the page builds from them, in one Rapier world.
import RAPIER from '@dimforge/rapier3d-compat';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { RegionMeta } from '../../src/highways.ts';
import { COLLISION_WORDS, colliderDesc, meshDecoderReady } from '../../src/meshpack.ts';
import { decodeDeltas, decodeInt32, viewOf, type BufferView } from '../../src/binview.ts';
import type { DistrictsMeta, RouteMeta } from '../../src/districts.ts';
import type { StreamTileMeta } from '../../src/streamtiles.ts';
import { decodeDistrict, nodeDistrict, positions, type DistrictTables } from '../../src/tables.ts';

/** The parts of map.json the checks read; the rest is there as the page sees it. */
export interface MapMeta {
  terrain: { cell: number; cols: number; rows: number; x0: number; z0: number; y0: number; yScale: number };
  tiles: { size: number; list: StreamTileMeta[] };
  region?: RegionMeta;
  districts: DistrictsMeta;
  route: RouteMeta;
  /** A joined map's lattice squares (scripts/lib/join.ts), each built alone; absent for the core alone. */
  farHoles?: { x0: number; z0: number; x1: number; z1: number }[];
  /** Where a joined map ends at a barricade: axis-aligned stretches x0, z0, x1, z1 (scripts/build-map.ts); absent for the core alone. */
  openEdges?: [number, number, number, number][];
  [key: string]: unknown;
}

/**
 * The whole map's street and route tables, put back together from the districts the page streams:
 * roads by their global id (each from its first district copy), the route graph over global node
 * ids (transit nodes, then every district's local range) with every hop, and the per-road and
 * per-point traffic and street-life columns the checks read.
 */
export interface CheckTables {
  graph: { count: number; pos: Float64Array; speed: Float64Array; first: Uint32Array; next: Uint32Array };
  streets: {
    count: number;
    /** Road r's points are start[r] .. start[r + 1] - 1. */
    start: Uint32Array;
    pts: Float64Array;
    name: string[];
    kind: string[];
    rank: Uint8Array;
    width: Float64Array;
    oneway: Uint8Array;
    bridge: Uint8Array;
    /** Road r's height profile, where its surface leaves the terrain grid: (m along, height) pairs profile[profileStart[r] * 2 ..] up to profileStart[r + 1]. */
    profileStart: Uint32Array;
    profile: Float64Array;
  };
  traffic: {
    /** Per road: speed limit (m/s), 0 where no car drives. */
    limit: Float32Array;
    freeway: Uint8Array;
    /** Per road end (road * 2 + end): its junction, numbered across the map, or -1. */
    endNode: Int32Array;
    /** Per junction: an OSM signal stands there. */
    signal: Uint8Array;
  };
  life: { mask: Uint8Array; sidewalk: Float32Array; walkClosed: Uint8Array };
}

/** A section view inside a stream tile, with the crop's placement where it has one. */
export type TileSection = BufferView & { cols?: number; rows?: number; x0?: number; z0?: number };

/** A stream tile's JSON header (src/streamtiles.ts TileHeader) and the binary its sections index. */
export interface MapTile {
  meta: StreamTileMeta;
  header: Record<string, unknown> & {
    collision?: BufferView;
    groundCollision?: BufferView;
    /** A lattice square's tiles carry their own `y0`, `yScale`; the core's use map.json terrain's (tileQuant). */
    heights?: TileSection & { cols: number; rows: number; x0: number; z0: number; y0?: number; yScale?: number };
    water?: TileSection & { cols: number; rows: number; x0: number; z0: number; levels: number[] };
    ground?: TileSection & { cols: number; rows: number; x0: number; z0: number };
    field?: TileSection & { cols: number; rows: number };
  };
  buffer: ArrayBuffer;
  /** First byte of the section data (4-byte aligned after the header). */
  base: number;
}

export interface ShippedMap {
  dir: string;
  meta: MapMeta;
  /** A map file's bytes (`tiles/x0z0.bin`, `region.bin`, …), from the plain file or its .gz. */
  file(name: string): ArrayBuffer;
  /** Every district's street tables, in map.json's district order. */
  districts(): DistrictTables[];
  tables(): CheckTables;
  tile(meta: StreamTileMeta): MapTile;
  /** A tile section as its typed array (delta-packed sections unpacked). */
  section<T extends Int8Array | Int16Array | Uint16Array | Uint8Array | Int32Array | Uint32Array | Float32Array | Float64Array>(tile: MapTile, view: BufferView): T;
}

export function openMap(dir: string): ShippedMap {
  const file = (name: string) => {
    const path = join(dir, name);
    const b = existsSync(path) ? readFileSync(path) : gunzipSync(readFileSync(`${path}.gz`));
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  };
  const meta = JSON.parse(new TextDecoder().decode(file('map.json'))) as MapMeta;
  // As the page decodes them (src/map.ts): the lake rings from map.bin, and the street-name posts
  // from the tiles they stand in.
  const lakeRings = meta.lakeRings as { counts: number[]; x: BufferView; z: BufferView };
  const bin = file('map.bin');
  const xs = decodeInt32(bin, lakeRings.x), zs = decodeInt32(bin, lakeRings.z);
  let at = 0;
  meta.lakes = lakeRings.counts.map((n) => Array.from({ length: n }, () => [xs[at] / 10, zs[at++] / 10]));
  let signs: unknown[] | undefined;
  Object.defineProperty(meta, 'signs', {
    get: () => (signs ??= meta.tiles.list.flatMap((t) => (map.tile(t).header.props as { signs?: unknown[] } | undefined)?.signs ?? [])),
  });
  let districts: DistrictTables[] | undefined;
  let tables: CheckTables | undefined;
  const map: ShippedMap = {
    dir,
    meta,
    file,
    districts: () => (districts ??= meta.districts.list.map((d, k) => decodeDistrict(file(`districts/${d.id}.bin`), k))),
    tables: () => (tables ??= joinTables(map)),
    tile(tileMeta) {
      const buffer = file(`tiles/${tileMeta.id}.bin`);
      const headerLength = new DataView(buffer).getUint32(0, true);
      const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, headerLength))) as MapTile['header'];
      return { meta: tileMeta, header, buffer, base: (4 + headerLength + 3) & ~3 };
    },
    section: (tile, view) => (view.packed ? decodeDeltas(tile.buffer, view, tile.base) : viewOf(tile.buffer, view, tile.base)) as never,
  };
  return map;
}

function joinTables(map: ShippedMap): CheckTables {
  const { districts: meta, route } = map.meta;
  const list = map.districts();
  // Roads: each from the first district that carries it (every copy is the same).
  const count = meta.roads;
  const home = new Int32Array(count).fill(-1);
  const local = new Int32Array(count);
  list.forEach((d, k) => d.roadId.forEach((id, r) => { if (home[id] < 0) { home[id] = k; local[id] = r; } }));
  const start = new Uint32Array(count + 1);
  for (let id = 0; id < count; id++) {
    if (home[id] < 0) throw new Error(`loadmap: road ${id} is in no district`);
    const d = list[home[id]];
    start[id + 1] = start[id] + d.start[local[id] + 1] - d.start[local[id]];
  }
  const pts = new Float64Array(start[count] * 2);
  const profileStart = new Uint32Array(count + 1);
  for (let id = 0; id < count; id++) {
    const d = list[home[id]];
    profileStart[id + 1] = profileStart[id] + d.profileStart[local[id] + 1] - d.profileStart[local[id]];
  }
  const profile = new Float64Array(profileStart[count] * 2);
  const limit = new Float32Array(count);
  const walkClosed = new Uint8Array(start[count]);
  const name: string[] = [];
  const kind: string[] = [];
  const rank = new Uint8Array(count), oneway = new Uint8Array(count), bridge = new Uint8Array(count), freeway = new Uint8Array(count), mask = new Uint8Array(count);
  const width = new Float64Array(count);
  const sidewalk = new Float32Array(count);
  const endNode = new Int32Array(count * 2).fill(-1);
  // Junctions are numbered `district << 16 | local` in the blobs; here densely, in road-end order.
  const junction = new Map<number, number>();
  const signals: number[] = [];
  for (let id = 0; id < count; id++) {
    const d = list[home[id]];
    const r = local[id];
    const a = d.start[r], b = d.start[r + 1];
    pts.set(d.pts.subarray(a * 2, b * 2), start[id] * 2);
    walkClosed.set(d.life.walkClosed.subarray(a, b), start[id]);
    profile.set(d.profile.subarray(d.profileStart[r] * 2, d.profileStart[r + 1] * 2), profileStart[id] * 2);
    limit[id] = d.traffic.limit[r];
    name.push(d.name[r] >= 0 ? d.names.get(d.name[r]) : '');
    kind.push(meta.kinds[d.kind[r]]);
    rank[id] = d.rank[r]; oneway[id] = d.oneway[r]; bridge[id] = d.bridge[r]; width[id] = d.width[r];
    freeway[id] = d.traffic.freeway[r]; mask[id] = d.life.mask[r]; sidewalk[id] = d.life.sidewalk[r];
    for (const end of [0, 1]) {
      const node = d.traffic.endNode[r * 2 + end];
      if (node < 0) continue;
      let j = junction.get(node);
      if (j === undefined) {
        j = signals.length;
        junction.set(node, j);
        signals.push(list[nodeDistrict(node)].traffic.signal[node & 0xffff]);
      }
      endNode[id * 2 + end] = j;
    }
  }
  // The route graph over global ids: transit nodes from map.bin, then each district's local range.
  const transit = route.transit;
  const nodes = transit + list.reduce((n, d) => n + d.route.pos.length / 3, 0);
  const pos = new Float64Array(nodes * 3);
  const speed = new Float64Array(nodes);
  const bin = map.file('map.bin');
  pos.set(positions(decodeInt32(bin, route.pos), transit));
  const tSpeed = viewOf<Uint8Array>(bin, route.speed);
  for (let i = 0; i < transit; i++) speed[i] = tSpeed[i] / 2;
  const tDistrict = viewOf<Uint16Array>(bin, route.district);
  const hops: [number, number][] = [];
  const cross = decodeDeltas(bin, route.cross) as Uint32Array;
  for (let k = 0; k < cross.length / 2; k++) hops.push([cross[k], cross[cross.length / 2 + k]]);
  list.forEach((d, k) => {
    const { first } = meta.list[k];
    const o = d.route;
    pos.set(o.pos, first * 3);
    for (let i = 0; i < o.speed.length; i++) speed[first + i] = o.speed[i] / 2;
    // Search slots: the local nodes, then the district's transit members in id order.
    const members: number[] = [];
    for (let t = 0; t < transit; t++) if (tDistrict[t] === k) members.push(t);
    const localCount = o.pos.length / 3;
    for (let s = 0; s + 1 < o.start.length; s++) {
      const from = s < localCount ? first + s : members[s - localCount];
      for (let e = o.start[s]; e < o.start[s + 1]; e++) hops.push([from, o.next[e]]);
    }
  });
  hops.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const firstHop = new Uint32Array(nodes + 1);
  for (const [a] of hops) firstHop[a + 1]++;
  for (let i = 0; i < nodes; i++) firstHop[i + 1] += firstHop[i];
  const next = Uint32Array.from(hops, ([, b]) => b);
  return {
    graph: { count: nodes, pos, speed, first: firstHop, next },
    streets: { count, start, pts, name, kind, rank, width, oneway, bridge, profileStart, profile },
    traffic: { limit, freeway, endNode, signal: Uint8Array.from(signals) },
    life: { mask, sidewalk, walkClosed },
  };
}

export interface CollisionWorld {
  world: RAPIER.World;
  /** Per collider handle: where it came from (`ground x0z0`, `tile x0z0`, `region`, `region block`). */
  labels: Map<number, string>;
}

/**
 * Every static collider the page creates from the map (src/streamtiles.ts ground and tile meshes,
 * src/highways.ts region meshes and blocks), all at once. Props the page places at run time (trees,
 * sitters, encampments) and knock-over furniture are not in it.
 */
export async function collisionWorld(map: ShippedMap): Promise<CollisionWorld> {
  await RAPIER.init();
  await meshDecoderReady;
  const world = new RAPIER.World({ x: 0, y: -20, z: 0 });
  const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  const labels = new Map<number, string>();
  const add = (desc: RAPIER.ColliderDesc, label: string) => {
    const c = world.createCollider(desc, body);
    c.clearShapeCache();
    labels.set(c.handle, label);
  };
  const { cell } = map.meta.terrain;
  for (const meta of map.meta.tiles.list) {
    const tile = map.tile(meta);
    const { groundCollision, heights, collision } = tile.header;
    if (groundCollision) {
      const t = viewOf<Int32Array>(tile.buffer, groundCollision, tile.base);
      for (let c = 0; c < t.length / COLLISION_WORDS; c++) add(colliderDesc(tile.buffer, tile.base, t, c), `ground ${meta.id}`);
    } else if (heights) {
      // As StreamWorld.addGroundCollider: the crop's inner cells, column-major, centred.
      const q = map.section<Uint16Array>(tile, heights);
      const { y0, yScale } = tileQuant(map, tile);
      const nc = heights.cols - 2;
      const nr = heights.rows - 2;
      const hf = new Float32Array(nc * nr);
      for (let r = 0; r < nr; r++) {
        const row = (r + 1) * heights.cols + 1;
        for (let c = 0; c < nc; c++) hf[c * nr + r] = y0 + q[row + c] * yScale;
      }
      add(
        RAPIER.ColliderDesc.heightfield(nr - 1, nc - 1, hf, { x: (nc - 1) * cell, y: 1, z: (nr - 1) * cell }, RAPIER.HeightFieldFlags.FIX_INTERNAL_EDGES)
          .setTranslation(heights.x0 + cell + ((nc - 1) * cell) / 2, 0, heights.z0 + cell + ((nr - 1) * cell) / 2),
        `ground ${meta.id}`,
      );
    }
    if (collision) {
      const t = viewOf<Int32Array>(tile.buffer, collision, tile.base);
      for (let c = 0; c < t.length / COLLISION_WORDS; c++) add(colliderDesc(tile.buffer, tile.base, t, c), `tile ${meta.id}`);
    }
  }
  const region = map.meta.region;
  if (region) {
    const bin = map.file('region.bin');
    const t = new Int32Array(bin, region.collision.offset, region.collision.length);
    // As src/highways.ts createRegion: a joined map's squares (farHoles) cut the region's triangles and blocks.
    const holes = map.meta.farHoles ?? [];
    const inHole = (x: number, z: number) => holes.some((h) => x >= h.x0 && x < h.x1 && z >= h.z0 && z < h.z1);
    for (let c = 0; c < t.length / COLLISION_WORDS; c++) {
      const desc = holes.length ? colliderDesc(bin, 0, t, c, inHole) : colliderDesc(bin, 0, t, c);
      if (desc) add(desc, 'region');
    }
    // The region's collider boxes ride in region.json, fetched with region.bin.
    const { blocks } = JSON.parse(new TextDecoder().decode(map.file('region.json'))) as { blocks: RegionMeta['blocks'] };
    for (const b of blocks) {
      if (inHole(b.x, b.z)) continue;
      add(
        RAPIER.ColliderDesc.cuboid(b.hz, (b.y1 - b.y0) / 2, b.hx)
          .setTranslation(b.x, (b.y0 + b.y1) / 2, b.z)
          .setRotation({ x: 0, y: Math.sin(b.yaw / 2), z: 0, w: Math.cos(b.yaw / 2) }),
        'region block',
      );
    }
  }
  world.step(); // builds the scene-query structures
  return { world, labels };
}

/** One street (an OSM way) as the game ships it. */
export interface Street {
  /** The road's id in the shipped tables. */
  id: number;
  name: string;
  /** OSM highway class. */
  kind: string;
  /** 0 footway/service up to 7 motorway. */
  rank: number;
  /** Roadway width (m). */
  width: number;
  oneway: boolean;
  bridge: boolean;
  /** A motorway outside the core, driven on Traffic's freeway lanes. */
  freeway: boolean;
  /** x, z per point. */
  pts: Float64Array;
}

/** The street network and the route graph's nodes (x, y, z each, y on the road surface). */
export interface StreetNetwork {
  streets: Street[];
  nodes: Float64Array;
}

export function streetNetwork(map: ShippedMap): StreetNetwork {
  const t = map.tables();
  const s = t.streets;
  const streets: Street[] = [];
  for (let r = 0; r < s.count; r++) {
    streets.push({
      id: r,
      name: s.name[r],
      kind: s.kind[r],
      rank: s.rank[r],
      width: s.width[r],
      oneway: s.oneway[r] === 1,
      bridge: s.bridge[r] === 1,
      freeway: t.traffic.freeway[r] === 1,
      pts: s.pts.slice(s.start[r] * 2, s.start[r + 1] * 2),
    });
  }
  return { streets, nodes: t.graph.pos };
}

/** A drivable road with the surface height the build gave its points. */
export interface MapRoad {
  /** The road's id in the shipped tables. */
  index: number;
  name: string;
  kind: string;
  width: number;
  oneway: boolean;
  freeway: boolean;
  /** x, z per point. */
  pts: Float64Array;
  /** Surface height the build gave each point (route graph nodes), NaN where unknown. */
  hint: Float64Array;
  /**
   * Heights the build gave between the points, where the road's own route graph nodes lie on a
   * segment: (segment i from point i to i + 1, fraction t along it, height) triples, in order.
   */
  mid: Float64Array;
}

/**
 * The export simplifies the build's centreline within 0.75 m and rounds it to 0.1 m: a route graph
 * node of the road lies this close (m) to the shipped line.
 */
const ON_LINE = 0.9;

/**
 * The drivable roads (what the route graph takes: rank 1+, not pedestrian), with their height hints:
 * the route graph nodes on their points. With `walk`, each road's own nodes along it too (`mid`),
 * found by walking its hops, and points matched within MATCH.
 */
export function drivableRoads(map: ShippedMap, walk = false): MapRoad[] {
  const { streets, nodes: pos } = streetNetwork(map);
  // Graph nodes sit on road points at the build's surface height; a stacked deck shares a plan point.
  // Road points are shipped in tenths of a metre and nodes in hundredths, each rounded from the
  // build's own position: the same point can land in neighbouring tenths, so a walk matches within MATCH.
  const MATCH = 0.08;
  const nodes = new Map<number, number[]>();
  for (let n = 0; n < pos.length; n += 3) {
    const k = Math.round(pos[n] * 10) * 1e6 + Math.round(pos[n + 2] * 10);
    const list = nodes.get(k);
    if (list) list.push(n);
    else nodes.set(k, [n]);
  }
  /** The nodes (offsets into pos) at (x, z): in its tenth of a metre, or with `walk` within MATCH. */
  const nodesAt = (x: number, z: number) => {
    const cx = Math.round(x * 10), cz = Math.round(z * 10);
    if (!walk) return nodes.get(cx * 1e6 + cz) ?? [];
    const out: number[] = [];
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        for (const n of nodes.get((cx + dx) * 1e6 + cz + dz) ?? []) if (Math.hypot(pos[n] - x, pos[n + 2] - z) <= MATCH) out.push(n);
      }
    }
    return out;
  };
  // The build keeps a route graph node every few points of a road and at its OSM nodes, while the
  // export keeps the points the simplification needs: a ramp's rounded corners keep few that match.
  // A node on a segment is the road's own when a hop of the graph runs from it along the line.
  const { first, next } = map.tables().graph;
  const GRID = 8;
  const gridKey = (cx: number, cz: number) => (cx + 50000) * 100000 + cz + 50000;
  const grid = new Map<number, number[]>();
  for (let n = 0; walk && n < pos.length; n += 3) {
    const k = gridKey(Math.floor(pos[n] / GRID), Math.floor(pos[n + 2] / GRID));
    const list = grid.get(k);
    if (list) list.push(n);
    else grid.set(k, [n]);
  }
  const roads: MapRoad[] = [];
  for (const s of streets) {
    if (s.rank < 1 || s.kind === 'pedestrian') continue;
    const pts = s.pts;
    const n = pts.length / 2;
    const s0 = new Float64Array(n);
    for (let i = 1; i < n; i++) s0[i] = s0[i - 1] + Math.hypot(pts[i * 2] - pts[i * 2 - 2], pts[i * 2 + 1] - pts[i * 2 - 1]);
    // Every node on the line: how far along it (m), at a point (t = 0) or inside segment i.
    const on = new Map<number, { i: number; t: number; s: number }>();
    const atPoint = Array.from({ length: n }, (_, i) => nodesAt(pts[i * 2], pts[i * 2 + 1]));
    atPoint.forEach((list, i) => {
      for (const node of list) if (!on.has(node)) on.set(node, { i, t: 0, s: s0[i] });
    });
    for (let i = 0; walk && i + 1 < n; i++) {
      const ax = pts[i * 2], az = pts[i * 2 + 1];
      const vx = pts[i * 2 + 2] - ax, vz = pts[i * 2 + 3] - az;
      const len2 = vx * vx + vz * vz;
      if (len2 < 1e-6) continue;
      for (let cx = Math.floor((Math.min(ax, ax + vx) - ON_LINE) / GRID); cx <= Math.floor((Math.max(ax, ax + vx) + ON_LINE) / GRID); cx++) {
        for (let cz = Math.floor((Math.min(az, az + vz) - ON_LINE) / GRID); cz <= Math.floor((Math.max(az, az + vz) + ON_LINE) / GRID); cz++) {
          for (const node of grid.get(gridKey(cx, cz)) ?? []) {
            const t = ((pos[node] - ax) * vx + (pos[node + 2] - az) * vz) / len2;
            if (t <= 0 || t >= 1 || on.has(node)) continue;
            if (Math.hypot(pos[node] - ax - vx * t, pos[node + 2] - az - vz * t) <= ON_LINE) on.set(node, { i, t, s: s0[i] + (s0[i + 1] - s0[i]) * t });
          }
        }
      }
    }
    // The road's own nodes: the build linked them in order along it from its first point, so a
    // walk over the hops that run on along the line never strays onto a road crossing or stacked on it.
    let chain: number[] = [];
    for (const start of walk ? atPoint[0] : []) {
      const path = [start];
      for (let cur = start; ; ) {
        const here = on.get(cur)!.s;
        let step = -1;
        for (let e = first[cur / 3]; e < first[cur / 3 + 1]; e++) {
          const there = on.get(next[e] * 3)?.s;
          if (there !== undefined && there > here && (step < 0 || there < on.get(step)!.s)) step = next[e] * 3;
        }
        if (step < 0) break;
        path.push(step);
        cur = step;
      }
      if (!chain.length || on.get(path[path.length - 1])!.s > on.get(chain[chain.length - 1])!.s) chain = path;
    }
    const hint = new Float64Array(n).fill(NaN);
    const mid: number[] = [];
    for (const node of chain) {
      const { i, t } = on.get(node)!;
      if (t === 0) hint[i] = pos[node + 1];
      else mid.push(i, t, pos[node + 1]);
    }
    // Points the walk passed without a node of their own take the heights either side along it;
    // points past where it broke off (or with no walk), the node there, and at a shared plan point
    // the height nearest the road's own neighbouring hints.
    const walked = chain.length ? on.get(chain[chain.length - 1])!.s : -1;
    for (let i = 0, k = 0; chain.length > 1 && i < n && s0[i] <= walked; i++) {
      while (on.get(chain[k + 1])!.s < s0[i]) k++;
      if (!Number.isNaN(hint[i])) continue;
      const a = on.get(chain[k])!.s, b = on.get(chain[k + 1])!.s;
      hint[i] = pos[chain[k] + 1] + ((pos[chain[k + 1] + 1] - pos[chain[k] + 1]) * (s0[i] - a)) / (b - a);
    }
    const many = new Map<number, number[]>();
    atPoint.forEach((list, i) => {
      if (!Number.isNaN(hint[i])) return;
      if (list.length === 1) hint[i] = pos[list[0] + 1];
      else if (list.length) many.set(i, list.map((node) => pos[node + 1]));
    });
    for (const [i, list] of many) {
      let ref = NaN;
      for (let d = 1; d < n && Number.isNaN(ref); d++) ref = !Number.isNaN(hint[i - d] ?? NaN) ? hint[i - d] : hint[i + d] ?? NaN;
      hint[i] = Number.isNaN(ref) ? Math.max(...list) : list.reduce((a, b) => (Math.abs(b - ref) < Math.abs(a - ref) ? b : a));
    }
    roads.push({ index: s.id, name: s.name, kind: s.kind, width: s.width, oneway: s.oneway, freeway: s.freeway, pts, hint, mid: Float64Array.from(mid) });
  }
  return roads;
}

/** The core's 2 m terrain (map.json `terrain`), filled from every tile's height crop; NaN off the tiles. */
export interface TerrainGrid {
  cols: number;
  rows: number;
  cell: number;
  x0: number;
  z0: number;
  /** Heights (m), row-major. */
  h: Float32Array;
  /** Bilinear height at (x, z), NaN off the grid or the tiles. */
  at(x: number, z: number): number;
}

/** A tile's height quantization (`y0 + q * yScale` m): its own (a lattice square's), else map.json terrain's. */
export function tileQuant(map: ShippedMap, tile: MapTile): { y0: number; yScale: number } {
  const h = tile.header.heights;
  return { y0: h?.y0 ?? map.meta.terrain.y0, yScale: h?.yScale ?? map.meta.terrain.yScale };
}

export function terrainGrid(map: ShippedMap): TerrainGrid {
  const { cols, rows, cell, x0, z0 } = map.meta.terrain;
  const h = new Float32Array(cols * rows).fill(NaN);
  for (const meta of map.meta.tiles.list) {
    const tile = map.tile(meta);
    const view = tile.header.heights;
    if (!view) continue;
    const q = map.section<Uint16Array>(tile, view);
    const { y0, yScale } = tileQuant(map, tile);
    // The crop carries a one-cell halo: its inner cells are the tile's own.
    const c0 = Math.round((view.x0 - x0) / cell);
    const r0 = Math.round((view.z0 - z0) / cell);
    for (let r = 1; r < view.rows - 1; r++) {
      const gr = r0 + r;
      if (gr < 0 || gr >= rows) continue;
      for (let c = 1; c < view.cols - 1; c++) {
        const gc = c0 + c;
        if (gc >= 0 && gc < cols) h[gr * cols + gc] = y0 + q[r * view.cols + c] * yScale;
      }
    }
  }
  return {
    cols, rows, cell, x0, z0, h,
    at(x, z) {
      const fx = (x - x0) / cell;
      const fz = (z - z0) / cell;
      const c = Math.floor(fx);
      const r = Math.floor(fz);
      if (c < 0 || r < 0 || c >= cols - 1 || r >= rows - 1) return NaN;
      const tx = fx - c;
      const tz = fz - r;
      const i = r * cols + c;
      return (h[i] * (1 - tx) + h[i + 1] * tx) * (1 - tz) + (h[i + cols] * (1 - tx) + h[i + cols + 1] * tx) * tz;
    },
  };
}

/** The water sensor's marks (scripts/lib/watertable.ts) from every tile: the surface standing over (x, z), or -Infinity. */
export function waterMarks(map: ShippedMap): (x: number, z: number) => number {
  const { cell } = map.meta.terrain;
  const size = map.meta.tiles.size;
  type Crop = { data: Uint8Array; cols: number; rows: number; x0: number; z0: number; levels: number[] };
  // By tile: a crop sits up to a cell inside its tile, so a point near a side may be its neighbour's.
  const crops = new Map<string, Crop>();
  for (const meta of map.meta.tiles.list) {
    const tile = map.tile(meta);
    const view = tile.header.water;
    if (view) crops.set(`${Math.round(meta.x / size)},${Math.round(meta.z / size)}`, { data: map.section<Uint8Array>(tile, view), cols: view.cols, rows: view.rows, x0: view.x0, z0: view.z0, levels: view.levels });
  }
  return (x, z) => {
    const i = Math.floor(x / size), j = Math.floor(z / size);
    for (const [di, dj] of [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      const w = crops.get(`${i + di},${j + dj}`);
      if (!w) continue;
      const c = Math.round((x - w.x0) / cell);
      const r = Math.round((z - w.z0) / cell);
      if (c < 0 || c >= w.cols || r < 0 || r >= w.rows) continue;
      const k = w.data[r * w.cols + c];
      if (k) return w.levels[k - 1];
    }
    return -Infinity;
  };
}

/**
 * The drawn roadway's edge distance (m, negative on the asphalt) from every tile's street field
 * (scripts/lib/streets.ts StreetField, red channel), at the nearest 2 m cell; NaN off the tiles.
 * It saturates at ±6.35 m.
 */
export function roadwayEdge(map: ShippedMap): (x: number, z: number) => number {
  const { cell } = map.meta.terrain;
  const crops: { data: Uint8Array; cols: number; rows: number; x0: number; z0: number }[] = [];
  for (const meta of map.meta.tiles.list) {
    const tile = map.tile(meta);
    const { field, ground } = tile.header;
    if (field && ground) crops.push({ data: map.section<Uint8Array>(tile, field), cols: field.cols, rows: field.rows, x0: ground.x0, z0: ground.z0 });
  }
  return (x, z) => {
    for (const f of crops) {
      const c = Math.round((x - f.x0) / cell);
      const r = Math.round((z - f.z0) / cell);
      if (c >= 0 && c < f.cols && r >= 0 && r < f.rows) return (f.data[(r * f.cols + c) * 4] - 128) * 0.05;
    }
    return NaN;
  };
}

/** One layer of a stream tile (src/streamtiles.ts decodeLayer): world positions, colours, facade attributes, triangles. */
export interface TileMesh {
  pos: Float32Array;
  col: Uint8Array;
  attr?: Uint16Array;
  idx: Uint16Array | Uint32Array;
  /** The simplified triangles a tier draws far away, when the build made them. */
  lod?: Uint16Array | Uint32Array;
}

export function tileMesh(map: ShippedMap, tile: MapTile, layer: 'buildings' | 'marks' | 'decks' | 'landmarks'): TileMesh | undefined {
  type View = { pos: BufferView; col: BufferView; attr?: BufferView; idx: BufferView; lod?: BufferView; min: number[]; scale: number[] };
  const v = (tile.header.layers as Record<string, View> | undefined)?.[layer];
  if (!v) return undefined;
  const q = map.section<Int16Array>(tile, v.pos);
  const n = q.length / 3;
  const pos = new Float32Array(n * 3);
  const [mx, my, mz] = v.min;
  const [sx, sy, sz] = v.scale;
  for (let i = 0; i < n; i++) {
    pos[i * 3] = (q[i] + 32768) * sx + mx;
    pos[i * 3 + 1] = (q[n + i] + 32768) * sy + my;
    pos[i * 3 + 2] = (q[2 * n + i] + 32768) * sz + mz;
  }
  return {
    pos,
    col: viewOf<Uint8Array>(tile.buffer, v.col, tile.base),
    attr: v.attr ? viewOf<Uint16Array>(tile.buffer, v.attr, tile.base) : undefined,
    idx: map.section<Uint16Array | Uint32Array>(tile, v.idx),
    lod: v.lod ? map.section<Uint16Array | Uint32Array>(tile, v.lod) : undefined,
  };
}
