import * as THREE from 'three';
import { BUILDING, PARK, WATER, type VectorMap } from './vectormap';

/**
 * Draws the vector map (src/vectormap.ts) into the game's own WebGL canvas, after the
 * post-processing pass, inside a viewport: the minimap's circle and the full map's rectangle. No
 * 2D canvas and no offscreen image: each layer is one GPU buffer uploaded once (the CPU copy is
 * dropped on upload), and a view draws only the tile rows it overlaps.
 *
 * The full map is translucent over the live game, so every pixel must be written once, by its
 * topmost layer: layers draw front to back with a depth test (street fills, street casings,
 * water, buildings, parks, land), each street segment a little nearer than the one before it, so
 * the old painter's order (all casings under all fills, rank ascending) survives the reversal.
 */

/** Street casing: metres added across the fill (2.5 px on the old 1.5 m/px raster base). */
const CASING_M = 3.75;
/** Streets are never drawn thinner than this many device pixels; a thinner one fades toward the
 * land colour by its true width instead (coverage without blending). */
const MIN_ROAD_PX = 1;
/** Depth bands (normalised device z, nearer is smaller) of the front-to-back layer order. */
const DEPTH = { fill: [0.1, 0.3], casing: [0.35, 0.55], water: 0.6, building: 0.65, park: 0.7, land: 0.75 };

