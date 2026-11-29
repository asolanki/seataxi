import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { NIGHT, flatMaterial } from './materials';

/** One packed region layer, as build-map.ts writes it into map.json / region.bin. */
export interface RegionBufferView {
  offset: number;
  length: number;
  type: 'Int16Array' | 'Uint16Array' | 'Uint8Array' | 'Uint32Array' | 'Float32Array';
}

export interface RegionLayerMeta {
  name: string;
  pos: RegionBufferView;
  col: RegionBufferView;
  idx: RegionBufferView;
  /** Per tile: index start, index count, bounds min xyz, bounds max xyz, draw distance. */
  tiles: RegionBufferView;
  min: [number, number, number];
  scale: [number, number, number];
  range: number;
  receiveShadow: boolean;
  /** Tile indices that get a trimesh collider. */
  collideTiles: number[];
}

export interface RegionSignData {
  x: number;
  y: number;
  z: number;
  yaw: number;
  lines: string[];
  kind: 'overhead' | 'closed';
}

export interface RegionLampData { x: number; y: number; z: number; r: number }

export interface RegionBlockData {
  x: number;
  z: number;
  y0: number;
  y1: number;
  hx: number;
  hz: number;
  yaw: number;
}

export interface RegionMeta {
  layers: RegionLayerMeta[];
  signs: RegionSignData[];
  lamps: RegionLampData[];
  blocks: RegionBlockData[];
}

const TILE_STRIDE = 9;
const SIGN_ATLAS_WIDTH = 2048;
const SIGN_SLOT = 96;
const PX_PER_M = SIGN_SLOT / 0.8;
const LAMP_GLOW = 1.9;

interface Slot { u0: number; u1: number; v0: number; v1: number; width: number }

/** One slot per unique line, green for exit signs and white for ROAD CLOSED. */
function drawSignAtlas(signs: RegionSignData[]): { canvas: HTMLCanvasElement; slots: Map<string, Slot> } {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d')!;
  const font = `bold ${Math.round(SIGN_SLOT * 0.44)}px "Arial Narrow", "Helvetica Neue", Arial, sans-serif`;
  ctx.font = font;
  const entries = new Map<string, { text: string; closed: boolean }>();
  for (const sign of signs) {
    for (const line of sign.lines) entries.set(`${sign.kind}:${line}`, { text: line, closed: sign.kind === 'closed' });
  }
  const all = [...entries.values()];
  const pad = SIGN_SLOT * 0.3;
  const widths = all.map((e) => Math.ceil(ctx.measureText(e.text.toUpperCase()).width + pad * 2));
  const placed: { x: number; y: number; w: number }[] = [];
  let x = 0;
  let y = 0;
  for (const w of widths) {
    if (x + w > SIGN_ATLAS_WIDTH) { x = 0; y += SIGN_SLOT; }
    placed.push({ x, y, w });
    x += w;
  }
  canvas.width = SIGN_ATLAS_WIDTH;
  canvas.height = THREE.MathUtils.ceilPowerOfTwo(Math.max(SIGN_SLOT, y + SIGN_SLOT));
  ctx.font = font;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  const slots = new Map<string, Slot>();
  all.forEach((entry, i) => {
    const p = placed[i];
    ctx.fillStyle = entry.closed ? '#f4f1e8' : '#0f6b45';
    ctx.fillRect(p.x, p.y, p.w, SIGN_SLOT);
    ctx.strokeStyle = entry.closed ? '#8f1d1d' : '#ffffff';
    ctx.lineWidth = 4;
    ctx.strokeRect(p.x + 4, p.y + 4, p.w - 8, SIGN_SLOT - 8);
    ctx.fillStyle = entry.closed ? '#8f1d1d' : '#ffffff';
    ctx.fillText(entry.text.toUpperCase(), p.x + p.w / 2, p.y + SIGN_SLOT / 2 + 3);
    slots.set(`${entry.closed ? 'closed' : 'overhead'}:${entry.text}`, {
      u0: p.x / canvas.width,
      u1: (p.x + p.w) / canvas.width,
      v0: 1 - (p.y + SIGN_SLOT) / canvas.height,
      v1: 1 - p.y / canvas.height,
      width: p.w / PX_PER_M,
    });
  });
  return { canvas, slots };
}

