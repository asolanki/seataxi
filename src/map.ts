import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { buildingMaterial, flatMaterial, NIGHT, terrainMaterial } from './materials';
import { buildSigns, type SignData } from './signs';
import type { Neighborhood, StreetNetwork } from './streets';
import { createWater, type Water } from './water';
import { createFarField } from './farfield';
import type { Place, RouteGraph } from './routing';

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
  hydrants: { x: number; y: number; z: number; r: number }[];
  bins: { x: number; y: number; z: number; r: number }[];
  streets: StreetNetwork;
  neighborhoods: Neighborhood[];
  graph: RouteGraph;
  places: Place[];
  /** Monorail beam tops (x, y, z per point), one polyline per track. */
  monorail: number[][];
  attribution: string;
}

export interface MapRuntime {
  water: Water;
  /** Hide small props far from the camera; call once per frame. */
  updateProps(camera: THREE.Vector3): void;
  /** 0 = day, 1 = night: lit windows and street lamps. */
  setNight(n: number): void;
  /** Terrain-grid rasters, shared with the minimap. */
  heights: Float32Array;
  ground: Uint8Array;
  footprints: Uint8Array;
}

const CHUNK = 128; // terrain cells per render chunk side
const GROUND_COLORS = [new THREE.Color('#8f8b82'), new THREE.Color('#6a9a58'), new THREE.Color('#5f6f62')]; // urban, green, seabed
const LAMP_GLOW = new THREE.Color('#ffc978'); // sodium-ish warm white
const LAMP_GLOW_INTENSITY = 1.6;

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

  // Buildings and markings are split into map tiles so both the main and the shadow pass can
  // frustum-cull them; as single city-sized meshes they were drawn in full twice a frame.
  for (const tile of tiledMeshes(view('buildings.pos'), view('buildings.idx'), buildingMaterial(gradient), [
    { name: 'color', array: view<Uint8Array>('buildings.col'), size: 3, normalized: true },
    { name: 'aFacade', array: view<Uint16Array>('buildings.attr'), size: 4, normalized: false },
  ])) {
    tile.castShadow = tile.receiveShadow = true;
    scene.add(tile);
  }
  addTrimesh(physics, view('buildings.pos'), view('buildings.idx'));

  for (const tile of tiledMeshes(view('marks.pos'), view('marks.idx'), flatMaterial(gradient, { side: THREE.DoubleSide }), [
    { name: 'color', array: view<Uint8Array>('marks.col'), size: 3, normalized: true },
  ])) {
    tile.receiveShadow = true;
    scene.add(tile);
  }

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

  // Low-detail land and building masses around the playable map, out to the fog.
  const farLayer = (name: string) => ({ pos: view<Float32Array>(`${name}.pos`), col: view<Uint8Array>(`${name}.col`), idx: view<Uint32Array>(`${name}.idx`), tiles: view<Float32Array>(`${name}.tiles`) });
  const far = meta.buffers['far.idx']
    ? createFarField([{ layer: farLayer('far'), receiveShadow: true }, { layer: farLayer('farBuildings'), receiveShadow: false }], gradient)
    : null;
  if (far) scene.add(far.group);

  const water = createWater(view<Float32Array>('terrain'), meta.terrain, sunDir, horizon);
  scene.add(water.mesh);
  const props = scenery(meta, gradient);
  scene.add(props.group);
  scene.add(buildSigns(meta.signs, renderer.capabilities.getMaxAnisotropy()));
  const updateProps = (camera: THREE.Vector3) => {
    props.update(camera);
    far?.update(camera);
  };
  const setNight = (n: number) => {
    NIGHT.value = n;
    props.setNight(n);
  };
  return { water, updateProps, setNight, heights: view<Float32Array>('terrain'), ground: view<Uint8Array>('ground'), footprints: view<Uint8Array>('footprints') };
}

function mesh(pos: Float32Array, idx: Uint32Array, material: THREE.Material, col: Uint8Array): THREE.Mesh {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3, true));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  geo.computeVertexNormals();
  return new THREE.Mesh(geo, material);
}

/** Terrain LOD: full 2 m grid up close, every 2nd vertex past the first distance, every 4th past the second. */
const TERRAIN_LODS: [stride: number, distance: number][] = [[1, 0], [2, 380], [4, 850]];
const SKIRT_DEPTH = 4;

/**
 * One terrain chunk as a LOD. All levels share the vertex buffers and only differ in index
 * stride; a skirt hanging below the chunk edge hides cracks where neighbours use another level.
 */
