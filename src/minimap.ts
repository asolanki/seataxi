import type { WebGLRenderer } from 'three';
import type { MapMeta } from './map';
import { MapGL, type MapDot, type MapView } from './mapgl';
import { isHome } from './lore';
import { decodeVectorMap } from './vectormap';

/** The vector map's 2 km chunks (public/map/vector/<id>.bin), as map.json lists them. */
export interface VectorChunksMeta {
  size: number;
  x0: number;
  z0: number;
  list: { id: string; i: number; j: number; bytes: number }[];
}
/** Chunks kept beyond what the views need, least recently drawn dropped first. */
const CHUNK_KEEP = 24;
/** A chunk not in any view for this long (ms) may be dropped. */
const CHUNK_IDLE_MS = 3000;
const CHUNK_INFLIGHT = 4;
/** Metres around the minimap's view also fetched, so turning and speeding up find them loaded. */
const CHUNK_MARGIN = 600;

/**
 * Heading-up circular minimap and the full map. Both are drawn by src/mapgl.ts straight into the
 * game's WebGL canvas, after its post-processing, from the static vector map: no 2D canvas holds
 * any map pixels. The few things with text or a fixed screen size (the N marker, the taxi, place
 * labels, the destination arrow) are small DOM elements over it.
 */

/** Map layers' opacity over the live game view on the full map. */
const MAP_OPACITY = 0.62;
/** Metres across the shorter side of the full map when it opens: a few streets and the route. */
const MAP_SPAN = 2800;
/** Closest full-map zoom, metres across the shorter side. */
const MAP_SPAN_MIN = 600;
/** Full-map zoom per wheel pixel: one 100 px mouse notch is a 12% step; a trackpad's small
 * deltas zoom smoothly in proportion. */
const WHEEL_ZOOM = Math.log(1.12) / 100;
/** A dragged map returns to the taxi after this long without map input... */
const PAN_HOLD_MS = 4000;
/** ... or once the taxi has driven this far from where the pan started. */
const PAN_SNAP_M = 300;
/** CSS-pixel inset of the off-screen destination arrow from the map edge. */
const EDGE_MARGIN = 26;
/** The minimap's map stops this many CSS pixels inside its frame, under the ring. */
const RING_INSET = 2;

interface Rect { x0: number; z0: number; x1: number; z1: number }

export interface MapPlace { name: string; x: number; z: number }

/** One place's label on the full map: its dot, its name box, and the box's measured width. */
interface Label { dot: HTMLElement; box: HTMLElement; width: number; used: boolean }

export class Minimap {
  /** Every road's bounds plus the core: the widest zoom and F fit exactly this. */
  private readonly mapFrame: Rect;
  private readonly gl: MapGL;
  private hasVectors = false;
  private chunkMeta: VectorChunksMeta | null = null;
  private fetchChunk: ((id: string) => Promise<ArrayBuffer>) | null = null;
  private readonly chunkAt = new Map<string, string>();
  /** When each chunk was last inside a view (or its margin), ms. */
  private readonly chunkUsed = new Map<string, number>();
  private readonly chunkInflight = new Set<string>();
  private readonly chunkReady: { id: string; buffer: ArrayBuffer }[] = [];
  /** Full-map zoom, metres across its shorter side; persists for the session. */
  private span = MAP_SPAN;
  private fitAll = false;
  private pan: { x: number; z: number; at: number; taxiX: number; taxiZ: number } | null = null;
  /** Last drawn view, for wheel and pointer input. */
  private viewX = 0;
  private viewZ = 0;
  private viewSpan = MAP_SPAN;
  private taxiX = 0;
  private taxiZ = 0;
  private readonly full = document.getElementById('full-map') as HTMLCanvasElement;
  private readonly overlay = document.getElementById('map-overlay')!;
  private readonly button = document.getElementById('map-toggle') as HTMLButtonElement;
  private readonly compass = document.getElementById('minimap-compass')!;
  private readonly north = document.getElementById('minimap-north')!;
  private readonly labelLayer = document.getElementById('map-labels')!;
  private readonly taxiMark = document.getElementById('map-taxi')!;
  private readonly destMark = document.getElementById('map-dest')!;
  private readonly destName = document.getElementById('map-dest-name')!;
  private readonly labels = new Map<string, Label>();
  private destWidth: { name: string; width: number } | null = null;
  /** Page rectangles of the two maps, read only when layout may have moved them. */
  private miniRect: DOMRect | null = null;
  private fullRect: DOMRect | null = null;
  private compassAngle = NaN;
  private readonly shifts = new Set<string>();
  private pinned = false;
  private suppressShift = false;
  private route: readonly number[] = [];
  private places: readonly MapPlace[] = [];
  private target: MapPlace | null = null;
  private offers: readonly { x: number; z: number; color: string }[] = [];
  private readonly dots: MapDot[] = [];

