
import { loadOsm, project } from './scripts/lib/mapdata.ts';
const osm = await loadOsm();
const [cx, cz, r] = process.argv.slice(2).map(Number);
for (const w of osm.ways) {
  if (!w.tags.highway) continue;
  const pts = w.nodes.map((n) => osm.nodes.get(n)).filter(Boolean) as [number, number][];
  if (!pts.some(([x, z]) => Math.hypot(x - cx, z - cz) < r)) continue;
  const t = w.tags;
  console.log(w.id, JSON.stringify({ h: t.highway, n: t.name, ref: t.ref, br: t.bridge, tu: t.tunnel, lay: t.layer, cov: t.covered, lanes: t.lanes, ow: t.oneway, dref: t['destination:ref'], dst: t.destination }), pts.map(([x, z]) => `${x.toFixed(0)},${z.toFixed(0)}`).join(' '));
}
