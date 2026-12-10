import * as THREE from 'three';
import { GOLDEN, LOOK, NIGHT, WET } from './materials';
import type { HeightCrop, StreamWorld } from './streamtiles';

/**
 * Elliott Bay and the lakes: depth-tinted, toon-shaded water with animated shoreline foam.
 * Depth comes from the terrain heights, so foam hugs the real seawall and pier line: 2 m shore
 * heights from the resident stream tiles in a fixed window around the camera, the whole-map
 * overview (map.bin's coarse shore grid) beyond it.
 *
 * The surface reflects a three-stop sky (horizon / mid / zenith) along the wave normal, with a
 * banded fresnel, a broken sun glint path, and warm city-light streaks on the horizon at night.
 * No reflection pass: the water is one draw call and a few noise octaves.
 */

export const WATER_LEVEL = 0.8;
/** The flat bay floor the map build lays under Elliott Bay (scripts/lib/mapdata.ts SEABED). */
const SEABED_FLOOR = -3;
/**
 * The 2 m shore window: DETAIL x DETAIL cells (one byte each, 4 MB, ~4.1 km square) around the
 * camera. A cell's texel is its index mod DETAIL, so moving the window only rewrites the strips
 * that enter it.
 */
const DETAIL = 2048;
/** The window recentres once the camera is this many cells (512 m) from its centre... */
const RECENTER = 256;
/** ... onto this lattice of cells, so a recentre writes whole strips. */
const SNAP = 64;
/** Cells per rewrite job: a fraction of a millisecond each. */
const JOB_CELLS = 32768;
/** Window rewriting per frame (ms); with the minimap's detail painting a frame stays under ~4 ms. */
const REWRITE_MS = 1;

export interface Water {
  /** Elliott Bay, at sea level. */
  mesh: THREE.Mesh;
  /** Lake Union and Portage Bay at lake level, when the map has lake polygons; null otherwise. */
  lake: THREE.Mesh | null;
  /** Animate, and keep the 2 m shoreline window around (x, z), the camera; call once per frame. */
  update(time: number, x: number, z: number): void;
  /** The shore bytes (a joined map's squares, from areas.bin) were filled in: upload them, rewrite the 2 m window. */
  overviewArrived(): void;
}

/** Rings of [x, z] meters, as the map build writes them into map.json. */
export type LakeRing = readonly (readonly [number, number])[];

interface Grid {
  cols: number;
  rows: number;
  cell: number;
  x0: number;
  z0: number;
}

/** Uniforms the bay and the lakes share by reference, so the moving window updates both. */
interface ShoreUniforms {
  /** The whole-map overview and its grid: vertex rect (x0, z0, width, depth) and texel counts. */
  tHeight: { value: THREE.DataTexture };
  bounds: { value: THREE.Vector4 };
  texel: { value: THREE.Vector2 };
  /** The 2 m window, the world rect it may be sampled in, and its world-to-uv map. */
  tDetail: { value: THREE.DataTexture };
  detailValid: { value: THREE.Vector4 };
  detailMap: { value: THREE.Vector4 };
}

/**
 * @param shore Whole-map shore bytes on `shoreGrid` (map.bin's overview): `base + q * step` metres.
 * @param terrain The 2 m lattice the tiles' crops sit on (meta.terrain); each crop carries its height quantization.
 * @param tiles The resident stream tiles, whose heights fill the 2 m window.
 * @param renderer Uploads the window's rewritten rects.
 * @param focus Where the window starts (the spawn).
 */
