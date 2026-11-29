"""
Buildings prototype: a minimal reader for the USGS 3DEP lidar Entwine Point Tiles on AWS
(public domain), cached under data/cache/bldg-proto/ept. Analysis only, not part of the map build.

King County 2021 (WA_KingCo_1_2021) covers the whole playable map and the freeway region. EPT nodes
are an octree over a Web Mercator cube; depth d holds points spaced ~cube/128/2^d, and a query at
max depth D reads every node of depth <= D that touches the box.
"""
import io
import json
import math
import ssl
import urllib.request
from pathlib import Path

import certifi
import laspy
import numpy as np

EPT = 'https://s3-us-west-2.amazonaws.com/usgs-lidar-public/WA_KingCo_1_2021/'
CACHE = Path(__file__).resolve().parent.parent / 'data/cache/bldg-proto/ept'
R = 6378137.0
STATS = {'bytes': 0, 'fetched': 0, 'nodes': 0}
SSL = ssl.create_default_context(cafile=certifi.where())


def merc(lon, lat):
    return R * math.radians(lon), R * math.log(math.tan(math.pi / 4 + math.radians(lat) / 2))


def fetch(rel):
    path = CACHE / rel
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        with urllib.request.urlopen(EPT + rel, timeout=120, context=SSL) as r:
            data = r.read()
        path.write_bytes(data)
        STATS['fetched'] += len(data)
    return path.read_bytes()


_meta = None
_hier = {}


def meta():
    global _meta
    if _meta is None:
        _meta = json.loads(fetch('ept.json'))
    return _meta


def hierarchy(key):
    if key not in _hier:
        _hier[key] = json.loads(fetch(f'ept-hierarchy/{key}.json'))
    return _hier[key]


def node_bounds(key):
    b = meta()['bounds']
    d, x, y, _ = map(int, key.split('-'))
    size = (b[3] - b[0]) / 2 ** d
    return b[0] + x * size, b[1] + y * size, b[0] + (x + 1) * size, b[1] + (y + 1) * size


def nodes_in(box, max_depth):
    """Keys of non-empty nodes up to max_depth whose xy bounds touch box (merc xmin, ymin, xmax, ymax)."""
    out = []

    def walk(key, table):
        d, x, y, z = map(int, key.split('-'))
        n = table.get(key)
        if n is None:
            return
        if n == -1:
            table = hierarchy(key)
            n = table[key]
        nb = node_bounds(key)
        if nb[2] < box[0] or nb[0] > box[2] or nb[3] < box[1] or nb[1] > box[3]:
            return
        if n > 0:
            out.append(key)
        if d >= max_depth:
            return
        for dx in (0, 1):
            for dy in (0, 1):
                for dz in (0, 1):
                    walk(f'{d + 1}-{2 * x + dx}-{2 * y + dy}-{2 * z + dz}', table)

    walk('0-0-0-0', hierarchy('0-0-0-0'))
    return out


def points(box, max_depth):
    """Points inside box (merc): dict of x, y (merc), z (m), cls, ret, nret arrays."""
    cols = {k: [] for k in ('x', 'y', 'z', 'cls', 'ret', 'nret')}
    keys = nodes_in(box, max_depth)
    STATS['nodes'] += len(keys)
    for key in keys:
        raw = fetch(f'ept-data/{key}.laz')
        STATS['bytes'] += len(raw)
        las = laspy.read(io.BytesIO(raw))
        x, y = np.asarray(las.x), np.asarray(las.y)
        m = (x >= box[0]) & (x <= box[2]) & (y >= box[1]) & (y <= box[3])
        cols['x'].append(x[m])
        cols['y'].append(y[m])
        cols['z'].append(np.asarray(las.z)[m])
        cols['cls'].append(np.asarray(las.classification)[m])
        cols['ret'].append(np.asarray(las.return_number)[m])
        cols['nret'].append(np.asarray(las.number_of_returns)[m])
    return {k: np.concatenate(v) if v else np.zeros(0) for k, v in cols.items()}


if __name__ == '__main__':
    import collections
    import sys
    w, s, e, n = -122.3110, 47.6290, -122.3060, 47.6320
    x0, y0 = merc(w, s)
    x1, y1 = merc(e, n)
    k = math.cos(math.radians((s + n) / 2))
    area = (x1 - x0) * (y1 - y0) * k * k
    for d in map(int, sys.argv[1:] or ['8', '9', '10', '11', '12']):
        before = dict(STATS)
        p = points((x0, y0, x1, y1), d)
        print(f'depth<={d}: {len(p["z"])} pts, {len(p["z"]) / area:.2f} pts/m2, nodes {STATS["nodes"] - before["nodes"]}, '
              f'{(STATS["bytes"] - before["bytes"]) / 1e6:.1f} MB laz read for {area / 1e6:.3f} km2')
        print('  classes', sorted(collections.Counter(p['cls'].tolist()).items()))
