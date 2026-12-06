/**
 * Seattle's central waterfront: the Elliott Bay Seawall from Broad St (Pier 70) south to
 * S Washington St. The bare-earth DEM has no seawall (and no piers), so the shore comes out
 * as a gentle beach sloping from Alaskan Way into the bay. Here the OSM coastline, which
 * follows the seawall face, becomes a vertical concrete wall: the promenade behind it is
 * held at street level and the bay in front of it drops straight to the seabed.
 *
 * Source for the extent: https://www.seattle.gov/transportation/projects-and-programs/programs/seawall
 */
import * as THREE from 'three';
import { CELL, COLS, ROWS, LAKE_LEVEL, SEABED, X0, Z0, MeshData, hash01, pointInRing, ringBounds, sampleGrid, type OsmWay, type Ring, type Tags } from './mapdata.ts';

/** The seawall's stretch of shoreline, in map meters (Pier 70 at Broad St to S Washington St). */
const ZONE = { x0: -1180, x1: -150, z0: 220, z1: 1400 };
/** On the central waterfront: the seawall's stretch, where the public piers and Colman Dock stand. */
export const centralWaterfront = (x: number, z: number) => x >= ZONE.x0 && x <= ZONE.x1 && z >= ZONE.z0 && z <= ZONE.z1;
/** Promenade / Alaskan Way level (measured from the carved streets along the waterfront). */
export const PROMENADE = 4.8;
/**
 * Nothing behind the seawall is below the promenade: low ground here is the DEM's picture of the
 * old pier pits and riprap, so everything on the land side out to this distance is filled up to it.
 */
const LAND_REACH = 80;
/** Bay floor in front of the wall is dropped to the seabed out to here. */
const WATER_REACH = 12;
/** Concrete parapet along the top of the wall: reads as the railing and keeps cars out of the bay. */
const PARAPET = 1.0;
const PARAPET_WIDTH = 0.5;
/** Paved strip behind the parapet, wide enough to cover one terrain cell. */
const PAVING = CELL * 1.6;
/** Tidal band: the wall is darker and greener below this. */
const TIDE_LINE = 2.2;

const CONCRETE = new THREE.Color('#b4afa5');
const CAP = new THREE.Color('#c9c4b9');
const TIDAL = new THREE.Color('#5d625a');

interface Seg { ax: number; az: number; bx: number; bz: number; nx: number; nz: number; len: number; an: [number, number]; bn: [number, number] }

/**
 * Raises the promenade, deepens the bay at the wall, and adds the wall mesh (with its parapet)
 * to `decks`, which is collidable. Returns the wall length in meters.
 */