function signGroup(signs: RegionSignData[], anisotropy: number): THREE.Group {
  const group = new THREE.Group();
  group.name = 'region-signs';
  if (!signs.length) return group;
  const { canvas, slots } = drawSignAtlas(signs);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = anisotropy;
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  const postPos: number[] = [];
  const postIdx: number[] = [];
  const WIDTH = 5.6;
  const LINE_H = 0.82;
  for (const sign of signs) {
    const [dx, dz] = [Math.sin(sign.yaw), Math.cos(sign.yaw)];
    const [wx, wz] = [dz, -dx];
    const closed = sign.kind === 'closed';
    const boardWidth = closed ? 2.6 : WIDTH;
    const totalH = closed ? 0.62 : sign.lines.length * LINE_H + 0.3;
    sign.lines.forEach((line, i) => {
      const slot = slots.get(`${sign.kind}:${line}`)!;
      const y = closed ? sign.y : sign.y + totalH / 2 - 0.15 - (i + 0.5) * LINE_H;
      const half = closed ? boardWidth / 2 : WIDTH / 2;
      const h = closed ? totalH / 2 : LINE_H / 2;
      // Single-sided faces offset to either side: the text reads left-to-right from both.
      for (const side of [1, -1] as const) {
        const ox = sign.x + dx * 0.03 * side;
        const oz = sign.z + dz * 0.03 * side;
        const base = pos.length / 3;
        const leftX = ox + wx * half * side;
        const leftZ = oz + wz * half * side;
        const rightX = ox - wx * half * side;
        const rightZ = oz - wz * half * side;
        pos.push(leftX, y - h, leftZ, rightX, y - h, rightZ, rightX, y + h, rightZ, leftX, y + h, leftZ);
        uv.push(slot.u0, slot.v0, slot.u1, slot.v0, slot.u1, slot.v1, slot.u0, slot.v1);
        idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }
    });
    if (!closed) {
      // Two steel posts standing on the shoulder under the board's ends.
      for (const side of [1, -1] as const) {
        const px = sign.x + wx * (boardWidth / 2 - 0.25) * side;
        const pz = sign.z + wz * (boardWidth / 2 - 0.25) * side;
        const top = sign.y + totalH / 2 + 0.4;
        const bottom = sign.y - 6.4;
        const r = 0.11;
        const corners: [number, number][] = [[-r, -r], [r, -r], [r, r], [-r, r]];
        const base = postPos.length / 3;
        for (const [ax, az] of corners) {
          postPos.push(px + ax, bottom, pz + az, px + ax, top, pz + az);
        }
        for (let k = 0; k < 4; k++) {
          const a = base + k * 2;
          const b = base + ((k + 1) % 4) * 2;
          postIdx.push(a, b, b + 1, a, b + 1, a + 1);
        }
      }
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  // FrontSide only: a DoubleSide board shows the back of the far face through the near one,
  // which reads as mirrored text from every approach.
  group.add(new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ map: texture, side: THREE.FrontSide })));
  if (postPos.length) {
    const postGeo = new THREE.BufferGeometry();
    postGeo.setAttribute('position', new THREE.Float32BufferAttribute(postPos, 3));
    postGeo.setIndex(postIdx);
    postGeo.computeVertexNormals();
    group.add(new THREE.Mesh(postGeo, new THREE.MeshLambertMaterial({ color: '#9aa0a6', side: THREE.DoubleSide })));
  }
  return group;
}

/** Region lamps: instanced cobra heads, lit at night like the core's street lights. */
function lampGroup(lamps: RegionLampData[], gradient: THREE.Texture): { group: THREE.Group; luminaire: THREE.MeshToonMaterial } {
  const group = new THREE.Group();
  group.name = 'region-lamps';
  const poleGeo = mergeGeometries([
    new THREE.CylinderGeometry(0.11, 0.17, 10.4, 6).translate(0, 5.2, 0),
    new THREE.CylinderGeometry(0.06, 0.06, 2.4, 5).rotateX(Math.PI / 2 - 0.12).translate(0, 10.5, 1.15),
  ]);
  const poleMat = new THREE.MeshToonMaterial({ color: '#7d8580', gradientMap: gradient });
  const headGeo = new THREE.BoxGeometry(0.46, 0.18, 0.95).translate(0, 10.6, 2.35);
  const luminaire = new THREE.MeshToonMaterial({ color: '#7d8580', emissive: new THREE.Color('#ffd9a0'), emissiveIntensity: 0, gradientMap: gradient });
  const poles = new THREE.InstancedMesh(poleGeo, poleMat, Math.max(1, lamps.length));
  const heads = new THREE.InstancedMesh(headGeo, luminaire, Math.max(1, lamps.length));
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  const one = new THREE.Vector3(1, 1, 1);
  lamps.forEach((l, i) => {
    m.compose(new THREE.Vector3(l.x, l.y, l.z), q.setFromAxisAngle(up, l.r), one);
    poles.setMatrixAt(i, m);
    heads.setMatrixAt(i, m);
  });
  poles.count = lamps.length;
  heads.count = lamps.length;
  poles.castShadow = true;
  group.add(poles, heads);
  return { group, luminaire };
}

