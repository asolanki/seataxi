"""
Buildings prototype: roof colour per footprint from USDA NAIP 2023 (0.6 m, public domain), read as
windows of the Planetary Computer's COGs (anonymous SAS token). Analysis only.

A roof in NAIP is half lit, half in shade (October flight, low sun), with moss, vents and skylights:
the colour is the mean of the pixels between the 40th and 90th luminance percentile inside the
footprint shrunk by 0.6 m, which lands on the lit slope's shingle colour.
"""
import json
import os
import ssl
import urllib.request
from pathlib import Path

import certifi
import numpy as np
import rasterio
import rasterio.features
import rasterio.windows
from pyproj import Transformer
from shapely.geometry import Polygon, mapping

os.environ.setdefault('CURL_CA_BUNDLE', certifi.where())
os.environ.setdefault('GDAL_DISABLE_READDIR_ON_OPEN', 'EMPTY_DIR')
SSL = ssl.create_default_context(cafile=certifi.where())
CACHE = Path(__file__).resolve().parent.parent / 'data/cache/bldg-proto/naip'
STAC = 'https://planetarycomputer.microsoft.com/api/stac/v1/search'
STATS = {'bytes': 0}


def _json(url, body=None):
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body else None, headers={'content-type': 'application/json'})
    with urllib.request.urlopen(req, timeout=60, context=SSL) as r:
        return json.load(r)


def window(box, lonlat):
    """NAIP 2023 R, G, B, NIR over the lon/lat extent of the box, cached: (4-band array, affine, crs)."""
    path = CACHE / f'{box}-rgbn.npz'
    w, s, e, n = lonlat
    if not path.exists():
        items = _json(STAC, {'collections': ['naip'], 'bbox': [w, s, e, n], 'query': {'naip:year': {'eq': '2023'}}, 'limit': 10})['features']
        token = _json('https://planetarycomputer.microsoft.com/api/sas/v1/token/naip')['token']
        parts = []
        for it in items:
            with rasterio.open(f"/vsicurl/{it['assets']['image']['href']}?{token}") as ds:
                tf = Transformer.from_crs('EPSG:4326', ds.crs, always_xy=True)
                xs, ys = tf.transform([w, e, w, e], [s, s, n, n])
                win = rasterio.windows.from_bounds(min(xs), min(ys), max(xs), max(ys), ds.transform).round_offsets().round_lengths()
                rgb = ds.read([1, 2, 3, 4], window=win, boundless=True, fill_value=0)
                parts.append((rgb, ds.window_transform(win), ds.crs.to_string()))
        # The DOQQs share the UTM grid: merge by keeping the first non-empty pixel.
        rgb, aff, crs = parts[0]
        for other, oaff, _ in parts[1:]:
            if oaff == aff and other.shape == rgb.shape:
                empty = rgb.sum(axis=0) == 0
                rgb[:, empty] = other[:, empty]
        path.parent.mkdir(parents=True, exist_ok=True)
        np.savez_compressed(path, rgb=rgb, aff=np.array(aff)[:6], crs=crs)
        STATS['bytes'] += rgb.nbytes
    z = np.load(path)
    return z['rgb'], rasterio.Affine(*z['aff']), str(z['crs'])


def roof_colours(rows):
    """Adds naip_roof ('#rrggbb') to every row whose footprint has enough clear pixels."""
    for box in sorted({r['box'] for r in rows}):
        rs = [r for r in rows if r['box'] == box]
        lons = [p[0] for r in rs for p in r['ring']]
        lats = [p[1] for r in rs for p in r['ring']]
        rgb, aff, crs = window(box, (min(lons) - 0.0002, min(lats) - 0.0002, max(lons) + 0.0002, max(lats) + 0.0002))
        tf = Transformer.from_crs('EPSG:4326', crs, always_xy=True)
        for r in rs:
            xs, ys = tf.transform([p[0] for p in r['ring']], [p[1] for p in r['ring']])
            poly = Polygon(zip(xs, ys)).buffer(0).buffer(-0.6)
            if poly.is_empty:
                continue
            mask = rasterio.features.geometry_mask([mapping(poly)], out_shape=rgb.shape[1:], transform=aff, invert=True)
            px = rgb[:, mask].T.astype(float)
            px = px[px[:, :3].sum(axis=1) > 0]
            if len(px) < 6:
                continue
            # Leaves over the roof (green or autumn yellow) are bright in near infrared; shingle,
            # metal and membrane are not.
            ndvi = (px[:, 3] - px[:, 0]) / np.maximum(1, px[:, 3] + px[:, 0])
            clear = px[ndvi < 0.08, :3]
            r['naip_leafy'] = round(1 - len(clear) / len(px), 2)
            if len(clear) < max(6, 0.3 * len(px)):
                continue
            lum = clear @ [0.2126, 0.7152, 0.0722]
            lo, hi = np.percentile(lum, [30, 75])
            sel = clear[(lum >= lo) & (lum <= hi)]
            c = np.clip(sel.mean(axis=0) if len(sel) else clear.mean(axis=0), 0, 255).round().astype(int)
            r['naip_roof'] = '#%02x%02x%02x' % tuple(c)
            r['naip_px'] = int(len(clear))
