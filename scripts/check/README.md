# Map checks

Headless, deterministic checks over the built map (`public/map`, plain or `.gz`), no browser and no
timings. They share `loadmap.ts` (the shipped map in Node) and `baseline.ts` (the gate).

The gate (roads and world) fails in CI on a finding site its committed baseline does not hold (no
baseline site of the same kind and the same or a worse severity within 8 m for roads, 25 m for the
world), or on a kind/severity count above the baseline's, so one fix cannot hide one new defect. A
PR that changes a check itself rewrites that check's baseline with `--write-baseline` and says why.

Fixes don't edit baselines: on main CI runs the gate with `--ratchet`, and when a run passes and
differs from its baseline (lower counts, or sites re-measured) a bot commit (`[skip ci]`) writes
the run's baseline to main, so counts only go down and PRs don't conflict over these files. Kinds a
run didn't measure (the lidar check without `data/cache/buildings.bin`) keep their baseline lines.
The budgets baseline is not ratcheted: its numbers move both ways within their 5%.

- `pnpm roads:check`: the road-surface audit. See the header of `roads.ts`. Its report opens with the
  key streets (`keystreets.ts`: Pike, Pine, Broadway, Madison, Denny Way, Aurora, I-5, I-90, Mercer,
  Alaskan Way), whose major and severe sites are recorded per street in `roads.baseline.json`
  (`keyStreets`): neither the severe count nor major and severe together may rise, so a severe site
  that becomes major passes. The target is zero. `--selftest` puts a step, a launch crest, a
  dip, a post in a lane and a hole into the loaded map at a quiet street and fails unless each is
  caught (`roads-selftest.ts`); CI runs it after the audit.
  Its lane tracks (`tracks.ts`) are shared with traffic:check.
- `pnpm traffic:check`: every lane Traffic drives (a road with a speed limit), at the height
  `src/traffic.ts` gives its cars (the terrain grid on a city road, or the road's shipped height profile
  where it leaves the grid: a deck, a bore, a stretch lifted over a lower road; the probed deck profile of
  `src/trafficdeck.ts` on a freeway), against the road surface under it: `traffic-under` (cars driven
  inside or under the road) and `traffic-over` (floating over it), minor/major/severe at 0.5/1.5/3 m.
  Gated by `traffic.baseline.json`; about 20 s on the whole map. See the header of `traffic.ts`.
- `pnpm world:check`: buildings, props and people, places, water and storefront signs (below).
- `pnpm budgets:check`: download, mesh and per-spot draw budgets (below).

## world:check

`pnpm world:check [--map public/map] [--only buildings,props,places,water,signs] [--near=x,z,r] [--top 15] [--json out.json] [--baseline scripts/check/world.baseline.json] [--write-baseline] [--recall]`

| section | kinds |
|---|---|
| buildings | `floating` (a solid's wall foot over the ground or roof under it), `buried` (its top under the ground), `in-lane` (a wall inside a roadway at its level), `on-sidewalk` (a wall across the band walkers keep to), `lidar-height` (the roof off the 2021 lidar's; only with `data/cache/buildings.bin`), `letters-size`, `letters-mirrored`, `letters-off-street`, `letters-glyph` (storefront lettering) |
| props | `prop-in-lane` (furniture, trees, park kits, street-name posts, sitters and camp items inside a roadway), `canopy-deck` (a canopy into a deck over it), `post-deck` (a light, signal, street-name post or park kit reaching into a deck over it), `walk-on-freeway` (an open sidewalk alongside a freeway) |
| places | `place-unreachable` (from a daily-shift start), `place-off-road`, `place-on-freeway`, `place-shared` (two places on one stop), `place-unmarked` (a storefront record's sign not lettered near the stop) |
| water | `road-underwater`, `water-open` (water the taxi can reach from a road with no collider between) |
| signs | every storefront record's sign (and awning valance) as the map build drew it (`storefront-signs.json`): `sign-missing` (not drawn, with the build's reason, or no lettering or board of it in its tile), `sign-off-street` (its wall faces no street, or no spot on a street or sidewalk is in front of it), `sign-in-facade` (inside or behind its own building's wall), `sign-behind-awning` (an awning, canopy or board in front of it), `sign-hidden` (behind other buildings), `tree-hidden` (only tree crowns hide it). Seen means: from some spot 1.6 m over a street or sidewalk in front of it (5-40 m out and up to 55° off square; a blade, 4-32 m along the wall), every sight line to its face's middle and corners is clear |

Findings are minor, major or severe, with a name (a street, a sign's text, a place), the game x/z
and the measured value. `--recall` puts historical defects back into the loaded map (1221 Minor
Ave's gap and its 5-storey guess, #51's 65 m lettering, signals on their OSM junction nodes, a tree
through the Aurora approach, #52's sidewalks on I-5's shoulder, and a few synthetic cases) and
reports which each check catches. A whole-map run takes about two minutes.

Lowering a count after a fix: nothing to do; main's CI ratchets the baseline after the merge.

## budgets:check

`pnpm budgets:check [--map public/map] [--dist dist] [--baseline scripts/check/budgets.baseline.json] [--write-baseline]`

The first drive's download: the map files it waits for (map.bin, map.json and the tiles and
districts within 800 m of the spawn) plus the page itself before its first frame (index.html, the
entry script, its modulepreloads and stylesheets and any .wasm they fetch, gzipped, from `vite
build`'s dist/, so run that first); limit 11 MB. Also the largest files, the largest tile mesh and
far/region unit and how many meshes need 32-bit indices, and at each benchmark spot
(`scripts/bench/spots.ts`) for the desktop and phone tiers: tiles resident, meshes within draw
distance and the triangles they draw at the runtime's LOD rules (tile LOD, terrain levels, prop
ranges, far-field ranges). Fails over a limit or more than 5% over the baseline.
