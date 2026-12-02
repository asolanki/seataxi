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
  /** UNIT_WORDS Uint32 per unit: vertex count, index count, then byte offset and length of its position, colour, normal and index streams. */
  units: Section;
  /** UNIT_BOUNDS Float32 per unit: bounds min xyz, max xyz, draw distance (m). */
  bounds: Section;
  /** COLLIDER_WORDS Uint32 per trimesh collider: unit, first index, index count, first vertex, vertex count. */
  colliders: Section;
}

/** A table inside the binary: byte offset and element count (its type is fixed by the field). */
type Section = Pick<BufferView, 'offset' | 'length'>;

export const UNIT_WORDS = 10;
export const UNIT_BOUNDS = 7;
export const COLLIDER_WORDS = 5;
/** Bytes per vertex in each stream: Int16 xyz + pad, Uint8 rgb + pad, Int8 xyz + pad. */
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
}

/** Resolves once the decoder's WebAssembly module is compiled; decodeUnit needs it. */
export const meshDecoderReady: Promise<void> = MeshoptDecoder.ready;

export const unitWords = (bin: ArrayBuffer, layer: PackedLayerMeta) => new Uint32Array(bin, layer.units.offset, layer.units.length);
export const unitBounds = (bin: ArrayBuffer, layer: PackedLayerMeta) => new Float32Array(bin, layer.bounds.offset, layer.bounds.length);
export const colliderWords = (bin: ArrayBuffer, layer: PackedLayerMeta) => new Uint32Array(bin, layer.colliders.offset, layer.colliders.length);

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
  const idx = vertices <= 65536 ? new Uint16Array(indices) : new Uint32Array(indices);
  MeshoptDecoder.decodeIndexBuffer(new Uint8Array(idx.buffer), indices, idx.BYTES_PER_ELEMENT, stream(3));
  return { vertices, pos, col, nrm, idx };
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
function releaseOnUpload(buffer: THREE.InterleavedBuffer | THREE.BufferAttribute) {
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
  geo.setAttribute('position', lanes(unit.pos, false));
  geo.setAttribute('color', lanes(unit.col, true));
  if (unit.nrm) geo.setAttribute('normal', lanes(unit.nrm, true));
  const index = new THREE.BufferAttribute(unit.idx, 1);
  releaseOnUpload(index);
  geo.setIndex(index);
  geo.boundingBox = box;
  geo.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
  return geo;
}

/** The world-space vertices and triangles of one collider entry, for a Rapier trimesh. */
export function colliderTriangles(unit: PackedUnit, layer: PackedLayerMeta, words: Uint32Array, c: number): { vertices: Float32Array; indices: Uint32Array } {
  const at = c * COLLIDER_WORDS;
  const start = words[at + 1];
  const count = words[at + 2];
  const first = words[at + 3];
  const n = words[at + 4];
  const [sx, sy, sz] = layer.scale;
  const [mx, my, mz] = layer.min;
  const vertices = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const q = (first + i) * 4;
    vertices[i * 3] = (unit.pos[q] + 32768) * sx + mx;
    vertices[i * 3 + 1] = (unit.pos[q + 1] + 32768) * sy + my;
    vertices[i * 3 + 2] = (unit.pos[q + 2] + 32768) * sz + mz;
  }
  const indices = new Uint32Array(count);
  for (let i = 0; i < count; i++) indices[i] = unit.idx[start + i] - first;
  return { vertices, indices };
}

/**
 * The draw units of the deferred layers: distance-culled per unit, and primed on arrival. A new
 * unit spends one frame visible with culling off and an empty draw range, so its buffers upload
 * (and its arrays are released) right away rather than in whichever frame first turns it on screen.
 */
export class UnitMeshes {
  readonly units: { mesh: THREE.Mesh; box: THREE.Box3; range: number; limit: number; state: 'new' | 'priming' | 'live' }[] = [];

  /** `limit` is the draw distance in force, `range` the one the build gave (a tier may shorten it). */
  add(mesh: THREE.Mesh, box: THREE.Box3, range: number, limit = range) {
    mesh.matrixAutoUpdate = false;
    mesh.frustumCulled = false;
    mesh.geometry.drawRange.count = 0;
    mesh.visible = false;
    this.units.push({ mesh, box, range, limit, state: 'new' });
  }

  update(camera: THREE.Vector3) {
    for (const u of this.units) {
      if (u.state === 'new') {
        // This frame uploads the unit and draws nothing.
        u.state = 'priming';
        u.mesh.visible = true;
        continue;
      }
      if (u.state === 'priming') {
        u.state = 'live';
        u.mesh.geometry.drawRange.count = Infinity;
        u.mesh.frustumCulled = true;
      }
      u.mesh.visible = u.box.distanceToPoint(camera) < u.limit;
    }
  }
}