  constructor(private readonly view: HTMLCanvasElement, meta: MapMeta, renderer: WebGLRenderer) {
    // The full map fits the core and every street (the region's freeways reach well past it); the
    // build stores that rectangle, since the streets themselves stream by district.
    const frame = { ...meta.streetBounds };
    this.mapFrame = frame;
    this.gl = new MapGL(renderer);
    // The two canvases stay for layout and input only; the HTML default backing store (300 x 150)
    // would hold 180 KB each for nothing.
    view.width = view.height = 0;
    this.full.width = this.full.height = 0;
    const invalidate = () => { this.miniRect = this.fullRect = null; };
    addEventListener('resize', invalidate);
    new ResizeObserver(invalidate).observe(view);
    new ResizeObserver(invalidate).observe(this.full);

    this.button.addEventListener('click', () => this.toggle());
    addEventListener('keydown', (e) => { if (e.code === 'Escape' && this.expanded) this.close(); });
    addEventListener('keydown', (e) => {
      if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') {
        this.shifts.add(e.code);
        this.refreshVisibility();
      } else if (e.code === 'KeyM' && !e.repeat) {
        e.preventDefault();
        this.toggle();
      } else if (this.expanded && (e.code === 'Equal' || e.code === 'NumpadAdd')) {
        e.preventDefault();
        this.zoom(1.25);
      } else if (this.expanded && (e.code === 'Minus' || e.code === 'NumpadSubtract')) {
        e.preventDefault();
        this.zoom(0.8);
      } else if (this.expanded && e.code === 'KeyF' && !e.repeat) {
        e.preventDefault();
        this.fitAll = true;
      }
    });
    addEventListener('keyup', (e) => {
      this.shifts.delete(e.code);
      if (!this.shifts.size) this.suppressShift = false;
      this.refreshVisibility();
    });
    addEventListener('blur', () => {
      this.shifts.clear();
      this.suppressShift = false;
      this.refreshVisibility();
    });

