/**
 * The static vector map behind the minimap and the full map (public/map/vector/<chunk>.bin): land and
 * water, parks, building footprints and streets, as GPU-ready geometry. Polygons are
 * marching-squares contours of the build's own rasters, simplified (Douglas-Peucker), triangulated
 * (earcut, islands as holes), then cut to TILE m tiles plus a 1 m overlap so neighbouring tiles
 * meet with no gap, and quantised to whole metres. The runtime uploads each layer once and draws
 * only the tile rows a view overlaps. Streets stay polylines in draw order: the runtime expands
 * each segment into an instanced quad. Mirrored by src/vectormap.ts.
 *
 * Format: little-endian LEB128 varints throughout; `s` marks a zigzag-signed one.
 *   "SMV2"
 *   s x0, s z0             origin (m); every coordinate below is relative to it
 *   tile, cols, rows       tile size (m) and the tile grid, row-major from the origin
 *   roads                  road count, then per road in draw order (rank ascending):
 *                            class (0 motorway, 1 arterial, 2 street, 3 minor), width (quarter
 *                            metres, minimum for the class applied), n, then n points as s dx, s dz
 *                            from the previous point (the first from the origin)
 *   per tile, row-major:   for each of LAYERS: vertex count n, n vertices as s dx, s dz from the
 *                            previous one (the first from the tile's corner), triangle count t,
 *                            then 3t vertex indices (local to the tile) as s deltas from the previous
 */
import { gzipSync } from 'node:zlib';
import { ShapeUtils, Vector2 } from 'three';
import { stamped } from './binpack.ts';
import type { StreetNetwork } from './streets.ts';

export const VECTOR_TILE = 500;
/** Polygon layers in file order; the runtime draws water over buildings over parks. */
export const VECTOR_LAYERS = ['water', 'park', 'building'] as const;
/** Metres a tile's triangles reach past its edges, so neighbouring tiles overlap instead of leaving a crack. */
const OVERLAP = 1;
/** Road polyline simplification tolerance, metres. */
const ROAD_TOLERANCE = 1.5;

/** One polygon layer: a scalar field on a regular lattice, inside where it is > 0. */
export interface VectorField {
  /** Lattice spacing and origin (m); node (i, j) is at (x0 + i * cell, z0 + j * cell). */
  cell: number;
  x0: number;
  z0: number;
  at(i: number, j: number): number;
  /** Douglas-Peucker tolerance (m) and the smallest ring area kept (m²). */
  tolerance: number;
  minArea: number;
  /** Only tiles overlapping this rectangle are contoured (the rest is empty for this layer). */
  bounds: { x0: number; z0: number; x1: number; z1: number };
}

export interface VectorMapInput {
  /** The area the map covers; snapped out to whole tiles. */
  bounds: { x0: number; z0: number; x1: number; z1: number };
  layers: Record<(typeof VECTOR_LAYERS)[number], VectorField>;
  roads: StreetNetwork['roads'];
}

/** Street draw classes and their minimum widths (m), as the minimap has always styled them. */
const ROAD_MIN = [6, 4, 3, 2];
const roadClass = (h: string, k: number) => (h.startsWith('motorway') ? 0 : k >= 4 ? 1 : k >= 1 ? 2 : 3);

