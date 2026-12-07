// roads:check --selftest: put each kind of defect the check exists for back into the loaded map and
// see that the check finds it, as world:check --recall does for the world. Each case edits the
// collision world in memory at a quiet stretch of road (a straight two-lane street on the open
// ground, with the build's heights on it and no findings), scans the roads around it, undoes the
// edit, and counts as caught when a finding of its kind and at least its severity turns up there.
// The shapes are the ones drives found:
//   step         a 0.3 m ledge across the road (a slab edge, a deck end on the ground)
//   launch       a 1.6 m crest, 11% up and 53% down (a deck end over a dropped ground street)
//   dip          a 0.9 m V notch in a raised stretch (a sagged joint between two decks)
//   obstruction  a 2.2 m post in a lane (a signal pole, a tree, a building corner)
//   hole         4 m of road surface missing over nothing (a deck joint left open)
import RAPIER from '@dimforge/rapier3d-compat';
import { SEVERITIES, type Severity } from './baseline.ts';
import type { MapRoad } from './loadmap.ts';

/** What the self-test needs of roads:check (roads.ts hands it over; this module runs nothing on import). */
export interface SelfTestApi {
  world: RAPIER.World;
  labels: Map<number, string>;
  roads: readonly MapRoad[];
  /** The raw findings of the roads within r m of (x, z), with their severities. */
  scan(x: number, z: number, r: number): { kind: string; severity: Severity; value: number; detail: string; x: number; z: number }[];
  /** The lanes roads:check drives on a road: metres right of its point order. */
  lanes(road: MapRoad): { lat: number }[];
  /** The checked area, where the site is picked. */
  core: { x0: number; x1: number; z0: number; z1: number };
}

interface Site {
  road: MapRoad;
  /** The site's centre and the road's unit direction there. */
  x: number;
  z: number;
  tx: number;
  tz: number;
  /** Half the roadway's width plus a metre. */
  half: number;
}

interface Case {
  kind: string;
  severity: Severity;
  what: string;
  /** Along the road (m from the site's centre): where the finding may be. */
  from: number;
  to: number;
  /** Edits the world; returns the undo. */
  apply(api: SelfTestApi, site: Site): () => void;
}

const rank = (s: Severity) => SEVERITIES.indexOf(s);
/** The stretch reaches this far (m) along the road each way, and so does the scan around it. */
const REACH = 60;

/** Plan (along, lateral) of a point relative to a site. */
const local = (site: Site, x: number, z: number) => {
  const dx = x - site.x, dz = z - site.z;
  return { s: dx * site.tx + dz * site.tz, l: -dx * site.tz + dz * site.tx };
};
const at = (site: Site, s: number, l: number) => ({ x: site.x + site.tx * s - site.tz * l, z: site.z + site.tz * s + site.tx * l });

/** The first surface a ray down from high above (x, z) meets, and what it is. */
function surface(world: RAPIER.World, x: number, z: number) {
  const hit = world.castRay(new RAPIER.Ray({ x, y: 2000, z }, { x: 0, y: -1, z: 0 }), 4000, true);
  return hit ? { y: 2000 - hit.timeOfImpact, collider: hit.collider } : null;
}

/**
 * Raise the road by `profile` (along, height above the road; a repeated station is a jump) between
 * its first and last stations, across the whole roadway: convex slabs a metre long whose tops follow
 * the road's own cross-section. Returns the slabs.
 */
function raise(api: SelfTestApi, site: Site, profile: [number, number][]): RAPIER.Collider[] {
  const dh = (s: number, after: boolean) => {
    for (let i = 1; i < profile.length; i++) {
      const [s0, h0] = profile[i - 1], [s1, h1] = profile[i];
      if (after ? s < s1 : s <= s1) return h0 + ((h1 - h0) * (s - s0)) / (s1 - s0 || 1);
    }
    return profile[profile.length - 1][1];
  };
  // Stations a metre apart, plus every profile break, so each slab is planar along.
  const stations = new Set<number>(profile.map(([s]) => s));
  for (let s = Math.ceil(profile[0][0]); s < profile[profile.length - 1][0]; s++) stations.add(s);
  const list = [...stations].sort((a, b) => a - b);
  const ground = list.map((s) => [-site.half, site.half].map((l) => {
    const p = at(site, s, l);
    return surface(api.world, p.x, p.z)!.y;
  }));
  const added: RAPIER.Collider[] = [];
  for (let i = 0; i + 1 < list.length; i++) {
    const pts: number[] = [];
    for (const [j, after] of [[i, true], [i + 1, false]] as const) {
      const h = dh(list[j], after);
      for (const [side, l] of [-site.half, site.half].entries()) {
        const p = at(site, list[j], l);
        pts.push(p.x, ground[j][side] + h, p.z, p.x, ground[j][side] - 0.5, p.z);
      }
    }
    const desc = RAPIER.ColliderDesc.convexHull(new Float32Array(pts));
    if (!desc) continue;
    const c = api.world.createCollider(desc);
    api.labels.set(c.handle, 'selftest slab');
    added.push(c);
  }
  return added;
}