    // The overlay is click-through except the map itself, which owns wheel and drag.
    this.full.addEventListener('wheel', (e) => {
      if (!this.expanded) return;
      e.preventDefault();
      // Holding Shift (the peek) turns a mouse wheel sideways on macOS: deltaY is 0 and the
      // notch arrives as deltaX. Line and page deltas are scaled to pixels.
      const raw = e.deltaY || e.deltaX;
      const delta = raw * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
      if (delta) this.zoom(Math.exp(-Math.max(-200, Math.min(200, delta)) * WHEEL_ZOOM));
    }, { passive: false });
    let drag: { id: number; x: number; y: number; cx: number; cz: number; taxiX: number; taxiZ: number } | null = null;
    this.full.addEventListener('pointerdown', (e) => {
      if (!this.expanded || e.button !== 0) return;
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, cx: this.viewX, cz: this.viewZ, taxiX: this.taxiX, taxiZ: this.taxiZ };
      this.fitAll = false;
      this.full.setPointerCapture(e.pointerId);
      this.full.style.cursor = 'grabbing';
    });
    this.full.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const rect = this.full.getBoundingClientRect();
      const scale = Math.min(rect.width, rect.height) / this.viewSpan;
      this.pan = {
        x: drag.cx - (e.clientX - drag.x) / scale,
        z: drag.cz - (e.clientY - drag.y) / scale,
        at: performance.now(),
        taxiX: drag.taxiX,
        taxiZ: drag.taxiZ,
      };
    });
    const release = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      drag = null;
      this.full.style.cursor = 'grab';
    };
    this.full.addEventListener('pointerup', release);
    this.full.addEventListener('pointercancel', release);
  }

  get expanded() { return !this.overlay.hidden; }

  /**
   * The vector map streams in 2 km chunks: the ones the minimap and (while open) the full map can
   * see are fetched, one decoded and uploaded per frame, and the ones no view has needed for a
   * while are dropped past CHUNK_KEEP. Until a chunk arrives its square shows plain land.
   */
  setVectorSource(meta: VectorChunksMeta, fetch: (id: string) => Promise<ArrayBuffer>) {
    this.chunkMeta = meta;
    this.fetchChunk = fetch;
    for (const c of meta.list) this.chunkAt.set(`${c.i},${c.j}`, c.id);
  }

  /** Mark every chunk overlapping the rectangle as in view now. */
  private wantChunks(x0: number, z0: number, x1: number, z1: number, now: number) {
    const m = this.chunkMeta;
    if (!m) return;
    for (let j = Math.floor((z0 - m.z0) / m.size); j <= Math.floor((z1 - m.z0) / m.size); j++) {
      for (let i = Math.floor((x0 - m.x0) / m.size); i <= Math.floor((x1 - m.x0) / m.size); i++) {
        const id = this.chunkAt.get(`${i},${j}`);
        if (id) this.chunkUsed.set(id, now);
      }
    }
  }

  /** Fetch the wanted chunks nearest (x, z) first, upload one arrival per frame, drop idle ones. */
  private pumpChunks(x: number, z: number, now: number) {
    const m = this.chunkMeta;
    if (!m || !this.fetchChunk) return;
    const arrived = this.chunkReady.shift();
    if (arrived) {
      if (now - (this.chunkUsed.get(arrived.id) ?? 0) < CHUNK_IDLE_MS) {
        this.gl.addChunk(arrived.id, decodeVectorMap(arrived.buffer));
        this.hasVectors = true;
      }
    }
    const resident = new Set(this.gl.chunkIds());
    if (this.chunkInflight.size < CHUNK_INFLIGHT) {
      const wanted = [...this.chunkUsed].filter(([id, at]) => now - at < CHUNK_IDLE_MS && !resident.has(id) && !this.chunkInflight.has(id) && !this.chunkReady.some((r) => r.id === id));
      const centre = (id: string) => {
        const c = m.list.find((e) => e.id === id)!;
        return Math.hypot(m.x0 + (c.i + 0.5) * m.size - x, m.z0 + (c.j + 0.5) * m.size - z);
      };
      wanted.sort((a, b) => centre(a[0]) - centre(b[0]));
      for (const [id] of wanted.slice(0, CHUNK_INFLIGHT - this.chunkInflight.size)) {
        this.chunkInflight.add(id);
        this.fetchChunk(id)
          .then((buffer) => this.chunkReady.push({ id, buffer }))
          .catch((error) => console.warn(`SeaTaxi: map chunk ${id} failed to load`, error))
          .finally(() => this.chunkInflight.delete(id));
      }
    }
    if (resident.size > CHUNK_KEEP) {
      const idle = [...resident].filter((id) => now - (this.chunkUsed.get(id) ?? 0) >= CHUNK_IDLE_MS)
        .sort((a, b) => (this.chunkUsed.get(a) ?? 0) - (this.chunkUsed.get(b) ?? 0));
      for (const id of idle.slice(0, resident.size - CHUNK_KEEP)) {
        this.gl.removeChunk(id);
        this.chunkUsed.delete(id);
      }
    }
  }

  /** Dev check (window.__game.minimap): canvas bytes the maps hold (none: they draw into the
   * game's canvas), GPU buffer bytes, CPU bytes kept after upload, and the last draw calls. */
  memoryBytes() {
    const canvas = this.view.width * this.view.height * 4 + this.full.width * this.full.height * 4;
    return { canvas, gpu: this.gl.gpuBytes, cpu: this.gl.cpuBytes, vectorsLoaded: this.hasVectors };
  }

  /** Draw calls of the last minimap and full-map renders. */
  readonly calls = { minimap: 0, full: 0 };

  setNavigation(route: readonly number[], places: readonly MapPlace[], target: MapPlace | null) {
    this.route = route;
    this.places = places;
    this.target = target;
  }

  /** Waiting riders: a dot each, in their ride-length color (positions are read every frame). */
  setOffers(offers: readonly { x: number; z: number; color: string }[]) {
    this.offers = offers;
  }

  private toggle() {
    if (this.expanded) this.close();
    else {
      this.pinned = true;
      this.pan = null;
      this.fitAll = false;
      this.refreshVisibility();
    }
  }

  private close() {
    this.pinned = false;
    this.pan = null;
    this.fitAll = false;
    this.suppressShift = this.shifts.size > 0;
    this.refreshVisibility();
  }

  private refreshVisibility() {
    const visible = this.pinned || (this.shifts.size > 0 && !this.suppressShift);
    // Opening always recentres on the taxi; the wheel zoom persists across openings.
    if (visible && this.overlay.hidden) {
      this.pan = null;
      this.fitAll = false;
      this.fullRect = null;
    }
    this.overlay.hidden = !visible;
    this.button.setAttribute('aria-expanded', String(visible));
  }

  /** Metres across the shorter side of the map at the widest zoom: the whole region. */
  private fitSpan() {
    const frame = this.mapFrame;
    const w = Math.max(1, this.full.clientWidth);
    const h = Math.max(1, this.full.clientHeight);
    const scale = Math.min(w / (frame.x1 - frame.x0), h / (frame.z1 - frame.z0));
    return Math.min(w, h) / scale;
  }

  /** Wheel and +/- zoom; `factor` > 1 zooms in (smaller span). Clamped to the region and 600 m. */
  private zoom(factor: number) {
    const from = this.fitAll ? this.fitSpan() : this.span;
    this.fitAll = false;
    this.span = Math.min(this.fitSpan(), Math.max(MAP_SPAN_MIN, from / factor));
  }

  /**
   * Draw both maps into the game's canvas: call after the frame's post-processing, every frame
   * the HUD is up (the canvas is redrawn each frame, so the maps are too). (x, z) is the taxi and
   * (dx, dz) its heading.
   */
  render(x: number, z: number, dx: number, dz: number, speed: number) {
    this.miniRect ??= this.view.getBoundingClientRect();
    const mini = this.miniRect;
    // A hidden HUD (fly mode, display: none) measures 0: nothing to draw into.
    if (mini.width < 8) return;
    this.gl.setRoute(this.route);
    const dots = this.dots;
    dots.length = this.offers.length + (this.target ? 1 : 0);
    this.offers.forEach((o, i) => {
      const dot = (dots[i] ??= { x: 0, z: 0, color: '', radius: 0, stroke: 0 });
      dot.x = o.x;
      dot.z = o.z;
      dot.color = o.color;
      dot.radius = 5.5;
      dot.stroke = 1.6;
    });
    if (this.target) {
      const dot = (dots[this.offers.length] ??= { x: 0, z: 0, color: '', radius: 0, stroke: 0 });
      dot.x = this.target.x;
      dot.z = this.target.z;
      dot.color = '#efb43b';
      dot.radius = 7;
      dot.stroke = 2;
    }
    this.gl.setDots(dots);

    // The full map first: the minimap sits on top of it, as the HUD always has.
    if (this.expanded) this.renderFull(x, z, dx, dz);

    // Zoom out as speed builds: ~170 m of radius when crawling, ~330 m flat out.
    const radius = mini.width / 2 - RING_INSET;
    const radiusMeters = 170 + Math.min(1, speed / 50) * 160;
    const theta = -Math.PI / 2 - Math.atan2(dz, dx);
    const view: MapView = {
      left: mini.left, top: mini.top, width: mini.width, height: mini.height,
      x, z, mpp: radiusMeters / radius, rotation: theta, circle: radius, opacity: 1,
    };
    const now = performance.now();
    const reach = radiusMeters * Math.SQRT2 + CHUNK_MARGIN;
    this.wantChunks(x - reach, z - reach, x + reach, z + reach, now);
    this.gl.render(view);
    this.pumpChunks(x, z, now);
    this.calls.minimap = this.gl.calls;
    // The N marker rides the ring at north; the compass turns, the letter stays upright.
    // compassAngle starts as NaN, and any comparison with NaN is false: test "not close" instead.
    if (!(Math.abs(theta - this.compassAngle) <= 0.002)) {
      this.compassAngle = theta;
      this.compass.style.transform = `rotate(${theta}rad)`;
      this.north.style.transform = `rotate(${-theta}rad)`;
    }
  }

  private renderFull(x: number, z: number, dx: number, dz: number) {
    this.fullRect ??= this.full.getBoundingClientRect();
    const rect = this.fullRect;
    const w = rect.width;
    const h = rect.height;
    if (w < 1 || h < 1) return;
    if (this.pan) {
      const moved = Math.hypot(x - this.pan.taxiX, z - this.pan.taxiZ);
      if (performance.now() - this.pan.at > PAN_HOLD_MS || moved > PAN_SNAP_M) this.pan = null;
    }
    const frame = this.mapFrame;
    const span = Math.min(this.fitSpan(), Math.max(MAP_SPAN_MIN, this.fitAll ? this.fitSpan() : this.span));
    const cx = this.fitAll ? (frame.x0 + frame.x1) / 2 : this.pan ? this.pan.x : x;
    const cz = this.fitAll ? (frame.z0 + frame.z1) / 2 : this.pan ? this.pan.z : z;
    const pxPerMeter = Math.min(w, h) / span;
    this.viewX = cx;
    this.viewZ = cz;
    this.viewSpan = span;
    this.taxiX = x;
    this.taxiZ = z;
    const halfW = (w / 2) / pxPerMeter;
    const halfH = (h / 2) / pxPerMeter;
    this.wantChunks(cx - halfW, cz - halfH, cx + halfW, cz + halfH, performance.now());
    this.gl.render({ left: rect.left, top: rect.top, width: w, height: h, x: cx, z: cz, mpp: 1 / pxPerMeter, rotation: 0, circle: 0, opacity: MAP_OPACITY });
    this.calls.full = this.gl.calls;

    const layer = this.labelLayer.style;
    const box = [`${rect.left}px`, `${rect.top}px`, `${w}px`, `${h}px`];
    if (layer.left !== box[0]) layer.left = box[0];
    if (layer.top !== box[1]) layer.top = box[1];
    if (layer.width !== box[2]) layer.width = box[2];
    if (layer.height !== box[3]) layer.height = box[3];
    // The minimap is drawn into the game's canvas, under every DOM label: keep labels off it, as
    // the old map was drawn under the minimap. Its 5 px frame counts.
    const mini = this.miniRect!;
    this.hole.x = mini.left + mini.width / 2 - rect.left;
    this.hole.y = mini.top + mini.height / 2 - rect.top;
    this.hole.r = mini.width / 2 + 5;
    this.placeLabels(w, h, cx, cz, pxPerMeter);
    this.taxiMark.style.transform = `translate(${w / 2 + (x - cx) * pxPerMeter}px, ${h / 2 + (z - cz) * pxPerMeter}px) rotate(${Math.atan2(dz, dx) + Math.PI / 2}rad)`;
    this.destinationArrow(w, h, cx, cz, pxPerMeter);
  }

  /** The minimap's circle in full-map label coordinates: labels stay off it. */
  private readonly hole = { x: 0, y: 0, r: 0 };

  /** A place's label elements, made (and measured) the first time the place is shown. */
  private label(name: string): Label {
    let label = this.labels.get(name);
    if (!label) {
      const dot = document.createElement('i');
      dot.className = 'map-dot';
      const box = document.createElement('span');
      box.className = 'map-name';
      box.textContent = name;
      this.labelLayer.append(dot, box);
      label = { dot, box, width: box.offsetWidth, used: false };
      this.labels.set(name, label);
    }
    return label;
  }

  /**
   * Place names over the full map. The destination goes first so its label never loses a
   * collision; only labels that do not collide are kept, so a zoomed-out view stays readable.
   * Home addresses are only somewhere a rider goes: 96 of them as labels is noise, so one shows
   * only as the destination.
   */
  private placeLabels(w: number, h: number, cx: number, cz: number, pxPerMeter: number) {
    for (const label of this.labels.values()) label.used = false;
    const boxes: { x: number; y: number; w: number }[] = [];
    const half = 9;
    const hole = this.hole;
    const place = (p: MapPlace) => {
      const label = this.label(p.name);
      label.used = true;
      const px = w / 2 + (p.x - cx) * pxPerMeter;
      const py = h / 2 + (p.z - cz) * pxPerMeter;
      const tw = label.width;
      const inView = !(px < -tw || px > w + tw || py < 0 || py > h) && Math.hypot(px - hole.x, py - hole.y) > hole.r;
      const tx = Math.max(0, Math.min(w - tw, px + 6));
      // Nearest point of the name box to the minimap's centre.
      const nx = Math.max(tx, Math.min(tx + tw, hole.x)) - hole.x;
      const ny = Math.max(py - half, Math.min(py + half, hole.y)) - hole.y;
      const fits = inView && Math.hypot(nx, ny) > hole.r && !boxes.some((b) => Math.abs(b.y - py) < half * 2 && tx < b.x + b.w && tx + tw > b.x);
      if (fits) boxes.push({ x: tx, y: py, w: tw });
      this.show(label, inView, fits, px, py, tx);
    };
    if (this.target) place(this.target);
    for (const p of this.places) if (p !== this.target && !isHome(p.name)) place(p);
    for (const label of this.labels.values()) if (!label.used) this.show(label, false, false, 0, 0, 0);
  }

  private show(label: Label, dot: boolean, box: boolean, px: number, py: number, tx: number) {
    if (dot) label.dot.style.transform = `translate(${px}px, ${py}px)`;
    if (box) label.box.style.transform = `translate(${tx}px, ${py}px)`;
    if (label.dot.hidden === dot) label.dot.hidden = !dot;
    if (label.box.hidden === box) label.box.hidden = !box;
  }

  /** A destination that is off the visible map gets an arrow on the nearest edge, plus its name. */
  private destinationArrow(w: number, h: number, cx: number, cz: number, pxPerMeter: number) {
    const target = this.target;
    const px = target ? w / 2 + (target.x - cx) * pxPerMeter : 0;
    const py = target ? h / 2 + (target.z - cz) * pxPerMeter : 0;
    const margin = EDGE_MARGIN;
    const off = !!target && this.route.length >= 4 && !(px > margin && px < w - margin && py > margin && py < h - margin);
    if (this.destName.hidden === off) {
      this.destName.hidden = !off;
      // An SVG element has no `hidden` property: its display style it is.
      this.destMark.style.display = off ? '' : 'none';
    }
    if (!target || !off) return;
    if (this.destWidth?.name !== target.name) {
      this.destName.textContent = target.name;
      this.destWidth = { name: target.name, width: this.destName.offsetWidth };
    }
    const dx = px - w / 2;
    const dy = py - h / 2;
    const len = Math.hypot(dx, dy) || 1;
    const tx = dx ? (w / 2 - margin) / Math.abs(dx) : Infinity;
    const ty = dy ? (h / 2 - margin) / Math.abs(dy) : Infinity;
    const t = Math.min(tx, ty);
    const ax = w / 2 + dx * t;
    const ay = h / 2 + dy * t;
    this.destMark.style.transform = `translate(${ax}px, ${ay}px) rotate(${Math.atan2(dy, dx)}rad)`;
    const tw = this.destWidth.width;
    const lx = Math.max(4, Math.min(w - tw - 4, ax - (dx / len) * 40 - tw / 2));
    const ly = Math.max(14, Math.min(h - 14, ay - (dy / len) * 40));
    this.destName.style.transform = `translate(${lx}px, ${ly}px)`;
  }
}
