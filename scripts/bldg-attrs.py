"""
Buildings prototype: the attribute half of the report, over /tmp/bldg-proto.json (bldg-proto.py's
output): King County Assessor join (storeys, year built, brick) and the NAIP roof colour classes.
Analysis only.  Run: /tmp/metrovenv/bin/python scripts/bldg-attrs.py
"""
import collections
import colorsys
import json

import numpy as np

from bldg_kca import join

rows = json.load(open('/tmp/bldg-proto.json'))
join(rows)


def roof_class(hexcol):
    r, g, b = (int(hexcol[i:i + 2], 16) / 255 for i in (1, 3, 5))
    h, s, v = colorsys.rgb_to_hsv(r, g, b)
    h *= 360
    if s < 0.1:
        return 'white' if v > 0.82 else 'light grey' if v > 0.62 else 'grey' if v > 0.42 else 'dark grey'
    if h < 18 or h > 340:
        return 'red'
    if h < 50:
        return 'brown' if v < 0.7 else 'tan'
    if h < 170:
        return 'green'
    return 'blue grey' if s < 0.2 else 'blue'


for box in ('capitol', 'wallingford', 'madrona', 'downtown'):
    rs = [r for r in rows if r['box'] == box]
    houses = [r for r in rs if r['house']]
    addr = [r for r in rs if r['tags'].get('addr:housenumber')]
    k = [r for r in rs if 'kca' in r]
    print(f'\n== {box}: {len(rs)} footprints, {len(addr)} with an address, {len(k)} joined to the assessor ({len(k) / max(1, len(addr)) * 100:.0f}% of addressed)')
    if k:
        st = collections.Counter(r['kca']['stories'] for r in k)
        print('  storeys:', dict(sorted(st.items())))
        dec = collections.Counter(min(2020, r['kca']['year'] // 10 * 10) for r in k)
        print('  built by decade:', dict(sorted(dec.items())))
        print(f"  brick/stone ≥ 50%: {sum(1 for r in k if r['kca']['brick'] >= 50)}, any brick: {sum(1 for r in k if r['kca']['brick'] > 0)}")
        # Lidar top per assessor storey count: is storeys a usable fallback where lidar is missing?
        for s in sorted(st):
            hs = [r['lidar_top'] for r in k if r['kca']['stories'] == s and 'lidar_top' in r]
            if len(hs) >= 3:
                print(f'    {s:g} storeys: lidar top median {np.median(hs):.1f} m (p10 {np.percentile(hs, 10):.1f}, p90 {np.percentile(hs, 90):.1f}), n={len(hs)}')
    cls = collections.Counter(roof_class(r['naip_roof']) for r in rs if r.get('naip_roof'))
    print('  NAIP roof classes:', dict(cls.most_common()))
    for c in ('red', 'brown', 'green', 'blue', 'white', 'dark grey'):
        ex = [r for r in rs if r.get('naip_roof') and roof_class(r['naip_roof']) == c and r['tags'].get('addr:housenumber')][:2]
        for r in ex:
            print(f"    {c}: {r['tags']['addr:housenumber']} {r['tags'].get('addr:street')} {r['naip_roof']} (trees {r['tree_share']})")

# Houses the user can check: one line per house with everything we know.
print('\n== check list')
for box in ('capitol', 'wallingford', 'madrona'):
    hs = [r for r in rows if r['box'] == box and r['house'] and 'kca' in r and 'lidar_roof' in r]
    hs.sort(key=lambda r: r['id'])
    for r in hs[:: max(1, len(hs) // 4)][:4]:
        t, lr, kc = r['tags'], r['lidar_roof'], r['kca']
        roof = f"{r['naip_roof']} ({roof_class(r['naip_roof'])})" if r.get('naip_roof') else 'under leaves'
        print(f"  {t['addr:housenumber']} {t['addr:street']} ({box}): built {kc['year']}, {kc['stories']:g} storeys, brick {kc['brick']}% | "
              f"lidar {r['lidar_top']} m ridge, eaves ~{round(r['lidar_top'] - lr['rise'], 1)} m, {lr['shape']} {lr['pitch']}°"
              f"{' ridge ' + str(r['lidar_ridge']) + '°' if 'lidar_ridge' in r else ''} | roof {roof} | today {r['cur_top']} m {r['cur_roof']}")
