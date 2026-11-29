import * as THREE from 'three';
import { flatMaterial } from './materials';

/** One far-field layer as written by scripts/lib/farfield.ts. */
export interface FarLayer {
  pos: Float32Array;
  col: Uint8Array;
  idx: Uint32Array;
  /** Per tile: index start, index count, bounds min xyz, bounds max xyz, draw distance. */
  tiles: Float32Array;
}

const TILE_STRIDE = 9;

/**
 * Draw distances of the two building tiers the build writes (SMALL_RANGE and BIG_RANGE in
 * scripts/lib/farfield.ts). A tile carries only its range, so the tier is read back from it.
 */
const HOUSE_RANGE = 4500;
const BLOCK_RANGE = 8000;

/**
 * Aerial perspective for the deferred distance. The near city keeps the scene's linear fog; the
 * far layers use a slower exponential haze so Lake Washington's far shore (~3.5 km), Bellevue
 * (~6.5 km) and Bainbridge (~12.5 km) stay legible, and the horizon ring at 20-30 km is still
 * a silhouette. HAZE_MATCH is the share of the scene fog the far layers keep at half the scene
 * fog's reach: under 0.5 so the far shore reads darker than the pale water in front of it.
 */
const HAZE_P = 1.3;
const HAZE_MATCH = 0.25;
/** Denominator of the exponential fit: (-ln(1 - HAZE_MATCH))^(1 / HAZE_P). */
const HAZE_FIT = Math.pow(-Math.log(1 - HAZE_MATCH), 1 / HAZE_P);
const haze = {
  color: { value: new THREE.Color('#d9e3ea') },
  scale: { value: 11000 },
};

const FAR_HAZE_PARS = /* glsl */ `
  uniform vec3 hazeColor;
  uniform float hazeScale;
`;
const FAR_HAZE = /* glsl */ `
  float hazeDistance = length( vViewPosition );
  float hazeMix = 1.0 - exp( - pow( hazeDistance / hazeScale, ${HAZE_P.toFixed(2)} ) );
  gl_FragColor.rgb = mix( gl_FragColor.rgb, hazeColor, hazeMix );
`;

/**
 * The water plane in src/water.ts covers 24 km; beyond it the horizon ring's sea would show as
 * ground. A flat skirt at just under the water line, coloured exactly like the fog, carries the
 * sea out past the ring. It has a hole where the real water shader draws, so the two never
 * overlap and never z-fight.
 */
const SEA_PLANE_HALF = 12000;
const SKIRT_HALF = 60000;
const SKIRT_Y = 0.75;
/** A layer whose tiles reach past 20 km is the horizon ring (the far ground stops ~15 km). */
const SEA_SKIRT_REACH = 20000;
const carriesSeaSkirt = (layer: FarLayer) => {
  for (let t = 0; t < layer.tiles.length; t += TILE_STRIDE) {
    if (Math.max(Math.abs(layer.tiles[t + 2]), Math.abs(layer.tiles[t + 5]), Math.abs(layer.tiles[t + 4]), Math.abs(layer.tiles[t + 7])) > SEA_SKIRT_REACH) return true;
  }
  return false;
};

function seaSkirt(): THREE.Mesh {
  const pos: number[] = [];
  const idx: number[] = [];
  const quad = (x0: number, z0: number, x1: number, z1: number) => {
    const base = pos.length / 3;
    pos.push(x0, SKIRT_Y, z0, x1, SKIRT_Y, z0, x1, SKIRT_Y, z1, x0, SKIRT_Y, z1);
    idx.push(base, base + 2, base + 1, base, base + 3, base + 2);
  };
  quad(-SKIRT_HALF, -SKIRT_HALF, -SEA_PLANE_HALF, SKIRT_HALF);
  quad(SEA_PLANE_HALF, -SKIRT_HALF, SKIRT_HALF, SKIRT_HALF);
  quad(-SEA_PLANE_HALF, -SKIRT_HALF, SEA_PLANE_HALF, -SEA_PLANE_HALF);
  quad(-SEA_PLANE_HALF, SEA_PLANE_HALF, SEA_PLANE_HALF, SKIRT_HALF);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geometry.setIndex(idx);
  const material = new THREE.MeshBasicMaterial({ color: haze.color.value.clone(), side: THREE.DoubleSide, fog: false });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'farsea';
  mesh.frustumCulled = false;
  mesh.matrixAutoUpdate = false;
  return mesh;
}