const rgb = (hex: number) => new THREE.Vector3(((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255);
/** The map's colours (sRGB, written to the canvas as they are). */
const COLOR = { water: 0x568eb2, land: 0xece7dc, park: 0xb0d49c, building: 0xd6cec0, ink: 0x26333c, route: 0x087e83, routeCasing: 0xffffff };
/** Street fill and casing per class: motorway, arterial, street, minor. */
const ROAD_FILL = [0xf2a65a, 0xffe08a, 0xffffff, 0xf4f1ea].map(rgb);
const ROAD_CASING = [0xc27a36, 0xc9ab5c, 0xb9b2a4, 0xcfc8ba].map(rgb);

const CLIP = /* glsl */ `
uniform vec3 uCircle;
void clipCircle() {
  if (uCircle.z > 0.0 && distance(gl_FragCoord.xy, uCircle.xy) > uCircle.z) discard;
}`;

const POLY_VS = /* glsl */ `
precision highp float;
in vec2 position;
uniform mat3 uView;
uniform float uDepth;
void main() {
  vec3 p = uView * vec3(position, 1.0);
  gl_Position = vec4(p.xy, uDepth, 1.0);
}`;

const FLAT_FS = /* glsl */ `
precision highp float;
uniform vec3 uColor;
uniform float uOpacity;
out vec4 fragColor;
${CLIP}
void main() {
  clipCircle();
  fragColor = vec4(uColor, uOpacity);
}`;

const ROAD_VS = /* glsl */ `
precision highp float;
in vec2 corner;
in vec4 segment;
in vec2 style;
uniform mat3 uView;
uniform float uMpp;
uniform float uWidthScale;
uniform float uExtra;
uniform vec3 uColors[4];
uniform vec3 uLand;
uniform vec2 uDepth;
uniform float uCount;
out vec2 vLocal;
out float vLength;
out float vHalf;
out vec3 vColor;
void main() {
  float metres = style.y * 0.25 * uWidthScale + uExtra;
  float px = metres / uMpp;
  float hw = max(px, ${MIN_ROAD_PX.toFixed(1)}) * 0.5 * uMpp;
  vec2 a = segment.xy;
  vec2 d = segment.zw - a;
  float len = length(d);
  vec2 dir = len > 0.0 ? d / len : vec2(1.0, 0.0);
  vec2 n = vec2(-dir.y, dir.x);
  float along = corner.x < 0.0 ? -hw : len + hw;
  float across = corner.y * hw;
  vLocal = vec2(along, across);
  vLength = len;
  vHalf = hw;
  vColor = mix(uLand, uColors[int(style.x + 0.5)], clamp(px / ${MIN_ROAD_PX.toFixed(1)}, 0.0, 1.0));
  vec3 p = uView * vec3(a + dir * along + n * across, 1.0);
  gl_Position = vec4(p.xy, mix(uDepth.y, uDepth.x, float(gl_InstanceID) / uCount), 1.0);
}`;

/** A segment's quad, trimmed to a capsule: round caps make round joins along a polyline. */
const ROAD_FS = /* glsl */ `
precision highp float;
in vec2 vLocal;
in float vLength;
in float vHalf;
in vec3 vColor;
uniform float uOpacity;
out vec4 fragColor;
${CLIP}
void main() {
  clipCircle();
  float along = vLocal.x;
  float d = along < 0.0 ? length(vLocal) : along > vLength ? length(vec2(along - vLength, vLocal.y)) : abs(vLocal.y);
  if (d > vHalf) discard;
  fragColor = vec4(vColor, uOpacity);
}`;

const DOT_VS = /* glsl */ `
precision highp float;
in vec2 corner;
in vec4 dot;
in vec3 fill;
uniform mat3 uView;
uniform vec2 uViewport;
out vec2 vPx;
out vec2 vSize;
out vec3 vFill;
void main() {
  float outer = dot.z + dot.w * 0.5 + 1.0;
  vec3 c = uView * vec3(dot.xy, 1.0);
  vPx = corner * outer;
  vSize = dot.zw;
  vFill = fill;
  gl_Position = vec4(c.xy + vPx * 2.0 / uViewport, 0.0, 1.0);
}`;

const DOT_FS = /* glsl */ `
precision highp float;
in vec2 vPx;
in vec2 vSize;
in vec3 vFill;
uniform vec3 uStroke;
out vec4 fragColor;
${CLIP}
void main() {
  clipCircle();
  float d = length(vPx);
  if (d > vSize.x + vSize.y * 0.5) discard;
  fragColor = vec4(d >= vSize.x - vSize.y * 0.5 ? uStroke : vFill, 1.0);
}`;

export interface MapView {
  /** Viewport on the page, CSS pixels. */
  left: number;
  top: number;
  width: number;
  height: number;
  /** World point at the viewport's centre, metres per CSS pixel, and the screen rotation about it. */
  x: number;
  z: number;
  mpp: number;
  rotation: number;
  /** Clip to a circle of this radius (CSS px) about the centre; 0 for none. */
  circle: number;
  /** Opacity of the map layers over the game (the route and markers stay solid). */
  opacity: number;
}

/** A dot marker: world position, fill colour, radius and outline width in CSS pixels. */
export interface MapDot { x: number; z: number; color: string; radius: number; stroke: number }

/**
 * Every map geometry carries this bounding sphere. The meshes are never frustum culled, but the
 * renderer still sorts by bounding-sphere centre and computes a missing one from the positions,
 * which uploadOnce has already released by then (the throw aborted the frame). Never mutated.
 */
const UNBOUNDED = new THREE.Sphere(new THREE.Vector3(), Infinity);

/** Let three drop the CPU copy once the buffer is on the GPU (three's documented pattern for
 * static buffers; the attribute's own type does not admit the null). */
function uploadOnce<T extends THREE.BufferAttribute>(attribute: T): T {
  const freeable: { array: unknown } = attribute;
  attribute.onUpload(() => { freeable.array = null; });
  return attribute;
}

function quad(): THREE.InstancedBufferGeometry {
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setAttribute('corner', new THREE.Float32BufferAttribute([-1, -1, 1, -1, 1, 1, -1, 1], 2));
  geometry.setIndex([0, 1, 2, 0, 2, 3]);
  geometry.boundingSphere = UNBOUNDED;
  return geometry;
}

function material(vertexShader: string, fragmentShader: string, uniforms: Record<string, THREE.IUniform>, depth: boolean) {
  return new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader,
    fragmentShader,
    uniforms,
    transparent: true,
    // The flip from world z (down the screen) to clip y (up) mirrors windings; none is culled.
    side: THREE.DoubleSide,
    depthTest: depth,
    depthWrite: depth,
    depthFunc: THREE.LessDepth,
  });
}

/** One resident vector chunk: its rectangle, tile grid, meshes and its own view matrix. */
interface Chunk {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  tile: number;
  cols: number;
  rows: number;
  tileStart: Uint32Array[];
  /** Water, park, building (the per-tile-row groups are set on these). */
  layers: THREE.Mesh[];
  /** Every mesh of the chunk, streets included. */
  meshes: THREE.Mesh[];
  view: { value: THREE.Matrix3 };
  origin: THREE.Matrix3;
  gpu: number;
  cpu: number;
}

