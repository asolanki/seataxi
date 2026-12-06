#!/usr/bin/env python3
"""
Trace a sign from a photo into a look record's `art` pieces (scripts/lib/storefrontart.ts):
SVG path data in metres on the sign's face, y down from its top-left corner.

The photo is rectified from the sign face's four corners to its real size, then each piece is
picked out by colour: a `fill` becomes the outline of its pixels (holes reversed, so non-zero
fill keeps them open), a `tube` (neon) becomes the centrelines of its pixels, or the edge of an
earlier fill. Check the result with --preview, and with `pnpm storefronts --sheet <zone>` once it
is in a record.

Needs numpy, pillow, opencv-python-headless and scikit-image:
  python3 -m pip install --user numpy pillow opencv-python-headless scikit-image

  python3 scripts/trace-sign.py photo.jpg --corners 226,93 893,41 896,449 226,474 --size 2.4 1.45 --colours
  python3 scripts/trace-sign.py photo.jpg --corners ... --size 2.4 1.45 \\
      --piece 'fill:#ede5d6:near=#d2c6b9/#d9a496:tol=22:close=7:holes=40' \\
      --piece 'tube:#ff4b3a:from=fill:clip=0,0,1.9,0.5' --preview /tmp/comet.png > pieces.json

A piece is kind:colour[:option=value...]. `colour` is what the record paints. Options:
  near=#hex[/#hex...]  the colour(s) as photographed (default `colour`); tol=ΔE (Lab distance, default 20)
  grow=m (a fill: widen it, as for an outline drawn round letters); min=cm² (drop smaller specks, default 4); close=px (closing kernel, default 5); closex=px (and a level one,
  bridging grime along a stripe without joining stripes); holes=cm² (fill smaller holes)
  clip=x0,y0,x1,y1 (m, limit to part of the face); width=m (tube diameter, default 0.025)
  from=fill (start from the last fill's mask instead of a colour); outline=m (a tube: trace the
  mask's edge inset by m, as neon round a star, instead of its centrelines); minlen=m (a tube: drop
  shorter strokes, default 0.04)
"""
import argparse
import json
import sys

import cv2
import numpy as np
from PIL import Image
from skimage.morphology import skeletonize


def hex_rgb(h):
    h = h.lstrip('#')
    return [int(h[i:i + 2], 16) for i in (0, 2, 4)]


def lab_of(rgb_img):
    return cv2.cvtColor(rgb_img.astype(np.float32) / 255.0, cv2.COLOR_RGB2LAB)


def parse_piece(spec):
    parts = spec.split(':')
    p = {'kind': parts[0], 'colour': parts[1], 'near': parts[1], 'tol': 20.0, 'min': 4.0, 'close': 5, 'closex': 0, 'holes': 0.0,
         'clip': None, 'width': 0.025, 'from': None, 'outline': None, 'minlen': 0.04, 'grow': 0.0}
    for kv in parts[2:]:
        k, v = kv.split('=', 1)
        if k in ('tol', 'min', 'width', 'holes', 'outline', 'minlen', 'grow'):
            p[k] = float(v)
        elif k in ('close', 'closex'):
            p[k] = int(v)
        elif k == 'clip':
            p[k] = [float(x) for x in v.split(',')]
        else:
            p[k] = v
    if p['kind'] not in ('fill', 'tube'):
        raise SystemExit(f'piece kind must be fill or tube: {spec}')
    return p


def path_of(polys, ppm, closed):
    out = []
    for poly in polys:
        pts = [f'{x / ppm:.3f} {y / ppm:.3f}' for x, y in poly]
        out.append('M' + ' L'.join(pts) + (' Z' if closed else ''))
    return ' '.join(out)


def trace_fill(mask):
    contours, hierarchy = cv2.findContours(mask, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_NONE)
    polys = []
    for i, c in enumerate(contours):
        approx = cv2.approxPolyDP(c, 1.2, True)[:, 0, :].astype(float)
        if len(approx) < 3:
            continue
        area = cv2.contourArea(approx.astype(np.float32), oriented=True)
        hole = hierarchy[0][i][3] >= 0
        # Outers one way round, holes the other: non-zero winding keeps the holes open.
        if (area < 0) != hole:
            approx = approx[::-1]
        polys.append(approx.tolist())
    return polys


def trace_skeleton(mask, minlen_px):
    skel = skeletonize(mask > 0)
    nbrs = [(-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1)]
    pts = set(zip(*np.nonzero(skel)))
    degree = {p: sum((p[0] + dy, p[1] + dx) in pts for dy, dx in nbrs) for p in pts}
    seen = set()
    lines = []

    def step(cur):
        return [(cur[0] + dy, cur[1] + dx) for dy, dx in nbrs if (cur[0] + dy, cur[1] + dx) in pts and (cur[0] + dy, cur[1] + dx) not in seen]

    def walk(start):
        line = [start]
        seen.add(start)
        cur = start
        while True:
            nxt = step(cur)
            if not nxt:
                return line
            cur = nxt[0]
            seen.add(cur)
            line.append(cur)
            if degree[cur] > 2:
                return line

    # Open strokes from their ends and junctions first, then the closed loops that remain.
    for start in sorted(p for p in pts if degree[p] != 2):
        seen.add(start)
        while True:
            free = step(start)
            if not free:
                break
            lines.append([start] + walk(free[0]))
    for p in sorted(pts):
        if p not in seen:
            lines.append(walk(p) + [p])
    out = []
    for line in lines:
        if len(line) < 3:
            continue
        arr = np.array([[x, y] for y, x in line], dtype=np.float32).reshape(-1, 1, 2)
        approx = cv2.approxPolyDP(arr, 1.0, False)[:, 0, :].astype(float)
        if sum(np.linalg.norm(np.diff(approx, axis=0), axis=1)) < minlen_px:
            continue
        out.append(approx.tolist())
    return out


