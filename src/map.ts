import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { buildingMaterial, flatMaterial } from './materials';
import { buildSigns, type SignData } from './signs';

/** Layout of public/map/map.json, written by scripts/build-map.ts. */
export interface MapMeta {
  origin: { lat: number; lon: number };
  terrain: { cols: number; rows: number; cell: number; x0: number; z0: number };
  buffers: Record<string, { offset: number; length: number; type: 'Float32Array' | 'Uint32Array' | 'Uint16Array' | 'Uint8Array' }>;
  spawn: { x: number; z: number; yaw: number };
  signs: SignData[];
  trees: { x: number; y: number; z: number; s: number; t: number; r: number }[];
  signals: { x: number; y: number; z: number; r: number }[];
  lamps: { x: number; y: number; z: number; r: number }[];
  attribution: string;
}

const CHUNK = 128; // terrain cells per render chunk side
const GROUND_COLORS = [new THREE.Color('#8e8a80'), new THREE.Color('#6f9e5f'), new THREE.Color('#2a5470')]; // urban, park, seabed

export async function loadMap(): Promise<{ meta: MapMeta; bin: ArrayBuffer }> {
  const meta = (await fetch('/map/map.json').then((r) => r.json())) as MapMeta;
  const bin = await fetch('/map/map.bin').then((r) => r.arrayBuffer());
  return { meta, bin };
}

export function buildMap(
  scene: THREE.Scene,
  physics: RAPIER.World,
  gradient: THREE.Texture,
  renderer: THREE.WebGLRenderer,
  { meta, bin }: { meta: MapMeta; bin: ArrayBuffer },
): void {
  const view = <T extends Float32Array | Uint32Array | Uint16Array | Uint8Array>(name: string): T => {
    const b = meta.buffers[name];
    const Ctor = { Float32Array, Uint32Array, Uint16Array, Uint8Array }[b.type];
    return new Ctor(bin, b.offset, b.length) as T;
  };

  buildTerrain(scene, physics, gradient, meta, view<Float32Array>('terrain'), view<Uint8Array>('ground'));

  const buildings = mesh(view('buildings.pos'), view('buildings.idx'), buildingMaterial(gradient), view<Uint8Array>('buildings.col'), view<Uint16Array>('buildings.attr'));
  buildings.castShadow = buildings.receiveShadow = true;
  scene.add(buildings);
  addTrimesh(physics, view('buildings.pos'), view('buildings.idx'));

  const streets = mesh(view('streets.pos'), view('streets.idx'), flatMaterial(gradient, { side: THREE.DoubleSide }), view<Uint8Array>('streets.col'));
  streets.receiveShadow = true;
  scene.add(streets);

  const marks = mesh(view('marks.pos'), view('marks.idx'), flatMaterial(gradient, { side: THREE.DoubleSide }), view<Uint8Array>('marks.col'));
  marks.receiveShadow = true;
  scene.add(marks);

  if (meta.buffers['landmarks.idx']) {
    const landmarks = mesh(view('landmarks.pos'), view('landmarks.idx'), flatMaterial(gradient), view<Uint8Array>('landmarks.col'));
    landmarks.castShadow = landmarks.receiveShadow = true;
    scene.add(landmarks);
    addTrimesh(physics, view('landmarks.pos'), view('landmarks.idx'));
  }

  scene.add(water(gradient));
  scene.add(scenery(meta, gradient));
  scene.add(buildSigns(meta.signs, renderer.capabilities.getMaxAnisotropy()));
}

function mesh(pos: Float32Array, idx: Uint32Array, material: THREE.Material, col?: Uint8Array, attr?: Uint16Array): THREE.Mesh {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  if (col) geo.setAttribute('color', new THREE.BufferAttribute(col, 3, true));
  if (attr) geo.setAttribute('aFacade', new THREE.BufferAttribute(attr, 4));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  geo.computeVertexNormals();
  return new THREE.Mesh(geo, material);
}

