/**
 * Halo-seam prototype: does a cell built alone, from only its own rectangle plus a halo, produce
 * exactly the terrain a whole-region build would?
 *
 * This is the riskiest assumption of the tiled metro build (plan §5): that every sideways stage is
 * local, so the owner of a seam computes the same value the neighbour would. The prototype runs
 * the shape of the real terrain/street stages on REAL data (the 2 m metro DEM and the real OSM
 * road network from metro.osm.pbf) in two ways and diffs the results bit for bit:
 *
 *   global : the two adjacent cells together, grown by a margin, in one pass;
 *   cell   : each cell alone, grown by `halo` metres, keeping only the pixels it owns.
 *
 * Stages (all Float32, fixed evaluation order per pixel so equal inputs give equal bits):
 *   1. 3x3 binomial terrain blur (1 pass);
 *   2. road-profile target = 15x15 box mean of stage 1 (reach 7 px) — a stand-in for the road
 *      cross-section resample;
 *   3. carve: 45 passes where road pixels are pinned to their target and everything else is
 *      3x3-blurred toward it (reach 45 px = 90 m) — the same structure as streets.ts's
 *      SMOOTH_PASSES carve.
 * Total declared reach 53 px = 106 m. The test runs halos of 0, 50, 100, 106 and 300 m. The
 * declared reach is an upper bound: binomial weights fall off so fast that sub-reach halos are
 * already within float noise (printed, not hidden), but only halo >= reach is a guarantee.
 *
 * Run: `pnpm -s exec tsx scripts/metro-seam.ts [lon lat]` (default: Ballard Locks cell + its east neighbour)
 */
import { project, unproject, type Tags } from './lib/mapdata.ts';
import { cellAt, cellOf, HALO_M, METRO_COLS, type Cell } from './lib/metro.ts';
import { METRO_CACHE, loadRaster, sampleRaster, type Raster } from './lib/metrodem.ts';
import { loadOsmPbf } from './lib/osmpbf.ts';
import { readFile } from 'node:fs/promises';

const RES = 2;
const BLUR_PASSES = 45;
const BOX = 7;
const REACH_PX = 1 + BOX + BLUR_PASSES;

interface Grid { x0: number; z0: number; w: number; h: number }

/** Pixel-aligned grid for a rectangle in metres: origin snapped to the global 2 m lattice. */
const gridOf = (x0: number, z0: number, x1: number, z1: number): Grid => ({ x0, z0, w: Math.round((x1 - x0) / RES), h: Math.round((z1 - z0) / RES) });

async function loadDem(g: Grid): Promise<Float32Array> {
  const meta = JSON.parse(await readFile(new URL('metro-dem.json', METRO_CACHE), 'utf8')) as { tiles: { file: string; bbox: [number, number, number, number] }[] };
  const [lonW, latN] = unproject(g.x0, g.z0);
  const [lonE, latS] = unproject(g.x0 + g.w * RES, g.z0 + g.h * RES);
  const rasters: Raster[] = [];
  for (const t of meta.tiles) if (t.bbox[0] < lonE && t.bbox[2] > lonW && t.bbox[1] < latN && t.bbox[3] > latS) rasters.push(await loadRaster(METRO_CACHE, t.file));
  const out = new Float32Array(g.w * g.h);
  for (let r = 0; r < g.h; r++) {
    for (let c = 0; c < g.w; c++) {
      const [lon, lat] = unproject(g.x0 + (c + 0.5) * RES, g.z0 + (r + 0.5) * RES);
      const raster = rasters.find((q) => lon >= q.bbox[0] && lon < q.bbox[2] && lat > q.bbox[1] && lat <= q.bbox[3]) ?? rasters[0];
      out[r * g.w + c] = sampleRaster(raster, lon, lat);
    }
  }
  return out;
}

const HALF_WIDTH: Record<string, number> = { motorway: 12, trunk: 10, primary: 8, secondary: 7, tertiary: 6, residential: 5, unclassified: 5, service: 3 };

