import * as THREE from 'three';
import { flatMaterial, standIn } from './materials';
import { UNIT_BOUNDS, UnitMeshes, decodeUnit, dequantize, discardHoles, holeTest, lodGeometry, unitBounds, unitGeometry, unitWords, type Hole, type PackedLayerMeta } from './meshpack';
import { STAND_IN_SPAN } from './streamconfig';
import type { ResidentTiles } from './streamtiles';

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

/**
 * The far layer whose masses also stand in for the streamed map's own buildings: the build masses
 * the core's footprints and the lattice squares' with the far ones (scripts/lib/farfield.ts
 * standInFootprints), so a district out of load range shows its blocks, not bare ground. Each
 * mass's vertices carry the stream tile its footprint stands on (src/streamconfig.ts
 * standInTag); while that tile is resident the vertex shader collapses the whole mass out of the
 * clip volume, so nothing rasterises under the tile's own buildings. A unit standing wholly on
 * resident tiles is not drawn at all. Every other far layer steps aside in the squares
 * (MapMeta.farHoles) for good.
 */
const STAND_IN_LAYER = 'farBuildings';

/** Patch a stand-in layer's vertex shader to drop the masses whose tile `resident` marks. */
function collapseResident(shader: THREE.WebGLProgramParametersWithUniforms, resident: ResidentTiles) {
  shader.uniforms.residentTiles = { value: resident.texture };
  shader.uniforms.residentGrid = { value: resident.grid };
  const span = STAND_IN_SPAN.toFixed(1);
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', `#include <common>
attribute float standInTag;
uniform sampler2D residentTiles;
uniform vec4 residentGrid;
bool standsOnResident() {
  if (standInTag < 0.5) return false;
  float k = standInTag - 1.0;
  vec2 tile = vec2(floor(k / ${span}), mod(k, ${span})) - ${(STAND_IN_SPAN / 2).toFixed(1)};
  vec2 c = tile - residentGrid.xy / ${resident.size.toFixed(1)};
  return all(greaterThanEqual(c, vec2(0.0))) && all(lessThan(c, residentGrid.zw)) && texelFetch(residentTiles, ivec2(c), 0).r > 0.5;
}`)
    .replace('#include <project_vertex>', '#include <project_vertex>\n\tif (standsOnResident()) gl_Position = vec4(0.0, 0.0, 2.0, 1.0);');
}

/** What a layer steps aside for: the stand-in layer for the resident tiles, the others for the squares. */
const layerCut = (layer: PackedLayerMeta, holes: readonly Hole[], resident: ResidentTiles | null) =>
  (layer.name === STAND_IN_LAYER && resident ? resident : holeTest(holes) || null);

/** A layer's material: vertex colours, flat-shaded unless it ships normals, dequantized, in the far haze. */
function layerMaterial(layer: PackedLayerMeta, gradient: THREE.Texture, cut: string | ResidentTiles | null): THREE.Material {
  // three honours flatShading on any lit material; MeshToonMaterial's parameter type omits it.
  const material = Object.assign(flatMaterial(gradient, { fog: false }), { flatShading: !layer.normals });
  material.onBeforeCompile = (shader) => {
    dequantize(shader, layer);
    shader.uniforms.hazeColor = haze.color;
    shader.uniforms.hazeScale = haze.scale;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <fog_pars_fragment>', FAR_HAZE_PARS)
      .replace('#include <fog_fragment>', FAR_HAZE);
    if (typeof cut === 'string') discardHoles(shader, cut);
    else if (cut) collapseResident(shader, cut);
  };
  // The holes are baked into the shader source: programs with different holes must not share.
  if (typeof cut === 'string') material.customProgramCacheKey = () => `farfield-holes:${cut}`;
  else if (cut) material.customProgramCacheKey = () => 'farfield-resident';
  return material;
}

/**
 * Stand-ins for the far field's materials, so their programs compile behind the loading screen
 * instead of stalling the frame each layer first shows (PostFX.warm).
 */
export function farStandIns(layers: PackedLayerMeta[], gradient: THREE.Texture, holes: readonly Hole[], resident: ResidentTiles | null): THREE.Object3D[] {
  return [...layers.map((layer) => standIn(layerMaterial(layer, gradient, layerCut(layer, holes, resident)), { color: true, normal: layer.normals })), seaSkirt()];
}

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
 * normals, the buildings are flat-shaded. A layer built with simplified units (the ground and the
 * horizon) draws them where a tier allows it (setRanges' `lodAngle`). `holes` are squares the
 * streamed city now covers (a joined map's lattice squares, MapMeta.farHoles): the layer's fragments there
 * are discarded, to the pixel, whichever far tile they belong to. The building masses instead
 * step aside only over the tiles `resident` marks (STAND_IN_LAYER).
 */
export function createFarField(layer: PackedLayerMeta, bin: ArrayBuffer, gradient: THREE.Texture, holes: readonly Hole[], resident: ResidentTiles | null) {
  const group = new THREE.Group();
  group.name = 'farfield';
  group.matrixAutoUpdate = false; // never moves
  const cut = layerCut(layer, holes, resident);
  const material = layerMaterial(layer, gradient, cut);
  const standsIn = typeof cut === 'string' ? null : cut;
  /** The mask version and unit count the units' `covered` flags were last derived at. */
  let coveredAt = -1;
  let coveredUnits = 0;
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
      const unit = decodeUnit(bin, words, u);
      const geometry = unitGeometry(unit, box);
      const mesh = new THREE.Mesh(geometry, material);
      mesh.receiveShadow = layer.receiveShadow;
      group.add(mesh);
      let lod: THREE.Mesh | null = null;
      if (unit.lod) {
        lod = new THREE.Mesh(lodGeometry(geometry, unit.lod), material);
        lod.receiveShadow = layer.receiveShadow;
        group.add(lod);
      }
      units.add(mesh, box, range, limit(range), lod);
      yield;
    }
  }
  return {
    group,
    steps: steps(),
    /**
     * The tier's reach for the house and block tiers, and the angle (rad, about a pixel) the
     * simplified units may stray by: they take over where their error bound subtends less (0: never).
     */
    setRanges(nextHouse: number, nextBlock: number, lodAngle: number) {
      house = nextHouse;
      block = nextBlock;
      for (const u of units.units) u.limit = limit(u.range);
      units.lodAt = layer.lod && lodAngle > 0 ? layer.lod.error / lodAngle : Infinity;
    },
    update(camera: THREE.Vector3) {
      // The scene fog follows the hour and the weather; the far haze tracks it, just slower.
      const scene = group.parent as THREE.Scene | null;
      const fog = scene?.isScene ? scene.fog : null;
      if (fog instanceof THREE.Fog) {
        haze.color.value.copy(fog.color);
        haze.scale.value = (fog.near + (fog.far - fog.near) * HAZE_MATCH) / HAZE_FIT;
      }
      if (standsIn && (standsIn.version !== coveredAt || units.units.length !== coveredUnits)) {
        coveredAt = standsIn.version;
        coveredUnits = units.units.length;
        for (const u of units.units) u.covered = standsIn.covers(u.box);
      }
      units.update(camera);
      if (skirt) (skirt.material as THREE.MeshBasicMaterial).color.copy(haze.color.value);
    },
  };
}
