import * as THREE from 'three';
import { NIGHT } from './materials';

/**
 * Elliott Bay and the lakes: depth-tinted, toon-shaded water with animated shoreline foam and
 * sun glints. Depth comes from the terrain heightmap, so foam hugs the real seawall and pier line.
 */

export const WATER_LEVEL = 0.8;
/** The flat bay floor the map build lays under Elliott Bay (scripts/lib/mapdata.ts SEABED). */
const SEABED_FLOOR = -3;

export interface Water {
  /** Elliott Bay, at sea level. */
  mesh: THREE.Mesh;
  /** Lake Union and Portage Bay at lake level, when the map has lake polygons; null otherwise. */
  lake: THREE.Mesh | null;
  update(time: number): void;
}

/** Rings of [x, z] meters, as the map build writes them into map.json. */
export type LakeRing = readonly (readonly [number, number])[];

export function createWater(
  heights: Float32Array,
  terrain: { cols: number; rows: number; cell: number; x0: number; z0: number },
  sunDir: THREE.Vector3,
  horizon: THREE.Color,
  lakes: readonly LakeRing[] = [],
  lakeLevel = 6.1,
): Water {
  const { cols, rows, cell, x0, z0 } = terrain;
  // Half-float so the heightmap is linearly filterable on every WebGL2 device.
  const half = new Uint16Array(heights.length);
  for (let i = 0; i < heights.length; i++) half[i] = THREE.DataUtils.toHalfFloat(heights[i]);
  const tex = new THREE.DataTexture(half, cols, rows, THREE.RedFormat, THREE.HalfFloatType);
  tex.magFilter = tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;

  const bounds = new THREE.Vector4(x0, z0, (cols - 1) * cell, (rows - 1) * cell);
  const material = waterMaterial(tex, bounds, WATER_LEVEL, 1, sunDir, horizon);
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(24000, 24000).rotateX(-Math.PI / 2), material);
  mesh.position.y = WATER_LEVEL;

  // The lakes share the shader and height texture with the bay; only the level and the
  // deep-water fallback differ. Their geometry is the OSM shoreline itself, so a lake that
  // crosses the playable map's edge continues over the far field without a surface seam.
  let lake: THREE.Mesh | null = null;
  let lakeMaterial: THREE.ShaderMaterial | null = null;
  if (lakes.length) {
    lakeMaterial = waterMaterial(tex, bounds, lakeLevel, 0, sunDir, horizon);
    lake = new THREE.Mesh(lakeGeometry(lakes, lakeLevel), lakeMaterial);
  }

  return {
    mesh,
    lake,
    update(time) {
      material.uniforms.time.value = time;
      if (lakeMaterial) lakeMaterial.uniforms.time.value = time;
    },
  };
}

