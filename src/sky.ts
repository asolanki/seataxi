import * as THREE from 'three';
import { LOOK } from './materials';

/**
 * Seattle's sky: a gradient dome with a sun, cumulus, and the skyline's backdrop —
 * the Olympics across the Sound, Mount Rainier to the southeast, the Cascades east
 * and Mount Baker far north. Everything here follows the camera so it stays on the horizon.
 *
 * The ranges are exaggerated over their true angular size so they read at game scale. Rainier
 * stands at its true bearing at 1.5x its true size, scaled evenly (as a longer lens sees it, and
 * as Seattle remembers it): a broad ~4.5 degree wedge of the southeast sky. The ridges are baked
 * with a sun-facing light so the range has depth instead of reading as a white sawtooth; the cloud
 * deck is one instanced mesh with a toon top/underside split. `daylight` is the time of day the
 * whole scene is lit by, sunset shifts' low sun included.
 */

const RADIUS = 2900;
/**
 * The painted ranges stand beyond every real surface (the horizon ring reaches ~35 km) and
 * inside the camera's far plane (60 km). They are transparent (they fade in overcast), so
 * they draw after the opaque world: nearer than the real far shore, they would paint over it.
 * Heights are elevation angles, so the distance does not change how big they look.
 */
const MOUNTAIN_RADIUS = 55000;
/** How far below the horizon (degrees) each range's foot reaches, so it never shows a gap. */
const FOOT_DIP = 0.79;
const HORIZON = new THREE.Color('#d9e3ea');
const HAZE = new THREE.Color('#9fb2c4');
const ROCK = new THREE.Color('#5f7892');
const SNOW = new THREE.Color('#f4f6f7');

/** Compass bearing (degrees, 0 = north, 90 = east) to a horizontal unit vector in map space. */
const bearing = (deg: number) => {
  const r = THREE.MathUtils.degToRad(deg);
  return new THREE.Vector2(Math.sin(r), -Math.cos(r));
};

interface Range {
  from: number;
  to: number;
  /** Peak elevation angle in degrees. */
  height: (t: number) => number;
  snowline: number; // fraction of local height where snow starts (>1: none)
  haze: number; // 0..1 blend toward the horizon color (distance)
  rock: THREE.Color;
  /** Distance from the camera; nearer ridges overlap the ones behind them. */
  radius?: number;
  /** A lone volcano: built as lit and shaded facets of a cone (coneFacets), not a ridge curtain. */
  cone?: boolean;
}

function ridgeNoise(seed: number) {
  // More, narrower peaks than the old 9: the Olympics are a dense row of summits, not
  // a row of triangles.
  const peaks = Array.from({ length: 13 }, (_, i) => {
    const s = Math.sin(seed * 12.9898 + i * 78.233) * 43758.5453;
    const r = s - Math.floor(s);
    const s2 = Math.sin(seed * 4.1 + i * 9.7) * 1373.1;
    return { at: (i + 0.5) / 13 + (r - 0.5) * 0.06, h: 0.48 + (s2 - Math.floor(s2)) * 0.52, w: 0.024 + r * 0.036 };
  });
  return (t: number) => {
    let h = 0.16 + 0.05 * Math.sin(t * 61 + seed) + 0.035 * Math.sin(t * 143 + seed * 2) + 0.02 * Math.sin(t * 311 + seed * 3);
    for (const p of peaks) {
      const d = 1 - Math.abs(t - p.at) / p.w;
      if (d > 0) h = Math.max(h, p.h * Math.pow(d, 1.12));
    }
    // Fade the range in and out at its ends.
    return h * THREE.MathUtils.smoothstep(t, 0, 0.08) * (1 - THREE.MathUtils.smoothstep(t, 0.92, 1));
  };
}

/** Rainier is drawn this much bigger than its true angular size, evenly in height and width. */
const RAINIER_SCALE = 1.5;

