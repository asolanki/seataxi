/**
 * The I-90 hand-over inside AREA. West of its cut (REGION_I90's west edge, just west of the Mount
 * Baker Ridge tunnel's west portals) I-90 is the core's; east of it the region keeps its own
 * roads: the three bores, the east approach over Lakeside Ave S and the floating bridges. The
 * region draws and collides those roads, but the ground under them is the core's 2 m heightfield,
 * which has no overhangs. So the core seats them:
 *
 * - Open roadway (the approaches): core terrain under the region ribbon is lowered just below
 *   its surface, easing back to natural ground at 1:1 beside it.
 * - Decks: terrain that reaches into the deck's structure is lowered to its underside.
 * - Bores: where the ground over a bore is too thin to clear the car and camera (the mouths),
 *   those terrain cells become holes, cut from the tile's render chunk and its collider
 *   (streamtiles.ts); the region's portal headwalls and tunnel shell close them. Deeper in, the
 *   ridge stands clear above the bore and stays.
 */
import { CELL, COLS, I90_BOX, ROWS, X0, Z0 } from './mapdata.ts';
import type { RegionBuild } from './highways.ts';
import type { Road } from './streets.ts';

type RegionRoad = RegionBuild['roads'][number];

/** Seat open roadway this far below the region ribbon's surface. */
const SEAT = 0.15;
/** Region decks are 1.4 m slabs (highways.ts); keep terrain this far below their top. */
const DECK_UNDER = 1.7;
/** Ground over a bore lower than this above its roadway is a mouth: car and chase camera need it. */
const BORE_CLEAR = 7;
/**
 * Extra width (m) either side of the ribbon that is seated or cut. Wider than the 2 m grid's
 * half-diagonal: at 1 m the first shoulder vertex beside the west EB mouth, where the approach's
 * grading meets the portal face, stood 0.13 m over the bore's edge.
 */
const RIBBON_MARGIN = 1.5;
/** Beside the ribbon the lowered ground eases back to natural ground at this slope. */
const SHOULDER_SLOPE = 1;
const SHOULDER = 6;
/** Region ends this close to a core end are the cut's joins. */
const JOIN_REACH = 30;

export interface I90Seat {
  /** One byte per terrain cell (index r * COLS + c, the cell east and south of that vertex): 1 = hole. */
  holes: Uint8Array;
  /** Terrain vertices under the region's ribbons (same indexing as the terrain): no trees there. */
  ribbon: Uint8Array;
  lines: string[];
}

const inBox = (x: number, z: number, pad: number) =>
  x > I90_BOX.x0 - pad && x < I90_BOX.x1 + pad && z > I90_BOX.z0 - pad && z < I90_BOX.z1 + pad;

/** Seat the region's I-90 in the core terrain (edited in place) and report the cut's joins. */
export function seatRegionI90(terrain: Float32Array, regionRoads: RegionRoad[], coreRoads: Road[]): I90Seat {
  const roads = regionRoads.filter((r) => r.heights.length === r.pts.length && r.pts.some(([x, z]) => inBox(x, z, 20)));
  const bad = new Uint8Array(COLS * ROWS);
  const ribbon = new Uint8Array(COLS * ROWS);
  let seated = 0;
  let seatMax = 0;
  for (const road of roads) {
    const half = road.width / 2 + RIBBON_MARGIN;
    const reach = road.tunnel ? half : half + SHOULDER;
    for (let i = 1; i < road.pts.length; i++) {
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      const ha = road.heights[i - 1];
      const hb = road.heights[i];
      const dx = bx - ax;
      const dz = bz - az;
      const len2 = dx * dx + dz * dz || 1;
      const c0 = Math.max(0, Math.floor((Math.min(ax, bx) - reach - X0) / CELL));
      const c1 = Math.min(COLS - 1, Math.ceil((Math.max(ax, bx) + reach - X0) / CELL));
      const r0 = Math.max(0, Math.floor((Math.min(az, bz) - reach - Z0) / CELL));
      const r1 = Math.min(ROWS - 1, Math.ceil((Math.max(az, bz) + reach - Z0) / CELL));
      for (let r = r0; r <= r1; r++) {
        const z = Z0 + r * CELL;
        for (let c = c0; c <= c1; c++) {
          const x = X0 + c * CELL;
          const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / len2));
          const d = Math.hypot(ax + dx * t - x, az + dz * t - z);
          if (d > reach) continue;
          const h = ha + (hb - ha) * t;
          const k = r * COLS + c;
          const y = terrain[k];
          if (road.tunnel) {
            // A bore: thin cover over the roadway is a mouth, cut out; deep cover is the ridge.
            if (y > h - SEAT && y < h + BORE_CLEAR) bad[k] = ribbon[k] = 1;
            continue;
          }
          if (d <= half) ribbon[k] = 1;
          const top = road.bridge ? h - DECK_UNDER : h - SEAT;
          // Ground high over the road is a street or lid crossing above it: not ours to move.
          if (y >= h + BORE_CLEAR) continue;
          const limit = top + Math.max(0, d - half) * SHOULDER_SLOPE;
          if (y > limit) {
            seatMax = Math.max(seatMax, y - limit);
            terrain[k] = limit;
            seated++;
          }
        }
      }
    }
  }
  // A cell is a hole when any of its four corners is.
  const holes = new Uint8Array(COLS * ROWS);
  let holeCells = 0;
  for (let r = 0; r < ROWS - 1; r++) {
    for (let c = 0; c < COLS - 1; c++) {
      const k = r * COLS + c;
      if (bad[k] || bad[k + 1] || bad[k + COLS] || bad[k + COLS + 1]) {
        holes[k] = 1;
        holeCells++;
      }
    }
  }
  const lines = [
    `I-90 cut: ${roads.length} region roads seated in core terrain, ${seated} vertices lowered (max ${seatMax.toFixed(2)} m), ${holeCells} mouth cells cut`,
    ...mouthLines(terrain, roads, holes),
    ...joinLines(roads, coreRoads),
  ];
  return { holes, ribbon, lines };
}

