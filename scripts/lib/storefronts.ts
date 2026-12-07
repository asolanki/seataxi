/**
 * Storefronts: every named business on a commercial corridor gets its own frontage on its own
 * building, and, where scripts/data/storefronts.json has a look record for it, its real sign,
 * awning, shopfront and neon. Everything here runs at map build; the runtime only draws the
 * building layer's new facade kinds (src/materials.ts) and samples the lettering atlas.
 *
 * Frontage matching: a business (OSM node or way, with addr:street) is hosted by the smallest
 * building outline containing it (or the nearest within NEAR_HOST m: shop nodes are often drawn
 * on the sidewalk at the door). Its frontage is the host's wall run facing its addr:street: the
 * consecutive, near-collinear walls whose outward normal points at that street's centreline
 * within FACING_REACH m and with no other building in front. The ground-floor tenants of one run
 * split it at the midpoints between their doors, in address order; basement and upstairs tenants
 * (OSM level, or an addr:unit in the hundreds) share their neighbour's frontage with a small sign.
 */
import { pointInRing, ringBounds, signedArea, type OsmData, type Ring, type Tags } from './mapdata.ts';

// ---------- the zones ----------
/** A lon/lat box of a commercial zone (scripts/data/storefronts/<zone>.json `boxes`). */
export interface ZoneBox { south: number; west: number; north: number; east: number }
/** A named address range on one street, both sides, that the match report breaks out. */
export interface ZoneBlock { name: string; street: string; from: number; to: number }

const AMENITIES = new RegExp(
  '^(restaurant|bar|cafe|fast_food|nightclub|pub|ice_cream|biergarten|bank|pharmacy|theatre|cinema|public_bath|dentist|clinic|doctors|' +
    'veterinary|bureau_de_change|events_venue|music_venue|arts_centre|car_rental|post_office|money_transfer|community_centre|library|' +
    'fuel|food_court|marketplace|stripclub|hookah_lounge|childcare|coworking_space|studio)$',
);
const LEISURE = /^(fitness_centre|sports_centre|escape_game|amusement_arcade|adult_gaming_centre|dance|sauna|tanning_salon)$/;

/** A named place of business: a shop, a bar, a restaurant, a service. */
export const isBusiness = (t: Tags) =>
  !!t.name && ((!!t.shop && t.shop !== 'vacant' && t.shop !== 'no') || AMENITIES.test(t.amenity ?? '') || !!t.craft || !!t.office ||
    LEISURE.test(t.leisure ?? '') || /^(hotel|gallery|museum|hostel)$/.test(t.tourism ?? ''));

export interface Business {
  /** `n<id>` or `w<id>`: the look record's key in its zone file. */
  key: string;
  name: string;
  /** amenity / shop / craft value. */
  kind: string;
  x: number;
  z: number;
  street: string;
  number: number;
  /** Below (-1), at (0) or above (1) the sidewalk. */
  level: number;
  /** OSM `check_date`, or '' when the element was never re-surveyed. */
  checked: string;
  /** The zone whose box holds it. */
  zone: string;
}

/** Normalised street name: "E Pike St" and "East Pike Street" compare equal. */
export const streetKey = (name: string) =>
  name.toLowerCase().replace(/\./g, '')
    .replace(/\b(e|east)\b/g, 'e').replace(/\b(w|west)\b/g, 'w').replace(/\b(n|north)\b/g, 'n').replace(/\b(s|south)\b/g, 's')
    .replace(/\b(street|st)\b/g, 'st').replace(/\b(avenue|ave)\b/g, 'ave').replace(/\b(boulevard|blvd)\b/g, 'blvd')
    .replace(/\s+/g, ' ').trim();

function levelOf(t: Tags): number {
  const level = parseFloat(t.level ?? '');
  if (Number.isFinite(level) && level !== 0) return Math.sign(level);
  // Suites in the hundreds ("221") are upstairs offices; letters and single digits are shop bays.
  const unit = parseInt(t['addr:unit'] ?? '', 10);
  return Number.isFinite(unit) && unit >= 200 ? 1 : 0;
}