export function createWater(
  shore: Uint8Array,
  shoreGrid: Grid,
  terrain: Grid,
  shoreSpec: { base: number; step: number },
  tiles: Pick<StreamWorld, 'residentRasters' | 'onRasters'>,
  renderer: THREE.WebGLRenderer,
  focus: { x: number; z: number },
  sunDir: THREE.Vector3,
  horizon: THREE.Color,
  lakes: readonly LakeRing[] = [],
  lakeLevel = 6.1,
): Water {
  // 8-bit is enough for depth tint and foam: 0.125 m steps against a 0.55 m foam band.
  const overview = new THREE.DataTexture(shore, shoreGrid.cols, shoreGrid.rows, THREE.RedFormat, THREE.UnsignedByteType);
  overview.magFilter = overview.minFilter = THREE.LinearFilter;
  overview.needsUpdate = true;
  const detail = new ShoreWindow(shore, shoreGrid, terrain, shoreSpec, tiles, renderer, focus);
  const shared: ShoreUniforms = {
    tHeight: { value: overview },
    bounds: { value: new THREE.Vector4(shoreGrid.x0, shoreGrid.z0, (shoreGrid.cols - 1) * shoreGrid.cell, (shoreGrid.rows - 1) * shoreGrid.cell) },
    texel: { value: new THREE.Vector2(shoreGrid.cols, shoreGrid.rows) },
    tDetail: { value: detail.texture },
    detailValid: { value: detail.valid },
    detailMap: { value: detail.map },
  };

  const material = waterMaterial(shared, shoreSpec, WATER_LEVEL, 1, sunDir, horizon);
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(24000, 24000).rotateX(-Math.PI / 2), material);
  mesh.position.y = WATER_LEVEL;

  // The lakes share the shader and shore textures with the bay; only the level and the
  // deep-water fallback differ. Their geometry is the OSM shoreline itself, so a lake that
  // crosses the playable map's edge continues over the far field without a surface seam.
  let lake: THREE.Mesh | null = null;
  let lakeMaterial: THREE.ShaderMaterial | null = null;
  if (lakes.length) {
    lakeMaterial = waterMaterial(shared, shoreSpec, lakeLevel, 0, sunDir, horizon);
    lake = new THREE.Mesh(lakeGeometry(lakes, lakeLevel), lakeMaterial);
  }

  return {
    mesh,
    lake,
    update(time, x, z) {
      detail.update(x, z);
      material.uniforms.time.value = time;
      material.uniforms.upgrade.value = LOOK.water;
      if (lakeMaterial) {
        lakeMaterial.uniforms.time.value = time;
        lakeMaterial.uniforms.upgrade.value = LOOK.water;
      }
    },
    overviewArrived() {
      overview.needsUpdate = true;
      detail.refill();
    },
  };
}

/** A rect of 2 m cells to write: global cell indices, half-open, never across the texture's wrap. */
interface Job {
  c0: number;
  r0: number;
  c1: number;
  r1: number;
  /** Start from the overview (cells entering the window); otherwise only resident crops are written. */
  fill: boolean;
}

/**
 * The 2 m shore bytes around the camera, in a fixed DETAIL x DETAIL texture: each cell from a
 * resident tile's heights, or the overview (bilinear) where none is resident. Moving the window
 * and arriving tiles queue jobs of at most JOB_CELLS cells; each frame writes and uploads jobs for
 * REWRITE_MS. The shader samples it only inside `valid`, the cells already written for the
 * current window, and the overview elsewhere.
 */
class ShoreWindow {
  readonly texture: THREE.DataTexture;
  /** World rect (x0, z0, x1, z1) where every bilinear tap lands on a written cell. */
  readonly valid = new THREE.Vector4();
  /** uv = (xz - map.xy) * map.z + map.w: the cell's texel, wrapped by the sampler. */
  readonly map: THREE.Vector4;
  private readonly data = new Uint8Array(DETAIL * DETAIL);
  /** The same bytes as the upload source of `copyTextureToTexture`: never rendered, so never on the GPU. */
  private readonly staging: THREE.DataTexture;
  private readonly region = new THREE.Box2();
  private readonly at = new THREE.Vector2();
  /** Resident tiles' heights, by tile id. */
  private readonly crops = new Map<string, HeightCrop>();
  private readonly jobs: Job[] = [];
  private next = 0;
  /** Fill jobs of the current recentre still to run; its new cells become valid when none are left. */
  private filling = 0;
  /** The window's first cell, in global cell indices (x0 + c * cell). */
  private c0: number;
  private r0: number;

