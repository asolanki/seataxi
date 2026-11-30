"""
Overture vs OSM building-height coverage and agreement for the metro plan (analysis only).

Run (after `pnpm -s exec tsx scripts/metro-heights.ts` wrote /tmp/metro-osm-heights.json):
  python3 -m venv /tmp/metrovenv && /tmp/metrovenv/bin/pip install pyarrow shapely
  /tmp/metrovenv/bin/python scripts/metro-overture.py

Per sample box it prints: OSM outlines, how many OSM outlines carry a usable height/levels tag,
how many match an Overture polygon (centroid containment AND IoU >= 0.5), Overture height on the
matches, the OSM/Overture agreement on pairs where both have a height, and the coverage the merge
rule of the plan (OSM tag -> Overture height -> estimator) would reach.
"""
import json
import statistics

import pyarrow.parquet as pq
from shapely import wkb
from shapely.geometry import Polygon
from shapely.strtree import STRtree

BOXES = {
    'downtown': (-122.345, 47.598, -122.325, 47.615),
    'ballard': (-122.395, 47.661, -122.375, 47.676),
    'bellevue': (-122.212, 47.603, -122.192, 47.618),
    'redmond_ms': (-122.150, 47.635, -122.125, 47.650),
    'seatac': (-122.320, 47.440, -122.295, 47.460),
    'alki': (-122.415, 47.570, -122.390, 47.585),
    'metro': (-122.44, 47.425, -122.10, 47.705),  # the whole metro bbox
    'area': (-122.357, 47.6008, -122.278, 47.668),  # today's AREA, all of it
}
osm = json.load(open('/tmp/metro-osm-heights.json'))
t = pq.read_table('data/cache/metro/overture-buildings.parquet', columns=['bbox', 'height', 'num_floors', 'geometry'])
bb = t.column('bbox').to_pylist()
hh = t.column('height').to_pylist()
fl = t.column('num_floors').to_pylist()
geoms = t.column('geometry').to_pylist()

print(f"{'box':11s} {'osm':>5s} {'osm_tag':>7s} {'matched':>7s} {'ov_h|m':>6s} {'pairs':>5s} {'med_d':>6s} {'mae':>5s} {'<=5m':>5s} {'<=15m':>6s} {'merged':>7s} {'ov_only':>7s} {'ov_n':>5s}")
for name, (w, s, e, n) in BOXES.items():
    idx = [i for i, b in enumerate(bb) if b and b['xmax'] >= w and b['xmin'] <= e and b['ymax'] >= s and b['ymin'] <= n]
    polys, meta = [], []
    for i in idx:
        try:
            polys.append(wkb.loads(geoms[i]))
            meta.append((hh[i], fl[i]))
        except Exception:
            continue
    tree = STRtree(polys)
    obs = osm.get(name, [])
    osm_polys = [Polygon(b['lonlat']).buffer(0) for b in obs]
    matched = ov_h = 0
    deltas = []
    merged = 0
    for b, poly in zip(obs, osm_polys):
        c = poly.centroid
        best = None
        for j in tree.query(c):
            og = polys[int(j)]
            if og.contains(c):
                inter = poly.intersection(og).area
                union = poly.union(og).area
                if union and inter / union >= 0.5:
                    best = int(j)
                    break
        oh = meta[best][0] if best is not None else None
        if best is not None:
            matched += 1
            if oh:
                ov_h += 1
        if b['heightM'] is not None and oh:
            deltas.append(oh - b['heightM'])
        if b['heightM'] is not None or oh or (best is not None and meta[best][1]):
            merged += 1
    otree = STRtree(osm_polys) if osm_polys else None
    ov_only = 0
    for p in polys:
        c = p.centroid
        if otree is None or not any(osm_polys[int(q)].contains(c) for q in otree.query(c)):
            ov_only += 1
    osm_tag = sum(1 for b in obs if b['heightM'] is not None)
    med = statistics.median(deltas) if deltas else float('nan')
    mae = sum(abs(x) for x in deltas) / len(deltas) if deltas else float('nan')
    w5 = sum(1 for x in deltas if abs(x) <= 5) / len(deltas) * 100 if deltas else float('nan')
    w15 = sum(1 for x in deltas if abs(x) <= 15) / len(deltas) * 100 if deltas else float('nan')
    print(f"{name:11s} {len(obs):5d} {osm_tag:7d} {matched:7d} {ov_h:6d} {len(deltas):5d} {med:6.2f} {mae:5.2f} {w5:4.0f}% {w15:5.0f}% {merged / max(1, len(obs)) * 100:6.1f}% {ov_only:7d} {len(polys):5d}")
