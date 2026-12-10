/**
 * Facades: per-building look records for commercial streets (scripts/data/facades/<zone>.json, its
 * README), and the facade kit that draws them into the building layer at map build time.
 *
 *  1. Buildings, not OSM outlines. OSM often draws a row of separate shops as one outline. A zone's
 *     King County parcel polygons (<zone>.parcels.json, fetched by `pnpm facades fetch`) cut such an
 *     outline into one piece per parcel, along the lot lines it shares with the neighbouring parcels
 *     it covers. Pieces a record `join`s stay one building; with no record on either side, two pieces
 *     stay one unless the lidar measured their roofs at different levels. Each piece carries its own
 *     lidar reading (the parcels file's `pieces`, measured by the same fetch) and its own record.
 *  2. The record: wall material and colours, storeys, the window layout of the upper floors, the
 *     storefront ground floor (bays, glass, bulkhead, recessed entries, awnings), the top (cornice,
 *     parapet) and details (bay windows), every one read from a cited street photo.
 *  3. The kit: walls in bands (the storefront band, the upper floors, the wall above them), drawn by
 *     the facade shader's recorded kind (Facade.Recorded: material texture and the window grid packed
 *     per band, see `packWindows`), and light geometry where it matters from the street: the
 *     storefront bays as openings with set-back glass (Facade.ShopGlass), bulkheads, recessed entries
 *     with their returns and floor, a belt course under the upper floors, cornices and bay windows.
 *     Awnings and the businesses' signs are the storefront kit's (storefrontkit.ts): the facade hands
 *     it the head of its glass and its awnings.
 */
import * as THREE from 'three';
import { readdirSync, readFileSync } from 'node:fs';
import { RoofKind, type BuildingRecord } from './buildingdata.ts';
import type { Footprint, StreetProbe } from './city.ts';
import { pointInRing, ringBounds, sampleGrid, signedArea, type MeshData, type Ring } from './mapdata.ts';
import type { AwningRecord, SourceRecord, Sourced } from './storefrontkit.ts';
import type { ZoneBox } from './storefronts.ts';

// ---------- the record ----------
export type WallMaterial = 'brick' | 'terracotta' | 'stucco' | 'concrete' | 'panel' | 'wood' | 'glass';
export const WALL_MATERIALS: WallMaterial[] = ['brick', 'terracotta', 'stucco', 'concrete', 'panel', 'wood', 'glass'];
export type WindowKind = 'punched' | 'paired' | 'triple' | 'ribbon' | 'curtain' | 'none';
export const WINDOW_KINDS: WindowKind[] = ['punched', 'paired', 'triple', 'ribbon', 'curtain', 'none'];
/** Window frames: a light (white, cream) or dark (bronze, black) trim, or the wall's own paint. */
export type FrameTone = 'wall' | 'light' | 'dark';
const FRAME_TONES: FrameTone[] = ['wall', 'light', 'dark'];

export interface WallSpec { material: WallMaterial; colour: string; /** Cornice, belt course and sill colour. */ trim?: string }

export interface UpperSpec {
  windows: WindowKind;
  /** Window spacing along the wall (m): one punched window, pair or triple per bay. */
  bay: number;
  /** Glass share of a bay's width and of a floor's height. */
  width: number;
  height: number;
  frame?: FrameTone;
  /** Floor-to-floor height (m); default: the lidar wall shared out over the storeys. */
  floor?: number;
  /** Floors this band covers, counted up from the first upper floor (the last band takes the rest). */
  count?: number;
  /** The band's own wall, where it differs (a brick base under stucco floors). */
  wall?: WallSpec;
}

export interface GroundSpec {
  /** Top of the storefront band (glass, transoms and sign band) above the sidewalk, m. */
  height: number;
  /** Top of the glass (transom included), m. */
  head: number;
  /** Storefront bays across the longest street face; 0: a residential ground floor (upper windows). */
  bays: number;
  /** Glass share of each bay's width (the rest is pier). */
  glass: number;
  /** Glass frame colour. */
  frame: string;
  bulkhead?: { height: number; colour: string };
  /** Bays (0-based, left to right seen from the street, longest face) whose door is recessed. */
  entries?: number[];
  /** Bays that are wall, not glass (a blank pier, a service door). */
  solid?: number[];
  /** Awnings over bays: replace the businesses' own awnings on this building (an empty list: none). */
  awnings?: (AwningRecord & { bays: number[] })[];
  /** Storefronts also wrap round faces onto side streets (default: only the longest face's street). */
  wrap?: boolean;
  /**
   * Open stall fronts: bays (0-based as `entries`, or every bay on every storefront face: `true`)
   * with no glass, open from the sidewalk to the head onto a lit stall interior `depth` m deep, as a
   * market arcade's produce and fish counters are. The piers between them stand as columns.
   */
  open?: number[] | true;
  /** How far an open bay runs into the building, m (default 3; never through its far wall). */
  depth?: number;
  /** An open bay's back wall (default a dim warm interior), and a counter along it when given. */
  interior?: string;
  counter?: string;
}

export type TopKind = 'cornice' | 'parapet' | 'flat';
export interface TopSpec { kind: TopKind; /** Cornice height and projection (m). */ height?: number; depth?: number; colour?: string }

export interface DetailSpec {
  kind: 'bay_windows' | 'balconies';
  /** Centres along the longest street face, 0..1 from its left seen from the street. */
  at: number[];
  width: number;
  depth: number;
  /** Floors (1 = ground) the detail spans, inclusive. */
  floors: [number, number];
  windows?: WindowKind;
}

export interface FacadeRecord extends Sourced {
  name: string;
  address?: string;
  /** Parcels (PINs) of the same outline that are this one building. */
  join?: string[];
  storeys: number;
  wall: WallSpec;
  ground: GroundSpec;
  /** One band, or bands up the building (`count` floors each). */
  upper: UpperSpec | UpperSpec[];
  top: TopSpec;
  details?: DetailSpec[];
  /**
   * Separate buildings OSM and the parcels draw as one (a row of shops on one lot): widths (m) along
   * the street face from its left seen from the street, the last taking the rest. Each segment is cut
   * out as a building of its own with its own lidar, and overrides any of the record's fields.
   */
  segments?: SegmentSpec[];
  /** The bearing (0 north, 90 east) the street face looks toward, for cutting segments. */
  faces?: number;
  /** The photo the look was read from (a source id); `src` is the record's main source. */
  photo?: string;
  notes?: string;
}

export interface SegmentSpec {
  width: number;
  name?: string;
  storeys?: number;
  wall?: Partial<WallSpec>;
  ground?: Partial<GroundSpec>;
  upper?: UpperSpec | UpperSpec[];
  top?: Partial<TopSpec>;
  details?: DetailSpec[];
  notes?: string;
}

