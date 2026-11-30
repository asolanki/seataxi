import type { Mesh, Scene } from 'three';
import type { Districts, Road } from './districts';
import type { RegionLayerMeta } from './highways';
import type { MapData, MapMeta } from './map';
import type { HeightCrop, StreamTileMeta, StreamWorld, TileRasters, TileTerrainMeta } from './streamtiles';
import { uiScale } from './ui';

/**
 * Heading-up circular minimap. What it paints stays the same size however large the map grows:
 * - the core city's overview, painted once at load from map.bin's coarse rasters (16 m shore and
 *   ground class, 8 m footprints) and the major roads;
 * - a base for the highway region around the core: the lake rings and the overview's roads, its
 *   sea completed once from the region's deferred ground mesh when that arrives;
 * - 500 m detail tiles near the taxi, from the resident stream tiles' 2 m rasters and the loaded
 *   districts' streets, painted a slice per draw and dropped once the taxi has left them behind.
 * Each frame just draws a rotated, zoomed window of these.
 */

const MPP = 1.5; // metres per detail-tile pixel
const OVERVIEW_MPP = 4; // finest overview pixel: the rasters under it are 8 and 16 m
const OVERVIEW_MAX_PIXELS = 4 << 20; // a bigger map gets coarser overview pixels, never a bigger canvas (16 MB)
const REGION_MPP = 5; // metres per region base pixel: fine enough for 12 m freeway lanes
const REGION_MAX_PIXELS = 8 << 20; // today's ~15 x 13 km region fits at REGION_MPP; 32 MB at most
const REGION_PAD = 400; // metres of margin kept around the region, so the HUD never runs off the base
const MAP_OPACITY = 0.62; // full-map base layer over the live game view
const WATER_LEVEL = 0.8;
/** Floats per region tile in map.json: index start and count, bounds min xyz, bounds max xyz, range. */
const REGION_TILE_STRIDE = 9;
/** Linear-space vertex colour below this sum is the build's seabed tint (see scripts/lib/highways.ts). */
const SEABED_TINT = 0.47;
/** Region-base pixels of smooth OSM shoreline the coarse ground mesh may not overwrite (islands only). */
const SHORE_BUFFER = 16;
/** Stream tiles this close to the taxi get a detail canvas, nearest first... */
const DETAIL_RADIUS = 1200;
/** ... which is dropped once the taxi is this far from it. */
const DETAIL_KEEP = 1600;
/** Detail canvases kept at most (under 0.5 MB each); a nearer tile evicts the farthest. */
const MAX_DETAIL = 48;
/** Metres a detail tile reaches past its crop, so rotated neighbours overlap instead of leaving a seam. */
const DETAIL_MARGIN = 3;
/**
 * Detail painting per draw (ms). A step is a fraction of it, and the water's shore window takes at
 * most ~1 ms of its own, so a frame never spends more than ~4 ms on streamed map views.
 */
const PAINT_MS = 1.5;
/** Pixels classified per detail step. */
const STEP_PIXELS = 16384;
/** Roads stroked per detail step. */
const STEP_ROADS = 64;
/** The taxi moving this far rescans which tiles want detail. */
const SCAN_STEP = 100;
/** How far a segment's stroke may reach into a tile: half the widest road and casing, plus the crop overhang and margin. */
const ROAD_REACH = 32;
/** Detail tiles this close to the spawn are painted before the first frame: the HUD's radius at speed. */
const PRIME_RADIUS = 330;
/** Metres across the shorter side of the full map when it opens: a few streets and the route. */
const MAP_SPAN = 2800;
/** Closest full-map zoom, metres across the shorter side. */
const MAP_SPAN_MIN = 600;
/** A dragged map returns to the taxi after this long without map input... */
const PAN_HOLD_MS = 4000;
/** ... or once the taxi has driven this far from where the pan started. */
const PAN_SNAP_M = 300;
/** CSS-pixel inset of the off-screen destination arrow from the map edge. */
const EDGE_MARGIN = 26;

const COLORS = {
  water: [86, 142, 178],
  land: [236, 231, 220],
  park: [176, 212, 156],
  building: [214, 206, 192],
};
const WATER_FILL = `rgb(${COLORS.water.join(',')})`;
const LAND_FILL = `rgb(${COLORS.land.join(',')})`;

const STREET_STYLE: { test: (h: string, k: number) => boolean; fill: string; casing: string; min: number }[] = [
  { test: (h) => h.startsWith('motorway'), fill: '#f2a65a', casing: '#c27a36', min: 6 },
  { test: (_, k) => k >= 4, fill: '#ffe08a', casing: '#c9ab5c', min: 4 },
  { test: (_, k) => k >= 1, fill: '#ffffff', casing: '#b9b2a4', min: 3 },
  { test: () => true, fill: '#f4f1ea', casing: '#cfc8ba', min: 2 },
];

interface Grid {
  cols: number;
  rows: number;
  cell: number;
  x0: number;
  z0: number;
}

/** A raster the painter samples: one value per grid point, the first at (x0, z0). */
interface Layer extends Grid {
  data: ArrayLike<number>;
}

/** A painted base: world rectangle plus its metres-per-pixel. */
interface Frame {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  mpp: number;
}

interface Rect { x0: number; z0: number; x1: number; z1: number }

/** What the painter needs of a road: rank, carriageway width (m), OSM highway class, x, z pairs. */
interface StreetLine { k: number; w: number; h: string; p: number[] }

export interface MapPlace { name: string; x: number; z: number }

/** The resident stream tiles' rasters (the StreamWorld). */
type RasterSource = Pick<StreamWorld, 'residentRasters' | 'onRasters'>;
/** The loaded districts' streets (the Districts store). */
type StreetSource = Pick<Districts, 'roads' | 'onRoads' | 'loadedAt' | 'version'>;

/** A loaded road and the detail-tile buckets it is filed under. */
interface IndexedRoad { road: Road; keys: number[] }

/** A finished detail tile. */
interface Detail {
  key: number;
  frame: Frame;
  canvas: HTMLCanvasElement;
  /** Region-base generation copied under it where it reaches past the core; -1 when it does not. */
  epoch: number;
}

/** A stream tile that wants detail, and its distance from the taxi. */
interface Candidate { key: number; i: number; j: number; dist: number }

type Stage = 'shore' | 'ground' | 'put' | 'collect' | 'casing' | 'fill';

/** A detail tile being painted, one step at a time, into a canvas nothing draws yet. */
interface Paint {
  key: number;
  i: number;
  j: number;
  frame: Frame;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  epoch: number;
  /** The tile's 2 m crops, held until its pixels are in the canvas. */
  heights: HeightCrop | null;
  shore: Layer | null;
  footprints: Layer | null;
  ground: Layer | null;
  /** Pixels inside the core, painted from the crops: columns [px0, px1), rows [py0, py1). */
  px0: number;
  py0: number;
  px1: number;
  py1: number;
  stage: Stage;
  row: number;
  /** The tile's streets, rank-ordered, and the next one to stroke. */
  roads: Road[];
  index: number;
}

