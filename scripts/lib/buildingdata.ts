/**
 * Measured building attributes, one record per footprint, written by `MAP_FETCH=buildings pnpm
 * map:fetch` (scripts/lib/buildingfetch.ts) into data/cache/buildings.bin and read by the map build:
 *
 *  - height and roof from USGS 3DEP lidar (King County 2021, public domain): the lidar ground
 *    around the walls, the highest roof (ridge) and the median roof surface, all as NAVD88
 *    elevations; for footprints in the playable map and the highway region also the roof shape,
 *    its ridge bearing, pitch and rise;
 *  - roof colour from USDA NAIP 2023 aerial imagery (public domain), sampled on the clear part of
 *    the roof;
 *  - year built, storeys, brick share, use and construction class from the King County Assessor's
 *    residential and commercial building records and its condominium complexes, joined by street
 *    address. King County lets anyone copy and redistribute its data but not sell it (credited in
 *    the map attribution).
 *
 * Records are keyed by the footprint's vertex centroid in lon/lat, so the build finds them from its
 * own rings whatever the OSM element ids are, and a re-fetch after the map grows only adds records.
 */
import { gunzipSync, gzipSync } from 'node:zlib';

/** In data/cache: written by the fetch, read by the build, published in the data snapshot. */
export const BUILDINGS_FILE = 'buildings.bin';

/** Lidar roof shapes. Gable `along` runs its ridge along the bearing; `skillion` slopes down toward it. */
export const enum RoofKind {
  Unknown = 0,
  Flat = 1,
  Gable = 2,
  Hip = 3,
  Skillion = 4,
}

/** Assessor use: a 1-3 unit residential building, or a commercial record (apartments and condominium complexes included). */
export const enum BuildingUse {
  None = 0,
  Residential = 1,
  Commercial = 2,
}

export interface BuildingRecord {
  lon: number;
  lat: number;
  /** NAVD88 meters: lidar ground around the walls, the highest roof, the median roof surface; NaN when unmeasured. */
  ground: number;
  top: number;
  level: number;
  roof: RoofKind;
  /** Ridge bearing (0-179°) for gables and hips, downslope bearing (0-359°) for skillions. */
  bearing: number;
  /** Roof pitch in degrees and rise from the eaves to the ridge in meters. */
  pitch: number;
  rise: number;
  /** Share of the footprint's returns that came through leaves (0-1). */
  trees: number;
  /** Roof colour as NAIP sees it in sunlight, or null under leaves or out of coverage. */
  colour: [number, number, number] | null;
  year: number;
  storeys: number;
  /** Percent of the exterior in brick or stone (residential records). */
  brick: number;
  use: BuildingUse;
  /** Assessor construction class (commercial: 1 steel, 2 concrete, 3 masonry, 4 wood, 5 prefab steel). */
  cls: number;
}

/** Column layout: name, typed array, scale (stored = round(value * scale)). */
const COLUMNS = [
  ['lon', Int32Array, 1e7],
  ['lat', Int32Array, 1e7],
  ['ground', Int16Array, 10],
  ['top', Int16Array, 10],
  ['level', Int16Array, 10],
  ['roof', Uint8Array, 1],
  ['bearing', Uint16Array, 1],
  ['pitch', Uint8Array, 1],
  ['rise', Uint8Array, 10],
  ['trees', Uint8Array, 100],
  ['r', Uint8Array, 1],
  ['g', Uint8Array, 1],
  ['b', Uint8Array, 1],
  ['hasColour', Uint8Array, 1],
  ['year', Uint16Array, 1],
  ['storeys', Uint8Array, 2],
  ['brick', Uint8Array, 1],
  ['use', Uint8Array, 1],
  ['cls', Uint8Array, 1],
] as const;
type Column = (typeof COLUMNS)[number][0];
/** Int16 elevations: this value is "unmeasured". */
const NO_Z = -32768;