export class MapGL {
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera();
  /** Shared by every material: the clip circle and the map layers' opacity. */
  private readonly circle = { value: new THREE.Vector3() };
  private readonly opacity = { value: 1 };
  /** World metres to clip space. Each vector chunk folds its own origin in (Chunk.view). */
  private readonly viewWorld = { value: new THREE.Matrix3() };
  private readonly mpp = { value: 1 };
  private readonly viewport = { value: new THREE.Vector2() };
  private readonly size = new THREE.Vector2();
  /** The resident vector chunks (one per 2 km district square), by id. */
  private readonly chunks = new Map<string, Chunk>();
  private readonly route: THREE.Mesh[];
  private routeCopy = new Float64Array(0);
  private readonly dots: THREE.Mesh;
  private dotData = new Float32Array(0);
  private dotFill = new Float32Array(0);
  /** Bytes uploaded to the GPU (vector layers, streets, route, markers) and kept on the CPU. */
  gpuBytes = 0;
  cpuBytes = 0;
  /** Draw calls of the last render() call. */
  calls = 0;

  constructor(private readonly renderer: THREE.WebGLRenderer) {
    const land = new THREE.BufferGeometry();
    land.setAttribute('position', new THREE.Int16BufferAttribute([-1, -1, 1, -1, 1, 1, -1, 1], 2));
    land.setIndex([0, 1, 2, 0, 2, 3]);
    land.boundingSphere = UNBOUNDED;
    this.add(new THREE.Mesh(land, material(POLY_VS, FLAT_FS, {
      uView: { value: new THREE.Matrix3() }, uDepth: { value: DEPTH.land }, uColor: { value: rgb(COLOR.land) }, uOpacity: this.opacity, uCircle: this.circle,
    }, true)), 6);
    // The route: a white casing under the teal line, both a constant CSS width, solid on top.
    this.route = [[COLOR.routeCasing, 10], [COLOR.route, 11]].map(([color, order]) => {
      const colors = [0, 1, 2, 3].map(() => rgb(color));
      const mesh = new THREE.Mesh(quad(), material(ROAD_VS, ROAD_FS, {
        uView: this.viewWorld, uMpp: this.mpp, uWidthScale: { value: 0 }, uExtra: { value: 0 }, uColors: { value: colors }, uLand: { value: colors[0] },
        uDepth: { value: new THREE.Vector2() }, uCount: { value: 1 }, uOpacity: { value: 1 }, uCircle: this.circle,
      }, false));
      mesh.visible = false;
      return this.add(mesh, order);
    });
    this.dots = this.add(new THREE.Mesh(quad(), material(DOT_VS, DOT_FS, {
      uView: this.viewWorld, uViewport: this.viewport, uStroke: { value: rgb(COLOR.ink) }, uCircle: this.circle,
    }, false)), 12);
    this.dots.visible = false;
  }

  private add<T extends THREE.Mesh>(mesh: T, order: number): T {
    mesh.frustumCulled = false;
    mesh.renderOrder = order;
    this.scene.add(mesh);
    return mesh;
  }