  constructor(
    private readonly overview: Uint8Array,
    private readonly grid: Grid,
    private readonly terrain: Grid,
    private readonly shoreSpec: { base: number; step: number },
    tiles: Pick<StreamWorld, 'residentRasters' | 'onRasters'>,
    private readonly renderer: THREE.WebGLRenderer,
    focus: { x: number; z: number },
  ) {
    this.texture = new THREE.DataTexture(this.data, DETAIL, DETAIL, THREE.RedFormat, THREE.UnsignedByteType);
    this.texture.magFilter = this.texture.minFilter = THREE.LinearFilter;
    this.texture.wrapS = this.texture.wrapT = THREE.RepeatWrapping;
    this.staging = new THREE.DataTexture(this.data, DETAIL, DETAIL, THREE.RedFormat, THREE.UnsignedByteType);
    this.map = new THREE.Vector4(terrain.x0, terrain.z0, 1 / (terrain.cell * DETAIL), 0.5 / DETAIL);
    // The first window is written whole while loading, and goes up with the texture's first upload.
    this.c0 = Math.round(((focus.x - terrain.x0) / terrain.cell - DETAIL / 2) / SNAP) * SNAP;
    this.r0 = Math.round(((focus.z - terrain.z0) / terrain.cell - DETAIL / 2) / SNAP) * SNAP;
    for (const r of tiles.residentRasters()) this.crops.set(r.id, r.heights);
    this.queue(this.c0, this.r0, this.c0 + DETAIL, this.r0 + DETAIL, true);
    for (const job of this.jobs) this.write(job, false);
    this.jobs.length = 0;
    this.filling = 0;
    this.setValid(this.c0, this.r0, this.c0 + DETAIL, this.r0 + DETAIL);
    this.texture.needsUpdate = true;
    tiles.onRasters((added, removed) => {
      // A released tile's cells keep its bytes: they are still the truth.
      for (const id of removed) this.crops.delete(id);
      for (const r of added) {
        const crop = r.heights;
        this.crops.set(r.id, crop);
        const c = Math.round((crop.x0 - terrain.x0) / terrain.cell);
        const row = Math.round((crop.z0 - terrain.z0) / terrain.cell);
        this.queue(c, row, c + crop.cols, row + crop.rows, false);
      }
    });
  }

  /** Follow the camera: recentre when it strays, then write queued jobs for REWRITE_MS. */
  update(x: number, z: number) {
    const { x0, z0, cell } = this.terrain;
    if (!this.filling) {
      const c = (x - x0) / cell;
      const r = (z - z0) / cell;
      if (Math.abs(c - this.c0 - DETAIL / 2) > RECENTER || Math.abs(r - this.r0 - DETAIL / 2) > RECENTER) this.recentre(c, r);
    }
    if (this.next >= this.jobs.length) return;
    const t0 = performance.now();
    do {
      const job = this.jobs[this.next++];
      this.write(job, true);
      if (job.fill && --this.filling === 0) this.setValid(this.c0, this.r0, this.c0 + DETAIL, this.r0 + DETAIL);
    } while (this.next < this.jobs.length && performance.now() - t0 < REWRITE_MS);
    if (this.next >= this.jobs.length) {
      this.jobs.length = 0;
      this.next = 0;
    }
  }

  /** Rewrite the whole window from the overview (and the resident crops over it). */
  refill() {
    this.queue(this.c0, this.r0, this.c0 + DETAIL, this.r0 + DETAIL, true);
  }

  /** Move the window over cell (c, r): cells both windows hold stay valid while the rest are written. */
  private recentre(c: number, r: number) {
    const pc = this.c0;
    const pr = this.r0;
    const nc = Math.round((c - DETAIL / 2) / SNAP) * SNAP;
    const nr = Math.round((r - DETAIL / 2) / SNAP) * SNAP;
    this.c0 = nc;
    this.r0 = nr;
    const ic0 = Math.max(pc, nc);
    const ic1 = Math.min(pc, nc) + DETAIL;
    const ir0 = Math.max(pr, nr);
    const ir1 = Math.min(pr, nr) + DETAIL;
    if (ic1 <= ic0 || ir1 <= ir0) {
      // A jump (teleport) past the whole window: the overview stands in until it is rewritten.
      this.setValid(0, 0, 0, 0);
      this.queue(nc, nr, nc + DETAIL, nr + DETAIL, true);
      return;
    }
    this.setValid(ic0, ir0, ic1, ir1);
    // The columns only the new window has, at its full height; then the rows it gained over the
    // columns both share.
    if (nc < pc) this.queue(nc, nr, pc, nr + DETAIL, true);
    else if (nc > pc) this.queue(pc + DETAIL, nr, nc + DETAIL, nr + DETAIL, true);
    if (nr < pr) this.queue(ic0, nr, ic1, pr, true);
    else if (nr > pr) this.queue(ic0, pr + DETAIL, ic1, nr + DETAIL, true);
  }

