/**
 * Street-level source data: what stands on Seattle's sidewalks and is painted on its streets, from
 * the City's asset inventories and an OSM supplement, fetched once into the data snapshot
 * (`MAP_FETCH=street pnpm map:fetch`, published with `pnpm data:publish`) and read by the map build
 * (scripts/lib/streetscape.ts places it) and the fidelity report (scripts/fidelity.ts compares it
 * with what the build drew).
 *
 *  - city.json: SDOT, Seattle City Light, Seattle Public Utilities and King County Metro point and
 *    line layers (ArcGIS feature services, City of Seattle and King County open data), one row per
 *    asset in service: [lon, lat, ...fields] for points, [[lon, lat, lon, lat, ...], ...fields] for
 *    lines. CITY_LAYERS below names each layer's service, filter and fields.
 *  - osm-street.json: the OSM street furniture the core download never asked for (bollards,
 *    planters, bus stops, entrances, kerbs, hydrants, cabinets, outdoor seating), tiled like the
 *    park details.
 */
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { CACHE_DIR } from '../area.ts';
import { project, type Tags } from './mapdata.ts';

const SEATTLE = 'https://services.arcgis.com/ZOyb2t4B0UYuYNYH/ArcGIS/rest/services';
const KING_COUNTY = 'https://services.arcgis.com/Ej0PsM5Aw677QF1W/arcgis/rest/services';

export interface CityLayer {
  /** Feature layer URL (…/FeatureServer/<id>). */
  url: string;
  /** Who publishes it, for the report's source column and attribution. */
  owner: string;
  where: string;
  fields: string[];
  /** Line layers keep their paths; point layers (and multipoints, by their first point) a position. */
  line?: boolean;
  /** The service's page size. */
  page?: number;
}

/** The City and County inventories the street rules read. Filters keep what stands there today. */
export const CITY_LAYERS = {
  /** SDOT street trees (public and private, in the right of way): species, trunk diameter (in), planting space. */
  trees: {
    url: `${SEATTLE}/SDOT_Trees_CDL/FeatureServer/0`, owner: 'SDOT', where: "CURRENT_STATUS='INSVC'",
    fields: ['SCIENTIFIC_NAME', 'COMMON_NAME', 'DIAM', 'TREEHEIGHT', 'SPACETYPE', 'OWNERSHIP'],
  },
  /** Seattle City Light poles carrying a streetlight, with the pole's height (ft). */
  lights: {
    url: `${SEATTLE}/Seattle_City_Light_Poles/FeatureServer/0`, owner: 'Seattle City Light', where: "HasStreetlight='Yes'",
    fields: ['HEIGHT'],
  },
  racks: {
    url: `${SEATTLE}/Bicycle_Racks_CDL/FeatureServer/0`, owner: 'SDOT', where: "CURRENT_STATUS='INSVC'",
    fields: ['MODEL_TYPE', 'RACK_CAPACITY'],
  },
  /** Benches, tables and leaning rails SDOT maintains. */
  furnishings: {
    url: `${SEATTLE}/Street_Furnishings_CDL/FeatureServer/0`, owner: 'SDOT', where: "CURRENT_STATUS<>'REMOVED'",
    fields: ['CATEGORY', 'STYLE', 'MATERIAL', 'LENGTH'],
  },
  crosswalks: {
    url: `${SEATTLE}/Marked_Crosswalks_CDL/FeatureServer/0`, owner: 'SDOT', where: "CURRENT_STATUS='INSVC'",
    fields: ['MARKING_TYPE', 'COLOR', 'MATERIAL', 'MIDBLOCK_CROSSWALK', 'ONSTREET'],
  },
  /** Curb ramps with their detectable-warning pad's colour. */
  ramps: {
    url: `${SEATTLE}/Curb_Ramps_CDL/FeatureServer/0`, owner: 'SDOT', where: "CURRENT_STATUS='INSVC'",
    fields: ['DETWARN_COLOR', 'STYLE', 'RAMP_WIDTH'],
  },
  payStations: {
    url: `${SEATTLE}/SDOT_Pay_Stations/FeatureServer/0`, owner: 'SDOT', where: "CURRENT_STATUS='INSVC'",
    fields: ['MODEL'],
  },
  /** Seattle Public Utilities' public litter and recycling cans. */
  cans: {
    url: `${SEATTLE}/Active_Public_Litter_and_Recycling_Cans/FeatureServer/6`, owner: 'SPU', where: '1=1',
    fields: ['pc_can_type'],
  },
  /** Signal assemblies per intersection: pedestrian heads, bike heads, turn arrows. */
  signals: {
    url: `${SEATTLE}/Traffic_Signal_Assemblies_CDL/FeatureServer/0`, owner: 'SDOT', where: "CURRENT_STATUS='INSVC'",
    fields: ['SIGNAL_TYPE', 'PEDSIGNALYN', 'PH_QUANTITY', 'BIKESIGNALHDYN', 'LTTURNSIGNALYN'],
  },
  /** King County Metro stops in service, with their shelter count. */
  stops: {
    url: `${KING_COUNTY}/TRANSITSTOP_POINT_2648/FeatureServer/0`, owner: 'King County Metro', where: "IN_SERVICE_FLAG='Y'",
    fields: ['STOP_ID', 'STOP_TYPE', 'BEARING_CODE', 'NUM_SHELTERS', 'ON_STREET_NAME'], page: 1000,
  },
  /** Sidewalk segments along each block face: surface (PCC concrete, AC asphalt, BR brick…), width (ft). */
  sidewalks: {
    url: `${SEATTLE}/Sidewalks_CDL/FeatureServer/0`, owner: 'SDOT', where: "CURRENT_STATUS='INSVC'",
    fields: ['SURFTYPE', 'SW_WIDTH', 'CURBTYPE', 'FILLERTYPE'], line: true,
  },
} satisfies Record<string, CityLayer>;