  /** Upload one vector chunk: three polygon layers and its street segments, drawn twice (casing, fill). */
  addChunk(id: string, map: VectorMap) {
    if (this.chunks.has(id)) return;
    let gpu = 0;
    const view = { value: new THREE.Matrix3() };
    const meshes: THREE.Mesh[] = [];
    const layers: THREE.Mesh[] = [];
    const colors = [COLOR.water, COLOR.park, COLOR.building];
    const depths = [DEPTH.water, DEPTH.park, DEPTH.building];
    const orders = [3, 5, 4];
    for (const l of [WATER, PARK, BUILDING]) {
      const { positions, index } = map.layers[l];
      gpu += positions.byteLength + index.byteLength;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', uploadOnce(new THREE.Int16BufferAttribute(positions, 2)));
      geometry.setIndex(uploadOnce(new THREE.Uint32BufferAttribute(index, 1)));
      // three sorts transparent meshes by their bounding sphere, computed after the upload that
      // drops the arrays: give it one up front (the maps never frustum-cull).
      geometry.boundingSphere = UNBOUNDED;
      const mesh = new THREE.Mesh(geometry, [material(POLY_VS, FLAT_FS, {
        uView: view, uDepth: { value: depths[l] }, uColor: { value: rgb(colors[l]) }, uOpacity: this.opacity, uCircle: this.circle,
      }, true)]);
      layers.push(this.add(mesh, orders[l]));
      meshes.push(mesh);
    }
    const streets = quad();
    const count = map.segmentStyle.length / 2;
    streets.instanceCount = count;
    streets.setAttribute('segment', uploadOnce(new THREE.InstancedBufferAttribute(map.segments, 4)));
    streets.setAttribute('style', uploadOnce(new THREE.InstancedBufferAttribute(map.segmentStyle, 2)));
    gpu += map.segments.byteLength + map.segmentStyle.byteLength + 8 * 4 + 6 * 2;
    for (const casing of [true, false]) {
      meshes.push(this.add(new THREE.Mesh(streets, material(ROAD_VS, ROAD_FS, {
        uView: view, uMpp: this.mpp, uWidthScale: { value: 1 }, uExtra: { value: casing ? CASING_M : 0 },
        uColors: { value: casing ? ROAD_CASING : ROAD_FILL }, uLand: { value: rgb(COLOR.land) },
        uDepth: { value: new THREE.Vector2(...(casing ? DEPTH.casing : DEPTH.fill)) }, uCount: { value: Math.max(1, count) },
        uOpacity: this.opacity, uCircle: this.circle,
      }, true)), casing ? 2 : 1));
    }
    const tileStart = map.layers.map((layer) => layer.tileStart);
    const cpu = tileStart.reduce((sum, t) => sum + t.byteLength, 0);
    this.gpuBytes += gpu;
    this.cpuBytes += cpu;
    this.chunks.set(id, {
      x0: map.x0, z0: map.z0, x1: map.x0 + map.cols * map.tile, z1: map.z0 + map.rows * map.tile,
      tile: map.tile, cols: map.cols, rows: map.rows, tileStart, layers, meshes,
      view, origin: new THREE.Matrix3().set(1, 0, map.x0, 0, 1, map.z0, 0, 0, 1), gpu, cpu,
    });
  }

