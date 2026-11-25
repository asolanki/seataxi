import * as THREE from 'three';
import { LOOK, NIGHT, WET } from './materials';

/**
 * Elliott Bay and the lakes: depth-tinted, toon-shaded water with animated shoreline foam.
 * Depth comes from the terrain heightmap, so foam hugs the real seawall and pier line.
 *
 * The surface reflects a three-stop sky (horizon / mid / zenith) along the wave normal, with a
 * banded fresnel, a broken sun glint path, and warm city-light streaks on the horizon at night.
 * No reflection pass: the water is one draw call and a few noise octaves.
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
  shore: Uint8Array,
  terrain: { cols: number; rows: number; cell: number; x0: number; z0: number },
  shoreSpec: { base: number; step: number },
  sunDir: THREE.Vector3,
  horizon: THREE.Color,
  lakes: readonly LakeRing[] = [],
  lakeLevel = 6.1,
): Water {
  const { cols, rows, cell, x0, z0 } = terrain;
  // One byte per 2 m cell of shoreline height, `base + q * step` metres (see scripts/build-map.ts).
  // 8-bit is enough for depth tint and foam: 0.125 m steps against a 0.55 m foam band.
  const tex = new THREE.DataTexture(shore, cols, rows, THREE.RedFormat, THREE.UnsignedByteType);
  tex.magFilter = tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;

  const bounds = new THREE.Vector4(x0, z0, (cols - 1) * cell, (rows - 1) * cell);
  const material = waterMaterial(tex, bounds, shoreSpec, WATER_LEVEL, 1, sunDir, horizon);
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(24000, 24000).rotateX(-Math.PI / 2), material);
  mesh.position.y = WATER_LEVEL;

  // The lakes share the shader and height texture with the bay; only the level and the
  // deep-water fallback differ. Their geometry is the OSM shoreline itself, so a lake that
  // crosses the playable map's edge continues over the far field without a surface seam.
  let lake: THREE.Mesh | null = null;
  let lakeMaterial: THREE.ShaderMaterial | null = null;
  if (lakes.length) {
    lakeMaterial = waterMaterial(tex, bounds, shoreSpec, lakeLevel, 0, sunDir, horizon);
    lake = new THREE.Mesh(lakeGeometry(lakes, lakeLevel), lakeMaterial);
  }

  return {
    mesh,
    lake,
    update(time) {
      material.uniforms.time.value = time;
      material.uniforms.upgrade.value = LOOK.water;
      if (lakeMaterial) {
        lakeMaterial.uniforms.time.value = time;
        lakeMaterial.uniforms.upgrade.value = LOOK.water;
      }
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
  shoreSpec: { base: number; step: number },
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
        shore: { value: new THREE.Vector2(shoreSpec.base, shoreSpec.step) },
        level: { value: level },
        ocean: { value: ocean },
        time: { value: 0 },
        sunDir: { value: new THREE.Vector3() },
        horizon: { value: new THREE.Color() },
        upgrade: { value: 1 },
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
      uniform vec2 shore;
      uniform float level, ocean, time;
      uniform vec3 sunDir, horizon;
      uniform float night, wet, upgrade;
      varying vec3 vWorld;
      #include <fog_pars_fragment>

      float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float noise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
      }

      // Three octaves of drifting swell. The finest layer fades out with distance so the
      // horizon stays a clean line instead of a field of aliased sparkle.
      float swell(vec2 p, float t, float hf) {
        return noise(p * 0.14 + vec2(t * 0.5, t * 0.35))
          + 0.5 * noise(p * 0.4 - vec2(t * 0.8, -t * 0.5))
          + 0.24 * hf * noise(p * 1.1 + vec2(t * 1.6, -t * 1.1));
      }

      void main() {
        vec2 uv = (vWorld.xz - bounds.xy) / bounds.zw;
        float inside = step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0);
        float ground = texture2D(tHeight, clamp(uv, 0.0, 1.0)).r * 255.0 * shore.y + shore.x;
        // The map's bay floor is a flat stand-in (the DEM has no bathymetry): wherever the ground
        // sits on it, the water is open Elliott Bay and reads deep, exactly like beyond the grid,
        // so the grid edge leaves no seam. Only real shore slopes get the shallow tint.
        float openBay = 1.0 - smoothstep(${SEABED_FLOOR.toFixed(1)} + 0.2, ${SEABED_FLOOR.toFixed(1)} + 1.2, ground);
        float seaDepth = mix(40.0, mix(level - ground, 40.0, openBay), inside);
        // Lake Union's surface sits ~5 m above the bay; its floor stand-in is deep, and beyond the
        // core grid the height texture clamps, so far lake water keeps the same deep tone.
        float lakeDepth = mix(9.0, max(level - ground, 0.0), inside);
        float depth = mix(lakeDepth, seaDepth, ocean);

        vec3 V = normalize(cameraPosition - vWorld);
        float viewDist = length(cameraPosition - vWorld);
        float hf = 1.0 - smoothstep(55.0, 320.0, viewDist);

        // Wave normal from the three swell layers, sampled as a finite difference. Past ~320 m
        // the finest octave has already faded out and each swell is well under a pixel, so the
        // nine noise taps buy nothing: the surface stays flat and the far Sound is pure
        // reflection/foam. That is most of the screen in the Elliott Bay views.
        vec2 p = vWorld.xz;
        float e = 0.3;
        float t = time * 0.35;
        vec3 N = vec3(0.0, 1.0, 0.0);
        if (hf > 0.002) {
          float n0 = swell(p, t, hf);
          float nx = swell(p + vec2(e, 0.0), t, hf);
          float nz = swell(p + vec2(0.0, e), t, hf);
          N = normalize(vec3((n0 - nx) * 0.6, 1.0, (n0 - nz) * 0.6));
        }

        // Toon depth bands: harbour green in the shallows, deep Sound blue outside.
        vec3 shallow = vec3(0.14, 0.38, 0.41);
        vec3 mid = vec3(0.06, 0.21, 0.31);
        vec3 deep = vec3(0.025, 0.095, 0.17);
        vec3 col = mix(shallow, mid, smoothstep(0.5, 4.0, depth));
        col = mix(col, deep, smoothstep(4.0, 22.0, depth));
        col *= mix(1.0, 0.3, night);

        // Banded fresnel: the water reads as toon water, not glass. The sky reflection follows
        // the flat water plane (a clean gradient from horizon to foreground); the swell only
        // shimmers it a little, so the surface never breaks into pale ice floes.
        float flatFres = pow(1.0 - max(V.y, 0.0), 4.5);
        float waveFres = pow(1.0 - max(dot(N, V), 0.0), 4.5);
        float fres = mix(flatFres, waveFres, 0.3);
        if (upgrade < 0.5) {
          // The original look, kept as the A/B baseline: a single horizon tint at grazing angles.
          col = mix(col, horizon * 0.8, floor(fres * 3.0) / 3.0 * 0.45);
          vec3 Rs = reflect(-normalize(sunDir), N);
          float glint = pow(max(dot(Rs, V), 0.0), 220.0);
          col += vec3(1.0, 0.95, 0.85) * step(0.35, glint) * 0.9 * (1.0 - night);
        } else {
          // Reflected sky, evaluated from the reflection direction through the town's three-stop
          // gradient. The horizon colour is shared with the fog and the scene background. The
          // flat plane drives the gradient; the swell only perturbs the glint below, so the
          // reflection stays a clean band instead of breaking into pale patches on the crests.
          vec3 R = reflect(-V, N);
          vec3 Rsky = reflect(-V, vec3(0.0, 1.0, 0.0));
          float up = clamp(Rsky.y, 0.0, 1.0);
          vec3 topSky = mix(vec3(0.055, 0.19, 0.40), vec3(0.005, 0.012, 0.038), night);
          vec3 midSky = mix(vec3(0.29, 0.47, 0.66), vec3(0.02, 0.045, 0.11), night);
          // Rain greys the dome; the reflection should match the lid above, not the clear sky.
          topSky = mix(topSky, horizon * 0.8, wet * 0.85);
          midSky = mix(midSky, horizon * 0.92, wet * 0.85);
          vec3 skyRef = mix(horizon, midSky, smoothstep(0.0, 0.18, up));
          skyRef = mix(skyRef, topSky, smoothstep(0.18, 0.6, up));

          // Warm horizon colours: sun-side peach by day, the city's sodium glow at night.
          vec2 az = normalize(V.xz + vec2(1e-5, 0.0));
          float sunSide = max(dot(az, normalize(sunDir.xz)), 0.0);
          skyRef += vec3(1.0, 0.68, 0.42) * pow(sunSide, 6.0) * pow(1.0 - up, 5.0) * 0.10 * (1.0 - night);
          float cityBand = (1.0 - smoothstep(0.0, 0.16, up)) * night * (1.0 - wet * 0.7);
          float cityClump = 0.55 + 0.45 * noise(vec2(p.x * 0.012, p.y * 0.012) + time * 0.05);
          skyRef += vec3(1.0, 0.47, 0.18) * cityBand * cityClump * 0.10;

          float refl = smoothstep(0.12, 0.9, fres);
          float banded = floor(refl * 3.0 + 0.5) / 3.0;
          col = mix(col, skyRef, mix(refl, banded, 0.25) * 0.72);

          // Sun glint: a broken path of hard sparkles on wave crests, cool moon-path at night.
          vec3 sunTint = mix(vec3(1.0, 0.87, 0.63), vec3(0.62, 0.73, 1.0), night) * (1.0 - wet * 0.7);
          float sunDot = max(dot(R, normalize(sunDir)), 0.0);
          float sparkle = step(0.55, noise(p * 1.7 + vec2(time * 0.6, -time * 0.4)));
          float glint = pow(sunDot, 260.0) * sparkle;
          // The path is broad near the camera and narrows toward the sun.
          float path = pow(max(dot(-az, normalize(sunDir.xz)), 0.0), 3.0);
          col += sunTint * (glint * 1.5 + pow(sunDot, 24.0) * 0.035) * (0.45 + 0.55 * path) * (1.0 - night * 0.75);

          // Night city glitter: warm windows shivering on the low water.
          float cityGlint = step(0.965, noise(vec2(p.x * 0.08, p.y * 0.5) + vec2(time * 0.15, 0.0)));
          col += vec3(1.0, 0.52, 0.2) * cityGlint * night * (1.0 - smoothstep(0.02, 0.22, up)) * 0.55;

          // A calm Sound: no scattered whitecaps by day, only the shoreline foam below. The
          // swell still breaks the sun into sparkles and keeps the reflection from looking glassy.
        }

        // Shoreline foam: a wobbling white line where the water gets shallow.
        float wob = noise(p * 0.15 + time * 0.4) * 0.7;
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
  material.uniforms.wet = WET;
  return material;
}