class Writer {
  private buf = new Uint8Array(1 << 16);
  length = 0;
  private grow(n: number) {
    if (this.length + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.length + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }
  byte(b: number) {
    this.grow(1);
    this.buf[this.length++] = b;
  }
  u(v: number) {
    if (!Number.isInteger(v) || v < 0) throw new Error(`mapvector: bad varint ${v}`);
    this.grow(8);
    while (v >= 0x80) {
      this.buf[this.length++] = (v % 0x80) | 0x80;
      v = Math.floor(v / 0x80);
    }
    this.buf[this.length++] = v;
  }
  s(v: number) {
    this.u(v < 0 ? -2 * v - 1 : 2 * v);
  }
  bytes(b: Uint8Array) {
    this.grow(b.length);
    this.buf.set(b, this.length);
    this.length += b.length;
  }
  slice(from = 0) {
    return this.buf.slice(from, this.length);
  }
}

type Pt = [number, number];

/** Douglas-Peucker on an open polyline; keeps both ends. */
function simplifyLine(pts: Pt[], tol: number): Pt[] {
  if (pts.length <= 2) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  const tol2 = tol * tol;
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const [ax, az] = pts[a];
    const dx = pts[b][0] - ax;
    const dz = pts[b][1] - az;
    const len2 = dx * dx + dz * dz;
    let best = -1;
    let bestD = tol2;
    for (let i = a + 1; i < b; i++) {
      const px = pts[i][0] - ax;
      const pz = pts[i][1] - az;
      let d: number;
      if (len2 === 0) d = px * px + pz * pz;
      else {
        const cross = px * dz - pz * dx;
        d = (cross * cross) / len2;
      }
      if (d > bestD) {
        bestD = d;
        best = i;
      }
    }
    if (best >= 0) {
      keep[best] = 1;
      stack.push([a, best], [best, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

/** Douglas-Peucker on a closed ring: split at the point farthest from the first, simplify both halves. */
function simplifyRing(ring: Pt[], tol: number): Pt[] {
  if (ring.length <= 4) return ring.slice();
  let far = 0;
  let farD = -1;
  for (let i = 1; i < ring.length; i++) {
    const d = (ring[i][0] - ring[0][0]) ** 2 + (ring[i][1] - ring[0][1]) ** 2;
    if (d > farD) {
      farD = d;
      far = i;
    }
  }
  const a = simplifyLine(ring.slice(0, far + 1), tol);
  const b = simplifyLine([...ring.slice(far), ring[0]], tol);
  return [...a.slice(0, -1), ...b.slice(0, -1)];
}

function ringArea(ring: Pt[]) {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += (ring[j][0] - ring[i][0]) * (ring[j][1] + ring[i][1]);
  return a / 2;
}

/** Sutherland-Hodgman against an axis-aligned rectangle (exact for the convex triangles it cuts here). */
function clipRing(ring: Pt[], x0: number, z0: number, x1: number, z1: number): Pt[] {
  let out = ring;
  const edges: [(p: Pt) => boolean, (a: Pt, b: Pt) => Pt][] = [
    [(p) => p[0] >= x0, (a, b) => [x0, a[1] + ((x0 - a[0]) * (b[1] - a[1])) / (b[0] - a[0])]],
    [(p) => p[0] <= x1, (a, b) => [x1, a[1] + ((x1 - a[0]) * (b[1] - a[1])) / (b[0] - a[0])]],
    [(p) => p[1] >= z0, (a, b) => [a[0] + ((z0 - a[1]) * (b[0] - a[0])) / (b[1] - a[1]), z0]],
    [(p) => p[1] <= z1, (a, b) => [a[0] + ((z1 - a[1]) * (b[0] - a[0])) / (b[1] - a[1]), z1]],
  ];
  for (const [inside, cut] of edges) {
    if (out.length < 3) return [];
    const next: Pt[] = [];
    for (let i = 0; i < out.length; i++) {
      const a = out[(i + out.length - 1) % out.length];
      const b = out[i];
      const ia = inside(a);
      const ib = inside(b);
      if (ib) {
        if (!ia) next.push(cut(a, b));
        next.push(b);
      } else if (ia) next.push(cut(a, b));
    }
    out = next;
  }
  return out;
}

/**
 * Closed contours of `field > 0` over lattice nodes [i0, i1] x [j0, j1], in world metres. The
 * nodes just outside the window count as outside, so every ring closes inside the window.
 */
function contours(field: VectorField, i0: number, j0: number, i1: number, j1: number): Pt[][] {
  // Padded value grid: one ring of "outside" nodes around the window.
  const w = i1 - i0 + 3;
  const h = j1 - j0 + 3;
  const v = new Float32Array(w * h).fill(-1);
  let any = false;
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const value = field.at(i, j);
      v[(j - j0 + 1) * w + (i - i0 + 1)] = value;
      if (value > 0) any = true;
    }
  }
  if (!any) return [];
  // Each crossing edge carries the (at most two) segments that meet at its crossing point.
  const ends = new Map<number, number[]>();
  const segs: number[] = [];
  const add = (a: number, b: number) => {
    const s = segs.length / 2;
    segs.push(a, b);
    for (const e of [a, b]) {
      const list = ends.get(e);
      if (list) list.push(s);
      else ends.set(e, [s]);
    }
  };
  for (let r = 0; r < h - 1; r++) {
    for (let c = 0; c < w - 1; c++) {
      const tl = v[r * w + c];
      const tr = v[r * w + c + 1];
      const br = v[(r + 1) * w + c + 1];
      const bl = v[(r + 1) * w + c];
      const code = (tl > 0 ? 8 : 0) | (tr > 0 ? 4 : 0) | (br > 0 ? 2 : 0) | (bl > 0 ? 1 : 0);
      if (code === 0 || code === 15) continue;
      const top = (r * w + c) * 2;
      const bottom = ((r + 1) * w + c) * 2;
      const left = (r * w + c) * 2 + 1;
      const right = (r * w + c + 1) * 2 + 1;
      const centre = (tl + tr + br + bl) / 4 > 0;
      switch (code) {
        case 1: case 14: add(left, bottom); break;
        case 2: case 13: add(bottom, right); break;
        case 3: case 12: add(left, right); break;
        case 4: case 11: add(top, right); break;
        case 6: case 9: add(top, bottom); break;
        case 7: case 8: add(top, left); break;
        case 5:
          if (centre) { add(top, left); add(bottom, right); } else { add(top, right); add(left, bottom); }
          break;
        case 10:
          if (centre) { add(top, right); add(left, bottom); } else { add(top, left); add(bottom, right); }
          break;
      }
    }
  }
  // Where an edge's crossing lies: linear between its two nodes.
  const point = (e: number): Pt => {
    const node = e >> 1;
    const c = node % w;
    const r = (node - c) / w;
    const a = v[node];
    const b = e & 1 ? v[node + w] : v[node + 1];
    const t = a / (a - b);
    const li = c + (e & 1 ? 0 : t) + i0 - 1;
    const lj = r + (e & 1 ? t : 0) + j0 - 1;
    return [field.x0 + li * field.cell, field.z0 + lj * field.cell];
  };
  const used = new Uint8Array(segs.length / 2);
  const rings: Pt[][] = [];
  for (let s0 = 0; s0 < used.length; s0++) {
    if (used[s0]) continue;
    const ring: Pt[] = [];
    let s = s0;
    let e = segs[s0 * 2];
    for (;;) {
      used[s] = 1;
      ring.push(point(e));
      e = segs[s * 2] === e ? segs[s * 2 + 1] : segs[s * 2];
      const next = ends.get(e)!.find((o) => o !== s && !used[o]);
      if (next === undefined) break;
      s = next;
    }
    if (ring.length >= 3) rings.push(ring);
  }
  return rings;
}

function contains(ring: Pt[], x: number, z: number) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i];
    const [xj, zj] = ring[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Triangles of an even-odd set of closed rings: each ring's nesting depth decides whether it is an
 * outline (even) or a hole of the smallest outline around it (odd), and earcut fills each outline
 * with its holes.
 */
function triangulate(rings: Pt[][]): [Pt, Pt, Pt][] {
  const boxes = rings.map((r) => {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const [x, z] of r) { x0 = Math.min(x0, x); z0 = Math.min(z0, z); x1 = Math.max(x1, x); z1 = Math.max(z1, z); }
    return { x0, z0, x1, z1, area: Math.abs(ringArea(r)) };
  });
  // Contours never cross, so one vertex tells whether a ring lies inside another.
  const parents = rings.map((r, i) => {
    const [x, z] = r[0];
    const out: number[] = [];
    rings.forEach((o, j) => {
      const b = boxes[j];
      if (j !== i && b.area > boxes[i].area && x >= b.x0 && x <= b.x1 && z >= b.z0 && z <= b.z1 && contains(o, x, z)) out.push(j);
    });
    return out;
  });
  const holes = new Map<number, number[]>();
  for (let i = 0; i < rings.length; i++) {
    if (parents[i].length % 2 === 0) continue;
    // The nearest enclosing ring (smallest) is the outline this hole belongs to.
    const parent = parents[i].reduce((a, b) => (boxes[a].area < boxes[b].area ? a : b));
    holes.set(parent, [...(holes.get(parent) ?? []), i]);
  }
  const tris: [Pt, Pt, Pt][] = [];
  for (let i = 0; i < rings.length; i++) {
    if (parents[i].length % 2 === 1) continue;
    const contour = rings[i].map(([x, z]) => new Vector2(x, z));
    const inner = (holes.get(i) ?? []).map((h) => rings[h].map(([x, z]) => new Vector2(x, z)));
    const all = [...contour, ...inner.flat()];
    for (const [a, b, c] of ShapeUtils.triangulateShape(contour, inner)) tris.push([[all[a].x, all[a].y], [all[b].x, all[b].y], [all[c].x, all[c].y]]);
  }
  return tris;
}

/** A road simplified once for the whole map (world metres), so every chunk cuts the same line. */
interface MapRoad { cls: number; width: number; pts: Pt[] }

/**
 * The vector map as 2 km chunks on the district lattice (scripts/lib/lattice.ts): each chunk is an
 * SMV2 file of its own 4x4 tiles with its origin at the chunk's corner, holding the polygons
 * contoured there and every street segment whose midpoint lies inside it (a street crossing a
 * chunk line is cut into a run per chunk). Chunks with nothing in them are not written. The
 * runtime fetches the chunks its views need (src/minimap.ts), so nothing here grows with the map
 * at boot.
 */
export function buildVectorChunks(input: VectorMapInput, lattice: { size: number; x0: number; z0: number }):
  { chunks: { id: string; i: number; j: number; bytes: Uint8Array; gzip: Uint8Array }[]; summary: string } {
  const t0 = performance.now();
  if (lattice.size % VECTOR_TILE) throw new Error('mapvector: chunk size must be whole tiles');
  const per = lattice.size / VECTOR_TILE;
  // Roads in the minimap's draw order (stable sort by rank), simplified on whole-map coordinates.
  const roads: MapRoad[] = input.roads.map((road, i) => ({ road, i })).sort((a, b) => a.road.k - b.road.k || a.i - b.i).map(({ road }) => {
    const cls = roadClass(road.h, road.k);
    const pts: Pt[] = [];
    for (let i = 0; i < road.p.length; i += 2) pts.push([road.p[i], road.p[i + 1]]);
    const q = simplifyLine(pts, ROAD_TOLERANCE).map(([x, z]) => [Math.round(x), Math.round(z)] as Pt)
      .filter((p, i, a) => i === 0 || p[0] !== a[i - 1][0] || p[1] !== a[i - 1][1]);
    if (q.length === 1) q.push(q[0]);
    return { cls, width: Math.min(255, Math.round(Math.max(road.w, ROAD_MIN[cls]) * 4)), pts: q };
  });
  // Each road's segments, in runs of consecutive segments that fall in one chunk (by midpoint).
  const runs = new Map<string, MapRoad[]>();
  const chunkKey = (x: number, z: number) => `${Math.floor((x - lattice.x0) / lattice.size)},${Math.floor((z - lattice.z0) / lattice.size)}`;
  for (const road of roads) {
    let key = '';
    let run: Pt[] = [];
    const flush = () => {
      if (run.length < 2) return;
      const list = runs.get(key) ?? [];
      list.push({ cls: road.cls, width: road.width, pts: run });
      runs.set(key, list);
    };
    for (let k = 1; k < road.pts.length; k++) {
      const [ax, az] = road.pts[k - 1];
      const [bx, bz] = road.pts[k];
      const here = chunkKey((ax + bx) / 2, (az + bz) / 2);
      if (here !== key) {
        flush();
        key = here;
        run = [road.pts[k - 1]];
      }
      run.push(road.pts[k]);
    }
    flush();
  }
  const b = input.bounds;
  const i0 = Math.floor((b.x0 - lattice.x0) / lattice.size);
  const i1 = Math.floor((b.x1 - lattice.x0) / lattice.size);
  const j0 = Math.floor((b.z0 - lattice.z0) / lattice.size);
  const j1 = Math.floor((b.z1 - lattice.z0) / lattice.size);
  const chunks: { id: string; i: number; j: number; bytes: Uint8Array; gzip: Uint8Array }[] = [];
  let raw = 0;
  let packed = 0;
  let maxGzip = 0;
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const x0 = lattice.x0 + i * lattice.size;
      const z0 = lattice.z0 + j * lattice.size;
      const chunk = encodeChunk(input, x0, z0, per, runs.get(`${i},${j}`) ?? []);
      if (!chunk) continue;
      const encoded = stamped(chunk);
      const gzip = gzipSync(encoded, { level: 9 });
      chunks.push({ id: `v${i}_${j}`, i, j, bytes: encoded, gzip });
      raw += encoded.length;
      packed += gzip.length;
      maxGzip = Math.max(maxGzip, gzip.length);
    }
  }
  const kb = (n: number) => (n / 1024).toFixed(0);
  const summary = `vector map: ${chunks.length} chunks of ${lattice.size} m (${per}x${per} tiles), ${kb(raw)} KB raw / ${kb(packed)} KB gzip ` +
    `(largest ${kb(maxGzip)} KB), ${roads.length} roads in ${[...runs.values()].reduce((n, r) => n + r.length, 0)} runs, in ${((performance.now() - t0) / 1000).toFixed(1)}s`;
  return { chunks, summary };
}

