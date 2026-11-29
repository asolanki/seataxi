"""
Buildings prototype (analysis only, not part of the map build): per OSM footprint in the test boxes
of scripts/bldg-osm.ts, measure height and roof shape from King County 2021 lidar (USGS 3DEP EPT),
look up Overture's height, sample the roof colour from NAIP 2023, and compare all of it with
today's estimator.

Run:
  pnpm -s exec tsx scripts/bldg-osm.ts            # → /tmp/bldg-osm.json
  /tmp/metrovenv/bin/python scripts/bldg-proto.py [depth]   # → /tmp/bldg-proto.json + report
(venv: pyarrow shapely numpy laspy lazrs rasterio pyproj certifi)
"""
import collections
import json
import math
import sys

import numpy as np
import pyarrow.parquet as pq
import shapely
from shapely import wkb
from shapely.geometry import Polygon

from bldg_ept import STATS, merc, points
from bldg_naip import roof_colours

DEPTH = int(sys.argv[1]) if len(sys.argv) > 1 else 10
OVERTURE = '/Users/adarsh/code/seataxi/data/cache/metro/overture-buildings.parquet'
osm = json.load(open('/tmp/bldg-osm.json'))

# Overture rows near the test boxes, read once.
ov = pq.read_table(OVERTURE, columns=['bbox', 'height', 'num_floors', 'roof_shape', 'roof_color', 'facade_color', 'sources', 'geometry']).to_pylist()


def bearing(ux, uy):
    """Compass bearing (0 north, 90 east) of a ridge direction (east, north), mod 180."""
    return round(math.degrees(math.atan2(ux, uy))) % 180


CELL = 0.7


def roof_fit(a, b, z, A, B):
    """
    Roof shape from a slope/aspect grid in the footprint's box frame (a along the long side, b
    across): mean roof height per 0.7 m cell, central-difference slopes on interior cells, then
    which way the pitched cells face. Slopes facing ±b only: a gable with its ridge along the long
    side; ±a only: a gable across; all four: a hip (or a cross-gabled roof); one: a skillion.
    """
    na, nb = int(2 * A / CELL) + 1, int(2 * B / CELL) + 1
    ia = np.clip(((a + A) / CELL).astype(int), 0, na - 1)
    ib = np.clip(((b + B) / CELL).astype(int), 0, nb - 1)
    cell = ia * nb + ib
    cnt = np.bincount(cell, minlength=na * nb)
    zm = np.where(cnt > 0, np.bincount(cell, weights=z, minlength=na * nb) / np.maximum(cnt, 1), np.nan).reshape(na, nb)
    if na < 3 or nb < 3:
        return None
    da = (zm[2:, 1:-1] - zm[:-2, 1:-1]) / (2 * CELL)
    db = (zm[1:-1, 2:] - zm[1:-1, :-2]) / (2 * CELL)
    ok = np.isfinite(da) & np.isfinite(db)
    if ok.sum() < 6:
        return None
    ac = np.broadcast_to(((np.arange(1, na - 1) + 0.5) * CELL - A)[:, None], ok.shape)[ok]
    da, db = da[ok], db[ok]
    slope = np.hypot(da, db)
    pitched = (slope > 0.2) & (slope < 1.8)
    share = float(pitched.mean())
    zc = zm[1:-1, 1:-1][ok]
    span = float(np.percentile(zc, 95) - np.percentile(zc, 5))
    out = {'pitched_share': round(share, 2), 'span': round(span, 1)}
    if share < 0.4 or span < 0.8:
        return {**out, 'shape': 'flat', 'pitch': 0, 'rise': 0.0}
    pa, pb = -da[pitched], -db[pitched]  # downslope
    across = np.abs(pb) >= np.abs(pa)
    q = {'+b': np.mean(across & (pb > 0)), '-b': np.mean(across & (pb < 0)), '+a': np.mean(~across & (pa > 0)), '-a': np.mean(~across & (pa < 0))}
    sb, sa = q['+b'] + q['-b'], q['+a'] + q['-a']
    # A hip's end slopes face away from the middle at both ends; a cross gable's or a dormer's
    # slopes facing ±a sit side by side, so about half of them face back toward the middle.
    ends = ~across
    outward = float(np.mean(np.sign(pa[ends]) * ac[pitched][ends] > 0)) if ends.any() else 0.0
    if max(q.values()) >= 0.7:
        shape = 'skillion'
    elif sb >= 0.72 and min(q['+b'], q['-b']) >= 0.15:
        shape = 'gable_long'
    elif sa >= 0.72 and min(q['+a'], q['-a']) >= 0.15:
        shape = 'gable_cross'
    elif min(sa, sb) >= 0.2 and min(q['+a'], q['-a']) >= 0.07 and outward >= 0.8:
        shape = 'hip'
    else:
        shape = 'gable_long' if sb >= sa else 'gable_cross'
    pitch = float(np.median(slope[pitched]))
    half = B if shape in ('gable_long', 'hip') else A if shape == 'gable_cross' else 2 * B
    rise = min(pitch * half, span + 0.5)
    return {**out, 'shape': shape, 'pitch': round(math.degrees(math.atan(pitch))), 'rise': round(rise, 1),
            'quadrants': {k: round(float(v), 2) for k, v in q.items()}}