export function buildSeawall(terrain: Float32Array, ways: OsmWay[], nodes: Map<number, [number, number]>, decks: MeshData, piers: Ring[]): number {
  const inZone = centralWaterfront;
  const segs: Seg[] = [];
  for (const w of ways) {
    if (w.tags.natural !== 'coastline') continue;
    const pts = w.nodes.map((id) => nodes.get(id)).filter((p): p is [number, number] => !!p);
    const run: Seg[] = [];
    for (let i = 1; i < pts.length; i++) {
      const [ax, az] = pts[i - 1];
      const [bx, bz] = pts[i];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.5 || !inZone((ax + bx) / 2, (az + bz) / 2)) continue;
      // Land is whichever side stands higher in the DEM (OSM's direction convention isn't trusted).
      let nx = (bz - az) / len;
      let nz = -(bx - ax) / len;
      const mx = (ax + bx) / 2, mz = (az + bz) / 2;
      if (sampleGrid(terrain, mx + nx * 15, mz + nz * 15) < sampleGrid(terrain, mx - nx * 15, mz - nz * 15)) { nx = -nx; nz = -nz; }
      run.push({ ax, az, bx, bz, nx, nz, len, an: [nx, nz], bn: [nx, nz] });
    }
    // Vertex pseudo-normals (mean of the two segments' normals) give the right side around corners.
    for (let i = 1; i < run.length; i++) {
      const p = run[i - 1], q = run[i];
      if (Math.hypot(p.bx - q.ax, p.bz - q.az) > 0.01) continue;
      const vx = p.nx + q.nx, vz = p.nz + q.nz;
      const l = Math.hypot(vx, vz) || 1;
      p.bn = q.an = [vx / l, vz / l];
    }
    segs.push(...run);
  }

  // Each cell takes its height from the nearest wall segment.
  const reach = Math.max(LAND_REACH, WATER_REACH) + CELL;
  const target = new Float32Array(terrain.length).fill(NaN);
  const best = new Float32Array(terrain.length).fill(Infinity);
  for (const s of segs) {
    const c0 = Math.max(0, Math.floor((Math.min(s.ax, s.bx) - reach - X0) / CELL));
    const c1 = Math.min(COLS - 1, Math.ceil((Math.max(s.ax, s.bx) + reach - X0) / CELL));
    const r0 = Math.max(0, Math.floor((Math.min(s.az, s.bz) - reach - Z0) / CELL));
    const r1 = Math.min(ROWS - 1, Math.ceil((Math.max(s.az, s.bz) + reach - Z0) / CELL));
    const ex = (s.bx - s.ax) / s.len, ez = (s.bz - s.az) / s.len;
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const x = X0 + c * CELL, z = Z0 + r * CELL;
        const k = r * COLS + c;
        const t = THREE.MathUtils.clamp((x - s.ax) * ex + (z - s.az) * ez, 0, s.len);
        const px = s.ax + ex * t, pz = s.az + ez * t;
        const dist = Math.hypot(x - px, z - pz);
        if (dist >= best[k]) continue;
        best[k] = dist;
        const [sx, sz] = t <= 0 ? s.an : t >= s.len ? s.bn : [s.nx, s.nz];
        const side = (x - px) * sx + (z - pz) * sz;
        if (side >= 0 && dist < LAND_REACH) {
          target[k] = Math.max(terrain[k], PROMENADE);
        } else if (side < 0 && dist < WATER_REACH) {
          target[k] = Math.min(terrain[k], SEABED);
        } else {
          target[k] = NaN;
        }
      }
    }
  }
  for (let k = 0; k < terrain.length; k++) if (!Number.isNaN(target[k])) terrain[k] = target[k];
  // Pier decks sit just above the promenade; ground under them (their landward ends) can't poke through.
  for (const ring of piers) {
    if (ring.length < 3 || !inZone(ring[0][0], ring[0][1])) continue;
    const b = ringBounds(ring);
    for (let r = Math.max(0, Math.floor((b.minZ - Z0) / CELL)); r <= Math.min(ROWS - 1, Math.ceil((b.maxZ - Z0) / CELL)); r++) {
      for (let c = Math.max(0, Math.floor((b.minX - X0) / CELL)); c <= Math.min(COLS - 1, Math.ceil((b.maxX - X0) / CELL)); c++) {
        const k = r * COLS + c;
        if (pointInRing(X0 + c * CELL, Z0 + r * CELL, ring)) terrain[k] = Math.min(terrain[k], PROMENADE);
      }
    }
  }

  // The wall: tidal band, concrete face and parapet, drawn both ways (seen from the bay and the promenade).
  const both = (a: number, b: number, c: number, d: number) => { decks.quad(a, b, c, d); decks.quad(a, d, c, b); };
  let meters = 0;
  for (const s of segs) {
    const { ax, az, bx, bz, nx, nz } = s;
    const band = (y0: number, y1: number, color: THREE.Color, ox = 0) => both(
      decks.vert(ax + nx * ox, y0, az + nz * ox, color), decks.vert(bx + nx * ox, y0, bz + nz * ox, color),
      decks.vert(bx + nx * ox, y1, bz + nz * ox, color), decks.vert(ax + nx * ox, y1, az + nz * ox, color),
    );
    band(SEABED, TIDE_LINE, TIDAL);
    meters += s.len;
    // Where a pier deck runs out over the wall, the wall stops under it: no parapet, no paving.
    const mx = (ax + bx) / 2 - nx, mz = (az + bz) / 2 - nz;
    if (piers.some((ring) => ring.length >= 3 && pointInRing(mx, mz, ring))) {
      band(TIDE_LINE, PROMENADE, CONCRETE);
      continue;
    }
    band(TIDE_LINE, PROMENADE + PARAPET, CONCRETE);
    band(PROMENADE, PROMENADE + PARAPET, CONCRETE, PARAPET_WIDTH);
    const top = PROMENADE + PARAPET;
    both(
      decks.vert(ax, top, az, CAP), decks.vert(bx, top, bz, CAP),
      decks.vert(bx + nx * PARAPET_WIDTH, top, bz + nz * PARAPET_WIDTH, CAP), decks.vert(ax + nx * PARAPET_WIDTH, top, az + nz * PARAPET_WIDTH, CAP),
    );
    // Paving behind the parapet covers the half-cell where the terrain grid steps down to the bay.
    const py = PROMENADE + 0.06;
    both(
      decks.vert(ax + nx * PARAPET_WIDTH, py, az + nz * PARAPET_WIDTH, CAP), decks.vert(bx + nx * PARAPET_WIDTH, py, bz + nz * PARAPET_WIDTH, CAP),
      decks.vert(bx + nx * PAVING, py, bz + nz * PAVING, CAP), decks.vert(ax + nx * PAVING, py, az + nz * PAVING, CAP),
    );
  }
  return meters;
}

