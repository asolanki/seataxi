/**
 * The streamed map's index, written the same way by a whole-map build (scripts/build-map.ts) and
 * by a metro join of cell builds (scripts/metro-build.ts `assemble`): the whole-map overview
 * rasters and the route backbone in map.bin, and the 2 km district blobs (street tables, local
 * route graph) under districts/.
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

/** Add the overview rasters to map.bin in the order the page reads them. */
export function packOverview(core: BinWriter, overview: Overview) {
  const coarse = packDeltas(overview.coarse);
  core.add('heights', coarse.data, coarse.packed);
  core.add('ground', packBits(overview.ground, 2));
  core.add('shore', overview.shore);
  return { coarseBytes: coarse.data };
}

export interface DistrictEntry { id: string; i: number; j: number; bytes: number; first: number; count: number }

/**
 * Cut the street network, its tables and the route graph into 2 km districts: write every
 * district's blob (and its gzip sibling) to `dir`, and the backbone (transit positions, speeds,
 * districts, the cross-district hops and every district's shortcut clique) into map.bin.
 */
export async function writeDistricts(
  dir: URL,
  core: BinWriter,
  graph: RouteGraphData,
  places: { name: string; node: number }[],
  input: TablesInput,
) {
  const plan = planDistricts(graph, input.streets);
  const split = partitionRoutes(graph, places, plan);
  const tables = buildTables(input, plan);
  const districtRoads = splitRoads(input.streets, plan);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const list: DistrictEntry[] = [];
  let gzTotal = 0;
  let roads = 0;
  for (let k = 0; k < plan.list.length; k++) {
    const { id, i, j } = plan.list[k];
    const range = split.backbone.districts[k];
    const payload = stamped(packDistrict(tables, plan, k, districtRoads[k], split.overlays[k], split.overlayCm[k]));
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
  // cost the whole-graph search, so routes and fares never depend on what is loaded.
  const { backbone } = split;
  const costs: number[] = [];
  const lengths: number[] = [];
  const cliqueBits: number[] = [];
  for (const c of backbone.cliques) {
    for (let k = 0; k < c.cost.length; k++) {
      const on = Number.isFinite(c.cost[k]);
      cliqueBits.push(on ? 1 : 0);
      if (on) { costs.push(c.cost[k]); lengths.push(c.length[k]); }
    }
  }
  const route = {
    transit: backbone.speed.length,
    pos: core.addDeltas('route.pos', split.transitCm),
    speed: core.add('route.speed', backbone.speed),
    district: core.add('route.district', backbone.district),
    cross: core.addDeltas('route.cross', planarPairs(backbone.cross)),
    mask: core.add('route.mask', packBits(Uint8Array.from(cliqueBits), 1)),
    cost: core.add('route.cost', floatPlanes(Float64Array.from(costs))),
    length: core.add('route.length', floatPlanes(Float64Array.from(lengths))),
  };
  return {
    meta: { size: plan.size, x0: plan.x0, z0: plan.z0, cols: plan.cols, rows: plan.rows, roads: input.streets.roads.length, kinds: tables.kinds, list },
    route,
    places: split.places,
    summary: `${split.summary}\n${tables.summary}`,
    gzTotal,
    roads,
  };
}