export type CityLayerName = keyof typeof CITY_LAYERS;

/** One asset: its position (projected metres), its line's path for line layers, its fields by name. */
export interface CityRow {
  x: number;
  z: number;
  path?: [number, number][];
  a: Record<string, string | number | null>;
}

/** One OSM supplement element: a node, or a way by its first node with its path. */
export interface StreetOsm {
  id: number;
  type: 'node' | 'way';
  x: number;
  z: number;
  path?: [number, number][];
  tags: Tags;
}

export interface StreetData {
  city: Record<CityLayerName, CityRow[]>;
  osm: StreetOsm[];
  /** When city.json was fetched (ISO date). */
  fetched: string;
}

/** The OSM street furniture the core download leaves out. */
export function streetOsmQuery(bbox: string): string {
  return `[out:json][timeout:300];
(
  node["barrier"~"^(bollard|planter|block|kerb|bump_gate|lift_gate)$"](${bbox});
  way["barrier"~"^(planter|bollard)$"](${bbox});
  node["highway"="bus_stop"](${bbox});
  node["public_transport"="platform"](${bbox});
  node["entrance"](${bbox});
  node["kerb"](${bbox});
  node["emergency"="fire_hydrant"](${bbox});
  node["man_made"~"^(street_cabinet|flagpole|utility_pole)$"](${bbox});
  node["advertising"](${bbox});
  node["street_furniture"](${bbox});
  node["leisure"="outdoor_seating"](${bbox});
  way["leisure"="outdoor_seating"](${bbox});
);
out body;
>;
out skel qt;`;
}

const CITY_FILE = new URL('city.json', CACHE_DIR);
const OSM_FILE = new URL('osm-street.json', CACHE_DIR);

/** Download every CITY_LAYERS layer inside the box into data/cache/city.json (skipped when present). */
export async function fetchCity(box: { south: number; west: number; north: number; east: number }): Promise<void> {
  if (existsSync(CITY_FILE)) {
    console.log('city.json: cached');
    return;
  }
  const layers: Record<string, { url: string; owner: string; fields: string[]; line: boolean; rows: unknown[] }> = {};
  for (const [name, layer] of Object.entries(CITY_LAYERS) as [CityLayerName, CityLayer][]) {
    const rows: unknown[] = [];
    const page = layer.page ?? 2000;
    for (let offset = 0; ; offset += page) {
      const params = new URLSearchParams({
        where: layer.where,
        geometry: `${box.west},${box.south},${box.east},${box.north}`,
        geometryType: 'esriGeometryEnvelope',
        inSR: '4326',
        outSR: '4326',
        spatialRel: 'esriSpatialRelIntersects',
        outFields: layer.fields.join(','),
        orderByFields: 'OBJECTID',
        resultOffset: String(offset),
        resultRecordCount: String(page),
        f: 'json',
      });
      const body = await arcgis(`${layer.url}/query?${params}`);
      for (const f of body.features) {
        const values = layer.fields.map((k) => clean(f.attributes[k]));
        const g = f.geometry;
        if (!g) continue;
        if (layer.line) {
          const path = (g.paths ?? []).flat().flatMap(([lon, lat]) => [round7(lon), round7(lat)]);
          if (path.length >= 4) rows.push([path, ...values]);
        } else {
          const p = g.points?.[0] ?? (g.x !== undefined && g.y !== undefined ? [g.x, g.y] : null);
          if (p && Number.isFinite(p[0]) && Number.isFinite(p[1])) rows.push([round7(p[0]), round7(p[1]), ...values]);
        }
      }
      if (!body.exceededTransferLimit && body.features.length < page) break;
    }
    layers[name] = { url: layer.url, owner: layer.owner, fields: layer.fields, line: !!layer.line, rows };
    console.log(`city.json ${name}: ${rows.length}`);
  }
  await writeFile(CITY_FILE, JSON.stringify({ fetched: new Date().toISOString().slice(0, 10), layers }));
}

