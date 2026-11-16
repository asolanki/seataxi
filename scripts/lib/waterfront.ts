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
import { CELL, COLS, ROWS, SEABED, X0, Z0, MeshData, pointInRing, ringBounds, sampleGrid, type OsmWay, type Ring } from './mapdata.ts';

/** The seawall's stretch of shoreline, in map meters (Pier 70 at Broad St to S Washington St). */
const ZONE = { x0: -1180, x1: -150, z0: 220, z1: 1400 };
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
  const inZone = (x: number, z: number) => x >= ZONE.x0 && x <= ZONE.x1 && z >= ZONE.z0 && z <= ZONE.z1;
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
