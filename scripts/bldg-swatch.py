"""
Buildings prototype: re-sample NAIP roof colours into /tmp/bldg-proto.json and draw a swatch sheet
(the roof as NAIP shows it beside the colour picked for it) at /tmp/bldg-swatches.png. Analysis only.
"""
import json

import numpy as np
from PIL import Image, ImageDraw
from pyproj import Transformer

from bldg_naip import roof_colours, window

rows = json.load(open('/tmp/bldg-proto.json'))
for r in rows:
    r.pop('naip_roof', None)
roof_colours(rows)
json.dump(rows, open('/tmp/bldg-proto.json', 'w'))

ADDR = ['1204 18th Avenue East', '1206 16th Avenue East', '1234 17th Avenue East', '1116 18th Avenue East', '1210 18th Avenue East',
        '1141 20th Avenue East', '1111 31st Avenue', '3015 East Spring Street', '950 Martin Luther King Junior Way', '1416 29th Avenue',
        '2308 North 42nd Street', '4029 Meridian Avenue North', '4137 Corliss Avenue North', '4130 Bagley Avenue North', '1142 18th Avenue East',
        '2912 East Spring Street']
tiles = []
for box in ('capitol', 'madrona', 'wallingford'):
    rs = [r for r in rows if r['box'] == box]
    lons = [p[0] for r in rs for p in r['ring']]
    lats = [p[1] for r in rs for p in r['ring']]
    rgb, aff, crs = window(box, (min(lons) - 0.0002, min(lats) - 0.0002, max(lons) + 0.0002, max(lats) + 0.0002))
    tf = Transformer.from_crs('EPSG:4326', crs, always_xy=True)
    inv = ~aff
    img = np.moveaxis(rgb[:3], 0, -1)
    for r in rs:
        name = f"{r['tags'].get('addr:housenumber')} {r['tags'].get('addr:street')}"
        if name not in ADDR:
            continue
        xs, ys = tf.transform([p[0] for p in r['ring']], [p[1] for p in r['ring']])
        cs = [inv * (x, y) for x, y in zip(xs, ys)]
        c0, c1 = int(min(c[0] for c in cs)) - 4, int(max(c[0] for c in cs)) + 4
        r0, r1 = int(min(c[1] for c in cs)) - 4, int(max(c[1] for c in cs)) + 4
        tile = Image.new('RGB', (240, 140), (255, 255, 255))
        tile.paste(Image.fromarray(img[r0:r1, c0:c1]).resize((120, 120), Image.NEAREST), (0, 0))
        d = ImageDraw.Draw(tile)
        if r.get('naip_roof'):
            d.rectangle([122, 0, 240, 120], fill=r['naip_roof'])
        else:
            d.text((130, 50), f"leaves {r.get('naip_leafy')}", fill=(0, 0, 0))
        d.text((2, 124), name[:36], fill=(0, 0, 0))
        tiles.append(tile)
W = 4
sheet = Image.new('RGB', (240 * W, 140 * ((len(tiles) + W - 1) // W)), (255, 255, 255))
for i, t in enumerate(tiles):
    sheet.paste(t, ((i % W) * 240, (i // W) * 140))
sheet.save('/tmp/bldg-swatches.png')
print(len(tiles), 'swatches;', sum(1 for r in rows if r.get('naip_roof')), 'of', len(rows), 'roofs coloured;',
      sum(1 for r in rows if r.get('naip_leafy', 0) > 0.7), 'under leaves')