/** Every named business inside a zone's boxes, tagged with its zone. */
export function collectBusinesses(osm: OsmData, zones: { zone: string; boxes: ZoneBox[] }[]): Business[] {
  const out: Business[] = [];
  const push = (key: string, t: Tags, x: number, z: number, lon: number, lat: number) => {
    const zone = zones.find((zn) => zn.boxes.some((c) => lat >= c.south && lat <= c.north && lon >= c.west && lon <= c.east));
    if (!zone || !isBusiness(t)) return;
    out.push({
      key, name: t.name, kind: t.amenity ?? t.shop ?? t.craft ?? t.office ?? t.leisure ?? t.tourism ?? '', x, z,
      street: t['addr:street'] ?? '', number: parseInt(t['addr:housenumber'] ?? '', 10) || 0, level: levelOf(t),
      checked: t.check_date ?? '', zone: zone.zone,
    });
  };
  for (const [id, t] of osm.nodeTags) {
    const p = osm.nodes.get(id);
    const ll = osm.nodeLatLon.get(id);
    if (p && ll) push(`n${id}`, t, p[0], p[1], ll[0], ll[1]);
  }
  for (const w of osm.ways) {
    if (!w.tags.name) continue;
    const pts = w.nodes.map((id) => osm.nodeLatLon.get(id)).filter((p): p is [number, number] => !!p);
    const xz = w.nodes.map((id) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p);
    if (!pts.length) continue;
    const mean = (a: [number, number][], k: 0 | 1) => a.reduce((s, p) => s + p[k], 0) / a.length;
    push(`w${w.id}`, w.tags, mean(xz, 0), mean(xz, 1), mean(pts, 0), mean(pts, 1));
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : 1));
}

// ---------- frontage matching ----------
export interface HostOutline { id: number; outer: Ring; tags?: Tags }
export interface NamedStreet { name: string; pts: [number, number][] }

/**
 * A wall run: consecutive walls of one outline facing one street, straightened. Bay-window jogs
 * (walls under MIN_WALL) are bridged, so the run is the street face as a passer-by sees it: a line
 * from (ax, az) along (dx, dz) for `length` m, set on the run's outermost point; its outward
 * normal is (-dz, dx).
 */
export interface WallRun {
  host: number;
  street: string;
  ax: number;
  az: number;
  dx: number;
  dz: number;
  length: number;
}

export interface Frontage {
  business: Business;
  run: WallRun;
  /** Metres along the run: the tenant's share of it. */
  t0: number;
  t1: number;
  /** Metres along the run of the business's own door (its OSM point projected). */
  door: number;
  /** A basement or upstairs tenant: a small sign beside the door, no shopfront of its own. */
  secondary: boolean;
}

export interface Unmatched { business: Business; reason: string }

const NEAR_HOST = 6;
/** A business with no building within NEAR_HOST m takes the building that carries its own address, this near. */
const ADDRESS_REACH = 40;
const FACING_REACH = 26;
/** A wall faces a street when the street lies within this of its outward normal (cos, ~32°)... */
const FACING_COS = 0.85;
/** ...or, when none of the host's walls does, within this (~49°): a grid-aligned block on a diagonal street (Olive Way, Madison). */
const DIAGONAL_COS = 0.65;
const MIN_WALL = 1.5;
/** Walls meeting the run's first wall at less than this turn continue the run. */
const RUN_TURN = Math.cos((12 * Math.PI) / 180);
/** One tenant's share never exceeds this, centred on its door, unless its record gives the real width: OSM lists only some of a long block's shops. */
const MAX_SHARE = 16;
/** Neighbouring ground-floor doors on one run sit at least this far apart (a narrow shop's width), room permitting. */
const MIN_DOOR_GAP = 3.5;