interface ArcgisBody {
  features: { attributes: Record<string, unknown>; geometry?: { x?: number; y?: number; points?: number[][]; paths?: number[][][] } }[];
  exceededTransferLimit?: boolean;
  error?: { message: string };
}

async function arcgis(url: string): Promise<ArcgisBody> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      const body = (await res.json()) as ArcgisBody;
      if (body.error) throw new Error(body.error.message);
      return body;
    } catch (err) {
      if (attempt >= 5) throw err;
      console.log(`arcgis: ${(err as Error).message.slice(0, 80)}; retrying ${attempt}/4`);
      await new Promise((r) => setTimeout(r, 3000 * 2 ** attempt));
    }
  }
}

const round7 = (v: number) => Math.round(v * 1e7) / 1e7;
/** Inventories pad codes with spaces and write blanks as ' '. */
function clean(v: unknown): string | number | null {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s === '' ? null : s;
}

/** The street data in the cache, or null when it has not been fetched (the street rules then fall back to the old dice). */
export async function loadStreetData(): Promise<StreetData | null> {
  if (!existsSync(CITY_FILE) || !existsSync(OSM_FILE)) return null;
  // Our own downloads (fetchCity above, fetch-data.ts streetOsmQuery); their shapes are fixed there.
  const raw = JSON.parse(await readFile(CITY_FILE, 'utf8')) as {
    fetched: string;
    layers: Record<string, { fields: string[]; line: boolean; rows: unknown[][] }>;
  };
  const city = {} as Record<CityLayerName, CityRow[]>;
  for (const name of Object.keys(CITY_LAYERS) as CityLayerName[]) {
    const layer = raw.layers[name];
    city[name] = (layer?.rows ?? []).map((row) => {
      const a: CityRow['a'] = {};
      const off = layer.line ? 1 : 2;
      layer.fields.forEach((k, i) => (a[k] = row[off + i] as string | number | null));
      if (layer.line) {
        const flat = row[0] as number[];
        const path: [number, number][] = [];
        for (let i = 0; i + 1 < flat.length; i += 2) path.push(project(flat[i], flat[i + 1]));
        const mid = path[Math.floor(path.length / 2)];
        return { x: mid[0], z: mid[1], path, a };
      }
      const [x, z] = project(row[0] as number, row[1] as number);
      return { x, z, a };
    });
  }
  const elements = (JSON.parse(await readFile(OSM_FILE, 'utf8')) as {
    elements: { type: string; id: number; lat?: number; lon?: number; nodes?: number[]; tags?: Tags }[];
  }).elements;
  const nodes = new Map<number, [number, number]>();
  for (const e of elements) if (e.type === 'node' && e.lat !== undefined && e.lon !== undefined) nodes.set(e.id, project(e.lon, e.lat));
  const osm: StreetOsm[] = [];
  const seen = new Set<string>();
  for (const e of elements) {
    if (!e.tags || seen.has(`${e.type}/${e.id}`)) continue;
    seen.add(`${e.type}/${e.id}`);
    if (e.type === 'node') {
      const p = nodes.get(e.id);
      if (p) osm.push({ id: e.id, type: 'node', x: p[0], z: p[1], tags: e.tags });
    } else if (e.type === 'way') {
      const path = (e.nodes ?? []).map((n) => nodes.get(n)).filter((p): p is [number, number] => !!p);
      if (path.length >= 2) osm.push({ id: e.id, type: 'way', x: path[0][0], z: path[0][1], path, tags: e.tags });
    }
  }
  return { city, osm, fetched: raw.fetched };
}
