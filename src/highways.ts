import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { NIGHT, flatMaterial, instancedDepth, standIn } from './materials';
import { UNIT_BOUNDS, UnitMeshes, colliderDesc, decodeUnit, dequantize, discardHoles, holeTest, unitBounds, unitGeometry, unitWords, COLLISION_WORDS, type Hole, type PackedLayerMeta } from './meshpack';
import type { BufferView } from './binview';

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
  /** Draw units of 1.5 km (scripts/build-map.ts REGION_UNIT). */
  layers: PackedLayerMeta[];
  /** The collision mesh: COLLISION_WORDS Int32 per trimesh collider (src/meshpack.ts). */
  collision: Pick<BufferView, 'offset' | 'length'>;
  signs: RegionSignData[];
  lamps: RegionLampData[];
  blocks: RegionBlockData[];
}

const SIGN_ATLAS_WIDTH = 2048;
const SIGN_SLOT = 96;
const PX_PER_M = SIGN_SLOT / 0.8;
const LAMP_GLOW = 1.9;
/**
 * Lamps are instanced per square of this side (m): each square's own bounding sphere lets the
 * camera's and the shadow map's frustums skip the lamps they cannot see, where one region-wide
 * instance set drew all ~1,250 poles in both passes every frame.
 */
const LAMP_CELL = 2000;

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
  group.matrixAutoUpdate = false; // never moves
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
  group.add(new THREE.Mesh(geo, boardMaterial(texture)));
  if (postPos.length) {
    const postGeo = new THREE.BufferGeometry();
    postGeo.setAttribute('position', new THREE.Float32BufferAttribute(postPos, 3));
    postGeo.setIndex(postIdx);
    postGeo.computeVertexNormals();
    group.add(new THREE.Mesh(postGeo, postMaterial()));
  }
  return group;
}

/** The sign boards' and posts' materials, shared with the stand-ins so both compile the same program. */
const boardMaterial = (texture: THREE.Texture) => new THREE.MeshBasicMaterial({ map: texture, side: THREE.FrontSide });
const postMaterial = () => new THREE.MeshLambertMaterial({ color: '#9aa0a6', side: THREE.DoubleSide });

/**
 * A draw unit's material: vertex colours, flat-shaded unless the layer ships normals, dequantized
 * in the shader; with `test` (holeTest of a joined map's lattice squares) it discards its fragments there.
 */
function layerMaterial(layer: PackedLayerMeta, gradient: THREE.Texture, test: string | null): THREE.Material {
  // three honours flatShading on any lit material; MeshToonMaterial's parameter type omits it.
  const material =
    layer.name === 'glow'
      ? new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide })
      : Object.assign(
          flatMaterial(gradient, {
            side: layer.name === 'roads' || layer.name === 'ground' ? THREE.FrontSide : THREE.DoubleSide,
            polygonOffset: layer.name === 'ground',
            polygonOffsetFactor: layer.name === 'ground' ? -1 : 0,
            polygonOffsetUnits: layer.name === 'ground' ? -2 : 0,
          }),
          { flatShading: !layer.normals },
        );
  material.onBeforeCompile = (shader) => {
    dequantize(shader, layer);
    if (test) discardHoles(shader, test);
  };
  // The holes are baked into the shader source: programs with different holes must not share.
  if (test) material.customProgramCacheKey = () => `region-holes:${test}`;
  return material;
}

/**
 * Stand-ins for every material the region draws with, so their programs compile behind the
 * loading screen instead of stalling the frame the region first shows (PostFX.warm).
 */
export function regionStandIns(meta: Pick<RegionMeta, 'layers'>, gradient: THREE.Texture, holes: readonly Hole[]): THREE.Object3D[] {
  const test = holeTest(holes);
  return [
    ...meta.layers.map((layer) => standIn(layerMaterial(layer, gradient, test), { color: true, normal: layer.normals })),
    standIn(boardMaterial(new THREE.Texture()), { uv: true }),
    standIn(postMaterial(), { normal: true }),
    lampGroup([], gradient).group,
  ];
}

/** Region lamps: instanced cobra heads per LAMP_CELL square, lit at night like the core's street lights. */
function lampGroup(lamps: RegionLampData[], gradient: THREE.Texture): { group: THREE.Group; luminaire: THREE.MeshToonMaterial } {
  const group = new THREE.Group();
  group.name = 'region-lamps';
  group.matrixAutoUpdate = false; // never moves
  const poleGeo = mergeGeometries([
    new THREE.CylinderGeometry(0.11, 0.17, 10.4, 6).translate(0, 5.2, 0),
    new THREE.CylinderGeometry(0.06, 0.06, 2.4, 5).rotateX(Math.PI / 2 - 0.12).translate(0, 10.5, 1.15),
  ]);
  const poleMat = new THREE.MeshToonMaterial({ color: '#7d8580', gradientMap: gradient });
  const headGeo = new THREE.BoxGeometry(0.46, 0.18, 0.95).translate(0, 10.6, 2.35);
  const luminaire = new THREE.MeshToonMaterial({ color: '#7d8580', emissive: new THREE.Color('#ffd9a0'), emissiveIntensity: 0, gradientMap: gradient });
  const cells = new Map<string, RegionLampData[]>();
  for (const l of lamps) {
    const key = `${Math.floor(l.x / LAMP_CELL)},${Math.floor(l.z / LAMP_CELL)}`;
    const cell = cells.get(key);
    if (cell) cell.push(l);
    else cells.set(key, [l]);
  }
  // The stand-in (no lamps) still needs one pair of meshes to compile the programs.
  if (!cells.size) cells.set('', []);
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  const one = new THREE.Vector3(1, 1, 1);
  const at = new THREE.Vector3();
  for (const cell of cells.values()) {
    const poles = new THREE.InstancedMesh(poleGeo, poleMat, Math.max(1, cell.length));
    const heads = new THREE.InstancedMesh(headGeo, luminaire, Math.max(1, cell.length));
    cell.forEach((l, i) => {
      m.compose(at.set(l.x, l.y, l.z), q.setFromAxisAngle(up, l.r), one);
      poles.setMatrixAt(i, m);
      heads.setMatrixAt(i, m);
    });
    poles.count = cell.length;
    heads.count = cell.length;
    poles.castShadow = true;
    poles.customDepthMaterial = instancedDepth(poles);
    poles.matrixAutoUpdate = heads.matrixAutoUpdate = false;
    group.add(poles, heads);
  }
  return { group, luminaire };
}

