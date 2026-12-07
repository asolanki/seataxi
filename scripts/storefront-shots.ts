/**
 * Review shots of storefront signs, by day and by night, from a running dev build (`pnpm dev`, or
 * `pnpm dev:prodmap` on a deployed map): per business, a street-side viewpoint at eye height that
 * sees its main sign, picked by casting rays from candidate spots across the street to the sign
 * through the loaded scene (trees, props, buildings, awnings; not traffic or walkers, which are
 * hidden for the shots).
 *
 *   pnpm storefronts:shots --url http://localhost:5173/ --out /tmp/shots \
 *     --street 'Broadway:1600-1899' --street 'Broadway East:100-699' [--keys n1,w2] [--browser …]
 *
 * Writes <out>/<key>-day.png, <key>-night.png and <out>/shots.json (each business's sign, the
 * viewpoint chosen and how much of the sign it sees). A business already shot is skipped. A recorded
 * sign is aimed at where the map build drew it (the map's storefront-signs.json), else where its
 * record puts it.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { browserUrl, Cdp, sleep } from './cdp.ts';
import { collectFootprints } from './lib/city.ts';
import { loadOsm } from './lib/mapdata.ts';
import { loadZones, looksOf, matchOverrides, SIGN_SIZES, type PlacedSign, type SignRecord } from './lib/storefrontkit.ts';
import { builtUp, collectBusinesses, frontageHosts, matchFrontages, namedStreets, streetKey } from './lib/storefronts.ts';

const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    out: { type: 'string' },
    street: { type: 'string', multiple: true, default: [] },
    keys: { type: 'string' },
    browser: { type: 'string' },
    chrome: { type: 'string' },
  },
});
if (!values.url || !values.out) throw new Error('storefront-shots: --url and --out are required');
const ranges = values.street!.map((s) => {
  const m = /^(.+):(\d+)-(\d+)$/.exec(s);
  if (!m) throw new Error(`storefront-shots: --street ${s} is not 'Street Name:from-to'`);
  return { street: streetKey(m[1]), from: Number(m[2]), to: Number(m[3]) };
});
const only = values.keys ? new Set(values.keys.split(',')) : null;
mkdirSync(values.out, { recursive: true });

// ---------- the signs, from the records as the map build reads them ----------
const looks = loadZones();
const osm = await loadOsm();
const byId = new Map(osm.ways.map((w) => [w.id, w]));
const { outlines, parts } = collectFootprints(osm.ways, osm.relations, osm.nodes, byId);
const { frontages } = matchFrontages(collectBusinesses(osm, looks.zones), frontageHosts(outlines, parts), namedStreets(osm), matchOverrides(looks.records));
const picked = frontages.filter((f) => (only ? only.has(f.business.key) : ranges.some((r) => r.street === streetKey(f.business.street) && f.business.number >= r.from && f.business.number <= r.to)));
const signLooks = looksOf(picked, looks.records, undefined, builtUp(outlines));
const sourceOf = new Map(looks.zones.flatMap((z) => Object.entries(z.sources)));

/** The sign a passer-by reads first: a record lists it first; window vinyl only when there is nothing else. */
const isWindow = (s: SignRecord) => s.kind === 'window' || s.mount === 'window';
interface Target {
  key: string; name: string; addr: string; secondary: boolean; share: number; kind: string;
  /** The wall point under the sign, the wall's outward normal and its direction (right, seen from the street). */
  wx: number; wz: number; nx: number; nz: number; dx: number; dz: number;
  /** The sign's centre: out from the wall, up from the sidewalk; its width along the wall (a blade's reach). */
  out: number; up: number; width: number; top: number;
  /** The storefront's centre along the wall, from the sign's wall point. */
  mid: number;
  photo: string | null;
  /** The sign's face as the map build drew it. */
  face?: PlacedSign['face'];
}
// Where the build drew each recorded sign (absent from maps built before it was written).
const placedRes = await fetch(new URL('map/storefront-signs.json.gz', values.url));
const placed = new Map<string, PlacedSign>();
if (placedRes.ok) for (const p of JSON.parse(gunzipSync(Buffer.from(await placedRes.arrayBuffer())).toString()) as PlacedSign[]) placed.set(`${p.key}/${p.sign}`, p);
const targets: Target[] = picked.map((f) => {
  const look = signLooks.get(f)!;
  const r = looks.records[f.business.key];
  const s = look.signs.find((x) => !isWindow(x)) ?? look.signs[0];
  const share = f.t1 - f.t0;
  const { run } = f;
  const t = f.t0 + share * (s?.at ?? 0.5);
  const valance = (r?.awning ?? look.awning)?.valance;
  const kind = s ? `${s.kind}${s.mount ? `@${s.mount}` : ''}` : valance ? 'valance' : 'none';
  const real = s ? SIGN_SIZES[s.mount === 'window' ? 'window' : s.kind] : SIGN_SIZES.fascia;
  const lines = s?.lines ?? (valance ? [valance] : []);
  const cap = Math.max(0.1, ...lines.map((l) => l.size ?? real.cap));
  const textW = Math.max(0, ...lines.map((l) => l.text.length * cap * 0.85));
  const height = s?.height ?? (lines.reduce((a, l) => a + (l.size ?? real.cap) * 1.55, 0) + 0.25);
  let up = s?.y !== undefined ? s.y + height / 2 : 3.3 + real.lift + height / 2;
  if (f.secondary) up = 2.5;
  else if (!s || s.mount === 'awning') up = 2.9;
  else if (s.kind === 'window' || s.mount === 'window') up = 2.0;
  const blade = s?.kind === 'blade';
  const width = blade ? (s.width ?? real.reach!) : Math.min(share, s?.width ?? textW + 0.4);
  const out = blade ? 0.3 + width / 2 : !s || s.mount === 'awning' ? 1.4 : 0.1;
  const src = s?.src ?? r?.storefront?.src;
  const mly = src ? sourceOf.get(src)?.mapillary : undefined;
  const face = placed.get(`${f.business.key}/${s ? (f.secondary ? 0 : look.signs.indexOf(s)) : -1}`)?.face;
  return {
    key: f.business.key, name: f.business.name, addr: `${f.business.number} ${f.business.street}`, secondary: f.secondary, share, kind,
    wx: run.ax + run.dx * t, wz: run.az + run.dz * t, nx: -run.dz, nz: run.dx, dx: run.dx, dz: run.dz,
    out, up, width: face ? face.w : width, top: up + height / 2, mid: f.t0 + share / 2 - t, photo: mly ?? null, face,
  };
});
console.log(`${targets.length} businesses`);