/** The records as one gzipped buffer: a JSON header line, then one aligned column per field. */
export function encodeBuildings(records: BuildingRecord[], sources: string[]): Buffer {
  const n = records.length;
  const value = (r: BuildingRecord, c: Column): number => {
    switch (c) {
      case 'r': return r.colour?.[0] ?? 0;
      case 'g': return r.colour?.[1] ?? 0;
      case 'b': return r.colour?.[2] ?? 0;
      case 'hasColour': return r.colour ? 1 : 0;
      default: return r[c];
    }
  };
  const parts: Uint8Array[] = [];
  const layout: { name: string; offset: number }[] = [];
  let offset = 0;
  for (const [name, Arr, scale] of COLUMNS) {
    const col = new Arr(n);
    for (let i = 0; i < n; i++) {
      const v = value(records[i], name);
      col[i] = Number.isFinite(v) ? Math.round(v * scale) : Arr === Int16Array ? NO_Z : 0;
    }
    const bytes = new Uint8Array(col.buffer);
    const pad = (8 - (offset % 8)) % 8;
    if (pad) parts.push(new Uint8Array(pad));
    offset += pad;
    layout.push({ name, offset });
    parts.push(bytes);
    offset += bytes.length;
  }
  const header = Buffer.from(`${JSON.stringify({ count: n, layout, sources })}\n`);
  const headPad = (8 - (header.length % 8)) % 8;
  return gzipSync(Buffer.concat([header, Buffer.alloc(headPad, 0x20), ...parts]), { level: 9 });
}

export function decodeBuildings(gz: Buffer): { records: BuildingRecord[]; sources: string[] } {
  const buf = gunzipSync(gz);
  const nl = buf.indexOf(10);
  const { count, layout, sources } = JSON.parse(buf.subarray(0, nl).toString()) as { count: number; layout: { name: string; offset: number }[]; sources: string[] };
  const base = nl + 1 + ((8 - ((nl + 1) % 8)) % 8);
  const cols = new Map<string, { data: ArrayLike<number>; scale: number; z: boolean }>();
  for (const [name, Arr, scale] of COLUMNS) {
    const at = layout.find((l) => l.name === name);
    if (!at) throw new Error(`buildings.bin: missing column ${name}`);
    const bytes = buf.subarray(base + at.offset, base + at.offset + count * Arr.BYTES_PER_ELEMENT);
    cols.set(name, { data: new Arr(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)), scale, z: Arr === Int16Array });
  }
  const get = (name: Column, i: number) => {
    const c = cols.get(name)!;
    const v = c.data[i];
    return c.z && v === NO_Z ? NaN : v / c.scale;
  };
  const records: BuildingRecord[] = [];
  for (let i = 0; i < count; i++) {
    records.push({
      lon: get('lon', i), lat: get('lat', i), ground: get('ground', i), top: get('top', i), level: get('level', i),
      roof: get('roof', i), bearing: get('bearing', i), pitch: get('pitch', i), rise: get('rise', i), trees: get('trees', i),
      colour: get('hasColour', i) ? [get('r', i), get('g', i), get('b', i)] : null,
      year: get('year', i), storeys: get('storeys', i), brick: get('brick', i), use: get('use', i), cls: get('cls', i),
    });
  }
  return { records, sources };
}

/** Vertex centroid of a ring (no closing duplicate): the key both sides compute. */
export function ringCentroid(ring: readonly (readonly [number, number])[]): [number, number] {
  let x = 0;
  let y = 0;
  for (const [px, py] of ring) { x += px; y += py; }
  return [x / ring.length, y / ring.length];
}

/** How far a footprint's centroid may drift (OSM edits, a different ring closure) and still find its record. */
const MATCH_RADIUS = 1.5;

/**
 * Records by projected centroid. `find` takes a footprint ring in the same projection and returns
 * the record whose centroid is nearest to the ring's, within MATCH_RADIUS meters.
 */
export class BuildingIndex {
  private readonly cells = new Map<string, number[]>();
  private readonly xs: Float64Array;
  private readonly zs: Float64Array;

  constructor(readonly records: BuildingRecord[], project: (lon: number, lat: number) => [number, number]) {
    this.xs = new Float64Array(records.length);
    this.zs = new Float64Array(records.length);
    records.forEach((r, i) => {
      const [x, z] = project(r.lon, r.lat);
      this.xs[i] = x;
      this.zs[i] = z;
      const key = `${Math.floor(x / 4)},${Math.floor(z / 4)}`;
      const list = this.cells.get(key);
      if (list) list.push(i);
      else this.cells.set(key, [i]);
    });
  }

  find(ring: readonly (readonly [number, number])[]): BuildingRecord | null {
    const [x, z] = ringCentroid(ring);
    let best: BuildingRecord | null = null;
    let bestD = MATCH_RADIUS;
    const cx = Math.floor(x / 4);
    const cz = Math.floor(z / 4);
    for (let i = cx - 1; i <= cx + 1; i++) {
      for (let j = cz - 1; j <= cz + 1; j++) {
        for (const k of this.cells.get(`${i},${j}`) ?? []) {
          const d = Math.hypot(this.xs[k] - x, this.zs[k] - z);
          if (d < bestD) { bestD = d; best = this.records[k]; }
        }
      }
    }
    return best;
  }
}