const removeAll = (api: SelfTestApi, list: RAPIER.Collider[]) => () => {
  for (const c of list) api.world.removeCollider(c, false);
};

const CASES: Case[] = [
  {
    kind: 'step', severity: 'severe', what: '0.3 m ledge across the road', from: -8, to: 8,
    apply: (api, site) => removeAll(api, raise(api, site, [[0, 0.3], [25, 0.3], [55, 0]])),
  },
  {
    kind: 'launch', severity: 'major', what: '1.6 m crest, 11% up and 53% down', from: -15, to: 30,
    apply: (api, site) => removeAll(api, raise(api, site, [[-14, 0], [0, 1.6], [3, 0]])),
  },
  {
    kind: 'dip', severity: 'major', what: '0.9 m V notch in a raised stretch', from: -8, to: 8,
    apply: (api, site) => removeAll(api, raise(api, site, [[-40, 0], [-10, 1], [-2.5, 1], [0, 0.1], [2.5, 1], [10, 1], [40, 0]])),
  },
  {
    kind: 'obstruction', severity: 'severe', what: '2.2 m post in a lane', from: -8, to: 8,
    apply: (api, site) => {
      const lat = api.lanes(site.road).find((l) => l.lat !== 0)?.lat ?? 0;
      const p = at(site, 0, lat);
      const yaw = Math.atan2(site.tx, site.tz);
      const post = api.world.createCollider(RAPIER.ColliderDesc.cuboid(0.4, 1.1, 0.5)
        .setTranslation(p.x, surface(api.world, p.x, p.z)!.y + 1.1, p.z)
        .setRotation({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) }));
      api.labels.set(post.handle, 'selftest post');
      return removeAll(api, [post]);
    },
  },
  {
    kind: 'hole', severity: 'severe', what: '4 m of road surface missing', from: -6, to: 6,
    apply: (api, site) => {
      // The road on slabs at its own height but for 4 m, and whatever is under the gap (the ground's
      // colliders, whole tiles) switched off: a deck over a deep cut with one joint left open.
      const slabs = [...raise(api, site, [[-REACH, 0], [-2, 0]]), ...raise(api, site, [[2, 0], [REACH, 0]])];
      const off = new Set<RAPIER.Collider>();
      for (let more = true; more;) {
        more = false;
        api.world.step();
        for (let s = -2; s <= 2; s += 0.5) {
          for (let l = -site.half; l <= site.half; l += 0.5) {
            const p = at(site, s, l);
            const hit = surface(api.world, p.x, p.z);
            if (hit && !off.has(hit.collider)) {
              off.add(hit.collider);
              hit.collider.setEnabled(false);
              more = true;
            }
          }
        }
      }
      const undoSlabs = removeAll(api, slabs);
      return () => {
        for (const c of off) c.setEnabled(true);
        undoSlabs();
      };
    },
  },
];

/** Straight stretches of a road at least `length` m long: their centres and directions. */
function* stretches(road: MapRoad, length: number) {
  const p = road.pts;
  const n = p.length / 2;
  for (let i = 0; i < n - 1; i++) {
    for (let j = i + 1; j < n; j++) {
      const dx = p[j * 2] - p[i * 2], dz = p[j * 2 + 1] - p[i * 2 + 1];
      const len = Math.hypot(dx, dz);
      if (len < length) continue;
      // Every point between within 0.3 m of the chord.
      let straight = true;
      for (let k = i + 1; k < j && straight; k++) straight = Math.abs((p[k * 2] - p[i * 2]) * dz - (p[k * 2 + 1] - p[i * 2 + 1]) * dx) / len <= 0.3;
      if (straight) yield { x: p[i * 2] + dx / 2, z: p[i * 2 + 1] + dz / 2, tx: dx / len, tz: dz / len };
      break;
    }
  }
}

