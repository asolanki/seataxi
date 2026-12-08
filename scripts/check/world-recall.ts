// world:check --recall: put each historical defect back into the loaded map and see whether its
// check finds it. A case edits the decoded data (a building lifted back to where it hung, a sign's
// em wrapped the way #51 wrapped it, signals back on their OSM junction nodes, the walk flags #52
// added cleared, …), runs the check on the tiles around it, and counts as caught when a finding of
// its kind turns up near it that the unedited map does not have. Cases with no historical original
// are marked synthetic: they show the check can see that kind at all.
import type { Place } from '../../src/routing.ts';
import { checkBuildings, type LetterEdit } from './world-buildings.ts';
import { checkPlaces, type PlaceEdit } from './world-places.ts';
import { checkProps, type PropEdit } from './world-props.ts';
import { checkWater, waterBodies, type WaterBody } from './world-water.ts';
import { loadWorld, pointInRing, TileSurfaces, type Finding, type World } from './worldgeo.ts';
import type { TileMesh } from './loadmap.ts';

interface Case {
  check: string;
  kind: string;
  what: string;
  /** The original: a commit, a PR, or 'synthetic'. */
  source: string;
  /** Where to look (m) and how far from it the finding may be. */
  at(world: World): { x: number; z: number };
  radius: number;
  /** Findings that must appear (default 1). */
  min?: number;
  /** Needs data/cache/buildings.bin. */
  lidar?: boolean;
  run(world: World): Promise<Finding[]> | Finding[];
}

const placeAt = (world: World, name: string) => {
  const p = (world.map.meta.places as Place[]).find((q) => q.name === name);
  if (!p) throw new Error(`recall: no place ${name}`);
  const pos = world.map.tables().graph.pos;
  return { x: pos[p.node * 3], z: pos[p.node * 3 + 2], node: p.node };
};

/** The middle of Pike St's deck over I-5 and the deck's surface there. */
const pikeDeck = (world: World) => {
  const line = world.roads.lines.find((l) => l.bridge && l.name === 'Pike St');
  if (!line) throw new Error('recall: no deck on Pike St');
  const n = line.pts.length / 2;
  const x = (line.pts[0] + line.pts[n * 2 - 2]) / 2, z = (line.pts[1] + line.pts[n * 2 - 1]) / 2;
  const size = world.map.meta.tiles.size;
  const meta = world.map.meta.tiles.list.find((t) => x >= t.x && x < t.x + size && z >= t.z && z < t.z + size)!;
  return { x, z, y: Math.max(...new TileSurfaces(world, ['decks']).around(world.map.tile(meta)).heights(x, z)) };
};

/** The building (triangles joined through shared corners) whose roof is over (x, z), as vertex indices. */
function buildingAt(mesh: TileMesh, x: number, z: number): number[] {
  const { pos, idx } = mesh;
  const n = pos.length / 3;
  const parent = new Int32Array(n).map((_, i) => i);
  const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const at = new Map<string, number>();
  for (let v = 0; v < n; v++) {
    const key = `${Math.round(pos[v * 3] * 20)},${Math.round(pos[v * 3 + 1] * 20)},${Math.round(pos[v * 3 + 2] * 20)}`;
    const other = at.get(key);
    if (other === undefined) at.set(key, v);
    else parent[find(v)] = find(other);
  }
  for (let i = 0; i < idx.length; i += 3) {
    parent[find(idx[i + 1])] = find(idx[i]);
    parent[find(idx[i + 2])] = find(idx[i]);
  }
  // The largest solid with a roof over (x, z): the building, not a rooftop unit on it.
  const over = new Set<number>();
  for (let i = 0; i < idx.length; i += 3) {
    const ring: [number, number][] = [0, 1, 2].map((k) => [pos[idx[i + k] * 3], pos[idx[i + k] * 3 + 2]]);
    if (pointInRing(x, z, ring)) over.add(find(idx[i]));
  }
  const groups = new Map<number, number[]>();
  for (let v = 0; v < n; v++) {
    const r = find(v);
    const list = groups.get(r);
    if (list) list.push(v);
    else groups.set(r, [v]);
  }
  const main = [...over].map((r) => groups.get(r)!).sort((a, b) => b.length - a.length)[0];
  if (!main) return [];
  // With its rooftop kit: the solids standing on its roof inside its outline.
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity, top = -Infinity;
  for (const v of main) { x0 = Math.min(x0, pos[v * 3]); x1 = Math.max(x1, pos[v * 3]); z0 = Math.min(z0, pos[v * 3 + 2]); z1 = Math.max(z1, pos[v * 3 + 2]); top = Math.max(top, pos[v * 3 + 1]); }
  const kit = [...groups.values()].filter((g) => g !== main && g.every((v) => pos[v * 3] >= x0 && pos[v * 3] <= x1 && pos[v * 3 + 2] >= z0 && pos[v * 3 + 2] <= z1 && pos[v * 3 + 1] >= top - 1.5));
  return [...main, ...kit.flat()];
}

