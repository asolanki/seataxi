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