const RANGES: Range[] = [
  // A faint, taller back ridge to the Olympics: the gaps in the near range show blue depth.
  { from: 228, to: 344, radius: MOUNTAIN_RADIUS * 1.02, height: ((n) => (t: number) => 4.5 * n(t))(ridgeNoise(2.3)), snowline: 0.6, haze: 0.55, rock: ROCK },
  // Olympics across Puget Sound.
  { from: 238, to: 336, height: ((n) => (t: number) => 3.8 * n(t))(ridgeNoise(3.1)), snowline: 0.55, haze: 0.3, rock: ROCK },
  // Cascades, low and far to the east.
  { from: 28, to: 128, height: ((n) => (t: number) => 1.9 * n(t))(ridgeNoise(7.7)), snowline: 0.68, haze: 0.42, rock: ROCK },
  // Mount Rainier, 94 km off at bearing 153 from downtown. True to life 4,392 m stands ~3 degrees
  // over the skyline's haze (3.4 over the true horizon, which the far field's haze band covers) and
  // its massif spans ~20 degrees before the foothills take it; drawn 1.5x that, height and width
  // alike (RAINIER_SCALE), so it is as big as it reads from the street. One broad cone, concave
  // flanks flaring to a wide foot, under a flat summit dome; Point Success a shoulder on its right,
  // Little Tahoma a spur down the left (east) flank. Glaciers cover the upper ~60%; the lower
  // slopes read blue-grey from Seattle.
  {
    from: 152.7 - 10 * RAINIER_SCALE, to: 152.7 + 10 * RAINIER_SCALE, cone: true,
    height: (t) => {
      const bump = (at: number, w: number) => Math.max(0, 1 - Math.abs(t - at) / w);
      const flank = Math.pow(Math.max(0, 1 - Math.abs(t - 0.5) / 0.5), 1.3);
      return 3.4 * RAINIER_SCALE * (Math.min(1, flank * 1.1) + 0.035 * bump(0.565, 0.05) + 0.03 * bump(0.35, 0.03));
    },
    snowline: 0.42, haze: 0.18, rock: new THREE.Color('#5d7088'),
  },
  // Mount Baker, small and far north.
  { from: 351, to: 363, cone: true, height: (t) => 2.2 * Math.pow(Math.max(0, 1 - Math.abs(t - 0.5) / 0.5), 1.5), snowline: 0.35, haze: 0.5, rock: ROCK },
  // West Seattle, Magnolia and the foothills in front of Rainier are no longer painted here:
  // the far field and its horizon ring now carry the real terrain for them, right down to the
  // waterline. A painted ridge in front would read as a second, doubled skyline.
];

/** Sun-facing rock/snow tints, so the ridges catch the afternoon light instead of going flat. */
const ROCK_LIT = new THREE.Color('#c49b74');
const SNOW_LIT = new THREE.Color('#ffe3c2');
const SNOW_SHADE = new THREE.Color('#b3c4da');
const sunAzimuth = new THREE.Vector2();

/** Facets across and up a volcano: enough to read as low-poly flanks, few enough to stay flat. */
const CONE_COLUMNS = 40;
const CONE_ROWS = 12;
/** Flank steepness (rad) the facets are shaded as: steeper than the real ~30 deg, like the heights. */
const CONE_SLOPE = 0.7;
/** Sun-facing amount (n.l) above which a facet takes the lit tone, and below which the shade. */
const CONE_LIT = 0.5;
const CONE_SHADE = 0.18;
const hash = (a: number, b: number) => {
  const s = Math.sin(a * 12.9898 + b * 78.233) * 43758.5453;
  return s - Math.floor(s);
};

/**
 * A volcano as flat-coloured triangles over a jittered grid on its silhouette, each toon-shaded by
 * the normal it would have on a cone (sun-side flank lit, the far flank in blue shade) with snow
 * above a ragged glacier line and haze toward the foot. Every colour is per facet, so the face
 * has no column banding.
 */
