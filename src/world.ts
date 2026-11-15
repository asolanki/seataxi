import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';

/**
 * Grey-box stand-in for Seattle: a waterfront strip on the west edge, a bluff,
 * then a street grid climbing a hill to the east. To be replaced by real
 * OSM + elevation data once the driving feels right.
 */

const SIZE = 640;
const CELL = 2.5;
const BLOCK = 70;
const STREET_HALF = 8;
const WATERFRONT_X = -240;

/** On the z=35 street, facing downhill (-x) toward the water. */
export const SPAWN = { position: new THREE.Vector3(-60, 0, 35), yaw: -Math.PI / 2 };

const smoothstep = (a: number, b: number, x: number) => {
  const t = THREE.MathUtils.clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

export function terrainHeight(x: number, z: number): number {
  if (x < WATERFRONT_X - 10) return Math.max(-8, 2 - (WATERFRONT_X - 10 - x) * 0.4);
  const bluff = smoothstep(WATERFRONT_X + 8, WATERFRONT_X + 45, x) * 14;
  const hill = Math.pow(smoothstep(WATERFRONT_X + 45, 280, x), 1.15) * 58;
  const ridge = Math.sin(z * 0.012) * 7 * smoothstep(-150, 80, x);
  return 2 + bluff + hill + ridge;
}

/** Whether (x,z) lies on the street grid or the waterfront avenue. Block centers sit at multiples of BLOCK. */
function onStreet(x: number, z: number): boolean {
  if (x > WATERFRONT_X - 10 && x < WATERFRONT_X + 8) return true;
  const fromCenter = (v: number) => {
    const d = ((v % BLOCK) + BLOCK) % BLOCK;
    return Math.min(d, BLOCK - d);
  };
  return BLOCK / 2 - fromCenter(x) < STREET_HALF || BLOCK / 2 - fromCenter(z) < STREET_HALF;
}

function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function toonGradient(): THREE.DataTexture {
  const tones = new Uint8Array([90, 180, 255]);
  const tex = new THREE.DataTexture(tones, tones.length, 1, THREE.RedFormat);
  tex.minFilter = tex.magFilter = THREE.NearestFilter;
  tex.needsUpdate = true;
  return tex;
}

export function buildWorld(scene: THREE.Scene, physics: RAPIER.World, gradient: THREE.Texture): void {
  buildTerrain(scene, physics, gradient);
  buildWater(scene);
  buildBlocks(scene, physics, gradient);
  buildPier(scene, physics, gradient);
}

function buildTerrain(scene: THREE.Scene, physics: RAPIER.World, gradient: THREE.Texture) {
  const segments = SIZE / CELL;
  const geo = new THREE.PlaneGeometry(SIZE, SIZE, segments, segments);
  geo.rotateX(-Math.PI / 2);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const colors = new Float32Array(pos.count * 3);
  const street = new THREE.Color('#6b7280');
  const grass = new THREE.Color('#7cc46a');
  const sand = new THREE.Color('#d9c48f');
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    pos.setY(i, terrainHeight(x, z));
    const c = x < WATERFRONT_X - 10 ? sand : onStreet(x, z) ? street : grass;
    c.toArray(colors, i * 3);
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();

  const mesh = new THREE.Mesh(geo, new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: gradient }));
  mesh.receiveShadow = true;
  scene.add(mesh);

  const body = physics.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  const vertices = new Float32Array(pos.array);
  const indices = new Uint32Array(geo.index!.array);
  physics.createCollider(RAPIER.ColliderDesc.trimesh(vertices, indices).setFriction(0.8), body);
}

function buildWater(scene: THREE.Scene) {
  const water = new THREE.Mesh(
    new THREE.PlaneGeometry(4000, 4000),
    new THREE.MeshToonMaterial({ color: '#2f7fc1', transparent: true, opacity: 0.88 }),
  );
  water.rotation.x = -Math.PI / 2;
  water.position.y = 0;
  scene.add(water);
}

interface Box {
  center: THREE.Vector3;
  half: THREE.Vector3;
  rotation?: THREE.Quaternion;
  color: THREE.Color;
}

