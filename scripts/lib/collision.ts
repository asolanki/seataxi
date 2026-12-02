/**
 * Collision meshes, built here rather than derived from render geometry in the page. Only the
 * surfaces the taxi can touch go in: the colliding layers' triangles are welded on one world
 * grid, the ground's skirts are dropped, and every surface is simplified within a bounded
 * departure from the drawn one (a deck or road at most COLLISION_ROAD.vertical off, the
 * terrain-like ground coarser). Each collider is a compact vertex run with its own
 * meshoptimizer-encoded streams, so the page decodes it straight into Rapier's arrays (see
 * decodeCollider in src/meshpack.ts).
 */
import { MeshoptEncoder } from 'meshoptimizer/encoder';
import { MeshoptSimplifier } from 'meshoptimizer/simplifier';
import { COLLIDER_STRIDE, COLLISION_GRID_XZ, COLLISION_GRID_Y, COLLISION_WORDS } from '../../src/meshpack.ts';

/** One colliding surface class and how far its collision mesh may depart from the drawn one. */
export interface CollisionBound {
  /** Largest vertical departure (m): what the wheels feel on a deck or a road. */
  vertical: number;
  /** Largest horizontal departure (m): where a wall or a building face stands. */
  horizontal: number;
  /**
   * Rapier fixes contacts on this surface's internal edges (FIX_INTERNAL_EDGES), so nothing driven
   * on or slid along it bumps at a triangle seam. That costs Rapier a topology pass: about twice
   * the build time and half again the memory of a plain trimesh.
   */
  smooth: boolean;
  /** Drop vertical triangles: the region ground's skirts, which only hide cracks underground. */
  dropVertical?: boolean;
}

/**
 * Decks and road surfaces: 2 cm under the wheels; an edge or fascia within 15 cm (a barrier's
 * foot overlaps the deck edge by 26 cm, so no gap opens between them).
 */
export const COLLISION_ROAD: CollisionBound = { vertical: 0.02, horizontal: 0.15, smooth: true };
/** Barriers and walls beside the lanes: 3 cm up and down, the face within 10 cm. */
export const COLLISION_WALL: CollisionBound = { vertical: 0.03, horizontal: 0.1, smooth: true };
/** Stadium shells: roofs within 5 cm, walls within 10 cm. */
export const COLLISION_SOLID: CollisionBound = { vertical: 0.05, horizontal: 0.1, smooth: true };
/**
 * Buildings, like COLLISION_SOLID but plain trimeshes: walls the taxi bounces off and roofs it
 * never drives, which also collide from both sides.
 */
export const COLLISION_BUILDING: CollisionBound = { vertical: 0.05, horizontal: 0.1, smooth: false };
/**
 * Terrain-like ground: 10 cm vertical (the build keeps the ground 15 cm under the asphalt beside a
 * road, so it never rises into a lane), 40 cm horizontal; no skirts.
 */
export const COLLISION_GROUND: CollisionBound = { vertical: 0.1, horizontal: 0.4, smooth: true, dropVertical: true };
/**
 * The core's 2 m ground where a heightfield cannot stand in (a tile with tunnel mouths cut out):
 * the streets carved into it are driven, and its slopes are steep beside them, so it is held to
 * 1 cm vertical and 5 cm horizontal (a vertex sliding 15 cm along a 1:2 bank is 7 cm of height).
 */
export const COLLISION_TERRAIN: CollisionBound = { vertical: 0.01, horizontal: 0.05, smooth: true };

/** A colliding triangle soup and the triangles of it that collide. */
export interface CollisionSource {
  pos: ArrayLike<number>;
  idx: ArrayLike<number>;
  /** [first index, index count] runs of `idx` that collide; the whole soup when absent. */
  runs?: [number, number][];
  bound: CollisionBound;
  /** Source vertices simplification must keep where they are: a seam with a surface built elsewhere. */
  lockVertex?: (i: number) => boolean;
}

/** One collider: world-space vertices on the collision grid and its triangles. */
interface Collider {
  /** Grid coordinates (x / COLLISION_GRID_XZ, y / COLLISION_GRID_Y, z / COLLISION_GRID_XZ). */
  grid: Int32Array;
  idx: Uint32Array;
  /** Built with FIX_INTERNAL_EDGES (CollisionBound.smooth). */
  smooth: boolean;
}

