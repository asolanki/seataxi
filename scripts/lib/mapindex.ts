/**
 * The streamed map's index, written by the map build (scripts/build-map.ts), of the core alone or
 * joined with lattice squares (scripts/area.ts MAP_AREAS): the whole-map overview
 * rasters and the route backbone in map.bin, and the 2 km district blobs (street tables, local
 * route graph) under districts/. A joined map's first drive stays the core's: the squares' share
 * of the overview and of the backbone's cliques rides in areas.bin, fetched after the first frame.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { type BinWriter, floatPlanes, packBits, packDeltas, stamped } from './binpack.ts';
import { packDistrict, partitionRoutes, planarPairs, planDistricts, splitRoads } from './districts.ts';
import { buildTables, type TablesInput } from './tables.ts';
import type { RouteGraphData } from '../../src/routing.ts';

/** The whole-map overview rasters, all on one 16 m lattice (see build-map.ts COARSE_CELL). */
export interface Overview {
  /** Coarse heights: quantized heights / COARSE_STEP, row-major. */
  coarse: Uint16Array;
  /** Ground class, one byte per sample (2 bits used). */
  ground: Uint8Array;
  /** Shoreline heights, one byte per sample. */
  shore: Uint8Array;
}

/** Part of a raster in its own cells: first column and row, columns, rows. */
export type Crop = [c0: number, r0: number, cols: number, rows: number];

/** A joined map's overview split: map.bin carries each raster's crop over the core, areas.bin the rest. */
export interface OverviewSplit {
  later: BinWriter;
  /** Each raster's row length. */
  cols: Record<keyof Overview, number>;
  crops: Record<keyof Overview, Crop>;
}

/** A raster's crop, and the whole raster with the crop zeroed (areas.bin's share). */
function cut<T extends Uint8Array | Uint16Array>(values: T, cols: number, [c0, r0, w, h]: Crop): { crop: T; rest: T } {
  const crop = values.slice(0, w * h) as T;
  const rest = values.slice() as T;
  for (let r = 0; r < h; r++) {
    const at = (r0 + r) * cols + c0;
    crop.set(values.subarray(at, at + w), r * w);
    rest.fill(0, at, at + w);
  }
  return { crop, rest };
}

/** Add the overview rasters to map.bin (and a joined map's rest to areas.bin) in the order the page reads them. */
export function packOverview(core: BinWriter, overview: Overview, split?: OverviewSplit) {
  const part = <T extends Uint8Array | Uint16Array>(name: keyof Overview, values: T) => {
    if (!split) return { first: values, later: null };
    const { crop, rest } = cut(values, split.cols[name], split.crops[name]);
    return { first: crop, later: rest };
  };
  const coarse = part('coarse', overview.coarse);
  const ground = part('ground', overview.ground);
  const shore = part('shore', overview.shore);
  const first = packDeltas(coarse.first);
  core.add('heights', first.data, first.packed);
  core.add('ground', packBits(ground.first, 2));
  core.add('shore', shore.first);
  if (split) {
    const later = packDeltas(coarse.later!);
    split.later.add('heights', later.data, later.packed);
    split.later.add('ground', packBits(ground.later!, 2));
    split.later.add('shore', shore.later!);
  }
  return { coarseBytes: first.data };
}

/**
 * The cliques of the districts `take` picks, in district order: a presence bitmask over their
 * n x n matrices and the kept entries' exact seconds and metres as Float64 byte planes.
 */
export function packCliques(cliques: readonly { cost: ArrayLike<number>; length: ArrayLike<number> }[], take: (district: number) => boolean) {
  const costs: number[] = [];
  const lengths: number[] = [];
  const bits: number[] = [];
  cliques.forEach((c, k) => {
    if (!take(k)) return;
    for (let e = 0; e < c.cost.length; e++) {
      const on = Number.isFinite(c.cost[e]);
      bits.push(on ? 1 : 0);
      if (on) { costs.push(c.cost[e]); lengths.push(c.length[e]); }
    }
  });
  return { mask: packBits(Uint8Array.from(bits), 1), cost: floatPlanes(Float64Array.from(costs)), length: floatPlanes(Float64Array.from(lengths)) };
}

