import type { StreetNetwork } from './streets';

/**
 * Heading-up circular minimap. The whole map is painted once into an offscreen canvas
 * (water, land, parks, building footprints, then streets as vector strokes); each frame
 * just draws a rotated, zoomed window of it.
 */

const MPP = 1.5; // meters per base-canvas pixel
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

export class Minimap {
  private readonly base: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly x0: number;
  private readonly z0: number;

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
  }

  /** Draw the window around (x, z), rotated so the car's heading (dx, dz) points up. */
  draw(x: number, z: number, dx: number, dz: number, speed: number) {
    const dpr = Math.min(devicePixelRatio, 2);
    const size = Math.round(this.view.clientWidth * dpr);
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