/**
 * The low-detail land and building masses around the playable map. Each layer keeps one set of
 * vertex buffers; its tiles are index ranges into them, so the GPU holds every vertex once while
 * each tile is frustum-culled and switched off past its draw distance. The material uses this
 * module's haze instead of the scene fog, so distance stays readable all the way to the horizon.
 */
export function createFarField(layers: { layer: FarLayer; receiveShadow: boolean }[], gradient: THREE.Texture) {
  const group = new THREE.Group();
  group.name = 'farfield';
  const tiles: { mesh: THREE.Mesh; box: THREE.Box3; range: number; limit: number }[] = [];
  const material = flatMaterial(gradient, { fog: false });
  material.onBeforeCompile = (shader) => {
    shader.uniforms.hazeColor = haze.color;
    shader.uniforms.hazeScale = haze.scale;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <fog_pars_fragment>', FAR_HAZE_PARS)
      .replace('#include <fog_fragment>', FAR_HAZE);
  };
  let skirt: THREE.Mesh | null = null;
  for (const { layer, receiveShadow } of layers) {
    const position = new THREE.BufferAttribute(layer.pos, 3);
    const color = new THREE.BufferAttribute(layer.col, 3, true);
    // Normals from the whole layer, so lighting runs smoothly across tile edges.
    const whole = new THREE.BufferGeometry();
    whole.setAttribute('position', position);
    whole.setIndex(new THREE.BufferAttribute(layer.idx, 1));
    whole.computeVertexNormals();
    const normal = whole.getAttribute('normal');
    for (let t = 0; t < layer.tiles.length; t += TILE_STRIDE) {
      const [start, count, x0, y0, z0, x1, y1, z1, range] = layer.tiles.subarray(t, t + TILE_STRIDE);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', position);
      geo.setAttribute('normal', normal);
      geo.setAttribute('color', color);
      geo.setIndex(new THREE.BufferAttribute(layer.idx.subarray(start, start + count), 1));
      const box = new THREE.Box3(new THREE.Vector3(x0, y0, z0), new THREE.Vector3(x1, y1, z1));
      geo.boundingBox = box;
      geo.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
      const mesh = new THREE.Mesh(geo, material);
      mesh.receiveShadow = receiveShadow;
      mesh.matrixAutoUpdate = false;
      group.add(mesh);
      tiles.push({ mesh, box, range, limit: range });
    }
    if (carriesSeaSkirt(layer)) {
      skirt = seaSkirt();
      group.add(skirt);
    }
  }
  return {
    group,
    /** Cap how far the house and block tiers draw (a phone does not need 4.5 km of rooftops); taller buildings and the land keep their full reach. */
    setRanges(house: number, block: number) {
      for (const t of tiles) t.limit = t.range === HOUSE_RANGE ? Math.min(t.range, house) : t.range === BLOCK_RANGE ? Math.min(t.range, block) : t.range;
    },
    update(camera: THREE.Vector3) {
      // The scene fog follows the hour and the weather; the far haze tracks it, just slower.
      const scene = group.parent as THREE.Scene | null;
      const fog = scene?.isScene ? scene.fog : null;
      if (fog instanceof THREE.Fog) {
        haze.color.value.copy(fog.color);
        haze.scale.value = (fog.near + (fog.far - fog.near) * HAZE_MATCH) / HAZE_FIT;
      }
      for (const t of tiles) t.mesh.visible = t.box.distanceToPoint(camera) < t.limit;
      if (skirt) (skirt.material as THREE.MeshBasicMaterial).color.copy(haze.color.value);
    },
  };
}