function buildTerrain(
  scene: THREE.Scene,
  physics: RAPIER.World,
  gradient: THREE.Texture,
  meta: MapMeta,
  heights: Float32Array,
  ground: Uint8Array,
) {
  const { cols, rows, cell, x0, z0 } = meta.terrain;
  const material = new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: gradient });

  for (let r0 = 0; r0 < rows - 1; r0 += CHUNK) {
    for (let c0 = 0; c0 < cols - 1; c0 += CHUNK) {
      const nr = Math.min(CHUNK, rows - 1 - r0) + 1;
      const nc = Math.min(CHUNK, cols - 1 - c0) + 1;
      const pos = new Float32Array(nr * nc * 3);
      const col = new Float32Array(nr * nc * 3);
      for (let r = 0; r < nr; r++) {
        for (let c = 0; c < nc; c++) {
          const k = (r0 + r) * cols + (c0 + c);
          const v = (r * nc + c) * 3;
          pos[v] = x0 + (c0 + c) * cell;
          pos[v + 1] = heights[k];
          pos[v + 2] = z0 + (r0 + r) * cell;
          GROUND_COLORS[ground[k]].toArray(col, v);
        }
      }
      const idx = new Uint32Array((nr - 1) * (nc - 1) * 6);
      let o = 0;
      for (let r = 0; r < nr - 1; r++) {
        for (let c = 0; c < nc - 1; c++) {
          const a = r * nc + c;
          idx[o++] = a; idx[o++] = a + nc; idx[o++] = a + 1;
          idx[o++] = a + 1; idx[o++] = a + nc; idx[o++] = a + nc + 1;
        }
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
      geo.setIndex(new THREE.BufferAttribute(idx, 1));
      geo.computeVertexNormals();
      const chunk = new THREE.Mesh(geo, material);
      chunk.receiveShadow = true;
      scene.add(chunk);
    }
  }

  // Rapier heightfields are column-major with rows along z and columns along x, centered on the body.
  const hf = new Float32Array(rows * cols);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) hf[c * rows + r] = heights[r * cols + c];
  const body = physics.createRigidBody(
    RAPIER.RigidBodyDesc.fixed().setTranslation(x0 + ((cols - 1) * cell) / 2, 0, z0 + ((rows - 1) * cell) / 2),
  );
  physics.createCollider(
    RAPIER.ColliderDesc.heightfield(rows - 1, cols - 1, hf, { x: (cols - 1) * cell, y: 1, z: (rows - 1) * cell }).setFriction(0.85),
    body,
  );
}

function water(gradient: THREE.Texture) {
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(24000, 24000).rotateX(-Math.PI / 2),
    new THREE.MeshToonMaterial({ color: '#38627a', gradientMap: gradient }),
  );
  mesh.position.y = 0.8; // hides the shallow shelf so the shoreline reads as water to the seawall
  return mesh;
}