/** Box colliders created per step (cheap, but there are thousands beside the freeways). */
const BLOCKS_PER_STEP = 256;

/**
 * Add the deferred highway region: trimesh colliders from its collision mesh (road decks,
 * barriers, the ground beside them, the stadiums), a mesh per draw unit, box colliders for far
 * buildings beside the roads, signs and lamps. `steps` does the work a collider or a unit at a
 * time, so the caller spreads it over frames; the colliders come first, since they carry the
 * freeways out of the core. In a joined map, `holes` are the lattice squares (MapMeta.farHoles):
 * the squares draw and collide there, so the region leaves out its collider triangles, units,
 * signs, lamps and blocks inside them and discards its fragments there, to the pixel.
 */
export function createRegion(
  scene: THREE.Scene,
  physics: RAPIER.World,
  gradient: THREE.Texture,
  meta: RegionMeta,
  bin: ArrayBuffer,
  anisotropy: number,
  holes: readonly Hole[] = [],
): { group: THREE.Group; steps: Generator<void>; update(camera: THREE.Vector3): void } {
  const group = new THREE.Group();
  group.name = 'region';
  group.matrixAutoUpdate = false; // never moves
  scene.add(group);
  const units = new UnitMeshes();
  const inHole = (x: number, z: number) => holes.some((h) => x >= h.x0 && x < h.x1 && z >= h.z0 && z < h.z1);
  const test = holeTest(holes);
  const lamps = lampGroup(meta.lamps.filter((l) => !inHole(l.x, l.z)), gradient);
  function* steps(): Generator<void> {
    const staticBody = physics.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    const table = new Int32Array(bin, meta.collision.offset, meta.collision.length);
    for (let c = 0; c < table.length / COLLISION_WORDS; c++) {
      const desc = holes.length ? colliderDesc(bin, 0, table, c, inHole) : colliderDesc(bin, 0, table, c);
      if (!desc) continue;
      const collider = physics.createCollider(desc.setFriction(0.7), staticBody);
      // The physics world holds its own copy of the triangles; the collider's JS-side shape
      // cache would pin these arrays for good.
      collider.clearShapeCache();
      yield;
    }
    for (const layer of meta.layers) {
      const material = layerMaterial(layer, gradient, test);
      const words = unitWords(bin, layer);
      const bounds = unitBounds(bin, layer);
      for (let u = 0; u < bounds.length / UNIT_BOUNDS; u++) {
        const [x0, y0, z0, x1, y1, z1, range] = bounds.subarray(u * UNIT_BOUNDS, (u + 1) * UNIT_BOUNDS);
        if (holes.some((h) => x0 >= h.x0 && x1 <= h.x1 && z0 >= h.z0 && z1 <= h.z1)) continue;
        const unit = decodeUnit(bin, words, u);
        const box = new THREE.Box3(new THREE.Vector3(x0, y0, z0), new THREE.Vector3(x1, y1, z1));
        const mesh = new THREE.Mesh(unitGeometry(unit, box), material);
        mesh.receiveShadow = layer.receiveShadow;
        group.add(mesh);
        units.add(mesh, box, range);
        yield;
      }
    }
    group.add(signGroup(meta.signs.filter((s) => !inHole(s.x, s.z)), anisotropy));
    group.add(lamps.group);
    yield;
    for (let i = 0; i < meta.blocks.length; i++) {
      const block = meta.blocks[i];
      if (inHole(block.x, block.z)) continue;
      const body = physics.createRigidBody(
        RAPIER.RigidBodyDesc.fixed()
          .setTranslation(block.x, (block.y0 + block.y1) / 2, block.z)
          .setRotation(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), block.yaw)),
      );
      physics.createCollider(RAPIER.ColliderDesc.cuboid(block.hz, (block.y1 - block.y0) / 2, block.hx).setFriction(0.8), body);
      if ((i + 1) % BLOCKS_PER_STEP === 0) yield;
    }
  }
  return {
    group,
    steps: steps(),
    update(camera) {
      units.update(camera);
      lamps.luminaire.emissiveIntensity = NIGHT.value * LAMP_GLOW;
    },
  };
}
