import * as THREE from 'three';
import type { CampItem, CampKind, CampMap, CampState } from '../../src/encampments.ts';
import { LOOKUP_CELL } from '../../src/tables.ts';
import type { StreetNetwork } from './streets.ts';

/**
 * Where the encampments stand, worked out once here (src/encampments.ts draws them): each site lays
 * its tents along the sidewalk of the nearest city street, and a sweep moves it a block down that
 * street, so every site is placed in each of its three sweep states. The streets are the exported
 * network the districts ship (whole tenths of a metre, as the page reads them), looked up on
 * StreetLookup's 24 m segment grid; heights are the quantized 2 m terrain the stream tiles carry.
 *
 * Sites are real places where encampments have stood (game meters, projected from lon/lat).
 */

interface Site {
  name: string;
  x: number;
  z: number;
  tents: number;
  tarps: number;
  rvs: number;
}

const SITES: Site[] = [
  { name: 'Cherry St under I-5', x: 521, z: 945, tents: 14, tarps: 4, rvs: 0 },
  { name: 'City Hall Park', x: 266, z: 1134, tents: 12, tarps: 3, rvs: 0 },
  { name: '3rd Ave & Blanchard', x: -746, z: -200, tents: 8, tarps: 2, rvs: 0 },
  { name: 'Seneca St under I-5', x: 566, z: 478, tents: 10, tarps: 3, rvs: 0 },
  { name: 'Dexter Ave N', x: -603, z: -890, tents: 2, tarps: 1, rvs: 5 },
];
/** Public Health's naloxone vending machine, 3rd & Yesler. */
const NALOXONE = { x: 191, z: 1190 };

/** A sweep moves a camp this far down the same street (one Seattle block). */
const SWEEP_BLOCK = 90;
/** The sweep states, in CampSite.states order: where it started, a block on, a block back. */
const MOVES = [0, 1, -1];
/** Roads a camp can line: no freeways, bridges or alleys. */
const MIN_RANK = 2;
const MAX_RANK = 5;
const SEARCH = 70;
/** Tents sit this far past the curb, on the sidewalk. */
const SIDEWALK_OFFSET = 1.7;
/** RVs park this far inside the curb. */
const CURB_INSET = 1.4;
const TENT_SPACING = 3.6;
const RV_SPACING = 9;

const TENT_COLORS = [0x3b6fb6, 0x3f7a4a, 0x7d8288, 0xc9702c, 0x8f463c, 0xb9a67a, 0x4a4f8c, 0x2f6f6a];
const TARP = 0x2f6db5;
const RV_COLORS = [0xe7e2d6, 0xd8d3c4, 0xc9c2ae, 0xefeee8];
const CART = 0x9aa0a6;
const VAN = 0xf2f2ee;
const MACHINE = 0x2d5fa8;

function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface CampGround {
  streets: StreetNetwork;
  /** Undilated building footprints on the 2 m terrain grid, one byte per cell. */
  footprints: Uint8Array;
  terrain: { cols: number; rows: number; cell: number; x0: number; z0: number };
  heightAt(x: number, z: number): number;
}

