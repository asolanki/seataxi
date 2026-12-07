/**
 * Street-level fidelity: what the source data says stands on (or is painted on) the street, per
 * feature category, and what the map build drew. The build records every feature it places in a
 * FeatureLog (written to data/build/features.json.gz, next to the build, never shipped); the report
 * (scripts/fidelity.ts, `pnpm fidelity:report --box …`) reads it back and lays each category's data
 * beside it for any lon/lat box, so the gaps in one area show which general rule to add or fix.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { OsmData, Tags } from './mapdata.ts';
import type { CityRow, StreetData } from './streetdata.ts';

/** Where the build writes its feature log (gitignored, beside data/cache). */
export const FEATURES_FILE = new URL('../../data/build/features.json.gz', import.meta.url);

/** One thing the data has or the build drew: its category's kind (species, marking type…), where, and a length for surfaces (m). */
export interface Feature {
  kind: string;
  x: number;
  z: number;
  len?: number;
  /** The dataset it came from (data side only). */
  source?: string;
}

export interface Category {
  id: string;
  label: string;
  /**
   * A data point counts as drawn when a drawn feature of the category stands within this many
   * metres. 0: the category is measured by length (surfaces), not matched point by point.
   */
  match: number;
  has(src: Sources): Feature[];
}

export interface Sources {
  osm: OsmData;
  street: StreetData | null;
}

const rows = (src: Sources, layer: keyof StreetData['city']) => src.street?.city[layer] ?? [];
const fromRows = (list: CityRow[], source: string, kind: (row: CityRow) => string): Feature[] =>
  list.map((row) => ({ kind: kind(row), x: row.x, z: row.z, source }));
/** OSM nodes (core download and the street supplement) whose tags pass the test. */
function osmNodes(src: Sources, test: (t: Tags) => boolean, kind: (t: Tags) => string): Feature[] {
  const out: Feature[] = [];
  for (const [id, tags] of src.osm.nodeTags) {
    if (!test(tags)) continue;
    const p = src.osm.nodes.get(id);
    if (p) out.push({ kind: kind(tags), x: p[0], z: p[1], source: 'OSM' });
  }
  const core = src.osm.nodeTags;
  for (const e of src.street?.osm ?? []) {
    if (e.type === 'node' && !core.has(e.id) && test(e.tags)) out.push({ kind: kind(e.tags), x: e.x, z: e.z, source: 'OSM' });
  }
  return out;
}
const pathLength = (path: [number, number][]) => path.reduce((s, p, i) => (i ? s + Math.hypot(p[0] - path[i - 1][0], p[1] - path[i - 1][1]) : 0), 0);
const genusOf = (name: string | number | null | undefined) => String(name ?? 'unknown').trim().split(/\s+/)[0].toLowerCase() || 'unknown';
/** Pole heights are in feet: pedestrian posts are short, cobra heads and davits tall. */
export const PED_LIGHT_FT = 20;

