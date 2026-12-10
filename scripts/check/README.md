# Map checks

Headless, deterministic checks over the built map (`public/map`, plain or `.gz`), no browser and no
timings. They share `loadmap.ts` (the shipped map in Node) and `counts.ts` (findings per kind and severity).

What gates CI (`.github/workflows/ci.yml`, job `build`) is what a player would notice; everything
else reports:

- `roads:check --key-streets`: no key street (`keystreets.ts`) may gain severe sites, or major and
  severe together, over `keystreets.baseline.json`, the only stored baseline. A PR that improves a key
  street lowers its line there (`--write-key-streets`; the job summary says when). Target 0/0.
- `budgets:check`: the first drive's download under `FIRST_DRIVE_MB` (`budgets.ts`), main's + 0.5 MB.
- `firstframe:check` (after the preview's smoke test, the one check in a browser): each start's
  landmark in its first frame, at desktop and phone size (`firstframe.ts`, `landmark` in `src/starts.ts`).
- Everything else roads, traffic and world find is counted in the `report` job's summary against
  main's last run (`report.ts`) and never fails. Use the checks as tools: `--near=x,z,r`, `--json`.

## The checks

- `pnpm roads:check`: the road-surface audit. See the header of `roads.ts`. A whole-map run opens with
  the key streets (`keystreets.ts`: Pike, Pine, Broadway, Madison, Denny Way, Aurora, I-5, I-90, Mercer,
  Alaskan Way) against `keystreets.baseline.json`.
  Its lane tracks (`tracks.ts`) are shared with traffic:check.
- `pnpm traffic:check`: every lane Traffic drives, at the height `src/traffic.ts` gives its cars (the
  terrain grid on a ground street, the deck profile of `src/trafficdeck.ts` on a freeway or a bridge),
  against the road surface under it: `traffic-under` (cars driven inside or under the road) and
  `traffic-over` (floating over it), minor/major/severe at 0.5/1.5/3 m; about a minute on the whole map. See the header of `traffic.ts`.
- `pnpm world:check`: buildings, props and people, places, water and storefront signs (below).
- `pnpm budgets:check`: the first drive's download (gated), mesh and per-spot draw numbers (below).
- `pnpm firstframe:check --url <deployed build>`: taps each start's tile and fails when its landmark
  is off screen, under the HUD or behind something in the first frame. See the header of `firstframe.ts`.

## world:check

`pnpm world:check [--map public/map] [--only buildings,props,places,water,signs] [--near=x,z,r] [--top 15] [--json out.json] [--recall]`

| section | kinds |
|---|---|
| buildings | `floating` (a solid's wall foot over the ground or roof under it), `buried` (its top under the ground), `in-lane` (a wall inside a roadway at its level), `on-sidewalk` (a wall across the band walkers keep to), `lidar-height` (the roof off the 2021 lidar's; only with `data/cache/buildings.bin`), `letters-size`, `letters-mirrored`, `letters-off-street`, `letters-glyph` (storefront lettering) |
| props | `prop-in-lane` (furniture, trees, park kits, street-name posts, sitters and camp items inside a roadway), `canopy-deck` (a canopy into a deck over it), `post-deck` (a light, signal, street-name post or park kit reaching into a deck over it), `walk-on-freeway` (an open sidewalk alongside a freeway) |
| places | `place-unreachable` (from a daily-shift start), `place-off-road`, `place-on-freeway`, `place-shared` (two places on one stop), `place-unmarked` (a storefront record's sign not lettered near the stop), `road-unrouted` (a drivable road with no route graph node, so no fare or route drives it; minor/major/severe from 0/50/200 m long, and the section prints the total km) |
| water | `road-underwater`, `water-open` (water the taxi can reach from a road with no collider between) |
| signs | every storefront record's sign (and awning valance) as the map build drew it (`storefront-signs.json`): `sign-missing` (not drawn, with the build's reason, or no lettering or board of it in its tile), `sign-off-street` (its wall faces no street, or no spot on a street or sidewalk is in front of it), `sign-in-facade` (inside or behind its own building's wall), `sign-behind-awning` (an awning, canopy or board in front of it), `sign-hidden` (behind other buildings), `tree-hidden` (only tree crowns hide it). Seen means: from some spot 1.6 m over a street or sidewalk in front of it (5-40 m out and up to 55° off square; a blade, 4-32 m along the wall), every sight line to its face's middle and corners is clear |

Findings are minor, major or severe, with a name (a street, a sign's text, a place), the game x/z
and the measured value. `--recall` puts historical defects back into the loaded map (1221 Minor
Ave's gap and its 5-storey guess, #51's 65 m lettering, signals on their OSM junction nodes, a tree
through the Aurora approach, #52's sidewalks on I-5's shoulder, and a few synthetic cases) and
reports which each check catches. A whole-map run takes about four minutes.

## budgets:check

`pnpm budgets:check [--map public/map] [--dist dist]`

The first drive's download: the map files it waits for (map.bin, map.json and the tiles and
districts within 800 m of the spawn) plus the page itself before its first frame (index.html, the
entry script, its modulepreloads and stylesheets and any .wasm they fetch, gzipped, from `vite
build`'s dist/, so run that first); fails over `FIRST_DRIVE_MB`. Also the largest files, the largest tile mesh and
far/region unit and how many meshes need 32-bit indices, and at each benchmark spot
(`scripts/bench/spots.ts`) for the desktop and phone tiers: tiles resident, meshes within draw
distance and the triangles they draw at the runtime's LOD rules (tile LOD, terrain levels, prop
ranges, far-field ranges), reported.