  /** Written cells [c0, c1) x [r0, r1) as the world rect the shader may sample (empty when c1 <= c0). */
  private setValid(c0: number, r0: number, c1: number, r1: number) {
    const { x0, z0, cell } = this.terrain;
    // A tap at cell coordinate c blends cells floor(c) and floor(c) + 1, both of which must be written.
    this.valid.set(x0 + c0 * cell, z0 + r0 * cell, x0 + (c1 - 1) * cell, z0 + (r1 - 1) * cell);
  }

  /** Queue cells [c0, c1) x [r0, r1) inside the window, cut at the texture's wrap and into JOB_CELLS jobs. */
  private queue(c0: number, r0: number, c1: number, r1: number, fill: boolean) {
    c0 = Math.max(c0, this.c0);
    r0 = Math.max(r0, this.r0);
    c1 = Math.min(c1, this.c0 + DETAIL);
    r1 = Math.min(r1, this.r0 + DETAIL);
    if (c1 <= c0 || r1 <= r0) return;
    // The window is DETAIL cells across, so each axis wraps at most once.
    const cWrap = Math.min(c1, (Math.floor(c0 / DETAIL) + 1) * DETAIL);
    const rWrap = Math.min(r1, (Math.floor(r0 / DETAIL) + 1) * DETAIL);
    for (const [a0, a1] of [[c0, cWrap], [cWrap, c1]]) {
      if (a1 <= a0) continue;
      const rows = Math.max(1, Math.floor(JOB_CELLS / (a1 - a0)));
      for (const [b0, b1] of [[r0, rWrap], [rWrap, r1]]) {
        for (let r = b0; r < b1; r += rows) {
          this.jobs.push({ c0: a0, r0: r, c1: a1, r1: Math.min(b1, r + rows), fill });
          if (fill) this.filling++;
        }
      }
    }
  }

