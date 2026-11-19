import type { Mesh, Scene } from 'three';
import type { MapMeta } from './map';
import type { StreetNetwork } from './streets';
import { uiScale } from './ui';

/**
 * Heading-up circular minimap. Two bases are painted at load: the core city at MPP, and a coarser
 * one for the highway region around it — the region is ~10 km across, so giving it the core's
 * detail would cost an order of magnitude more memory for a window at most a few hundred metres
 * wide. The region's sea is completed once, from its deferred ground mesh, when that arrives.
 * Each frame just draws a rotated, zoomed window of the bases.
 */

const MPP = 1.5; // metres per core base-canvas pixel
const REGION_MPP = 5; // metres per region base pixel: ~4 MP, fine enough for 12 m freeway lanes
const REGION_PAD = 400; // metres of margin kept around the region roads, so the HUD never runs off the base
const MAP_OPACITY = 0.62; // full-map base layer over the live game view
const WATER_LEVEL = 0.8;
/** Floats per region tile in map.json: index start and count, bounds min xyz, bounds max xyz, range. */
const REGION_TILE_STRIDE = 9;
/** Linear-space vertex colour below this sum is the build's seabed tint (see scripts/lib/highways.ts). */
const SEABED_TINT = 0.47;
/** Region-base pixels of smooth OSM shoreline the coarse ground mesh may not overwrite (islands only). */
const SHORE_BUFFER = 16;

const COLORS = {
  water: [86, 142, 178],
  land: [236, 231, 220],
  park: [176, 212, 156],
  building: [214, 206, 192],
};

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

/** A painted base: world rectangle plus its metres-per-pixel. */
interface Frame {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  mpp: number;
}

interface Rect { x0: number; z0: number; x1: number; z1: number }

export interface MapPlace { name: string; x: number; z: number }

