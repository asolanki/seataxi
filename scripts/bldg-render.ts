/**
 * Review images of the built map, headless (analysis only): the buildings, hand-built landmarks and
 * ground of the stream tiles over a lon/lat box, software-rendered (vertex colours, one sun,
 * z-buffer), the views side by side in one PNG.
 *
 * Run: pnpm -s exec tsx scripts/bldg-render.ts <name> <west,south,east,north> [map dir, default public/map] [views]
 *   → /tmp/bldg-built-<name>.png
 *
 * Views (comma-separated, default `top,ob225`):
 *   top                       straight down, north up
 *   ob<az>[e<el>]             orthographic from compass bearing az (looking the other way), el° down (35)
 *   eye<lon>/<lat>/<h>/<tlon>/<tlat>/<th>[/<fov>]
 *                             perspective from h m above the ground at lon/lat toward th m above the
 *                             ground at tlon/tlat (fov in degrees, default 50): a driver's or a walker's view
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { project } from './lib/mapdata.ts';
import { UNIT_BOUNDS, decodeUnit, meshDecoderReady, unitBounds, unitWords, type PackedLayerMeta } from '../src/meshpack.ts';

const [name, boxArg, dirArg, viewsArg] = process.argv.slice(2);
const [west, south, east, north] = boxArg.split(',').map(Number);
const dir = dirArg || new URL('../public/map/', import.meta.url).pathname;
const [x0, z0] = project(west, north);
const [x1, z1] = project(east, south);
/** Ground heights by 4 m cell, from the tiles' own height grids, for placing eye views. */
const groundAt = new Map<string, number>();
const groundKey = (x: number, z: number) => `${Math.floor(x / 4)},${Math.floor(z / 4)}`;

// ---------- tiles (the stream tile format, as src/streamtiles.ts reads it) ----------
interface View { offset: number; length: number; type: string; packed?: { width: 2 | 4; count: number; signed: boolean }; cols?: number; rows?: number; x0?: number; z0?: number }
interface Layer { pos: View; col: View; idx: View; min: [number, number, number]; scale: [number, number, number] }
const meta = JSON.parse(readFileSync(`${dir}/map.json`, 'utf8')) as {
  terrain: { y0: number; yScale: number; cell: number };
  tiles: { size: number; list: { id: string; x: number; z: number }[] };
};

function typed(buf: ArrayBuffer, at: number, v: View) {
  switch (v.type) {
    case 'Int16Array': return new Int16Array(buf, at, v.length);
    case 'Uint16Array': return new Uint16Array(buf, at, v.length);
    case 'Uint32Array': return new Uint32Array(buf, at, v.length);
    case 'Float32Array': return new Float32Array(buf, at, v.length);
    default: return new Uint8Array(buf, at, v.length);
  }
}

function section(buf: ArrayBuffer, base: number, v: View): ArrayLike<number> {
  if (!v.packed) return typed(buf, base + v.offset, v);
  const { width, count, signed } = v.packed;
  const bytes = new Uint8Array(buf, base + v.offset, v.length);
  const out = signed ? new Int16Array(count) : width === 2 ? new Uint16Array(count) : new Uint32Array(count);
  const mask = width === 2 ? 0xffff : 0xffffffff;
  let prev = 0;
  for (let i = 0; i < count; i++) {
    let d = 0;
    for (let k = 0; k < width; k++) d |= bytes[k * count + i] << (8 * k);
    prev = (prev + d) & mask;
    out[i] = prev;
  }
  return out;
}

/** Triangles as [x, y, z] ×3 plus a linear RGB colour (0-1). */
const tris: { p: number[]; c: [number, number, number] }[] = [];
const inBox = (x: number, z: number) => x > x0 - 20 && x < x1 + 20 && z > z0 - 20 && z < z1 + 20;
for (const t of meta.tiles.list) {
  if (t.x > x1 || t.x + meta.tiles.size < x0 || t.z > z1 || t.z + meta.tiles.size < z0) continue;
  const file = readFileSync(`${dir}/tiles/${t.id}.bin`);
  const buf = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer;
  const hl = new DataView(buf).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, hl))) as { layers: Record<string, Layer>; heights?: View };
  const base = (4 + hl + 3) & ~3;
  for (const layer of [header.layers.buildings, header.layers.landmarks]) {
    if (!layer) continue;
    const q = section(buf, base, layer.pos);
    const n = q.length / 3;
    const col = section(buf, base, layer.col);
    const idx = section(buf, base, layer.idx);
    const P = (i: number) => [(q[i] + 32768) * layer.scale[0] + layer.min[0], (q[n + i] + 32768) * layer.scale[1] + layer.min[1], (q[2 * n + i] + 32768) * layer.scale[2] + layer.min[2]];
    for (let k = 0; k < idx.length; k += 3) {
      const a = P(idx[k]);
      const b = P(idx[k + 1]);
      const c = P(idx[k + 2]);
      if (!inBox(a[0], a[2]) || !inBox(b[0], b[2]) || !inBox(c[0], c[2])) continue;
      const v = idx[k];
      tris.push({ p: [...a, ...b, ...c], c: [col[v * 3] / 255, col[v * 3 + 1] / 255, col[v * 3 + 2] / 255] });
    }
  }
  // Ground from the tile's own 2 m heights, in the playable map's urban grey.
  const hv = header.heights;
  if (hv?.cols && hv.rows) {
    const h = section(buf, base, hv);
    const y = (r: number, c: number) => meta.terrain.y0 + h[r * hv.cols! + c] * meta.terrain.yScale;
    const cell = meta.terrain.cell;
    for (let r = 0; r < hv.rows - 1; r++) {
      for (let c = 0; c < hv.cols - 1; c++) {
        const gx = hv.x0! + c * cell;
        const gz = hv.z0! + r * cell;
        if (!inBox(gx, gz)) continue;
        groundAt.set(groundKey(gx, gz), y(r, c));
        const g: [number, number, number] = [0.25, 0.27, 0.22];
        tris.push({ p: [gx, y(r, c), gz, gx + cell, y(r, c + 1), gz, gx, y(r + 1, c), gz + cell], c: g });
        tris.push({ p: [gx + cell, y(r, c + 1), gz, gx + cell, y(r + 1, c + 1), gz + cell, gx, y(r + 1, c), gz + cell], c: g });
      }
    }
  }
}