  /**
   * Write a job's cells that are still in the window: the overview first when it fills, then every
   * resident crop over them; upload the rect unless the whole texture goes up anyway.
   */
  private write(job: Job, upload: boolean) {
    const c0 = Math.max(job.c0, this.c0);
    const r0 = Math.max(job.r0, this.r0);
    const c1 = Math.min(job.c1, this.c0 + DETAIL);
    const r1 = Math.min(job.r1, this.r0 + DETAIL);
    if (c1 <= c0 || r1 <= r0) return;
    const data = this.data;
    // The rect's first texel; a job never crosses the wrap.
    const t0 = ((c0 % DETAIL) + DETAIL) % DETAIL;
    const u0 = ((r0 % DETAIL) + DETAIL) % DETAIL;
    const { x0, z0, cell } = this.terrain;
    if (job.fill) {
      const g = this.grid;
      const src = this.overview;
      for (let r = r0; r < r1; r++) {
        const gz = (z0 + r * cell - g.z0) / g.cell;
        const fz = gz < 0 ? 0 : gz > g.rows - 1 ? g.rows - 1 : gz;
        const gr = Math.min(Math.floor(fz), g.rows - 2);
        const tz = fz - gr;
        let o = (u0 + r - r0) * DETAIL + t0;
        for (let c = c0; c < c1; c++, o++) {
          const gx = (x0 + c * cell - g.x0) / g.cell;
          const fx = gx < 0 ? 0 : gx > g.cols - 1 ? g.cols - 1 : gx;
          const gc = Math.min(Math.floor(fx), g.cols - 2);
          const tx = fx - gc;
          const k = gr * g.cols + gc;
          data[o] = (src[k] * (1 - tx) + src[k + 1] * tx) * (1 - tz) + (src[k + g.cols] * (1 - tx) + src[k + g.cols + 1] * tx) * tz + 0.5;
        }
      }
    }
    for (const crop of this.crops.values()) {
      const cc = Math.round((crop.x0 - x0) / cell);
      const cr = Math.round((crop.z0 - z0) / cell);
      const a0 = Math.max(c0, cc);
      const a1 = Math.min(c1, cc + crop.cols);
      const b0 = Math.max(r0, cr);
      const b1 = Math.min(r1, cr + crop.rows);
      if (a1 <= a0 || b1 <= b0) continue;
      // Shore byte = round(q * qScale + qOffset), clamped: the build's encoding of the crop's y0 + q * yScale.
      const { q, y0, yScale } = crop;
      const qScale = yScale / this.shoreSpec.step;
      const qOffset = (y0 - this.shoreSpec.base) / this.shoreSpec.step;
      for (let r = b0; r < b1; r++) {
        let o = (u0 + r - r0) * DETAIL + t0 + (a0 - c0);
        let k = (r - cr) * crop.cols + (a0 - cc);
        for (let c = a0; c < a1; c++, o++, k++) {
          const v = Math.round(q[k] * qScale + qOffset);
          data[o] = v < 0 ? 0 : v > 255 ? 255 : v;
        }
      }
    }
    if (!upload) return;
    this.region.min.set(t0, u0);
    this.region.max.set(t0 + c1 - c0, u0 + r1 - r0);
    this.at.set(t0, u0);
    this.renderer.copyTextureToTexture(this.staging, this.texture, this.region, this.at);
  }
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
  shared: ShoreUniforms,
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
      uniform sampler2D tHeight, tDetail;
      uniform vec4 bounds, detailValid, detailMap;
      uniform vec2 texel, shore;
      uniform float level, ocean, time;
      uniform vec3 sunDir, horizon;
      uniform float night, wet, upgrade, golden;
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
        // 2 m shore heights in the window around the camera, the whole-map overview beyond it.
        // Explicit LOD: the two taps sit in a branch, and neither texture has mipmaps.
        float q;
        if (all(greaterThanEqual(vWorld.xz, detailValid.xy)) && all(lessThanEqual(vWorld.xz, detailValid.zw))) {
          q = texture2DLodEXT(tDetail, (vWorld.xz - detailMap.xy) * detailMap.z + detailMap.w, 0.0).r;
        } else {
          q = texture2DLodEXT(tHeight, (clamp(uv, 0.0, 1.0) * (texel - 1.0) + 0.5) / texel, 0.0).r;
        }
        float ground = q * 255.0 * shore.y + shore.x;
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
          skyRef += vec3(1.0, 0.68, 0.42) * pow(sunSide, 6.0) * pow(1.0 - up, 5.0) * 0.10 * (1.0 + 4.0 * golden) * (1.0 - night);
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

          // Golden hour: the low sun lays a glittering road across the water toward it, out to the
          // horizon: a column under the sun, broad close in and narrowing with distance, broken into
          // sparkles near the camera and a shimmering band past where they would alias.
          if (golden > 0.0) {
            float toward = max(dot(-az, normalize(sunDir.xz)), 0.0);
            float road = pow(toward, mix(70.0, 360.0, smoothstep(40.0, 2500.0, viewDist)));
            float glitter = mix(step(0.6, noise(vec2(p.x * 0.35, p.y * 0.12) + vec2(time * 0.7, -time * 0.4))), 0.35, smoothstep(200.0, 1200.0, viewDist));
            col += vec3(1.0, 0.7, 0.38) * road * (0.08 + 1.6 * glitter) * golden * (1.0 - max(V.y, 0.0)) * (1.0 - wet * 0.7);
          }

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
  // The shore textures and the window's bounds are shared by reference with the other surface.
  Object.assign(material.uniforms, shared);
  material.uniforms.sunDir.value = sunDir;
  material.uniforms.horizon.value = horizon;
  material.uniforms.night = NIGHT; // shared by reference with the buildings and lamps
  material.uniforms.golden = GOLDEN;
  material.uniforms.wet = WET;
  return material;
}