function terrainChunk(meta: MapMeta, heights: Float32Array, ground: Uint8Array, material: THREE.Material, r0: number, c0: number): THREE.LOD {
  const { cols, rows, cell, x0, z0 } = meta.terrain;
  const nr = Math.min(CHUNK, rows - 1 - r0) + 1;
  const nc = Math.min(CHUNK, cols - 1 - c0) + 1;
  const ring: number[] = [];
  for (let c = 0; c < nc; c++) ring.push(c);
  for (let r = 1; r < nr; r++) ring.push(r * nc + nc - 1);
  for (let c = nc - 2; c >= 0; c--) ring.push((nr - 1) * nc + c);
  for (let r = nr - 2; r > 0; r--) ring.push(r * nc);
  const grid = nr * nc;
  const pos = new Float32Array((grid + ring.length) * 3);
  const col = new Float32Array((grid + ring.length) * 3);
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
  ring.forEach((g, i) => {
    const v = (grid + i) * 3;
    pos.set(pos.subarray(g * 3, g * 3 + 3), v);
    pos[v + 1] -= SKIRT_DEPTH;
    col.set(col.subarray(g * 3, g * 3 + 3), v);
  });

  const indices = (stride: number, skirt: boolean) => {
    const out: number[] = [];
    for (let r = 0; r < nr - 1; r += stride) {
      const r2 = Math.min(r + stride, nr - 1);
      for (let c = 0; c < nc - 1; c += stride) {
        const c2 = Math.min(c + stride, nc - 1);
        const a = r * nc + c;
        const b = r * nc + c2;
        const d = r2 * nc + c;
        const e = r2 * nc + c2;
        out.push(a, d, b, b, d, e);
      }
    }
    if (skirt) {
      for (let i = 0; i < ring.length; i++) {
        const j = (i + 1) % ring.length;
        // Both windings: the skirt must show from whichever side the gap is seen.
        out.push(ring[i], grid + i, ring[j], ring[j], grid + i, grid + j);
        out.push(ring[i], ring[j], grid + i, ring[j], grid + j, grid + i);
      }
    }
    return out;
  };

  // Normals from the full-resolution surface, shared by every level; skirts copy their edge's.
  const position = new THREE.BufferAttribute(pos, 3);
  const color = new THREE.BufferAttribute(col, 3);
  const full = new THREE.BufferGeometry();
  full.setAttribute('position', position);
  full.setIndex(indices(1, false));
  full.computeVertexNormals();
  const normal = full.getAttribute('normal') as THREE.BufferAttribute;
  ring.forEach((g, i) => normal.setXYZ(grid + i, normal.getX(g), normal.getY(g), normal.getZ(g)));

  const lod = new THREE.LOD();
  for (const [stride, distance] of TERRAIN_LODS) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', position);
    geo.setAttribute('normal', normal);
    geo.setAttribute('color', color);
    geo.setIndex(indices(stride, stride > 1));
    geo.computeBoundingSphere();
    const m = new THREE.Mesh(geo, material);
    m.receiveShadow = true;
    lod.addLevel(m, distance);
  }
  // LOD distances are measured from the chunk's center.
  const box = new THREE.Box3().setFromBufferAttribute(position);
  const center = box.getCenter(new THREE.Vector3());
  lod.position.copy(center);
  for (const level of lod.levels) level.object.position.copy(center).negate();
  return lod;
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
      scene.add(terrainChunk(meta, heights, ground, material, r0, c0));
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

const TILE = 300;
/** Props (trees, lights, signals) are sub-pixel well before this; their tiles switch off past it. */
const PROP_RANGE = 950;

const tileKey = (x: number, z: number) => `${Math.floor(x / TILE)},${Math.floor(z / TILE)}`;

/**
 * Split one big indexed mesh into per-tile meshes (by triangle centroid), carrying the given
 * vertex attributes along.
 */