function coneFacets(range: Range, base: number, sunDir: THREE.Vector3, pos: number[], col: number[], idx: number[]) {
  const radius = range.radius ?? MOUNTAIN_RADIUS;
  const top = (t: number) => radius * Math.tan(THREE.MathUtils.degToRad(range.height(t)));
  const peak = top(0.5) - base;
  const rock = range.rock.clone().lerp(HAZE, range.haze);
  const snow = SNOW.clone().lerp(HORIZON, range.haze * 0.5);
  const tones = [
    [rock.clone().multiplyScalar(0.74), rock.clone(), rock.clone().lerp(ROCK_LIT, 0.34)],
    [snow.clone().lerp(SNOW_SHADE, 0.55), snow.clone().lerp(SNOW_SHADE, 0.18), snow.clone().lerp(SNOW_LIT, 0.36)],
  ];
  // Grid vertices: interior ones jitter so the facets are irregular; the top row is the silhouette.
  const grid: [number, number][] = [];
  for (let i = 0; i <= CONE_COLUMNS; i++) {
    for (let j = 0; j <= CONE_ROWS; j++) {
      const inner = i > 0 && i < CONE_COLUMNS && j > 0 && j < CONE_ROWS;
      const t = (i + (inner ? (hash(i, j) - 0.5) * 0.6 : 0)) / CONE_COLUMNS;
      const f = (j + (inner ? (hash(j + 17, i) - 0.5) * 0.5 : 0)) / CONE_ROWS;
      grid.push([t, base + (top(t) - base) * f]);
    }
  }
  const tangent = new THREE.Vector2();
  const n = new THREE.Vector3();
  const tone = new THREE.Color();
  const facet = (a: [number, number], b: [number, number], c: [number, number], seed: number) => {
    const t = (a[0] + b[0] + c[0]) / 3;
    const rise = THREE.MathUtils.clamp(((a[1] + b[1] + c[1]) / 3 - base) / peak, 0, 1);
    // Across the cone at this height: -1 its left edge, +1 its right, with a little facet jitter.
    const r = THREE.MathUtils.clamp((t - 0.5) / (0.5 * Math.max(0.12, 1 - rise * 0.94)) + (hash(seed, 3) - 0.5) * 0.3, -1, 1);
    const deg = range.from + (range.to - range.from) * t;
    const d = bearing(deg);
    tangent.set(-d.y, d.x); // toward increasing bearing: the viewer's right
    const out = Math.sqrt(1 - r * r);
    const s = Math.sin(CONE_SLOPE);
    n.set((tangent.x * r - d.x * out) * s, Math.cos(CONE_SLOPE), (tangent.y * r - d.y * out) * s);
    const lit = n.dot(sunDir);
    const step = lit > CONE_LIT ? 2 : lit > CONE_SHADE ? 1 : 0;
    // Glaciers reach down the gullies: a few long tongues, roughened per pair of facet columns.
    const snowline = range.snowline - 0.12 * Math.max(0, Math.sin(t * 23 + range.from)) + (hash(Math.floor(t * CONE_COLUMNS * 0.5), 5) - 0.5) * 0.08;
    tone.copy(tones[rise > snowline ? 1 : 0][step]).lerp(HORIZON, Math.min(0.5, range.haze * 1.6) * (1 - rise) ** 2);
    const k = pos.length / 3;
    for (const [vt, vy] of [a, b, c]) {
      const v = bearing(range.from + (range.to - range.from) * vt);
      pos.push(v.x * radius, vy, v.y * radius);
      tone.toArray(col, col.length);
    }
    idx.push(k, k + 1, k + 2);
  };
  const at = (i: number, j: number) => grid[i * (CONE_ROWS + 1) + j];
  for (let i = 0; i < CONE_COLUMNS; i++) {
    for (let j = 0; j < CONE_ROWS; j++) {
      facet(at(i, j), at(i + 1, j), at(i + 1, j + 1), i * 64 + j * 2);
      facet(at(i, j), at(i + 1, j + 1), at(i, j + 1), i * 64 + j * 2 + 1);
    }
  }
}

function mountainGeometry(sunDir: THREE.Vector3): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const idx: number[] = [];
  const BASE = -MOUNTAIN_RADIUS * Math.tan(THREE.MathUtils.degToRad(FOOT_DIP));
  sunAzimuth.set(sunDir.x, sunDir.z).normalize();
  const tint = new THREE.Color();
  for (const range of RANGES) {
    if (range.cone) {
      coneFacets(range, BASE, sunDir, pos, col, idx);
      continue;
    }
    const steps = Math.max(14, Math.round((range.to - range.from) * 7));
    const radius = range.radius ?? MOUNTAIN_RADIUS;
    const rock = range.rock.clone().lerp(HAZE, range.haze);
    const rockLit = rock.clone().lerp(ROCK_LIT, 0.34);
    const rockShade = rock.clone().multiplyScalar(0.7);
    const foot = rock.clone().lerp(HORIZON, 0.35);
    const snow = SNOW.clone().lerp(HORIZON, range.haze * 0.5);
    const snowLit = snow.clone().lerp(SNOW_LIT, 0.36);
    const snowShade = snow.clone().lerp(SNOW_SHADE, 0.42);
    const start = pos.length / 3;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const d = bearing(range.from + (range.to - range.from) * t);
      const top = radius * Math.tan(THREE.MathUtils.degToRad(range.height(t)));
      // Ragged snow edge: glaciers reach down the gullies.
      const snowline = range.snowline + 0.07 * Math.sin(t * 47 + range.from) + 0.04 * Math.sin(t * 131);
      const snowAt = Math.min(top, BASE + (top - BASE) * snowline);
      const x = d.x * radius;
      const z = d.y * radius;
      // The ridge's inward face, lit by how much it turns toward the sun; a slow flank
      // variation suggests the gullies between summits.
      const facing = THREE.MathUtils.clamp((-d.x * sunAzimuth.x - d.y * sunAzimuth.y) * 0.5 + 0.5, 0, 1);
      const flank = 0.88 + 0.12 * Math.sin(t * 41 + range.from * 0.7) * Math.sin(t * 9 + range.from);
      tint.copy(rockShade).lerp(rockLit, facing).multiplyScalar(flank);
      // Column: foot, rock top / snow start (two vertices for a crisp edge), summit.
      pos.push(x, BASE, z, x, snowAt, z, x, snowAt, z, x, Math.max(top, snowAt), z);
      const hasSnow = top > snowAt + 0.5;
      foot.toArray(col, col.length);
      tint.toArray(col, col.length);
      tint.copy(hasSnow ? snowShade : rockShade).lerp(hasSnow ? snowLit : rockLit, facing).multiplyScalar(flank);
      tint.toArray(col, col.length);
      tint.toArray(col, col.length);
    }
    for (let i = 0; i < steps; i++) {
      const a = start + i * 4;
      const b = a + 4;
      idx.push(a, b, b + 1, a, b + 1, a + 1); // foot → rock line
      idx.push(a + 2, b + 2, b + 3, a + 2, b + 3, a + 3); // snow → summit
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  geo.setIndex(idx);
  return geo;
}