export const CATEGORIES: Category[] = [
  {
    id: 'trees', label: 'Street trees', match: 2.5,
    has: (s) => [
      ...fromRows(rows(s, 'trees'), 'SDOT trees', (r) => genusOf(r.a.SCIENTIFIC_NAME)),
      ...osmNodes(s, (t) => t.natural === 'tree', (t) => genusOf(t.genus ?? t.species ?? t.taxon)),
    ],
  },
  {
    id: 'lights', label: 'Street lights', match: 4,
    has: (s) => [
      ...fromRows(rows(s, 'lights'), 'SCL poles', (r) => (Number(r.a.HEIGHT) > 0 && Number(r.a.HEIGHT) < PED_LIGHT_FT ? 'pedestrian' : 'cobra')),
      ...osmNodes(s, (t) => t.highway === 'street_lamp', (t) => t.lamp_mount ?? 'street_lamp'),
    ],
  },
  {
    id: 'signals', label: 'Signals (intersections; pedestrian heads)', match: 25,
    has: (s) => [
      ...fromRows(rows(s, 'signals'), 'SDOT signal assemblies', (r) => (r.a.PEDSIGNALYN === 'Y' ? 'with pedestrian heads' : 'vehicle only')),
      ...osmNodes(s, (t) => t.highway === 'traffic_signals', () => 'traffic_signals'),
    ],
  },
  {
    id: 'crosswalks', label: 'Crosswalk markings', match: 10,
    has: (s) => [
      ...fromRows(rows(s, 'crosswalks'), 'SDOT marked crosswalks', (r) => crosswalkKind(r)),
      ...osmNodes(s, (t) => t.highway === 'crossing' && !!osmCrosswalk(t) && osmCrosswalk(t) !== 'none', (t) => `osm ${osmCrosswalk(t)}`),
    ],
  },
  {
    id: 'ramps', label: 'Curb ramps (detectable warning)', match: 3,
    has: (s) => [
      ...fromRows(rows(s, 'ramps'), 'SDOT curb ramps', (r) => rampKind(r)),
      ...osmNodes(s, (t) => t.kerb === 'lowered' || t.kerb === 'flush', (t) => `osm kerb=${t.kerb}`),
    ],
  },
  {
    id: 'benches', label: 'Benches, tables, rails', match: 3,
    has: (s) => [
      ...fromRows(rows(s, 'furnishings'), 'SDOT street furnishings', (r) => String(r.a.CATEGORY ?? 'STF').replace('STF-', '').toLowerCase()),
      ...osmNodes(s, (t) => t.amenity === 'bench' || t.leisure === 'picnic_table', (t) => (t.amenity === 'bench' ? 'bench' : 'table')),
    ],
  },
  {
    id: 'bins', label: 'Litter and recycling cans', match: 3,
    has: (s) => [
      ...fromRows(rows(s, 'cans'), 'SPU public cans', () => 'can'),
      ...osmNodes(s, (t) => t.amenity === 'waste_basket' || (t.amenity === 'recycling' && t.recycling_type !== 'centre'), (t) => t.amenity!),
    ],
  },
  {
    id: 'racks', label: 'Bike racks', match: 3,
    has: (s) => [
      ...fromRows(rows(s, 'racks'), 'SDOT bike racks', (r) => rackKind(r.a.MODEL_TYPE)),
      ...osmNodes(s, (t) => t.amenity === 'bicycle_parking', (t) => `osm ${t.bicycle_parking ?? 'bicycle_parking'}`),
    ],
  },
  {
    id: 'payStations', label: 'Parking pay stations', match: 3,
    has: (s) => [
      ...fromRows(rows(s, 'payStations'), 'SDOT pay stations', (r) => String(r.a.MODEL ?? 'pay station')),
      ...osmNodes(s, (t) => t.vending === 'parking_tickets', () => 'osm parking_tickets'),
    ],
  },
  {
    id: 'stops', label: 'Bus stops and shelters', match: 6,
    has: (s) => [
      ...fromRows(rows(s, 'stops'), 'KC Metro stops', (r) => (Number(r.a.NUM_SHELTERS) > 0 ? 'stop with shelter' : 'stop')),
      ...osmNodes(s, (t) => t.highway === 'bus_stop', (t) => (t.shelter === 'yes' ? 'osm stop with shelter' : 'osm stop')),
    ],
  },
  { id: 'bollards', label: 'Bollards', match: 2, has: (s) => osmNodes(s, (t) => t.barrier === 'bollard', (t) => t.bollard ?? 'bollard') },
  { id: 'planters', label: 'Planters', match: 3, has: (s) => osmNodes(s, (t) => t.barrier === 'planter', () => 'planter') },
  { id: 'postBoxes', label: 'Mailboxes', match: 3, has: (s) => osmNodes(s, (t) => t.amenity === 'post_box', () => 'post_box') },
  { id: 'hydrants', label: 'Fire hydrants', match: 4, has: (s) => osmNodes(s, (t) => t.emergency === 'fire_hydrant', () => 'fire_hydrant') },
  { id: 'cabinets', label: 'Street cabinets', match: 3, has: (s) => osmNodes(s, (t) => t.man_made === 'street_cabinet', (t) => t.street_cabinet ?? 'cabinet') },
  { id: 'info', label: 'Wayfinding and information boards', match: 3, has: (s) => osmNodes(s, (t) => t.tourism === 'information' && /board|map|guidepost/.test(t.information ?? ''), (t) => t.information!) },
  { id: 'clocks', label: 'Street clocks', match: 4, has: (s) => osmNodes(s, (t) => t.amenity === 'clock', (t) => t.support ?? 'clock') },
  {
    id: 'entrances', label: 'Building entrances', match: 2,
    has: (s) => osmNodes(s, (t) => !!t.entrance, (t) => t.entrance!),
  },
  {
    id: 'roadSurface', label: 'Road surface (m of street)', match: 0,
    has: (s) => {
      const out: Feature[] = [];
      for (const w of s.osm.ways) {
        if (!w.tags.highway || !/^(primary|secondary|tertiary|unclassified|residential|living_street|pedestrian|service)/.test(w.tags.highway)) continue;
        const path = w.nodes.map((n) => s.osm.nodes.get(n)).filter((p): p is [number, number] => !!p);
        if (path.length < 2) continue;
        const mid = path[Math.floor(path.length / 2)];
        out.push({ kind: w.tags.surface ?? 'untagged', x: mid[0], z: mid[1], len: pathLength(path), source: 'OSM' });
      }
      return out;
    },
  },
  {
    id: 'sidewalkSurface', label: 'Sidewalk surface (m of block face)', match: 0,
    has: (s) => rows(s, 'sidewalks').map((r) => ({ kind: sidewalkKind(r.a.SURFTYPE), x: r.x, z: r.z, len: pathLength(r.path ?? []), source: 'SDOT sidewalks' })),
  },
  {
    id: 'outdoorSeating', label: 'Outdoor seating', match: 6,
    has: (s) => osmNodes(s, (t) => t.leisure === 'outdoor_seating', () => 'outdoor_seating'),
  },
];