export class Minimap {
  private readonly overview: HTMLCanvasElement;
  private readonly overviewFrame: Frame;
  /** The streamed core's rectangle (the 2 m grid's bounds). */
  private readonly core: Rect;
  private readonly regionBase: HTMLCanvasElement | null;
  private readonly region: Frame | null;
  /** The region's bounds: the widest zoom and F fit exactly this, without the HUD margin. */
  private readonly mapFrame: Rect | null;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly regionLayers: readonly RegionLayerMeta[] | null;
  /** The overview's roads outside the core: the region base's streets. */
  private readonly regionRoads: readonly StreetLine[];
  private readonly lakes: MapMeta['lakes'];
  private regionMeshPainted = false;
  /** Bumps when the region base is repainted, so detail tiles that copied it repaint too. */
  private regionEpoch = 0;
  private ticks = 0;
  private readonly tileSize: number;
  /** The tiles' crops: 2 m cell and height quantisation, and the shore byte encoding. */
  private readonly terrain: MapMeta['terrain'];
  private readonly shoreSpec: MapMeta['shore'];
  /** Shore bytes below this are water. */
  private readonly waterBelow: number;
  /** Every stream tile, by tile key: its terrain crop's rect, when it has one. */
  private readonly tileMeta = new Map<number, StreamTileMeta>();
  /** Resident tiles' rasters, by tile key. */
  private readonly rasters = new Map<number, TileRasters>();
  /** Loaded roads, filed under every tile their strokes may reach. */
  private readonly indexed = new Map<number, IndexedRoad>();
  private readonly buckets = new Map<number, IndexedRoad[]>();
  private readonly details = new Map<number, Detail>();
  /** The same tiles as a list, so drawing iterates without allocating. */
  private readonly detailList: Detail[] = [];
  /** Tiles that want detail, nearest first, as of the last scan. */
  private readonly queue: Candidate[] = [];
  private job: Paint | null = null;
  private dirty = true;
  private scanX = 0;
  private scanZ = 0;
  private streetsVersion = -1;
  /** One detail tile's pixels and its shore bytes; reused by every tile. */
  private scratch: ImageData | null = null;
  private shoreBytes = new Uint8Array(0);
  /** Full-map zoom, metres across its shorter side; persists for the session. */
  private span = MAP_SPAN;
  private fitAll = false;
  private pan: { x: number; z: number; at: number; taxiX: number; taxiZ: number } | null = null;
  private meshBounds: Rect | null = null;
  private edges: { left: HTMLCanvasElement; right: HTMLCanvasElement; top: HTMLCanvasElement; bottom: HTMLCanvasElement } | null = null;
  /** Last drawn view, for wheel and pointer input. */
  private viewX = 0;
  private viewZ = 0;
  private viewSpan = MAP_SPAN;
  private taxiX = 0;
  private taxiZ = 0;
  private readonly full = document.getElementById('full-map') as HTMLCanvasElement;
  private readonly overlay = document.getElementById('map-overlay')!;
  private readonly button = document.getElementById('map-toggle') as HTMLButtonElement;
  private readonly shifts = new Set<string>();
  private pinned = false;
  private suppressShift = false;
  private route: readonly number[] = [];
  private places: readonly MapPlace[] = [];
  private target: MapPlace | null = null;
  private offers: readonly { x: number; z: number; color: string }[] = [];

  constructor(
    private readonly view: HTMLCanvasElement,
    meta: MapMeta,
    rasters: Pick<MapData, 'ground' | 'shore' | 'footprints'>,
    tiles: RasterSource,
    private readonly streets: StreetSource,
    private readonly scene: Scene,
  ) {
    this.regionLayers = meta.region?.layers ?? null;
    this.lakes = meta.lakes;
    this.terrain = meta.terrain;
    this.shoreSpec = meta.shore;
    this.waterBelow = (WATER_LEVEL - meta.shore.base) / meta.shore.step;
    this.tileSize = meta.tiles.size;
    const grid = meta.terrain;
    const core: Rect = {
      x0: grid.x0,
      z0: grid.z0,
      x1: grid.x0 + (grid.cols - 1) * grid.cell,
      z1: grid.z0 + (grid.rows - 1) * grid.cell,
    };
    this.core = core;

    // The overview covers the core once; a core too big for OVERVIEW_MAX_PIXELS at OVERVIEW_MPP
    // gets coarser pixels rather than a bigger canvas.
    const mpp = Math.max(OVERVIEW_MPP, Math.sqrt(((core.x1 - core.x0) * (core.z1 - core.z0)) / OVERVIEW_MAX_PIXELS));
    this.overview = document.createElement('canvas');
    this.overview.width = Math.ceil((core.x1 - core.x0) / mpp);
    this.overview.height = Math.ceil((core.z1 - core.z0) / mpp);
    this.overviewFrame = { x0: core.x0, z0: core.z0, x1: core.x0 + this.overview.width * mpp, z1: core.z0 + this.overview.height * mpp, mpp };
    const overviewCtx = this.overview.getContext('2d')!;
    const image = overviewCtx.createImageData(this.overview.width, this.overview.height);
    paintRows(
      image, this.overviewFrame, 0, image.width, 0, image.height,
      { ...meta.shoreGrid, data: rasters.shore }, this.waterBelow,
      { ...meta.footprintGrid, data: rasters.footprints }, { ...meta.ground, data: rasters.ground },
    );
    overviewCtx.putImageData(image, 0, 0);
    paintStreets(this.overview, this.overviewFrame, meta.overview.roads);

    // An overview road crossing the seam is painted on both bases; the core's layers are drawn on
    // top, so the finer one wins inside the city.
    const outside = meta.region ? meta.overview.roads.filter((r) => roadOutside(r.p, core)) : [];
    this.regionRoads = outside;
    if (meta.region) {
      const bounds = regionBounds(meta.region.layers, outside, core);
      const x0 = bounds.x0 - REGION_PAD;
      const z0 = bounds.z0 - REGION_PAD;
      const x1 = bounds.x1 + REGION_PAD;
      const z1 = bounds.z1 + REGION_PAD;
      const region: Frame = { x0, z0, x1, z1, mpp: Math.max(REGION_MPP, Math.sqrt(((x1 - x0) * (z1 - z0)) / REGION_MAX_PIXELS)) };
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil((x1 - x0) / region.mpp);
      canvas.height = Math.ceil((z1 - z0) / region.mpp);
      paintRegion(canvas, region, meta.lakes, outside);
      this.region = region;
      this.mapFrame = bounds;
      this.regionBase = canvas;
    } else {
      this.region = null;
      this.mapFrame = null;
      this.regionBase = null;
    }

    // Detail sources: the stream tiles' crops and the districts' streets, as they come and go.
    for (const tile of meta.tiles.list) {
      this.tileMeta.set(tileKey(Math.round(tile.x / this.tileSize), Math.round(tile.z / this.tileSize)), tile);
    }
    for (const r of tiles.residentRasters()) this.rasters.set(tileKey(r.i, r.j), r);
    tiles.onRasters((added, removed) => {
      for (const id of removed) {
        for (const [key, r] of this.rasters) {
          if (r.id !== id) continue;
          this.rasters.delete(key);
          break;
        }
      }
      for (const r of added) this.rasters.set(tileKey(r.i, r.j), r);
      this.dirty = true;
    });
    for (const road of streets.roads.values()) this.indexRoad(road);
    streets.onRoads((added, removed) => {
      for (const road of removed) this.unindexRoad(road);
      for (const road of added) this.indexRoad(road);
      this.dirty = true;
    });

    this.ctx = view.getContext('2d')!;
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
      this.zoom(e.deltaY < 0 ? 1.12 : 1 / 1.12);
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

    this.prime(meta.spawn.x, meta.spawn.z);
  }