def trace_outline(mask, inset_px):
    if inset_px > 0:
        k = int(round(inset_px)) * 2 + 1
        mask = cv2.erode(mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)))
    contours, _ = cv2.findContours(mask, cv2.RETR_LIST, cv2.CHAIN_APPROX_NONE)
    out = []
    for c in contours:
        approx = cv2.approxPolyDP(c, 1.0, True)[:, 0, :].astype(float).tolist()
        if len(approx) > 2:
            out.append(approx + [approx[0]])
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('image')
    ap.add_argument('--corners', nargs=4, required=True, help='x,y of the face: top-left, top-right, bottom-right, bottom-left')
    ap.add_argument('--size', nargs=2, type=float, required=True, help='face width and height, m')
    ap.add_argument('--ppm', type=float, default=250, help='pixels per metre of the rectified face')
    ap.add_argument('--piece', action='append', default=[])
    ap.add_argument('--colours', action='store_true', help="print the face's main colours")
    ap.add_argument('--preview', help='write the rectified face beside the traced pieces (PNG)')
    args = ap.parse_args()

    img = np.array(Image.open(args.image).convert('RGB'))
    src = np.array([[float(v) for v in c.split(',')] for c in args.corners], dtype=np.float32)
    W, H = int(round(args.size[0] * args.ppm)), int(round(args.size[1] * args.ppm))
    dst = np.array([[0, 0], [W, 0], [W, H], [0, H]], dtype=np.float32)
    face = cv2.warpPerspective(img, cv2.getPerspectiveTransform(src, dst), (W, H), flags=cv2.INTER_LINEAR)
    lab = lab_of(face)
    cm2 = 1e-4 * args.ppm * args.ppm

    if args.colours:
        data = lab.reshape(-1, 3)
        _, labels, _ = cv2.kmeans(data, 8, None, (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 20, 0.5), 3, cv2.KMEANS_PP_CENTERS)
        counts = np.bincount(labels.ravel(), minlength=8)
        for k in np.argsort(-counts):
            rgb = face.reshape(-1, 3)[labels.ravel() == k].mean(axis=0)
            print(f'#{int(rgb[0]):02x}{int(rgb[1]):02x}{int(rgb[2]):02x}  {counts[k] / counts.sum():.1%}', file=sys.stderr)

    pieces = []
    render = np.zeros((H, W, 3), dtype=np.uint8) + 40
    # The preview layers the way the build does: one layer per fill colour, in order of first
    # appearance, then the tubes.
    fills = {}
    tubes = []
    last_fill = None
    for spec in args.piece:
        p = parse_piece(spec)
        if p['from'] == 'fill':
            if last_fill is None:
                raise SystemExit('from=fill needs a fill piece before it')
            mask = last_fill.copy()
        else:
            mask = np.zeros((H, W), dtype=np.uint8)
            for near_hex in p['near'].split('/'):
                near = lab_of(np.array([[hex_rgb(near_hex)]], dtype=np.uint8))[0, 0]
                mask |= (np.linalg.norm(lab - near, axis=2) < p['tol']).astype(np.uint8) * 255
            mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
            mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (p['close'], p['close'])))
            if p['closex']:
                mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((1, p['closex']), np.uint8))
        if p['clip']:
            x0, y0, x1, y1 = [int(round(v * args.ppm)) for v in p['clip']]
            keep = np.zeros_like(mask)
            keep[max(0, y0):max(0, y1), max(0, x0):max(0, x1)] = 255
            mask &= keep
        n, labels, stats, _ = cv2.connectedComponentsWithStats(mask)
        for k in range(1, n):
            if stats[k, cv2.CC_STAT_AREA] < p['min'] * cm2:
                mask[labels == k] = 0
        if p['holes'] > 0:
            inv = 255 - mask
            n, labels, stats, _ = cv2.connectedComponentsWithStats(inv)
            for k in range(1, n):
                if stats[k, cv2.CC_STAT_AREA] < p['holes'] * cm2:
                    mask[labels == k] = 255
        if p['grow'] > 0:
            k = int(round(p['grow'] * args.ppm)) * 2 + 1
            mask = cv2.dilate(mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)))
        if p['kind'] == 'fill':
            last_fill = mask
            polys = trace_fill(mask)
            piece = {'d': path_of(polys, args.ppm, True), 'colour': p['colour'], 'kind': 'fill'}
            fills.setdefault(p['colour'], []).extend(polys)
        else:
            polys = trace_outline(mask, p['outline'] * args.ppm) if p['outline'] is not None else trace_skeleton(mask, p['minlen'] * args.ppm)
            piece = {'d': path_of(polys, args.ppm, False), 'colour': p['colour'], 'kind': 'tube', 'width': p['width']}
            tubes.extend((q, p['colour'], p['width']) for q in polys)
        if piece['d']:
            pieces.append(piece)
        print(f'{p["kind"]} {p["colour"]}: {len(polys)} paths, {len(piece["d"])} chars', file=sys.stderr)

    for colour, polys in fills.items():
        if polys:
            cv2.fillPoly(render, [np.array(q, dtype=np.int32) for q in polys], hex_rgb(colour))
    for q, colour, width in tubes:
        cv2.polylines(render, [np.array(q, dtype=np.int32)], False, hex_rgb(colour), max(1, int(width * args.ppm)))
    if args.preview:
        Image.fromarray(np.concatenate([face, render], axis=1)).save(args.preview)
    json.dump(pieces, sys.stdout)
    print()


if __name__ == '__main__':
    main()
