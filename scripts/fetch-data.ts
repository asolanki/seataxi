/**
 * Downloads raw map inputs into data/cache:
 *  - osm.json: streets, buildings, parks, water, trees, signals, railway and
 *              points of interest from OpenStreetMap (Overpass API)
 *  - dem-{i}.tif + dem.json: ~1 m bare-earth elevation from USGS 3DEP, EPSG:4326,
 *              float32 meters (NAVD88), in a 2x2 tile grid (the export endpoint
 *              clamps very large requests, so we tile).
 * Run: pnpm map:fetch
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { AREA, CACHE_DIR } from './area.ts';
import { M_PER_DEG_LAT, M_PER_DEG_LON } from './lib/mapdata.ts';

const TILES = 2;
const widthM = (AREA.east - AREA.west) * M_PER_DEG_LON;
const heightM = (AREA.north - AREA.south) * M_PER_DEG_LAT;

async function fetchOsm(): Promise<void> {
  const bbox = `${AREA.south},${AREA.west},${AREA.north},${AREA.east}`;
  const query = `[out:json][timeout:300];
(
  way["highway"](${bbox});
  way["railway"~"monorail|light_rail|rail|subway"](${bbox});
  node["railway"~"station|monorail"](${bbox});
  way["building"](${bbox});
  way["building:part"](${bbox});
  relation["building"](${bbox});
  way["leisure"~"^(park|garden|playground|pitch)$"](${bbox});
  relation["leisure"="park"](${bbox});
  way["landuse"~"^(grass|recreation_ground|cemetery|forest|meadow)$"](${bbox});
  way["natural"~"^(coastline|water|wood|scrub)$"](${bbox});
  relation["natural"="water"](${bbox});
  way["man_made"~"^(pier|breakwater)$"](${bbox});
  node["natural"="tree"](${bbox});
  node["highway"~"^(traffic_signals|crossing|street_lamp|stop|give_way)$"](${bbox});
  node["amenity"~"^(bench|bicycle_parking|bus_stop|drinking_water|shelter|fountain|parking)$"](${bbox});
  node["tourism"~"^(artwork|attraction|viewpoint|museum|gallery)$"](${bbox});
  way["tourism"~"^(artwork|attraction|museum)$"](${bbox});
  node["historic"](${bbox});
  way["historic"](${bbox});
  node["man_made"~"^(tower|mast|monitoring_station)$"](${bbox});
);
out body;
>;
out skel qt;`;
  const res = await fetch('https://overpass-api.de/api/interpreter', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'seataxi-map-builder/0.2' },
    body: new URLSearchParams({ data: query }),
  });
  if (!res.ok) throw new Error(`Overpass ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const text = await res.text();
  await writeFile(new URL('osm.json', CACHE_DIR), text);
  console.log(`osm.json: ${(text.length / 1e6).toFixed(1)} MB, ${JSON.parse(text).elements.length} elements`);
}

async function fetchDem(): Promise<void> {
  const tiles: { file: string; bbox: [number, number, number, number] }[] = [];
  const jobs: Promise<void>[] = [];
  for (let j = 0; j < TILES; j++) {
    for (let i = 0; i < TILES; i++) {
      const west = AREA.west + ((AREA.east - AREA.west) * i) / TILES;
      const east = AREA.west + ((AREA.east - AREA.west) * (i + 1)) / TILES;
      const north = AREA.north - ((AREA.north - AREA.south) * j) / TILES;
      const south = AREA.north - ((AREA.north - AREA.south) * (j + 1)) / TILES;
      const file = `dem-${j}${i}.tif`;
      tiles.push({ file, bbox: [west, south, east, north] });
      jobs.push(
        withRetry(file, async () => {
          const params = new URLSearchParams({
            bbox: `${west},${south},${east},${north}`,
            bboxSR: '4326',
            imageSR: '4326',
            size: `${Math.round(widthM / TILES)},${Math.round(heightM / TILES)}`,
            format: 'tiff',
            pixelType: 'F32',
            interpolation: 'RSP_BilinearInterpolation',
            f: 'image',
          });
          const url = `https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage?${params}`;
          const res = await fetch(url);
          const type = res.headers.get('content-type') ?? '';
          if (!res.ok || !type.includes('tif')) throw new Error(`3DEP ${file} ${res.status} ${type}: ${(await res.text()).slice(0, 200)}`);
          const buf = Buffer.from(await res.arrayBuffer());
          await writeFile(new URL(file, CACHE_DIR), buf);
          console.log(`${file}: ${(buf.length / 1e6).toFixed(1)} MB`);
        }),
      );
    }
  }
  await Promise.all(jobs);
  await writeFile(new URL('dem.json', CACHE_DIR), JSON.stringify({ tiles }));
}

/** 3DEP and Overpass both fail transiently; retry a few times before giving up. */
async function withRetry<T>(what: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= 4) throw err;
      console.log(`${what} failed (${(err as Error).message.slice(0, 80)}); retrying ${attempt}/3`);
      await new Promise((r) => setTimeout(r, 3000 * attempt));
    }
  }
}

await mkdir(CACHE_DIR, { recursive: true });
const which = process.env.MAP_FETCH ?? 'both';
const jobs: Promise<void>[] = [];
if (which !== 'dem') jobs.push(withRetry('overpass', fetchOsm));
if (which !== 'osm') jobs.push(withRetry('3dep', fetchDem));
await Promise.all(jobs);
