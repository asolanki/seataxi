/** Reads the 2 m metro DEM tiles (data/cache/metro/metro-dem-*.tif) and samples them by lon/lat. */
import { readFile } from 'node:fs/promises';
import { fromArrayBuffer } from 'geotiff';

export const METRO_CACHE = new URL('../../data/cache/metro/', import.meta.url);

export interface Raster {
  data: Float32Array;
  w: number;
  h: number;
  /** west, south, east, north in degrees */
  bbox: [number, number, number, number];
}

export async function loadRaster(dir: URL, file: string): Promise<Raster> {
  const buf = await readFile(new URL(file, dir));
  const img = await (await fromArrayBuffer(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer)).getImage();
  const [data] = (await img.readRasters()) as unknown as Float32Array[];
  return { data, w: img.getWidth(), h: img.getHeight(), bbox: img.getBoundingBox() as [number, number, number, number] };
}

/** Bilinear sample at pixel centres; coordinates are clamped to the raster. */
export function sampleRaster(r: Raster, lon: number, lat: number): number {
  const [west, south, east, north] = r.bbox;
  const x = ((lon - west) / (east - west)) * r.w - 0.5;
  const y = ((north - lat) / (north - south)) * r.h - 0.5;
  const x0 = Math.max(0, Math.min(r.w - 2, Math.floor(x)));
  const y0 = Math.max(0, Math.min(r.h - 2, Math.floor(y)));
  const tx = Math.max(0, Math.min(1, x - x0));
  const ty = Math.max(0, Math.min(1, y - y0));
  const i = y0 * r.w + x0;
  return (r.data[i] * (1 - tx) + r.data[i + 1] * tx) * (1 - ty) + (r.data[i + r.w] * (1 - tx) + r.data[i + r.w + 1] * tx) * ty;
}

/**
 * The metro DEM as one lon/lat sampler over the tiles that meet [west, south, east, north]. Each
 * point reads the single tile whose box holds it (the tiles abut exactly, see fetch-metro.ts), so a
 * sample is a pure function of its position: two cell builds that read the same point get the
 * same height whichever tiles they loaded. Points outside every loaded tile read the nearest one.
 */
export async function metroDem(west: number, south: number, east: number, north: number): Promise<(lon: number, lat: number) => number> {
  const { tiles } = JSON.parse(await readFile(new URL('metro-dem.json', METRO_CACHE), 'utf8')) as { tiles: { file: string; bbox: [number, number, number, number] }[] };
  const hit = tiles.filter(({ bbox: [w, s, e, n] }) => w <= east && e >= west && s <= north && n >= south);
  if (!hit.length) throw new Error(`metro DEM: no tile meets ${west},${south},${east},${north} (MAP_METRO=dem pnpm exec tsx scripts/fetch-metro.ts)`);
  const rasters = await Promise.all(hit.map((t) => loadRaster(METRO_CACHE, t.file)));
  return (lon, lat) => {
    let best = rasters[0];
    let bestOut = Infinity;
    for (const r of rasters) {
      const [w, s, e, n] = r.bbox;
      const out = Math.max(w - lon, lon - e, 0) + Math.max(s - lat, lat - n, 0);
      // Half-open boxes: a point on a shared edge belongs to the east/south tile, never to both.
      if (out === 0 && lon < e && lat > s) return sampleRaster(r, lon, lat);
      if (out < bestOut) {
        bestOut = out;
        best = r;
      }
    }
    return sampleRaster(best, lon, lat);
  };
}
