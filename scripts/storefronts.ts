/**
 * Storefront report, per zone (scripts/data/storefronts/<zone>.json): which businesses land on
 * which wall, the match rate (per named block too), how the records are sourced, and which
 * records are stale (OSM re-surveyed since), renamed or orphaned. Reads data/cache/osm.json only
 * (no map build).
 *
 *   pnpm storefronts                        # every zone
 *   pnpm storefronts --zone pike-pine       # one zone (its file name)
 *   pnpm storefronts --json /tmp/f.json     # frontages and misses as JSON
 *   pnpm storefronts --sheet pike-pine [out.html]
 *       # review sheet: every traced sign's art beside its source crop (default /tmp/storefronts-<zone>.html)
 */
import { existsSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { collectFootprints } from './lib/city.ts';
import { loadOsm } from './lib/mapdata.ts';
import { parsePath } from './lib/storefrontart.ts';
import { loadZones, looksOf, matchOverrides, type SignRecord, type Zone } from './lib/storefrontkit.ts';
import type { Look } from './lib/signlook.ts';
import { builtUp, collectBusinesses, frontageHosts, matchFrontages, namedStreets, streetKey, type Business } from './lib/storefronts.ts';

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const looks = loadZones();
const sheetZone = arg('--sheet');
if (sheetZone) {
  const zone = looks.zones.find((z) => z.file === `${sheetZone}.json` || z.zone === sheetZone);
  if (!zone) throw new Error(`no zone ${sheetZone}: ${looks.zones.map((z) => z.file).join(', ')}`);
  const out = process.argv[process.argv.indexOf('--sheet') + 2] ?? `/tmp/storefronts-${zone.file.replace(/\.json$/, '')}.html`;
  await writeFile(out, reviewSheet(zone, await mapillaryImages(zone)));
  console.log(`review sheet: ${out}`);
  process.exit(0);
}

const osm = await loadOsm();
const byId = new Map(osm.ways.map((w) => [w.id, w]));
const { outlines, parts } = collectFootprints(osm.ways, osm.relations, osm.nodes, byId);
const only = arg('--zone');
const zones = looks.zones.filter((z) => !only || z.file === `${only}.json` || z.zone === only);
const businesses = collectBusinesses(osm, looks.zones);
const { frontages, unmatched, skipped } = matchFrontages(businesses, frontageHosts(outlines, parts), namedStreets(osm), matchOverrides(looks.records));
const own = (b: Business, street: string) => !b.street || streetKey(b.street) === street;
const pct = (a: number, b: number) => `${a}/${b} (${((a / Math.max(1, b)) * 100).toFixed(0)}%)`;
const byKey = new Map(businesses.map((b) => [b.key, b]));
const lookMap = looksOf(frontages, looks.records, undefined, builtUp([...outlines, ...parts]));
/** What a shown sign was read from: the street photo, the business's branding, or derived (signlook.ts). */
const basisOf = (zone: Zone, l: Look, s: SignRecord) => {
  if (l.derived) return s.basis === 'brand' ? 'brand' : 'derived';
  if (s.basis) return s.basis;
  const src = zone.sources[s.src];
  return s.art?.length || src?.mapillary || src?.image || /mapillary|wikimedia/.test(src?.url ?? '') ? 'photo' : 'brand';
};
const tally = (xs: string[]) => [...xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ');

for (const zone of zones) {
  const inZone = (b: Business) => b.zone === zone.zone;
  const all = businesses.filter((b) => inZone(b) && !skipped.some((s) => s.business === b));
  const fronted = frontages.filter((f) => inZone(f.business));
  const onOwn = fronted.filter((f) => own(f.business, f.run.street));
  const signs = Object.values(zone.records).flatMap((r) => r.signs ?? []);
  const traced = (s: SignRecord, source: string) => !!s.art?.length && s.artSource === source;
  console.log(`zone ${zone.zone} (${zone.file}): ${all.length} businesses (${skipped.filter((s) => inZone(s.business)).length} duplicate OSM points skipped)`);
  console.log(`  on a frontage ${pct(fronted.length, all.length)}; on their own addr:street ${pct(onOwn.length, all.length)}; ` +
    `${all.filter((b) => zone.records[b.key]).length} with look records`);
  console.log(`  ${signs.length} signs: ${signs.filter((s) => traced(s, 'logo')).length} traced from logos, ${signs.filter((s) => traced(s, 'photo')).length} from photos, ` +
    `${signs.filter((s) => !s.art?.length).length} lettered`);
  for (const block of zone.blocks ?? []) {
    const inBlock = (b: Business) => streetKey(b.street) === streetKey(block.street) && b.number >= block.from && b.number <= block.to;
    const here = all.filter(inBlock);
    const hit = onOwn.filter((f) => inBlock(f.business));
    const recorded = here.filter((b) => zone.records[b.key]);
    console.log(`  block ${block.name}: ${pct(hit.length, here.length)} matched, ${recorded.length} with records, ` +
      `${recorded.filter((b) => zone.records[b.key].signs?.some((s) => s.art?.length)).length} traced`);
    const shown = fronted.filter((f) => inBlock(f.business)).map((f) => lookMap.get(f)!);
    const shownSigns = shown.flatMap((l) => l.signs.map((s) => ({ l, s })));
    if (shownSigns.length) {
      console.log(`    signs: ${tally(shownSigns.map(({ s }) => s.kind))}${shown.some((l) => l.awning?.valance) ? `, valance ${shown.filter((l) => l.awning?.valance).length}` : ''}; ` +
        `read from: ${tally(shownSigns.map(({ l, s }) => basisOf(zone, l, s)))}`);
    }
    for (const u of unmatched.filter((v) => inBlock(v.business))) console.log(`    miss: ${u.business.name} (${u.business.key}): ${u.reason}`);
  }
  const reasons = new Map<string, number>();
  for (const u of unmatched.filter((v) => inZone(v.business))) {
    const reason = u.reason.replace(/ on .*$/, ' on its own street');
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  console.log('  unmatched or off their street:', Object.fromEntries(reasons));
  // Freshness: a record is stale once OSM re-surveys the business after the record was checked.
  for (const [key, record] of Object.entries(zone.records)) {
    const b = byKey.get(key);
    if (!b) console.log(`  record ${key} (${record.name}): no such business in OSM any more`);
    else if (b.zone !== zone.zone) console.log(`  record ${key} (${record.name}): the business is in zone ${b.zone}`);
    else if (b.name !== record.name) console.log(`  record ${key}: OSM now calls it ${b.name}, the record says ${record.name}`);
    else if (b.checked > record.checked) console.log(`  record ${key} (${record.name}): OSM re-surveyed ${b.checked}, record checked ${record.checked}`);
  }
}
for (const p of looks.problems) console.log(`record problem: ${p}`);

// Sign looks, city-wide: how many distinct signs a passer-by sees (type, type style, board, ink,
// lighting, case), now and with the old rule (every business without recorded signs on one plain board).
const signature = (l: Look) => l.signs.map((s) => {
  const line = s.lines?.[0];
  return `${s.kind}|${line?.style ?? 'art'}|${s.board ?? ''}|${line?.colour ?? ''}|${s.lit ? 'lit' : ''}${line?.neon || s.kind === 'neon' ? 'neon' : ''}|${line && line.text === line.text.toUpperCase() ? 'caps' : ''}`;
}).join('+') + (l.awning?.valance ? `+valance|${l.awning.colour}` : '');
const now = new Set([...lookMap.values()].map(signature));
const before = new Set([...lookMap.values()].map((l) => (l.derived ? 'fallback board' : signature(l))));
const derivedCount = [...lookMap.values()].filter((l) => l.derived).length;
// Neighbours on one wall showing the same template (sign type, type style, board).
const walls = new Map<object, typeof frontages>();
for (const f of frontages) walls.set(f.run, [...(walls.get(f.run) ?? []), f]);
let sameNow = 0;
let sameBefore = 0;
for (const list of walls.values()) {
  list.sort((a, b) => a.t0 - b.t0);
  for (let i = 1; i < list.length; i++) {
    const [a, b] = [lookMap.get(list[i - 1])!, lookMap.get(list[i])!];
    if (a.template === b.template) sameNow++;
    if ((a.derived ? 'fallback' : a.template) === (b.derived ? 'fallback' : b.template)) sameBefore++;
  }
}
console.log(`sign looks city-wide: ${now.size} distinct over ${lookMap.size} frontages (${derivedCount} derived from category and branding), ` +
  `${sameNow} neighbours sharing a template; with every unrecorded business on the one plain board: ${before.size} distinct, ${sameBefore} neighbours alike`);

const out = arg('--json');
if (out) {
  await writeFile(out, JSON.stringify({
    frontages: frontages.map((f) => ({ key: f.business.key, zone: f.business.zone, name: f.business.name, street: f.business.street, number: f.business.number, host: f.run.host, run: [f.run.ax, f.run.az, f.run.dx, f.run.dz, f.run.length], t0: f.t0, t1: f.t1, door: f.door, secondary: f.secondary })),
    unmatched: unmatched.map((u) => ({ key: u.business.key, zone: u.business.zone, name: u.business.name, reason: u.reason })),
  }, null, 1));
}

/**
 * The current image URL of every Mapillary source a traced sign cites (MAPILLARY_TOKEN from the
 * environment or the repo's .env; without it those crops are left out).
 */
async function mapillaryImages(zone: Zone): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const envFile = new URL('../.env', import.meta.url);
  const token = process.env.MAPILLARY_TOKEN ?? (existsSync(envFile) ? /^MAPILLARY_TOKEN=["']?([^"'\n]+)/m.exec(readFileSync(envFile, 'utf8'))?.[1] : undefined);
  const ids = new Set(Object.values(zone.records).flatMap((r) => (r.signs ?? []).map((s) => (s.artFrom ? zone.sources[s.artFrom.src]?.mapillary : undefined))));
  if (!token) return out;
  for (const id of ids) {
    if (!id) continue;
    const res = await fetch(`https://graph.mapillary.com/${id}?fields=thumb_2048_url`, { headers: { Authorization: `OAuth ${token}` } });
    const body: unknown = res.ok ? await res.json() : null;
    if (body && typeof body === 'object' && 'thumb_2048_url' in body && typeof body.thumb_2048_url === 'string') out.set(id, body.thumb_2048_url);
  }
  return out;
}

/**
 * Traced signs beside the photos they were traced from: the source crop warped square (CSS
 * matrix3d from the four corners) and the art as SVG (fills filled, tubes stroked at their width).
 */
function reviewSheet(zone: Zone, mapillary: Map<string, string>): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const H = 220;
  const cards: string[] = [];
  for (const [key, r] of Object.entries(zone.records)) {
    r.signs?.forEach((s, i) => {
      if (!s.art?.length) return;
      const pts = s.art.flatMap((p) => parsePath(p.d).flatMap((l) => l.pts));
      const w = Math.max(...pts.map((p) => p[0]), 0.01);
      const h = Math.max(...pts.map((p) => p[1]), 0.01);
      const scale = H / h;
      // As the build layers them: one layer per fill colour, in order of first appearance, then the tubes.
      const fills = s.art.filter((p) => p.kind === 'fill');
      const layered = [...new Set(fills.map((p) => p.colour))].flatMap((c) => fills.filter((p) => p.colour === c)).concat(s.art.filter((p) => p.kind === 'tube'));
      const svg = `<svg width="${(w * scale).toFixed(0)}" height="${H}" viewBox="0 0 ${w} ${h}" style="background:${s.board ?? '#2b333a'}">` +
        layered.map((p) => p.kind === 'fill'
          ? `<path d="${esc(p.d)}" fill="${p.colour}"/>`
          : `<path d="${esc(p.d)}" fill="none" stroke="${p.colour}" stroke-width="${p.width ?? 0.025}" stroke-linecap="round" stroke-linejoin="round"/>`).join('') + '</svg>';
      let crop = '<div class="none">no artFrom crop</div>';
      const src = s.artFrom ? zone.sources[s.artFrom.src] : undefined;
      const image = src?.image ?? (src?.mapillary ? mapillary.get(src.mapillary) : undefined);
      if (s.artFrom && image) {
        const cw = Math.round(w * scale);
        const m = homography(s.artFrom.corners, [[0, 0], [cw, 0], [cw, H], [0, H]]);
        crop = `<div class="crop" style="width:${cw}px;height:${H}px"><img src="${esc(image)}" style="transform:matrix3d(${[m[0], m[3], 0, m[6], m[1], m[4], 0, m[7], 0, 0, 1, 0, m[2], m[5], 0, 1].map((v) => +v.toFixed(9)).join(',')})"></div>`;
      }
      const source = zone.sources[s.src];
      cards.push(`<figure><figcaption>${esc(r.name)} <small>${key} sign ${i} · ${s.artSource} · ${esc(source?.title ?? s.src)}</small></figcaption><div class="pair">${crop}${svg}</div></figure>`);
    });
  }
  return `<!doctype html><meta charset="utf-8"><title>${esc(zone.zone)} traced signs</title><style>
body{font:13px system-ui;background:#1b1d20;color:#ddd;margin:16px}figure{display:inline-block;margin:8px;vertical-align:top;background:#26292d;padding:8px}
.pair{display:flex;gap:8px}.crop{overflow:hidden;position:relative}.crop img{position:absolute;left:0;top:0;transform-origin:0 0;max-width:none}
.none{width:${H}px;height:${H}px;display:flex;align-items:center;justify-content:center;background:#333}small{color:#999}</style>
<h1>${esc(zone.zone)}: ${cards.length} traced signs</h1>${cards.join('\n')}`;
}

/** The 3x3 projective map (row-major, last entry 1) taking four points to four others. */
function homography(from: [number, number][], to: [number, number][]): number[] {
  const a: number[][] = [];
  for (let k = 0; k < 4; k++) {
    const [x, y] = from[k];
    const [u, v] = to[k];
    a.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    a.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }
  // Gaussian elimination with partial pivoting on the 8x9 augmented system.
  for (let c = 0; c < 8; c++) {
    let p = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    [a[c], a[p]] = [a[p], a[c]];
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = a[r][c] / a[c][c];
      for (let k = c; k < 9; k++) a[r][k] -= f * a[c][k];
    }
  }
  return [...a.map((row, i) => row[8] / row[i]), 1];
}