/**
 * What a look record says about matching: a duplicate OSM point, a basement bar, a known frontage
 * width, or the building whose street wall the business really fronts (OSM way id; its point sits in
 * the building behind, as the Main Arcade's tenants sit behind the low arcade along Pike Place).
 */
export interface FrontageOverride { skip?: string; secondary?: boolean; width?: number; host?: number }

class Grid<T> {
  private readonly cells = new Map<string, T[]>();
  constructor(private readonly size: number) {}
  add(minX: number, minZ: number, maxX: number, maxZ: number, item: T) {
    for (let cz = Math.floor(minZ / this.size); cz <= Math.floor(maxZ / this.size); cz++) {
      for (let cx = Math.floor(minX / this.size); cx <= Math.floor(maxX / this.size); cx++) {
        const key = `${cx},${cz}`;
        const list = this.cells.get(key);
        if (list) list.push(item);
        else this.cells.set(key, [item]);
      }
    }
  }
  near(x: number, z: number, r: number): Set<T> {
    const out = new Set<T>();
    for (let cz = Math.floor((z - r) / this.size); cz <= Math.floor((z + r) / this.size); cz++) {
      for (let cx = Math.floor((x - r) / this.size); cx <= Math.floor((x + r) / this.size); cx++) {
        for (const item of this.cells.get(`${cx},${cz}`) ?? []) out.add(item);
      }
    }
    return out;
  }
}

function nearestOnPolyline(pts: [number, number][], x: number, z: number): { d: number; qx: number; qz: number } {
  let best = { d: Infinity, qx: 0, qz: 0 };
  for (let i = 0; i + 1 < pts.length; i++) {
    const [ax, az] = pts[i];
    const [bx, bz] = pts[i + 1];
    const dx = bx - ax;
    const dz = bz - az;
    const l2 = dx * dx + dz * dz || 1;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2));
    const qx = ax + dx * t;
    const qz = az + dz * t;
    const d = Math.hypot(qx - x, qz - z);
    if (d < best.d) best = { d, qx, qz };
  }
  return best;
}

/**
 * The buildings a business may front: every outline, and every building:part that is also tagged
 * a building and stands in no outline (King County's blocks tagged `building=retail` +
 * `building:part=yes`, like the Harvard Market under the Broadway QFC): those are drawn as
 * buildings of their own.
 */
export function frontageHosts(outlines: HostOutline[], parts: HostOutline[]): HostOutline[] {
  const grid = new Grid<HostOutline & { minX: number; minZ: number; maxX: number; maxZ: number }>(60);
  for (const o of outlines) {
    const b = ringBounds(o.outer);
    grid.add(b.minX, b.minZ, b.maxX, b.maxZ, { ...o, ...b });
  }
  const standalone = parts.filter((p) => {
    if (!p.tags?.building || p.tags.building === 'no') return false;
    const n = p.outer.length;
    const cx = p.outer.reduce((s, q) => s + q[0], 0) / n;
    const cz = p.outer.reduce((s, q) => s + q[1], 0) / n;
    for (const o of grid.near(cx, cz, 0)) {
      if (cx >= o.minX && cx <= o.maxX && cz >= o.minZ && cz <= o.maxZ && pointInRing(cx, cz, o.outer)) return false;
    }
    return true;
  });
  return [...outlines, ...standalone];
}

/**
 * Whether a point stands inside any outline or building:part (canopies and parts over the sidewalk
 * included): a projecting sign needs open air beside its faces.
 */
export function builtUp(outlines: HostOutline[]): (x: number, z: number) => boolean {
  const grid = new Grid<{ outer: Ring; minX: number; minZ: number; maxX: number; maxZ: number }>(40);
  for (const o of outlines) {
    const b = ringBounds(o.outer);
    grid.add(b.minX, b.minZ, b.maxX, b.maxZ, { outer: o.outer, ...b });
  }
  return (x, z) => {
    for (const o of grid.near(x, z, 0)) if (x >= o.minX && x <= o.maxX && z >= o.minZ && z <= o.maxZ && pointInRing(x, z, o.outer)) return true;
    return false;
  };
}