export function placeEncampments(ground: CampGround): CampMap {
  const { footprints, terrain } = ground;
  const roads = ground.streets.roads;
  // The network flat: x, z per point, the road of each point (a segment is named by its first).
  const pointCount = roads.reduce((n, road) => n + road.p.length / 2, 0);
  const net = {
    pts: new Float64Array(pointCount * 2),
    point: new Uint32Array(pointCount),
    rank: Uint8Array.from(roads, (road) => road.k),
    bridge: Uint8Array.from(roads, (road) => road.b),
    width: Float64Array.from(roads, (road) => road.w),
  };
  // StreetLookup's grid: every segment in each 24 m cell its padded box touches (half the roadway plus 4 m).
  const cellKey = (cx: number, cz: number) => (cx + 4096) * 8192 + cz + 4096;
  const grid = new Map<number, number[]>();
  let first = 0;
  roads.forEach((road, r) => {
    net.pts.set(road.p, first * 2);
    net.point.fill(r, first, first + road.p.length / 2);
    const pad = road.w / 2 + 4;
    for (let i = 2; i < road.p.length; i += 2) {
      const [x1, z1, x2, z2] = [road.p[i - 2], road.p[i - 1], road.p[i], road.p[i + 1]];
      const id = first + i / 2 - 1;
      const c0 = Math.floor((Math.min(x1, x2) - pad) / LOOKUP_CELL), c1 = Math.floor((Math.max(x1, x2) + pad) / LOOKUP_CELL);
      const r0 = Math.floor((Math.min(z1, z2) - pad) / LOOKUP_CELL), r1 = Math.floor((Math.max(z1, z2) + pad) / LOOKUP_CELL);
      for (let cz = r0; cz <= r1; cz++) {
        for (let cx = c0; cx <= c1; cx++) {
          const list = grid.get(cellKey(cx, cz));
          if (list) list.push(id);
          else grid.set(cellKey(cx, cz), [id]);
        }
      }
    }
    first += road.p.length / 2;
  });

  /** Camps line ordinary city streets: ranks MIN_RANK..MAX_RANK, never a bridge. */
  const campStreet = (road: number) => {
    const rank = net.rank[road];
    return rank >= MIN_RANK && rank <= MAX_RANK && !net.bridge[road];
  };

  const isBuilding = (x: number, z: number) => {
    const { cols, rows, cell, x0, z0 } = terrain;
    const c = THREE.MathUtils.clamp(Math.round((x - x0) / cell), 0, cols - 1);
    const r = THREE.MathUtils.clamp(Math.round((z - z0) / cell), 0, rows - 1);
    return footprints[r * cols + c] > 0;
  };

  /**
   * (x, z) lies on the roadway of a street other than `except` (a cross street or junction).
   * Roadway plus 1.5 m is inside the grid's padding (half the roadway plus 4 m), so the one cell
   * under the point holds every segment that can match.
   */
  const inRoadway = (x: number, z: number, except: number) => {
    const cell = grid.get(cellKey(Math.floor(x / LOOKUP_CELL), Math.floor(z / LOOKUP_CELL)));
    if (!cell) return false;
    const { pts, point } = net;
    for (const s of cell) {
      const road = point[s];
      if (road === except || !campStreet(road)) continue;
      const x1 = pts[s * 2], z1 = pts[s * 2 + 1];
      const dx = pts[s * 2 + 2] - x1, dz = pts[s * 2 + 3] - z1;
      const l2 = dx * dx + dz * dz || 1;
      const t = THREE.MathUtils.clamp(((x - x1) * dx + (z - z1) * dz) / l2, 0, 1);
      const half = net.width[road] / 2 + 1.5;
      if ((x - x1 - dx * t) ** 2 + (z - z1 - dz * t) ** 2 < half * half) return true;
    }
    return false;
  };

  /**
   * The camp street segment (its first point) nearest (x, z) within SEARCH, or -1. A tie goes to
   * the first segment in street order, as when every segment was scanned in order.
   */
  const nearestSegment = (x: number, z: number) => {
    let best = -1;
    let bestD = SEARCH * SEARCH;
    const { pts, point } = net;
    const c0 = Math.floor((x - SEARCH) / LOOKUP_CELL), c1 = Math.floor((x + SEARCH) / LOOKUP_CELL);
    const r0 = Math.floor((z - SEARCH) / LOOKUP_CELL), r1 = Math.floor((z + SEARCH) / LOOKUP_CELL);
    for (let cz = r0; cz <= r1; cz++) {
      for (let cx = c0; cx <= c1; cx++) {
        const cell = grid.get(cellKey(cx, cz));
        if (!cell) continue;
        for (const s of cell) {
          if (!campStreet(point[s])) continue;
          const x1 = pts[s * 2], z1 = pts[s * 2 + 1];
          const dx = pts[s * 2 + 2] - x1, dz = pts[s * 2 + 3] - z1;
          const l2 = dx * dx + dz * dz || 1;
          const t = THREE.MathUtils.clamp(((x - x1) * dx + (z - z1) * dz) / l2, 0, 1);
          const d = (x - x1 - dx * t) ** 2 + (z - z1 - dz * t) ** 2;
          if (d < bestD || (d === bestD && s < best)) { bestD = d; best = s; }
        }
      }
    }
    return best;
  };

  /** Spots on the sidewalk beside the street nearest (x, z), spreading both ways from it. */
  const alongSidewalk = (x: number, z: number, n: number, spacing: number, rnd: () => number) => {
    const out: { x: number; y: number; z: number; yaw: number }[] = [];
    const seg = nearestSegment(x, z);
    if (seg < 0) return out;
    const pts = net.pts;
    const road = net.point[seg];
    const x1 = pts[seg * 2], z1 = pts[seg * 2 + 1];
    const dx = pts[seg * 2 + 2] - x1, dz = pts[seg * 2 + 3] - z1;
    const len = Math.hypot(dx, dz) || 1;
    const ux = dx / len, uz = dz / len;
    const t = THREE.MathUtils.clamp((x - x1) * ux + (z - z1) * uz, 0, len);
    const cx = x1 + ux * t, cz = z1 + uz * t;
    // The side of the street the site is on (or the left, if it sits on the centerline).
    const side = (x - cx) * -uz + (z - cz) * ux >= 0 ? 1 : -1;
    const off = net.width[road] / 2 + SIDEWALK_OFFSET;
    for (let k = 0, tries = 0; out.length < n && tries < n * 3; tries++, k++) {
      const along = (k % 2 === 0 ? 1 : -1) * Math.ceil(k / 2) * spacing + (rnd() - 0.5) * 0.8;
      const px = cx + ux * along + -uz * off * side;
      const pz = cz + uz * along + ux * off * side;
      if (isBuilding(px, pz) || inRoadway(px, pz, road)) continue;
      out.push({ x: px, y: ground.heightAt(px, pz), z: pz, yaw: Math.atan2(ux, uz) + (rnd() - 0.5) * 0.4 });
    }
    return out;
  };

  /** Vehicles parked inside the curb of the street nearest (x, z), nose to tail. */
  const alongCurb = (x: number, z: number, n: number, spacing: number, kind: 'rv' | 'van', color: () => number) => {
    const seg = nearestSegment(x, z);
    if (seg < 0) return [];
    const pts = net.pts;
    const road = net.point[seg];
    const x1 = pts[seg * 2], z1 = pts[seg * 2 + 1];
    const dx = pts[seg * 2 + 2] - x1, dz = pts[seg * 2 + 3] - z1;
    const len = Math.hypot(dx, dz) || 1;
    const ux = dx / len, uz = dz / len;
    const t = THREE.MathUtils.clamp((x - x1) * ux + (z - z1) * uz, 0, len);
    const off = net.width[road] / 2 - CURB_INSET;
    const out: CampItem[] = [];
    for (let k = 0, tries = 0; out.length < n && tries < n * 4; tries++, k++) {
      const along = t + (k % 2 === 0 ? 1 : -1) * Math.ceil(k / 2) * spacing;
      const px = x1 + ux * along + -uz * off;
      const pz = z1 + uz * along + ux * off;
      if (inRoadway(px, pz, road)) continue; // never parked across a junction
      out.push([kind, px, ground.heightAt(px, pz), pz, Math.atan2(ux, uz), 1, color()]);
    }
    return out;
  };

  /** One site in one sweep state: its centre, its tents, carts and RVs, and the van if it parks here. */
  const placeSite = (site: Site, i: number, moved: number): CampState => {
    const rnd = mulberry32(i * 7919 + 13);
    const seg = nearestSegment(site.x, site.z);
    if (seg < 0) return { x: site.x, z: site.z, items: [], van: [] };
    const pts = net.pts;
    // Slide the anchor along the street by the blocks this site has been swept.
    const dx = pts[seg * 2 + 2] - pts[seg * 2], dz = pts[seg * 2 + 3] - pts[seg * 2 + 1];
    const len = Math.hypot(dx, dz) || 1;
    const ux = dx / len, uz = dz / len;
    const ax = site.x + ux * SWEEP_BLOCK * moved;
    const az = site.z + uz * SWEEP_BLOCK * moved;
    const items: CampItem[] = [];
    const tentColor = () => TENT_COLORS[Math.floor(rnd() * TENT_COLORS.length)];
    let placed = 0;
    for (const spot of alongSidewalk(ax, az, site.tents + site.tarps, TENT_SPACING, rnd)) {
      const tarp = placed % 4 === 3 && placed / 4 < site.tarps;
      const color = tarp ? TARP : tentColor();
      items.push([tarp ? 'tarp' : 'tent', spot.x, spot.y, spot.z, spot.yaw, 0.85 + rnd() * 0.3, color]);
      // A shopping cart beside every few tents (standing at its tent's height).
      if (placed % 4 === 1) items.push(['cart', spot.x + Math.sin(spot.yaw) * 1.8, spot.y, spot.z + Math.cos(spot.yaw) * 1.8, spot.yaw, 1, CART]);
      placed++;
    }
    if (site.rvs) items.push(...alongCurb(ax, az, site.rvs, RV_SPACING, 'rv', () => RV_COLORS[Math.floor(rnd() * RV_COLORS.length)]));
    // The outreach van parks at whichever camp was swept last.
    return { x: ax, z: az, items, van: alongCurb(ax, az, 1, 0, 'van', () => VAN) };
  };

  const capacity: Record<CampKind, number> = { tent: 0, tarp: 0, cart: 0, rv: 0, van: 1, machine: 1 };
  for (const s of SITES) { capacity.tent += s.tents; capacity.tarp += s.tarps; capacity.cart += Math.ceil(s.tents / 4); capacity.rv += s.rvs; }
  const machine = alongSidewalk(NALOXONE.x, NALOXONE.z, 1, 0, () => 0.5)[0];
  return {
    sites: SITES.map((site, i) => ({ name: site.name, states: MOVES.map((moved) => placeSite(site, i, moved)) })),
    machine: machine ? ['machine', machine.x, machine.y, machine.z, machine.yaw, 1, MACHINE] : null,
    capacity,
  };
}
