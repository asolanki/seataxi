/**
 * Facade zones (scripts/data/facades/, scripts/lib/facades.ts).
 *
 *   pnpm facades fetch <zone>   King County parcels over the zone's box, and the lidar of every
 *                               piece they cut its outlines into → <zone>.parcels.json (committed:
 *                               the build reads it, nothing is fetched at build time)
 *   pnpm facades report [zone]  per zone: outlines, pieces, records, and the buildings without one
 *
 * The lidar reading reuses the building fetch's (buildingfetch.ts): the King County 2021 3DEP point
 * cloud, its nodes cached under data/cache/buildings/.
 */
import { writeFileSync } from 'node:fs';
import { lidar, type Target } from './lib/buildingfetch.ts';
import { BUILDINGS_FILE, BuildingIndex, decodeBuildings, ringCentroid } from './lib/buildingdata.ts';
import { collectFootprints, type Footprint } from './lib/city.ts';
import { loadFacades, piecesToMeasure, splitOutlines, type FacadeZone, type ParcelFile } from './lib/facades.ts';
import { loadOsm, pointInRing, project, signedArea, unproject } from './lib/mapdata.ts';
import { readFileSync, existsSync } from 'node:fs';
import { CACHE_DIR } from './area.ts';

const PARCELS = 'https://gismaps.kingcounty.gov/arcgis/rest/services/Property/KingCo_Parcels/MapServer/0/query';
const [command, zoneArg] = process.argv.slice(2);

const { zones, problems } = loadFacades();
if (problems.length) console.log(`problems:\n  ${problems.join('\n  ')}`);
const zoneOf = (name: string | undefined): FacadeZone => {
  const z = zones.find((x) => x.file === `${name}.json` || x.file === name);
  if (!z) throw new Error(`no zone ${name}: ${zones.map((x) => x.file.replace(/\.json$/, '')).join(', ')}`);
  return z;
};

async function footprints() {
  const osm = await loadOsm();
  const { outlines, parts } = collectFootprints(osm.ways, osm.relations, osm.nodes, new Map(osm.ways.map((w) => [w.id, w])));
  const file = new URL(BUILDINGS_FILE, CACHE_DIR);
  if (existsSync(file)) {
    const index = new BuildingIndex(decodeBuildings(readFileSync(file)).records, project);
    for (const f of outlines) f.data = index.find(f.outer) ?? undefined;
  }
  const hasParts = (f: Footprint) => parts.some((p) => pointInRing(...ringCentroid(p.outer), f.outer));
  return { outlines, hasParts };
}

if (command === 'fetch') {
  const zone = zoneOf(zoneArg);
  const { south, west, north, east } = zone.box;
  // A margin round the box: an outline at its edge may reach into the next lot.
  const m = 0.0004;
  const parcels: ParcelFile['parcels'] = {};
  for (let offset = 0; ; offset += 1000) {
    const q = new URLSearchParams({
      where: '1=1', geometry: `${west - m},${south - m},${east + m},${north + m}`, geometryType: 'esriGeometryEnvelope', inSR: '4326',
      spatialRel: 'esriSpatialRelIntersects', outFields: 'PIN', returnGeometry: 'true', outSR: '4326', f: 'json',
      resultOffset: String(offset), resultRecordCount: '1000',
    });
    const res = await fetch(`${PARCELS}?${q}`);
    if (!res.ok) throw new Error(`parcels: HTTP ${res.status}`);
    const json = (await res.json()) as { features: { attributes: { PIN: string }; geometry?: { rings: number[][][] } }[]; exceededTransferLimit?: boolean };
    for (const f of json.features) {
      const ring = f.geometry?.rings[0];
      if (!ring || parcels[f.attributes.PIN]) continue;
      parcels[f.attributes.PIN] = ring.slice(0, -1).map(([lon, lat]) => [Math.round(lon * 1e7) / 1e7, Math.round(lat * 1e7) / 1e7]);
    }
    if (!json.exceededTransferLimit) break;
  }
  console.log(`${zone.file}: ${Object.keys(parcels).length} parcels`);
  const parcelFile: ParcelFile = { source: `King County parcels (${PARCELS.replace(/\/query$/, '')}); lidar: USGS 3DEP (King County 2021)`, fetched: new Date().toISOString().slice(0, 10), parcels, pieces: {} };
  zone.parcels = parcelFile;
  const { outlines, hasParts } = await footprints();
  const pieces = piecesToMeasure(outlines, zone, project, hasParts);
  console.log(`${zone.file}: ${pieces.length} pieces to measure`);
  const targets: Target[] = pieces.map(({ key, ring }) => {
    const [lon, lat] = unproject(...ringCentroid(ring));
    return { key, lon, lat, ring: ring.map(([x, z]) => unproject(x, z)), tags: {}, area: Math.abs(signedArea(ring)), near: true };
  });
  const measured = await lidar(targets);
  for (const [key, mm] of measured) {
    if (!mm) continue;
    const r = (v: number) => Math.round(v * 10) / 10;
    parcelFile.pieces[key] = { ground: r(mm.ground), top: r(mm.top), level: r(mm.level), roof: mm.roof, bearing: Math.round(mm.bearing), pitch: Math.round(mm.pitch), rise: r(mm.rise) };
  }
  const out = new URL(`data/facades/${zone.file.replace(/\.json$/, '.parcels.json')}`, new URL('./', import.meta.url));
  writeFileSync(out, `${JSON.stringify(parcelFile, null, 0).replace(/("[^"]+":\[\[)/g, '\n$1').replace(/("w\d+:[^"]+":)/g, '\n$1')}\n`);
  console.log(`wrote ${out.pathname}: ${Object.keys(parcelFile.pieces).length} pieces measured`);
} else if (command === 'report') {
  const { outlines, hasParts } = await footprints();
  for (const zone of zoneArg ? [zoneOf(zoneArg)] : zones) {
    const { outlines: split, report } = splitOutlines(outlines.map((f) => ({ ...f })), [zone], project, hasParts);
    console.log(`${zone.file}: ${report.outlines} outlines, ${report.split} cut into ${report.pieces} buildings, ${report.recorded} recorded`);
    const missing = split.filter((f) => f.facade && !f.facade.record);
    for (const f of missing) {
      const [x, z] = ringCentroid(f.outer);
      const height = f.data ? Math.round((f.data.top - f.data.ground) * 10) / 10 : null;
      console.log(`  no record: ${f.facade!.key} ${f.tags.name ?? ''} ${f.tags['addr:housenumber'] ?? ''} ${f.tags['addr:street'] ?? ''} at (${Math.round(x)}, ${Math.round(z)}), ${Math.round(Math.abs(signedArea(f.outer)))} m², lidar ${height} m`);
    }
    const stale = Object.keys(zone.buildings).filter((k) => !report.keys.includes(k));
    for (const k of stale) console.log(`  record matches no building: ${k} (${zone.buildings[k].name})`);
  }
} else {
  console.log('usage: pnpm facades fetch <zone> | report [zone]');
  process.exit(2);
}
