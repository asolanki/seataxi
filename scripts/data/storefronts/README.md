# Storefront zones

One file per commercial zone (`<zone>.json`), so helpers working on different zones never edit the
same file. The map build and `pnpm storefronts` read every file here. Code: `scripts/lib/storefronts.ts`
(frontage matching), `scripts/lib/storefrontkit.ts` (records and the kit), `scripts/lib/storefrontart.ts`
(traced signs), `scripts/lib/glyphatlas.ts` (lettering).

## A zone file

```json
{
  "zone": "Pike/Pine",
  "about": "what the zone covers",
  "boxes": [{ "south": 47.6105, "west": -122.3295, "north": 47.6205, "east": -122.3115 }],
  "blocks": [{ "name": "E Pike 700-1100", "street": "East Pike Street", "from": 700, "to": 1199 }],
  "sources": { "<id>": { "title": "", "url": "", "author": "", "licence": "", "date": "YYYY-MM-DD", "image": "" } },
  "records": { "n<osm node id>|w<osm way id>": { "name": "OSM name", "checked": "YYYY-MM-DD", "...": "" } }
}
```

- `boxes`: every named OSM business inside them gets a frontage. Boxes of different zones must not overlap
  (the build stops if they do). `blocks` only break the report down.
- A record is keyed by the business's OSM element and keeps its OSM `name` (the report flags renames).
- Every observed field carries `src` (a source id of this file) and `date` (the date the source shows).

## Matching (scripts/lib/storefronts.ts)

