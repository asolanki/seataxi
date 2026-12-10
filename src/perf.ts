import * as THREE from 'three';

/** Frames averaged per readout. */
const WINDOW = 60;
/** GPU queries in flight; results arrive a few frames late. */
const QUERY_RING = 6;

export interface PerfStats {
  fps: number;
  /** Mean ms per frame across the window. */
  frame: number;
  cpu: number;
  /** GPU time of everything inside `gpuBegin`/`gpuEnd`, or null without timer queries. */
  gpu: number | null;
  /** Worst frame interval in the window (ms): hitches show up here before they move the mean. */
  worst: number;
  /** Mean frame interval without the window's single worst frame: a stream hitch must not read as a slow GPU. */
  typical: number;
  sections: Record<string, number>;
  calls: number;
  triangles: number;
}

/**
 * Frame profiler: CPU time per named section, GPU time per frame via
 * EXT_disjoint_timer_query_webgl2, draw calls and triangles over every pass (shadows, scene,
 * post). Backquote toggles the overlay; `stats` is always available for automated checks.
 */
export class Profiler {
  stats: PerfStats = { fps: 0, frame: 0, cpu: 0, gpu: null, worst: 0, typical: 0, sections: {}, calls: 0, triangles: 0 };
  private readonly gl: WebGL2RenderingContext;
  private readonly timer: { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
  private readonly free: WebGLQuery[] = [];
  private readonly pending: WebGLQuery[] = [];
  private active: WebGLQuery | null = null;

  private frames = 0;
  private frameStart = 0;
  private lastFrame = 0;
  private sumInterval = 0;
  private worst = 0;
  private sumCpu = 0;
  private sumGpu = 0;
  private gpuSamples = 0;
  private sumCalls = 0;
  private sumTris = 0;
  private readonly sums = new Map<string, number>();
  private open = '';
  private openAt = 0;

  private readonly overlay = document.createElement('pre');

  constructor(private readonly renderer: THREE.WebGLRenderer) {
    this.gl = renderer.getContext() as WebGL2RenderingContext;
    this.timer = this.gl.getExtension('EXT_disjoint_timer_query_webgl2');
    if (this.timer) for (let i = 0; i < QUERY_RING; i++) this.free.push(this.gl.createQuery()!);
    renderer.info.autoReset = false;

    this.overlay.id = 'perf';
    this.overlay.hidden = true;
    document.body.append(this.overlay);
    addEventListener('keydown', (e) => {
      if (e.code === 'Backquote' && !e.repeat) this.overlay.hidden = !this.overlay.hidden;
    });
  }

  /** Call first thing in the animation loop. */
  beginFrame() {
    const now = performance.now();
    if (this.lastFrame) {
      const interval = now - this.lastFrame;
      this.sumInterval += interval;
      this.worst = Math.max(this.worst, interval);
    }
    this.lastFrame = now;
    this.frameStart = now;
    this.renderer.info.reset();
    this.pollGpu();
  }

  /** Starts a CPU section; the previous one (if any) ends here. */
  section(name: string) {
    const now = performance.now();
    if (this.open) this.sums.set(this.open, (this.sums.get(this.open) ?? 0) + now - this.openAt);
    this.open = name;
    this.openAt = now;
  }

  gpuBegin() {
    if (!this.timer || this.active || !this.free.length) return;
    this.active = this.free.pop()!;
    this.gl.beginQuery(this.timer.TIME_ELAPSED_EXT, this.active);
  }

  gpuEnd() {
    if (!this.timer || !this.active) return;
    this.gl.endQuery(this.timer.TIME_ELAPSED_EXT);
    this.pending.push(this.active);
    this.active = null;
  }

  /** Call last thing in the animation loop. */
  endFrame() {
    this.section('');
    this.open = '';
    this.sumCpu += performance.now() - this.frameStart;
    this.sumCalls += this.renderer.info.render.calls;
    this.sumTris += this.renderer.info.render.triangles;
    if (++this.frames < WINDOW) return;

    const n = this.frames;
    const sections: Record<string, number> = {};
    for (const [k, v] of this.sums) sections[k] = v / n;
    this.stats = {
      fps: this.sumInterval ? 1000 / (this.sumInterval / (n - 1)) : 0,
      frame: this.sumInterval / (n - 1),
      cpu: this.sumCpu / n,
      gpu: this.gpuSamples ? this.sumGpu / this.gpuSamples : null,
      worst: this.worst,
      typical: n > 2 ? (this.sumInterval - this.worst) / (n - 2) : this.sumInterval / (n - 1),
      sections,
      calls: Math.round(this.sumCalls / n),
      triangles: Math.round(this.sumTris / n),
    };
    this.frames = 0;
    this.sumInterval = this.sumCpu = this.sumGpu = this.sumCalls = this.sumTris = 0;
    this.gpuSamples = 0;
    this.worst = 0;
    this.lastFrame = 0;
    this.sums.clear();
    if (!this.overlay.hidden) this.draw();
  }

  private pollGpu() {
    const gl = this.gl;
    if (!this.timer) return;
    const disjoint = gl.getParameter(this.timer.GPU_DISJOINT_EXT);
    while (this.pending.length) {
      const q = this.pending[0];
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
      this.pending.shift();
      if (!disjoint) {
        this.sumGpu += gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6;
        this.gpuSamples++;
      }
      this.free.push(q);
    }
  }

  private draw() {
    const s = this.stats;
    const ms = (v: number) => v.toFixed(2).padStart(6);
    const rows = Object.entries(s.sections).sort((a, b) => b[1] - a[1]).map(([k, v]) => `  ${k.padEnd(12)}${ms(v)}`);
    this.overlay.textContent = [
      `${s.fps.toFixed(0)} fps  frame ${s.frame.toFixed(2)}  worst ${s.worst.toFixed(1)} ms`,
      `cpu ${ms(s.cpu)}   gpu ${s.gpu === null ? '   n/a' : ms(s.gpu)}`,
      `${s.calls} calls  ${(s.triangles / 1e6).toFixed(2)}M tris`,
      ...rows,
    ].join('\n');
  }
}

/** Touch-first device (phone or tablet): the render budget is a fraction of a desktop's. */
export const COARSE_POINTER = matchMedia('(pointer: coarse)').matches;

/**
 * What a class of device gets to draw. DESKTOP is the original look; PHONE keeps the same city,
 * light and ink, and spends fewer pixels, passes and far-away triangles on it.
 */
export interface RenderTier {
  /** Highest device-pixel ratio of the canvas, before the governor's scale. */
  maxPixelRatio: number;
  /** Multisample count of the scene target (the outline and contact-shading passes read its depth). */
  msaa: number;
  /** Shadow map side in texels, and the half-width (m) of the box that follows the taxi. */
  shadowMap: number;
  shadowHalf: number;
  /** The taxi's parts smaller than this (m across) stay out of the shadow pass (wheels, sensors, light bars). */
  shadowMinPart: number;
  /** Contact-shading samples per pixel (of 12) and bloom blur rounds (of 2). */
  aoTaps: number;
  bloomRounds: number;
  /** Tile streaming: load and unload rings (m) and the decode time per frame (ms). */
  loadRadius: number;
  unloadRadius: number;
  decodeMs: number;
  /**
   * The deferred region and far field build in one task of this long (ms) after each frame. A
   * phone needs ~2 s of it for the region's colliders alone; at 24 ms a frame the region still
   * lands no later than the old build's multi-second task did, and no task nears 50 ms.
   */
  deferMs: number;
  /** How far the far field draws its house tier and its block tier (m); taller buildings and the land keep their reach. */
  houseRange: number;
  blockRange: number;
  /**
   * The angle (rad) the far field's simplified ground and horizon, and the stream tiles' simplified
   * buildings, decks and lane paint, may stray by: about one pixel of this tier's canvas. Past the
   * distance where their build error subtends it, they replace the full meshes. 0 keeps the full
   * meshes everywhere.
   */
  farLodAngle: number;
  /** Terrain chunks drop to their 8 m and 16 m grids (coarse chunks: 32 m) at the build's distances times this. */
  terrainLodScale: number;
  /** How far from the taxi (m) trees and street furniture still cast shadows. */
  propShadowRange: number;
  /** Where canopy leaves its full detail (m from a 100 m tree block's near edge, src/scenery.ts). */
  canopyRange: number;
  /** Past this (m, same measure) the far silhouettes (one lump, one cone) take over from the coarse clusters; at or under canopyRange the coarse band is skipped. */
  canopyFar: number;
  /** Street furniture and park kits draw to this share of their range (src/scenerykit.ts propRange): a kit's pixels scale with the tier's rows. */
  kitRangeScale: number;
  /** How the resolution governor reads the frame. */
  governor: Governor;
}

/** How the resolution governor reads the profiler. Desktop aims at 120 Hz; phones at a locked 60. */
export interface Governor {
  /** With GPU timers: ms above which the resolution steps down, and below which it may step back up. */
  gpuBudget: number;
  gpuComfort: number;
  /** Without them (Safari): frame interval (ms) over which it steps down, and under which it may step up. */
  frameBudget: number;
  frameComfort: number;
  /** Without them: a frame whose JS alone takes this long (ms) is the CPU's fault, not the resolution's. */
  cpuBound: number;
  /** Seconds after any change before the resolution may step back up. */
  upAfter: number;
  /** A step up that falls straight back down lowers the ceiling for good, so the scale settles instead of oscillating. */
  ratchet: boolean;
}

const DESKTOP_GOVERNOR: Governor = { gpuBudget: 6, gpuComfort: 4.2, frameBudget: 8.9, frameComfort: 8.5, cpuBound: 4, upAfter: 1, ratchet: false };
const PHONE_GOVERNOR: Governor = { gpuBudget: 11, gpuComfort: 7.5, frameBudget: 21, frameComfort: 18, cpuBound: Infinity, upAfter: 8, ratchet: true };

export const DESKTOP_TIER: RenderTier = {
  maxPixelRatio: 1.5, msaa: 4, shadowMap: 2048, shadowHalf: 120, shadowMinPart: 0, aoTaps: 12, bloomRounds: 2,
  loadRadius: 2400, unloadRadius: 3200, decodeMs: 5, deferMs: 10, houseRange: 4500, blockRange: 8000, farLodAngle: 0, terrainLodScale: 1, propShadowRange: 240,
  // Full canopy across a downtown view, coarse clusters to the far street ends, a lump beyond.
  canopyRange: 200, canopyFar: 400, kitRangeScale: 1,
  governor: DESKTOP_GOVERNOR,
};

export const PHONE_TIER: RenderTier = {
  maxPixelRatio: 1.25, msaa: 2, shadowMap: 1024, shadowHalf: 90, shadowMinPart: 1, aoTaps: 8, bloomRounds: 1,
  // farLodAngle: one pixel of the 62° view at the tier's 390 × 1.25 = 488 rows.
  loadRadius: 1700, unloadRadius: 2300, decodeMs: 3, deferMs: 24, houseRange: 2500, blockRange: 5000, farLodAngle: 0.0022, terrainLodScale: 0.75, propShadowRange: 110,
  // The City's street trees put thousands downtown: full canopy within ~140-240 m, a lump beyond.
  canopyRange: 140, canopyFar: 140,
  // A third of the desktop's rows: a 9 m pole at 0.75 of its desktop range is still a couple of pixels tall.
  kitRangeScale: 0.75,
  governor: PHONE_GOVERNOR,
};

/**
 * The tier for a lens that draws the city `k` times the size the tier was tuned for (camera.ts
 * lensScale): its detail ranges and LOD angle scale with it, so a house, a canopy or a kit drops to
 * its coarser form at the same size on screen. Streaming reach is unchanged.
 */
export function scaleTier(tier: RenderTier, k: number): RenderTier {
  if (k === 1) return tier;
  return {
    ...tier,
    houseRange: tier.houseRange * k, blockRange: tier.blockRange * k, farLodAngle: tier.farLodAngle / k,
    canopyRange: tier.canopyRange * k, canopyFar: tier.canopyFar * k, kitRangeScale: tier.kitRangeScale * k,
  };
}

const SCALE_MIN = 0.6;
const SCALE_STEP = 0.05;
/** Seconds between changes: each one reallocates the canvas and the post target. */
const SETTLE = 1;
/** A step up that goes over budget again within this many seconds found the ceiling. */
const RETRY_WINDOW = 12;

/**
 * Dynamic resolution: trades pixels for frame rate when the GPU is the bottleneck, so a big
 * window or a heavy view keeps its frame rate instead of dropping frames. Reads the profiler once
 * per window; `scale` multiplies the renderer's pixel ratio.
 */
export class AdaptiveResolution {
  scale = 1;
  /** A fixed scale (quality preset) turns the governor off; null lets it adapt. */
  fixed: number | null = null;
  private tuning = DESKTOP_GOVERNOR;
  private settle = 0;
  private clock = 0;
  private upAt = 0;
  private lastUp = -Infinity;
  private ceiling = 1;
  private seen: PerfStats | null = null;