/** The colliders of one piece (a stream tile, or a region tile) and their triangle count. */
export interface CollisionPiece {
  key: string;
  colliders: Collider[];
  triangles: number;
}

export interface CollisionBuild {
  pieces: CollisionPiece[];
  /** Colliding triangles in the sources, and in the collision mesh. */
  sourceTriangles: number;
  triangles: number;
  /** Ground skirt triangles dropped. */
  skirts: number;
}

export const collisionReady: Promise<void> = Promise.all([MeshoptEncoder.ready, MeshoptSimplifier.ready]).then(() => undefined);

/**
 * Weld, filter and simplify the sources, then cut each piece into colliders of at most
 * `maxTriangles`. `pieceOf` names the piece a triangle belongs to from its centroid (the stream
 * tile, or the region tile the render packing used). Vertices shared between pieces or between
 * bounds are locked, so neighbouring colliders keep meeting exactly on their seams.
 */
export function buildCollision(sources: CollisionSource[], pieceOf: (x: number, z: number) => string, maxTriangles: number): CollisionBuild {
  // ---- weld on the collision grid ----
  const ids = new Map<string, number>();
  const grid: number[] = [];
  const weld = (x: number, y: number, z: number) => {
    const gx = Math.round(x / COLLISION_GRID_XZ);
    const gy = Math.round(y / COLLISION_GRID_Y);
    const gz = Math.round(z / COLLISION_GRID_XZ);
    const key = `${gx},${gy},${gz}`;
    let id = ids.get(key);
    if (id === undefined) {
      id = grid.length / 3;
      ids.set(key, id);
      grid.push(gx, gy, gz);
    }
    return id;
  };
  // ---- triangles: welded corners, their piece and bound ----
  const tris: number[] = [];
  const combos = new Map<string, number>();
  const comboList: { piece: string; bound: CollisionBound; tris: number[] }[] = [];
  const boundIds = new Map<CollisionBound, number>();
  const seen = new Set<string>();
  let sourceTriangles = 0;
  const pinned = new Set<number>();
  let skirts = 0;
  for (const source of sources) {
    const { pos, idx, bound } = source;
    if (!boundIds.has(bound)) boundIds.set(bound, boundIds.size);
    for (const [first, count] of source.runs ?? [[0, idx.length]]) {
      for (let t = first; t < first + count; t += 3) {
        sourceTriangles++;
        const corner = [idx[t], idx[t + 1], idx[t + 2]];
        const v = corner.map((i) => weld(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]));
        if (v[0] === v[1] || v[1] === v[2] || v[0] === v[2]) continue;
        const [ax, ay, az] = [grid[v[0] * 3] * COLLISION_GRID_XZ, grid[v[0] * 3 + 1] * COLLISION_GRID_Y, grid[v[0] * 3 + 2] * COLLISION_GRID_XZ];
        const ux = grid[v[1] * 3] * COLLISION_GRID_XZ - ax, uy = grid[v[1] * 3 + 1] * COLLISION_GRID_Y - ay, uz = grid[v[1] * 3 + 2] * COLLISION_GRID_XZ - az;
        const wx = grid[v[2] * 3] * COLLISION_GRID_XZ - ax, wy = grid[v[2] * 3 + 1] * COLLISION_GRID_Y - ay, wz = grid[v[2] * 3 + 2] * COLLISION_GRID_XZ - az;
        const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
        const area = Math.hypot(nx, ny, nz);
        // Slivers the grid flattened to a line: nothing to collide with.
        if (area < 1e-6) continue;
        if (bound.dropVertical && Math.abs(ny) < area * 0.05) {
          skirts++;
          continue;
        }
        // An exact repeat (same corners, same winding) adds nothing; the reverse winding is the
        // other side of a two-sided sheet and stays, since a trimesh only collides from the front.
        const m = v[0] < v[1] ? (v[0] < v[2] ? 0 : 2) : v[1] < v[2] ? 1 : 2;
        const dupKey = `${v[m]},${v[(m + 1) % 3]},${v[(m + 2) % 3]}`;
        if (seen.has(dupKey)) continue;
        seen.add(dupKey);
        const piece = pieceOf((pos[corner[0] * 3] + pos[corner[1] * 3] + pos[corner[2] * 3]) / 3, (pos[corner[0] * 3 + 2] + pos[corner[1] * 3 + 2] + pos[corner[2] * 3 + 2]) / 3);
        const comboKey = `${piece}|${boundIds.get(bound)}`;
        let combo = combos.get(comboKey);
        if (combo === undefined) {
          combo = comboList.length;
          combos.set(comboKey, combo);
          comboList.push({ piece, bound, tris: [] });
        }
        comboList[combo].tris.push(tris.length);
        tris.push(v[0], v[1], v[2]);
        for (let k = 0; k < 3; k++) if (source.lockVertex?.(corner[k])) pinned.add(v[k]);
      }
    }
  }
  // ---- lock every vertex two pieces or two bounds share ----
  const vertexCount = grid.length / 3;
  const owner = new Int32Array(vertexCount).fill(-1);
  const locked = new Uint8Array(vertexCount);
  comboList.forEach((combo, c) => {
    for (const t of combo.tris) {
      for (let k = 0; k < 3; k++) {
        const v = tris[t + k];
        if (owner[v] < 0) owner[v] = c;
        else if (owner[v] !== c) locked[v] = 1;
      }
    }
  });
  for (const v of pinned) locked[v] = 1;
  // ---- simplify each piece's surfaces within their bounds ----
  const local = new Int32Array(vertexCount).fill(-1);
  const pieceTris = new Map<string, { smooth: number[]; plain: number[] }>();
  for (const combo of comboList) {
    const used: number[] = [];
    const indices = new Uint32Array(combo.tris.length * 3);
    combo.tris.forEach((t, i) => {
      for (let k = 0; k < 3; k++) {
        const v = tris[t + k];
        if (local[v] < 0) local[v] = used.push(v) - 1;
        indices[i * 3 + k] = local[v];
      }
    });
    // Heights scale up by horizontal/vertical, so one absolute error bounds both directions.
    const lift = combo.bound.horizontal / combo.bound.vertical;
    const [ox, oy, oz] = [grid[used[0] * 3], grid[used[0] * 3 + 1], grid[used[0] * 3 + 2]];
    const positions = new Float32Array(used.length * 3);
    const lock = new Uint8Array(used.length);
    used.forEach((v, i) => {
      positions[i * 3] = (grid[v * 3] - ox) * COLLISION_GRID_XZ;
      positions[i * 3 + 1] = (grid[v * 3 + 1] - oy) * COLLISION_GRID_Y * lift;
      positions[i * 3 + 2] = (grid[v * 3 + 2] - oz) * COLLISION_GRID_XZ;
      lock[i] = locked[v];
      local[v] = -1;
    });
    const [kept] = MeshoptSimplifier.simplifyWithAttributes(indices, positions, 3, new Float32Array(0), 0, [], lock, 0, combo.bound.horizontal, ['ErrorAbsolute']);
    let lists = pieceTris.get(combo.piece);
    if (!lists) pieceTris.set(combo.piece, (lists = { smooth: [], plain: [] }));
    const list = combo.bound.smooth ? lists.smooth : lists.plain;
    for (let i = 0; i < kept.length; i++) list.push(used[kept[i]]);
  }
  // ---- cut each piece into colliders ----
  const pieces: CollisionPiece[] = [];
  let triangles = 0;
  for (const [key, lists] of pieceTris) {
    const colliders = [
      ...splitColliders(lists.smooth, grid, maxTriangles).map((group) => compact(group, grid, true)),
      ...splitColliders(lists.plain, grid, maxTriangles).map((group) => compact(group, grid, false)),
    ];
    const count = (lists.smooth.length + lists.plain.length) / 3;
    pieces.push({ key, colliders, triangles: count });
    triangles += count;
  }
  return { pieces, sourceTriangles, triangles, skirts };
}