rows = []
for box, items in osm.items():
    lons = [p[0] for it in items for p in it['ring']]
    lats = [p[1] for it in items for p in it['ring']]
    w, s, e, n = min(lons) - 0.0002, min(lats) - 0.0002, max(lons) + 0.0002, max(lats) + 0.0002
    mx0, my0 = merc(w, s)
    mx1, my1 = merc(e, n)
    k = math.cos(math.radians((s + n) / 2))
    pts = points((mx0, my0, mx1, my1), DEPTH)
    px, py = (pts['x'] - mx0) * k, (pts['y'] - my0) * k
    ground = pts['cls'] == 2
    single = (pts['cls'] == 1) & (pts['nret'] == 1)
    canopy = (pts['cls'] == 1) & (pts['nret'] > 1)
    gx, gy, gz = px[ground], py[ground], pts['z'][ground]
    sx, sy, sz = px[single], py[single], pts['z'][single]
    cx_, cy_ = px[canopy], py[canopy]

    def local(lon, lat):
        x, y = merc(lon, lat)
        return (x - mx0) * k, (y - my0) * k

    ovbox = []
    for r in ov:
        bb = r['bbox']
        if bb and bb['xmax'] >= w and bb['xmin'] <= e and bb['ymax'] >= s and bb['ymin'] <= n:
            geom = wkb.loads(r['geometry'])
            poly = shapely.transform(geom, lambda c: np.array([local(lo, la) for lo, la in c]))
            src = sorted({x['dataset'] for x in (r['sources'] or []) if x['property'] == '/properties/height'})
            ovbox.append((poly, r, src[0] if src else None))
    ovtree = shapely.STRtree([o[0] for o in ovbox])

    for it in items:
        poly = Polygon([local(*p) for p in it['ring']]).buffer(0)
        if poly.is_empty or poly.area < 6:
            continue
        rec = {'box': box, 'id': it['id'], 'tags': it['tags'], 'area': it['area'], 'house': it['house'], 'part': it['part'], 'has_parts': it['hasParts'],
               'cur_top': it['top'], 'cur_est': it['estimated'], 'cur_roof': it['roof'], 'cur_ridge': it['ridge'], 'ring': it['ring']}
        # Ground: lidar ground returns 1–6 m around the walls (more if the lot is paved over).
        minx, miny, maxx, maxy = poly.bounds
        for r_out in (6, 12, 25):
            ring = poly.buffer(r_out).difference(poly.buffer(1))
            sel = (gx > minx - r_out) & (gx < maxx + r_out) & (gy > miny - r_out) & (gy < maxy + r_out)
            sel[sel] = shapely.contains_xy(ring, gx[sel], gy[sel])
            if sel.sum() >= 8:
                break
        g0 = float(np.median(gz[sel])) if sel.sum() >= 3 else None
        inner = poly.buffer(-0.5)
        if inner.is_empty:
            inner = poly
        sel = (sx > minx) & (sx < maxx) & (sy > miny) & (sy < maxy)
        sel[sel] = shapely.contains_xy(inner, sx[sel], sy[sel])
        rx, ry, rz = sx[sel], sy[sel], sz[sel]
        csel = (cx_ > minx) & (cx_ < maxx) & (cy_ > miny) & (cy_ < maxy)
        csel[csel] = shapely.contains_xy(inner, cx_[csel], cy_[csel])
        rec['n_roof'] = int(len(rz))
        rec['tree_share'] = round(float(csel.sum() / max(1, csel.sum() + len(rz))), 2)
        if g0 is not None and len(rz) >= 8:
            rec['lidar_top'] = round(float(np.percentile(rz, 98) - g0), 1)
            rec['lidar_eave'] = round(float(np.percentile(rz, 10) - g0), 1)
            # The main roof surface, under penthouses, plant rooms and elevator overruns.
            rec['lidar_roof_level'] = round(float(np.percentile(rz, 50) - g0), 1)
            # Frame: the minimum rotated rectangle, a along its long side.
            rect = list(poly.minimum_rotated_rectangle.exterior.coords)[:4]
            e1 = np.subtract(rect[1], rect[0])
            e2 = np.subtract(rect[2], rect[1])
            u, v = (e1, e2) if np.hypot(*e1) >= np.hypot(*e2) else (e2, e1)
            A, B = np.hypot(*u) / 2, np.hypot(*v) / 2
            u, v = u / (2 * A), v / (2 * B)
            c = np.mean(rect, axis=0)
            aa = (rx - c[0]) * u[0] + (ry - c[1]) * u[1]
            bb_ = (rx - c[0]) * v[0] + (ry - c[1]) * v[1]
            fit = roof_fit(aa, bb_, rz, A, B)
            # Towers' roofs are plant rooms, parapets and setbacks, not pitches.
            if fit and rec['lidar_top'] > 25:
                fit = {**fit, 'shape': 'flat', 'pitch': 0, 'rise': 0.0}
            if fit:
                rec['lidar_roof'] = fit
                if fit['shape'] == 'gable_long' or fit['shape'] == 'hip':
                    rec['lidar_ridge'] = bearing(*u)
                elif fit['shape'] == 'gable_cross':
                    rec['lidar_ridge'] = bearing(*v)
        # Overture: centroid containment and IoU >= 0.5.
        cpt = poly.centroid
        for j in ovtree.query(cpt):
            op, r, src = ovbox[int(j)]
            if op.contains(cpt) and poly.intersection(op).area / poly.union(op).area >= 0.5:
                rec['ov_height'] = r['height']
                rec['ov_floors'] = r['num_floors']
                rec['ov_src'] = src
                rec['ov_roof_shape'] = r['roof_shape']
                rec['ov_roof_color'] = r['roof_color']
                rec['ov_facade_color'] = r['facade_color']
                break
        rows.append(rec)