/** The road's own heights (the build's, which roads:check follows) as x, z, y. */
function heightsOf(road: MapRoad) {
  const out: [number, number, number][] = [];
  const p = road.pts;
  for (let i = 0; i < road.hint.length; i++) out.push([p[i * 2], p[i * 2 + 1], road.hint[i]]);
  for (let j = 0; j < road.mid.length; j += 3) {
    const i = road.mid[j], t = road.mid[j + 1];
    out.push([p[i * 2] + (p[i * 2 + 2] - p[i * 2]) * t, p[i * 2 + 1] + (p[i * 2 + 3] - p[i * 2 + 1]) * t, road.mid[j + 2]]);
  }
  return out.filter(([, , h]) => !Number.isNaN(h));
}

/** A quiet straight two-lane street on the open ground, REACH m each way, in the core. */
function pickSite(api: SelfTestApi): Site {
  const { x0, x1, z0, z1 } = api.core;
  for (const road of api.roads) {
    if (road.freeway || road.width < 8 || road.width > 20) continue;
    for (const c of stretches(road, 2 * REACH)) {
      if (c.x < x0 + 200 || c.x > x1 - 200 || c.z < z0 + 200 || c.z > z1 - 200) continue;
      const site: Site = { road, ...c, half: road.width / 2 + 1 };
      // Open ground across the roadway, nothing over it, under 6% between stations along it.
      let ok = true, last = NaN;
      for (let s = -REACH; s <= REACH && ok; s += 2) {
        for (const l of [-site.half, 0, site.half]) {
          const p = at(site, s, l);
          const hit = surface(api.world, p.x, p.z);
          ok = !!hit && (api.labels.get(hit.collider.handle) ?? '').startsWith('ground');
          if (ok && l === 0) {
            ok = Number.isNaN(last) || Math.abs(hit!.y - last) <= 0.12;
            last = hit!.y;
          }
          if (!ok) break;
        }
      }
      if (!ok) continue;
      // The build's heights on the stretch lie on this ground (a road without any is not checked).
      const on = heightsOf(road).filter(([x, z]) => {
        const q = local(site, x, z);
        return Math.abs(q.s) <= REACH && Math.abs(q.l) <= 1;
      });
      if (on.length < 2 || on.some(([x, z, h]) => Math.abs(surface(api.world, x, z)!.y - h) > 0.5)) continue;
      // Nothing the check finds there already.
      if (api.scan(site.x, site.z, REACH).some((f) => Math.abs(local(site, f.x, f.z).l) <= site.half + 2)) continue;
      return site;
    }
  }
  throw new Error('selftest: no quiet straight street on the open ground found in the core');
}

/** Runs every case; returns the process exit code (1 when any case is missed). */
export function runSelfTest(api: SelfTestApi): number {
  const site = pickSite(api);
  console.log(`roads:check --selftest: ${site.road.name || '(unnamed)'} at ${site.x.toFixed(0)},${site.z.toFixed(0)}\n`);
  const quiet = () => !api.scan(site.x, site.z, REACH).some((f) => Math.abs(local(site, f.x, f.z).l) <= site.half + 2);
  let missed = 0;
  for (const c of CASES) {
    const undo = c.apply(api, site);
    api.world.step();
    const found = api.scan(site.x, site.z, REACH).filter((f) => {
      const q = local(site, f.x, f.z);
      return f.kind === c.kind && rank(f.severity) >= rank(c.severity) && q.s >= c.from && q.s <= c.to && Math.abs(q.l) <= site.half + 2;
    });
    undo();
    api.world.step();
    if (!quiet()) throw new Error(`selftest: the street did not come back as it was after the ${c.kind} case`);
    const best = found.sort((a, b) => rank(b.severity) - rank(a.severity) || Math.abs(b.value) - Math.abs(a.value))[0];
    if (!best) missed++;
    console.log(`${(best ? 'caught' : 'MISSED').padEnd(7)} ${c.kind.padEnd(12)} ${c.what.padEnd(34)} ${best ? `${best.severity} at ${best.x.toFixed(0)},${best.z.toFixed(0)}: ${best.detail}` : `no ${c.severity} or worse ${c.kind} there`}`);
  }
  console.log(`\n${CASES.length - missed} of ${CASES.length} caught`);
  return missed ? 1 : 0;
}