/** SDOT marking types: LADER is the ladder/continental, PARSL two parallel lines. */
export function crosswalkKind(row: CityRow): string {
  const type = String(row.a.MARKING_TYPE ?? '');
  if (row.a.COLOR === 'RAINBOW') return 'rainbow';
  return ({ LADER: 'ladder', PARSL: 'parallel', BRICK: 'brick', CUSTOM: 'custom' } as Record<string, string>)[type] ?? 'other';
}
/**
 * What an OSM crossing node says is painted: `crossing:markings` (zebra, ladder and their
 * :paired/:skewed/:double forms are a ladder, lines/dashes/dots parallel lines, surface a paved
 * crossing), else `crossing=marked|zebra`; 'none' for an unmarked crossing; null when it does not say.
 */
export function osmCrosswalk(t: Tags): 'ladder' | 'parallel' | 'brick' | 'none' | null {
  const how = t['crossing:markings'] ?? '';
  if (/^(no|unmarked)$/.test(how) || /^(unmarked|no)$/.test(t.crossing ?? '')) return 'none';
  if (/^(zebra|ladder)(:|$)|^yes$/.test(how)) return 'ladder';
  if (/^(lines|dashes|dots)(:|$)/.test(how)) return 'parallel';
  if (how === 'surface') return 'brick';
  return /^(marked|zebra)$/.test(t.crossing ?? '') ? 'ladder' : null;
}
export function rampKind(row: CityRow): string {
  return ({ YLW: 'yellow pad', WHT: 'white pad', BLK: 'black pad', BRN: 'brown pad' } as Record<string, string>)[String(row.a.DETWARN_COLOR)] ?? 'no pad';
}
/** SDOT rack models: rail racks, inverted U, wave and the rest. */
export function rackKind(model: string | number | null | undefined): string {
  const m = String(model ?? '');
  if (m === 'BKR-INVRU') return 'inverted U';
  if (m === 'BKR-RLRCK' || m === 'BKR-RLTYP') return 'rail rack';
  if (m.startsWith('BKR-CRRK')) return 'corral';
  if (m.startsWith('BKR-RIB')) return 'ribbon';
  return m ? 'other' : 'unknown';
}
export function sidewalkKind(code: string | number | null | undefined): string {
  return ({ PCC: 'concrete', 'PCC-TS': 'concrete', AC: 'asphalt', BR: 'brick', PVCC: 'pavers', LPS: 'pavers', UIMPRV: 'unimproved', GRAVEL: 'gravel', WOOD: 'wood' } as Record<string, string>)[String(code)] ?? 'other';
}

/** What the build drew, by category; written once per build. */
export class FeatureLog {
  private readonly cats = new Map<string, { kinds: string[]; data: number[] }>();

  add(cat: string, kind: string, x: number, z: number, len = 0) {
    let c = this.cats.get(cat);
    if (!c) this.cats.set(cat, (c = { kinds: [], data: [] }));
    let k = c.kinds.indexOf(kind);
    if (k < 0) k = c.kinds.push(kind) - 1;
    c.data.push(k, Math.round(x * 10), Math.round(z * 10), Math.round(len * 10));
  }

  count(cat: string): number {
    return (this.cats.get(cat)?.data.length ?? 0) / 4;
  }

  /** Per category: kinds and [kind, x, z, len] in decimetres. */
  write(stamp: string) {
    mkdirSync(new URL('.', FEATURES_FILE), { recursive: true });
    writeFileSync(FEATURES_FILE, gzipSync(JSON.stringify({ stamp, cats: Object.fromEntries(this.cats) })));
  }
}

/** The feature log of the last build, or null when there is none. */
export function readFeatures(file = FEATURES_FILE): { stamp: string; cats: Record<string, Feature[]> } | null {
  if (!existsSync(file)) return null;
  // Written by FeatureLog.write above.
  const raw = JSON.parse(gunzipSync(readFileSync(file)).toString()) as { stamp: string; cats: Record<string, { kinds: string[]; data: number[] }> };
  const cats: Record<string, Feature[]> = {};
  for (const [id, { kinds, data }] of Object.entries(raw.cats)) {
    const list: Feature[] = [];
    for (let i = 0; i < data.length; i += 4) list.push({ kind: kinds[data[i]], x: data[i + 1] / 10, z: data[i + 2] / 10, len: data[i + 3] / 10 });
    cats[id] = list;
  }
  return { stamp: raw.stamp, cats };
}
