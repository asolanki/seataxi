import * as THREE from 'three';

/**
 * Seattle's sky: a gradient dome with a sun, cumulus, and the skyline's backdrop —
 * the Olympics across the Sound, Mount Rainier to the southeast, the Cascades east
 * and Mount Baker far north. Everything here follows the camera so it stays on the horizon.
 *
 * Mountain heights are exaggerated ~1.5x over true angular size so they read at game scale.
 */

const RADIUS = 2900;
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
}

function ridgeNoise(seed: number) {
  const peaks = Array.from({ length: 9 }, (_, i) => {
    const s = Math.sin(seed * 12.9898 + i * 78.233) * 43758.5453;
    const r = s - Math.floor(s);
    const s2 = Math.sin(seed * 4.1 + i * 9.7) * 1373.1;
    return { at: (i + 0.5) / 9 + (r - 0.5) * 0.08, h: 0.55 + (s2 - Math.floor(s2)) * 0.45, w: 0.035 + r * 0.04 };
  });
  return (t: number) => {
    let h = 0.25 + 0.06 * Math.sin(t * 61 + seed) + 0.04 * Math.sin(t * 143 + seed * 2);
    for (const p of peaks) h = Math.max(h, p.h * (1 - Math.abs(t - p.at) / p.w));
    // Fade the range in and out at its ends.
    return h * THREE.MathUtils.smoothstep(t, 0, 0.08) * (1 - THREE.MathUtils.smoothstep(t, 0.92, 1));
  };
}

const RANGES: Range[] = [
  // Olympics across Puget Sound.
  { from: 238, to: 336, height: ((n) => (t: number) => 3.8 * n(t))(ridgeNoise(3.1)), snowline: 0.55, haze: 0.3, rock: ROCK },
  // Cascades, low and far to the east.
  { from: 28, to: 128, height: ((n) => (t: number) => 1.9 * n(t))(ridgeNoise(7.7)), snowline: 0.68, haze: 0.42, rock: ROCK },
  // Mount Rainier: one broad cone with a flattened summit. Glaciers cover the upper ~60%;
  // the lower slopes read blue-grey from Seattle.
  {
    from: 133, to: 163,
    height: (t) => 7.5 * Math.min(0.94, Math.pow(Math.max(0, 1 - Math.abs(t - 0.5) / 0.5), 1.35)) * (1 + 0.03 * Math.sin(t * 90)),
    snowline: 0.42, haze: 0.22, rock: new THREE.Color('#5d7088'),
  },
  // Forested foothills in front of Rainier and the south Cascades.
  {
    from: 112, to: 190, radius: RADIUS * 0.96,
    height: ((n) => (t: number) => 0.95 * n(t))(ridgeNoise(5.3)),
    snowline: 2, haze: 0.38, rock: new THREE.Color('#3f5a55'),
  },
  // Mount Baker, small and far north.
  { from: 351, to: 363, height: (t) => 2.2 * Math.pow(Math.max(0, 1 - Math.abs(t - 0.5) / 0.5), 1.5), snowline: 0.35, haze: 0.5, rock: ROCK },
  // West Seattle and Magnolia: low green bluffs framing Elliott Bay.
  { from: 196, to: 238, height: (t) => 0.55 * (0.7 + 0.3 * Math.sin(t * 9)) * THREE.MathUtils.smoothstep(t, 0, 0.15) * (1 - THREE.MathUtils.smoothstep(t, 0.85, 1)), snowline: 2, haze: 0.18, rock: new THREE.Color('#4f6a52') },
  { from: 288, to: 318, height: (t) => 0.5 * THREE.MathUtils.smoothstep(t, 0, 0.3) * (1 - THREE.MathUtils.smoothstep(t, 0.7, 1)), snowline: 2, haze: 0.2, rock: new THREE.Color('#55705a') },
];