/** One chunk as an SMV2 file (format above), or null when it holds no polygon and no street. */
function encodeChunk(input: VectorMapInput, x0: number, z0: number, per: number, roads: MapRoad[]): Uint8Array | null {
  if (per * VECTOR_TILE + OVERLAP > 32767) throw new Error('mapvector: chunk too large for Int16 coordinates');
  const out = new Writer();
  for (const ch of 'SMV2') out.byte(ch.charCodeAt(0));
  out.s(x0);
  out.s(z0);
  out.u(VECTOR_TILE);
  out.u(per);
  out.u(per);
  out.u(roads.length);
  for (const road of roads) {
    out.u(road.cls);
    out.u(road.width);
    out.u(road.pts.length);
    let px = 0;
    let pz = 0;
    for (const [wx, wz] of road.pts) {
      const x = wx - x0;
      const z = wz - z0;
      out.s(x - px);
      out.s(z - pz);
      px = x;
      pz = z;
    }
  }
  let triangles = 0;
  for (let tr = 0; tr < per; tr++) {
    for (let tc = 0; tc < per; tc++) {
      const tx0 = x0 + tc * VECTOR_TILE;
      const tz0 = z0 + tr * VECTOR_TILE;
      const tx1 = tx0 + VECTOR_TILE;
      const tz1 = tz0 + VECTOR_TILE;
      for (const name of VECTOR_LAYERS) {
        const field = input.layers[name];
        const b = field.bounds;
        // Shared, quantised vertices (local to the chunk) and their triangles.
        const verts: Pt[] = [];
        const ids = new Map<string, number>();
        const index: number[] = [];
        if (tx1 > b.x0 && tx0 < b.x1 && tz1 > b.z0 && tz0 < b.z1) {
          // Two lattice cells of margin: inside tile + OVERLAP every contour is the true one.
          const i0 = Math.floor((tx0 - field.x0) / field.cell) - 2;
          const i1 = Math.ceil((tx1 - field.x0) / field.cell) + 2;
          const j0 = Math.floor((tz0 - field.z0) / field.cell) - 2;
          const j1 = Math.ceil((tz1 - field.z0) / field.cell) + 2;
          const rings = contours(field, i0, j0, i1, j1)
            .map((raw) => simplifyRing(raw, field.tolerance))
            .filter((r) => r.length >= 3 && Math.abs(ringArea(r)) >= field.minArea);
          const vertex = ([x, z]: Pt) => {
            const qx = Math.round(x - x0);
            const qz = Math.round(z - z0);
            const key = `${qx},${qz}`;
            let id = ids.get(key);
            if (id === undefined) {
              id = verts.length;
              ids.set(key, id);
              verts.push([qx, qz]);
            }
            return id;
          };
          for (const tri of triangulate(rings)) {
            // Cut to the tile; the piece is convex, so a fan triangulates it.
            const piece = clipRing(tri, tx0 - OVERLAP, tz0 - OVERLAP, tx1 + OVERLAP, tz1 + OVERLAP);
            if (piece.length < 3) continue;
            const v = piece.map(vertex);
            for (let k = 1; k + 1 < v.length; k++) {
              const [a, bb, c] = [v[0], v[k], v[k + 1]];
              if (a === bb || bb === c || a === c) continue;
              const area = (verts[bb][0] - verts[a][0]) * (verts[c][1] - verts[a][1]) - (verts[c][0] - verts[a][0]) * (verts[bb][1] - verts[a][1]);
              if (area !== 0) index.push(a, bb, c);
            }
          }
        }
        out.u(verts.length);
        let px = tx0 - x0;
        let pz = tz0 - z0;
        for (const [x, z] of verts) {
          out.s(x - px);
          out.s(z - pz);
          px = x;
          pz = z;
        }
        out.u(index.length / 3);
        let prev = 0;
        for (const i of index) {
          out.s(i - prev);
          prev = i;
        }
        triangles += index.length / 3;
      }
    }
  }
  return roads.length || triangles ? out.slice() : null;
}
