import RAPIER from '@dimforge/rapier3d-compat';
import { MeshoptDecoder } from 'meshoptimizer/decoder';
import * as THREE from 'three';
import type { BufferView } from './binview';

/**
 * The deferred far field (far.bin) and highway region (region.bin), as scripts/lib/meshpack.ts
 * writes them. A layer is a list of draw units (a far tile, or a region chunk of 300 m tiles),
 * each with its own meshoptimizer-encoded vertex and index streams, so the page decodes them a
 * few at a time and every unit uploads its own small GPU buffers.
 */
export interface PackedLayerMeta {
  name: string;
  receiveShadow: boolean;
  /** Ground ships octahedral normals; every other layer is flat-shaded from screen-space derivatives. */
  normals: boolean;
  /** Int16 positions decode as (q + 32768) * scale + min per axis, over the whole layer. */
  min: [number, number, number];
  scale: [number, number, number];
  /** UNIT_WORDS Uint32 per unit: vertex count, index count, byte offset and length of its position, colour, normal and index streams, then the simplified index stream's count, offset and length (0 without one). */
  units: Section;
  /** UNIT_BOUNDS Float32 per unit: bounds min xyz, max xyz, draw distance (m). */
  bounds: Section;
  /**
   * Present when the units carry simplified index streams: their geometric error bound (m) and
   * the share of the layer's triangles they keep.
   */
  lod?: { error: number; share: number };
}

/** A table inside the binary: byte offset and element count (its type is fixed by the field). */
type Section = Pick<BufferView, 'offset' | 'length'>;

export const UNIT_WORDS = 13;
export const UNIT_BOUNDS = 7;
/** Bytes per vertex in each stream: Int16 xyz + pad (the far buildings' stand-in tag, src/streamconfig.ts), Uint8 rgb + pad, Int8 xyz + pad. */
export const POSITION_STRIDE = 8;
export const COLOR_STRIDE = 4;
export const NORMAL_STRIDE = 4;

/** One decoded draw unit: GPU-ready arrays, 4 lanes per vertex (the last unused). */
export interface PackedUnit {
  vertices: number;
  pos: Int16Array;
  col: Uint8Array;
  nrm: Int8Array | null;
  idx: Uint16Array | Uint32Array;
  /** The simplified triangles over the same vertices, when the layer ships them. */
  lod: Uint16Array | Uint32Array | null;
}

/** Resolves once the decoder's WebAssembly module is compiled; decodeUnit needs it. */
export const meshDecoderReady: Promise<void> = MeshoptDecoder.ready;

export const unitWords = (bin: ArrayBuffer, layer: PackedLayerMeta) => new Uint32Array(bin, layer.units.offset, layer.units.length);
export const unitBounds = (bin: ArrayBuffer, layer: PackedLayerMeta) => new Float32Array(bin, layer.bounds.offset, layer.bounds.length);

/**
 * Collision meshes (scripts/lib/collision.ts): one Int32 row of COLLISION_WORDS per trimesh
 * collider: vertex count, index count, byte offset and length of its position and index streams,
 * its origin on the collision grid, and 1 when Rapier should fix its internal edges. Positions
 * are Uint16 x, y, z (+ pad) steps of COLLISION_GRID_XZ / COLLISION_GRID_Y from that origin, so
 * vertices on a seam decode to the same world point in every collider that has them.
 */
export const COLLISION_WORDS = 10;
/** Density of colliders on a shared fixed body (see colliderDesc): 0 skips their mass integrals. */
export const STATIC_DENSITY = 0;
export const COLLIDER_STRIDE = 8;
export const COLLISION_GRID_XZ = 1 / 64;
export const COLLISION_GRID_Y = 1 / 128;