  constructor(private readonly profiler: Profiler, private readonly apply: (scale: number) => void) {}

  /** Switch how the frame is read (a new quality preset): forget any ceiling learned under the old one. */
  setTuning(tuning: Governor) {
    if (tuning === this.tuning) return;
    this.tuning = tuning;
    this.ceiling = 1;
    this.lastUp = -Infinity;
    this.upAt = this.clock;
  }

  setFixed(scale: number | null) {
    this.fixed = scale;
    this.settle = SETTLE;
    const next = scale ?? this.scale;
    if (next !== this.scale) { this.scale = next; this.apply(next); }
  }

  update(dt: number) {
    this.clock += dt;
    this.settle -= dt;
    if (this.fixed !== null) return;
    const s = this.profiler.stats;
    if (s === this.seen || this.settle > 0 || !s.fps) return;
    this.seen = s;
    const g = this.tuning;
    const timed = s.gpu !== null;
    // The phone tier reads the frame without its single worst interval: a tile-stream hitch is not a slow GPU.
    const frame = g.ratchet ? s.typical : s.frame;
    const over = timed ? s.gpu! > g.gpuBudget : frame > g.frameBudget && s.cpu < g.cpuBound;
    const under = timed ? s.gpu! < g.gpuComfort : frame < g.frameComfort;
    let next = this.scale;
    if (over) {
      next = Math.max(SCALE_MIN, this.scale - SCALE_STEP * (timed && s.gpu! > g.gpuBudget * 1.3 ? 2 : 1));
      if (g.ratchet && this.clock - this.lastUp < RETRY_WINDOW) this.ceiling = Math.min(this.ceiling, next);
    } else if (under && this.clock >= this.upAt) {
      next = Math.min(this.ceiling, this.scale + SCALE_STEP);
    }
    next = Math.round(next / SCALE_STEP) * SCALE_STEP;
    if (next === this.scale) return;
    if (next > this.scale) this.lastUp = this.clock;
    this.scale = next;
    this.settle = SETTLE;
    this.upAt = this.clock + g.upAfter;
    this.apply(next);
  }
}