/** A segment's own record: the building's, with the segment's fields laid over it. */
function segmentRecord(r: FacadeRecord, s: SegmentSpec): FacadeRecord {
  return {
    ...r, segments: undefined, name: s.name ?? r.name, storeys: s.storeys ?? r.storeys, upper: s.upper ?? r.upper, details: s.details ?? r.details,
    wall: { ...r.wall, ...s.wall }, ground: { ...r.ground, ...s.ground }, top: { ...r.top, ...s.top }, notes: s.notes ?? r.notes,
  };
}

export interface FacadeZoneFile {
  zone: string;
  about?: string;
  box: ZoneBox;
  sources: Record<string, SourceRecord>;
  /** Keyed `w<way>` or `r<relation>` for a whole outline, `w<way>:<PIN>` for a parcel's piece of it. */
  buildings: Record<string, FacadeRecord>;
}

/** Lidar reading of one piece (NAVD88 m), as buildingfetch measures an outline. */
export type PieceMeasure = Pick<BuildingRecord, 'ground' | 'top' | 'level' | 'roof' | 'bearing' | 'pitch' | 'rise'>;

/** <zone>.parcels.json: written by `pnpm facades fetch`, read by the build. */
export interface ParcelFile {
  source: string;
  fetched: string;
  /** King County parcels (PIN) as lon/lat rings, no closing vertex. */
  parcels: Record<string, [number, number][]>;
  /** Lidar per piece key (`w<way>:<PIN>`). */
  pieces: Record<string, PieceMeasure>;
}

export interface FacadeZone extends FacadeZoneFile { file: string; parcels: ParcelFile | null }

const DIR = new URL('../data/facades/', import.meta.url);
const HEX = /^#[0-9a-f]{6}$/i;

/** Every facade zone and its parcels file, with every malformed record listed (the build stops on any). */
export function loadFacades(): { zones: FacadeZone[]; problems: string[] } {
  const files = readdirSync(DIR).filter((f) => f.endsWith('.json') && !f.endsWith('.parcels.json')).sort();
  const problems: string[] = [];
  const zones = files.map((file): FacadeZone => {
    const z = JSON.parse(readFileSync(new URL(file, DIR), 'utf8')) as FacadeZoneFile;
    const parcelsFile = new URL(file.replace(/\.json$/, '.parcels.json'), DIR);
    let parcels: ParcelFile | null = null;
    try {
      parcels = JSON.parse(readFileSync(parcelsFile, 'utf8')) as ParcelFile;
    } catch {
      parcels = null;
    }
    for (const [key, record] of Object.entries(z.buildings ?? {})) {
      const top = `${file} ${key} (${record.name})`;
      if (!/^[wr]\d+(:\d+)?$/.test(key)) problems.push(`${top}: key is not w<way>, r<relation> or w<way>:<PIN>`);
      if (!z.sources[record.src]) problems.push(`${top}: cites unknown source ${record.src}`);
      if (record.photo && !z.sources[record.photo]) problems.push(`${top}: photo cites unknown source ${record.photo}`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(record.date ?? '')) problems.push(`${top}: has no date`);
      if (record.segments?.length && !(record.faces! >= 0 && record.faces! < 360)) problems.push(`${top}: segments need the bearing the face looks toward (faces)`);
      if (record.segments?.some((s) => !(s.width > 1))) problems.push(`${top}: every segment needs a width over 1 m`);
      const looks: [string, FacadeRecord][] = [[top, record], ...(record.segments ?? []).map((s, i): [string, FacadeRecord] => [`${top} segment ${i + 1}`, segmentRecord(record, s)])];
      for (const [where, r] of looks) {
        if (!(r.storeys >= 1)) problems.push(`${where}: storeys ${r.storeys}`);
        const wall = (field: string, w: WallSpec | undefined) => {
          if (!w) return;
          if (!WALL_MATERIALS.includes(w.material)) problems.push(`${where}: ${field} material ${w.material}`);
          for (const c of [w.colour, w.trim]) if (c !== undefined && !HEX.test(c)) problems.push(`${where}: ${field} colour ${c}`);
        };
        wall('wall', r.wall);
        if (!r.wall) problems.push(`${where}: no wall`);
        const g = r.ground;
        if (!g || !(g.head > 1.8 && g.height >= g.head && g.glass >= 0 && g.glass <= 1 && g.bays >= 0) || !HEX.test(g.frame ?? '')) problems.push(`${where}: ground needs height >= head > 1.8, bays >= 0, glass 0..1, frame #rrggbb`);
        if (g?.bulkhead && !HEX.test(g.bulkhead.colour)) problems.push(`${where}: bulkhead colour ${g.bulkhead.colour}`);
        for (const a of g?.awnings ?? []) {
          if (!HEX.test(a.colour ?? '') || !a.bays?.length) problems.push(`${where}: an awning needs a colour and bays`);
          if (a.posts && !(a.posts.spacing >= 1.5 && HEX.test(a.posts.colour ?? '#000000'))) problems.push(`${where}: an awning's posts need a spacing of 1.5 m or more and a colour #rrggbb`);
          if (a.planters !== undefined && !HEX.test(a.planters)) problems.push(`${where}: awning planters colour ${a.planters}`);
        }
        if (g?.open !== undefined && g.open !== true && !(Array.isArray(g.open) && g.open.every((k) => Number.isInteger(k) && k >= 0))) problems.push(`${where}: ground open is true or a list of bays`);
        if (g?.depth !== undefined && !(g.depth >= 0.8 && g.depth <= 12)) problems.push(`${where}: ground depth ${g.depth} (0.8-12 m)`);
        for (const c of [g?.interior, g?.counter]) if (c !== undefined && !HEX.test(c)) problems.push(`${where}: ground colour ${c}`);
        for (const u of [r.upper].flat()) {
          if (!u || !WINDOW_KINDS.includes(u.windows) || !(u.bay >= 1 && u.bay <= 7.2) || !(u.width > 0.2 && u.width <= 1) || !(u.height > 0.25 && u.height <= 1)) {
            problems.push(`${where}: upper needs windows (${WINDOW_KINDS.join('/')}), bay 1-7.2 m, width 0.2-1, height 0.25-1`);
          }
          if (u?.frame && !FRAME_TONES.includes(u.frame)) problems.push(`${where}: frame ${u.frame}`);
          wall('upper wall', u?.wall);
        }
        if (!r.top || !['cornice', 'parapet', 'flat'].includes(r.top.kind)) problems.push(`${where}: top kind`);
        if (r.top?.colour && !HEX.test(r.top.colour)) problems.push(`${where}: top colour ${r.top.colour}`);
      }
    }
    return { ...z, file, parcels };
  });
  return { zones, problems };
}

