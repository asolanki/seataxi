import * as THREE from 'three';
import { flatMaterial } from './materials';
import { UNIT_BOUNDS, UnitMeshes, decodeUnit, dequantize, unitBounds, unitGeometry, unitWords, type PackedLayerMeta } from './meshpack';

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
/** A layer whose units reach past 20 km is the horizon ring (the far ground stops ~15 km). */
const SEA_SKIRT_REACH = 20000;
const carriesSeaSkirt = (bounds: Float32Array) => {
  for (let b = 0; b < bounds.length; b += UNIT_BOUNDS) {
    if (Math.max(Math.abs(bounds[b]), Math.abs(bounds[b + 3]), Math.abs(bounds[b + 2]), Math.abs(bounds[b + 5])) > SEA_SKIRT_REACH) return true;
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
 * One layer of the low-detail land and building masses around the playable map: a mesh per far
 * tile, frustum-culled and switched off past its draw distance. `steps` decodes the tiles one per
 * step, so the caller spreads the layer over frames. The material uses this module's haze instead
 * of the scene fog, so distance stays readable all the way to the horizon; the ground ships smooth
 * normals, the buildings are flat-shaded. `holes` are squares the streamed city now covers (a
 * metro join's cells, MapMeta.farHoles): the layer's fragments there are discarded, to the pixel,
 * whichever far tile they belong to.
 */
export function createFarField(layer: PackedLayerMeta, bin: ArrayBuffer, gradient: THREE.Texture, holes: readonly { x0: number; z0: number; x1: number; z1: number }[] = []) {
  const group = new THREE.Group();
  group.name = 'farfield';
  // three honours flatShading on any lit material; MeshToonMaterial's parameter type omits it.
  const material = Object.assign(flatMaterial(gradient, { fog: false }), { flatShading: !layer.normals });
  const inHole = holes.map((h) => `(p.x >= ${h.x0.toFixed(1)} && p.x < ${h.x1.toFixed(1)} && p.y >= ${h.z0.toFixed(1)} && p.y < ${h.z1.toFixed(1)})`).join(' || ');
  material.onBeforeCompile = (shader) => {
    dequantize(shader, layer);
    shader.uniforms.hazeColor = haze.color;
    shader.uniforms.hazeScale = haze.scale;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <fog_pars_fragment>', FAR_HAZE_PARS)
      .replace('#include <fog_fragment>', FAR_HAZE);
    if (!inHole) return;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vFarWorld;')
      .replace('#include <project_vertex>', '#include <project_vertex>\n\tvFarWorld = (modelMatrix * vec4(transformed, 1.0)).xz;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec2 vFarWorld;\nbool farHole(vec2 p) { return ${inHole}; }`)
      .replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\n\tif (farHole(vFarWorld)) discard;');
  };
  // The holes are baked into the shader source: programs with different holes must not share.
  if (inHole) material.customProgramCacheKey = () => `farfield-holes:${inHole}`;
  const words = unitWords(bin, layer);
  const bounds = unitBounds(bin, layer);
  const units = new UnitMeshes();
  let skirt: THREE.Mesh | null = null;
  if (carriesSeaSkirt(bounds)) {
    skirt = seaSkirt();
    group.add(skirt);
  }
  let house = HOUSE_RANGE;
  let block = BLOCK_RANGE;
  /** Cap the house and block tiers (a phone does not need 4.5 km of rooftops); taller buildings and the land keep their full reach. */
  const limit = (range: number) => (range === HOUSE_RANGE ? Math.min(range, house) : range === BLOCK_RANGE ? Math.min(range, block) : range);
  function* steps(): Generator<void> {
    for (let u = 0; u < bounds.length / UNIT_BOUNDS; u++) {
      const [x0, y0, z0, x1, y1, z1, range] = bounds.subarray(u * UNIT_BOUNDS, (u + 1) * UNIT_BOUNDS);
      const box = new THREE.Box3(new THREE.Vector3(x0, y0, z0), new THREE.Vector3(x1, y1, z1));
      const mesh = new THREE.Mesh(unitGeometry(decodeUnit(bin, words, u), box), material);
      mesh.receiveShadow = layer.receiveShadow;
      group.add(mesh);
      units.add(mesh, box, range, limit(range));
      yield;
    }
  }
  return {
    group,
    steps: steps(),
    setRanges(nextHouse: number, nextBlock: number) {
      house = nextHouse;
      block = nextBlock;
      for (const u of units.units) u.limit = limit(u.range);
    },
    update(camera: THREE.Vector3) {
      // The scene fog follows the hour and the weather; the far haze tracks it, just slower.
      const scene = group.parent as THREE.Scene | null;
      const fog = scene?.isScene ? scene.fog : null;
      if (fog instanceof THREE.Fog) {
        haze.color.value.copy(fog.color);
        haze.scale.value = (fog.near + (fog.far - fog.near) * HAZE_MATCH) / HAZE_FIT;
      }
      units.update(camera);
      if (skirt) (skirt.material as THREE.MeshBasicMaterial).color.copy(haze.color.value);
    },
  };
}