/**
 * Region tiles are 300 m, so a freeway view crosses dozens of them per layer. Index ranges into
 * the same layer buffers are merged into chunks of this size (m) before they reach the GPU: the
 * whole region costs a handful of draws instead of 1,400, and the chunk bounds still frustum
 * cull and obey each layer's draw range.
 */
const REGION_CHUNK = 1500;

/** Concatenated index ranges of one merged region chunk. */
interface RegionChunk {
  box: THREE.Box3;
  range: number;
  /** [start, count] pairs into the layer's index buffer. */
  parts: number[];
}

/**
 * The vertices and triangles one region tile's collider needs. A trimesh collider keeps its own
 * copy of the vertex array it is built from, so building every tile from the layer's whole
 * buffer (hundreds of thousands of vertices) held that buffer once per tile in the physics
 * world: gigabytes of vertex copies for the freeway region. `remap` is a scratch table, -1 where
 * a vertex is unused, left all -1 again on return.
 */
function tileTrimesh(pos: Float32Array, tris: Uint32Array, remap: Int32Array): { vertices: Float32Array; indices: Uint32Array } {
  const indices = new Uint32Array(tris.length);
  const used: number[] = [];
  for (let i = 0; i < tris.length; i++) {
    const v = tris[i];
    if (remap[v] < 0) {
      remap[v] = used.length;
      used.push(v);
    }
    indices[i] = remap[v];
  }
  const vertices = new Float32Array(used.length * 3);
  for (let n = 0; n < used.length; n++) {
    const v = used[n];
    vertices[n * 3] = pos[v * 3];
    vertices[n * 3 + 1] = pos[v * 3 + 1];
    vertices[n * 3 + 2] = pos[v * 3 + 2];
    remap[v] = -1;
  }
  return { vertices, indices };
}

/**
 * Add the deferred highway region: one mesh per merged tile chunk, trimesh colliders on road decks
 * and barriers, simple box colliders for far buildings beside the roads, signs and lamps.
 */