function mountainGeometry(): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const idx: number[] = [];
  const BASE = -40;
  for (const range of RANGES) {
    const steps = Math.max(8, Math.round((range.to - range.from) * 4));
    const radius = range.radius ?? RADIUS;
    const rock = range.rock.clone().lerp(HAZE, range.haze);
    const foot = rock.clone().lerp(HORIZON, 0.35);
    const snow = SNOW.clone().lerp(HORIZON, range.haze * 0.5);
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
      // Column: foot, rock top / snow start (two vertices for a crisp edge), summit.
      pos.push(x, BASE, z, x, snowAt, z, x, snowAt, z, x, Math.max(top, snowAt), z);
      const hasSnow = top > snowAt + 0.5;
      foot.toArray(col, col.length);
      rock.toArray(col, col.length);
      (hasSnow ? snow : rock).toArray(col, col.length);
      (hasSnow ? snow : rock).toArray(col, col.length);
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

function cloud(rnd: () => number, gradient: THREE.Texture, material: THREE.Material): THREE.Group {
  const group = new THREE.Group();
  const puffs = 5 + Math.floor(rnd() * 4);
  const geo = new THREE.IcosahedronGeometry(1, 1);
  for (let i = 0; i < puffs; i++) {
    const m = new THREE.Mesh(geo, material);
    const r = 40 + rnd() * 55;
    m.scale.set(r * 1.4, r * 0.75, r);
    m.position.set((i - puffs / 2) * 55 + rnd() * 30, rnd() * 25, rnd() * 50 - 25);
    group.add(m);
  }
  void gradient;
  return group;
}

export interface Sky {
  group: THREE.Group;
  update(camera: THREE.Camera, time: number): void;
  /** 0 = day, 1 = night (blue hour in between). */
  setNight(n: number): void;
  /**
   * 0 = clear, 1 = flat Seattle overcast: greys the dome to silver, puts out the sun disc and
   * hazes the mountains (Rainier mostly gone), and flattens the cumulus into bright grey puffs.
   */
  setOvercast(n: number): void;
}

const DAY = { top: new THREE.Color('#5f93c4'), mid: new THREE.Color('#9fc0dc'), horizon: HORIZON.clone(), sun: new THREE.Color('#fff1d6') };
const NIGHT_SKY = { top: new THREE.Color('#060b1f'), mid: new THREE.Color('#14213f'), horizon: new THREE.Color('#3a3961'), sun: new THREE.Color('#5d6a8e') };
const NIGHT_MOUNTAINS = new THREE.Color('#3f4868');
const NIGHT_CLOUD = new THREE.Color('#4a5270');
const NIGHT_CLOUD_EMISSIVE = new THREE.Color('#151a2c');
const DAY_CLOUD_EMISSIVE = new THREE.Color('#6d7a88');
const WHITE = new THREE.Color('#ffffff');

/** Overcast deck: lighter at the horizon, a shade darker overhead, like a low ceiling. */
const OVERCAST_DAY = {
  top: new THREE.Color('#8e979e'), mid: new THREE.Color('#99a2a9'), horizon: new THREE.Color('#a7afb5'),
  sun: new THREE.Color('#c3c9ce'), cloud: new THREE.Color('#e3e8ec'), emissive: new THREE.Color('#b3bcc4'),
};
const OVERCAST_NIGHT = {
  top: new THREE.Color('#22272e'), mid: new THREE.Color('#2a3037'), horizon: new THREE.Color('#333a42'),
  sun: new THREE.Color('#3a4148'), cloud: new THREE.Color('#4b535c'), emissive: new THREE.Color('#2c333a'),
};

export function createSky(sunDir: THREE.Vector3, gradient: THREE.Texture): Sky {
  const group = new THREE.Group();

  const dome = new THREE.Mesh(
    new THREE.SphereGeometry(RADIUS + 80, 32, 16),
    new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: {
        top: { value: DAY.top.clone() },
        mid: { value: DAY.mid.clone() },
        horizon: { value: DAY.horizon.clone() },
        sunDir: { value: sunDir },
        sunColor: { value: DAY.sun.clone() },
      },
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 top, mid, horizon, sunDir, sunColor;
        varying vec3 vDir;
        void main() {
          float h = vDir.y;
          vec3 col = mix(horizon, mid, smoothstep(-0.02, 0.18, h));
          col = mix(col, top, smoothstep(0.18, 0.75, h));
          float s = max(dot(normalize(vDir), normalize(sunDir)), 0.0);
          col += sunColor * (0.35 * pow(s, 10.0) + 0.6 * smoothstep(0.9993, 0.9996, s));
          gl_FragColor = vec4(col, 1.0);
          #include <colorspace_fragment>
        }`,
    }),
  );
  dome.renderOrder = -10;
  dome.frustumCulled = false;
  group.add(dome);

  // Alpha-faded rather than tinted when overcast: the ridge dissolves into the grey dome.
  const mountains = new THREE.Mesh(mountainGeometry(), new THREE.MeshBasicMaterial({ vertexColors: true, fog: false, side: THREE.DoubleSide, transparent: true, depthWrite: false }));
  mountains.renderOrder = -9;
  mountains.frustumCulled = false;
  group.add(mountains);

  // A handful of fair-weather cumulus, lit with the same toon ramp as the city.
  const cloudMat = new THREE.MeshToonMaterial({ color: '#ffffff', emissive: '#6d7a88', gradientMap: gradient, fog: false });
  const clouds = new THREE.Group();
  let seed = 7;
  const rnd = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  for (let i = 0; i < 14; i++) {
    const c = cloud(rnd, gradient, cloudMat);
    const a = rnd() * Math.PI * 2;
    const r = 1600 + rnd() * 1000;
    c.position.set(Math.cos(a) * r, 480 + rnd() * 380, Math.sin(a) * r);
    c.rotation.y = rnd() * Math.PI;
    clouds.add(c);
  }
  group.add(clouds);

  const u = (dome.material as THREE.ShaderMaterial).uniforms;
  const mountainMat = mountains.material as THREE.MeshBasicMaterial;
  let night = 0;
  let overcast = 0;
  // Overcast colours depend on the hour: a flat white ceiling by day, a dark lid at night.
  const grey = new THREE.Color();
  const greyAt = (day: THREE.Color, dark: THREE.Color) => grey.copy(day).lerp(dark, night);
  function apply() {
    u.top.value.lerpColors(DAY.top, NIGHT_SKY.top, night).lerp(greyAt(OVERCAST_DAY.top, OVERCAST_NIGHT.top), overcast);
    u.mid.value.lerpColors(DAY.mid, NIGHT_SKY.mid, night).lerp(greyAt(OVERCAST_DAY.mid, OVERCAST_NIGHT.mid), overcast);
    u.horizon.value.lerpColors(DAY.horizon, NIGHT_SKY.horizon, night).lerp(greyAt(OVERCAST_DAY.horizon, OVERCAST_NIGHT.horizon), overcast);
    // The sun disc and its glow go out behind the deck.
    u.sunColor.value.lerpColors(DAY.sun, NIGHT_SKY.sun, night).lerp(greyAt(OVERCAST_DAY.sun, OVERCAST_NIGHT.sun), overcast).multiplyScalar(1 - 0.85 * overcast);
    // Rainier and the Olympics fade into the haze: mostly gone at full overcast.
    mountainMat.color.lerpColors(WHITE, NIGHT_MOUNTAINS, night);
    mountainMat.opacity = 1 - 0.88 * overcast;
    // Cumulus flatten into bright grey puffs lit from everywhere at once.
    cloudMat.color.lerpColors(WHITE, NIGHT_CLOUD, night).lerp(greyAt(OVERCAST_DAY.cloud, OVERCAST_NIGHT.cloud), overcast);
    cloudMat.emissive.lerpColors(DAY_CLOUD_EMISSIVE, NIGHT_CLOUD_EMISSIVE, night).lerp(greyAt(OVERCAST_DAY.emissive, OVERCAST_NIGHT.emissive), overcast);
  }
  apply();
  return {
    setNight(n) {
      night = n;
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
    },
  };
}
