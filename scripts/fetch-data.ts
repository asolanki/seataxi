/**
 * Downloads raw map inputs into data/cache:
 *  - osm.json: streets, buildings, parks, water and piers from OpenStreetMap (Overpass API)
 *  - dem.tif:  ~1 m bare-earth elevation from USGS 3DEP, in EPSG:4326, float32 meters (NAVD88)
 * Run: pnpm map:fetch
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { AREA, CACHE_DIR } from './area.ts';

const M_PER_DEG_LAT = 111_200;
const midLat = ((AREA.north + AREA.south) / 2) * (Math.PI / 180);
const widthM = (AREA.east - AREA.west) * M_PER_DEG_LAT * Math.cos(midLat);
const heightM = (AREA.north - AREA.south) * M_PER_DEG_LAT;

async function fetchOsm(): Promise<void> {
  const bbox = `${AREA.south},${AREA.west},${AREA.north},${AREA.east}`;
  const query = `[out:json][timeout:180];
(
  way["highway"](${bbox});
  way["building"](${bbox});
  way["building:part"](${bbox});
  relation["building"](${bbox});
  way["leisure"~"^(park|garden|playground|pitch)$"](${bbox});
  relation["leisure"="park"](${bbox});
  way["landuse"~"^(grass|recreation_ground)$"](${bbox});
  way["natural"~"^(coastline|water)$"](${bbox});
  way["man_made"="pier"](${bbox});
);
out body;
>;
out skel qt;`;
  const res = await fetch('https://overpass-api.de/api/interpreter', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'seataxi-map-builder/0.1' },
    body: new URLSearchParams({ data: query }),
  });
  if (!res.ok) throw new Error(`Overpass ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const text = await res.text();
  await writeFile(new URL('osm.json', CACHE_DIR), text);
  console.log(`osm.json: ${(text.length / 1e6).toFixed(1)} MB, ${JSON.parse(text).elements.length} elements`);
}

async function fetchDem(): Promise<void> {
  const params = new URLSearchParams({
    bbox: `${AREA.west},${AREA.south},${AREA.east},${AREA.north}`,
    bboxSR: '4326',
    imageSR: '4326',
    size: `${Math.round(widthM)},${Math.round(heightM)}`,
    format: 'tiff',
    pixelType: 'F32',
    interpolation: 'RSP_BilinearInterpolation',
    f: 'image',
  });
  const url = `https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage?${params}`;
  const res = await fetch(url);
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok || !type.includes('tif')) throw new Error(`3DEP ${res.status} ${type}: ${(await res.text()).slice(0, 300)}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await writeFile(new URL('dem.tif', CACHE_DIR), buf);
  console.log(`dem.tif: ${(buf.length / 1e6).toFixed(1)} MB, ${Math.round(widthM)}x${Math.round(heightM)} px`);
}

await mkdir(CACHE_DIR, { recursive: true });
await Promise.all([fetchOsm(), fetchDem()]);
