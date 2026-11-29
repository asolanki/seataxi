"""
Buildings prototype: a review sheet per test box. Left, NAIP 2023 with footprints outlined in the
lidar roof class (red flat, yellow gable along, orange gable across, cyan hip, magenta skillion)
and ridge lines; right, a hillshade of the lidar first-return surface. Analysis only.

Run after bldg-proto.py: /tmp/metrovenv/bin/python scripts/bldg-viz.py capitol → /tmp/bldg-capitol.png
"""
import json
import math
import sys

import numpy as np
from PIL import Image, ImageDraw
from pyproj import Transformer

from bldg_ept import merc, points
from bldg_naip import window

box = sys.argv[1] if len(sys.argv) > 1 else 'capitol'
crop = [float(v) for v in sys.argv[2].split(',')] if len(sys.argv) > 2 else None  # w,s,e,n sub-box
rows = [r for r in json.load(open('/tmp/bldg-proto.json')) if r['box'] == box]
lons = [p[0] for r in rows for p in r['ring']]
lats = [p[1] for r in rows for p in r['ring']]
rgb, aff, crs = window(box, (min(lons) - 0.0002, min(lats) - 0.0002, max(lons) + 0.0002, max(lats) + 0.0002))
tf = Transformer.from_crs('EPSG:4326', crs, always_xy=True)
inv = ~aff
SCALE = 3


def px(lon, lat):
    x, y = tf.transform(lon, lat)
    c, r = inv * (x, y)
    return c * SCALE, r * SCALE


img = Image.fromarray(np.moveaxis(rgb[:3], 0, -1)).resize((rgb.shape[2] * SCALE, rgb.shape[1] * SCALE), Image.NEAREST)
draw = ImageDraw.Draw(img)
COL = {'flat': (255, 40, 40), 'gable_long': (255, 230, 0), 'gable_cross': (255, 140, 0), 'hip': (0, 230, 255), 'skillion': (255, 0, 255)}
for r in rows:
    shape = r.get('lidar_roof', {}).get('shape')
    pts = [px(*p) for p in r['ring']]
    draw.line(pts + [pts[0]], fill=COL.get(shape, (128, 128, 128)), width=2)
    if 'lidar_ridge' in r:
        cx = sum(p[0] for p in pts) / len(pts)
        cy = sum(p[1] for p in pts) / len(pts)
        t = math.radians(r['lidar_ridge'])
        L = 4 / 0.6 * SCALE
        draw.line([(cx - L * math.sin(t), cy + L * math.cos(t)), (cx + L * math.sin(t), cy - L * math.cos(t))], fill=COL[shape], width=2)
    if r['tags'].get('addr:housenumber'):
        draw.text((sum(p[0] for p in pts) / len(pts) - 8, sum(p[1] for p in pts) / len(pts) + 4), r['tags']['addr:housenumber'], fill=(255, 255, 255))

# Hillshade of the max single/first return per 0.6 m cell on the NAIP grid.
H, W = rgb.shape[1:]
x0, y0 = aff * (0, 0)
x1, y1 = aff * (W, H)
inv_tf = Transformer.from_crs(crs, 'EPSG:4326', always_xy=True)
(lw, ln), (le, ls) = inv_tf.transform(x0, y0), inv_tf.transform(x1, y1)
mx0, my0 = merc(lw, ls)
mx1, my1 = merc(le, ln)
p = points((mx0, my0, mx1, my1), 10)
keep = p['ret'] == 1
lon = np.degrees(p['x'][keep] / 6378137.0)
lat = np.degrees(2 * np.arctan(np.exp(p['y'][keep] / 6378137.0)) - math.pi / 2)
ux, uy = tf.transform(lon, lat)
c, rr = inv * (np.asarray(ux), np.asarray(uy))
c, rr = c.astype(int), rr.astype(int)
m = (c >= 0) & (c < W) & (rr >= 0) & (rr < H)
dsm = np.full(H * W, -1e9)
np.maximum.at(dsm, rr[m] * W + c[m], p['z'][keep][m])
dsm = dsm.reshape(H, W)
dsm[dsm < -1e8] = np.nan
fill = np.nanmin(dsm)
dsm = np.where(np.isnan(dsm), fill, dsm)
gy, gx = np.gradient(dsm, 0.6)
az, alt = math.radians(315), math.radians(40)
slope = np.arctan(np.hypot(gx, gy))
aspect = np.arctan2(-gx, gy)
shade = np.sin(alt) * np.cos(slope) + np.cos(alt) * np.sin(slope) * np.cos(az - aspect)
hs = Image.fromarray((np.clip(shade, 0, 1) * 255).astype(np.uint8)).resize(img.size, Image.NEAREST).convert('RGB')
hd = ImageDraw.Draw(hs)
for r in rows:
    pts = [px(*q) for q in r['ring']]
    hd.line(pts + [pts[0]], fill=COL.get(r.get('lidar_roof', {}).get('shape'), (128, 128, 128)), width=1)
sheet = Image.new('RGB', (img.width * 2, img.height))
sheet.paste(img, (0, 0))
sheet.paste(hs, (img.width, 0))
if crop:
    a = px(crop[0], crop[3])
    b = px(crop[2], crop[1])
    sheet = Image.fromarray(np.concatenate([np.asarray(img)[int(a[1]):int(b[1]), int(a[0]):int(b[0])], np.asarray(hs)[int(a[1]):int(b[1]), int(a[0]):int(b[0])]], axis=1))
sheet.save(f'/tmp/bldg-{box}.png')
print(f'/tmp/bldg-{box}.png', sheet.size)