// ---------- houseboats and floating docks ----------
/** A floating structure's footprint, in map meters, with the tags that identify it. */
export interface FloatingHome {
  id: number;
  ring: Ring;
  tags: Tags;
}

/**
 * OSM's floating structures: a houseboat, a floating home, or anything tagged floating (a
 * marina's pontoon, a floating shed). The building pipeline would extrude these from the lake
 * bed, so build-map hands them here instead.
 */
export const isFloatingStructure = (tags: Tags) =>
  tags.building === 'houseboat' || tags.building === 'floating_home' ||
  tags.floating === 'yes' || tags.houseboat === 'yes' || tags.mooring === 'houseboat';

/** Siding paints around Portage Bay and Eastlake: white, sage, weathered cedar, blue-grey. */
const HOUSEBOAT_PAINT = ['#d0cabb', '#8d9c8f', '#a8826c', '#6e8290', '#b5a88d', '#7d8a6b', '#c4b6a3'].map((c) => new THREE.Color(c));
const HOUSEBOAT_ROOF = ['#4c5154', '#5d5147', '#6a6a66'].map((c) => new THREE.Color(c));
const FLOAT_HULL = new THREE.Color('#4b5257');
const FLOAT_DECK = new THREE.Color('#a79f90');
const WINDOW_BAND = new THREE.Color('#2e3438');
/** Freeboard and hull depth around the lake surface, and one storey of wall. */
const HOUSEBOAT_DECK = 0.3;
const HOUSEBOAT_HULL = 0.85;
const HOUSEBOAT_STOREY = 2.45;

/**
 * Portage Bay's, Eastlake's and Union Bay's houseboats. OSM draws every hull; each gets a float
 * at the lake surface, a painted body with a window band, and a low gable or flat roof. Pontoons
 * (`floating=yes` with no building) get the float and its deck only.
 */
