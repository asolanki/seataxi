"""
Buildings prototype: King County Assessor residential building records (EXTR_ResBldg.csv, from
https://aqua.kingcounty.gov/extranet/assessor/Residential%20Building.zip) joined to OSM footprints by
street address: storeys, year built, brick/stone share and grade per house. Analysis only.
"""
import csv
import re
from pathlib import Path

CSV = Path(__file__).resolve().parent.parent / 'data/cache/bldg-proto/kca/EXTR_ResBldg.csv'
WORDS = {
    'AVENUE': 'AVE', 'STREET': 'ST', 'DRIVE': 'DR', 'PLACE': 'PL', 'BOULEVARD': 'BLVD', 'COURT': 'CT', 'LANE': 'LN',
    'TERRACE': 'TER', 'ROAD': 'RD', 'PARKWAY': 'PKWY', 'NORTH': 'N', 'SOUTH': 'S', 'EAST': 'E', 'WEST': 'W',
    'NORTHEAST': 'NE', 'NORTHWEST': 'NW', 'SOUTHEAST': 'SE', 'SOUTHWEST': 'SW', 'JUNIOR': 'JR',
}


def norm(number, street):
    toks = [WORDS.get(t, t) for t in re.sub(r'[^A-Z0-9 ]', ' ', f'{number} {street}'.upper()).split()]
    return ' '.join(toks)


def load():
    out = {}
    with open(CSV, newline='', encoding='latin-1') as f:
        for r in csv.DictReader(f):
            if not r['ZipCode'].strip().startswith('981') or r['BldgNbr'].strip() != '1':
                continue
            key = norm(r['BuildingNumber'].strip(), ' '.join(r[k].strip() for k in ('DirectionPrefix', 'StreetName', 'StreetType', 'DirectionSuffix')))
            out[key] = {'stories': float(r['Stories'] or 0), 'year': int(r['YrBuilt'] or 0), 'brick': int(r['BrickStone'] or 0),
                        'grade': int(r['BldgGrade'] or 0), 'units': int(r['NbrLivingUnits'] or 0)}
    return out


def join(rows):
    kca = load()
    for r in rows:
        t = r['tags']
        if t.get('addr:housenumber') and t.get('addr:street'):
            hit = kca.get(norm(t['addr:housenumber'], t['addr:street']))
            if hit:
                r['kca'] = hit