// The highway region and far field (far.bin buildings, region.bin ground): meshopt-encoded draw units.
await meshDecoderReady;
const deferred = meta as unknown as { far?: PackedLayerMeta[] | null; region?: { layers: PackedLayerMeta[] } | null };
const addPacked = (file: string, layer: PackedLayerMeta) => {
  const raw = readFileSync(`${dir}/${file}`);
  const buf = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
  const words = unitWords(buf, layer);
  const bounds = unitBounds(buf, layer);
  for (let u = 0; u < bounds.length / UNIT_BOUNDS; u++) {
    const [bx0, , bz0, bx1, , bz1] = bounds.subarray(u * UNIT_BOUNDS, u * UNIT_BOUNDS + 6);
    if (bx0 > x1 + 20 || bx1 < x0 - 20 || bz0 > z1 + 20 || bz1 < z0 - 20) continue;
    const { pos, col, idx } = decodeUnit(buf, words, u);
    const P = (i: number) => [0, 1, 2].map((k) => (pos[i * 4 + k] + 32768) * layer.scale[k] + layer.min[k]);
    for (let k = 0; k < idx.length; k += 3) {
      const [a, b, c] = [P(idx[k]), P(idx[k + 1]), P(idx[k + 2])];
      if (!inBox(a[0], a[2]) || !inBox(b[0], b[2]) || !inBox(c[0], c[2])) continue;
      const v = idx[k];
      tris.push({ p: [...a, ...b, ...c], c: [col[v * 4] / 255, col[v * 4 + 1] / 255, col[v * 4 + 2] / 255] });
    }
  }
};
const farBuildings = deferred.far?.find((l) => l.name === 'farBuildings');
if (farBuildings) addPacked('far.bin', farBuildings);
const regionGround = deferred.region?.layers.find((l) => l.name === 'ground');
if (regionGround) addPacked('region.bin', regionGround);

// ---------- rendering ----------
const W = 1100;
const H = 900;
const sun = (() => {
  const v = [-0.45, 0.8, -0.35];
  const l = Math.hypot(...v);
  return v.map((x) => x / l);
})();
const toSrgb = (v: number) => Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));

/**
 * Renders with `view` mapping a point to [u, v, depth] (smaller depth is nearer). Orthographic
 * views are fitted to the box's ground corners; a perspective view returns pixels itself (`fit`
 * false) and NaN depth for points behind the camera, whose triangles are skipped.
 */