// ---------- splitting outlines into buildings ----------
/** A parcel counts as cutting an outline when it covers this much of it (m², and share). */
const PARCEL_MIN_AREA = 20;
const PARCEL_MIN_SHARE = 0.06;
/** Two parcel edges are one lot line when this close and overlapping this far (m). */
const LOT_LINE_GAP = 0.8;
const LOT_LINE_OVERLAP = 1;
/** Unrecorded neighbouring pieces whose lidar roofs differ by less than this stay one building. */
const ROOF_STEP = 1.5;
/** Pieces of one outline get ids past every OSM id: PIECE_BASE + outline id * 100 + n. */
const PIECE_BASE = 1e12;

interface Parcel { pin: string; ring: Ring; area: number }

/** Share of each parcel's area inside the outline, sampled on a grid (m²). */
function coverage(o: Ring, parcels: Parcel[]): Map<Parcel, number> {
  const b = ringBounds(o);
  const area = Math.abs(signedArea(o));
  const step = Math.max(0.5, Math.min(1.5, Math.sqrt(area) / 40));
  const hits = new Map<Parcel, number>();
  for (let z = b.minZ + step / 2; z < b.maxZ; z += step) {
    for (let x = b.minX + step / 2; x < b.maxX; x += step) {
      if (!pointInRing(x, z, o)) continue;
      const p = parcels.find((q) => pointInRing(x, z, q.ring));
      if (p) hits.set(p, (hits.get(p) ?? 0) + step * step);
    }
  }
  return hits;
}

/** The lot lines between parcel `p` and any parcel of `others`: lines (point, unit direction) and p's side. */
function lotLines(p: Parcel, others: Parcel[]): { ax: number; az: number; dx: number; dz: number; side: number }[] {
  const out: { ax: number; az: number; dx: number; dz: number; side: number }[] = [];
  const [cx, cz] = ringMean(p.ring);
  const n = p.ring.length;
  for (let i = 0; i < n; i++) {
    const [ax, az] = p.ring[i];
    const [bx, bz] = p.ring[(i + 1) % n];
    const len = Math.hypot(bx - ax, bz - az);
    if (len < LOT_LINE_OVERLAP) continue;
    const dx = (bx - ax) / len;
    const dz = (bz - az) / len;
    const shared = others.some((q) => q.ring.some(([qx, qz], k) => {
      const [rx, rz] = q.ring[(k + 1) % q.ring.length];
      const off0 = Math.abs((qx - ax) * dz - (qz - az) * dx);
      const off1 = Math.abs((rx - ax) * dz - (rz - az) * dx);
      if (off0 > LOT_LINE_GAP || off1 > LOT_LINE_GAP) return false;
      const t0 = (qx - ax) * dx + (qz - az) * dz;
      const t1 = (rx - ax) * dx + (rz - az) * dz;
      return Math.min(len, Math.max(t0, t1)) - Math.max(0, Math.min(t0, t1)) >= LOT_LINE_OVERLAP;
    }));
    if (!shared) continue;
    out.push({ ax, az, dx, dz, side: Math.sign((cx - ax) * dz - (cz - az) * dx) });
  }
  return out;
}

const ringMean = (r: Ring): [number, number] => [r.reduce((s, p) => s + p[0], 0) / r.length, r.reduce((s, p) => s + p[1], 0) / r.length];