function tiledMeshes(
  pos: Float32Array,
  idx: Uint32Array,
  material: THREE.Material,
  attrs: { name: string; array: Uint8Array | Uint16Array | Float32Array; size: number; normalized: boolean }[],
): THREE.Mesh[] {
  const byTile = new Map<string, number[]>();
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3;
    const b = idx[t + 1] * 3;
    const c = idx[t + 2] * 3;
    const key = tileKey((pos[a] + pos[b] + pos[c]) / 3, (pos[a + 2] + pos[b + 2] + pos[c + 2]) / 3);
    const list = byTile.get(key);
    if (list) list.push(t);
    else byTile.set(key, [t]);
  }
  const remap = new Int32Array(pos.length / 3).fill(-1);
  const meshes: THREE.Mesh[] = [];
  for (const tris of byTile.values()) {
    const used: number[] = [];
    const tileIdx = new Uint32Array(tris.length * 3);
    tris.forEach((t, i) => {
      for (let k = 0; k < 3; k++) {
        const v = idx[t + k];
        if (remap[v] < 0) remap[v] = used.push(v) - 1;
        tileIdx[i * 3 + k] = remap[v];
      }
    });
    const geo = new THREE.BufferGeometry();
    const tilePos = new Float32Array(used.length * 3);
    used.forEach((v, i) => tilePos.set(pos.subarray(v * 3, v * 3 + 3), i * 3));
    geo.setAttribute('position', new THREE.BufferAttribute(tilePos, 3));
    for (const { name, array, size, normalized } of attrs) {
      const Ctor = array.constructor as new (n: number) => typeof array;
      const out = new Ctor(used.length * size);
      used.forEach((v, i) => out.set(array.subarray(v * size, v * size + size), i * size));
      geo.setAttribute(name, new THREE.BufferAttribute(out, size, normalized));
    }
    geo.setIndex(new THREE.BufferAttribute(tileIdx, 1));
    geo.computeVertexNormals();
    geo.computeBoundingSphere();
    meshes.push(new THREE.Mesh(geo, material));
    for (const v of used) remap[v] = -1;
  }
  return meshes;
}

/**
 * Trees, signals, lights and corner props, instanced per map tile: tiles outside the view (or
 * the shadow frustum) are culled, and tiles beyond PROP_RANGE are switched off entirely.
 */