function render(view: (x: number, y: number, z: number) => [number, number, number], fit = true): Uint8Array {
  const img = new Uint8Array(W * H * 3).fill(235);
  const depth = new Float32Array(W * H).fill(Infinity);
  let s = 1, ou = 0, ov = 0;
  if (fit) {
    const cy = tris.length ? tris[0].p[1] : 0;
    const corners = [[x0, cy, z0], [x1, cy, z0], [x0, cy, z1], [x1, cy, z1]].map(([x, y, z]) => view(x, y, z));
    const minU = Math.min(...corners.map((c) => c[0]));
    const maxU = Math.max(...corners.map((c) => c[0]));
    const minV = Math.min(...corners.map((c) => c[1]));
    const maxV = Math.max(...corners.map((c) => c[1]));
    s = Math.min((W - 20) / (maxU - minU), (H - 20) / (maxV - minV));
    ou = (W - s * (maxU - minU)) / 2 - s * minU;
    ov = (H - s * (maxV - minV)) / 2 - s * minV;
  }
  for (const t of tris) {
    const [ax, ay, az, bx, by, bz, cx, cy2, cz] = t.p;
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy2 - ay, vz = cz - az;
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl; ny /= nl; nz /= nl;
    // Double-sided: light the face that looks at the sun.
    const lit = 0.42 + 0.58 * Math.abs(nx * sun[0] + ny * sun[1] + nz * sun[2]);
    const rgb = t.c.map((c) => toSrgb(Math.min(1, c * lit)));
    const P = [view(ax, ay, az), view(bx, by, bz), view(cx, cy2, cz)].map(([u, v, d]) => [u * s + ou, v * s + ov, d]);
    if (P.some((p) => Number.isNaN(p[2]))) continue;
    const minX = Math.max(0, Math.floor(Math.min(P[0][0], P[1][0], P[2][0])));
    const maxX = Math.min(W - 1, Math.ceil(Math.max(P[0][0], P[1][0], P[2][0])));
    const minY = Math.max(0, Math.floor(Math.min(P[0][1], P[1][1], P[2][1])));
    const maxY = Math.min(H - 1, Math.ceil(Math.max(P[0][1], P[1][1], P[2][1])));
    const area = (P[1][0] - P[0][0]) * (P[2][1] - P[0][1]) - (P[2][0] - P[0][0]) * (P[1][1] - P[0][1]);
    if (Math.abs(area) < 1e-9) continue;
    for (let py = minY; py <= maxY; py++) {
      for (let px = minX; px <= maxX; px++) {
        const w0 = ((P[1][0] - px) * (P[2][1] - py) - (P[2][0] - px) * (P[1][1] - py)) / area;
        const w1 = ((P[2][0] - px) * (P[0][1] - py) - (P[0][0] - px) * (P[2][1] - py)) / area;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const d = w0 * P[0][2] + w1 * P[1][2] + w2 * P[2][2];
        const k = py * W + px;
        if (d >= depth[k]) continue;
        depth[k] = d;
        img.set(rgb, k * 3);
      }
    }
  }
  return img;
}

const deg = Math.PI / 180;
const ground = (x: number, z: number) => groundAt.get(groundKey(x, z)) ?? 0;
const views = (viewsArg || 'top,ob225').split(',').map((spec) => {
  if (spec === 'top') return render((x, y, z) => [x, z, -y]);
  const ob = /^ob(\d+)(?:e(\d+))?$/.exec(spec);
  if (ob) {
    // Standing at bearing az from the box, looking back across it, el below the horizon.
    const az = Number(ob[1]) * deg;
    const el = Number(ob[2] ?? 35) * deg;
    const fx = -Math.sin(az), fz = Math.cos(az); // horizontal look direction
    return render((x, y, z) => {
      const right = x * -fz + z * fx;
      const along = x * fx + z * fz;
      return [right, -(y * Math.cos(el) + along * Math.sin(el)), -y * Math.sin(el) + along * Math.cos(el)];
    });
  }
  const eye = /^eye(.+)$/.exec(spec);
  if (!eye) throw new Error(`unknown view ${spec}`);
  const [lon, lat, h, tlon, tlat, th, fov = 50] = eye[1].split('/').map(Number);
  const [ex, ez] = project(lon, lat);
  const [tx, tz] = project(tlon, tlat);
  const e = [ex, ground(ex, ez) + h, ez];
  const f = [tx - ex, ground(tx, tz) + th - e[1], tz - ez];
  const fl = Math.hypot(...f);
  const fw = f.map((c) => c / fl);
  const rl = Math.hypot(fw[2], fw[0]);
  const rt = [-fw[2] / rl, 0, fw[0] / rl];
  const up = [rt[1] * fw[2] - rt[2] * fw[1], rt[2] * fw[0] - rt[0] * fw[2], rt[0] * fw[1] - rt[1] * fw[0]];
  const focal = W / 2 / Math.tan((fov * deg) / 2);
  return render((x, y, z) => {
    const d = [x - e[0], y - e[1], z - e[2]];
    const zc = d[0] * fw[0] + d[1] * fw[1] + d[2] * fw[2];
    if (zc < 0.5) return [0, 0, NaN];
    // -1/zc interpolates linearly across the screen, so the z-buffer stays exact.
    return [W / 2 + ((d[0] * rt[0] + d[1] * rt[1] + d[2] * rt[2]) / zc) * focal, H / 2 - ((d[0] * up[0] + d[1] * up[1] + d[2] * up[2]) / zc) * focal, -1 / zc];
  }, false);
});

// ---------- PNG ----------
const N = views.length;
const sheet = new Uint8Array(W * N * H * 3);
for (let r = 0; r < H; r++) views.forEach((v, i) => sheet.set(v.subarray(r * W * 3, (r + 1) * W * 3), (r * N + i) * W * 3));
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (b: Buffer) => {
  let c = 0xffffffff;
  for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4);
  c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
};
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W * N, 0);
ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8;
ihdr[9] = 2;
const raw = Buffer.alloc((W * N * 3 + 1) * H);
for (let r = 0; r < H; r++) Buffer.from(sheet.buffer, r * W * N * 3, W * N * 3).copy(raw, r * (W * N * 3 + 1) + 1);
const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
const out = `/tmp/bldg-built-${name}.png`;
writeFileSync(out, png);
console.log(`${out}: ${tris.length} triangles`);
