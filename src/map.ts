import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { buildingMaterial, flatMaterial, terrainMaterial } from './materials';
import { buildSigns, type SignData } from './signs';
import type { Neighborhood, StreetNetwork } from './streets';
import { createWater, type Water } from './water';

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
  trolleyPoles: { x: number; y: number; z: number; r: number }[];
  hydrants: { x: number; y: number; z: number; r: number }[];
  bins: { x: number; y: number; z: number; r: number }[];
  utilityPoles: { x: number; y: number; z: number; r: number }[];
  streets: StreetNetwork;
  neighborhoods: Neighborhood[];
  attribution: string;
}

export interface MapRuntime {
  water: Water;
  /** Terrain-grid rasters, shared with the minimap. */
  heights: Float32Array;
  ground: Uint8Array;
  footprints: Uint8Array;
}

const CHUNK = 128; // terrain cells per render chunk side
const GROUND_COLORS = [new THREE.Color('#8f8b82'), new THREE.Color('#6a9a58'), new THREE.Color('#5f6f62')]; // urban, green, seabed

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
  sunDir: THREE.Vector3,
  horizon: THREE.Color,
): MapRuntime {
  const view = <T extends Float32Array | Uint32Array | Uint16Array | Uint8Array>(name: string): T => {
    const b = meta.buffers[name];
    const Ctor = { Float32Array, Uint32Array, Uint16Array, Uint8Array }[b.type];
    return new Ctor(bin, b.offset, b.length) as T;
  };

  const { cols, rows, cell, x0, z0 } = meta.terrain;
  const field = new THREE.DataTexture(view<Uint8Array>('streetField'), cols, rows, THREE.RGBAFormat);
  field.magFilter = field.minFilter = THREE.LinearFilter;
  field.needsUpdate = true;
  const kind = new THREE.DataTexture(view<Uint8Array>('streetKind'), cols, rows, THREE.RGBAFormat);
  kind.magFilter = kind.minFilter = THREE.LinearFilter;
  kind.needsUpdate = true;
  const ground = terrainMaterial(gradient, { field, kind, grid: new THREE.Vector4(x0, z0, cell, 0), size: new THREE.Vector2(cols, rows) });
  buildTerrain(scene, physics, ground, meta, view<Float32Array>('terrain'), view<Uint8Array>('ground'));

  const buildings = mesh(view('buildings.pos'), view('buildings.idx'), buildingMaterial(gradient), view<Uint8Array>('buildings.col'), view<Uint16Array>('buildings.attr'));
  buildings.castShadow = buildings.receiveShadow = true;
  scene.add(buildings);
  addTrimesh(physics, view('buildings.pos'), view('buildings.idx'));

  const marks = mesh(view('marks.pos'), view('marks.idx'), flatMaterial(gradient, { side: THREE.DoubleSide }), view<Uint8Array>('marks.col'));
  marks.receiveShadow = true;
  scene.add(marks);

  if (meta.buffers['decks.idx']) {
    const decks = mesh(view('decks.pos'), view('decks.idx'), flatMaterial(gradient, { side: THREE.DoubleSide }), view<Uint8Array>('decks.col'));
    decks.castShadow = decks.receiveShadow = true;
    scene.add(decks);
    addTrimesh(physics, view('decks.pos'), view('decks.idx'));
  }

  if (meta.buffers['landmarks.idx']) {
    const landmarks = mesh(view('landmarks.pos'), view('landmarks.idx'), flatMaterial(gradient), view<Uint8Array>('landmarks.col'));
    landmarks.castShadow = landmarks.receiveShadow = true;
    scene.add(landmarks);
    addTrimesh(physics, view('landmarks.pos'), view('landmarks.idx'));
  }

  const water = createWater(view<Float32Array>('terrain'), meta.terrain, sunDir, horizon);
  scene.add(water.mesh);
  scene.add(scenery(meta, gradient));
  scene.add(trolleyWires(meta, view<Float32Array>('wires')));
  scene.add(buildSigns(meta.signs, renderer.capabilities.getMaxAnisotropy()));
  return { water, heights: view<Float32Array>('terrain'), ground: view<Uint8Array>('ground'), footprints: view<Uint8Array>('footprints') };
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
  material: THREE.Material,
  meta: MapMeta,
  heights: Float32Array,
  ground: Uint8Array,
) {
  const { cols, rows, cell, x0, z0 } = meta.terrain;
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
    // FIX_INTERNAL_EDGES: no ghost contacts on triangle seams when the chassis scrapes the road.
    RAPIER.ColliderDesc.heightfield(rows - 1, cols - 1, hf, { x: (cols - 1) * cell, y: 1, z: (rows - 1) * cell }, RAPIER.HeightFieldFlags.FIX_INTERNAL_EDGES).setFriction(0.85),
    body,
  );
}