  /** Free a chunk's GPU buffers and materials. */
  removeChunk(id: string) {
    const chunk = this.chunks.get(id);
    if (!chunk) return;
    const geometries = new Set<THREE.BufferGeometry>();
    for (const mesh of chunk.meshes) {
      this.scene.remove(mesh);
      geometries.add(mesh.geometry);
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) m.dispose();
    }
    for (const g of geometries) g.dispose();
    this.gpuBytes -= chunk.gpu;
    this.cpuBytes -= chunk.cpu;
    this.chunks.delete(id);
  }

  /** Resident chunk ids. */
  chunkIds(): IterableIterator<string> {
    return this.chunks.keys();
  }

  /** The route polyline (world x, z pairs). The caller refills one array in place, so a change is
   * found by comparing it with the last copy; the GPU buffer is rebuilt only then. */
  setRoute(route: readonly number[]) {
    const last = this.routeCopy;
    let same = last.length === route.length;
    for (let i = 0; same && i < route.length; i++) same = last[i] === route[i];
    if (same) return;
    this.cpuBytes += (route.length - last.length) * 8;
    this.routeCopy = Float64Array.from(route);
    const n = route.length / 2 - 1;
    const geometry = this.route[0].geometry as THREE.InstancedBufferGeometry;
    if (n < 1) {
      for (const mesh of this.route) mesh.visible = false;
      return;
    }
    const segments = new Float32Array(n * 4);
    for (let i = 0; i < n * 4; i++) segments[i] = route[(i >> 2) * 2 + (i & 3)];
    const next = quad();
    next.instanceCount = n;
    next.setAttribute('segment', uploadOnce(new THREE.InstancedBufferAttribute(segments, 4)));
    next.setAttribute('style', uploadOnce(new THREE.InstancedBufferAttribute(new Uint8Array(n * 2), 2)));
    geometry.dispose();
    for (const mesh of this.route) {
      mesh.geometry = next;
      mesh.visible = true;
    }
  }

  /** Rider and destination dots, rewritten every frame (riders walk). */
  setDots(dots: readonly MapDot[]) {
    const n = dots.length;
    this.dots.visible = n > 0;
    if (!n) return;
    const geometry = this.dots.geometry as THREE.InstancedBufferGeometry;
    if (this.dotData.length < n * 4) {
      const capacity = Math.max(16, n * 2);
      this.cpuBytes += (capacity - this.dotData.length / 4) * 7 * 4;
      this.dotData = new Float32Array(capacity * 4);
      this.dotFill = new Float32Array(capacity * 3);
      geometry.dispose();
      geometry.setAttribute('dot', new THREE.InstancedBufferAttribute(this.dotData, 4).setUsage(THREE.DynamicDrawUsage));
      geometry.setAttribute('fill', new THREE.InstancedBufferAttribute(this.dotFill, 3).setUsage(THREE.DynamicDrawUsage));
    }
    const color = new THREE.Color();
    for (let i = 0; i < n; i++) {
      const d = dots[i];
      this.dotData[i * 4] = d.x;
      this.dotData[i * 4 + 1] = d.z;
      this.dotData[i * 4 + 2] = d.radius;
      this.dotData[i * 4 + 3] = d.stroke;
      color.setStyle(d.color, THREE.SRGBColorSpace);
      this.dotFill[i * 3] = color.r;
      this.dotFill[i * 3 + 1] = color.g;
      this.dotFill[i * 3 + 2] = color.b;
    }
    geometry.instanceCount = n;
    geometry.getAttribute('dot').needsUpdate = true;
    geometry.getAttribute('fill').needsUpdate = true;
  }

  /** Draw one view over whatever the canvas holds, then restore the renderer's full viewport. */
  render(view: MapView) {
    const renderer = this.renderer;
    const ratio = renderer.getPixelRatio();
    renderer.getSize(this.size);
    const bottom = this.size.y - view.top - view.height;

    // World to clip: rotate about the centre, scale to the viewport, flip z (down the screen) to clip y (up).
    const ax = 2 / (view.width * view.mpp);
    const az = 2 / (view.height * view.mpp);
    const cos = Math.cos(view.rotation);
    const sin = Math.sin(view.rotation);
    this.viewWorld.value.set(
      ax * cos, -ax * sin, ax * (-cos * view.x + sin * view.z),
      -az * sin, -az * cos, az * (sin * view.x + cos * view.z),
      0, 0, 1,
    );
    this.mpp.value = view.mpp / ratio;
    this.opacity.value = view.opacity;
    // Dot sizes are CSS pixels, so the dots' clip offsets are too.
    this.viewport.value.set(view.width, view.height);
    this.circle.value.set((view.left + view.width / 2) * ratio, (bottom + view.height / 2) * ratio, view.circle * ratio);
    for (const mesh of this.route) {
      (mesh.material as THREE.RawShaderMaterial).uniforms.uExtra.value = (mesh === this.route[0] ? 7 : 4) * view.mpp;
    }

    // Only the chunks, and inside them the tile rows, the view's bounding box overlaps.
    const reach = Math.hypot(view.width, view.height) / 2 * view.mpp;
    const hx = view.rotation ? reach : view.width / 2 * view.mpp;
    const hz = view.rotation ? reach : view.height / 2 * view.mpp;
    for (const chunk of this.chunks.values()) {
      const visible = view.x + hx > chunk.x0 && view.x - hx < chunk.x1 && view.z + hz > chunk.z0 && view.z - hz < chunk.z1;
      for (const mesh of chunk.meshes) mesh.visible = visible;
      if (!visible) continue;
      chunk.view.value.multiplyMatrices(this.viewWorld.value, chunk.origin);
      const c0 = Math.max(0, Math.floor((view.x - hx - chunk.x0) / chunk.tile));
      const c1 = Math.min(chunk.cols - 1, Math.floor((view.x + hx - chunk.x0) / chunk.tile));
      const r0 = Math.max(0, Math.floor((view.z - hz - chunk.z0) / chunk.tile));
      const r1 = Math.min(chunk.rows - 1, Math.floor((view.z + hz - chunk.z0) / chunk.tile));
      chunk.layers.forEach((mesh, l) => {
        const geometry = mesh.geometry;
        geometry.clearGroups();
        if (c0 > c1) return;
        const starts = chunk.tileStart[l];
        for (let r = r0; r <= r1; r++) {
          const from = starts[r * chunk.cols + c0];
          const to = starts[r * chunk.cols + c1 + 1];
          if (to > from) geometry.addGroup(from, to - from, 0);
        }
      });
    }

    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setViewport(view.left, bottom, view.width, view.height);
    renderer.setScissor(view.left, bottom, view.width, view.height);
    renderer.setScissorTest(true);
    renderer.clear(false, true, false);
    const before = renderer.info.render.calls;
    renderer.render(this.scene, this.camera);
    this.calls = renderer.info.render.calls - before;
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, this.size.x, this.size.y);
    renderer.autoClear = autoClear;
  }
}