/** Edit the building over (x, z) in every decode of its tile's building mesh. */
function editBuilding(world: World, x: number, z: number, move: (mesh: TileMesh, verts: number[]) => void) {
  world.edits.push((tile, layer, mesh) => {
    const size = world.map.meta.tiles.size;
    if (layer !== 'buildings' || x < tile.meta.x || x >= tile.meta.x + size || z < tile.meta.z || z >= tile.meta.z + size) return;
    const verts = buildingAt(mesh, x, z);
    if (verts.length) move(mesh, verts);
  });
}

const MINOR_AVE = { x: 581.2, z: 148.0 };

const CASES: Case[] = [
  {
    check: 'buildings', kind: 'floating', what: '1221 Minor Ave (Sutton Place) hung 0.32 m over its lowest ground', source: 'FloatingBuildings fix, Nov 2026',
    at: () => MINOR_AVE, radius: 40,
    run(world) {
      editBuilding(world, MINOR_AVE.x, MINOR_AVE.z, (mesh, verts) => {
        // Its base as it was: 0.32 m over the lowest ground along its walls (91.74 then, base 92.06).
        let bottom = Infinity;
        for (const v of verts) bottom = Math.min(bottom, mesh.pos[v * 3 + 1]);
        const foot = new Set(verts.filter((v) => mesh.pos[v * 3 + 1] < bottom + 0.01));
        let low = Infinity;
        for (let i = 0; i < mesh.idx.length; i += 3) {
          for (let k = 0; k < 3; k++) {
            const a = mesh.idx[i + k], b = mesh.idx[i + ((k + 1) % 3)];
            if (!foot.has(a) || !foot.has(b)) continue;
            for (let t = 0; t <= 1; t += 0.05) low = Math.min(low, world.terrain.at(mesh.pos[a * 3] + (mesh.pos[b * 3] - mesh.pos[a * 3]) * t, mesh.pos[a * 3 + 2] + (mesh.pos[b * 3 + 2] - mesh.pos[a * 3 + 2]) * t));
          }
        }
        const lift = low + 0.32 - bottom;
        for (const v of verts) mesh.pos[v * 3 + 1] += lift;
      });
      return checkBuildings(world);
    },
  },
  {
    check: 'buildings', kind: 'lidar-height', what: "1221 Minor Ave at the 5-storey guess (18.7 m over its ground) the lidar sees as 10", source: '988d06a (BUILDING_LOOKS: 10 levels)', lidar: true,
    at: () => MINOR_AVE, radius: 40,
    run(world) {
      editBuilding(world, MINOR_AVE.x, MINOR_AVE.z, (mesh, verts) => {
        // The guess: 18.7 m over its mean ground (96.52 then); everything above that height comes down to it.
        const roof = 96.52 + 18.7;
        let top = -Infinity;
        for (const v of verts) top = Math.max(top, mesh.pos[v * 3 + 1]);
        for (const v of verts) if (mesh.pos[v * 3 + 1] > roof) mesh.pos[v * 3 + 1] = roof + (mesh.pos[v * 3 + 1] - top) * 0.01;
      });
      return checkBuildings(world);
    },
  },
  {
    check: 'buildings', kind: 'letters-size', what: 'a negative cap height wrapped to a 65 m em (Pike/Pine lettering)', source: '#51, fixed in 941598b',
    at: (world) => placeAt(world, 'Comet Tavern'), radius: 200,
    run(world) {
      const { x, z } = placeAt(world, 'Comet Tavern');
      let done = false;
      const edit: LetterEdit = (_tile, lines) => {
        if (done) return;
        const l = lines.find((q) => Math.hypot(q.x - x, q.z - z) < 150);
        if (l) { l.em = (65536 - 60) / 1000; done = true; }
      };
      return checkBuildings(world, edit);
    },
  },
  {
    check: 'props', kind: 'prop-in-lane', what: 'signals on their OSM junction nodes, mid-junction', source: 'c592e01 (signals moved to corners)',
    at: (world) => placeAt(world, 'Westlake Center'), radius: 600, min: 5,
    run(world) {
      const t = world.map.tables();
      const { x, z } = placeAt(world, 'Westlake Center');
      const edit: PropEdit = {
        props(props) {
          // Each signalled junction node's position, from the roads ending at it.
          const seen = new Set<number>();
          for (let r = 0; r < t.streets.count; r++) {
            for (const end of [0, 1]) {
              const node = t.traffic.endNode[r * 2 + end];
              if (node < 0 || !t.traffic.signal[node] || seen.has(node)) continue;
              const line = world.roads.lines.find((l) => l.id === r);
              if (!line?.hint) continue;
              const i = end ? line.pts.length / 2 - 1 : 0;
              const px = line.pts[i * 2], pz = line.pts[i * 2 + 1];
              if (Math.hypot(px - x, pz - z) > 600) continue;
              seen.add(node);
              props.push({ what: 'signal (OSM node)', x: px, y: line.hint[i], z: pz });
            }
          }
        },
      };
      return checkProps(world, edit);
    },
  },
  {
    check: 'props', kind: 'canopy-deck', what: 'a tree on the bank under the Aurora approach growing through it, by the Troll', source: 'parks deck probe (Aurora over the Fremont Troll)',
    at: (world) => placeAt(world, 'Fremont Troll'), radius: 80,
    run(world) {
      const troll = placeAt(world, 'Fremont Troll');
      const edit: PropEdit = {
        canopies(canopies) {
          // The street index skipped bridges, so the bank under the deck got trees of the park's sizes.
          const g = world.terrain.at(troll.x, troll.z);
          canopies.push({ x: troll.x, z: troll.z, r: 5, base: g + 3, top: g + 16 });
        },
      };
      return checkProps(world, edit);
    },
  },
  {
    check: 'props', kind: 'post-deck', what: "a freeway light on I-5's shoulder under Pike St's deck, its head through the deck", source: 'PikeLid (lights under the street spanning the freeway)',
    at: (world) => pikeDeck(world), radius: 10,
    run(world) {
      const deck = pikeDeck(world);
      const edit: PropEdit = {
        // The freeway's light stood at the freeway's level, 6 m under the deck: the pole reached through it.
        props(props) { props.push({ what: 'lamp', x: deck.x, y: deck.y - 6, z: deck.z, top: deck.y + 3 }); },
      };
      return checkProps(world, edit);
    },
  },
  {
    check: 'props', kind: 'walk-on-freeway', what: "sidewalks on I-5's shoulder before closeSidewalks", source: '#52',
    at: () => ({ x: 400, z: -1400 }), radius: 2500, min: 3,
    run(world) {
      return checkProps(world, { walkClosed: (closed) => closed.fill(0) });
    },
  },
  {
    check: 'places', kind: 'place-unreachable', what: 'a stop whose every way in is cut', source: 'synthetic',
    at: (world) => placeAt(world, 'Gum Wall'), radius: 5,
    run(world) {
      const { node } = placeAt(world, 'Gum Wall');
      const edit: PlaceEdit = { hops: (first, next) => { for (let a = 0; a < first.length - 1; a++) for (let e = first[a]; e < first[a + 1]; e++) if (next[e] === node) next[e] = a; return next; } };
      return checkPlaces(world, edit);
    },
  },
  {
    check: 'places', kind: 'place-shared', what: 'two places on one stop', source: 'synthetic',
    at: (world) => placeAt(world, 'Gum Wall'), radius: 5,
    run(world) {
      const { node } = placeAt(world, 'Gum Wall');
      return checkPlaces(world, { places: (places) => { places.find((p) => p.name === 'Pike Place Market')!.node = node; } });
    },
  },
  {
    check: 'water', kind: 'water-open', what: 'an upland lake drawn beside a road with no collider and no water sensor (Green Lake on the streaming branch)', source: 'synthetic (Green Lake is outside main\'s map)',
    at: (world) => placeAt(world, 'Cal Anderson Park'), radius: 60,
    run(world) {
      const { x, z } = placeAt(world, 'Cal Anderson Park');
      const pond: WaterBody = { name: 'pond', level: world.terrain.at(x, z) + 3, covers: (px, pz) => Math.hypot(px - x, pz - z) > 8 && Math.hypot(px - x, pz - z) < 40 };
      return checkWater(world, [...waterBodies(world), pond]);
    },
  },
];