/** Decode unit `u` of a layer whose unit table is `words`. */
export function decodeUnit(bin: ArrayBuffer, words: Uint32Array, u: number): PackedUnit {
  const w = u * UNIT_WORDS;
  const vertices = words[w];
  const indices = words[w + 1];
  const stream = (k: number) => new Uint8Array(bin, words[w + 2 + k * 2], words[w + 3 + k * 2]);
  const pos = new Int16Array(vertices * 4);
  MeshoptDecoder.decodeVertexBuffer(new Uint8Array(pos.buffer), vertices, POSITION_STRIDE, stream(0));
  const col = new Uint8Array(vertices * 4);
  MeshoptDecoder.decodeVertexBuffer(col, vertices, COLOR_STRIDE, stream(1));
  let nrm: Int8Array | null = null;
  if (words[w + 7] > 0) {
    nrm = new Int8Array(vertices * 4);
    MeshoptDecoder.decodeVertexBuffer(new Uint8Array(nrm.buffer), vertices, NORMAL_STRIDE, stream(2), 'OCTAHEDRAL');
  }
  const indexArray = (count: number) => (vertices <= 65536 ? new Uint16Array(count) : new Uint32Array(count));
  const idx = indexArray(indices);
  MeshoptDecoder.decodeIndexBuffer(new Uint8Array(idx.buffer), indices, idx.BYTES_PER_ELEMENT, stream(3));
  let lod: Uint16Array | Uint32Array | null = null;
  if (words[w + 10] > 0) {
    lod = indexArray(words[w + 10]);
    MeshoptDecoder.decodeIndexBuffer(new Uint8Array(lod.buffer), lod.length, lod.BYTES_PER_ELEMENT, new Uint8Array(bin, words[w + 11], words[w + 12]));
  }
  return { vertices, pos, col, nrm, idx, lod };
}

/**
 * Patch a material's shader to dequantise the layer's Int16 positions on the GPU. The meshes keep
 * an identity transform, so positions, shipped normals and unit bounds are all in world space.
 */
export function dequantize(shader: THREE.WebGLProgramParametersWithUniforms, layer: PackedLayerMeta) {
  const [sx, sy, sz] = layer.scale;
  const [mx, my, mz] = layer.min;
  shader.uniforms.qScale = { value: new THREE.Vector3(sx, sy, sz) };
  shader.uniforms.qOffset = { value: new THREE.Vector3(mx + 32768 * sx, my + 32768 * sy, mz + 32768 * sz) };
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\nuniform vec3 qScale;\nuniform vec3 qOffset;')
    .replace('#include <begin_vertex>', '#include <begin_vertex>\n\ttransformed = transformed * qScale + qOffset;');
}

/** A square the streamed city's cells now cover (MapMeta.farHoles), in world metres. */
export interface Hole { x0: number; z0: number; x1: number; z1: number }

/**
 * GLSL that tells a world xz point inside any of `holes` ('' for none). A material that discards
 * there (discardHoles) bakes it into its source, so its program cache key must carry it too.
 */
export const holeTest = (holes: readonly Hole[]) =>
  holes.map((h) => `(p.x >= ${h.x0.toFixed(1)} && p.x < ${h.x1.toFixed(1)} && p.y >= ${h.z0.toFixed(1)} && p.y < ${h.z1.toFixed(1)})`).join(' || ');

/** Patch a deferred layer's shader to discard its fragments inside `test` (holeTest), to the pixel, whichever draw unit they belong to. */
export function discardHoles(shader: THREE.WebGLProgramParametersWithUniforms, test: string) {
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\nvarying vec2 vHoleWorld;')
    .replace('#include <project_vertex>', '#include <project_vertex>\n\tvHoleWorld = (modelMatrix * vec4(transformed, 1.0)).xz;');
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', `#include <common>\nvarying vec2 vHoleWorld;\nbool inHole(vec2 p) { return ${test}; }`)
    .replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\n\tif (inHole(vHoleWorld)) discard;');
}

/** Drop a buffer's typed array once WebGL has its copy (three's types do not admit the null). */
export function releaseOnUpload(buffer: THREE.InterleavedBuffer | THREE.BufferAttribute) {
  const held: { array: unknown } = buffer;
  buffer.onUpload(() => {
    held.array = null;
  });
}

/** A decoded unit as GPU-only geometry: its arrays are released once uploaded. */
export function unitGeometry(unit: PackedUnit, box: THREE.Box3): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  const lanes = (array: Int16Array | Uint8Array | Int8Array, normalized: boolean) => {
    const buffer = new THREE.InterleavedBuffer(array, 4);
    releaseOnUpload(buffer);
    return new THREE.InterleavedBufferAttribute(buffer, 3, 0, normalized);
  };
  const position = lanes(unit.pos, false);
  geo.setAttribute('position', position);
  // The position's pad lane: a far building's stand-in tag (src/farfield.ts reads it; 0 elsewhere).
  geo.setAttribute('standInTag', new THREE.InterleavedBufferAttribute(position.data, 1, 3, false));
  geo.setAttribute('color', lanes(unit.col, true));
  if (unit.nrm) geo.setAttribute('normal', lanes(unit.nrm, true));
  const index = new THREE.BufferAttribute(unit.idx, 1);
  releaseOnUpload(index);
  geo.setIndex(index);
  geo.boundingBox = box;
  geo.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
  return geo;
}