/**
 * Each bore mouth (a tunnel end that meets open region road): its cut cells, and the highest
 * terrain left standing over the region ribbon within 40 m of it, against the ribbon's surface.
 * Above zero would put ground in the car's way; holes and deep cover are excluded.
 */
function mouthLines(terrain: Float32Array, roads: RegionRoad[], holes: Uint8Array): string[] {
  const lines: string[] = [];
  const open = roads.filter((r) => !r.tunnel);
  for (const bore of roads.filter((r) => r.tunnel)) {
    for (const e of [0, 1] as const) {
      const i = e === 0 ? 0 : bore.pts.length - 1;
      const [mx, mz] = bore.pts[i];
      const portal = open.some((o) => [o.pts[0], o.pts[o.pts.length - 1]].some(([x, z]) => Math.hypot(x - mx, z - mz) < 8));
      if (!portal) continue;
      let cut = 0;
      let worst = -Infinity;
      let worstAt = '';
      for (const road of roads) {
        const half = road.width / 2;
        for (let p = 0; p < road.pts.length; p++) {
          const [x, z] = road.pts[p];
          if (Math.hypot(x - mx, z - mz) > 40) continue;
          for (let o = -half; o <= half; o += CELL) {
            const q = road.pts[Math.min(p + 1, road.pts.length - 1)];
            const s = road.pts[Math.max(p - 1, 0)];
            const len = Math.hypot(q[0] - s[0], q[1] - s[1]) || 1;
            const px = x - ((q[1] - s[1]) / len) * o;
            const pz = z + ((q[0] - s[0]) / len) * o;
            const c = Math.round((px - X0) / CELL);
            const r = Math.round((pz - Z0) / CELL);
            if (c < 1 || r < 1 || c >= COLS - 1 || r >= ROWS - 1) continue;
            const k = r * COLS + c;
            // A vertex is free when every cell around it is cut.
            if (holes[k] && holes[k - 1] && holes[k - COLS] && holes[k - COLS - 1]) continue;
            const above = terrain[k] - road.heights[p];
            if (above >= BORE_CLEAR) continue;
            if (above > worst) {
              worst = above;
              worstAt = ` @ ${Math.round(X0 + c * CELL)},${Math.round(Z0 + r * CELL)} (way ${road.way.id}${road.tunnel ? ' bore' : road.bridge ? ' deck' : ''}, ${(Math.abs(o) - half).toFixed(1)} m from its edge)`;
            }
          }
        }
      }
      const c0 = Math.max(0, Math.floor((mx - 40 - X0) / CELL));
      const c1 = Math.min(COLS - 2, Math.ceil((mx + 40 - X0) / CELL));
      const r0 = Math.max(0, Math.floor((mz - 40 - Z0) / CELL));
      const r1 = Math.min(ROWS - 2, Math.ceil((mz + 40 - Z0) / CELL));
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) cut += holes[r * COLS + c];
      lines.push(
        `I-90 cut: mouth ${bore.label || bore.name} way ${bore.way.id} at ${Math.round(mx)},${Math.round(mz)}: ${cut} cells cut, `
        + `highest ground under the deck ${worst === -Infinity ? 'none' : `${worst.toFixed(2)} m`} relative to its surface${worst > 0 ? worstAt : ''}`,
      );
    }
  }
  return lines;
}

/** Each region road that joins the core at the cut: plan gap and height step to the core end. */
function joinLines(roads: RegionRoad[], coreRoads: Road[]): string[] {
  const lines: string[] = [];
  const coreEnds: { x: number; z: number; h: number; name: string }[] = [];
  for (const road of coreRoads) {
    if (road.heights.length !== road.pts.length) continue;
    for (const i of [0, road.pts.length - 1]) {
      const [x, z] = road.pts[i];
      if (Math.abs(x - I90_BOX.x0) < JOIN_REACH && z > I90_BOX.z0 && z < I90_BOX.z1) coreEnds.push({ x, z, h: road.heights[i], name: road.name || road.way.tags.ref || '' });
    }
  }
  for (const road of roads) {
    for (const e of [0, 1] as const) {
      const i = e === 0 ? 0 : road.pts.length - 1;
      const [x, z] = road.pts[i];
      if (Math.abs(x - I90_BOX.x0) > JOIN_REACH || z < I90_BOX.z0 || z > I90_BOX.z1) continue;
      let best: (typeof coreEnds)[number] | null = null;
      let bestD = Infinity;
      for (const c of coreEnds) {
        const d = Math.hypot(c.x - x, c.z - z);
        if (d < bestD) { bestD = d; best = c; }
      }
      lines.push(
        `I-90 cut: ${road.label || road.name} way ${road.way.id} ${e ? 'end' : 'start'} at ${Math.round(x)},${Math.round(z)} `
        + (best && road.joinCore[e]
          ? `joins core ${best.name || 'road'}: gap ${bestD.toFixed(2)} m, height step ${(road.heights[i] - best.h).toFixed(2)} m`
          : `NOT joined${best ? ` (nearest core end ${bestD.toFixed(1)} m)` : ''}`),
      );
    }
  }
  return lines;
}