export async function runRecall(base: World, only?: string[]): Promise<number> {
  console.log('\nrecall: each historical defect put back, and whether its check finds it\n');
  const rows: string[] = [];
  let missed = 0;
  const cases = CASES.filter((c) => (!only || only.includes(c.check)) && (!c.lidar || base.buildingsBin));
  for (const c of cases) {
    const clean = loadWorld(base.map, base.buildingsBin);
    const spot = c.at(clean);
    const focus = { x: spot.x, z: spot.z, r: c.radius + 300 };
    clean.focus = focus;
    const before = await runClean(clean, c.check);
    const edited = loadWorld(base.map, base.buildingsBin);
    edited.focus = focus;
    const after = await c.run(edited);
    const near = (f: Finding) => f.kind === c.kind && Math.hypot(f.x - spot.x, f.z - spot.z) <= c.radius;
    const fresh = after.filter((f) => near(f) && !before.some((b) => near(b) && Math.hypot(b.x - f.x, b.z - f.z) < 3 && b.severity === f.severity));
    const caught = fresh.length >= (c.min ?? 1);
    if (!caught) missed++;
    const worst = fresh.sort((a, b) => Math.abs(b.value) - Math.abs(a.value))[0];
    rows.push(`${caught ? 'caught' : 'MISSED'}  ${c.kind.padEnd(18)} ${c.what} [${c.source}]: ${fresh.length} new finding(s)${worst ? `, worst ${worst.severity} ${worst.value.toFixed(2)} ${worst.unit} at ${Math.round(worst.x)},${Math.round(worst.z)}` : ''}`);
    console.log(rows[rows.length - 1]);
  }
  console.log(`\nrecall: ${cases.length - missed} of ${cases.length} cases caught`);
  return missed ? 1 : 0;
}

/** The unedited map's findings for a case's check, around the case. */
function runClean(world: World, check: string): Finding[] | Promise<Finding[]> {
  if (check === 'buildings') return checkBuildings(world);
  if (check === 'props') return checkProps(world);
  if (check === 'water') return checkWater(world);
  return checkPlaces(world);
}