/**
 * The unit's simplified triangles as a second geometry over the full one's vertex buffers (they
 * upload once, for whichever draws first); only its own index is released once uploaded.
 */
export function lodGeometry(full: THREE.BufferGeometry, lod: Uint16Array | Uint32Array): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  for (const name in full.attributes) geo.setAttribute(name, full.attributes[name]);
  const index = new THREE.BufferAttribute(lod, 1);
  releaseOnUpload(index);
  geo.setIndex(index);
  geo.boundingBox = full.boundingBox;
  geo.boundingSphere = full.boundingSphere;
  return geo;
}

/**
 * The part of a convex polygon (x, y, z triples) on one side of an axis line: x (axis 0) or z
 * (axis 2) below `at`, or at and above it; heights are interpolated along the cut edges.
 */
function clipAxis(p: number[], axis: 0 | 2, at: number, below: boolean): number[] {
  const out: number[] = [];
  const n = p.length / 3;
  for (let i = 0; i < n; i++) {
    const a = i * 3;
    const b = ((i + 1) % n) * 3;
    const da = p[a + axis] - at;
    const db = p[b + axis] - at;
    const inA = below ? da < 0 : da >= 0;
    if (inA) out.push(p[a], p[a + 1], p[a + 2]);
    if (inA !== (below ? db < 0 : db >= 0)) {
      const t = da / (da - db);
      out.push(p[a] + (p[b] - p[a]) * t, p[a + 1] + (p[b + 1] - p[a + 1]) * t, p[a + 2] + (p[b + 2] - p[a + 2]) * t);
    }
  }
  return out;
}

/** A convex polygon less a hole ([x0, x1) x [z0, z1)): its convex pieces west, east, north and south of it. */
function outsideHole(p: number[], h: Hole): number[][] {
  const pieces = [clipAxis(p, 0, h.x0, true), clipAxis(p, 0, h.x1, false)];
  const across = clipAxis(clipAxis(p, 0, h.x0, false), 0, h.x1, true);
  if (across.length >= 9) pieces.push(clipAxis(across, 2, h.z0, true), clipAxis(across, 2, h.z1, false));
  return pieces.filter((q) => q.length >= 9);
}

/**
 * Collider `c` of a collision table as a Rapier trimesh in world space, decoded straight into the
 * arrays Rapier copies. `base` is where the table's stream offsets count from inside `bin`. With
 * `holes` (the lattice squares a joined map now covers), what lies inside them is cut away: a
 * triangle across a hole's side is clipped there, as the region's draw units discard their pixels
 * there, so its road meets the square's at the line with neither a gap nor an overlap. Null comes
 * back when nothing is left: the region's ground and decks reach into a square in colliders that
 * also cover its own ground, which would stand invisible in the square.
 *
 * The collider is massless (STATIC_DENSITY): these meshes hang off one shared fixed body, and Rapier
 * re-sums the mass of every collider on a body whenever one is added or removed. At density 1 that
 * integrates every triangle of every resident mesh (~40 ms per physics step at the phone tier while
 * a tile streams in); a fixed body's mass is never used.
 */
