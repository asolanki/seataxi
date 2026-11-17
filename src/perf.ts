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
  stats: PerfStats = { fps: 0, frame: 0, cpu: 0, gpu: null, worst: 0, sections: {}, calls: 0, triangles: 0 };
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

/** GPU time per frame the governor aims under (ms): 120 Hz leaves 8.3 ms; the rest is headroom. */
const GPU_BUDGET = 6;
/** Below this the resolution steps back up. */
const GPU_COMFORT = 4.2;
/** Without GPU timers, frames slower than this (ms) count as over budget. */
const FRAME_BUDGET = 8.9;
const SCALE_MIN = 0.6;
const SCALE_STEP = 0.05;
/** Seconds between changes: each one reallocates the canvas and the post target. */
const SETTLE = 1;

/**
 * Dynamic resolution: trades pixels for frame rate when the GPU is the bottleneck, so a big
 * window or a heavy view keeps 120 fps instead of dropping frames. Reads the profiler once
 * per window; `scale` multiplies the renderer's pixel ratio.
 */
export class AdaptiveResolution {
  scale = 1;
  /** A fixed scale (quality preset) turns the governor off; null lets it adapt. */
  fixed: number | null = null;
  private settle = 0;
  private seen: PerfStats | null = null;

  constructor(private readonly profiler: Profiler, private readonly apply: (scale: number) => void) {}

  setFixed(scale: number | null) {
    this.fixed = scale;
    this.settle = SETTLE;
    const next = scale ?? this.scale;
    if (next !== this.scale) { this.scale = next; this.apply(next); }
  }

  update(dt: number) {
    this.settle -= dt;
    if (this.fixed !== null) return;
    const s = this.profiler.stats;
    if (s === this.seen || this.settle > 0 || !s.fps) return;
    this.seen = s;
    const timed = s.gpu !== null;
    const over = timed ? s.gpu! > GPU_BUDGET : s.frame > FRAME_BUDGET && s.cpu < 4;
    const under = timed ? s.gpu! < GPU_COMFORT : s.frame < 8.5;
    let next = this.scale;
    if (over) next = Math.max(SCALE_MIN, this.scale - SCALE_STEP * (timed && s.gpu! > GPU_BUDGET * 1.3 ? 2 : 1));
    else if (under) next = Math.min(1, this.scale + SCALE_STEP);
    next = Math.round(next / SCALE_STEP) * SCALE_STEP;
    if (next === this.scale) return;
    this.scale = next;
    this.settle = SETTLE;
    this.apply(next);
  }
}