function addBoxes(scene: THREE.Scene, physics: RAPIER.World, gradient: THREE.Texture, boxes: Box[]) {
  const mesh = new THREE.InstancedMesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshToonMaterial({ gradientMap: gradient }),
    boxes.length,
  );
  mesh.castShadow = mesh.receiveShadow = true;
  const fixed = physics.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  const m = new THREE.Matrix4();
  boxes.forEach((b, i) => {
    const rot = b.rotation ?? new THREE.Quaternion();
    m.compose(b.center, rot, b.half.clone().multiplyScalar(2));
    mesh.setMatrixAt(i, m);
    mesh.setColorAt(i, b.color);
    physics.createCollider(
      RAPIER.ColliderDesc.cuboid(b.half.x, b.half.y, b.half.z)
        .setTranslation(b.center.x, b.center.y, b.center.z)
        .setRotation(rot)
        .setFriction(0.6),
      fixed,
    );
  });
  scene.add(mesh);
}

const PALETTE = ['#f4e3c1', '#e8b4a0', '#c9d6df', '#f2c57c', '#b8c4a8', '#d9a5b3', '#a7c4e0'].map((c) => new THREE.Color(c));

function buildBlocks(scene: THREE.Scene, physics: RAPIER.World, gradient: THREE.Texture) {
  const rand = mulberry32(98101);
  const boxes: Box[] = [];
  const half = Math.floor(SIZE / 2 / BLOCK) * BLOCK;
  for (let cx = -half; cx <= half; cx += BLOCK) {
    for (let cz = -half; cz <= half; cz += BLOCK) {
      if (cx - BLOCK / 2 < WATERFRONT_X + 45) continue; // keep the bluff open
      const lot = BLOCK / 2 - STREET_HALF - 3;
      if (rand() < 0.15) {
        addParkRamp(boxes, cx, cz, rand);
        continue;
      }
      // Downtown (nearer the water, south) gets taller towers.
      const downtown = smoothstep(150, -150, cx) * smoothstep(250, -50, cz);
      const split = rand() < 0.6 ? 2 : 1;
      const size = (lot * 2) / split;
      for (let i = 0; i < split; i++) {
        for (let j = 0; j < split; j++) {
          const x = cx - lot + size * (i + 0.5);
          const z = cz - lot + size * (j + 0.5);
          const hx = size / 2 - 1.5;
          const corners = [[-1, -1], [1, -1], [-1, 1], [1, 1]].map(([sx, sz]) => terrainHeight(x + sx * hx, z + sz * hx));
          const base = Math.min(...corners) - 2;
          const top = Math.max(...corners) + 8 + rand() * (14 + downtown * 70);
          boxes.push({
            center: new THREE.Vector3(x, (base + top) / 2, z),
            half: new THREE.Vector3(hx, (top - base) / 2, hx),
            color: PALETTE[Math.floor(rand() * PALETTE.length)],
          });
        }
      }
    }
  }
  addBoxes(scene, physics, gradient, boxes);
}

function addParkRamp(boxes: Box[], cx: number, cz: number, rand: () => number) {
  // A kicker pointing downhill (toward the water) so speed carries into air.
  const length = 12;
  const pitch = THREE.MathUtils.degToRad(14 + rand() * 8);
  const slope = Math.atan2(terrainHeight(cx + 5, cz) - terrainHeight(cx - 5, cz), 10);
  const rot = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, slope - pitch));
  const y = terrainHeight(cx, cz) + Math.sin(pitch) * length * 0.5 - 0.4;
  boxes.push({ center: new THREE.Vector3(cx, y, cz), half: new THREE.Vector3(length / 2, 0.4, 5), rotation: rot, color: new THREE.Color('#ff8c42') });
}

function buildPier(scene: THREE.Scene, physics: RAPIER.World, gradient: THREE.Texture) {
  const boxes: Box[] = [
    { center: new THREE.Vector3(WATERFRONT_X - 50, 1.2, 60), half: new THREE.Vector3(42, 1, 9), color: new THREE.Color('#8b6b4a') },
    { center: new THREE.Vector3(WATERFRONT_X - 50, 1.2, -90), half: new THREE.Vector3(42, 1, 9), color: new THREE.Color('#8b6b4a') },
  ];
  addBoxes(scene, physics, gradient, boxes);
}