/**
 * Group a piece's triangles (welded vertex ids) into colliders of at most `max` triangles: whole
 * connected components (a building, a deck run) where they fit, so a seam rarely crosses a
 * surface; a larger component is halved across its longest axis until each half fits.
 */
function splitColliders(list: number[], grid: number[], max: number): number[][] {
  const parent = new Map<number, number>();
  const find = (a: number): number => {
    let r = a;
    while (parent.get(r)! !== r) r = parent.get(r)!;
    let x = a;
    while (x !== r) {
      const next = parent.get(x)!;
      parent.set(x, r);
      x = next;
    }
    return r;
  };
  for (const v of list) if (!parent.has(v)) parent.set(v, v);
  for (let t = 0; t < list.length; t += 3) {
    const a = find(list[t]);
    for (const v of [list[t + 1], list[t + 2]]) {
      const b = find(v);
      if (a !== b) parent.set(b, a);
    }
  }
  const components = new Map<number, number[]>();
  for (let t = 0; t < list.length; t += 3) {
    const root = find(list[t]);
    const c = components.get(root);
    if (c) c.push(t);
    else components.set(root, [t]);
  }
  const groups: number[][] = [];
  let batch: number[] = [];
  const emit = (ts: number[]) => {
    const out: number[] = [];
    for (const t of ts) out.push(list[t], list[t + 1], list[t + 2]);
    groups.push(out);
  };
  const halve = (ts: number[]) => {
    if (ts.length <= max) {
      emit(ts);
      return;
    }
    const centre = (t: number, k: number) => (grid[list[t] * 3 + k] + grid[list[t + 1] * 3 + k] + grid[list[t + 2] * 3 + k]) / 3;
    const lo = [Infinity, Infinity];
    const hi = [-Infinity, -Infinity];
    for (const t of ts) {
      for (const [i, k] of [[0, 0], [1, 2]]) {
        const c = centre(t, k);
        lo[i] = Math.min(lo[i], c);
        hi[i] = Math.max(hi[i], c);
      }
    }
    const k = hi[0] - lo[0] >= hi[1] - lo[1] ? 0 : 2;
    const sorted = ts.map((t) => [centre(t, k), t]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((e) => e[1]);
    const mid = sorted.length >> 1;
    halve(sorted.slice(0, mid));
    halve(sorted.slice(mid));
  };
  for (const ts of components.values()) {
    if (ts.length > max) {
      halve(ts);
      continue;
    }
    if (batch.length + ts.length > max) {
      emit(batch);
      batch = [];
    }
    batch.push(...ts);
  }
  if (batch.length) emit(batch);
  return groups;
}

/** A collider's own vertex run (first use order) and its local triangles. */
function compact(tris: number[], grid: number[], smooth: boolean): Collider {
  const ids = new Map<number, number>();
  const idx = new Uint32Array(tris.length);
  const order: number[] = [];
  tris.forEach((v, i) => {
    let id = ids.get(v);
    if (id === undefined) {
      id = order.push(v) - 1;
      ids.set(v, id);
    }
    idx[i] = id;
  });
  const out = new Int32Array(order.length * 3);
  order.forEach((v, i) => out.set([grid[v * 3], grid[v * 3 + 1], grid[v * 3 + 2]], i * 3));
  return { grid: out, idx, smooth };
}

/** Appends one byte section and returns its byte offset. */
export type ByteSink = (name: string, data: Uint8Array) => number;

/**
 * Write colliders as src/meshpack.ts reads them: per collider, Uint16 grid offsets from its own
 * origin (x, y, z, pad) and Uint32 triangles, both meshopt-encoded, and one Int32 table row of
 * COLLISION_WORDS: vertex count, index count, position and index stream offset/length, origin,
 * and 1 when Rapier should fix its internal edges.
 */
export function writeColliders(name: string, colliders: Collider[], add: ByteSink): Int32Array {
  const table = new Int32Array(colliders.length * COLLISION_WORDS);
  colliders.forEach((collider, c) => {
    const n = collider.grid.length / 3;
    const idx = collider.idx.slice();
    // Vertex-cache order (it is also what the meshopt codecs compress best).
    const [remap] = MeshoptEncoder.reorderMesh(idx, true, true);
    const origin = [Infinity, Infinity, Infinity];
    for (let i = 0; i < collider.grid.length; i++) origin[i % 3] = Math.min(origin[i % 3], collider.grid[i]);
    const lanes = new Uint16Array(n * 4);
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < 3; k++) {
        const q = collider.grid[i * 3 + k] - origin[k];
        if (q > 0xffff) throw new Error(`collision: ${name} collider ${c} spans more than the Uint16 grid (${q} steps on axis ${k})`);
        lanes[remap[i] * 4 + k] = q;
      }
    }
    const pos = MeshoptEncoder.encodeVertexBuffer(new Uint8Array(lanes.buffer), n, COLLIDER_STRIDE);
    const tri = MeshoptEncoder.encodeIndexBuffer(new Uint8Array(idx.buffer), idx.length, 4);
    table.set([n, idx.length, add(`${name}.${c}.pos`, pos), pos.length, add(`${name}.${c}.idx`, tri), tri.length, origin[0], origin[1], origin[2], collider.smooth ? 1 : 0], c * COLLISION_WORDS);
  });
  return table;
}