/** All cumulus puffs in one instanced draw, with a toon lit-top / cool-underside shader. */
function cloudDeck(sunDir: THREE.Vector3): { mesh: THREE.InstancedMesh; material: THREE.ShaderMaterial } {
  const geo = new THREE.IcosahedronGeometry(1, 1);
  const material = new THREE.ShaderMaterial({
    fog: false,
    uniforms: {
      litColor: { value: new THREE.Color('#fffaf2') },
      shadeColor: { value: new THREE.Color('#b6c5d4') },
      rimColor: { value: new THREE.Color('#ffe1b0') },
      sunDir: { value: sunDir.clone() },
      upgrade: { value: 1 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vN;
      varying vec3 vW;
      void main() {
        vec4 world = modelMatrix * instanceMatrix * vec4(position, 1.0);
        vW = world.xyz;
        vN = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * world;
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 litColor, shadeColor, rimColor, sunDir;
      uniform float upgrade;
      varying vec3 vN;
      varying vec3 vW;
      void main() {
        vec3 n = normalize(vN);
        // Three-step toon ramp, like the city's lights.
        float ndl = dot(n, sunDir) * 0.5 + 0.5;
        float toon = smoothstep(0.42, 0.47, ndl) * 0.55 + smoothstep(0.62, 0.67, ndl) * 0.45;
        vec3 col = mix(shadeColor, litColor, toon);
        // Warm rim on the sun side: cumulus edges catch the late light.
        vec3 V = normalize(cameraPosition - vW);
        float rim = pow(1.0 - max(dot(n, V), 0.0), 2.4);
        vec3 sunAz = normalize(vec3(sunDir.x, 0.0, sunDir.z) + vec3(1e-4, 0.0, 0.0));
        vec3 viewAz = normalize(vec3(V.x, 0.0, V.z) + vec3(1e-4, 0.0, 0.0));
        float backLit = max(dot(sunAz, viewAz), 0.0);
        col = mix(col, rimColor, rim * (0.25 + 0.35 * backLit) * upgrade);
        gl_FragColor = vec4(col, 1.0);
        #include <colorspace_fragment>
      }`,
  });

  const mats: THREE.Matrix4[] = [];
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  const offset = new THREE.Vector3();
  let seed = 7;
  const rnd = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  for (let c = 0; c < 14; c++) {
    const a = rnd() * Math.PI * 2;
    const r = 1600 + rnd() * 1000;
    const cx = Math.cos(a) * r;
    const cz = Math.sin(a) * r;
    const cy = 480 + rnd() * 380;
    const puffs = 6 + Math.floor(rnd() * 4);
    const cloudYaw = rnd() * Math.PI;
    for (let i = 0; i < puffs; i++) {
      const t = i / Math.max(1, puffs - 1);
      // A domed cluster: a big centre, smaller shoulders, a flatter underside.
      const pa = t * Math.PI * 2 + cloudYaw;
      const radial = i === 0 ? 0 : (0.35 + rnd() * 0.5) * 95;
      offset.set(Math.cos(pa) * radial * 1.35, (rnd() - 0.42) * 26 + (i === 0 ? 10 : 0), Math.sin(pa) * radial);
      const size = (i === 0 ? 62 : 40) + rnd() * 34;
      pos.set(cx + offset.x, cy + offset.y, cz + offset.z);
      quat.setFromAxisAngle(new THREE.Vector3(0, 1, 0), pa);
      scale.set(size * 1.35, size * 0.72, size);
      mats.push(new THREE.Matrix4().compose(pos, quat, scale));
    }
  }
  const mesh = new THREE.InstancedMesh(geo, material, mats.length);
  for (let i = 0; i < mats.length; i++) mesh.setMatrixAt(i, mats[i]);
  mesh.instanceMatrix.needsUpdate = true;
  // The sky follows the camera and spans the horizon; culling the one cloud draw never helps.
  mesh.frustumCulled = false;
  return { mesh, material };
}

/** The afternoon sun of every fixed-light slot, from the southwest over the Sound (the moon at night). */
export const DAY_SUN = new THREE.Vector3(-0.62, 0.52, 0.58).normalize();
/** Where a sunset shift's sun goes down: mid-October, over the southern Olympics (compass bearing). */
const SUNSET_BEARING = 257;
/** Degrees the October sun sinks per clock minute around sunset at Seattle's latitude. */
const SINK_PER_MINUTE = 0.16;
/**
 * The key light stops sinking here while the disc goes on down: shadows are already ten times an
 * object's height, and a lower light would stretch the shadow map's texels past legibility.
 */
const LIGHT_FLOOR = 6;

/** The time of day as everything lit sees it (`daylight`). */
export interface Daylight {
  /** 0 = day, 1 = night (blue hour in between). */
  night: number;
  /** 0..1: a low warm sun: golden key light, cool shadow fill, windows and water catching it. */
  golden: number;
  /** 0..1: the sunset in the sky: a warm west, the Olympics in silhouette, Rainier in alpenglow. */
  afterglow: number;
  /** Toward the key light (unit). Written in place: the water and the clouds hold it by reference. */
  sun: THREE.Vector3;
  /** Toward the sun's disc (unit), which, unlike the light, sets. */
  disc: THREE.Vector3;
  /** 0..1: the key light's shadows, which go with the sun and come back with the moon. */
  shadow: number;
}

const toBearing = (out: THREE.Vector3, deg: number, elevation: number) => {
  const b = THREE.MathUtils.degToRad(deg);
  const e = THREE.MathUtils.degToRad(elevation);
  return out.set(Math.sin(b) * Math.cos(e), Math.sin(e), -Math.cos(b) * Math.cos(e));
};

/**
 * The light at `night` (0 day .. 1 night) under the fixed afternoon sun, or, on a sunset shift,
 * `toSunset` clock minutes before sunset (negative after): the sun sinks toward the Olympics,
 * the light warms and lengthens, the sky colours, the sun sets and dusk turns to night about an
 * hour later. Writes `out` (no allocation: called through a sunset shift).
 */
export function daylight(night: number, toSunset: number | null, out: Daylight): Daylight {
  if (toSunset === null) {
    out.night = night;
    out.golden = out.afterglow = 0;
    out.sun.copy(DAY_SUN);
    out.disc.copy(DAY_SUN);
    out.shadow = 1;
    return out;
  }
  const { smoothstep } = THREE.MathUtils;
  const elevation = toSunset * SINK_PER_MINUTE;
  out.golden = (1 - smoothstep(elevation, 10, 20)) * smoothstep(elevation, -1.5, 1.5);
  out.afterglow = (1 - smoothstep(elevation, 6, 16)) * (1 - smoothstep(-elevation, 3, 10));
  // Civil dusk (-6 deg) is blue hour; nautical (-12) is night.
  out.night = smoothstep(-elevation, -1, 11);
  toBearing(out.disc, SUNSET_BEARING, elevation);
  // Once it is dark the key light is the moon every night shares.
  toBearing(out.sun, SUNSET_BEARING, Math.max(elevation, LIGHT_FLOOR)).lerp(DAY_SUN, smoothstep(out.night, 0.6, 0.95)).normalize();
  out.shadow = Math.max(smoothstep(elevation, -1, 3), smoothstep(out.night, 0.85, 1));
  return out;
}

export interface Sky {
  group: THREE.Group;
  update(camera: THREE.Camera, time: number): void;
  /** The time of day: dome, sun disc, mountains and cumulus (see `daylight`). */
  setDaylight(light: Daylight): void;
  /**
   * 0 = clear, 1 = flat Seattle overcast: greys the dome to a softly textured silver lid (sodium
   * grey at night), puts out the sun disc, hides the mountains and melts the cumulus into the deck.
   */
  setOvercast(n: number): void;
}

const DAY = { top: new THREE.Color('#3d77ad'), mid: new THREE.Color('#8fb9d8'), horizon: HORIZON.clone(), sun: new THREE.Color('#fff1d6') };
/** Sunset: a deeper zenith, a pale gold middle, a peach horizon and an orange sun. */
const SUNSET = { top: new THREE.Color('#33639b'), mid: new THREE.Color('#a9bccb'), horizon: new THREE.Color('#efd2b4'), sun: new THREE.Color('#ffb25e') };
const NIGHT_SKY = { top: new THREE.Color('#050a1a'), mid: new THREE.Color('#101c38'), horizon: new THREE.Color('#3a3961'), sun: new THREE.Color('#aec2f0') };
const DAY_WARM = new THREE.Color('#ffcf9e');
/** The west at sunset, and the pink band (the Earth's shadow's rim) low in the east opposite it. */
const SUNSET_WARM = new THREE.Color('#ff9a4d');
const SUNSET_BELT = new THREE.Color('#e7a6b2');
const NIGHT_CITY = new THREE.Color('#ff9a52');
const NIGHT_MOUNTAINS = new THREE.Color('#3f4868');
const WHITE = new THREE.Color('#ffffff');
/** Snow facing the setting sun goes pink; ranges against it stand as blue-violet silhouettes. */
const ALPENGLOW = new THREE.Color('#ffaca4');
const BACKLIT = new THREE.Color('#58607e');

/** Overcast deck: lighter at the horizon, a shade darker overhead, like a low ceiling. */
const OVERCAST_DAY = {
  top: new THREE.Color('#8e979e'), mid: new THREE.Color('#99a2a9'), horizon: new THREE.Color('#a7afb5'),
  sun: new THREE.Color('#c3c9ce'), cloud: new THREE.Color('#e3e8ec'), emissive: new THREE.Color('#b3bcc4'),
};
/** Night: the low deck glows sodium-grey with the city's light, warmest at the horizon. */
const OVERCAST_NIGHT = {
  top: new THREE.Color('#25252a'), mid: new THREE.Color('#302d2e'), horizon: new THREE.Color('#4d4642'),
  sun: new THREE.Color('#3a3836'), cloud: new THREE.Color('#4b4744'), emissive: new THREE.Color('#2c333a'),
};
/** Above this cover the deck is one flat lid: no cumulus or ridges left to draw. */
const LID = 0.97;
/** Cloud cover the mountains fade over (opacity): crisp below it, gone under a marine layer. */
const MOUNTAINS_FADE = [0.15, 0.75] as const;
/** Cover under which Rainier stands out clearly: "the mountain is out". */
export const MOUNTAIN_OUT_BELOW = 0.3;

export function createSky(sunDir: THREE.Vector3, _gradient: THREE.Texture): Sky {
  const group = new THREE.Group();

  const dome = new THREE.Mesh(
    new THREE.SphereGeometry(RADIUS + 80, 40, 20),
    new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: {
        top: { value: DAY.top.clone() },
        mid: { value: DAY.mid.clone() },
        horizon: { value: DAY.horizon.clone() },
        sunDir: { value: sunDir.clone() },
        sunColor: { value: DAY.sun.clone() },
        warmColor: { value: DAY_WARM.clone() },
        cityColor: { value: NIGHT_CITY.clone() },
        glow: { value: 1 },
        afterglow: { value: 0 },
        beltColor: { value: SUNSET_BELT.clone() },
        starAlpha: { value: 0 },
        cityAlpha: { value: 0 },
        upgrade: { value: 1 },
        cloudy: { value: 0 },
        drift: { value: 0 },
      },
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 top, mid, horizon, sunDir, sunColor, warmColor, cityColor, beltColor;
        uniform float glow, afterglow, starAlpha, cityAlpha, upgrade, cloudy, drift;
        varying vec3 vDir;
        float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float vnoise(vec2 p) {
          vec2 i = floor(p), f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
        }

        void main() {
          vec3 dir = normalize(vDir);
          float h = dir.y;
          vec3 col = mix(horizon, mid, smoothstep(-0.02, 0.18, h));
          col = mix(col, top, smoothstep(0.18, 0.75, h));

          vec3 sun = normalize(sunDir);
          vec2 az = normalize(dir.xz + vec2(1e-5, 0.0));
          float facing = max(dot(az, normalize(sun.xz)), 0.0);
          float low = 1.0 - smoothstep(-0.02, 0.34, h);
          // Afternoon warmth hugging the horizon on the sun's side, and a thin dusty band
          // all the way round so the land has something to fade into.
          col = mix(col, warmColor, pow(facing, 3.0) * low * 0.26 * upgrade * glow);
          col += warmColor * 0.05 * low * upgrade * glow;
          // Sunset: the west burns low down and the glow climbs round the sun; opposite it a pink
          // band sits just over the eastern horizon, the rim of the Earth's own shadow.
          if (afterglow > 0.002) {
            float west = pow(facing, 1.6) * (1.0 - smoothstep(-0.04, 0.42, h));
            col = mix(col, warmColor, west * afterglow * 0.8);
            float east = pow(max(-dot(az, normalize(sun.xz)), 0.0), 1.5);
            float belt = smoothstep(-0.02, 0.03, h) * (1.0 - smoothstep(0.04, 0.2, h));
            col = mix(col, beltColor, (0.35 + 0.65 * east) * belt * afterglow * 0.55);
          }

          // Sun: a soft halo plus a hard little disc. At night the same disc reads as a moon.
          float s = max(dot(dir, sun), 0.0);
          float halo = pow(s, 8.0) * 0.2 * (1.0 + 2.0 * afterglow) + pow(s, 48.0) * 0.32 + pow(s, 400.0) * 0.45;
          col += sunColor * halo * glow;
          float disc = smoothstep(0.9994, 0.9997, s);
          float ring = smoothstep(0.9985, 0.9990, s) * (1.0 - disc);
          col = mix(col, sunColor * 1.08, disc * glow);
          col += sunColor * ring * 0.16 * glow;

          // Stars: a hashed spherical grid, only when the sky is clear and fully dark.
          if (starAlpha > 0.002 && h > 0.02) {
            vec2 sp = vec2(atan(dir.z, dir.x), asin(clamp(h, -1.0, 1.0)));
            vec2 cell = floor(sp * vec2(70.0, 55.0));
            vec2 f = fract(sp * vec2(70.0, 55.0)) - 0.5;
            vec2 jitter = (vec2(hash(cell + 3.1), hash(cell + 7.7)) - 0.5) * 0.3;
            float star = step(0.972, hash(cell)) * (1.0 - smoothstep(0.03, 0.16, length(f - jitter)));
            float bright = 0.35 + 0.65 * hash(cell + 11.0);
            col += vec3(0.86, 0.92, 1.0) * star * bright * starAlpha * smoothstep(0.02, 0.22, h);
          }

          // City light on the low cloud: warm, uneven, heaviest just above the horizon. Unlike
          // the stars it survives the overcast — that is what a Seattle night actually looks like.
          float band = smoothstep(0.2, -0.02, h) * (1.0 - smoothstep(-0.06, 0.005, h));
          float clump = 0.55 + 0.45 * hash(vec2(floor(atan(dir.z, dir.x) * 20.0), 5.0));
          col += cityColor * band * clump * cityAlpha * 0.3 * upgrade;

          // Under a lid: a soft, slowly drifting cloud base instead of a flat fill (projected onto
          // a ceiling, so the texture shrinks into the distance), and the city's glow spread up
          // the underside of the deck at night.
          if (cloudy > 0.01) {
            vec2 cp = dir.xz / max(h, 0.08) * 1.3 + vec2(drift, drift * 0.4);
            float n = vnoise(cp) * 0.6 + vnoise(cp * 2.7 + 3.1) * 0.4;
            col *= 1.0 + (n - 0.5) * 0.16 * cloudy * smoothstep(0.03, 0.25, h);
            col += cityColor * smoothstep(0.6, 0.0, h) * cityAlpha * cloudy * 0.07 * upgrade;
          }

          gl_FragColor = vec4(col, 1.0);
          #include <colorspace_fragment>
        }`,
    }),
  );
  dome.renderOrder = -10;
  dome.frustumCulled = false;
  group.add(dome);

  // Alpha-faded rather than tinted when overcast: the ridge dissolves into the grey dome. At sunset
  // the snow facing away from the sun goes pink and the ranges against it stand in silhouette.
  const mountainMat = new THREE.ShaderMaterial({
    vertexColors: true,
    fog: false,
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: false,
    uniforms: {
      tint: { value: WHITE.clone() },
      opacity: { value: 1 },
      sunAz: { value: new THREE.Vector2(DAY_SUN.x, DAY_SUN.z).normalize() },
      afterglow: { value: 0 },
      alpenglow: { value: ALPENGLOW.clone() },
      backlit: { value: BACKLIT.clone() },
    },
    vertexShader: /* glsl */ `
      varying vec3 vColor;
      varying vec2 vAz;
      void main() {
        vColor = color;
        vAz = position.xz;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 tint, alpenglow, backlit;
      uniform vec2 sunAz;
      uniform float opacity, afterglow;
      varying vec3 vColor;
      varying vec2 vAz;
      void main() {
        float away = smoothstep(-0.3, 0.4, -dot(normalize(vAz), sunAz));
        vec3 col = mix(vColor, vColor * mix(backlit, alpenglow, away), afterglow);
        gl_FragColor = vec4(col * tint, opacity);
        #include <colorspace_fragment>
      }`,
  });
  const mountains = new THREE.Mesh(mountainGeometry(DAY_SUN), mountainMat);
  mountains.renderOrder = -9;
  mountains.frustumCulled = false;
  group.add(mountains);

  // One instanced draw for the whole fair-weather cumulus deck.
  const clouds = new THREE.Group();
  const deck = cloudDeck(sunDir);
  clouds.add(deck.mesh);
  group.add(clouds);

  const u = (dome.material as THREE.ShaderMaterial).uniforms;
  const mountainU = mountainMat.uniforms;
  const cloudU = deck.material.uniforms;
  let night = 0;
  let afterglow = 0;
  let overcast = 0;
  // Overcast colours depend on the hour: a flat white ceiling by day, a dark lid at night.
  const grey = new THREE.Color();
  const greyAt = (day: THREE.Color, dark: THREE.Color) => grey.copy(day).lerp(dark, night);
  const cloudLit = new THREE.Color();
  const cloudShade = new THREE.Color();
  const cloudRim = new THREE.Color();
  const CLOUD_LIT_SUNSET = new THREE.Color('#ffd2a6');
  const CLOUD_SHADE_SUNSET = new THREE.Color('#a49fbe');
  const CLOUD_RIM_SUNSET = new THREE.Color('#ff9a63');
  const CLOUD_LIT_DAY = new THREE.Color('#fffaf2');
  const CLOUD_LIT_NIGHT = new THREE.Color('#4a5270');
  const CLOUD_SHADE_DAY = new THREE.Color('#b6c5d4');
  const CLOUD_SHADE_NIGHT = new THREE.Color('#2a3147');
  const CLOUD_RIM_DAY = new THREE.Color('#ffe1b0');
  const CLOUD_RIM_NIGHT = new THREE.Color('#8a84b0');
  function apply() {
    // Day, through sunset, to night, then under however much cloud.
    u.top.value.lerpColors(DAY.top, SUNSET.top, afterglow).lerp(NIGHT_SKY.top, night).lerp(greyAt(OVERCAST_DAY.top, OVERCAST_NIGHT.top), overcast);
    u.mid.value.lerpColors(DAY.mid, SUNSET.mid, afterglow).lerp(NIGHT_SKY.mid, night).lerp(greyAt(OVERCAST_DAY.mid, OVERCAST_NIGHT.mid), overcast);
    u.horizon.value.lerpColors(DAY.horizon, SUNSET.horizon, afterglow).lerp(NIGHT_SKY.horizon, night).lerp(greyAt(OVERCAST_DAY.horizon, OVERCAST_NIGHT.horizon), overcast);
    // The sun disc and its glow go out behind the deck; at night it becomes the moon.
    u.sunColor.value.lerpColors(DAY.sun, SUNSET.sun, afterglow).lerp(NIGHT_SKY.sun, night).lerp(greyAt(OVERCAST_DAY.sun, OVERCAST_NIGHT.sun), overcast);
    // The sunset outlasts the light into blue hour: its warmth fades with the afterglow, not the night.
    u.warmColor.value.lerpColors(DAY_WARM, NIGHT_CITY, night).lerp(SUNSET_WARM, afterglow).multiplyScalar(1 - overcast);
    u.cityColor.value.copy(NIGHT_CITY);
    u.cityAlpha.value = night * (1 - 0.35 * overcast);
    // Broken cloud keeps its sun; a lid hides the disc and its halo completely.
    const lid = THREE.MathUtils.smoothstep(overcast, 0.55, 0.95);
    u.glow.value = (1 - 0.6 * overcast) * (1 - lid) * (1 - 0.35 * night);
    u.afterglow.value = afterglow * (1 - THREE.MathUtils.smoothstep(overcast, 0.2, 0.8));
    u.starAlpha.value = night * night * (1 - overcast);
    u.upgrade.value = LOOK.sky;
    u.cloudy.value = overcast;
    // Rainier and the Olympics fade into the haze: gone under a marine layer or a lid, crisp
    // through a sunbreak. A setting sun lights the snow pink.
    mountainU.tint.value.lerpColors(WHITE, NIGHT_MOUNTAINS, night);
    mountainU.afterglow.value = u.afterglow.value;
    mountainU.opacity.value = 1 - 0.97 * THREE.MathUtils.smoothstep(overcast, ...MOUNTAINS_FADE);
    mountains.visible = overcast < LID;
    // Cumulus flatten and cool at night; overcast pulls top and underside together, and a lid
    // melts them into the deck itself.
    const deckColor = greyAt(OVERCAST_DAY.cloud, OVERCAST_NIGHT.cloud);
    cloudLit.lerpColors(CLOUD_LIT_DAY, CLOUD_LIT_SUNSET, afterglow).lerp(CLOUD_LIT_NIGHT, night).lerp(deckColor, overcast * 0.8).lerp(u.mid.value, lid);
    cloudShade.lerpColors(CLOUD_SHADE_DAY, CLOUD_SHADE_SUNSET, afterglow).lerp(CLOUD_SHADE_NIGHT, night).lerp(deckColor, overcast * 0.8).lerp(u.mid.value, lid);
    cloudRim.lerpColors(CLOUD_RIM_DAY, CLOUD_RIM_SUNSET, afterglow).lerp(CLOUD_RIM_NIGHT, night).lerp(deckColor, overcast).lerp(u.mid.value, lid);
    cloudU.litColor.value.copy(cloudLit);
    cloudU.shadeColor.value.copy(cloudShade);
    cloudU.rimColor.value.copy(cloudRim);
    cloudU.upgrade.value = LOOK.sky;
    clouds.visible = overcast < LID;
  }
  apply();
  return {
    setDaylight(light) {
      night = light.night;
      afterglow = light.afterglow;
      u.sunDir.value.copy(light.disc);
      cloudU.sunDir.value.copy(light.sun);
      mountainU.sunAz.value.set(light.disc.x, light.disc.z).normalize();
      apply();
    },
    setOvercast(n) {
      overcast = n;
      apply();
    },
    group,
    update(camera, time) {
      group.position.set(camera.position.x, 0, camera.position.z);
      clouds.rotation.y = time * 0.004;
      u.drift.value = time * 0.012;
      // Cheap enough to poll every frame: the dev look gates and weather both feed the dome.
      u.upgrade.value = LOOK.sky;
      cloudU.upgrade.value = LOOK.sky;
    },
  };
}