A business lands on the smallest building holding its OSM point, else the nearest within 6 m, else the
building carrying its own address within 40 m (points drawn out in the street). A `building:part` that is
also tagged a building and stands in no outline (King County's `building=retail` + `building:part=yes`
blocks, like the Harvard Market under the Broadway QFC) hosts too. Its frontage is that building's wall
run facing its `addr:street` squarely (within ~32°), or, when no wall does, at a diagonal street's angle
(within ~49°: grid-aligned blocks on Olive Way and Madison). A building with no wall on its own street
takes the nearest named street it does face, named pedestrian streets and promenades included (a named
footway that is not a sidewalk or crossing: the Alaskan Way piers front the Waterfront Trail, ~40 m from
Alaskan Way itself). Doors on one run sit at least 3.5 m apart
where the run has room (points bunched deep inside a mall block spread along its street face). Canopies
(`building=roof`/`carport`: the Market's sidewalk roofs, gas-station canopies) host a business only when no
building holds its point, and never hide a wall from the street. Fix a single odd case with the record's
`match`, not the rules.

## The record

- `match`: `skip` (a duplicate OSM point, with why), `secondary` (basement or upstairs: a plaque by the door),
  `width` (the frontage's real width, m; it may exceed the 16 m default share, as Elliott Bay's 25 m does),
  `host` (the OSM way id of the building whose street wall it really fronts, when its point sits in the
  building behind: the Main Arcade's tenants front the low arcade along Pike Place).
- `signs[]`: one per sign the photo shows (a shop often has a board and a blade, or a channel sign and door
  vinyl), each
  - `kind`: `fascia` (a painted or printed board; with `board`, `width` and `height` and no lines, a plain
    coloured band), `box` (a lightbox cabinet; `lit`, its rim `frame`),
    `channel` (letters built out from the wall: `depth`, m, default 0.08; `raceway` colour when they sit on
    one; `lit` when their faces glow), `wall` (lettering painted on the wall, unlit), `neon` (neon lettering on
    the wall, or in the window with `mount: "window"`; a `board` is its backing), `window` (vinyl or gold
    leaf on the glass), `blade` (projecting on a bracket; `width` is how far it reaches out), `marquee`;
  - `lines[]` (`text`, `style`: `sans`/`serif`/`slab`/`script`/`display`, `colour`, `size` = cap height m as
    measured in the photo (drawn at that size, scaled down only to fit the sign's `width` and `height`; an
    unsized line takes its kind's real size, below), `neon`, `tracking` (letter spacing, em, for
    tracked-out capitals));
  - `board`, `lit` (glows after dark: lightbox faces, lit channel faces; `"bright"` where the night photo
    shows it outshining the shop windows), `lamps` (gooseneck lamps over a painted board, their glow
    colour), `tube` (neon outline colour);
  - `mount`: `window` (neon hung behind the glass) or `awning` (any kind lettered on the awning's front: its
    valance, or a canopy's fascia, grows to hold it);
  - `at` (centre along the frontage, 0..1 from its left seen from the street), `width`, `height`, `y`
    (bottom, m). A wall sign never hides behind an awning or canopy in front of it: where its `y` (or the
    default over the glass) would put it behind one, it rises till it stands over the awning's top and is
    seen over its front edge from 15 m out at eye height, or, behind a `canopy`, stands on the canopy's
    front edge. A blade rises over an awning under its bracket where the wall has room;
  - `sized`: how `width`, `height`, `y` and the lines' sizes were measured. `photo`: scaled off the photo
    `src` cites, against the storefront in it (the door, 2.1 m, or the glass head; for a camera square on,
    pixels per metre at the wall's distance). `site`: the business's own dimensions. Without it the sizes
    are the record's reading of the photo, and what the record leaves out is the kind's real size
    (`SIGN_SIZES` in `scripts/lib/storefrontkit.ts`: the medians of the pilot's measured signs; a fascia
    board's letters 0.43 m on a 0.8 m board, a lightbox's 0.34 m on 0.65 m, channel letters 0.4 m, a blade
    reaching 1.2 m, 1.1 m tall, its letters 0.2 m);
  - `basis`: `photo` (read from the street photo `src` cites) or `brand` (the photo is unreadable or blocked:
    type, font and colours from the business's own site and logo, which `src` cites);
  - the traced sign: `art`, `artSource`, `artFrom` (below).

  A record without `signs` gets a sign derived from its category and whatever branding is known (a chain's
  colours and type, its record's own paint and awning; `scripts/lib/signlook.ts`), seeded by its OSM key so
  it never changes between builds and no two neighbours on a wall share a template (type, type style,
  board), unless its awning carries the name (`valance`). An empty `signs` list draws none (a door with no
  sign, like the Pink Door's, or one whose sign the map builds by hand, like a theatre's marquee).
- `awning`: `type` (`none`/`fixed`/`retractable`/`canopy`: a flat slab with a tall fascia, as a corner
  bank's or the college bookstore's), `colour`, `stripe`, `valance` (a line), `from`/`to`, and measured from
  the photo: `depth` (how far it reaches out, m), `height` (its valance or fascia), `y` (the valance's
  bottom over the sidewalk, m). On a building whose facade record draws its own awnings, the record's
  `valance` is lettered on the facade's awning nearest the shop.
- `storefront`: `glazing` (0..1), `door` (0..1), `head` (top of glass, m), `bulkhead` {`material`, `colour`,
  `height`}, `frame`, `surround`.
- `upper`: facade `material`, `colour`; `host: true` when it is the whole building's colour.
- `extras[]`: `mural` (colour bands), `neon_tubes`, `string_lights`, `seating`, `patio`, `lamps`, with `note`.
- `vision`: what a later imagery pass should fill or re-check; `notes`: anything a reviewer needs.

Colours are `#rrggbb` as the thing looks in daylight (not the photo's exposure).

## Signs: traced art first

Draw the real sign wherever a source supports it. In order of preference, recording which in `artSource`:

1. **`logo`**: the business's own published vector logo (an SVG on its site or in a press kit), scaled to the
   sign's real size and recoloured to match the sign as photographed. `pnpm storefronts:svg <file|url>
   --width <m> [--colour '#from=#to'] [--tube '#colour=width']` prints the pieces. Cite the URL.
2. **`photo`**: traced from a clear photo (Wikimedia Commons, the business's own photos or raster logo,
   Mapillary) with `python3 scripts/trace-sign.py` (rectifies the sign from its four corners and picks pieces
   by colour; `--help` lists the options, `--preview` shows the result). Cite the photo.
3. **Lettering**: `lines` in the closest style class, when nothing usable exists or the photo is too oblique,
   blocked or dark to trace.

`art` is a list of pieces, each `{ "d": SVG path data, "colour", "kind": "fill" | "tube", "width"? }`:

- Coordinates are metres on the sign's face, y down from its top-left corner (an SVG drawn in metres). The
  face is the board (`width` x `height`, default the art's extent); a blade shows the art on both faces.
- `fill`: painted or lit area. Fills of one colour form one layer; layers stack in order of first appearance
  (draw a background disc first, letters after). Non-zero winding: holes run the other way round.
- `tube`: neon. The path is the tube's centreline (`width` its diameter, default 0.025 m); it is built as
  geometry and glows after dark.
- `artFrom`: `{ "src": "<source with an image>", "corners": [[x,y] top-left, top-right, bottom-right,
  bottom-left] }`, the sign face in pixels of that source's `image` URL (a Mapillary source: of its 2048 px
  image). `pnpm storefronts --sheet <zone>` writes a review page with every traced sign beside its source
  crop: check every trace there.

Each traced fill becomes a signed distance field of at most 256 px (at most 320 px/m) in its tile's art page,
built at map build time; nothing traced is rasterised in the browser. Keep pieces tidy: a few kilobytes of
path per sign. **Tube geometry and art quads count toward their tile's vertices: a tile past 65,535
vertices pushes every tile's index buffer to 32 bits**, so simplify tubes (the tracer does, to a pixel) and
don't trace texture or grime.

Ordinary lettering is glyph runs over one constant SDF glyph atlas (`glyphs.bin`, about 110 KB gzip for all
five styles): a sign costs its tile a glyph index and an advance per letter.

## Sources and licences

- **Wikimedia Commons**: CC BY / CC BY-SA photos. Give the source `author` and `licence`: the in-game
  attribution line credits every author by licence automatically.
- **Mapillary**: the default photo source for zones with thin Commons coverage (CC BY-SA 4.0; `author`:
  "Mapillary contributors"). Token: `MAPILLARY_TOKEN` in `.env`, never committed or printed. Search
  `https://graph.mapillary.com/images?bbox=...&fields=id,captured_at,compass_angle,thumb_2048_url,geometry`
  in a small box in front of the frontage (the API returns at most 2000 images, in no useful order); prefer
  daylight images from across the street whose `compass_angle` faces the storefront, newest `captured_at`
  first. A panorama's `thumb_original_url` is sharp enough to trace from. Image URLs expire: the source
  keeps the image id as `mapillary` and links `https://www.mapillary.com/app/?pKey=<id>`.
- **The business's own site, photos and logos**: may be traced for its signs. Cite the page.
- **OpenStreetMap** tags (ODbL): the `osm` source.
- Google Street View may be looked at; nothing may be derived from it.

## The hand-pass bar

A zone's well-known places (the ones a local would name) get a hand pass: the traced sign(s), neon checked
against a night photo where one exists, storefront and upper facade colours, awning and extras, each checked
against at least two sources where they exist, with `notes` on anything not drawn.

## Checks

- `pnpm storefronts [--zone <file name>]`: per zone and block, the match rate, records, how the signs are
  sourced, the sign types shown and what each was read from (photo, brand, derived), unmatched businesses
  with the reason, malformed records, and stale ones (OSM re-surveyed after `checked`, renamed or gone);
  then, city-wide, how many distinct sign looks the streets show and how many neighbours share a template.
- `pnpm storefronts --sheet <zone> [out.html]`: the traced-sign review page.
- `pnpm storefronts:shots --url <dev server> --out <dir> --street 'Broadway East:100-699' [--keys …]`: each
  business's sign by day and by night, seen from the street-side spot at eye height that sees most of it
  (rays cast from spots across the street, and along the sidewalk for a blade, through the trees, props and
  buildings), for checking records against their photos.
- `pnpm world:check --only signs` (in CI's world:check, gated): every recorded sign was drawn, its wall
  faces a street, and from some spot on the street at eye height its whole face is seen past buildings,
  awnings and canopies (`sign-missing`, `sign-off-street`, `sign-in-facade`, `sign-behind-awning`,
  `sign-hidden`), and past the trees (`tree-hidden`); `scripts/check/README.md` has the details.
- The map build stops on any malformed record.