/** Road mask over a grid from OSM ways (stamped at their half width). */
function roadMask(g: Grid, ways: { pts: [number, number][]; hw: number }[]): Uint8Array {
  const mask = new Uint8Array(g.w * g.h);
  const xMax = g.x0 + g.w * RES;
  const zMax = g.z0 + g.h * RES;
  for (const { pts, hw } of ways) {
    for (let k = 1; k < pts.length; k++) {
      const [ax, az] = pts[k - 1];
      const [bx, bz] = pts[k];
      if (Math.max(ax, bx) + hw < g.x0 || Math.min(ax, bx) - hw > xMax || Math.max(az, bz) + hw < g.z0 || Math.min(az, bz) - hw > zMax) continue;
      const len = Math.hypot(bx - ax, bz - az);
      const steps = Math.max(1, Math.ceil(len / (RES / 2)));
      for (let s = 0; s <= steps; s++) {
        const px = ax + ((bx - ax) * s) / steps;
        const pz = az + ((bz - az) * s) / steps;
        const c0 = Math.floor((px - hw - g.x0) / RES);
        const c1 = Math.floor((px + hw - g.x0) / RES);
        const r0 = Math.floor((pz - hw - g.z0) / RES);
        const r1 = Math.floor((pz + hw - g.z0) / RES);
        for (let r = Math.max(0, r0); r <= Math.min(g.h - 1, r1); r++) {
          for (let c = Math.max(0, c0); c <= Math.min(g.w - 1, c1); c++) {
            const dx = g.x0 + (c + 0.5) * RES - px;
            const dz = g.z0 + (r + 0.5) * RES - pz;
            if (dx * dx + dz * dz <= hw * hw) mask[r * g.w + c] = 1;
          }
        }
      }
    }
  }
  return mask;
}

/** 3x3 binomial blur, clamp-to-edge, fixed operation order. */
function blur3(src: Float32Array, dst: Float32Array, w: number, h: number) {
  for (let r = 0; r < h; r++) {
    const rm = r > 0 ? r - 1 : 0;
    const rp = r < h - 1 ? r + 1 : h - 1;
    for (let c = 0; c < w; c++) {
      const cm = c > 0 ? c - 1 : 0;
      const cp = c < w - 1 ? c + 1 : w - 1;
      const a = src[rm * w + cm] + 2 * src[rm * w + c] + src[rm * w + cp];
      const b = src[r * w + cm] + 2 * src[r * w + c] + src[r * w + cp];
      const d = src[rp * w + cm] + 2 * src[rp * w + c] + src[rp * w + cp];
      dst[r * w + c] = (a + 2 * b + d) * 0.0625;
    }
  }
}

/** (2*BOX+1)^2 box mean as two direct (non-running) sums so the arithmetic never depends on where the grid starts. */
function boxMean(src: Float32Array, w: number, h: number): Float32Array {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  const n = 2 * BOX + 1;
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      let s = 0;
      for (let k = -BOX; k <= BOX; k++) s += src[r * w + Math.max(0, Math.min(w - 1, c + k))];
      tmp[r * w + c] = s / n;
    }
  }
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      let s = 0;
      for (let k = -BOX; k <= BOX; k++) s += tmp[Math.max(0, Math.min(h - 1, r + k)) * w + c];
      out[r * w + c] = s / n;
    }
  }
  return out;
}

function stages(dem: Float32Array, mask: Uint8Array, w: number, h: number): Float32Array {
  let a: Float32Array = new Float32Array(w * h);
  blur3(dem, a, w, h);
  const target = boxMean(a, w, h);
  let b: Float32Array = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) if (mask[i]) a[i] = target[i];
  for (let p = 0; p < BLUR_PASSES; p++) {
    blur3(a, b, w, h);
    for (let i = 0; i < w * h; i++) if (mask[i]) b[i] = target[i];
    [a, b] = [b, a];
  }
  return a;
}

function crop(src: Float32Array, g: Grid, x0: number, z0: number, w: number, h: number): Float32Array {
  const out = new Float32Array(w * h);
  const c0 = Math.round((x0 - g.x0) / RES);
  const r0 = Math.round((z0 - g.z0) / RES);
  for (let r = 0; r < h; r++) out.set(src.subarray((r0 + r) * g.w + c0, (r0 + r) * g.w + c0 + w), r * w);
  return out;
}