  get expanded() { return !this.overlay.hidden; }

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
    }
    this.overlay.hidden = !visible;
    this.button.setAttribute('aria-expanded', String(visible));
  }

  /** Metres across the shorter side of the map at the widest zoom: the whole region. */
  private fitSpan() {
    const frame = this.mapFrame ?? this.core;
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

  /** Route, riders and target in world metres; `pxPerMeter` is device pixels, so line widths
   * stay a constant CSS size at both map scales. */
  private navigation(ctx: CanvasRenderingContext2D, pxPerMeter: number) {
    const k = Math.min(devicePixelRatio, 2) / pxPerMeter;
    if (this.route.length >= 4) {
      ctx.beginPath();
      for (let i = 0; i < this.route.length; i += 2) {
        if (i === 0) ctx.moveTo(this.route[i], this.route[i + 1]);
        else ctx.lineTo(this.route[i], this.route[i + 1]);
      }
      ctx.lineJoin = ctx.lineCap = 'round';
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 7 * k;
      ctx.stroke();
      ctx.strokeStyle = '#087e83';
      ctx.lineWidth = 4 * k;
      ctx.stroke();
    }
    for (const o of this.offers) {
      ctx.beginPath();
      ctx.arc(o.x, o.z, 5.5 * k, 0, Math.PI * 2);
      ctx.fillStyle = o.color;
      ctx.fill();
      ctx.lineWidth = 1.6 * k;
      ctx.strokeStyle = '#26333c';
      ctx.stroke();
    }
    if (this.target) {
      ctx.beginPath();
      ctx.arc(this.target.x, this.target.z, 7 * k, 0, Math.PI * 2);
      ctx.fillStyle = '#efb43b';
      ctx.fill();
      ctx.lineWidth = 2 * k;
      ctx.strokeStyle = '#26333c';
      ctx.stroke();
    }
  }

  /** The core's overview, then every detail tile reaching the world rect [x0, x1] x [z0, z1]. */
  private drawBases(ctx: CanvasRenderingContext2D, x0: number, z0: number, x1: number, z1: number) {
    drawFrame(ctx, this.overview, this.overviewFrame);
    for (let n = 0; n < this.detailList.length; n++) {
      const detail = this.detailList[n];
      const f = detail.frame;
      if (f.x1 < x0 || f.x0 > x1 || f.z1 < z0 || f.z0 > z1) continue;
      drawFrame(ctx, detail.canvas, f);
    }
  }

  private drawFull(x: number, z: number, dx: number, dz: number) {
    const dpr = Math.min(devicePixelRatio, 2);
    const w = Math.max(1, Math.round(this.full.clientWidth * dpr));
    const h = Math.max(1, Math.round(this.full.clientHeight * dpr));
    if (this.full.width !== w || this.full.height !== h) { this.full.width = w; this.full.height = h; }
    const ctx = this.full.getContext('2d')!;
    if (this.pan) {
      const moved = Math.hypot(x - this.pan.taxiX, z - this.pan.taxiZ);
      if (performance.now() - this.pan.at > PAN_HOLD_MS || moved > PAN_SNAP_M) this.pan = null;
    }
    const frame = this.mapFrame ?? this.core;
    const span = Math.min(this.fitSpan(), Math.max(MAP_SPAN_MIN, this.fitAll ? this.fitSpan() : this.span));
    const cx = this.fitAll ? (frame.x0 + frame.x1) / 2 : this.pan ? this.pan.x : x;
    const cz = this.fitAll ? (frame.z0 + frame.z1) / 2 : this.pan ? this.pan.z : z;
    const pxPerMeter = Math.min(w, h) / span;
    this.viewX = cx;
    this.viewZ = cz;
    this.viewSpan = span;
    this.taxiX = x;
    this.taxiZ = z;
    const left = cx - (w / 2) / pxPerMeter;
    const right = cx + (w / 2) / pxPerMeter;
    const top = cz - (h / 2) / pxPerMeter;
    const bottom = cz + (h / 2) / pxPerMeter;
    ctx.clearRect(0, 0, w, h);
    // The bases are stacked opaque, as on the HUD (region, overview, detail tiles), then faded to
    // MAP_OPACITY with the map paper laid behind them: the same pixels as paper plus one see-through
    // layer, so the city keeps driving underneath and overlapping bases never darken.
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.scale(pxPerMeter, pxPerMeter);
    ctx.translate(-cx, -cz);
    ctx.imageSmoothingQuality = 'high';
    if (this.regionBase && this.region) {
      drawFrame(ctx, this.regionBase, this.region);
      // Continue the region's land and water past the base's margin, so a view that is centred
      // on a taxi near the region edge still shows map rather than invented void.
      if (this.edges && this.meshBounds) {
        const mb = this.meshBounds;
        if (left < mb.x0) ctx.drawImage(this.edges.left, left, mb.z0, mb.x0 - left, mb.z1 - mb.z0);
        if (right > mb.x1) ctx.drawImage(this.edges.right, mb.x1, mb.z0, right - mb.x1, mb.z1 - mb.z0);
        if (top < mb.z0) ctx.drawImage(this.edges.top, left, top, right - left, mb.z0 - top);
        if (bottom > mb.z1) ctx.drawImage(this.edges.bottom, left, mb.z1, right - left, bottom - mb.z1);
      }
    }
    this.drawBases(ctx, left, top, right, bottom);
    ctx.restore();
    ctx.globalAlpha = MAP_OPACITY;
    ctx.fillStyle = LAND_FILL;
    ctx.globalCompositeOperation = 'destination-in';
    ctx.fillRect(0, 0, w, h);
    // Map paper, so the view never shows the live game through a gap at the data's edge.
    ctx.globalCompositeOperation = 'destination-over';
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.scale(pxPerMeter, pxPerMeter);
    ctx.translate(-cx, -cz);
    this.navigation(ctx, pxPerMeter);
    ctx.restore();
    ctx.textAlign = 'start';
    ctx.font = `600 ${12 * dpr}px system-ui`;
    ctx.textBaseline = 'middle';
    const boxes: { x: number; y: number; w: number }[] = [];
    for (const p of this.places) {
      const px = w / 2 + (p.x - cx) * pxPerMeter;
      const py = h / 2 + (p.z - cz) * pxPerMeter;
      const tw = ctx.measureText(p.name).width + 12 * dpr;
      if (px < -tw || px > w + tw || py < 0 || py > h) continue;
      const tx = Math.max(0, Math.min(w - tw, px + 6 * dpr));
      ctx.fillStyle = '#26333c';
      ctx.beginPath(); ctx.arc(px, py, 3 * dpr, 0, Math.PI * 2); ctx.fill();
      // Only labels that do not collide are kept, so a zoomed-out view stays readable.
      const half = 9 * dpr;
      if (boxes.some((b) => Math.abs(b.y - py) < half * 2 && tx < b.x + b.w && tx + tw > b.x)) continue;
      boxes.push({ x: tx, y: py, w: tw });
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      ctx.fillRect(tx, py - half, tw, half * 2);
      ctx.fillStyle = '#26333c'; ctx.fillText(p.name, tx + 6 * dpr, py);
    }
    ctx.save();
    ctx.translate(w / 2 + (x - cx) * pxPerMeter, h / 2 + (z - cz) * pxPerMeter);
    ctx.rotate(Math.atan2(dz, dx) + Math.PI / 2);
    ctx.beginPath(); ctx.moveTo(0, -11 * dpr); ctx.lineTo(8 * dpr, 9 * dpr); ctx.lineTo(0, 5 * dpr); ctx.lineTo(-8 * dpr, 9 * dpr); ctx.closePath();
    ctx.fillStyle = '#087e83'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2 * dpr; ctx.fill(); ctx.stroke(); ctx.restore();
    this.destinationArrow(ctx, w, h, cx, cz, pxPerMeter, dpr);
  }

  /** A destination that is off the visible map gets an arrow on the nearest edge, plus its name. */
  private destinationArrow(ctx: CanvasRenderingContext2D, w: number, h: number, cx: number, cz: number, pxPerMeter: number, dpr: number) {
    const target = this.target;
    if (!target || this.route.length < 4) return;
    const px = w / 2 + (target.x - cx) * pxPerMeter;
    const py = h / 2 + (target.z - cz) * pxPerMeter;
    const margin = EDGE_MARGIN * dpr;
    if (px > margin && px < w - margin && py > margin && py < h - margin) return;
    const dx = px - w / 2;
    const dy = py - h / 2;
    const len = Math.hypot(dx, dy) || 1;
    const tx = dx ? (w / 2 - margin) / Math.abs(dx) : Infinity;
    const ty = dy ? (h / 2 - margin) / Math.abs(dy) : Infinity;
    const t = Math.min(tx, ty);
    const ax = w / 2 + dx * t;
    const ay = h / 2 + dy * t;
    ctx.save();
    ctx.translate(ax, ay);
    ctx.rotate(Math.atan2(dy, dx));
    ctx.beginPath();
    ctx.moveTo(11 * dpr, 0);
    ctx.lineTo(-7 * dpr, -7 * dpr);
    ctx.lineTo(-3 * dpr, 0);
    ctx.lineTo(-7 * dpr, 7 * dpr);
    ctx.closePath();
    ctx.fillStyle = '#efb43b';
    ctx.strokeStyle = '#26333c';
    ctx.lineWidth = 2 * dpr;
    ctx.fill();
    ctx.stroke();
    ctx.restore();
    ctx.font = `700 ${11 * dpr}px system-ui`;
    const tw = ctx.measureText(target.name).width + 10 * dpr;
    const lx = Math.max(4 * dpr, Math.min(w - tw - 4 * dpr, ax - (dx / len) * 40 * dpr - tw / 2));
    const ly = Math.max(14 * dpr, Math.min(h - 14 * dpr, ay - (dy / len) * 40 * dpr));
    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.fillRect(lx, ly - 8 * dpr, tw, 16 * dpr);
    ctx.fillStyle = '#26333c';
    ctx.textAlign = 'center';
    ctx.fillText(target.name, lx + tw / 2, ly);
    ctx.textAlign = 'start';
  }

  /**
   * Classify the region's land and water from its own ground mesh (the build tints sea-bed
   * vertices): the Sound and any water the core's edge cannot describe, plus the islands the
   * outer-only lake rings flood. It arrives with the deferred geometry, so do it once — not per
   * frame — as soon as the mesh is in the scene. Until then the base is land plus the lake rings.
   */
  private paintRegionMesh() {
    const region = this.region;
    const layers = this.regionLayers;
    if (!region || !layers || !this.regionBase) return;
    const group = this.scene.getObjectByName('region');
    if (!group) return;
    const layer = layers.findIndex((l) => l.name === 'ground');
    if (layer < 0) { this.regionMeshPainted = true; return; }
    let first = 0;
    for (let i = 0; i < layer; i++) first += layers[i].tiles.length / REGION_TILE_STRIDE;
    const tiles = layers[layer].tiles.length / REGION_TILE_STRIDE;
    if (group.children.length < first + tiles) return;
    const source = (group.children[first] as Mesh).geometry;
    const pos = source.getAttribute('position');
    const col = source.getAttribute('color');
    if (!pos || !col) { this.regionMeshPainted = true; return; }

    const canvas = this.regionBase;
    const ctx = canvas.getContext('2d')!;
    // The lake rings are only outer rings, so they flood every island. Classify water from the
    // region's own ground mesh instead: red marks "inside a lake ring" (the smooth OSM shoreline
    // wins there), green marks "deep inside a lake" where the mesh may carve islands back out.
    const maskCanvas = document.createElement('canvas');
    maskCanvas.width = canvas.width;
    maskCanvas.height = canvas.height;
    const maskCtx = maskCanvas.getContext('2d')!;
    maskCtx.setTransform(1 / region.mpp, 0, 0, 1 / region.mpp, -region.x0 / region.mpp, -region.z0 / region.mpp);
    maskCtx.fillStyle = '#fff';
    maskCtx.strokeStyle = '#f00';
    maskCtx.lineWidth = SHORE_BUFFER * region.mpp;
    maskCtx.lineJoin = 'round';
    for (const ring of this.lakes) {
      maskCtx.beginPath();
      for (let i = 0; i < ring.length; i++) {
        if (i === 0) maskCtx.moveTo(ring[i][0], ring[i][1]);
        else maskCtx.lineTo(ring[i][0], ring[i][1]);
      }
      maskCtx.closePath();
      maskCtx.fill();
      maskCtx.stroke();
    }
    const mask = maskCtx.getImageData(0, 0, canvas.width, canvas.height).data;
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const data = img.data;
    const [lr, lg, lb] = COLORS.land;
    const [wr, wg, wb] = COLORS.water;
    const mpp = region.mpp;
    const x0 = region.x0;
    const z0 = region.z0;
    for (let t = first; t < first + tiles; t++) {
      const idx = (group.children[t] as Mesh).geometry.index;
      if (!idx) continue;
      const arr = idx.array;
      for (let k = 0; k < arr.length; k += 3) {
        const a = arr[k];
        const b = arr[k + 1];
        const c = arr[k + 2];
        const ax = pos.getX(a), az = pos.getZ(a);
        const bx = pos.getX(b), bz = pos.getZ(b);
        const cx = pos.getX(c), cz = pos.getZ(c);
        // Skirt and vertical wall triangles project to a line: nothing to paint from above.
        if ((bx - ax) * (cz - az) - (cx - ax) * (bz - az) === 0) continue;
        const water = (col.getX(a) + col.getY(a) + col.getZ(a) < SEABED_TINT ? 1 : 0) +
            (col.getX(b) + col.getY(b) + col.getZ(b) < SEABED_TINT ? 1 : 0) +
            (col.getX(c) + col.getY(c) + col.getZ(c) < SEABED_TINT ? 1 : 0) >= 2;
        let px0 = Math.floor((Math.min(ax, bx, cx) - x0) / mpp);
        let px1 = Math.ceil((Math.max(ax, bx, cx) - x0) / mpp);
        let py0 = Math.floor((Math.min(az, bz, cz) - z0) / mpp);
        let py1 = Math.ceil((Math.max(az, bz, cz) - z0) / mpp);
        if (px1 < 0 || px0 >= canvas.width || py1 < 0 || py0 >= canvas.height) continue;
        if (px0 < 0) px0 = 0;
        if (py0 < 0) py0 = 0;
        if (px1 > canvas.width - 1) px1 = canvas.width - 1;
        if (py1 > canvas.height - 1) py1 = canvas.height - 1;
        // Barycentric edge functions; a pixel centre inside any triangle is painted the
        // triangle's surface colour, so the map has no antialiased seams.
        const e0x = bz - cz, e0z = cx - bx, e0c = -(cx - bx) * bz + (cz - bz) * bx;
        const e1x = cz - az, e1z = ax - cx, e1c = -(ax - cx) * cz + (az - cz) * cx;
        const e2x = az - bz, e2z = bx - ax, e2c = -(bx - ax) * az + (bz - az) * ax;
        for (let py = py0; py <= py1; py++) {
          const wz = z0 + (py + 0.5) * mpp;
          const row = py * canvas.width;
          const c0 = e0z * wz + e0c;
          const c1 = e1z * wz + e1c;
          const c2 = e2z * wz + e2c;
          for (let px = px0; px <= px1; px++) {
            const o = (row + px) * 4;
            // Water only outside the lake rings (their smooth outline is already painted);
            // land only deep inside them, where the islands are.
            if (water ? mask[o] >= 128 : mask[o + 1] < 128) continue;
            const wx = x0 + (px + 0.5) * mpp;
            const v0 = e0x * wx + c0;
            const v1 = e1x * wx + c1;
            const v2 = e2x * wx + c2;
            if (!((v0 >= 0 && v1 >= 0 && v2 >= 0) || (v0 <= 0 && v1 <= 0 && v2 <= 0))) continue;
            data[o] = water ? wr : lr;
            data[o + 1] = water ? wg : lg;
            data[o + 2] = water ? wb : lb;
            data[o + 3] = 255;
          }
        }
      }
    }
    ctx.putImageData(img, 0, 0);
    paintStreets(canvas, region, this.regionRoads);

    // Edge strips for the full map: repeat the region's land and water (never its roads) past the
    // base's margin, so a view centred on a taxi near the region edge still shows map, not void.
    let mx0 = Infinity;
    let mz0 = Infinity;
    let mx1 = -Infinity;
    let mz1 = -Infinity;
    for (let i = 0; i < pos.count; i++) {
      const px = pos.getX(i);
      const pz = pos.getZ(i);
      if (px < mx0) mx0 = px;
      if (px > mx1) mx1 = px;
      if (pz < mz0) mz0 = pz;
      if (pz > mz1) mz1 = pz;
    }
    const sx0 = Math.max(0, Math.min(canvas.width - 1, Math.round((mx0 - region.x0) / region.mpp)));
    const sx1 = Math.max(sx0, Math.min(canvas.width - 1, Math.round((mx1 - region.x0) / region.mpp)));
    const sy0 = Math.max(0, Math.min(canvas.height - 1, Math.round((mz0 - region.z0) / region.mpp)));
    const sy1 = Math.max(sy0, Math.min(canvas.height - 1, Math.round((mz1 - region.z0) / region.mpp)));
    const sw = Math.max(1, sx1 - sx0);
    const sh = Math.max(1, sy1 - sy0);
    const edge = (width: number, height: number, sx: number, sy: number) => {
      const src = ctx.getImageData(sx, sy, width, height);
      const out = new ImageData(width, height);
      for (let i = 0; i < src.data.length; i += 4) {
        const color = src.data[i + 2] - src.data[i] > 40 ? COLORS.water : COLORS.land;
        out.data[i] = color[0];
        out.data[i + 1] = color[1];
        out.data[i + 2] = color[2];
        out.data[i + 3] = 255;
      }
      const strip = document.createElement('canvas');
      strip.width = width;
      strip.height = height;
      strip.getContext('2d')!.putImageData(out, 0, 0);
      return strip;
    };
    this.edges = {
      left: edge(1, sh, sx0, sy0),
      right: edge(1, sh, sx1, sy0),
      top: edge(sw, 1, sx0, sy0),
      bottom: edge(sw, 1, sx0, sy1),
    };
    this.meshBounds = {
      x0: region.x0 + sx0 * region.mpp,
      z0: region.z0 + sy0 * region.mpp,
      x1: region.x0 + sx1 * region.mpp,
      z1: region.z0 + sy1 * region.mpp,
    };
    this.regionMeshPainted = true;
    // Detail tiles reaching past the core copied the old base under their streets.
    this.regionEpoch++;
    this.dirty = true;
  }

  /** File a loaded road under every tile its strokes may reach (a segment's box plus ROAD_REACH). */
  private indexRoad(road: Road) {
    if (this.indexed.has(road.id)) return;
    const entry: IndexedRoad = { road, keys: [] };
    this.indexed.set(road.id, entry);
    const size = this.tileSize;
    const p = road.p;
    // Every segment's box (a lone point's, for a one-point road).
    for (let n = 0; n === 0 || n + 3 < p.length; n += 2) {
      const ax = p[n];
      const az = p[n + 1];
      const bx = n + 3 < p.length ? p[n + 2] : ax;
      const bz = n + 3 < p.length ? p[n + 3] : az;
      const i1 = Math.floor((Math.max(ax, bx) + ROAD_REACH) / size);
      const j1 = Math.floor((Math.max(az, bz) + ROAD_REACH) / size);
      for (let j = Math.floor((Math.min(az, bz) - ROAD_REACH) / size); j <= j1; j++) {
        for (let i = Math.floor((Math.min(ax, bx) - ROAD_REACH) / size); i <= i1; i++) {
          const key = tileKey(i, j);
          if (entry.keys.includes(key)) continue;
          entry.keys.push(key);
          const bucket = this.buckets.get(key);
          if (bucket) bucket.push(entry);
          else this.buckets.set(key, [entry]);
        }
      }
    }
  }

  private unindexRoad(road: Road) {
    const entry = this.indexed.get(road.id);
    if (!entry) return;
    this.indexed.delete(road.id);
    for (const key of entry.keys) {
      const bucket = this.buckets.get(key);
      if (!bucket) continue;
      const at = bucket.indexOf(entry);
      if (at >= 0) {
        bucket[at] = bucket[bucket.length - 1];
        bucket.pop();
      }
      if (!bucket.length) this.buckets.delete(key);
    }
  }

  /**
   * A tile can be painted once its district's streets are in (a loaded district carries every
   * road within 60 m of it, so the tile's streets are complete) and, where it has terrain, its
   * crops are resident. A tile without terrain only adds streets over the bases.
   */
  private ready(i: number, j: number, key: number): boolean {
    const size = this.tileSize;
    if (!this.streets.loadedAt((i + 0.5) * size, (j + 0.5) * size)) return false;
    return this.tileMeta.get(key)?.terrain ? this.rasters.has(key) : this.buckets.has(key);
  }

  /** Drop the detail the taxi has left behind and list the tiles that want it, nearest first. */
  private scan(x: number, z: number) {
    this.dirty = false;
    this.scanX = x;
    this.scanZ = z;
    for (let n = this.detailList.length - 1; n >= 0; n--) {
      const detail = this.detailList[n];
      if (rectDistance(detail.frame, x, z) > DETAIL_KEEP) this.release(detail);
    }
    this.queue.length = 0;
    const size = this.tileSize;
    const i1 = Math.floor((x + DETAIL_RADIUS) / size);
    const j1 = Math.floor((z + DETAIL_RADIUS) / size);
    for (let j = Math.floor((z - DETAIL_RADIUS) / size); j <= j1; j++) {
      for (let i = Math.floor((x - DETAIL_RADIUS) / size); i <= i1; i++) {
        const dist = Math.hypot(Math.max(i * size - x, 0, x - (i + 1) * size), Math.max(j * size - z, 0, z - (j + 1) * size));
        if (dist > DETAIL_RADIUS) continue;
        const key = tileKey(i, j);
        const done = this.details.get(key);
        if (done && (done.epoch < 0 || done.epoch === this.regionEpoch)) continue;
        if (this.job?.key === key || !this.ready(i, j, key)) continue;
        this.queue.push({ key, i, j, dist });
      }
    }
    this.queue.sort((a, b) => a.dist - b.dist);
  }

  /** Start painting the nearest tile still ready, making room by evicting a farther one. */
  private start(x: number, z: number): boolean {
    for (let next = this.queue.shift(); next; next = this.queue.shift()) {
      if (!this.ready(next.i, next.j, next.key)) continue;
      if (!this.details.has(next.key) && this.detailList.length >= MAX_DETAIL) {
        let far: Detail | null = null;
        let farDist = next.dist;
        for (const detail of this.detailList) {
          const dist = rectDistance(detail.frame, x, z);
          if (dist > farDist) {
            far = detail;
            farDist = dist;
          }
        }
        // Every kept tile is nearer than this one: nothing further down the queue fits either.
        if (!far) {
          this.queue.length = 0;
          return false;
        }
        this.release(far);
      }
      this.job = this.begin(next);
      return true;
    }
    return false;
  }

  /**
   * A detail tile's world rect: its terrain crop (neighbouring crops share their edges), reaching
   * on to the tile's own edge where the crop stops at the core's boundary, plus the margin.
   */
  private detailFrame(i: number, j: number, terrain: TileTerrainMeta | undefined): Frame {
    const size = this.tileSize;
    let x0 = i * size;
    let z0 = j * size;
    let x1 = x0 + size;
    let z1 = z0 + size;
    if (terrain) {
      const core = this.core;
      const tx1 = terrain.x + (terrain.cols - 1) * this.terrain.cell;
      const tz1 = terrain.z + (terrain.rows - 1) * this.terrain.cell;
      x0 = terrain.x > core.x0 ? terrain.x : Math.min(terrain.x, x0);
      z0 = terrain.z > core.z0 ? terrain.z : Math.min(terrain.z, z0);
      x1 = tx1 < core.x1 ? tx1 : Math.max(tx1, x1);
      z1 = tz1 < core.z1 ? tz1 : Math.max(tz1, z1);
    }
    x0 -= DETAIL_MARGIN;
    z0 -= DETAIL_MARGIN;
    const w = Math.ceil((x1 + DETAIL_MARGIN - x0) / MPP);
    const h = Math.ceil((z1 + DETAIL_MARGIN - z0) / MPP);
    return { x0, z0, x1: x0 + w * MPP, z1: z0 + h * MPP, mpp: MPP };
  }

  private begin({ key, i, j }: Candidate): Paint {
    const tile = this.tileMeta.get(key);
    const rasters = tile?.terrain ? this.rasters.get(key) ?? null : null;
    const frame = this.detailFrame(i, j, tile?.terrain);
    const canvas = document.createElement('canvas');
    const w = (canvas.width = Math.round((frame.x1 - frame.x0) / MPP));
    const h = (canvas.height = Math.round((frame.z1 - frame.z0) / MPP));
    const ctx = canvas.getContext('2d')!;
    // Pixels whose centre lies inside the core come from the crops; the rest show the bases.
    let px0 = 0;
    let py0 = 0;
    let px1 = 0;
    let py1 = 0;
    if (rasters) {
      const core = this.core;
      px0 = clampInt(Math.ceil((core.x0 - frame.x0) / MPP - 0.5), 0, w);
      py0 = clampInt(Math.ceil((core.z0 - frame.z0) / MPP - 0.5), 0, h);
      px1 = clampInt(Math.floor((core.x1 - frame.x0) / MPP - 0.5) + 1, px0, w);
      py1 = clampInt(Math.floor((core.z1 - frame.z0) / MPP - 0.5) + 1, py0, h);
    }
    const outside = px0 > 0 || py0 > 0 || px1 < w || py1 < h;
    if (outside) this.background(ctx, frame, w, h);
    const cell = this.terrain.cell;
    return {
      key,
      i,
      j,
      frame,
      canvas,
      ctx,
      epoch: outside ? this.regionEpoch : -1,
      heights: rasters?.heights ?? null,
      shore: null,
      footprints: rasters?.footprints ? { ...rasters.footprints, cell } : null,
      ground: rasters?.ground ? { ...rasters.ground, cell } : null,
      px0,
      py0,
      px1,
      py1,
      stage: rasters && px1 > px0 && py1 > py0 ? 'shore' : 'collect',
      row: py0,
      roads: [],
      index: 0,
    };
  }

  /** What the HUD shows under a tile that reaches past the core: water, the region base, the overview. */
  private background(ctx: CanvasRenderingContext2D, frame: Frame, w: number, h: number) {
    ctx.fillStyle = WATER_FILL;
    ctx.fillRect(0, 0, w, h);
    ctx.save();
    ctx.scale(1 / frame.mpp, 1 / frame.mpp);
    ctx.translate(-frame.x0, -frame.z0);
    ctx.imageSmoothingQuality = 'high';
    if (this.regionBase && this.region) drawFrame(ctx, this.regionBase, this.region);
    drawFrame(ctx, this.overview, this.overviewFrame);
    ctx.restore();
  }

  /** One slice of the current paint: a few hundred microseconds whatever the stage. */
  private step() {
    const job = this.job!;
    switch (job.stage) {
      case 'shore': {
        // The crop's heights as shore bytes, exactly as the build encoded the old whole-map raster.
        const crop = job.heights!;
        const n = crop.cols * crop.rows;
        if (this.shoreBytes.length < n) this.shoreBytes = new Uint8Array(n);
        const bytes = this.shoreBytes;
        const { y0, yScale } = this.terrain;
        const { base, step } = this.shoreSpec;
        const a = yScale / step;
        const b = (y0 - base) / step;
        const q = crop.q;
        for (let k = 0; k < n; k++) {
          const v = Math.round(q[k] * a + b);
          bytes[k] = v < 0 ? 0 : v > 255 ? 255 : v;
        }
        job.shore = { data: bytes, cols: crop.cols, rows: crop.rows, cell: this.terrain.cell, x0: crop.x0, z0: crop.z0 };
        job.stage = 'ground';
        return;
      }
      case 'ground': {
        const image = this.scratchFor(job.canvas.width, job.canvas.height);
        const end = Math.min(job.py1, job.row + Math.max(1, Math.floor(STEP_PIXELS / (job.px1 - job.px0))));
        paintRows(image, job.frame, job.px0, job.px1, job.row, end, job.shore!, this.waterBelow, job.footprints, job.ground);
        job.row = end;
        if (end >= job.py1) job.stage = 'put';
        return;
      }
      case 'put': {
        job.ctx.putImageData(this.scratch!, 0, 0, job.px0, job.py0, job.px1 - job.px0, job.py1 - job.py0);
        // The tile's arrays may go as soon as the stream releases them.
        job.heights = job.shore = job.footprints = job.ground = null;
        job.stage = 'collect';
        return;
      }
      case 'collect': {
        const size = this.tileSize;
        if (!this.streets.loadedAt((job.i + 0.5) * size, (job.j + 0.5) * size)) {
          // Its district left mid-paint, so its streets may be incomplete: wait for it to return.
          job.canvas.width = job.canvas.height = 0;
          this.job = null;
          this.dirty = true;
          return;
        }
        const bucket = this.buckets.get(job.key);
        job.roads = bucket ? bucket.map((entry) => entry.road).sort((a, b) => a.k - b.k || a.id - b.id) : [];
        job.ctx.lineCap = 'round';
        job.ctx.lineJoin = 'round';
        job.stage = 'casing';
        return;
      }
      case 'casing':
      case 'fill': {
        const end = Math.min(job.roads.length, job.index + STEP_ROADS);
        strokeStreets(job.ctx, job.frame, job.roads, job.stage === 'casing', job.index, end);
        job.index = end;
        if (end < job.roads.length) return;
        if (job.stage === 'casing') {
          job.stage = 'fill';
          job.index = 0;
          return;
        }
        this.finish(job);
      }
    }
  }

  /** Hand a finished paint to the draw list, in place of the tile's older canvas if it had one. */
  private finish(job: Paint) {
    this.job = null;
    const detail: Detail = { key: job.key, frame: job.frame, canvas: job.canvas, epoch: job.epoch };
    const old = this.details.get(job.key);
    if (old) {
      old.canvas.width = old.canvas.height = 0;
      this.detailList[this.detailList.indexOf(old)] = detail;
    } else {
      this.detailList.push(detail);
    }
    this.details.set(job.key, detail);
  }

  /** Free a detail canvas (a zero-sized canvas gives its pixels back at once). */
  private release(detail: Detail) {
    detail.canvas.width = detail.canvas.height = 0;
    this.details.delete(detail.key);
    const at = this.detailList.indexOf(detail);
    const last = this.detailList.pop()!;
    if (at < this.detailList.length) this.detailList[at] = last;
  }

  /** The scratch pixels, grown to fit a tile of w x h (they never shrink: one tile's worth). */
  private scratchFor(w: number, h: number): ImageData {
    const scratch = this.scratch;
    if (scratch && scratch.width >= w && scratch.height >= h) return scratch;
    this.scratch = new ImageData(Math.max(w, scratch?.width ?? 0), Math.max(h, scratch?.height ?? 0));
    return this.scratch;
  }

  /** Detail work for this draw: rescan when something moved or changed, then paint for PAINT_MS. */
  private pump(x: number, z: number) {
    if (this.streets.version !== this.streetsVersion) {
      this.streetsVersion = this.streets.version;
      this.dirty = true;
    }
    if (this.dirty || Math.abs(x - this.scanX) > SCAN_STEP || Math.abs(z - this.scanZ) > SCAN_STEP) this.scan(x, z);
    if (!this.job && !this.queue.length) return;
    const t0 = performance.now();
    do {
      if (!this.job && !this.start(x, z)) return;
      this.step();
    } while (performance.now() - t0 < PAINT_MS);
  }

  /** The detail the HUD shows at the spawn, painted while loading rather than in the first frames. */
  private prime(x: number, z: number) {
    this.scan(x, z);
    while (this.queue.length && this.queue[0].dist <= PRIME_RADIUS && this.start(x, z)) {
      while (this.job) this.step();
    }
  }

  /** Draw the window around (x, z), rotated so the car's heading (dx, dz) points up. */
  draw(x: number, z: number, dx: number, dz: number, speed: number) {
    if (this.regionBase && !this.regionMeshPainted && (this.ticks++ & 31) === 0) this.paintRegionMesh();
    const dpr = Math.min(devicePixelRatio, 2);
    // clientWidth is the unzoomed CSS size; the HUD's zoom (uiScale) enlarges it on screen.
    const size = Math.round(this.view.clientWidth * uiScale * dpr);
    // A hidden HUD (fly mode, display: none) measures 0: drawing would ask arc() for a negative
    // radius, and the throw would abort the whole frame before it renders.
    if (size < 8) return;
    this.pump(x, z);
    if (this.view.width !== size) this.view.width = this.view.height = size;
    const ctx = this.ctx;
    const c = size / 2;
    const r = c - 2 * dpr;
    // Zoom out as speed builds: ~170 m of radius when crawling, ~330 m flat out.
    const radiusMeters = 170 + Math.min(1, speed / 50) * 160;
    const pxPerMeter = r / radiusMeters;
    const theta = -Math.PI / 2 - Math.atan2(dz, dx);
    // The region base is underneath the core's layers; skip it when the circle is entirely inside
    // the core, which is most of the time.
    const coreOnly = x - radiusMeters > this.core.x0 && x + radiusMeters < this.core.x1 &&
      z - radiusMeters > this.core.z0 && z + radiusMeters < this.core.z1;

    ctx.clearRect(0, 0, size, size);
    ctx.save();
    ctx.beginPath();
    ctx.arc(c, c, r, 0, Math.PI * 2);
    ctx.clip();
    ctx.fillStyle = WATER_FILL;
    ctx.fillRect(0, 0, size, size);
    ctx.translate(c, c);
    ctx.rotate(theta);
    ctx.scale(pxPerMeter, pxPerMeter);
    ctx.translate(-x, -z);
    ctx.imageSmoothingQuality = 'high';
    if (this.regionBase && this.region && !coreOnly) drawFrame(ctx, this.regionBase, this.region);
    this.drawBases(ctx, x - radiusMeters, z - radiusMeters, x + radiusMeters, z + radiusMeters);
    this.navigation(ctx, pxPerMeter);
    ctx.restore();

    // Ring, north marker, and the car.
    ctx.lineWidth = 3 * dpr;
    ctx.strokeStyle = 'rgba(16, 22, 28, 0.75)';
    ctx.beginPath();
    ctx.arc(c, c, r, 0, Math.PI * 2);
    ctx.stroke();
    const nx = c + Math.cos(theta - Math.PI / 2) * (r - 11 * dpr);
    const ny = c + Math.sin(theta - Math.PI / 2) * (r - 11 * dpr);
    ctx.fillStyle = 'rgba(20, 28, 36, 0.85)';
    ctx.beginPath();
    ctx.arc(nx, ny, 9 * dpr, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.font = `bold ${11 * dpr}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', nx, ny + 0.5 * dpr);

    ctx.fillStyle = '#1fb5a8';
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2 * dpr;
    ctx.beginPath();
    ctx.moveTo(c, c - 10 * dpr);
    ctx.lineTo(c + 7 * dpr, c + 8 * dpr);
    ctx.lineTo(c, c + 4 * dpr);
    ctx.lineTo(c - 7 * dpr, c + 8 * dpr);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    if (this.expanded) this.drawFull(x, z, dx, dz);
  }
}

/** Integer key of a 500 m tile, for the raster, bucket and detail maps (indices stay within ±1024). */
const tileKey = (i: number, j: number) => (i + 1024) * 2048 + (j + 1024);

const clampInt = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/** Distance from a point to a rectangle (0 inside). */
function rectDistance(r: Rect, x: number, z: number) {
  return Math.hypot(Math.max(r.x0 - x, 0, x - r.x1), Math.max(r.z0 - z, 0, z - r.z1));
}

/** Draw a painted base over its world rectangle (the context is in world metres). */
function drawFrame(ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement, f: Rect) {
  ctx.drawImage(canvas, f.x0, f.z0, f.x1 - f.x0, f.z1 - f.z0);
}

/** Bilinear sample of a raster at grid coordinates (fx, fz), clamped to its edge. */
function bilinear(layer: Layer, fx: number, fz: number) {
  const { cols, rows, data } = layer;
  const x = fx < 0 ? 0 : fx > cols - 1 ? cols - 1 : fx;
  const z = fz < 0 ? 0 : fz > rows - 1 ? rows - 1 : fz;
  const c = Math.min(Math.floor(x), cols - 2);
  const r = Math.min(Math.floor(z), rows - 2);
  const tx = x - c;
  const tz = z - r;
  const k = r * cols + c;
  return (data[k] * (1 - tx) + data[k + 1] * tx) * (1 - tz) + (data[k + cols] * (1 - tx) + data[k + cols + 1] * tx) * tz;
}

/**
 * Land, water, parks and building footprints for pixel columns [px0, px1) of rows [py0, py1) of
 * `frame`, into `image` (whose rows may be wider than the frame's). Shore heights decide the coast,
 * footprints the buildings, the nearest ground class the parks; each raster is sampled at the
 * pixel's centre on its own grid.
 */
function paintRows(
  image: ImageData,
  frame: Frame,
  px0: number,
  px1: number,
  py0: number,
  py1: number,
  shore: Layer,
  waterBelow: number,
  footprints: Layer | null,
  ground: Layer | null,
) {
  const data = image.data;
  for (let py = py0; py < py1; py++) {
    const z = frame.z0 + (py + 0.5) * frame.mpp;
    const sz = (z - shore.z0) / shore.cell;
    const fz = footprints ? (z - footprints.z0) / footprints.cell : 0;
    const gRow = ground ? clampInt(Math.round((z - ground.z0) / ground.cell), 0, ground.rows - 1) * ground.cols : 0;
    let o = (py * image.width + px0) * 4;
    for (let px = px0; px < px1; px++, o += 4) {
      const x = frame.x0 + (px + 0.5) * frame.mpp;
      let color = COLORS.land;
      if (bilinear(shore, (x - shore.x0) / shore.cell, sz) < waterBelow) color = COLORS.water;
      else if (footprints && bilinear(footprints, (x - footprints.x0) / footprints.cell, fz) > 0.5) color = COLORS.building;
      else if (ground && ground.data[gRow + clampInt(Math.round((x - ground.x0) / ground.cell), 0, ground.cols - 1)] === 1) color = COLORS.park;
      data[o] = color[0];
      data[o + 1] = color[1];
      data[o + 2] = color[2];
      data[o + 3] = 255;
    }
  }
}

/** True when any point of the road lies outside the core rectangle. */
function roadOutside(p: number[], core: Rect) {
  for (let i = 0; i < p.length; i += 2) {
    if (p[i] < core.x0 || p[i] > core.x1 || p[i + 1] < core.z0 || p[i + 1] > core.z1) return true;
  }
  return false;
}

/**
 * The region's extent, never inside the core: its ground mesh (every region layer is quantised
 * over its own bounding box, `(q + 32768) * scale + min`) and the overview roads outside the core.
 */
function regionBounds(layers: readonly RegionLayerMeta[], roads: readonly StreetLine[], core: Rect): Rect {
  let { x0, z0, x1, z1 } = core;
  const ground = layers.find((l) => l.name === 'ground');
  if (ground && Number.isFinite(ground.min[0]) && Number.isFinite(ground.min[2])) {
    x0 = Math.min(x0, ground.min[0]);
    z0 = Math.min(z0, ground.min[2]);
    x1 = Math.max(x1, ground.min[0] + 65535 * ground.scale[0]);
    z1 = Math.max(z1, ground.min[2] + 65535 * ground.scale[2]);
  }
  for (const road of roads) {
    const p = road.p;
    for (let i = 0; i < p.length; i += 2) {
      const x = p[i];
      const z = p[i + 1];
      if (x < x0) x0 = x; else if (x > x1) x1 = x;
      if (z < z0) z0 = z; else if (z > z1) z1 = z;
    }
  }
  return { x0, z0, x1, z1 };
}

/**
 * The region outside the core before its ground mesh arrives: land, the lake rings and the
 * overview's roads there. The Sound is left as land on purpose — the region DEM is not resident
 * yet, and guessing it from the core's edge floods Queen Anne and Magnolia. `paintRegionMesh`
 * fills the real water in once the geometry is in the scene.
 */
function paintRegion(
  canvas: HTMLCanvasElement,
  frame: Frame,
  lakes: readonly [number, number][][],
  roads: readonly StreetLine[],
) {
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = LAND_FILL;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  // The same rings the water shader extrudes, so the map and the world agree on every shore.
  ctx.fillStyle = WATER_FILL;
  for (const ring of lakes) {
    ctx.beginPath();
    for (let i = 0; i < ring.length; i++) {
      const x = (ring[i][0] - frame.x0) / frame.mpp;
      const y = (ring[i][1] - frame.z0) / frame.mpp;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fill();
  }
  paintStreets(canvas, frame, roads);
}

/** Streets as round-capped strokes: casings first, then fills, minor streets under major ones. */
function paintStreets(canvas: HTMLCanvasElement, frame: Frame, roads: readonly StreetLine[]) {
  const ctx = canvas.getContext('2d')!;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const ordered = roads.slice().sort((a, b) => a.k - b.k);
  strokeStreets(ctx, frame, ordered, true, 0, ordered.length);
  strokeStreets(ctx, frame, ordered, false, 0, ordered.length);
}

/** The casings (or the fills) of roads [from, to) of a rank-ordered list. */
function strokeStreets(ctx: CanvasRenderingContext2D, frame: Frame, roads: readonly StreetLine[], casing: boolean, from: number, to: number) {
  // The casing is a real-world border, so it shrinks with a coarser base.
  const border = 2.5 * (MPP / frame.mpp);
  for (let n = from; n < to; n++) {
    const road = roads[n];
    const style = STREET_STYLE.find((s) => s.test(road.h, road.k))!;
    const width = Math.max(road.w, style.min) / frame.mpp;
    ctx.strokeStyle = casing ? style.casing : style.fill;
    ctx.lineWidth = casing ? width + border : width;
    ctx.beginPath();
    const p = road.p;
    for (let i = 0; i < p.length; i += 2) {
      const x = (p[i] - frame.x0) / frame.mpp;
      const y = (p[i + 1] - frame.z0) / frame.mpp;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}
