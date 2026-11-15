import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { buildSigns, type SignData } from './signs';

/** Layout of public/map/map.json, written by scripts/build-map.ts. */
export interface MapMeta {
  origin: { lat: number; lon: number };
  terrain: { cols: number; rows: number; cell: number; x0: number; z0: number };
  buffers: Record<string, { offset: number; length: number; type: 'Float32Array' | 'Uint32Array' | 'Uint8Array' }>;
  spawn: { x: number; z: number; yaw: number };
  signs: SignData[];
  attribution: string;
}

const CHUNK = 128; // terrain cells per render chunk side
const GROUND_COLORS = [new THREE.Color('#c9c2b4'), new THREE.Color('#79b866'), new THREE.Color('#d9c48f')]; // urban, park, seabed

export async function loadMap(): Promise<{ meta: MapMeta; bin: ArrayBuffer }> {
  const [meta, bin] = await Promise.all([
    fetch('/map/map.json').then((r) => r.json() as Promise<MapMeta>),
    fetch('/map/map.bin').then((r) => r.arrayBuffer()),
  ]);
  return { meta, bin };
}

export function toonGradient(): THREE.DataTexture {
  const tones = new Uint8Array([90, 180, 255]);
  const tex = new THREE.DataTexture(tones, tones.length, 1, THREE.RedFormat);
  tex.minFilter = tex.magFilter = THREE.NearestFilter;
  tex.needsUpdate = true;
  return tex;
}

export function buildMap(
  scene: THREE.Scene,
  physics: RAPIER.World,
  gradient: THREE.Texture,
  renderer: THREE.WebGLRenderer,
  { meta, bin }: { meta: MapMeta; bin: ArrayBuffer },
): void {
  const view = <T extends Float32Array | Uint32Array | Uint8Array>(name: string): T => {
    const b = meta.buffers[name];
    const Ctor = { Float32Array, Uint32Array, Uint8Array }[b.type];
    return new Ctor(bin, b.offset, b.length) as T;
  };

  buildTerrain(scene, physics, gradient, meta, view<Float32Array>('terrain'), view<Uint8Array>('ground'));

  const buildings = staticMesh(view('buildings.pos'), view('buildings.col'), view('buildings.idx'), gradient);
  buildings.castShadow = buildings.receiveShadow = true;
  scene.add(buildings);
  addTrimesh(physics, view('buildings.pos'), view('buildings.idx'));

  const roads = staticMesh(view('roads.pos'), view('roads.col'), view('roads.idx'), gradient);
  const roadMat = roads.material as THREE.MeshToonMaterial;
  roadMat.polygonOffset = true;
  roadMat.polygonOffsetFactor = roadMat.polygonOffsetUnits = -2;
  roads.receiveShadow = true;
  scene.add(roads);

  const decks = staticMesh(view('decks.pos'), view('decks.col'), view('decks.idx'), gradient);
  decks.castShadow = decks.receiveShadow = true;
  scene.add(decks);
  addTrimesh(physics, view('decks.pos'), view('decks.idx'));

  const water = new THREE.Mesh(
    new THREE.PlaneGeometry(20000, 20000).rotateX(-Math.PI / 2),
    new THREE.MeshToonMaterial({ color: '#2f6f9f', gradientMap: gradient }),
  );
  water.receiveShadow = true;
  scene.add(water);

  scene.add(buildSigns(meta.signs, renderer.capabilities.getMaxAnisotropy()));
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
      const idx: number[] = [];
      for (let r = 0; r < nr - 1; r++) {
        for (let c = 0; c < nc - 1; c++) {
          const a = r * nc + c;
          idx.push(a, a + nc, a + 1, a + 1, a + nc, a + nc + 1);
        }
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
      geo.setIndex(idx);
      geo.computeVertexNormals();
      const mesh = new THREE.Mesh(geo, material);
      mesh.receiveShadow = true;
      scene.add(mesh);
    }
  }

  // Rapier heightfields are column-major with rows along z and columns along x, centered on the body.
  const hf = new Float32Array(rows * cols);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) hf[c * rows + r] = heights[r * cols + c];
  const body = physics.createRigidBody(
    RAPIER.RigidBodyDesc.fixed().setTranslation(x0 + ((cols - 1) * cell) / 2, 0, z0 + ((rows - 1) * cell) / 2),
  );
  physics.createCollider(
    RAPIER.ColliderDesc.heightfield(rows - 1, cols - 1, hf, { x: (cols - 1) * cell, y: 1, z: (rows - 1) * cell }).setFriction(0.8),
    body,
  );
}

function staticMesh(pos: Float32Array, col: Uint8Array, idx: Uint32Array, gradient: THREE.Texture): THREE.Mesh {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3, true));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  geo.computeVertexNormals();
  return new THREE.Mesh(geo, new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: gradient }));
}

function addTrimesh(physics: RAPIER.World, pos: Float32Array, idx: Uint32Array) {
  if (idx.length === 0) return;
  const body = physics.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  physics.createCollider(RAPIER.ColliderDesc.trimesh(pos, idx).setFriction(0.5), body);
}
