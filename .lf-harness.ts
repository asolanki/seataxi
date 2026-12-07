// Throwaway: the road stages of build-map.ts, dumping roads in boxes before/after carving.
import { writeFileSync } from 'node:fs';
import { buildTerrain, lakeLevelRings, ringMask, sampleGrid, SEABED, waterHoles, loadOsm } from './scripts/lib/mapdata.ts';
import { buildRoads, carveRoads, groundBridges, moveRoadbeds, parkRings, sinkCoveredFreeway, spanCovers } from './scripts/lib/streets.ts';
import { buildTubes, raiseLids } from './scripts/lib/structures.ts';

const boxes = (process.env.BOXES ?? '250,-5,90').split(';').map((b) => b.split(',').map(Number));
const inBox = (x: number, z: number) => boxes.some(([cx, cz, r]) => Math.abs(x - cx) < r && Math.abs(z - cz) < r);
const osm = await loadOsm();
const terrain = await buildTerrain();
const natural = terrain.slice();
const lakes = lakeLevelRings(osm, terrain);
const lakeCells = ringMask(lakes);
const lakeHoles = ringMask(waterHoles(osm));
for (let k = 0; k < terrain.length; k++) if (lakeCells[k] && !lakeHoles[k]) terrain[k] = SEABED;
const byId = new Map(osm.ways.map((w) => [w.id, w]));
const parks = parkRings(osm.ways, osm.relations, byId, osm.nodes);
const tubes = buildTubes(osm.ways, osm.nodes, parks);
const underground = new Set(tubes.map((t) => t.way));
const roads = buildRoads(osm.ways, osm.nodes).filter((r) => !underground.has(r.way));
moveRoadbeds(terrain, roads);
const lids = raiseLids(terrain, tubes, roads);
const preSink = terrain.slice();
const sunk = sinkCoveredFreeway(roads, terrain);
console.log(`sunk ${sunk.cells} cells up to ${sunk.maxCut.toFixed(1)} @ ${sunk.at}`);
spanCovers(roads, sunk.cut);
groundBridges(roads, terrain);
const postSink = terrain.slice();
carveRoads(terrain, roads, lids.locked, lids.tubes);
const out = roads
  .filter((r) => r.pts.some(([x, z]) => inBox(x, z)))
  .map((r) => ({
    id: r.way.id, name: r.name, hw: r.way.tags.highway, ref: r.way.tags.ref, bridge: r.bridge, cover: !!r.overCover, layer: r.layer, width: r.width,
    pts: r.pts.map(([x, z], i) => [+x.toFixed(2), +z.toFixed(2), +(r.heights[i] ?? NaN).toFixed(3), +sampleGrid(natural, x, z).toFixed(3), +sampleGrid(preSink, x, z).toFixed(3), +sampleGrid(postSink, x, z).toFixed(3), +sampleGrid(terrain, x, z).toFixed(3)]),
  }));
writeFileSync(process.env.OUT ?? '/tmp/lf-harness.json', JSON.stringify(out));
console.log(`${out.length} roads`);
