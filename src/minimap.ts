import type { StreetNetwork } from './streets';
import { uiScale } from './ui';

/**
 * Heading-up circular minimap. The whole map is painted once into an offscreen canvas
 * (water, land, parks, building footprints, then streets as vector strokes); each frame
 * just draws a rotated, zoomed window of it.
 */

const MPP = 1.5; // meters per base-canvas pixel
const MAP_OPACITY = 0.62; // full-map base layer over the live game view
const WATER_LEVEL = 0.8;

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

export interface MapPlace { name: string; x: number; z: number }

export class Minimap {
  private readonly base: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly x0: number;
  private readonly z0: number;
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
    grid: Grid,
    heights: Float32Array,
    ground: Uint8Array,
    footprints: Uint8Array,
    streets: StreetNetwork,
  ) {
    this.x0 = grid.x0;
    this.z0 = grid.z0;
    this.base = document.createElement('canvas');
    this.base.width = Math.ceil(((grid.cols - 1) * grid.cell) / MPP);
    this.base.height = Math.ceil(((grid.rows - 1) * grid.cell) / MPP);
    paintGround(this.base, grid, heights, ground, footprints);
    paintStreets(this.base, grid, streets);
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

  private navigation(ctx: CanvasRenderingContext2D, scale: number) {
    if (this.route.length >= 4) {
      ctx.beginPath();
      for (let i = 0; i < this.route.length; i += 2) {
        const x = (this.route[i] - this.x0) / MPP;
        const z = (this.route[i + 1] - this.z0) / MPP;
        if (i === 0) ctx.moveTo(x, z); else ctx.lineTo(x, z);
      }
      ctx.lineJoin = ctx.lineCap = 'round';
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 7 / scale;
      ctx.stroke();
      ctx.strokeStyle = '#087e83';
      ctx.lineWidth = 4 / scale;
      ctx.stroke();
    }
    for (const o of this.offers) {
      ctx.beginPath();
      ctx.arc((o.x - this.x0) / MPP, (o.z - this.z0) / MPP, 5.5 / scale, 0, Math.PI * 2);
      ctx.fillStyle = o.color;
      ctx.fill();
      ctx.lineWidth = 1.6 / scale;
      ctx.strokeStyle = '#26333c';
      ctx.stroke();
    }
    if (this.target) {
      ctx.beginPath();
      ctx.arc((this.target.x - this.x0) / MPP, (this.target.z - this.z0) / MPP, 7 / scale, 0, Math.PI * 2);
      ctx.fillStyle = '#efb43b';
      ctx.fill();
      ctx.lineWidth = 2 / scale;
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
    const scale = Math.min((w - 40 * dpr) / this.base.width, (h - 40 * dpr) / this.base.height);
    const ox = (w - this.base.width * scale) / 2;
    const oy = (h - this.base.height * scale) / 2;
    ctx.clearRect(0, 0, w, h);
    ctx.save();
    ctx.translate(ox, oy);
    ctx.scale(scale, scale);
    // See-through: the city keeps driving underneath; route, labels and the taxi stay solid.
    ctx.globalAlpha = MAP_OPACITY;
    ctx.drawImage(this.base, 0, 0);
    ctx.globalAlpha = 1;
    this.navigation(ctx, scale / dpr);
    ctx.restore();
    ctx.font = `600 ${12 * dpr}px system-ui`;
    ctx.textBaseline = 'middle';
    const boxes: { x: number; y: number; w: number }[] = [];
    for (const p of this.places) {
      const px = ox + (p.x - this.x0) / MPP * scale;
      const py = oy + (p.z - this.z0) / MPP * scale;
      const tw = ctx.measureText(p.name).width + 12 * dpr;
      const tx = Math.max(0, Math.min(w - tw, px + 6 * dpr));
      ctx.fillStyle = '#26333c';
      ctx.beginPath(); ctx.arc(px, py, 3 * dpr, 0, Math.PI * 2); ctx.fill();
      if (boxes.some((b) => Math.abs(b.y - py) < 20 * dpr && tx < b.x + b.w && tx + tw > b.x)) continue;
      boxes.push({ x: tx, y: py, w: tw });
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      ctx.fillRect(tx, py - 9 * dpr, tw, 18 * dpr);
      ctx.fillStyle = '#26333c'; ctx.fillText(p.name, tx + 6 * dpr, py);
    }
    ctx.save();
    ctx.translate(ox + (x - this.x0) / MPP * scale, oy + (z - this.z0) / MPP * scale);
    ctx.rotate(Math.atan2(dz, dx) + Math.PI / 2);
    ctx.beginPath(); ctx.moveTo(0, -11 * dpr); ctx.lineTo(8 * dpr, 9 * dpr); ctx.lineTo(0, 5 * dpr); ctx.lineTo(-8 * dpr, 9 * dpr); ctx.closePath();
    ctx.fillStyle = '#087e83'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2 * dpr; ctx.fill(); ctx.stroke(); ctx.restore();
  }

  /** Draw the window around (x, z), rotated so the car's heading (dx, dz) points up. */
  draw(x: number, z: number, dx: number, dz: number, speed: number) {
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

    ctx.clearRect(0, 0, size, size);
    ctx.save();
    ctx.beginPath();
    ctx.arc(c, c, r, 0, Math.PI * 2);
    ctx.clip();
    ctx.fillStyle = `rgb(${COLORS.water.join(',')})`;
    ctx.fillRect(0, 0, size, size);
    ctx.translate(c, c);
    ctx.rotate(theta);
    ctx.scale(pxPerMeter * MPP, pxPerMeter * MPP);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.base, -(x - this.x0) / MPP, -(z - this.z0) / MPP);
    ctx.translate(-(x - this.x0) / MPP, -(z - this.z0) / MPP);
    this.navigation(ctx, pxPerMeter * MPP / dpr);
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

/** Land, water, parks and building footprints, sampled from the terrain grids. */
function paintGround(canvas: HTMLCanvasElement, grid: Grid, heights: Float32Array, ground: Uint8Array, footprints: Uint8Array) {
  const { cols, rows, cell } = grid;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(canvas.width, canvas.height);
  const bilinear = (arr: ArrayLike<number>, fx: number, fz: number) => {
    const c = Math.min(Math.max(Math.floor(fx), 0), cols - 2);
    const r = Math.min(Math.max(Math.floor(fz), 0), rows - 2);
    const tx = fx - c;
    const tz = fz - r;
    const k = r * cols + c;
    return (arr[k] * (1 - tx) + arr[k + 1] * tx) * (1 - tz) + (arr[k + cols] * (1 - tx) + arr[k + cols + 1] * tx) * tz;
  };
  for (let j = 0; j < canvas.height; j++) {
    const fz = ((j + 0.5) * MPP) / cell;
    for (let i = 0; i < canvas.width; i++) {
      const fx = ((i + 0.5) * MPP) / cell;
      let color = COLORS.land;
      if (bilinear(heights, fx, fz) < WATER_LEVEL) color = COLORS.water;
      else if (bilinear(footprints, fx, fz) > 0.5) color = COLORS.building;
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

/** Streets as round-capped strokes: casings first, then fills, minor streets under major ones. */
function paintStreets(canvas: HTMLCanvasElement, grid: Grid, streets: StreetNetwork) {
  const ctx = canvas.getContext('2d')!;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const ordered = streets.roads.slice().sort((a, b) => a.k - b.k);
  const path = (p: number[]) => {
    ctx.beginPath();
    for (let i = 0; i < p.length; i += 2) {
      const x = (p[i] - grid.x0) / MPP;
      const y = (p[i + 1] - grid.z0) / MPP;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
  };
  for (const pass of ['casing', 'fill'] as const) {
    for (const road of ordered) {
      const style = STREET_STYLE.find((s) => s.test(road.h, road.k))!;
      const width = Math.max(road.w, style.min) / MPP;
      ctx.strokeStyle = pass === 'casing' ? style.casing : style.fill;
      ctx.lineWidth = pass === 'casing' ? width + 2.5 : width;
      path(road.p);
      ctx.stroke();
    }
  }
}