/** Trees, signals and lamps: one instanced draw per kind. */
function scenery(meta: MapMeta, gradient: THREE.Texture): THREE.Group {
  const group = new THREE.Group();
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const v = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);

  const trunkGeo = new THREE.CylinderGeometry(0.16, 0.28, 1, 5).translate(0, 0.5, 0);
  const trunks = new THREE.InstancedMesh(trunkGeo, new THREE.MeshLambertMaterial({ color: '#4a3a2c' }), meta.trees.length);
  const blobGeo = new THREE.IcosahedronGeometry(1, 0);
  const canopy = new THREE.InstancedMesh(blobGeo, new THREE.MeshToonMaterial({ gradientMap: gradient }), meta.trees.length * 2);
  const leaf = new THREE.Color();
  let blob = 0;
  meta.trees.forEach((t, i) => {
    const trunkH = (t.t === 1 ? 3.2 : 2.4) * t.s;
    q.setFromAxisAngle(up, t.r);
    m.compose(v.set(t.x, t.y - 0.2, t.z), q, new THREE.Vector3(t.s, trunkH, t.s));
    trunks.setMatrixAt(i, m);
    const hueShift = ((Math.round(t.r * 100) % 7) - 3) * 0.012;
    if (t.t === 1) {
      // Conifer: one tall cone-ish blob.
      leaf.setHSL(0.32 + hueShift, 0.34, 0.22);
      m.compose(v.set(t.x, t.y + trunkH + 1.6 * t.s, t.z), q, new THREE.Vector3(1.7 * t.s, 2.6 * t.s, 1.7 * t.s));
      canopy.setMatrixAt(blob, m);
      canopy.setColorAt(blob++, leaf);
    } else {
      leaf.setHSL(0.27 + hueShift, 0.4, 0.28);
      m.compose(v.set(t.x, t.y + trunkH + 1.1 * t.s, t.z), q, new THREE.Vector3(2.1 * t.s, 1.7 * t.s, 2.1 * t.s));
      canopy.setMatrixAt(blob, m);
      canopy.setColorAt(blob++, leaf);
      leaf.setHSL(0.26 + hueShift, 0.36, 0.24);
      m.compose(v.set(t.x + 0.5 * t.s, t.y + trunkH + 2.2 * t.s, t.z - 0.4 * t.s), q, new THREE.Vector3(1.4 * t.s, 1.2 * t.s, 1.4 * t.s));
      canopy.setMatrixAt(blob, m);
      canopy.setColorAt(blob++, leaf);
    }
  });
  canopy.count = blob;
  trunks.castShadow = canopy.castShadow = true;
  trunks.receiveShadow = canopy.receiveShadow = true;
  group.add(trunks, canopy);

  // Traffic signals: pole, mast arm, head.
  const poleGeo = new THREE.CylinderGeometry(0.09, 0.11, 5.2, 6).translate(0, 2.6, 0);
  const armGeo = new THREE.CylinderGeometry(0.07, 0.07, 4.2, 5).rotateZ(Math.PI / 2).translate(2.1, 5.05, 0);
  const headGeo = new THREE.BoxGeometry(0.34, 1.0, 0.3).translate(3.7, 4.45, 0);
  const poleMat = new THREE.MeshLambertMaterial({ color: '#4e5a52' });
  const headMat = new THREE.MeshLambertMaterial({ color: '#2b3630' });
  const poles = new THREE.InstancedMesh(poleGeo, poleMat, meta.signals.length);
  const arms = new THREE.InstancedMesh(armGeo, poleMat, meta.signals.length);
  const heads = new THREE.InstancedMesh(headGeo, headMat, meta.signals.length);
  meta.signals.forEach((s, i) => {
    q.setFromAxisAngle(up, s.r);
    m.compose(v.set(s.x, s.y, s.z), q, new THREE.Vector3(1, 1, 1));
    poles.setMatrixAt(i, m);
    arms.setMatrixAt(i, m);
    heads.setMatrixAt(i, m);
  });
  [poles, arms, heads].forEach((p) => (p.castShadow = true));
  group.add(poles, arms, heads);

  // Street lamps.
  const lampGeo = new THREE.CylinderGeometry(0.08, 0.11, 7.4, 6).translate(0, 3.7, 0);
  const lampHead = new THREE.BoxGeometry(0.5, 0.18, 0.9).translate(0, 7.4, 0.35);
  const lampPoles = new THREE.InstancedMesh(lampGeo, poleMat, meta.lamps.length);
  const lampHeads = new THREE.InstancedMesh(lampHead, new THREE.MeshLambertMaterial({ color: '#8f958f' }), meta.lamps.length);
  meta.lamps.forEach((s, i) => {
    q.setFromAxisAngle(up, s.r);
    m.compose(v.set(s.x, s.y, s.z), q, new THREE.Vector3(1, 1, 1));
    lampPoles.setMatrixAt(i, m);
    lampHeads.setMatrixAt(i, m);
  });
  lampPoles.castShadow = true;
  group.add(lampPoles, lampHeads);

  return group;
}

function addTrimesh(physics: RAPIER.World, pos: Float32Array, idx: Uint32Array) {
  if (idx.length === 0) return;
  const body = physics.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  physics.createCollider(RAPIER.ColliderDesc.trimesh(pos, idx).setFriction(0.5), body);
}