async function main() {
  const lon = Number(process.argv[2] ?? -122.3977);
  const lat = Number(process.argv[3] ?? 47.6656);
  const [px, pz] = project(lon, lat);
  const at = cellOf(px, pz);
  const i = Math.min(at.i, METRO_COLS - 2);
  const left = cellAt(i, at.j);
  const right = cellAt(i + 1, at.j);
  console.log(`cells (${left.i},${left.j}) and (${right.i},${right.j}): x ${left.x0}…${right.x1} m, z ${left.z0}…${left.z1} m; declared reach ${REACH_PX} px = ${REACH_PX * RES} m; HALO_M ${HALO_M}`);

  const margin = HALO_M + 100;
  const world = gridOf(left.x0 - margin, left.z0 - margin, right.x1 + margin, left.z1 + margin);
  const osm = loadOsmPbf(new URL('metro.osm.pbf', METRO_CACHE).pathname, {
    node: () => false,
    way: (t: Tags) => t.highway !== undefined && HALF_WIDTH[t.highway.replace('_link', '')] !== undefined,
    relation: () => false,
  });
  const ways = osm.ways.map((w) => ({
    pts: w.nodes.map((id) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p),
    hw: HALF_WIDTH[(w.tags.highway ?? '').replace('_link', '')] ?? 4,
  }));

  let t = performance.now();
  const demWorld = await loadDem(world);
  console.log(`DEM read+resample ${world.w}x${world.h} px (${(world.w * world.h / 1e6).toFixed(2)} M) in ${((performance.now() - t) / 1000).toFixed(1)} s`);
  const maskWorld = roadMask(world, ways);
  let roadPx = 0;
  for (const m of maskWorld) roadPx += m;
  console.log(`roads: ${ways.length} ways loaded, ${roadPx} road px (${((roadPx / maskWorld.length) * 100).toFixed(1)} %)`);

  t = performance.now();
  const global = stages(demWorld, maskWorld, world.w, world.h);
  console.log(`global pass over ${(world.w * world.h / 1e6).toFixed(2)} M px: ${((performance.now() - t) / 1000).toFixed(1)} s`);

  const rows: string[] = [];
  let failures = 0;
  for (const halo of [0, 50, 100, REACH_PX * RES, HALO_M]) {
    for (const cell of [left, right] as Cell[]) {
      const g = gridOf(cell.x0 - halo, cell.z0 - halo, cell.x1 + halo, cell.z1 + halo);
      const dem = crop(demWorld, world, g.x0, g.z0, g.w, g.h);
      const mask = new Uint8Array(g.w * g.h);
      const maskCrop = crop(maskWorld as unknown as Float32Array, world, g.x0, g.z0, g.w, g.h);
      for (let k = 0; k < mask.length; k++) mask[k] = maskCrop[k] ? 1 : 0;
      const t0 = performance.now();
      const res = stages(dem, mask, g.w, g.h);
      const ms = performance.now() - t0;
      const own = crop(res, g, cell.x0, cell.z0, 1000, 1000);
      const ref = crop(global, world, cell.x0, cell.z0, 1000, 1000);
      let diff = 0;
      let max = 0;
      for (let k = 0; k < own.length; k++) {
        const d = Math.abs(own[k] - ref[k]);
        if (d > 0) diff++;
        if (d > max) max = d;
      }
      const ok = diff === 0;
      // The contract: at or above the declared reach the owner is bit-identical; with no halo the
      // seam must be visible (otherwise the test proves nothing).
      if (halo >= REACH_PX * RES && !ok) failures++;
      if (halo === 0 && max < 0.1) failures++;
      rows.push(`halo ${String(halo).padStart(3)} m  cell (${cell.i},${cell.j})  px ${g.w}x${g.h}  ${(ms / 1000).toFixed(2)} s  differing owner px ${String(diff).padStart(7)} (${((diff / own.length) * 100).toFixed(2)} %)  max |d| ${max.toFixed(4)} m  ${ok ? 'IDENTICAL' : 'SEAM'}`);
    }
  }
  console.log(rows.join('\n'));
  console.log(`peak RSS ${(process.memoryUsage().rss / 1e6).toFixed(0)} MB`);
  if (failures) {
    console.error(`FAIL: ${failures} cases contradict the reach model`);
    process.exit(1);
  }
  console.log('OK: no halo gives a visible seam; halos at or above the declared reach are bit-identical to the global pass');
}

await main();