export function buildHouseboats(homes: FloatingHome[], marks: MeshData): number {
  let built = 0;
  for (const home of homes) {
    const ring = home.ring;
    if (ring.length < 3) continue;
    // The longest wall sets the frame: a houseboat is a rectangle and its long side faces the water.
    let ax = 0;
    let az = 0;
    let bx = 0;
    let bz = 0;
    let best = 0;
    for (let i = 0; i < ring.length; i++) {
      const [x0, z0] = ring[i];
      const [x1, z1] = ring[(i + 1) % ring.length];
      const d = Math.hypot(x1 - x0, z1 - z0);
      if (d > best) { best = d; ax = x0; az = z0; bx = x1; bz = z1; }
    }
    if (best < 2) continue;
    const ux = (bx - ax) / best;
    const uz = (bz - az) / best;
    const vx = -uz;
    const vz = ux;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const [x, z] of ring) {
      const u = (x - ax) * ux + (z - az) * uz;
      const v = (x - ax) * vx + (z - az) * vz;
      u0 = Math.min(u0, u);
      u1 = Math.max(u1, u);
      v0 = Math.min(v0, v);
      v1 = Math.max(v1, v);
    }
    if (u1 - u0 < 2 || v1 - v0 < 1.5) continue;
    const seed = hash01(home.id);
    const surface = LAKE_LEVEL;
    const P = (u: number, v: number): [number, number] => [ax + ux * u + vx * v, az + uz * u + vz * v];
    // Walls and roofs are drawn both ways: a houseboat is seen from the water and from the marina
    // walkway, and the OSM ring's winding is not worth trusting.
    const face = (a: [number, number], b: [number, number], y0: number, y1: number, color: THREE.Color) => {
      const ia = marks.vert(a[0], y0, a[1], color);
      const ib = marks.vert(b[0], y0, b[1], color);
      const ic = marks.vert(b[0], y1, b[1], color);
      const id = marks.vert(a[0], y1, a[1], color);
      marks.quad(ia, ib, ic, id);
      marks.quad(ia, id, ic, ib);
    };
    const slab = (uA: number, uB: number, vA: number, vB: number, y0: number, y1: number, color: THREE.Color) => {
      face(P(uA, vA), P(uB, vA), y0, y1, color);
      face(P(uB, vA), P(uB, vB), y0, y1, color);
      face(P(uB, vB), P(uA, vB), y0, y1, color);
      face(P(uA, vB), P(uA, vA), y0, y1, color);
      for (const y of [y0, y1]) {
        const a = P(uA, vA);
        const b = P(uB, vA);
        const c = P(uB, vB);
        const d = P(uA, vB);
        marks.quad(marks.vert(a[0], y, a[1], color), marks.vert(b[0], y, b[1], color),
          marks.vert(c[0], y, c[1], color), marks.vert(d[0], y, d[1], color));
        marks.quad(marks.vert(a[0], y, a[1], color), marks.vert(d[0], y, d[1], color),
          marks.vert(c[0], y, c[1], color), marks.vert(b[0], y, b[1], color));
      }
    };
    // Float: a slab from below the waterline to the deck, a little proud of the walls.
    const mu = 0.2;
    const mv = 0.15;
    slab(u0 - mu, u1 + mu, v0 - mv, v1 + mv, surface - HOUSEBOAT_HULL, surface + HOUSEBOAT_DECK, FLOAT_HULL);
    if (!home.tags.building) {
      // A pontoon or a floating dock: the timber deck on top, nothing else.
      slab(u0 - mu, u1 + mu, v0 - mv, v1 + mv, surface + HOUSEBOAT_DECK, surface + HOUSEBOAT_DECK + 0.06, FLOAT_DECK);
      built++;
      continue;
    }
    const base = surface + HOUSEBOAT_DECK;
    const storeys = u1 - u0 > 12 || (u1 - u0) * (v1 - v0) > 70 ? (seed > 0.4 ? 2 : 1) : 1;
    const top = base + storeys * HOUSEBOAT_STOREY;
    const paint = HOUSEBOAT_PAINT[Math.floor(seed * HOUSEBOAT_PAINT.length) % HOUSEBOAT_PAINT.length];
    const roof = HOUSEBOAT_ROOF[Math.floor(seed * 7.3) % HOUSEBOAT_ROOF.length];
    slab(u0, u1, v0, v1, base, top, paint);
    // The window band, a hand's width proud of the wall, split by storey.
    for (let storey = 0; storey < storeys; storey++) {
      const y0 = base + storey * HOUSEBOAT_STOREY + 0.85;
      const y1 = y0 + 1.05;
      const band = (a: [number, number], b: [number, number]) => face(
        [a[0] + (b[0] - a[0]) * 0.06, a[1] + (b[1] - a[1]) * 0.06],
        [a[0] + (b[0] - a[0]) * 0.94, a[1] + (b[1] - a[1]) * 0.94],
        y0, y1, WINDOW_BAND,
      );
      if (u1 - u0 > 4) { band(P(u0, v0), P(u1, v0)); band(P(u1, v1), P(u0, v1)); }
      if (v1 - v0 > 3) { band(P(u0, v0), P(u0, v1)); band(P(u1, v1), P(u1, v0)); }
    }
    // Roof: a shallow gable across the short side for most, a flat membrane cap for the long ones.
    const over = 0.35;
    if (v1 - v0 < 9 && seed > 0.3) {
      const midV = (v0 + v1) / 2;
      const ridgeY = top + Math.min(1.1, (v1 - v0) * 0.16);
      const ra = P(u0 - over, midV);
      const rb = P(u1 + over, midV);
      const va0 = P(u0 - over, v0 - over);
      const va1 = P(u1 + over, v0 - over);
      const vb0 = P(u0 - over, v1 + over);
      const vb1 = P(u1 + over, v1 + over);
      const v = (p: [number, number], y: number) => marks.vert(p[0], y, p[1], roof);
      const rai = v(ra, ridgeY);
      const rbi = v(rb, ridgeY);
      const a0 = v(va0, top);
      const a1 = v(va1, top);
      const b0 = v(vb0, top);
      const b1 = v(vb1, top);
      // Two roof planes and the gable ends, each drawn both ways: the ring's winding is unknown.
      for (const [p, q, r, s] of [[a0, a1, rbi, rai], [b1, b0, rai, rbi]] as const) {
        marks.quad(p, q, r, s);
        marks.quad(p, s, r, q);
      }
      for (const [p, q, r] of [[a0, b0, rai], [a1, rbi, b1]] as const) {
        marks.tri(p, q, r);
        marks.tri(p, r, q);
      }
    } else {
      slab(u0 - over, u1 + over, v0 - over, v1 + over, top, top + 0.18, roof);
    }
    built++;
  }
  return built;
}