// ---------- the browser ----------
const cdp = await Cdp.connect(await browserUrl(values.browser, values.chrome, ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist']));
const tab = await cdp.openTab();
await tab.send('Page.enable');
await tab.send('Runtime.enable');
await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
await tab.send('Page.navigate', { url: values.url });
await tab.until('!!window.__game && performance.getEntriesByName("seataxi-first-frame").length > 0', 240_000, 'first frame');
// The HUD and menus off, so the shot is the street; traffic, walkers and weather off, so nothing passing hides a sign.
await tab.eval(`(async () => {
  const g = __game;
  const main = g.renderer.domElement;
  for (const el of document.body.querySelectorAll('*')) if (el !== main && !el.contains(main)) el.style.visibility = 'hidden';
  const moving = /^(streetlife|traffic|encampment|sitter|breakaway|rain)/;
  g.minimap.render = () => {};
  window.__hideMoving = () => g.scene.traverse((o) => { if (moving.test(o.name)) o.visible = false; });
  // three's Raycaster for PICK: the page's bundle exposes no three, so this eval loads it from the dev server.
  window.__three = await import('/node_modules/three/build/three.module.js');
})()`);

/**
 * In the page: score candidate eye points for one target and return the best. A ray reaches a sign
 * point when no collider (buildings, ground) and no visible mesh (trees, props, awnings) lies between,
 * short of the sign itself.
 */
const PICK = `(t) => {
  const THREE = window.__three;
  const g = __game;
  window.__hideMoving();
  const meshes = [];
  const shown = (o) => { for (let p = o; p; p = p.parent) if (!p.visible) return false; return true; };
  g.scene.traverse((o) => { if ((o.isMesh || o.isInstancedMesh) && shown(o) && !(o.geometry.boundingSphere?.radius > 2000)) meshes.push(o); });
  const ray = new THREE.Raycaster();
  const hits = [];
  const h = (x, z) => g.world.terrain.heightAt(x, z);
  const ground = h(t.wx + t.nx * 1.2, t.wz + t.nz * 1.2);
  const S = t.face ? new THREE.Vector3(t.face.x, t.face.y, t.face.z) : new THREE.Vector3(t.wx + t.nx * t.out, ground + t.up, t.wz + t.nz * t.out);
  const blade = t.kind === 'blade';
  // Points on the sign: its middle and either end (a blade: its top and bottom).
  const pts = blade
    ? [S, S.clone().setY(S.y + 0.25), S.clone().setY(S.y - 0.25)]
    : [-1, 0, 1].map((k) => S.clone().add(new THREE.Vector3(t.dx, 0, t.dz).multiplyScalar(k * Math.min(1.5, Math.max(0, t.width / 2 - 0.2)))));
  const front = new THREE.Vector3(t.wx + t.dx * t.mid + t.nx * 0.3, ground + 1.4, t.wz + t.dz * t.mid + t.nz * 0.3);
  const first = (from, to) => {
    const dir = to.clone().sub(from);
    const len = dir.length();
    ray.set(from, dir.normalize());
    ray.far = len;
    // Buildings and the ground: their meshes keep no arrays after upload, so their colliders answer
    // (solid: a spot inside a building hits at once). Fixed colliders only, not the cars'.
    const solid = g.physics.castRay({ origin: from, dir }, len, true, 2 | 4 | 8);
    let near = solid ? (solid.timeOfImpact ?? solid.toi) : Infinity;
    for (const m of meshes) {
      hits.length = 0;
      if (!m.geometry.attributes.position?.array) continue;
      m.raycast(ray, hits);
      for (const x of hits) if (x.distance < near && x.distance <= len) near = x.distance;
    }
    return near;
  };
  const sees = (eye, p) => first(eye, p) >= eye.distanceTo(p) - 0.6;
  // A wall sign is read from across the street, near square on; a blade from along the sidewalk.
  // Close in, between the street trees and the wall, a wall sign is read obliquely (scored down by its
  // foreshortening) where every view from across the street is blocked.
  const angles = blade ? [-75, -65, -55, -40, -25, 25, 40, 55, 65, 75] : [0, -12, 12, -24, 24, -36, 36, -50, 50, -62, 62];
  let best = null;
  for (const d of [2.5, 4, 6, 8, 10, 13, 16, 20]) {
    for (const a of angles) {
      const along = d * Math.tan((a * Math.PI) / 180);
      const x = t.wx + t.nx * d + t.dx * along;
      const z = t.wz + t.nz * d + t.dz * along;
      const eye = new THREE.Vector3(x, h(x, z) + 1.6, z);
      if (!(eye.y > -100)) continue;
      const clear = pts.filter((p) => sees(eye, p)).length / pts.length;
      if (clear === 0) continue;
      const facing = blade ? Math.sin((Math.abs(a) * Math.PI) / 180) : Math.cos((a * Math.PI) / 180);
      if (!blade && d < 6 && Math.abs(a) < 45) continue;
      if (!blade && d >= 6 && Math.abs(a) > 40) continue;
      const near = Math.exp(-(((eye.distanceTo(S) - 9) / 6) ** 2));
      const score = clear * clear * facing * near * (sees(eye, front) ? 1 : 0.6);
      if (!best || score > best.score) best = { score, clear, d, a, eye: [eye.x, eye.y, eye.z] };
    }
  }
  return JSON.stringify({ best, ground, sign: [S.x, S.y, S.z], meshes: meshes.length });
}`;

const settle = async () => {
  await sleep(500);
  await tab.until('(() => { const s = __game.world.streamStats(); return s.pending === 0 && s.inflight === 0; })()', 10_000, 'tiles').catch(() => {});
  await sleep(900);
};

const done: Record<string, unknown> = existsSync(`${values.out}/shots.json`) ? JSON.parse(readFileSync(`${values.out}/shots.json`, 'utf8')) : {};
for (const t of targets) {
  if (existsSync(`${values.out}/${t.key}-night.png`) && done[t.key]) continue;
  // Stream the block in around the sign before casting.
  await tab.eval(`(() => { const g = __game; const h = (x, z) => g.world.terrain.heightAt(x, z);
    g.setFreeCam([${t.wx + t.nx * 10}, h(${t.wx}, ${t.wz}) + 1.6, ${t.wz + t.nz * 10}], [${t.wx}, h(${t.wx}, ${t.wz}) + 3, ${t.wz}]); g.setTimeOfDay(0); })()`);
  await settle();
  const res = JSON.parse(await tab.eval<string>(`(${PICK})(${JSON.stringify(t)})`)) as { meshes: number; best: { score: number; clear: number; d: number; a: number; eye: [number, number, number] } | null; ground: number; sign: [number, number, number] };
  if (t.face) t.top = t.face.y + t.face.h / 2 - res.ground;
  // No spot sees the sign: square on, 10 m out, as the sign is.
  const eye = res.best?.eye ?? [t.wx + t.nx * 10, res.ground + 1.6, t.wz + t.nz * 10];
  const [sx, sy, sz] = res.sign;
  // Aim between the sign and the shop front; widen the view to hold the front's width and the sign.
  // A blade fills more of the frame: seen along the sidewalk, the front beside it is foreshortened.
  const blade = t.kind === 'blade';
  // A plaque by an upstairs door is framed close.
  const tight = blade || t.secondary;
  const look: [number, number, number] = tight ? [sx, sy - 0.3, sz] : [sx + t.dx * t.mid * 0.3, (sy + res.ground + 1.4) / 2 + 0.3, sz + t.dz * t.mid * 0.3];
  const dist = Math.hypot(sx - eye[0], sz - eye[2]);
  const span = blade ? 6 : t.secondary ? 4 : Math.max(7, t.share * 0.9, t.width + 3);
  const hfov = 2 * Math.atan(span / 2 / dist);
  const vNeed = tight ? 0 : 2 * Math.atan((t.top + 1 - 1.6) / dist) + 0.15;
  const fov = Math.min(70, Math.max(24, (Math.max(2 * Math.atan(Math.tan(hfov / 2) / 1.6), vNeed) * 180) / Math.PI));
  for (const [time, n] of [['day', 0], ['night', 1]] as const) {
    await tab.eval(`(() => { const g = __game; g.camera.fov = ${fov}; g.camera.updateProjectionMatrix();
      g.setFreeCam(${JSON.stringify(eye)}, ${JSON.stringify(look)}); g.setTimeOfDay(${n}); })()`);
    await settle();
    const { data } = await tab.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
    writeFileSync(`${values.out}/${t.key}-${time}.png`, Buffer.from(data, 'base64'));
  }
  done[t.key] = { ...t, view: res.best, eye, look, fov: +fov.toFixed(1) };
  writeFileSync(`${values.out}/shots.json`, JSON.stringify(done, null, 1));
  console.log(`${t.key} ${t.name}: ${t.kind}, ${res.meshes} meshes, ${res.best ? `${res.best.d} m at ${res.best.a}°, sees ${Math.round(res.best.clear * 100)}%` : 'no clear view'}`);
}
await tab.eval('__game.camera.fov = 62; __game.camera.updateProjectionMatrix()');
await tab.close();
cdp.close();
process.exit(0);