export interface DistrictEntry { id: string; i: number; j: number; bytes: number; first: number; count: number }

/**
 * Cut the street network, its tables and the route graph into 2 km districts: write every
 * district's blob (and its gzip sibling) to `dir`, and the backbone (transit positions, speeds,
 * districts, the cross-district hops and every district's shortcut clique) into map.bin. With
 * `split` (a joined map), only the cliques of districts meeting the core's rect ride in map.bin;
 * the others go to areas.bin (`route.deferred`).
 */
export async function writeDistricts(
  dir: URL,
  core: BinWriter,
  graph: RouteGraphData,
  places: { name: string; node: number }[],
  input: TablesInput,
  split?: { later: BinWriter; core: { x0: number; z0: number; x1: number; z1: number } },
) {
  const plan = planDistricts(graph, input.streets);
  const parts = partitionRoutes(graph, places, plan);
  const tables = buildTables(input, plan);
  const districtRoads = splitRoads(input.streets, plan);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const list: DistrictEntry[] = [];
  let gzTotal = 0;
  let roads = 0;
  for (let k = 0; k < plan.list.length; k++) {
    const { id, i, j } = plan.list[k];
    const range = parts.backbone.districts[k];
    const payload = stamped(packDistrict(tables, plan, k, districtRoads[k], parts.overlays[k], parts.overlayCm[k]));
    const gz = gzipSync(payload, { level: 9 });
    await writeFile(new URL(`${id}.bin`, dir), payload);
    await writeFile(new URL(`${id}.bin.gz`, dir), gz);
    list.push({ id, i, j, bytes: gz.length, first: range.first, count: range.count });
    gzTotal += gz.length;
    roads += districtRoads[k].length;
  }
  // Half the clique entries are pruned (a detour through another member beats them), so the
  // cliques ship as a presence bitmask over the concatenated n x n matrices plus the kept entries'
  // exact seconds and metres (Float64 byte planes): a jump costs to the bit what the same streets
  // cost the whole-graph search, so routes and fares never depend on what is loaded. A joined
  // map's deferred districts get a mask and entries of their own, in areas.bin.
  const { backbone } = parts;
  const meets = (d: { i: number; j: number }) => {
    if (!split) return true;
    const x0 = plan.x0 + d.i * plan.size;
    const z0 = plan.z0 + d.j * plan.size;
    const r = split.core;
    return x0 < r.x1 && x0 + plan.size > r.x0 && z0 < r.z1 && z0 + plan.size > r.z0;
  };
  const deferred = plan.list.flatMap((d, k) => (meets(d) ? [] : [k]));
  const first = packCliques(backbone.cliques, (k) => !deferred.includes(k));
  const later = split && deferred.length ? packCliques(backbone.cliques, (k) => deferred.includes(k)) : null;
  const route = {
    transit: backbone.speed.length,
    pos: core.addDeltas('route.pos', parts.transitCm),
    speed: core.add('route.speed', backbone.speed),
    district: core.add('route.district', backbone.district),
    cross: core.addDeltas('route.cross', planarPairs(backbone.cross)),
    mask: core.add('route.mask', first.mask),
    cost: core.add('route.cost', first.cost),
    length: core.add('route.length', first.length),
    ...(later && {
      deferred: {
        districts: deferred,
        mask: split!.later.add('route.mask', later.mask),
        cost: split!.later.add('route.cost', later.cost),
        length: split!.later.add('route.length', later.length),
      },
    }),
  };
  return {
    meta: { size: plan.size, x0: plan.x0, z0: plan.z0, cols: plan.cols, rows: plan.rows, roads: input.streets.roads.length, kinds: tables.kinds, list },
    route,
    places: parts.places,
    summary: `${parts.summary}\n${tables.summary}${later ? `\nareas: ${deferred.length} of ${plan.list.length} districts' cliques ride in areas.bin` : ''}`,
    gzTotal,
    roads,
  };
}