export function createRegion(
  scene: THREE.Scene,
  physics: RAPIER.World,
  gradient: THREE.Texture,
  meta: RegionMeta,
  bin: ArrayBuffer,
  anisotropy: number,
): { group: THREE.Group; update(camera: THREE.Vector3): void } {
  const group = new THREE.Group();
  group.name = 'region';
  scene.add(group);
  const staticBody = physics.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  const tiles: { mesh: THREE.Mesh; box: THREE.Box3; range: number }[] = [];
  const view = <T extends Int16Array | Uint8Array | Uint32Array | Float32Array>(v: RegionBufferView): T => {
    switch (v.type) {
      case 'Int16Array': return new Int16Array(bin, v.offset, v.length) as T;
      case 'Uint32Array': return new Uint32Array(bin, v.offset, v.length) as T;
      case 'Float32Array': return new Float32Array(bin, v.offset, v.length) as T;
      default: return new Uint8Array(bin, v.offset, v.length) as T;
    }
  };
  for (const layer of meta.layers) {
    const q = view<Int16Array>(layer.pos);
    const pos = new Float32Array(q.length);
    const [mx, my, mz] = layer.min;
    const [sx, sy, sz] = layer.scale;
    for (let i = 0; i < q.length; i += 3) {
      pos[i] = (q[i] + 32768) * sx + mx;
      pos[i + 1] = (q[i + 1] + 32768) * sy + my;
      pos[i + 2] = (q[i + 2] + 32768) * sz + mz;
    }
    const col = view<Uint8Array>(layer.col);
    const idx = view<Uint32Array>(layer.idx);
    const tileTable = view<Float32Array>(layer.tiles);
    const position = new THREE.BufferAttribute(pos, 3);
    const color = new THREE.BufferAttribute(col, 3, true);
    const whole = new THREE.BufferGeometry();
    whole.setAttribute('position', position);
    whole.setIndex(new THREE.BufferAttribute(idx, 1));
    whole.computeVertexNormals();
    const normal = whole.getAttribute('normal');
    const material =
      layer.name === 'glow'
        ? new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide })
        : flatMaterial(gradient, {
            side: layer.name === 'roads' || layer.name === 'ground' ? THREE.FrontSide : THREE.DoubleSide,
            polygonOffset: layer.name === 'ground',
            polygonOffsetFactor: layer.name === 'ground' ? -1 : 0,
            polygonOffsetUnits: layer.name === 'ground' ? -2 : 0,
          });
    const collides = new Set(layer.collideTiles);
    const remap = new Int32Array(pos.length / 3).fill(-1);
    const chunks = new Map<string, RegionChunk>();
    let tileIndex = 0;
    for (let t = 0; t < tileTable.length; t += TILE_STRIDE) {
      const [start, count, x0, y0, z0, x1, y1, z1, range] = tileTable.subarray(t, t + TILE_STRIDE);
      const key = `${Math.floor((x0 + x1) / 2 / REGION_CHUNK)},${Math.floor((z0 + z1) / 2 / REGION_CHUNK)}`;
      const box = new THREE.Box3(new THREE.Vector3(x0, y0, z0), new THREE.Vector3(x1, y1, z1));
      const chunk = chunks.get(key);
      if (chunk) {
        chunk.parts.push(start, count);
        chunk.box.union(box);
        // A chunk may not outlive its shortest-ranged tile, or far ground would pop against its
        // neighbours' draw distance.
        chunk.range = Math.min(chunk.range, range);
      } else {
        chunks.set(key, { box, range, parts: [start, count] });
      }
      if (collides.has(tileIndex)) {
        const tile = tileTrimesh(pos, idx.subarray(start, start + count), remap);
        physics.createCollider(
          RAPIER.ColliderDesc.trimesh(tile.vertices, tile.indices, RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES).setFriction(0.7),
          staticBody,
        );
      }
      tileIndex++;
    }
    for (const chunk of chunks.values()) {
      let total = 0;
      for (let i = 1; i < chunk.parts.length; i += 2) total += chunk.parts[i];
      const merged = new Uint32Array(total);
      let at = 0;
      for (let i = 0; i < chunk.parts.length; i += 2) {
        merged.set(idx.subarray(chunk.parts[i], chunk.parts[i] + chunk.parts[i + 1]), at);
        at += chunk.parts[i + 1];
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', position);
      geo.setAttribute('normal', normal);
      geo.setAttribute('color', color);
      geo.setIndex(new THREE.BufferAttribute(merged, 1));
      geo.boundingBox = chunk.box;
      geo.boundingSphere = chunk.box.getBoundingSphere(new THREE.Sphere());
      const mesh = new THREE.Mesh(geo, material);
      mesh.receiveShadow = layer.receiveShadow;
      mesh.matrixAutoUpdate = false;
      group.add(mesh);
      tiles.push({ mesh, box: chunk.box, range: chunk.range });
    }
  }
  group.add(signGroup(meta.signs, anisotropy));
  const lamps = lampGroup(meta.lamps, gradient);
  group.add(lamps.group);
  for (const block of meta.blocks) {
    const body = physics.createRigidBody(
      RAPIER.RigidBodyDesc.fixed()
        .setTranslation(block.x, (block.y0 + block.y1) / 2, block.z)
        .setRotation(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), block.yaw)),
    );
    physics.createCollider(RAPIER.ColliderDesc.cuboid(block.hz, (block.y1 - block.y0) / 2, block.hx).setFriction(0.8), body);
  }
  return {
    group,
    update(camera) {
      for (const t of tiles) t.mesh.visible = t.box.distanceToPoint(camera) < t.range;
      lamps.luminaire.emissiveIntensity = NIGHT.value * LAMP_GLOW;
    },
  };
}