/** Sutherland–Hodgman: the part of `ring` on `side` of the line. */
function clipSide(ring: Ring, l: { ax: number; az: number; dx: number; dz: number; side: number }): Ring {
  const out: Ring = [];
  const s = (p: [number, number]) => ((p[0] - l.ax) * l.dz - (p[1] - l.az) * l.dx) * l.side;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const sa = s(a);
    const sb = s(b);
    if (sa >= 0) out.push(a);
    if ((sa >= 0) !== (sb >= 0)) {
      const t = sa / (sa - sb);
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return out;
}

/** The record, lidar and key a footprint carries into the build once its zone has looked at it. */
export interface FacadeAssignment {
  key: string;
  record: FacadeRecord | null;
  zone: string;
  /** A cut piece's lidar key in the parcels file. */
  measureKey?: string;
  /** On a building:part: the recorded outline it is part of (its businesses' storefront host). */
  host?: number;
}

export interface SplitReport { outlines: number; split: number; pieces: number; recorded: number; keys: string[] }

/**
 * Cut every zone outline that covers two or more parcels into its buildings (see the module comment),
 * and attach each zone footprint's record. Returns the new outline list and what changed.
 */
export function splitOutlines(
  outlines: Footprint[],
  zones: FacadeZone[],
  project: (lon: number, lat: number) => [number, number],
  hasParts: (f: Footprint) => boolean,
  /** Cut along every lot line, ignoring records and lidar (the fetch measures every lot's piece). */
  cutAll = false,
): { outlines: Footprint[]; report: SplitReport } {
  const report: SplitReport = { outlines: 0, split: 0, pieces: 0, recorded: 0, keys: [] };
  const out: Footprint[] = [];
  const boxes = zones.map((z) => {
    const [x0, z0] = project(z.box.west, z.box.north);
    const [x1, z1] = project(z.box.east, z.box.south);
    // Condominium and place-holder parcels stack on their lot's polygon: one lot, one parcel.
    const parcels: Parcel[] = [];
    for (const [pin, ll] of Object.entries(z.parcels?.parcels ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
      const ring = ll.map(([lon, lat]) => project(lon, lat));
      const area = Math.abs(signedArea(ring));
      const [cx, cz] = ringMean(ring);
      const stacked = parcels.some((q) => {
        const [qx, qz] = ringMean(q.ring);
        return Math.abs(q.area - area) < area * 0.05 && Math.hypot(qx - cx, qz - cz) < 1;
      });
      if (stacked) continue;
      parcels.push({ pin, ring, area });
    }
    return { z, x0, z0, x1, z1, parcels };
  });
  for (const f of outlines) {
    const [cx, cz] = ringMean(f.outer);
    const zb = boxes.find((b) => cx >= b.x0 && cx <= b.x1 && cz >= b.z0 && cz <= b.z1);
    if (!zb) {
      out.push(f);
      continue;
    }
    report.outlines++;
    const base = `${f.tags.type === 'multipolygon' ? 'r' : 'w'}${f.id}`;
    const records = zb.z.buildings;
    const pieces = zb.z.parcels?.pieces ?? {};
    // A recorded building, cut into its segments when the record has them (each with its own lidar).
    const emit = (b: Footprint, n: number) => {
      const a = b.facade!;
      if (a.record) { report.recorded++; report.keys.push(a.key); }
      const segs = a.record?.segments;
      if (!segs?.length || cutAll) {
        b.data = behindParapet(b.data, a.record);
        out.push(b);
        return;
      }
      const bearing = (a.record!.faces! * Math.PI) / 180;
      const nx = Math.sin(bearing);
      const nz = -Math.cos(bearing);
      // Left to right seen from the street, facing the wall: along (nz, -nx).
      const [dx, dz] = [nz, -nx];
      const t = b.outer.map(([x, z]) => x * dx + z * dz);
      let at = Math.min(...t);
      const end = Math.max(...t);
      segs.forEach((s, i) => {
        const t0 = at;
        const t1 = i === segs.length - 1 ? end + 1 : at + s.width;
        at = t1;
        let ring = clipSide(b.outer, { ax: dx * t0, az: dz * t0, dx: nx, dz: nz, side: 1 });
        ring = clipSide(ring, { ax: dx * t1, az: dz * t1, dx: nx, dz: nz, side: -1 });
        if (ring.length < 3 || Math.abs(signedArea(ring)) < 4) return;
        const measureKey = `${a.measureKey ?? a.key}#${i + 1}`;
        out.push({
          outer: ring, holes: [], tags: pieceTags(b.tags), id: PIECE_BASE + f.id * 100 + n * 10 + i + 1,
          data: behindParapet(withLidar(b.data, pieces[measureKey]), a.record),
          facade: { key: `${a.key}#${i + 1}`, record: segmentRecord(a.record!, s), zone: a.zone, measureKey },
        });
      });
    };
    const area = Math.abs(signedArea(f.outer));
    const near = zb.parcels.filter((p) => {
      const b = ringBounds(p.ring);
      const o = ringBounds(f.outer);
      return b.minX < o.maxX && b.maxX > o.minX && b.minZ < o.maxZ && b.maxZ > o.minZ;
    });
    const cover = coverage(f.outer, near);
    const cutting = [...cover].filter(([, a]) => a >= PARCEL_MIN_AREA && a >= area * PARCEL_MIN_SHARE).map(([p]) => p).sort((a, b) => a.pin.localeCompare(b.pin));
    if (f.holes.length || hasParts(f) || cutting.length < 2 || (records[base] && !cutAll)) {
      f.facade = { key: base, record: records[base] ?? null, zone: zb.z.zone };
      emit(f, 9);
      continue;
    }
    // Group the parcels into buildings: a record's joins, else unrecorded neighbours at one roof level.
    const group = new Map(cutting.map((p) => [p.pin, p.pin]));
    const find = (pin: string): string => (group.get(pin) === pin ? pin : find(group.get(pin)!));
    const union = (a: string, b: string) => {
      const [ra, rb] = [find(a), find(b)].sort();
      if (ra !== rb) group.set(rb, ra);
    };
    const recordOf = (pin: string) => records[`${base}:${pin}`];
    for (const p of cutting) for (const j of recordOf(p.pin)?.join ?? []) if (group.has(j) && !cutAll) union(p.pin, j);
    const measure = (pins: string[]) => pieces[pieceKey(base, pins)];
    for (const p of cutting) {
      for (const q of cutting) {
        if (cutAll || p.pin >= q.pin || recordOf(p.pin) || recordOf(q.pin)) continue;
        const [mp, mq] = [measure([p.pin]), measure([q.pin])];
        if (!mp || !mq || Math.abs(mp.level - mq.level) < ROOF_STEP) union(p.pin, q.pin);
      }
    }
    const roots = [...new Set(cutting.map((p) => find(p.pin)))].sort();
    if (roots.length < 2) {
      // One building over several lots: the record, if any, sits under its first parcel's key.
      f.facade = { key: `${base}:${roots[0]}`, record: recordOf(roots[0]) ?? null, zone: zb.z.zone };
      emit(f, 9);
      continue;
    }
    report.split++;
    roots.forEach((root, n) => {
      const members = cutting.filter((p) => find(p.pin) === root);
      const others = cutting.filter((p) => find(p.pin) !== root);
      let ring = f.outer;
      for (const m of members) for (const l of lotLines(m, others)) ring = clipSide(ring, l);
      if (ring.length < 3 || Math.abs(signedArea(ring)) < 6) return;
      const measureKey = pieceKey(base, members.map((p) => p.pin));
      report.pieces++;
      emit({
        outer: ring, holes: [], tags: pieceTags(f.tags), id: PIECE_BASE + f.id * 100 + n * 10, data: withLidar(f.data, pieces[measureKey]),
        facade: { key: `${base}:${root}`, record: recordOf(root) ?? null, zone: zb.z.zone, measureKey },
      }, n);
    });
  }
  return { outlines: out, report };
}

/** A piece is a building of its own: the outline's height and roof tags described the whole row. */
const pieceTags = (tags: Footprint['tags']) => Object.fromEntries(Object.entries(tags).filter(([k]) => !/^(height|min_height|building:levels|roof:)/.test(k)));

/** The outline's measured record with a piece's own lidar laid over it. */
function withLidar(data: BuildingRecord | undefined, m: PieceMeasure | undefined): BuildingRecord | undefined {
  if (!m) return data;
  return { lon: 0, lat: 0, trees: 0, colour: null, year: 0, storeys: 0, brick: 0, use: 0, cls: 0, ...data, ...m };
}

/**
 * A recorded parapet or cornice hides a flat roof: the lidar's fit of a gentle slope or a rooftop
 * unit as a gable must not raise one over a shop front (Broadway's commercial stock is flat-roofed).
 */
function behindParapet(data: BuildingRecord | undefined, r: FacadeRecord | null): BuildingRecord | undefined {
  if (!data || !r || r.top.kind === 'flat' || data.roof === RoofKind.Flat) return data;
  return { ...data, roof: RoofKind.Flat, rise: 0 };
}

/** A piece's lidar key in the parcels file: the outline and every parcel the building stands on. */
const pieceKey = (base: string, pins: string[]) => `${base}:${[...pins].sort().join('+')}`;

/**
 * The pieces to measure: every lot's share of every zone outline, and the buildings the records
 * make of them (several lots joined), each with its parcels-file key.
 */
export function piecesToMeasure(outlines: Footprint[], zone: FacadeZone, project: (lon: number, lat: number) => [number, number], hasParts: (f: Footprint) => boolean): { key: string; ring: Ring }[] {
  const pieces = new Map<string, Ring>();
  for (const cutAll of [true, false]) {
    const copies = outlines.map((f) => ({ ...f, facade: undefined }));
    for (const f of splitOutlines(copies, [zone], project, hasParts, cutAll).outlines) if (f.facade?.measureKey) pieces.set(f.facade.measureKey, f.outer);
  }
  return [...pieces].map(([key, ring]) => ({ key, ring }));
}

// ---------- the kit ----------
/** Facade.Recorded and the other kinds this kit draws (city.ts Facade; a const enum there, so repeated). */
const RECORDED = 14;
const SHOP_GLASS = 12;
const PLAIN = 5;

/** The shader's window kinds (materials.ts kind 14), in packing order. */
const WINDOW_CODE: Record<WindowKind, number> = { punched: 0, paired: 1, triple: 2, ribbon: 3, curtain: 4, none: 5 };
const MATERIAL_CODE: Record<WallMaterial, number> = { brick: 0, terracotta: 1, stucco: 2, concrete: 3, panel: 4, wood: 5, glass: 6 };
const FRAME_CODE: Record<FrameTone, number> = { wall: 0, light: 1, dark: 2 };
/** Flag in w: v counts from the sidewalk (the storefront band), so the wall takes the street's grime. */
const STREET_BAND = 512;

/**
 * Window grid of a band, packed into the facade attribute's seed (16 bits, as seed * 1000):
 * kind (3 bits), bay width 1.0 + 0.2 n m (5), glass width share 0.25 + 0.1 n (3), glass height
 * share 0.3 + 0.09 n (3), frame tone (2).
 */
function packWindows(kind: WindowKind, bay: number, width: number, height: number, frame: FrameTone): number {
  const b = THREE.MathUtils.clamp(Math.round((bay - 1) / 0.2), 0, 31);
  const w = THREE.MathUtils.clamp(Math.round((width - 0.25) / 0.1), 0, 7);
  const h = THREE.MathUtils.clamp(Math.round((height - 0.3) / 0.09), 0, 7);
  return (WINDOW_CODE[kind] + 8 * b + 256 * w + 2048 * h + 16384 * FRAME_CODE[frame]) / 1000;
}

/** The w attribute of a recorded band: floor height (dm above 2 m, 6 bits), material (3 bits), flags. */
const recordedW = (floor: number, material: WallMaterial, flags = 0) =>
  RECORDED + 16 * (THREE.MathUtils.clamp(Math.round(floor * 10) - 20, 0, 63) + 64 * MATERIAL_CODE[material] + flags);

/** Quantised bay width as the shader reads it back. */
const bayOf = (bay: number) => 1 + THREE.MathUtils.clamp(Math.round((bay - 1) / 0.2), 0, 31) * 0.2;

/** Evenly fitted window bays on a wall of length `len`, centred: the shader's bay and the u at the wall's start. */
function fitBay(len: number, bay: number) {
  const k = Math.max(1, Math.round(len / bay));
  const fitted = bayOf(len / k);
  const margin = (len - k * fitted) / 2;
  return { bay: fitted, u0: fitted * 20 - margin };
}

/** A wall in one recorded band from the street up, as a hand-built structure's piece wears it (downtown.ts `Piece.walls`). */
export interface RecordedWalls {
  material: WallMaterial;
  windows: WindowKind;
  /** Window spacing (m), glass shares of a bay's width and a floor's height, frame tone and floor-to-floor height (m), as in UpperSpec. */
  bay: number;
  width: number;
  height: number;
  frame: FrameTone;
  floor: number;
}

/**
 * One wall `len` m long in a recorded band whose floors count from the street: the u at its start
 * and the vertex seed and w. A wall narrower than most of a bay (a jog in the plan) is blank.
 */
export function recordedWall(len: number, walls: RecordedWalls): { u0: number; seed: number; w: number } {
  const fit = fitBay(len, walls.bay);
  const windows = len < walls.bay * 0.6 ? 'none' : walls.windows;
  return { u0: fit.u0, seed: packWindows(windows, fit.bay, walls.width, walls.height, walls.frame), w: recordedW(walls.floor, walls.material, STREET_BAND) };
}

/** The storefront band (glass head and band top above the sidewalk, m) and its awnings, for the storefront kit. */
export interface FacadeGround { head: number; band: number; awnings: { ax: number; az: number; dx: number; dz: number; g: number; t0: number; t1: number; awning: AwningRecord }[] | null }

const RECESS = 0.3;
const ENTRY_DEPTH = 1.3;
const ENTRY_WIDTH = 1.7;
const ENTRY_FLOOR = new THREE.Color('#8f8b84');
const DEFAULT_TRIM = '#d9d2c3';
/** Facade.Lit (city.ts): u and v carry a daylight lift and a night light, x1000. */
const LIT = 11;
type Light = [number, number];
/** An open stall bay: its depth (m), its interior, and how its back wall and ceiling are lit by day and by night. */
const OPEN_DEPTH = 3;
const OPEN_INTERIOR = '#7a6550';
const OPEN_BACK: Light = [40, 900];
const OPEN_CEILING: Light = [120, 1300];
const OPEN_CEILING_COLOUR = new THREE.Color('#d8d2c4');
/** Pendant lamps over the stalls: their spacing along the bay (m), colour and light (bright by day, brighter at night). */
const LAMP_SPACING = 2.4;
const LAMP = new THREE.Color('#ffe2a8');
const LAMP_LIGHT: Light = [600, 3500];
/**
 * A street face is a wall whose outside, at any of these distances out (plazas and wide sidewalks
 * set some walls back), is within STREET_REACH of a roadway.
 */
const STREET_PROBES = [2, 5, 8];
const STREET_REACH = 3.5;
const MIN_FACE = 2.5;
/**
 * A whole building found no street face (set back behind a plaza or a forecourt, as the Broadway
 * Edison is): its face nearest a roadway, within this reach, fronts the street instead.
 */
const SETBACK_REACH = 30;

export interface FacadeContext {
  mesh: MeshData;
  /** Outline wound for walls (negative area: outward normal (-dz, dx)). */
  outer: Ring;
  /** Courtyards: blank walls. */
  holes: Ring[];
  bottom: number;
  eaves: number;
  /** Parapet height the extruder draws on the flat roof above the eaves (0 for a pitched roof). */
  parapet: number;
  terrain: Float32Array;
  streets: StreetProbe;
  seed: number;
  /** A building:part's volume: floors at a storey height of their own (the lidar wall is the part's, not the building's). */
  part: boolean;
  /** A part standing on another (min_height): no storefront band, only the floors it spans. */
  raised: boolean;
}

/**
 * Draw a recorded building's walls and street-level parts. Returns its storefront band (for the
 * storefront kit) when it has one.
 */
export function drawFacade(r: FacadeRecord, c: FacadeContext): FacadeGround | null {
  const { mesh, outer, bottom, eaves, terrain, streets } = c;
  const trim = new THREE.Color(r.wall.trim ?? r.top.colour ?? DEFAULT_TRIM);
  const n = outer.length;
  type Edge = { ax: number; az: number; dx: number; dz: number; nx: number; nz: number; len: number; g: number; street: boolean; reach: number };
  const edges: Edge[] = [];
  for (let i = 0; i < n; i++) {
    const [ax, az] = outer[i];
    const [bx, bz] = outer[(i + 1) % n];
    const len = Math.hypot(bx - ax, bz - az);
    if (len < 0.01) continue;
    const dx = (bx - ax) / len;
    const dz = (bz - az) / len;
    const nx = -dz;
    const nz = dx;
    const mx = (ax + bx) / 2;
    const mz = (az + bz) / 2;
    const reach = len >= MIN_FACE ? Math.min(...STREET_PROBES.map((k) => streets.clearance(mx + nx * k, mz + nz * k, -1))) : Infinity;
    edges.push({ ax, az, dx, dz, nx, nz, len, g: Math.min(sampleGrid(terrain, ax, az), sampleGrid(terrain, bx, bz)), street: reach < STREET_REACH, reach });
  }
  if (!c.part && !edges.some((e) => e.street)) {
    const nearest = edges.reduce<Edge | null>((best, e) => (!best || e.reach < best.reach ? e : best), null);
    if (nearest && nearest.reach < SETBACK_REACH) nearest.street = true;
  }
  const fronts = edges.filter((e) => e.street);
  const primary = fronts.reduce<Edge | null>((best, e) => (!best || e.len > best.len ? e : best), null);
  const bands = [r.upper].flat();
  const top = r.top;
  const parapetBand = 0.5;

  // A quad on the wall plane (pushed `out` along the normal), u along the wall from `u0`, v from `v0`.
  const quad = (e: Edge, t0: number, t1: number, y0: number, y1: number, out: number, colour: THREE.Color, w: number, u0 = 0, v0 = 0, seed = c.seed) => {
    const p = (t: number, y: number, u: number, v: number) => mesh.vert(e.ax + e.dx * t + e.nx * out, y, e.az + e.dz * t + e.nz * out, colour, u, v, seed, w);
    mesh.quad(p(t0, y0, u0, y0 - v0), p(t1, y0, u0 + t1 - t0, y0 - v0), p(t1, y1, u0 + t1 - t0, y1 - v0), p(t0, y1, u0, y1 - v0));
  };
  // A quad across the wall: from depth o0 to o1 (negative: into the building) at t, or a horizontal one
  // at y; `light` draws it lit as a room ([daylight lift, night light] x1000, Facade.Lit).
  const side = (e: Edge, t: number, y0: number, y1: number, o0: number, o1: number, colour: THREE.Color, light?: Light) => {
    const p = (o: number, y: number) => mesh.vert(e.ax + e.dx * t + e.nx * o, y, e.az + e.dz * t + e.nz * o, colour, light?.[0] ?? 0, light?.[1] ?? 0, 0, light ? LIT : PLAIN + 16);
    mesh.quad(p(o0, y0), p(o1, y0), p(o1, y1), p(o0, y1));
  };
  const flat = (e: Edge, t0: number, t1: number, y: number, o0: number, o1: number, colour: THREE.Color, light?: Light) => {
    const p = (t: number, o: number) => mesh.vert(e.ax + e.dx * t + e.nx * o, y, e.az + e.dz * t + e.nz * o, colour, light?.[0] ?? 0, light?.[1] ?? 0, 0, light ? LIT : PLAIN + 16);
    mesh.quad(p(t0, o0), p(t1, o0), p(t1, o1), p(t0, o1));
  };
  // A plane parallel to the wall, `out` from it, lit as a room.
  const litPlane = (e: Edge, t0: number, t1: number, y0: number, y1: number, out: number, colour: THREE.Color, light: Light) => {
    const p = (t: number, y: number) => mesh.vert(e.ax + e.dx * t + e.nx * out, y, e.az + e.dz * t + e.nz * out, colour, light[0], light[1], 0, LIT);
    mesh.quad(p(t0, y0), p(t1, y0), p(t1, y1), p(t0, y1));
  };
  // How far the building runs in from the wall at t: to the nearest wall across it.
  const inward = (e: Edge, t: number) => {
    const px = e.ax + e.dx * t - e.nx * 0.05;
    const pz = e.az + e.dz * t - e.nz * 0.05;
    let best = Infinity;
    for (let i = 0; i < n; i++) {
      const [ax, az] = outer[i];
      const [bx, bz] = outer[(i + 1) % n];
      const sx = bx - ax;
      const sz = bz - az;
      const den = -e.nx * sz + e.nz * sx;
      if (Math.abs(den) < 1e-9) continue;
      const s = ((ax - px) * sz - (az - pz) * sx) / den;
      const q = ((ax - px) * -e.nz + (az - pz) * e.nx) / den;
      if (s > 0 && q >= 0 && q <= 1) best = Math.min(best, s);
    }
    return best + 0.05;
  };
  // A box standing out of the wall: t0..t1 along it, y0..y1, out o0..o1; front face in its own kind,
  // or every face lit (`light`).
  const box = (e: Edge, t0: number, t1: number, y0: number, y1: number, o0: number, o1: number, colour: THREE.Color, front?: { w: number; seed: number; v0: number }, light?: Light) => {
    if (light) litPlane(e, t0, t1, y0, y1, o1, colour, light);
    else if (front) quad(e, t0, t1, y0, y1, o1, colour, front.w, 0, front.v0, front.seed);
    else quad(e, t0, t1, y0, y1, o1, colour, PLAIN + 16, 0, 0, 0);
    flat(e, t0, t1, y1, o0, o1, colour.clone().multiplyScalar(1.05), light);
    flat(e, t0, t1, y0, o1, o0, colour.clone().multiplyScalar(light ? 1 : 0.7), light);
    side(e, t0, y0, y1, o1, o0, colour.clone().multiplyScalar(0.85), light);
    side(e, t1, y0, y1, o0, o1, colour.clone().multiplyScalar(0.85), light);
  };

  const groundH = Math.min(r.ground.height, Math.max(2.4, eaves - Math.max(...edges.map((e) => e.g)) - 0.6));
  const head = Math.min(r.ground.head, groundH - 0.2);
  const storefront = r.ground.bays > 0;
  const ownBand = storefront && !c.raised;
  const bayW = storefront && primary ? primary.len / r.ground.bays : 0;
  const awnings: FacadeGround['awnings'] = r.ground.awnings ? [] : null;

  for (const e of edges) {
    const wallTop = eaves - e.g;
    // The window grid, by band: floors from the top of the storefront band (or the sidewalk).
    const firstFloor = storefront ? groundH : 0;
    const upperFloors = Math.max(0, r.storeys - (storefront ? 1 : 0));
    const room = wallTop - firstFloor - parapetBand;
    const sharedFloor = c.part ? 3.2 : upperFloors ? THREE.MathUtils.clamp(room / upperFloors, 2.6, 5.5) : 3.4;
    const front = e.street && (e === primary || r.ground.wrap || !storefront);
    let y = e.g + firstFloor;
    let floorsLeft = upperFloors;
    const bandList: { y0: number; y1: number; spec: UpperSpec; floor: number }[] = [];
    bands.forEach((b, i) => {
      if (floorsLeft <= 0) return;
      const count = i === bands.length - 1 ? floorsLeft : Math.min(floorsLeft, b.count ?? floorsLeft);
      const floor = b.floor ?? sharedFloor;
      const y1 = Math.min(eaves, y + count * floor);
      if (y1 > y + 0.5) bandList.push({ y0: y, y1, spec: b, floor });
      y = y1;
      floorsLeft -= count;
    });
    // Party and back walls are plain below the upper floors and carry their windows above, as
    // unrecorded buildings' walls do; street walls get the storefront band, belt course and top.
    const blank = (y0: number, y1: number, w: WallSpec, street = false) => {
      if (y1 <= y0 + 0.05) return;
      quad(e, 0, e.len, y0, y1, 0, new THREE.Color(w.colour), recordedW(3, w.material, street ? STREET_BAND : 0), 0, street ? e.g : y0, packWindows('none', 3, 0.5, 0.5, 'wall'));
    };
    const drawBands = () => {
      for (const b of bandList) {
        const w = b.spec.wall ?? r.wall;
        const fit = fitBay(e.len, b.spec.bay);
        const base = Math.max(storefront ? b.y0 : bottom, b.y0, c.raised ? bottom : -Infinity);
        if (b.y1 <= base + 0.05) continue;
        quad(e, 0, e.len, base, b.y1, 0, new THREE.Color(w.colour), recordedW(b.floor, w.material, storefront ? 0 : STREET_BAND), fit.u0, storefront ? b.y0 : e.g,
          packWindows(b.spec.windows, fit.bay, b.spec.width, b.spec.height, b.spec.frame ?? 'wall'));
      }
      const topOfBands = bandList.length ? bandList[bandList.length - 1].y1 : e.g + (storefront ? groundH : 0);
      blank(Math.max(topOfBands, bottom), eaves, bands[bands.length - 1].wall ?? r.wall);
    };
    if (!e.street) {
      if (storefront) blank(bottom, e.g + groundH, r.wall);
      else if (bottom < e.g) blank(bottom, e.g, r.wall);
      drawBands();
      continue;
    }
    // Storefront band.
    if (ownBand && front) drawStorefrontBand(e, groundH, head);
    else if (ownBand) {
      // A side street face of a corner shop: the band's wall with the upper floors' windows in it.
      const b = bands[0];
      const fit = fitBay(e.len, b.bay);
      quad(e, 0, e.len, bottom, e.g + groundH, 0, new THREE.Color((b.wall ?? r.wall).colour), recordedW(groundH, (b.wall ?? r.wall).material, STREET_BAND), fit.u0, e.g,
        packWindows(b.windows === 'curtain' ? 'curtain' : 'punched', fit.bay, b.width, Math.min(0.55, b.height), b.frame ?? 'wall'));
    } else if (bottom < e.g) blank(bottom, e.g, r.wall, true);
    drawBands();
    // Belt course under the upper floors, and the cornice at the top.
    mesh.visualOnly(() => {
      if (ownBand && upperFloors > 0 && e.g + groundH < eaves - 0.5) box(e, -0.05, e.len + 0.05, e.g + groundH - 0.18, e.g + groundH + 0.1, 0, 0.12, trim);
      if (top.kind === 'cornice') {
        const h = top.height ?? 0.7;
        const d = top.depth ?? 0.45;
        const y1 = eaves + c.parapet + 0.05;
        box(e, -d, e.len + d, y1 - h, y1, 0, d, new THREE.Color(top.colour ?? r.wall.trim ?? DEFAULT_TRIM));
        box(e, -0.1, e.len + 0.1, y1 - h - 0.35, y1 - h, 0, d * 0.35, new THREE.Color(top.colour ?? r.wall.trim ?? DEFAULT_TRIM).multiplyScalar(0.92));
      } else if (top.kind === 'parapet' && c.parapet > 0) {
        box(e, -0.08, e.len + 0.08, eaves + c.parapet - 0.12, eaves + c.parapet + 0.08, 0, 0.1, new THREE.Color(top.colour ?? r.wall.trim ?? DEFAULT_TRIM));
      }
      if (e === primary && !c.raised) for (const d of r.details ?? []) drawDetail(e, d, bandList);
    });
  }
  // Courtyard walls: blank, in the wall's material.
  const blankSeed = packWindows('none', 3, 0.5, 0.5, 'wall');
  for (const ring of c.holes) {
    for (let i = 0; i < ring.length; i++) {
      const [ax, az] = ring[i];
      const [bx, bz] = ring[(i + 1) % ring.length];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.01) continue;
      const e = { ax, az, dx: (bx - ax) / len, dz: (bz - az) / len, nx: 0, nz: 0, len, g: bottom, street: false, reach: Infinity };
      quad(e, 0, len, bottom, eaves, 0, new THREE.Color(r.wall.colour), recordedW(3, r.wall.material), 0, bottom, blankSeed);
    }
  }
  return ownBand && primary ? { head, band: groundH, awnings } : null;

  function drawStorefrontBand(e: Edge, groundH: number, head: number) {
    const g = e.g;
    const bays = Math.max(1, Math.round(e.len / bayW));
    const open = Math.min(bayW * r.ground.glass, e.len / bays - 0.3);
    const pier = (e.len - bays * open) / (bays + 1);
    const w = r.wall;
    const wallW = recordedW(groundH, w.material, STREET_BAND);
    const none = packWindows('none', 3, 0.5, 0.5, 'wall');
    const colour = new THREE.Color(w.colour);
    const frame = new THREE.Color(r.ground.frame);
    const reveal = colour.clone().multiplyScalar(0.78);
    const bh = r.ground.bulkhead?.height ?? 0;
    const bulk = new THREE.Color(r.ground.bulkhead?.colour ?? r.ground.frame);
    // Bay index as the record counts it: left to right seen from the street on the primary face.
    const recorded = (k: number) => (e === primary ? k : -1);
    // An open stall bay: no glass, the bay open to its back wall `depth` in, under a lit ceiling with
    // pendant lamps, a counter along the back when recorded. The piers stand in front as columns.
    const openStall = (k: number, t0: number, t1: number) => {
      const stall = r.ground.open === true || !!r.ground.open?.includes(recorded(k));
      if (!stall) return false;
      const depth = Math.min(r.ground.depth ?? OPEN_DEPTH, ...[t0 + 0.1, (t0 + t1) / 2, t1 - 0.1].map((t) => inward(e, t) - 0.25));
      if (depth < 0.6) return false;
      const top = g + head;
      litPlane(e, t0, t1, bottom, top, -depth, new THREE.Color(r.ground.interior ?? OPEN_INTERIOR), OPEN_BACK);
      side(e, t0, bottom, top, 0, -depth, reveal);
      side(e, t1, bottom, top, -depth, 0, reveal);
      mesh.visualOnly(() => {
        flat(e, t0, t1, top, -depth, 0, OPEN_CEILING_COLOUR, OPEN_CEILING);
        flat(e, t0, t1, g + 0.03, 0, -depth, ENTRY_FLOOR);
        const lamps = Math.max(1, Math.round((t1 - t0) / LAMP_SPACING));
        for (let i = 0; i < lamps; i++) {
          const t = t0 + ((i + 0.5) * (t1 - t0)) / lamps;
          box(e, t - 0.14, t + 0.14, top - 0.55, top - 0.3, -depth * 0.55 - 0.14, -depth * 0.55 + 0.14, LAMP, undefined, LAMP_LIGHT);
        }
        if (r.ground.counter && depth > 1.6) box(e, t0 + 0.1, t1 - 0.1, bottom, g + 0.95, -depth, -depth + 0.8, new THREE.Color(r.ground.counter));
      });
      return true;
    };
    // Fascia (sign band) over the whole face, and the piers between the openings.
    quad(e, 0, e.len, g + head, g + groundH, 0, colour, wallW, 0, g, none);
    for (let k = 0; k <= bays; k++) {
      const t0 = k * (open + pier);
      quad(e, t0, t0 + pier, bottom, g + head, 0, colour, wallW, t0, g, none);
    }
    for (let k = 0; k < bays; k++) {
      const t0 = pier + k * (open + pier);
      const t1 = t0 + open;
      if (r.ground.solid?.includes(recorded(k))) {
        quad(e, t0, t1, bottom, g + head, 0, colour, wallW, t0, g, none);
        continue;
      }
      if (openStall(k, t0, t1)) continue;
      const entry = r.ground.entries?.includes(recorded(k)) && open > ENTRY_WIDTH + 1;
      // Glass set back in its opening, a bulkhead under it; the reveals and soffit are drawn only.
      const glass = (a: number, b: number, depth: number, door: number | null) => {
        const glassW = b - a;
        const H = head - bh;
        // ShopGlass seed: door centre (dm) * 64 + glass height (dm); a door past the panel's end draws none.
        const doorU = door === null ? glassW + 3 : door;
        const seed = (Math.min(1023, Math.round(doorU * 10)) * 64 + Math.min(63, Math.round(H * 10))) / 1000;
        quad(e, a, b, g + bh, g + head, -depth, frame, SHOP_GLASS + 16 * Math.min(4095, Math.round(glassW * 10)), 0, g + bh, seed);
        if (bh > 0) quad(e, a, b, bottom, g + bh, -depth + 0.02, bulk, PLAIN + 16, 0, 0, 0);
      };
      if (entry) {
        const mid = (t0 + t1) / 2;
        const d0 = mid - ENTRY_WIDTH / 2;
        const d1 = mid + ENTRY_WIDTH / 2;
        glass(t0, d0, RECESS, null);
        glass(d1, t1, RECESS, null);
        // The door at the back of its recess: a full-height panel with no bulkhead.
        const H = head;
        const seed = (Math.round((ENTRY_WIDTH / 2) * 10) * 64 + Math.min(63, Math.round(H * 10))) / 1000;
        quad(e, d0, d1, g, g + head, -ENTRY_DEPTH, frame, SHOP_GLASS + 16 * Math.round(ENTRY_WIDTH * 10), 0, g, seed);
        mesh.visualOnly(() => {
          // The recess's angled display windows read as glass returns; its floor is tile.
          side(e, d0, g, g + head, -RECESS, -ENTRY_DEPTH, frame.clone().lerp(new THREE.Color('#33404a'), 0.6));
          side(e, d1, g, g + head, -ENTRY_DEPTH, -RECESS, frame.clone().lerp(new THREE.Color('#33404a'), 0.6));
          flat(e, d0, d1, g + head, -ENTRY_DEPTH, -RECESS, reveal);
          flat(e, d0, d1, g + 0.03, -RECESS, -ENTRY_DEPTH, ENTRY_FLOOR);
        });
      } else {
        glass(t0, t1, RECESS, null);
      }
      mesh.visualOnly(() => {
        side(e, t0, bottom, g + head, 0, -RECESS, reveal);
        side(e, t1, bottom, g + head, -RECESS, 0, reveal);
        flat(e, t0, t1, g + head, -RECESS, 0, reveal);
      });
    }
    // Awnings by bay, for the storefront kit to draw.
    if (awnings && e === primary) {
      for (const a of r.ground.awnings ?? []) {
        const ks = a.bays.filter((k) => k >= 0 && k < bays);
        if (!ks.length) continue;
        const t0 = pier + Math.min(...ks) * (open + pier) - pier * 0.4;
        const t1 = pier + Math.max(...ks) * (open + pier) + open + pier * 0.4;
        awnings.push({ ax: e.ax, az: e.az, dx: e.dx, dz: e.dz, g, t0, t1, awning: a });
      }
    }
  }

  function drawDetail(e: Edge, d: DetailSpec, bandList: { y0: number; y1: number; spec: UpperSpec; floor: number }[]) {
    if (!bandList.length) return;
    const floorY = (k: number) => {
      // Floor k (1 = ground): the ground floor ends at the storefront band; upper floors stack in their bands.
      if (k <= 1) return e.g;
      let left = k - 2;
      for (const b of bandList) {
        const n = Math.round((b.y1 - b.y0) / b.floor);
        if (left < n) return b.y0 + left * b.floor;
        left -= n;
      }
      return bandList[bandList.length - 1].y1;
    };
    const y0 = floorY(d.floors[0]) + 0.3;
    const y1 = Math.min(eaves - 0.2, floorY(d.floors[1] + 1) - 0.1);
    if (y1 <= y0 + 1) return;
    const spec = bandList[0].spec;
    const w = spec.wall ?? r.wall;
    const colour = new THREE.Color(w.colour);
    for (const at of d.at) {
      const t = at * e.len;
      const t0 = Math.max(0.1, t - d.width / 2);
      const t1 = Math.min(e.len - 0.1, t + d.width / 2);
      if (d.kind === 'bay_windows') {
        box(e, t0, t1, y0, y1, 0, d.depth, colour, {
          w: recordedW(bandList[0].floor, w.material), v0: floorY(2),
          seed: packWindows(d.windows ?? 'ribbon', bayOf(Math.min(7.2, t1 - t0)), 0.85, spec.height, spec.frame ?? 'wall'),
        });
      } else {
        // Balconies: a slab and a dark rail per floor.
        for (let k = d.floors[0]; k <= d.floors[1]; k++) {
          const fy = floorY(k);
          box(e, t0, t1, fy - 0.15, fy, 0, d.depth, colour.clone().multiplyScalar(0.9));
          box(e, t0, t1, fy, fy + 1.0, d.depth - 0.05, d.depth, new THREE.Color('#2a2c2e'));
        }
      }
    }
  }
}