function scenery(meta: MapMeta, gradient: THREE.Texture): { group: THREE.Group; update(camera: THREE.Vector3): void; setNight(n: number): void } {
  const group = new THREE.Group();
  const tiles: { mesh: THREE.InstancedMesh; x: number; z: number }[] = [];
  const up = new THREE.Vector3(0, 1, 0);
  const q = new THREE.Quaternion();
  const v = new THREE.Vector3();
  const one = new THREE.Vector3(1, 1, 1);

  interface Placement { x: number; z: number; matrix: THREE.Matrix4; color?: THREE.Color }
  const instance = (geo: THREE.BufferGeometry, material: THREE.Material, placements: Placement[], shadow: boolean) => {
    const byTile = new Map<string, Placement[]>();
    for (const p of placements) {
      const key = tileKey(p.x, p.z);
      const list = byTile.get(key);
      if (list) list.push(p);
      else byTile.set(key, [p]);
    }
    for (const list of byTile.values()) {
      const mesh = new THREE.InstancedMesh(geo, material, list.length);
      list.forEach((p, i) => {
        mesh.setMatrixAt(i, p.matrix);
        if (p.color) mesh.setColorAt(i, p.color);
      });
      mesh.castShadow = shadow;
      mesh.receiveShadow = true;
      mesh.computeBoundingSphere();
      group.add(mesh);
      tiles.push({ mesh, x: (Math.floor(list[0].x / TILE) + 0.5) * TILE, z: (Math.floor(list[0].z / TILE) + 0.5) * TILE });
    }
  };
  const at = (x: number, y: number, z: number, r: number, scale = one) =>
    new THREE.Matrix4().compose(v.set(x, y, z), q.setFromAxisAngle(up, r), scale);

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
  const toon = new THREE.MeshToonMaterial({ gradientMap: gradient });
  // November in Seattle: evergreens stay dark, a share of the street maples have turned.
  const AUTUMN = ['#c98a2e', '#d6a23a', '#b5532f'].map((c) => new THREE.Color(c));
  const trunks: Placement[] = [];
  const firs: Placement[] = [];
  const leafy: Placement[] = [];
  for (const t of meta.trees) {
    if (t.t === 1) {
      const h = 7 + t.s * 7;
      trunks.push({ x: t.x, z: t.z, matrix: at(t.x, t.y - 0.2, t.z, t.r, new THREE.Vector3(0.9, 1.6 * t.s, 0.9)) });
      firs.push({
        x: t.x, z: t.z,
        matrix: at(t.x, t.y + 1.2, t.z, t.r, new THREE.Vector3(1.9 * t.s, h / 2.4, 1.9 * t.s)),
        color: new THREE.Color().setHSL(0.36 + (t.r % 0.3) * 0.1, 0.32, 0.17 + (t.s - 0.75) * 0.06),
      });
    } else {
      const trunkH = 2.2 * t.s;
      const crown = 3.6 * t.s;
      const pick = (t.r * 1000) % 1;
      trunks.push({ x: t.x, z: t.z, matrix: at(t.x, t.y - 0.2, t.z, t.r, new THREE.Vector3(t.s, trunkH, t.s)) });
      leafy.push({
        x: t.x, z: t.z,
        matrix: at(t.x, t.y + trunkH - 0.4, t.z, t.r, new THREE.Vector3(crown, crown * 0.95, crown)),
        color: pick < 0.16 ? AUTUMN[Math.floor(pick * 18.75) % AUTUMN.length] : new THREE.Color().setHSL(0.24 + pick * 0.05, 0.42, 0.27 + (t.s - 0.75) * 0.08),
      });
    }
  }
  instance(new THREE.CylinderGeometry(0.14, 0.24, 1, 5).translate(0, 0.5, 0), new THREE.MeshLambertMaterial({ color: '#4a3a2c' }), trunks, true);
  instance(fir, toon, firs, true);
  instance(broadleaf, toon, leafy, true);

  // Traffic signals: pole, mast arm, head — merged so each tile is one draw.
  const signal = mergeGeometries([
    new THREE.CylinderGeometry(0.09, 0.11, 5.2, 6).translate(0, 2.6, 0),
    new THREE.CylinderGeometry(0.07, 0.07, 4.2, 5).rotateZ(Math.PI / 2).translate(2.1, 5.05, 0),
    new THREE.BoxGeometry(0.34, 1.0, 0.3).translate(3.7, 4.45, 0),
  ]);
  const posts = (list: { x: number; y: number; z: number; r: number }[]) => list.map((p) => ({ x: p.x, z: p.z, matrix: at(p.x, p.y, p.z, p.r) }));
  instance(signal, new THREE.MeshToonMaterial({ color: '#3f4a43', gradientMap: gradient }), posts(meta.signals), true);
  // Cobra-head street light: tall pole, arm out over the road (+z), flat luminaire that glows at night.
  instance(
    mergeGeometries([
      new THREE.CylinderGeometry(0.09, 0.14, 8.6, 6).translate(0, 4.3, 0),
      new THREE.CylinderGeometry(0.05, 0.05, 2.0, 5).rotateX(Math.PI / 2 - 0.12).translate(0, 8.75, 0.95),
    ]),
    new THREE.MeshToonMaterial({ color: '#7d8580', gradientMap: gradient }),
    posts(meta.lamps),
    true,
  );
  const luminaire = new THREE.MeshToonMaterial({ color: '#7d8580', emissive: LAMP_GLOW, emissiveIntensity: 0, gradientMap: gradient });
  instance(new THREE.BoxGeometry(0.42, 0.16, 0.85).translate(0, 8.82, 2.05), luminaire, posts(meta.lamps), false);
  // Seattle hydrants are yellow; city trash cans are dark green.
  instance(
    mergeGeometries([
      new THREE.CylinderGeometry(0.16, 0.19, 0.62, 8).translate(0, 0.31, 0),
      new THREE.SphereGeometry(0.17, 8, 4, 0, Math.PI * 2, 0, Math.PI / 2).translate(0, 0.62, 0),
      new THREE.CylinderGeometry(0.06, 0.06, 0.46, 6).rotateZ(Math.PI / 2).translate(0, 0.42, 0),
    ]),
    new THREE.MeshToonMaterial({ color: '#e0b632', gradientMap: gradient }),
    posts(meta.hydrants),
    false,
  );
  instance(
    mergeGeometries([
      new THREE.CylinderGeometry(0.32, 0.29, 0.95, 10).translate(0, 0.475, 0),
      new THREE.CylinderGeometry(0.34, 0.34, 0.08, 10).translate(0, 0.99, 0),
    ]),
    new THREE.MeshToonMaterial({ color: '#2f4a3a', gradientMap: gradient }),
    posts(meta.bins),
    false,
  );

  return {
    group,
    update(camera) {
      for (const t of tiles) t.mesh.visible = Math.hypot(t.x - camera.x, t.z - camera.z) < PROP_RANGE;
    },
    setNight(n) {
      luminaire.emissiveIntensity = n * LAMP_GLOW_INTENSITY;
    },
  };
}

function addTrimesh(physics: RAPIER.World, pos: Float32Array, idx: Uint32Array) {
  if (idx.length === 0) return;
  const body = physics.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  physics.createCollider(RAPIER.ColliderDesc.trimesh(pos, idx, RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES).setFriction(0.5), body);
}