/** Triangulate each lake ring into one flat surface at `level` meters, facing up. */
function lakeGeometry(rings: readonly LakeRing[], level: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const idx: number[] = [];
  for (const ring of rings) {
    if (ring.length < 3) continue;
    const base = pos.length / 3;
    for (const [x, z] of ring) pos.push(x, level, z);
    // ShapeUtils expects x/y; use z as y and reverse each triangle below to face +y.
    const tris = THREE.ShapeUtils.triangulateShape(ring.map(([x, z]) => new THREE.Vector2(x, z)), []);
    for (const [a, b, c] of tris) idx.push(base + a, base + c, base + b);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geometry.setIndex(idx);
  geometry.computeBoundingSphere();
  return geometry;
}

function waterMaterial(
  heightTex: THREE.DataTexture,
  bounds: THREE.Vector4,
  level: number,
  ocean: number,
  sunDir: THREE.Vector3,
  horizon: THREE.Color,
): THREE.ShaderMaterial {
  const material = new THREE.ShaderMaterial({
    fog: true,
    // The sea plane always faces up; the triangles of an OSM lake ring may come either way round.
    side: ocean ? THREE.FrontSide : THREE.DoubleSide,
    uniforms: THREE.UniformsUtils.merge([
      THREE.UniformsLib.fog,
      {
        tHeight: { value: null },
        bounds: { value: new THREE.Vector4() },
        level: { value: level },
        ocean: { value: ocean },
        time: { value: 0 },
        sunDir: { value: new THREE.Vector3() },
        horizon: { value: new THREE.Color() },
      },
    ]),
    vertexShader: /* glsl */ `
      varying vec3 vWorld;
      #include <fog_pars_vertex>
      void main() {
        vec4 world = modelMatrix * vec4(position, 1.0);
        vWorld = world.xyz;
        vec4 mvPosition = viewMatrix * world;
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */ `
      uniform sampler2D tHeight;
      uniform vec4 bounds;
      uniform float level, ocean, time;
      uniform vec3 sunDir, horizon;
      uniform float night;
      varying vec3 vWorld;
      #include <fog_pars_fragment>

      float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float noise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
      }

      void main() {
        vec2 uv = (vWorld.xz - bounds.xy) / bounds.zw;
        float inside = step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0);
        float ground = texture2D(tHeight, clamp(uv, 0.0, 1.0)).r;
        // The map's bay floor is a flat stand-in (the DEM has no bathymetry): wherever the ground
        // sits on it, the water is open Elliott Bay and reads deep, exactly like beyond the grid,
        // so the grid edge leaves no seam. Only real shore slopes get the shallow tint.
        float openBay = 1.0 - smoothstep(${SEABED_FLOOR.toFixed(1)} + 0.2, ${SEABED_FLOOR.toFixed(1)} + 1.2, ground);
        float seaDepth = mix(40.0, mix(level - ground, 40.0, openBay), inside);
        // Lake Union's surface sits ~5 m above the bay; its floor stand-in is deep, and beyond the
        // core grid the height texture clamps, so far lake water keeps the same deep tone.
        float lakeDepth = mix(9.0, max(level - ground, 0.0), inside);
        float depth = mix(lakeDepth, seaDepth, ocean);

        // Wave normal from two scrolling noise layers.
        vec2 p = vWorld.xz * 0.03;
        float e = 0.35;
        float t = time * 0.35;
        float n0 = noise(p + vec2(t, t * 0.6)) + 0.5 * noise(p * 2.3 - vec2(t * 0.8, -t));
        float nx = noise(p + vec2(e, 0) + vec2(t, t * 0.6)) + 0.5 * noise((p + vec2(e, 0)) * 2.3 - vec2(t * 0.8, -t));
        float nz = noise(p + vec2(0, e) + vec2(t, t * 0.6)) + 0.5 * noise((p + vec2(0, e)) * 2.3 - vec2(t * 0.8, -t));
        vec3 N = normalize(vec3((n0 - nx) * 0.55, 1.0, (n0 - nz) * 0.55));
        vec3 V = normalize(cameraPosition - vWorld);

        vec3 shallow = vec3(0.22, 0.46, 0.48);
        vec3 mid = vec3(0.10, 0.27, 0.36);
        vec3 deep = vec3(0.05, 0.16, 0.25);
        vec3 col = mix(shallow, mid, smoothstep(0.5, 4.0, depth));
        col = mix(col, deep, smoothstep(4.0, 22.0, depth));

        // Banded (toon) sky reflection at grazing angles.
        float fres = pow(1.0 - max(dot(N, V), 0.0), 4.0);
        // Night: the bay goes dark; what's left is the (night) sky it reflects.
        col *= mix(1.0, 0.3, night);
        col = mix(col, horizon * 0.8, floor(fres * 3.0) / 3.0 * 0.45);

        // Sun glints: hard-edged sparkles on wave crests.
        vec3 R = reflect(-normalize(sunDir), N);
        float glint = pow(max(dot(R, V), 0.0), 220.0);
        col += vec3(1.0, 0.95, 0.85) * step(0.35, glint) * 0.9 * (1.0 - night);

        // Shoreline foam: a wobbling white line where the water gets shallow.
        float wob = noise(vWorld.xz * 0.15 + time * 0.4) * 0.7;
        float foam = 1.0 - smoothstep(0.25, 0.55, depth - wob * 0.6);
        float ripple = step(0.5, fract((depth - time * 0.25) * 1.1 + wob)) * (1.0 - smoothstep(0.6, 2.2, depth));
        col = mix(col, vec3(0.93, 0.96, 0.96) * mix(1.0, 0.35, night), max(foam, ripple * 0.55) * inside);

        gl_FragColor = vec4(col, 1.0);
        #include <colorspace_fragment>
        #include <fog_fragment>
      }`,
  });
  material.uniforms.tHeight.value = heightTex;
  material.uniforms.bounds.value.copy(bounds);
  material.uniforms.sunDir.value = sunDir;
  material.uniforms.horizon.value = horizon;
  material.uniforms.night = NIGHT; // shared by reference with the buildings and lamps
  return material;
}