/** Trees, signals and lamps: one instanced draw per kind. */
function scenery(meta: MapMeta, gradient: THREE.Texture): THREE.Group {
  const group = new THREE.Group();
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const v = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);

  // Two canopy silhouettes: a stacked-cone Douglas fir and a lumpy broadleaf cluster.
  const fir = mergeGeometries([
    new THREE.ConeGeometry(1.0, 1.35, 7).translate(0, 0.65, 0),
    new THREE.ConeGeometry(0.78, 1.15, 7).translate(0, 1.25, 0),
    new THREE.ConeGeometry(0.52, 1.0, 7).translate(0, 1.85, 0),
  ]);
  // Lumps get sphere normals (not facet normals) so the toon ramp paints soft, readable bands.
  const lump = (r: number, x: number, y: number, z: number) => {
    const g = new THREE.IcosahedronGeometry(r, 1);
    const p = g.attributes.position as THREE.BufferAttribute;
    const n = g.attributes.normal as THREE.BufferAttribute;
    for (let i = 0; i < p.count; i++) {
      const v3 = new THREE.Vector3().fromBufferAttribute(p, i).normalize();
      n.setXYZ(i, v3.x, v3.y, v3.z);
    }
    return g.translate(x, y, z);
  };
  const broadleaf = mergeGeometries([
    lump(0.62, 0, 0.55, 0),
    lump(0.48, 0.42, 0.42, 0.18),
    lump(0.46, -0.38, 0.45, -0.2),
    lump(0.42, 0.05, 0.95, -0.1),
  ]);
  const firs = meta.trees.filter((t) => t.t === 1);
  const leafy = meta.trees.filter((t) => t.t !== 1);
  const toon = new THREE.MeshToonMaterial({ gradientMap: gradient });
  const trunks = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.14, 0.24, 1, 5).translate(0, 0.5, 0), new THREE.MeshLambertMaterial({ color: '#4a3a2c' }), meta.trees.length);
  const firMesh = new THREE.InstancedMesh(fir, toon, firs.length);
  const leafMesh = new THREE.InstancedMesh(broadleaf, toon, leafy.length);
  const color = new THREE.Color();
  // November in Seattle: evergreens stay dark, a share of the street maples have turned.
  const AUTUMN = ['#c98a2e', '#d6a23a', '#b5532f'].map((c) => new THREE.Color(c));
  let k = 0;
  firs.forEach((t, i) => {
    const h = 7 + t.s * 7;
    q.setFromAxisAngle(up, t.r);
    m.compose(v.set(t.x, t.y - 0.2, t.z), q, new THREE.Vector3(0.9, 1.6 * t.s, 0.9));
    trunks.setMatrixAt(k++, m);
    m.compose(v.set(t.x, t.y + 1.2, t.z), q, new THREE.Vector3(1.9 * t.s, h / 2.4, 1.9 * t.s));
    firMesh.setMatrixAt(i, m);
    firMesh.setColorAt(i, color.setHSL(0.36 + (t.r % 0.3) * 0.1, 0.32, 0.17 + (t.s - 0.75) * 0.06));
  });
  leafy.forEach((t, i) => {
    q.setFromAxisAngle(up, t.r);
    const trunkH = 2.2 * t.s;
    m.compose(v.set(t.x, t.y - 0.2, t.z), q, new THREE.Vector3(t.s, trunkH, t.s));
    trunks.setMatrixAt(k++, m);
    const crown = 3.6 * t.s;
    m.compose(v.set(t.x, t.y + trunkH - 0.4, t.z), q, new THREE.Vector3(crown, crown * 0.95, crown));
    leafMesh.setMatrixAt(i, m);
    const pick = (t.r * 1000) % 1;
    if (pick < 0.16) leafMesh.setColorAt(i, AUTUMN[Math.floor(pick * 18.75) % AUTUMN.length]);
    else leafMesh.setColorAt(i, color.setHSL(0.24 + pick * 0.05, 0.42, 0.27 + (t.s - 0.75) * 0.08));
  });
  for (const mesh of [trunks, firMesh, leafMesh]) mesh.castShadow = mesh.receiveShadow = true;
  group.add(trunks, firMesh, leafMesh);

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

  // Instanced street furniture: one draw per kind.
  const place = (geo: THREE.BufferGeometry, material: THREE.Material, posts: { x: number; y: number; z: number; r: number }[], shadow = true) => {
    const inst = new THREE.InstancedMesh(geo, material, posts.length);
    posts.forEach((p, i) => {
      q.setFromAxisAngle(up, p.r);
      inst.setMatrixAt(i, m.compose(v.set(p.x, p.y, p.z), q, new THREE.Vector3(1, 1, 1)));
    });
    inst.castShadow = shadow;
    group.add(inst);
  };
  const steel = new THREE.MeshToonMaterial({ color: '#7d8580', gradientMap: gradient });
  // Cobra-head street light: tall pole, arm out over the road (+z), flat luminaire.
  place(
    mergeGeometries([
      new THREE.CylinderGeometry(0.09, 0.14, 8.6, 6).translate(0, 4.3, 0),
      new THREE.CylinderGeometry(0.05, 0.05, 2.0, 5).rotateX(Math.PI / 2 - 0.12).translate(0, 8.75, 0.95),
      new THREE.BoxGeometry(0.42, 0.16, 0.85).translate(0, 8.82, 2.05),
    ]),
    steel,
    meta.lamps,
  );
  // Seattle hydrants are yellow; city trash cans are dark green.
  place(
    mergeGeometries([
      new THREE.CylinderGeometry(0.16, 0.19, 0.62, 8).translate(0, 0.31, 0),
      new THREE.SphereGeometry(0.17, 8, 4, 0, Math.PI * 2, 0, Math.PI / 2).translate(0, 0.62, 0),
      new THREE.CylinderGeometry(0.06, 0.06, 0.46, 6).rotateZ(Math.PI / 2).translate(0, 0.42, 0),
    ]),
    new THREE.MeshToonMaterial({ color: '#e0b632', gradientMap: gradient }),
    meta.hydrants,
    false,
  );
  place(
    mergeGeometries([
      new THREE.CylinderGeometry(0.32, 0.29, 0.95, 10).translate(0, 0.475, 0),
      new THREE.CylinderGeometry(0.34, 0.34, 0.08, 10).translate(0, 0.99, 0),
    ]),
    new THREE.MeshToonMaterial({ color: '#2f4a3a', gradientMap: gradient }),
    meta.bins,
    false,
  );
  // Wooden utility poles with a crossarm (lines are in the wire buffer).
  place(
    mergeGeometries([
      new THREE.CylinderGeometry(0.12, 0.17, 10.2, 7).translate(0, 5.1, 0),
      new THREE.BoxGeometry(2.1, 0.12, 0.12).rotateY(Math.PI / 2).translate(0, 9.2, 0),
      new THREE.BoxGeometry(0.5, 0.9, 0.5).translate(0, 7.9, 0.28),
    ]),
    new THREE.MeshToonMaterial({ color: '#6b5440', gradientMap: gradient }),
    meta.utilityPoles,
  );

  return group;
}

/** Overhead trolleybus wires and their poles. */
function trolleyWires(meta: MapMeta, segs: Float32Array): THREE.Group {
  const group = new THREE.Group();
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(segs, 3));
  group.add(new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: '#2a2e30' })));
  const poleGeo = new THREE.CylinderGeometry(0.11, 0.15, 7.2, 6).translate(0, 3.6, 0);
  const poles = new THREE.InstancedMesh(poleGeo, new THREE.MeshLambertMaterial({ color: '#5a5f58' }), meta.trolleyPoles.length);
  const m = new THREE.Matrix4();
  meta.trolleyPoles.forEach((p, i) => poles.setMatrixAt(i, m.makeTranslation(p.x, p.y, p.z)));
  poles.castShadow = true;
  group.add(poles);
  return group;
}

function addTrimesh(physics: RAPIER.World, pos: Float32Array, idx: Uint32Array) {
  if (idx.length === 0) return;
  const body = physics.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  physics.createCollider(RAPIER.ColliderDesc.trimesh(pos, idx, RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES).setFriction(0.5), body);
}