export function colliderDesc(bin: ArrayBuffer, base: number, table: Int32Array, c: number): RAPIER.ColliderDesc;
export function colliderDesc(bin: ArrayBuffer, base: number, table: Int32Array, c: number, holes: readonly Hole[]): RAPIER.ColliderDesc | null;
export function colliderDesc(bin: ArrayBuffer, base: number, table: Int32Array, c: number, holes?: readonly Hole[]): RAPIER.ColliderDesc | null {
  const w = c * COLLISION_WORDS;
  const n = table[w];
  const count = table[w + 1];
  const lanes = new Uint16Array(n * 4);
  MeshoptDecoder.decodeVertexBuffer(new Uint8Array(lanes.buffer), n, COLLIDER_STRIDE, new Uint8Array(bin, base + table[w + 2], table[w + 3]));
  let indices = new Uint32Array(count);
  MeshoptDecoder.decodeIndexBuffer(new Uint8Array(indices.buffer), count, 4, new Uint8Array(bin, base + table[w + 4], table[w + 5]));
  const ox = table[w + 6], oy = table[w + 7], oz = table[w + 8];
  let vertices = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    vertices[i * 3] = (lanes[i * 4] + ox) * COLLISION_GRID_XZ;
    vertices[i * 3 + 1] = (lanes[i * 4 + 1] + oy) * COLLISION_GRID_Y;
    vertices[i * 3 + 2] = (lanes[i * 4 + 2] + oz) * COLLISION_GRID_XZ;
  }
  if (holes?.length) {
    const kept: number[] = [];
    const added: number[] = [];
    for (let t = 0; t < count; t += 3) {
      const [a, b, d] = [indices[t] * 3, indices[t + 1] * 3, indices[t + 2] * 3];
      const x0 = Math.min(vertices[a], vertices[b], vertices[d]), x1 = Math.max(vertices[a], vertices[b], vertices[d]);
      const z0 = Math.min(vertices[a + 2], vertices[b + 2], vertices[d + 2]), z1 = Math.max(vertices[a + 2], vertices[b + 2], vertices[d + 2]);
      const meets = holes.filter((h) => x1 >= h.x0 && x0 < h.x1 && z1 >= h.z0 && z0 < h.z1);
      if (!meets.length) {
        kept.push(indices[t], indices[t + 1], indices[t + 2]);
        continue;
      }
      let pieces = [[a, b, d].flatMap((v) => [vertices[v], vertices[v + 1], vertices[v + 2]])];
      for (const h of meets) pieces = pieces.flatMap((p) => outsideHole(p, h));
      for (const p of pieces) {
        const first = n + added.length / 3;
        added.push(...p);
        for (let k = 2; k < p.length / 3; k++) {
          // A cut through a vertex leaves slivers of no area: nothing to collide with.
          const [ux, uy, uz] = [p[k * 3 - 3] - p[0], p[k * 3 - 2] - p[1], p[k * 3 - 1] - p[2]];
          const [vx, vy, vz] = [p[k * 3] - p[0], p[k * 3 + 1] - p[1], p[k * 3 + 2] - p[2]];
          if (Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) < 1e-4) continue;
          kept.push(first, first + k - 1, first + k);
        }
      }
    }
    if (!kept.length) return null;
    if (added.length) {
      const grown = new Float32Array(vertices.length + added.length);
      grown.set(vertices);
      grown.set(added, vertices.length);
      vertices = grown;
    }
    indices = Uint32Array.from(kept);
  }
  return RAPIER.ColliderDesc.trimesh(vertices, indices, table[w + 9] ? RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES : undefined).setDensity(STATIC_DENSITY);
}

/**
 * The draw units of the deferred layers: distance-culled per unit, and primed on arrival. A new
 * unit spends one frame visible with culling off and an empty draw range, so its buffers upload
 * (and its arrays are released) right away rather than in whichever frame first turns it on screen.
 */
export class UnitMeshes {
  /** `covered`: the unit stands wholly where something else draws now (the far field's stand-ins over resident tiles); it is off. */
  readonly units: { mesh: THREE.Mesh; lod: THREE.Mesh | null; box: THREE.Box3; range: number; limit: number; state: 'new' | 'priming' | 'live'; covered: boolean }[] = [];
  /** Units at least this far away (m) draw their simplified mesh where they have one. */
  lodAt = Infinity;

  /**
   * `limit` is the draw distance in force, `range` the one the build gave (a tier may shorten it);
   * `lod` is the unit's simplified mesh (lodGeometry), added to the scene by the caller too.
   */
  add(mesh: THREE.Mesh, box: THREE.Box3, range: number, limit = range, lod: THREE.Mesh | null = null) {
    mesh.matrixAutoUpdate = false;
    mesh.frustumCulled = false;
    mesh.geometry.drawRange.count = 0;
    mesh.visible = false;
    if (lod) {
      lod.matrixAutoUpdate = false;
      lod.visible = false;
    }
    this.units.push({ mesh, lod, box, range, limit, state: 'new', covered: false });
  }

  update(camera: THREE.Vector3) {
    for (const u of this.units) {
      if (u.state === 'new') {
        // This frame uploads the unit and draws nothing. A simplified mesh shares its vertex
        // buffers and uploads only its index the first time it shows.
        u.state = 'priming';
        u.mesh.visible = true;
        continue;
      }
      if (u.state === 'priming') {
        u.state = 'live';
        u.mesh.geometry.drawRange.count = Infinity;
        u.mesh.frustumCulled = true;
      }
      const d = u.box.distanceToPoint(camera);
      const far = u.lod !== null && d >= this.lodAt;
      const shown = d < u.limit && !u.covered;
      u.mesh.visible = shown && !far;
      if (u.lod) u.lod.visible = shown && far;
    }
  }
}