roof_colours(rows)
json.dump(rows, open('/tmp/bldg-proto.json', 'w'))
print(f'lidar depth<={DEPTH}: {STATS["nodes"]} nodes, {STATS["bytes"] / 1e6:.1f} MB read ({STATS["fetched"] / 1e6:.1f} MB fetched)')


# ---------- report ----------
def stats(d):
    d = np.asarray(d, dtype=float)
    if not len(d):
        return 'n=0'
    return f'n={len(d)} MAE {np.mean(np.abs(d)):.1f} m, median Δ {np.median(d):+.1f} m, |Δ|≤2 m {np.mean(np.abs(d) <= 2) * 100:.0f}%, |Δ|≤4 m {np.mean(np.abs(d) <= 4) * 100:.0f}%'


SHAPE_OF = {'gable_long': 'gabled', 'gable_cross': 'gabled', 'hip': 'hipped', 'flat': 'flat', 'skillion': 'skillion'}
for box in osm:
    rs = [r for r in rows if r['box'] == box]
    # What the game draws: outlines without parts, and the parts themselves (the part's lidar top
    # is the highest roof over its footprint, so a podium part under a tower reads too low today).
    drawn = [r for r in rs if 'lidar_top' in r and not r['has_parts']]
    lid = [r for r in drawn if not r['part']]
    print(f'\n== {box}: {len(rs)} footprints ({sum(r["part"] for r in rs)} building:part, {sum(r["has_parts"] for r in rs)} outlines drawn by their parts), '
          f'{len(drawn)} drawn with a lidar height, {sum(r["cur_est"] for r in drawn)} estimated today, {sum(r["house"] for r in rs)} houses')
    print('  today vs lidar, all drawn:  ', stats([r['cur_top'] - r['lidar_top'] for r in drawn]))
    print('  today vs lidar, estimated:  ', stats([r['cur_top'] - r['lidar_top'] for r in drawn if r['cur_est']]))
    print('  today vs lidar, OSM-tagged: ', stats([r['cur_top'] - r['lidar_top'] for r in drawn if not r['cur_est']]))
    for src in ('USGS Lidar', 'Microsoft ML Buildings'):
        print(f'  Overture[{src[:9]}] vs lidar:', stats([r['ov_height'] - r['lidar_top'] for r in lid if r.get('ov_height') and r.get('ov_src') == src]))
    ovn = sum(1 for r in rs if r.get('ov_height'))
    print(f'  Overture matched with height: {ovn} ({ovn / max(1, len(rs)) * 100:.0f}%); roof_shape {sum(1 for r in rs if r.get("ov_roof_shape"))}, roof_color {sum(1 for r in rs if r.get("ov_roof_color"))}, facade_color {sum(1 for r in rs if r.get("ov_facade_color"))}')
    shapes = collections.Counter(r['lidar_roof']['shape'] for r in lid if 'lidar_roof' in r)
    print('  lidar roof shapes:', dict(shapes))
    conf = collections.Counter((r['cur_roof'], SHAPE_OF[r['lidar_roof']['shape']]) for r in lid if 'lidar_roof' in r)
    agree = sum(v for (c, l), v in conf.items() if c == l)
    print(f'  today roof == lidar roof: {agree}/{sum(conf.values())}; today→lidar: {dict(conf.most_common(8))}')
    both = [r for r in lid if r['cur_roof'] in ('gabled', 'hipped') and 'lidar_ridge' in r]
    ok = sum(1 for r in both if min(abs(r['cur_ridge'] - r['lidar_ridge']) % 180, 180 - abs(r['cur_ridge'] - r['lidar_ridge']) % 180) <= 20)
    print(f'  ridge direction agrees (±20°) where both pitched: {ok}/{len(both)}')
    col = [r for r in rs if r.get('naip_roof')]
    print(f'  NAIP roof colour sampled: {len(col)} ({len(col) / max(1, len(rs)) * 100:.0f}%), tree-covered (>40% canopy returns): {sum(1 for r in rs if r.get("tree_share", 0) > 0.4)}')
    print(f'  OSM tags: building:colour {sum(1 for r in rs if "building:colour" in r["tags"])}, roof:colour {sum(1 for r in rs if "roof:colour" in r["tags"])}, roof:shape {sum(1 for r in rs if "roof:shape" in r["tags"])}, height/levels {sum(1 for r in rs if "height" in r["tags"] or "building:levels" in r["tags"])}')
    print('  examples:')
    ex = sorted((r for r in lid if r['tags'].get('addr:housenumber')), key=lambda r: (not r['house'], -abs(r['cur_top'] - r['lidar_top'])))
    for r in ex[:6] + [r for r in ex if not r['house']][:2]:
        t = r['tags']
        lr = r.get('lidar_roof', {})
        print(f"    {t.get('addr:housenumber')} {t.get('addr:street')} ({t.get('building')}, {r['area']} m²): today {r['cur_top']} m {r['cur_roof']}"
              f"{' (est)' if r['cur_est'] else ''} | lidar {r['lidar_top']} m {lr.get('shape')} {lr.get('pitch')}° ridge {r.get('lidar_ridge')}° (today {r['cur_ridge']}°)"
              f" | Overture {r.get('ov_height')} ({(r.get('ov_src') or '-')[:9]}) | roof {r.get('naip_roof')}")