/**
 * Named street centrelines from OSM (any highway with a name, pedestrian streets like Post Alley too),
 * and named promenades: a footway with a name of its own that is not a sidewalk or crossing (the
 * Waterfront Trail along the Alaskan Way piers), so a building that fronts only the promenade still
 * finds its street face. Paths, cycleways and steps stay out.
 */
export function namedStreets(osm: OsmData): NamedStreet[] {
  const out: NamedStreet[] = [];
  for (const w of osm.ways) {
    const hw = w.tags.highway;
    if (!hw || !w.tags.name || /^(path|cycleway|steps|corridor|platform|bridleway|construction|proposed)$/.test(hw)) continue;
    if (hw === 'footway' && /^(sidewalk|crossing|traffic_island|access_aisle)$/.test(w.tags.footway ?? '')) continue;
    const pts = w.nodes.map((id) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p);
    if (pts.length > 1) out.push({ name: w.tags.name, pts });
  }
  return out;
}

/**
 * The named streets as the map build records them for world:check (public/map/named-streets.bin),
 * which tests storefront lettering against the streets the matcher fronted: the street count and
 * each street's point count (Uint32), then every point's x, z (Float32). Names are left out.
 */
export function packNamedStreets(streets: NamedStreet[]): Uint8Array {
  const points = streets.reduce((n, s) => n + s.pts.length, 0);
  const counts = new Uint32Array(1 + streets.length + points * 2);
  const coords = new Float32Array(counts.buffer, (1 + streets.length) * 4);
  counts[0] = streets.length;
  let o = 0;
  streets.forEach((s, i) => {
    counts[1 + i] = s.pts.length;
    for (const [x, z] of s.pts) { coords[o++] = x; coords[o++] = z; }
  });
  return new Uint8Array(counts.buffer);
}

/** packNamedStreets' streets back, each as its x, z pairs. */
export function unpackNamedStreets(buffer: ArrayBuffer): Float64Array[] {
  const n = new Uint32Array(buffer, 0, 1)[0];
  const counts = new Uint32Array(buffer, 4, n);
  const coords = new Float32Array(buffer, (1 + n) * 4);
  const out: Float64Array[] = [];
  let o = 0;
  for (const c of counts) {
    out.push(Float64Array.from(coords.subarray(o, o + c * 2)));
    o += c * 2;
  }
  return out;
}

