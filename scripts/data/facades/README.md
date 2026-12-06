# Facade zones

One file per commercial street (`<zone>.json`), with its parcels and lidar beside it (`<zone>.parcels.json`,
written by `pnpm facades fetch <zone>`, never edited by hand). The map build reads both; nothing is fetched at
build time. Code: `scripts/lib/facades.ts` (records, the parcel split, the facade kit), `src/materials.ts`
(the shader's recorded kind), `scripts/lib/storefrontkit.ts` (the businesses' signs and awnings on top).

## A zone file

```json
{
  "zone": "Broadway, Capitol Hill (E Pine St to E Roy St)",
  "box": { "south": 47.6151, "west": -122.3223, "north": 47.6251, "east": -122.3195 },
  "sources": { "<id>": { "title": "", "url": "", "author": "", "licence": "", "date": "YYYY-MM-DD", "mapillary": "<image id>" } },
  "buildings": { "<key>": { "name": "", "storeys": 2, "wall": {}, "ground": {}, "upper": {}, "top": {}, "src": "<id>", "date": "YYYY-MM-DD" } }
}
```

- `box`: every OSM outline whose centroid is inside is looked at: cut into buildings by parcel, and drawn by its
  record when it has one (outlines without one keep the generic look).
- Keys: `w<way>` (or `r<relation>`) for a whole OSM outline, `w<way>:<PIN>` for a parcel's piece of one (the
  first PIN of the building's parcels). `pnpm facades report <zone>` lists every building without a record, with
  the key to use, and every record that matches no building.

## Buildings, not outlines

An outline over two or more King County parcels (each covering at least 20 m² and 6% of it) is cut along the lot
lines between them. Pieces stay one building when a record `join`s their PINs, or when neither has a record and
their lidar roofs are within 1.5 m. Stacked condominium parcels count once. A row of shops on one lot is cut by
the record's `segments` (below). Every piece and segment gets its own lidar reading (`pieces` in the parcels
file, the same 3DEP measurement as `buildings.bin`), so its height and roof are its own.

## The record

- `name`, `address`, `notes`; `src` and `date` (the source the look was read from, and the date it shows);
  `photo` (the source the contact sheet shows).
- `storeys`: above the sidewalk, the storefront floor included. The floors share the lidar wall height unless
  `upper.floor` gives it.
- `wall`: `material` (`brick`, `terracotta`, `stucco`, `concrete`, `panel` (metal or fibre-cement), `wood`
  (siding), `glass`), `colour`, `trim` (belt course, sills, cornice).
- `ground`: the storefront band. `height` (to the top of the sign band, m), `head` (top of the glass), `bays` (on
  the longest street face; `0`: a residential or institutional ground floor, windowed like the floors above),
  `glass` (share of each bay that is glass; the rest is pier), `frame`, `bulkhead` {`height`, `colour`},
  `entries` (bays with a recessed door, 0 = leftmost seen from the street), `solid` (bays that are wall),
  `awnings` [{`bays`, `type`, `colour`, `stripe`, `valance`, `src`, `date`}] (they replace the businesses' own;
  an empty list draws none), `wrap` (storefronts round a corner onto the side street too).
- `upper`: one band, or a list of bands up the building with `count` floors each: `windows` (`punched`,
  `paired`, `triple`, `ribbon`, `curtain`, `none`), `bay` (window spacing, 1-7.2 m), `width` and `height` (glass
  share of a bay and of a floor), `frame` (`wall`, `light`, `dark`), `floor` (m), `wall` (a band's own wall).
- `top`: `kind` (`cornice`, `parapet`, `flat`), `height`, `depth`, `colour`.
- `details`: `bay_windows` or `balconies` on the longest street face: `at` (centres, 0..1), `width`, `depth`,
  `floors` [first, last] (1 = ground), `windows`.
- `segments`: separate buildings on one outline and lot (a row of one-storey shops): `width` along the street
  face from its left seen from the street (the last takes the rest), and any of `name`, `storeys`, `wall`,
  `ground`, `upper`, `top`, `details`, `notes` laid over the record's. Needs `faces`, the bearing (0 north, 90
  east) the street face looks toward.

Colours are `#rrggbb` as the thing looks in daylight.

## How it is drawn

Each street face is a storefront band (piers, a sign band, set-back glass in Facade.ShopGlass with bulkheads,
recessed entries with their returns and tile floor), the upper floors (one quad per band in Facade.Recorded: the
shader draws the material and the window grid, centred on the face), and the wall above them; then a belt course,
the cornice or parapet coping, and the details. Party and courtyard walls are blank. The storefront kit hangs the
businesses' signs over the glass (at `ground.head`) and draws the facade's awnings.

## Sources

Mapillary 360° images (CC BY-SA 4.0, "Mapillary contributors"), cropped toward the building, are the default; the
source keeps the image id as `mapillary`. Street View may be looked at; nothing may be derived from it.

## Checks

- `pnpm facades report [zone]`: outlines, pieces, records, buildings without a record, stale records.
- The map build stops on any malformed record.