export class Minimap {
  private readonly base: HTMLCanvasElement;
  private readonly core: Frame;
  private readonly regionBase: HTMLCanvasElement | null;
  private readonly region: Frame | null;
  /** The region roads' bounds (no HUD margin): the full map frames this, cropping the base's pad. */
  private readonly mapFrame: Frame | null;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly regionMeta: MapMeta['region'];
  private readonly regionRoads: StreetNetwork['roads'];
  private readonly lakes: MapMeta['lakes'];
  private regionMeshPainted = false;
  private ticks = 0;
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
    heights: Float32Array,
    ground: Uint8Array,
    footprints: Uint8Array,
    private readonly scene: Scene,
  ) {
    this.regionMeta = meta.region;
    this.lakes = meta.lakes;
    const grid = meta.terrain;
    const core: Frame = {
      x0: grid.x0,
      z0: grid.z0,
      x1: grid.x0 + (grid.cols - 1) * grid.cell,
      z1: grid.z0 + (grid.rows - 1) * grid.cell,
      mpp: MPP,
    };
    this.core = core;
    this.base = document.createElement('canvas');
    this.base.width = Math.ceil((core.x1 - core.x0) / MPP);
    this.base.height = Math.ceil((core.z1 - core.z0) / MPP);
    paintGround(this.base, grid, heights, ground, footprints);
    paintStreets(this.base, core, meta.streets.roads);

    // Region roads are merged into the city's list, so a road crossing the seam is painted on
    // both bases; the core base is drawn on top, so its finer line wins inside the city.
    const outside = meta.region ? meta.streets.roads.filter((r) => roadOutside(r.p, core)) : [];
    this.regionRoads = outside;
    if (outside.length) {
      const bounds = regionBounds(outside, core, REGION_PAD);
      const region: Frame = { ...bounds, mpp: REGION_MPP };
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil((region.x1 - region.x0) / REGION_MPP);
      canvas.height = Math.ceil((region.z1 - region.z0) / REGION_MPP);
      paintRegion(canvas, region, meta.lakes, outside);
      this.region = region;
      this.mapFrame = { ...regionBounds(outside, core, 0), mpp: REGION_MPP };
      this.regionBase = canvas;
    } else {
      this.region = null;
      this.mapFrame = null;
      this.regionBase = null;
    }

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
    else { this.pinned = true; this.refreshVisibility(); }
  }

  private close() {
    this.pinned = false;
    this.suppressShift = this.shifts.size > 0;
    this.refreshVisibility();
  }

  private refreshVisibility() {
    const visible = this.pinned || (this.shifts.size > 0 && !this.suppressShift);
    this.overlay.hidden = !visible;
    this.button.setAttribute('aria-expanded', String(visible));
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

  private drawFull(x: number, z: number, dx: number, dz: number) {
    const dpr = Math.min(devicePixelRatio, 2);
    const w = Math.max(1, Math.round(this.full.clientWidth * dpr));
    const h = Math.max(1, Math.round(this.full.clientHeight * dpr));
    if (this.full.width !== w || this.full.height !== h) { this.full.width = w; this.full.height = h; }
    const ctx = this.full.getContext('2d')!;
    // Fit the whole region (core included) so I-5 north and the I-90 bridge are both on screen.
    // The fitted rectangle is the roads' bounds; the base keeps a margin for the minimap, which
    // this clip crops so the map does not show invented land beyond the region.
    const frame = this.mapFrame ?? this.core;
    const worldW = frame.x1 - frame.x0;
    const worldH = frame.z1 - frame.z0;
    const scale = Math.min((w - 40 * dpr) / (worldW / frame.mpp), (h - 40 * dpr) / (worldH / frame.mpp));
    const ox = (w - (worldW / frame.mpp) * scale) / 2;
    const oy = (h - (worldH / frame.mpp) * scale) / 2;
    const pxPerMeter = scale / frame.mpp;
    ctx.clearRect(0, 0, w, h);
    ctx.save();
    ctx.translate(ox, oy);
    ctx.scale(pxPerMeter, pxPerMeter);
    ctx.translate(-frame.x0, -frame.z0);
    ctx.beginPath();
    ctx.rect(frame.x0, frame.z0, worldW, worldH);
    ctx.clip();
    ctx.imageSmoothingQuality = 'high';
    if (this.regionBase && this.region) {
      // Paint the region around the core, not under it: two translucent layers would make the
      // city darker than the land beside it.
      ctx.save();
      ctx.beginPath();
      ctx.rect(this.region.x0, this.region.z0, this.region.x1 - this.region.x0, this.region.z1 - this.region.z0);
      ctx.rect(this.core.x0, this.core.z0, this.core.x1 - this.core.x0, this.core.z1 - this.core.z0);
      ctx.clip('evenodd');
      ctx.globalAlpha = MAP_OPACITY;
      ctx.drawImage(this.regionBase, this.region.x0, this.region.z0, this.region.x1 - this.region.x0, this.region.z1 - this.region.z0);
      ctx.restore();
    }
    // See-through: the city keeps driving underneath; route, labels and the taxi stay solid.
    ctx.globalAlpha = MAP_OPACITY;
    ctx.drawImage(this.base, this.core.x0, this.core.z0, this.core.x1 - this.core.x0, this.core.z1 - this.core.z0);
    ctx.globalAlpha = 1;
    this.navigation(ctx, pxPerMeter);
    ctx.restore();
    ctx.font = `600 ${12 * dpr}px system-ui`;
    ctx.textBaseline = 'middle';
    const boxes: { x: number; y: number; w: number }[] = [];
    for (const p of this.places) {
      const px = ox + (p.x - frame.x0) * pxPerMeter;
      const py = oy + (p.z - frame.z0) * pxPerMeter;
      const tw = ctx.measureText(p.name).width + 12 * dpr;
      const tx = Math.max(0, Math.min(w - tw, px + 6 * dpr));
      ctx.fillStyle = '#26333c';
      ctx.beginPath(); ctx.arc(px, py, 3 * dpr, 0, Math.PI * 2); ctx.fill();
      // The region view makes the city small, so only labels that do not collide are kept.
      const half = 9 * dpr;
      if (boxes.some((b) => Math.abs(b.y - py) < half * 2 && tx < b.x + b.w && tx + tw > b.x)) continue;
      boxes.push({ x: tx, y: py, w: tw });
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      ctx.fillRect(tx, py - half, tw, half * 2);
      ctx.fillStyle = '#26333c'; ctx.fillText(p.name, tx + 6 * dpr, py);
    }
    ctx.save();
    ctx.translate(ox + (x - frame.x0) * pxPerMeter, oy + (z - frame.z0) * pxPerMeter);
    ctx.rotate(Math.atan2(dz, dx) + Math.PI / 2);
    ctx.beginPath(); ctx.moveTo(0, -11 * dpr); ctx.lineTo(8 * dpr, 9 * dpr); ctx.lineTo(0, 5 * dpr); ctx.lineTo(-8 * dpr, 9 * dpr); ctx.closePath();
    ctx.fillStyle = '#087e83'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2 * dpr; ctx.fill(); ctx.stroke(); ctx.restore();
  }

  /**
   * Classify the region's land and water from its own ground mesh (the build tints sea-bed
   * vertices): the Sound and any water the core's edge cannot describe, plus the islands the
   * outer-only lake rings flood. It arrives with the deferred geometry, so do it once — not per
   * frame — as soon as the mesh is in the scene. Until then the base is land plus the lake rings.
   */
  private paintRegionMesh() {
    const region = this.region;
    const meta = this.regionMeta;
    if (!region || !meta || !this.regionBase) return;
    const group = this.scene.getObjectByName('region');
    if (!group) return;
    const layer = meta.layers.findIndex((l) => l.name === 'ground');
    if (layer < 0) { this.regionMeshPainted = true; return; }
    let first = 0;
    for (let i = 0; i < layer; i++) first += meta.layers[i].tiles.length / REGION_TILE_STRIDE;
    const tiles = meta.layers[layer].tiles.length / REGION_TILE_STRIDE;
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
    this.regionMeshPainted = true;
  }

  /** Draw the window around (x, z), rotated so the car's heading (dx, dz) points up. */
  draw(x: number, z: number, dx: number, dz: number, speed: number) {
    if (this.regionBase && !this.regionMeshPainted && (this.ticks++ & 31) === 0) this.paintRegionMesh();
    const dpr = Math.min(devicePixelRatio, 2);
    // clientWidth is the unzoomed CSS size; the HUD's zoom (uiScale) enlarges it on screen.
    const size = Math.round(this.view.clientWidth * uiScale * dpr);
    if (this.view.width !== size) this.view.width = this.view.height = size;
    const ctx = this.ctx;
    const c = size / 2;
    const r = c - 2 * dpr;
    // Zoom out as speed builds: ~170 m of radius when crawling, ~330 m flat out.
    const radiusMeters = 170 + Math.min(1, speed / 50) * 160;
    const pxPerMeter = r / radiusMeters;
    const theta = -Math.PI / 2 - Math.atan2(dz, dx);
    // The region base is underneath the core base; skip it when the circle is entirely inside
    // the core, which is most of the time.
    const coreOnly = x - radiusMeters > this.core.x0 && x + radiusMeters < this.core.x1 &&
      z - radiusMeters > this.core.z0 && z + radiusMeters < this.core.z1;

    ctx.clearRect(0, 0, size, size);
    ctx.save();
    ctx.beginPath();
    ctx.arc(c, c, r, 0, Math.PI * 2);
    ctx.clip();
    ctx.fillStyle = `rgb(${COLORS.water.join(',')})`;
    ctx.fillRect(0, 0, size, size);
    ctx.translate(c, c);
    ctx.rotate(theta);
    ctx.scale(pxPerMeter, pxPerMeter);
    ctx.translate(-x, -z);
    ctx.imageSmoothingQuality = 'high';
    if (this.regionBase && this.region && !coreOnly) {
      ctx.drawImage(this.regionBase, this.region.x0, this.region.z0, this.region.x1 - this.region.x0, this.region.z1 - this.region.z0);
    }
    ctx.drawImage(this.base, this.core.x0, this.core.z0, this.core.x1 - this.core.x0, this.core.z1 - this.core.z0);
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

/** Bilinear sample of a terrain raster, in grid-cell coordinates. */
function sampler(grid: Grid, arr: ArrayLike<number>) {
  const { cols, rows } = grid;
  return (fx: number, fz: number) => {
    const c = Math.min(Math.max(Math.floor(fx), 0), cols - 2);
    const r = Math.min(Math.max(Math.floor(fz), 0), rows - 2);
    const tx = fx - c;
    const tz = fz - r;
    const k = r * cols + c;
    return (arr[k] * (1 - tx) + arr[k + 1] * tx) * (1 - tz) + (arr[k + cols] * (1 - tx) + arr[k + cols + 1] * tx) * tz;
  };
}

/** True when any point of the road lies outside the core rectangle. */
function roadOutside(p: number[], core: Rect) {
  for (let i = 0; i < p.length; i += 2) {
    if (p[i] < core.x0 || p[i] > core.x1 || p[i + 1] < core.z0 || p[i + 1] > core.z1) return true;
  }
  return false;
}

/** Bounds of the region roads, never inside the core rectangle, plus the requested margin. */
function regionBounds(roads: StreetNetwork['roads'], core: Rect, pad: number): Rect {
  let { x0, z0, x1, z1 } = core;
  for (const road of roads) {
    const p = road.p;
    for (let i = 0; i < p.length; i += 2) {
      const x = p[i];
      const z = p[i + 1];
      if (x < x0) x0 = x; else if (x > x1) x1 = x;
      if (z < z0) z0 = z; else if (z > z1) z1 = z;
    }
  }
  return { x0: x0 - pad, z0: z0 - pad, x1: x1 + pad, z1: z1 + pad };
}

/** Land, water, parks and building footprints, sampled from the core's terrain grids. */
function paintGround(canvas: HTMLCanvasElement, grid: Grid, heights: Float32Array, ground: Uint8Array, footprints: Uint8Array) {
  const { cols, cell } = grid;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(canvas.width, canvas.height);
  const heightAt = sampler(grid, heights);
  const footprintAt = sampler(grid, footprints);
  for (let j = 0; j < canvas.height; j++) {
    const fz = ((j + 0.5) * MPP) / cell;
    for (let i = 0; i < canvas.width; i++) {
      const fx = ((i + 0.5) * MPP) / cell;
      let color = COLORS.land;
      if (heightAt(fx, fz) < WATER_LEVEL) color = COLORS.water;
      else if (footprintAt(fx, fz) > 0.5) color = COLORS.building;
      else if (ground[Math.round(fz) * cols + Math.round(fx)] === 1) color = COLORS.park;
      const o = (j * canvas.width + i) * 4;
      img.data[o] = color[0];
      img.data[o + 1] = color[1];
      img.data[o + 2] = color[2];
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}

/**
 * The region outside the core before its ground mesh arrives: land, the lake rings and the
 * region's roads. The Sound is left as land on purpose — the region DEM is not resident yet, and
 * guessing it from the core's edge floods Queen Anne and Magnolia. `paintRegionMesh` fills the
 * real water in once the geometry is in the scene.
 */
function paintRegion(
  canvas: HTMLCanvasElement,
  frame: Frame,
  lakes: readonly [number, number][][],
  roads: StreetNetwork['roads'],
) {
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = `rgb(${COLORS.land.join(',')})`;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  // The same rings the water shader extrudes, so the map and the world agree on every shore.
  ctx.fillStyle = `rgb(${COLORS.water.join(',')})`;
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
function paintStreets(canvas: HTMLCanvasElement, frame: Frame, roads: StreetNetwork['roads']) {
  const ctx = canvas.getContext('2d')!;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const ordered = roads.slice().sort((a, b) => a.k - b.k);
  // The casing is a real-world border, so it shrinks with the coarser region base.
  const casing = 2.5 * (MPP / frame.mpp);
  const path = (p: number[]) => {
    ctx.beginPath();
    for (let i = 0; i < p.length; i += 2) {
      const x = (p[i] - frame.x0) / frame.mpp;
      const y = (p[i + 1] - frame.z0) / frame.mpp;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
  };
  for (const pass of ['casing', 'fill'] as const) {
    for (const road of ordered) {
      const style = STREET_STYLE.find((s) => s.test(road.h, road.k))!;
      const width = Math.max(road.w, style.min) / frame.mpp;
      ctx.strokeStyle = pass === 'casing' ? style.casing : style.fill;
      ctx.lineWidth = pass === 'casing' ? width + casing : width;
      path(road.p);
      ctx.stroke();
    }
  }
}