export function matchFrontages(
  businesses: Business[],
  outlines: HostOutline[],
  streets: NamedStreet[],
  overrides: Record<string, FrontageOverride> = {},
): { frontages: Frontage[]; unmatched: Unmatched[]; skipped: Unmatched[] } {
  const hosts = new Grid<HostOutline & { area: number; roof: boolean; minX: number; minZ: number; maxX: number; maxZ: number }>(40);
  const byId = new Map<number, HostOutline & { area: number; roof: boolean }>();
  for (const f of outlines) {
    const b = ringBounds(f.outer);
    // Canopies (`building=roof`/`carport`: the Market's sidewalk roofs, gas-station canopies) host a
    // business only when no building holds its point, and never hide the wall behind them from the street.
    const roof = f.tags?.building === 'roof' || f.tags?.building === 'carport';
    const h = { ...f, area: Math.abs(signedArea(f.outer)), roof, ...b };
    hosts.add(b.minX, b.minZ, b.maxX, b.maxZ, h);
    byId.set(f.id, h);
  }
  const streetGrid = new Grid<NamedStreet>(60);
  for (const s of streets) {
    const xs = s.pts.map((p) => p[0]);
    const zs = s.pts.map((p) => p[1]);
    streetGrid.add(Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs), s);
  }
  const insideOther = (x: number, z: number, self: number) => {
    for (const h of hosts.near(x, z, 1)) {
      if (h.id !== self && !h.roof && x >= h.minX && x <= h.maxX && z >= h.minZ && z <= h.maxZ && pointInRing(x, z, h.outer)) return true;
    }
    return false;
  };
  const runsOf = new Map<string, WallRun[]>();
  /** The host's wall runs facing `street` (key) within `minCos` of square, nearest first. */
  const facingRuns = (host: HostOutline, street: string, minCos = FACING_COS): WallRun[] => {
    const cacheKey = `${host.id}|${street}|${minCos}`;
    const cached = runsOf.get(cacheKey);
    if (cached) return cached;
    const ring = signedArea(host.outer) < 0 ? host.outer : host.outer.slice().reverse();
    const n = ring.length;
    const b = ringBounds(ring);
    const candidates = [...streetGrid.near((b.minX + b.maxX) / 2, (b.minZ + b.maxZ) / 2, FACING_REACH + Math.max(b.maxX - b.minX, b.maxZ - b.minZ) / 2)]
      .filter((s) => streetKey(s.name) === street);
    const faces = ring.map((a, i) => {
      const [bx, bz] = ring[(i + 1) % n];
      const len = Math.hypot(bx - a[0], bz - a[1]);
      if (len < MIN_WALL || !candidates.length) return null;
      const dx = (bx - a[0]) / len;
      const dz = (bz - a[1]) / len;
      const nx = -dz;
      const nz = dx;
      // Sample the wall: most of it must look straight at the street with nothing built between.
      let ok = 0;
      let dist = 0;
      const k = Math.max(2, Math.ceil(len / 2));
      for (let j = 0; j < k; j++) {
        const t = (j + 0.5) / k;
        const px = a[0] + (bx - a[0]) * t + nx * 0.3;
        const pz = a[1] + (bz - a[1]) * t + nz * 0.3;
        let near = { d: Infinity, qx: 0, qz: 0 };
        for (const s of candidates) {
          const q = nearestOnPolyline(s.pts, px, pz);
          if (q.d < near.d) near = q;
        }
        if (near.d > FACING_REACH) continue;
        const cos = ((near.qx - px) * nx + (near.qz - pz) * nz) / (near.d || 1);
        if (cos < minCos) continue;
        if (insideOther(px + nx * 1.2, pz + nz * 1.2, host.id)) continue;
        ok++;
        dist += near.d;
      }
      return ok * 2 > k ? { i, dx, dz, len, dist: dist / ok } : null;
    });
    // Chain facing walls into runs, starting after a non-facing wall. Short jogs bridge; a turn
    // past RUN_TURN from the run's first wall starts a new run.
    type Face = NonNullable<(typeof faces)[number]>;
    const runs: (WallRun & { dist: number })[] = [];
    const flush = (cur: (Face | number)[]) => {
      while (cur.length && typeof cur[cur.length - 1] === 'number') cur.pop();
      const walls = cur.filter((f): f is Face => typeof f !== 'number');
      if (!walls.length) return;
      let dx = 0;
      let dz = 0;
      for (const f of walls) { dx += f.dx * f.len; dz += f.dz * f.len; }
      const l = Math.hypot(dx, dz);
      dx /= l;
      dz /= l;
      const first = typeof cur[0] === 'number' ? cur[0] : cur[0].i;
      const last = typeof cur[cur.length - 1] === 'number' ? (cur[cur.length - 1] as number) : (cur[cur.length - 1] as Face).i;
      const [ox, oz] = ring[first];
      let s0 = Infinity, s1 = -Infinity, out = -Infinity;
      for (let j = first; ; j = (j + 1) % n) {
        const [px, pz] = ring[j];
        const s = (px - ox) * dx + (pz - oz) * dz;
        s0 = Math.min(s0, s);
        s1 = Math.max(s1, s);
        out = Math.max(out, (px - ox) * -dz + (pz - oz) * dx);
        if (j === (last + 1) % n) break;
      }
      const length = s1 - s0;
      const dist = walls.reduce((s, f) => s + f.dist * f.len, 0) / walls.reduce((s, f) => s + f.len, 0);
      runs.push({ host: host.id, street, ax: ox + dx * s0 - dz * out, az: oz + dz * s0 + dx * out, dx, dz, length, dist });
    };
    const start = faces.findIndex((f, i) => !f && Math.hypot(ring[(i + 1) % n][0] - ring[i][0], ring[(i + 1) % n][1] - ring[i][1]) >= MIN_WALL);
    if (start < 0) {
      // Every wall faces the street (a kiosk): the nearest wall alone.
      const f = faces.filter((g): g is Face => !!g).sort((a, c) => a.dist - c.dist)[0];
      if (f) flush([f]);
    } else {
      let cur: (Face | number)[] = [];
      let lead: Face | null = null;
      for (let j = 1; j <= n; j++) {
        const i = (start + j) % n;
        const f = faces[i];
        const len = Math.hypot(ring[(i + 1) % n][0] - ring[i][0], ring[(i + 1) % n][1] - ring[i][1]);
        if (!f && len < MIN_WALL) {
          if (cur.length) cur.push(i);
          continue;
        }
        if (!f || (lead && lead.dx * f.dx + lead.dz * f.dz < RUN_TURN)) {
          flush(cur);
          cur = [];
          lead = null;
          if (!f) continue;
        }
        lead ??= f;
        cur.push(f);
      }
      flush(cur);
    }
    const sorted = runs.filter((r) => r.length >= 2.5).sort((a, b) => a.dist - b.dist);
    runsOf.set(cacheKey, sorted);
    return sorted;
  };

  const frontages: Frontage[] = [];
  const unmatched: Unmatched[] = [];
  const along = (run: WallRun, x: number, z: number) => Math.max(0, Math.min(run.length, (x - run.ax) * run.dx + (z - run.az) * run.dz));

  const skipped: Unmatched[] = [];
  for (const b of businesses) {
    const override = overrides[b.key];
    if (override?.skip) { skipped.push({ business: b, reason: override.skip }); continue; }
    let host: (HostOutline & { area: number; roof: boolean }) | null = null;
    if (override?.host) host = byId.get(override.host) ?? null;
    for (const h of host ? [] : hosts.near(b.x, b.z, NEAR_HOST)) {
      if (b.x < h.minX || b.x > h.maxX || b.z < h.minZ || b.z > h.maxZ || !pointInRing(b.x, b.z, h.outer)) continue;
      if (!host || (host.roof && !h.roof) || (host.roof === h.roof && h.area < host.area)) host = h;
    }
    if (!host) {
      let nearest = NEAR_HOST;
      for (const h of hosts.near(b.x, b.z, NEAR_HOST)) {
        const ring = h.outer;
        for (let i = 0; i < ring.length; i++) {
          const q = nearestOnPolyline([ring[i], ring[(i + 1) % ring.length]], b.x, b.z);
          if (q.d < nearest) { nearest = q.d; host = h; }
        }
      }
    }
    if (!host && b.street && b.number) {
      // Drawn far out on the sidewalk or in the street: the building that carries its address.
      const street = streetKey(b.street);
      let nearest = ADDRESS_REACH;
      for (const h of hosts.near(b.x, b.z, ADDRESS_REACH)) {
        if (+(h.tags?.['addr:housenumber'] ?? NaN) !== b.number || streetKey(h.tags?.['addr:street'] ?? '') !== street) continue;
        const d = nearestOnPolyline([...h.outer, h.outer[0]], b.x, b.z).d;
        if (d < nearest) { nearest = d; host = h; }
      }
    }
    if (!host) { unmatched.push({ business: b, reason: `no building within ${NEAR_HOST} m` }); continue; }
    // Its own street first (squarely, else at a diagonal street's angle); without addr:street (or
    // with no wall on it), the nearest named street the host faces.
    let run: WallRun | undefined = b.street ? (facingRuns(host, streetKey(b.street))[0] ?? facingRuns(host, streetKey(b.street), DIAGONAL_COS)[0]) : undefined;
    if (!run) {
      const names = new Set([...streetGrid.near(b.x, b.z, FACING_REACH + 20)].map((s) => streetKey(s.name)));
      const options = [...names].flatMap((s) => facingRuns(host!, s).map((r) => ({ r, d: Math.abs((b.x - r.ax) * -r.dz + (b.z - r.az) * r.dx) })));
      if (options.length) run = options.sort((a, c) => a.d - c.d)[0].r;
      if (run && b.street) unmatched.push({ business: b, reason: `no wall on ${b.street}; fronts ${run.street}` });
    }
    if (!run) { unmatched.push({ business: b, reason: 'host has no wall facing a named street' }); continue; }
    frontages.push({ business: b, run, t0: 0, t1: run.length, door: along(run, b.x, b.z), secondary: override?.secondary ?? b.level !== 0 });
  }

  // Split each run between its ground-floor tenants, in address order where the numbers agree with the doors.
  const byRun = new Map<WallRun, Frontage[]>();
  for (const f of frontages) {
    const list = byRun.get(f.run);
    if (list) list.push(f);
    else byRun.set(f.run, [f]);
  }
  for (const [run, list] of byRun) {
    const ground = list.filter((f) => !f.secondary);
    // Two OSM points at one door keep their order by address.
    ground.sort((a, b) => a.door - b.door || a.business.number - b.business.number);
    const numbered = ground.filter((f) => f.business.number);
    const rising = numbered.length > 1 && numbered[numbered.length - 1].business.number >= numbered[0].business.number;
    if (numbered.length > 2 && numbered.length === ground.length) {
      // Doors out of address order: trust the addresses, keep the doors' spacing.
      const byNumber = [...ground].sort((a, b) => (rising ? 1 : -1) * (a.business.number - b.business.number));
      if (byNumber.some((f, i) => f !== ground[i])) {
        const doors = ground.map((f) => f.door);
        byNumber.forEach((f, i) => (f.door = doors[i]));
        ground.splice(0, ground.length, ...byNumber);
      }
    }
    // Doors closer than a shop's width (points drawn deep inside a mall block, or bunched on the
    // sidewalk) spread apart along the run, keeping their order, until each has its own share.
    const gap = Math.min(MIN_DOOR_GAP, run.length / Math.max(1, ground.length));
    for (let i = 0; i < ground.length; i++) ground[i].door = Math.max(ground[i].door, i ? ground[i - 1].door + gap : gap / 2);
    for (let i = ground.length - 1; i >= 0; i--) ground[i].door = Math.min(ground[i].door, i + 1 < ground.length ? ground[i + 1].door - gap : run.length - gap / 2);
    ground.forEach((f, i) => {
      const share = overrides[f.business.key]?.width ?? MAX_SHARE;
      const lo = i > 0 ? (ground[i - 1].door + f.door) / 2 : 0;
      const hi = i + 1 < ground.length ? (f.door + ground[i + 1].door) / 2 : run.length;
      f.t0 = Math.max(lo, f.door - share / 2);
      f.t1 = Math.min(hi, f.door + share / 2);
      // A share clipped at the far end gives its slack back to the near end, and vice versa.
      const want = Math.min(share, hi - lo);
      if (f.t1 - f.t0 < want) {
        if (f.t0 === lo) f.t1 = Math.min(hi, lo + want);
        else f.t0 = Math.max(lo, hi - want);
      }
    });
    // Basement and upstairs tenants sign beside their door, inside whoever's frontage holds it.
    for (const f of list.filter((g) => g.secondary)) {
      f.t0 = Math.max(0, f.door - 1.2);
      f.t1 = Math.min(run.length, f.door + 1.2);
    }
  }
  return { frontages, unmatched, skipped };
}
