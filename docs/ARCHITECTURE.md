# SeaTaxi architecture

> In flux: the road-height solver (`scripts/lib/streets.ts`, `scripts/lib/highways.ts`; RoadSolver) is being reworked, so that section will change.

A browser driving game over a toon-shaded Seattle: three.js r187, Rapier 0.21 (WASM), Vite, TypeScript. The map is built offline into `public/map/` (gitignored); the page only decodes what the build wrote. Coordinates everywhere: metres, origin at the original city centre, +x east, +z south, +y up (NAVD88) ([scripts/build-map.ts](../scripts/build-map.ts) header).

## Map build

1. **Source data.** [scripts/fetch-data.ts](../scripts/fetch-data.ts) (`pnpm map:fetch`) downloads OSM (Overpass) and USGS 3DEP elevation into `data/cache/` (not in git). CI and new machines take a pinned snapshot instead: [scripts/data.sh](../scripts/data.sh) `pull` fetches the GitHub release asset named in [data/VERSION](../data/VERSION); `publish` uploads a new one. Both record the tag in `data/cache/VERSION`, and `pnpm map:build` refuses to run when it is not `data/VERSION`'s, so a local map is always built from CI's inputs. The playable area is [scripts/area.ts](../scripts/area.ts): the core (`AREA`) and the 2 km lattice squares the map grows by (`CELL_GROUPS`; `MAP_AREAS` lists what a build uses, today the core alone), whose inputs (the metro OSM extract and the 2 m metro DEM tiles, refreshed by [scripts/fetch-metro.ts](../scripts/fetch-metro.ts), and each square's measured buildings, in `data/cache/areas/`) ride in the same snapshot as a second asset; inputs kept in git are in [scripts/data/](../scripts/data/) (storefront records per zone, the park-detail OSM extract).
2. **Build.** [scripts/build-map.ts](../scripts/build-map.ts) (`pnpm map:build`), one `main()` with the work in [scripts/lib/](../scripts/lib/), in this order:
   - terrain and lakes ([mapdata.ts](../scripts/lib/mapdata.ts));
   - roads: built, roadbeds moved, tunnel lids raised, covered freeway sunk, carved into the terrain, street meshes, barriers, portals, piers, seawall ([streets.ts](../scripts/lib/streets.ts), [structures.ts](../scripts/lib/structures.ts), [waterfront.ts](../scripts/lib/waterfront.ts));
   - buildings with storefronts and lettering, sitters, houseboats, landmarks, parks ([city.ts](../scripts/lib/city.ts), [storefronts.ts](../scripts/lib/storefronts.ts), [storefrontkit.ts](../scripts/lib/storefrontkit.ts), [landmarks.ts](../scripts/lib/landmarks.ts), [parks.ts](../scripts/lib/parks.ts));
   - the highway region and far field outside the core ([highways.ts](../scripts/lib/highways.ts), [farfield.ts](../scripts/lib/farfield.ts)), stadiums, trees and street furniture;
   - a street-grade audit against the raw lidar, printed in every build log ([grades.ts](../scripts/lib/grades.ts));
   - output: collision ([collision.ts](../scripts/lib/collision.ts)), route graph ([routes.ts](../scripts/lib/routes.ts)), lookup tables ([tables.ts](../scripts/lib/tables.ts)) cut into districts with the route backbone ([districts.ts](../scripts/lib/districts.ts), [mapindex.ts](../scripts/lib/mapindex.ts)), scenery cells ([scenery.ts](../scripts/lib/scenery.ts)), water table ([watertable.ts](../scripts/lib/watertable.ts)), tiles with their props, vector chunks and sign atlases, sizes (the build log's `bytes:` table lists every map.json key and map.bin section).
3. **Output** in `public/map/`, each file with a `.gz` sibling (the page fetches `.gz` first; the release ships only `.gz`). The map streams in two units on fixed lattices ([src/streamconfig.ts](../src/streamconfig.ts)): 500 m **stream tiles** (what you see and collide with) and 2 km **districts** (street tables and the local route graph), laid on the district lattice of [scripts/lib/lattice.ts](../scripts/lib/lattice.ts) so a district's id never changes as the map grows. Today's map is one area, so a new area is more tiles and districts on the same lattice. Every file a build writes ends in a 16-byte stamp, `STMP` and the build id `map.json` carries as `build` ([src/binview.ts](../src/binview.ts) `stampOf`); the page refuses a file from another build and asks for a reload.

| file | holds | read by |
|---|---|---|
| `map.json` | the index: build id, grid layouts, buffer views, tile, district, vector-chunk lists, spawn, places, sitters, encampments, neighbourhoods, monorail, Dick's sites, the Market's crowd lines, far/region layer tables, attribution | [src/map.ts](../src/map.ts) |
| `map.bin` | whole-map overview (8 m coarse terrain, 16 m ground class and shoreline heights), lake rings, and the route backbone: transit nodes (district edges and places), cross-district hops and each district's shortcut clique with exact seconds and metres | [src/map.ts](../src/map.ts), [src/districts.ts](../src/districts.ts), [src/water.ts](../src/water.ts) |
| `districts/<id>.bin` | one 2 km district: the streets within 60 m of it, StreetLookup's grid, traffic and street-life graphs (with each walked road's footfall and its shared streets) and spawn grids, its local route graph | [src/tables.ts](../src/tables.ts), [src/districts.ts](../src/districts.ts) |
| `tiles/<id>.bin` | one 500 m stream tile: buildings, markings, decks, landmarks, their collision mesh, 2 m heights, ground class and building footprints, street rasters, scenery instances, the street props and street-name posts standing in it, lettering runs, water marks | [src/streamtiles.ts](../src/streamtiles.ts) |
| `vector/<id>.bin` | one 2 km chunk of the minimap and full map: water, parks, blocks, streets ([mapvector.ts](../scripts/lib/mapvector.ts)) | [src/vectormap.ts](../src/vectormap.ts), [src/mapgl.ts](../src/mapgl.ts) |
| `signs/<id>.bin` | one district's street-name blade atlas | [src/signs.ts](../src/signs.ts) |
| `glyphs.bin` | storefront glyph atlas | [src/materials.ts](../src/materials.ts) `bindGlyphAtlas`, [src/lettering.ts](../src/lettering.ts) |
| `region.bin`, `region.json`, `far.bin` | deferred highway region (with colliders; its props and collider boxes in `region.json`) and low-detail surroundings, meshopt-packed ([scripts/lib/meshpack.ts](../scripts/lib/meshpack.ts)) | [src/highways.ts](../src/highways.ts), [src/farfield.ts](../src/farfield.ts), [src/meshpack.ts](../src/meshpack.ts) |
| `named-streets.bin` | streets storefronts front on; checks only, never loaded by the game | [scripts/check/world-buildings.ts](../scripts/check/world-buildings.ts) |
| `storefront-signs.json` | every storefront record's sign as the build drew it, or why not; checks only, never loaded by the game | [scripts/check/world-signs.ts](../scripts/check/world-signs.ts), [scripts/storefront-shots.ts](../scripts/storefront-shots.ts) |

## Runtime (`src/`)

[src/main.ts](../src/main.ts) is the entry: boot, the Rapier world (fixed 1/60 s step), the frame loop, the shift lifecycle and the HUD (markup in [index.html](../index.html)).

- **Loading and streaming.** [loading.ts](../src/loading.ts) is the boot screen. [map.ts](../src/map.ts) `loadMap` fetches `map.json`, `map.bin` and the spawn ring (tiles and districts within `RESIDENT_RADIUS` = 800 m) in parallel; `buildMap` builds the scene, then sign atlases, vector chunks and glyphs arrive as they are needed; `loadFarField` fetches `region.bin` then `far.bin` once the near ring settles. Every fetch goes through `fetchPacked`, which checks the build stamp. [streamtiles.ts](../src/streamtiles.ts) `StreamWorld` owns resident tiles: per-tile heightfield colliders, 2 m terrain chunks and props, released behind the taxi. [districts.ts](../src/districts.ts) `Districts` loads the districts within `DISTRICT_LOAD` of the stream focus, one attach step per frame, and drops them past `DISTRICT_UNLOAD` unless a route pins them. [scenery.ts](../src/scenery.ts), [lettering.ts](../src/lettering.ts), [waterline.ts](../src/waterline.ts) ride on the tiles.
- **Physics and car.** [car.ts](../src/car.ts) `Car` is a raycast car (one rigid body, four spring rays, impulses at contacts). [input.ts](../src/input.ts), [camera.ts](../src/camera.ts), [surroundings.ts](../src/surroundings.ts) (walls and props felt beside the body: trunks and heavy kits solid, posts and light kits breaking away, each kit's body measured from its parts in [kitbodies.ts](../src/kitbodies.ts)), [breakaway.ts](../src/breakaway.ts) (knocked-over furniture), [override.ts](../src/override.ts) and [boostfx.ts](../src/boostfx.ts) (boost).
- **Roads and street tables.** [tables.ts](../src/tables.ts) decodes a district; consumers read a road through `Districts.roadRef` by its global id. [routing.ts](../src/routing.ts) `Router` is two-level: the backbone from `map.bin` is always resident, each loaded district adds its local graph, and an unloaded district is crossed by its clique entry, so a route costs exactly what it would on the whole graph; `Router.ride` prices offers on the backbone alone, so fares never depend on what is loaded; [streets.ts](../src/streets.ts) `StreetLookup` names the street, cross street and neighbourhood; [navigation.ts](../src/navigation.ts) draws the in-world guidance.
- **Traffic and street life.** [traffic.ts](../src/traffic.ts) `Traffic` (instanced cars on the street graph; the nearest dozen get kinematic bodies), [streetlife.ts](../src/streetlife.ts) `StreetLife` and [streetlife-rig.ts](../src/streetlife-rig.ts) (walkers, bikes, scooters, robots; no colliders), [sitters.ts](../src/sitters.ts), [encampments.ts](../src/encampments.ts), [monorail.ts](../src/monorail.ts), [ferries.ts](../src/ferries.ts).
- **Fares, scoring, daily.** [fares.ts](../src/fares.ts) `FareGame` (pure shift state), [stunts.ts](../src/stunts.ts) (training-data bounties), [shortcut.ts](../src/shortcut.ts), [lore.ts](../src/lore.ts) (slots, scenarios, copy, career ladder), [daily.ts](../src/daily.ts) (seeded daily shift and the leaderboard client), [career.ts](../src/career.ts), [challenges.ts](../src/challenges.ts), [ghost.ts](../src/ghost.ts).
- **HUD, menu, results.** [wallet.ts](../src/wallet.ts) (meter), [ledger.ts](../src/ledger.ts) (money feed), [minimap.ts](../src/minimap.ts) over [mapgl.ts](../src/mapgl.ts), [portraits.ts](../src/portraits.ts), [menu.ts](../src/menu.ts), [results.ts](../src/results.ts) `ResultsScreen`, [juice.ts](../src/juice.ts), [ui.ts](../src/ui.ts).
- **Rendering.** [materials.ts](../src/materials.ts) (toon ramp), [post.ts](../src/post.ts), [sky.ts](../src/sky.ts), [water.ts](../src/water.ts), [weather.ts](../src/weather.ts), [effects.ts](../src/effects.ts), [perf.ts](../src/perf.ts) (render tiers, adaptive resolution).
- **Audio.** [audio.ts](../src/audio.ts) `CarAudio`, all synthesized with Web Audio; parts in [src/audio/](../src/audio/) (motor, road, boost, impacts on a worker).
- **Telemetry.** [telemetry.ts](../src/telemetry.ts) `track()` batches events to `POST /api/events` every 15 s; off in `vite dev`.

## Worker (`worker/`)

[worker/index.ts](../worker/index.ts) handles only `/api/*` and `/dash*` (`run_worker_first` in [wrangler.jsonc](../wrangler.jsonc)); Cloudflare serves `dist/` directly. Production hostnames (`PROD_HOSTS`) write production data; previews use the preview D1 database and dataset.

- **Events:** [events.ts](../worker/events.ts) writes one Analytics Engine point per event; [schema.ts](../worker/schema.ts) `EVENTS` is the only name-to-column map (append fields, never reorder).
- **Scores and leaderboards:** [scores.ts](../worker/scores.ts) in D1 ([migrations/](../worker/migrations/)); rules in [submission.ts](../worker/submission.ts), [validate.ts](../worker/validate.ts), [profanity.ts](../worker/profanity.ts), pure so [scripts/daily-check.ts](../scripts/daily-check.ts) runs them under Node.
- **Dashboard:** [dash.ts](../worker/dash.ts) and [dash.html](../worker/dash.html), behind [password.ts](../worker/password.ts) (`DASH_PASSWORD` secret, HMAC-signed 180-day cookie, nothing stored server-side).

## CI and release

The `build` job in [.github/workflows/ci.yml](../.github/workflows/ci.yml) on every PR and on `main`: `pnpm typecheck` (app, scripts, worker) and `pnpm test` (`scripts/**/*.test.ts`); restore the built map from the cache keyed on the build scripts, `scripts/lib`, `scripts/data`, `data/VERSION` and the lockfile, else `data.sh pull` + `pnpm map:build`; then `pnpm check:daily`, `pnpm roads:check` (its log opens with the key streets of [keystreets.ts](../scripts/check/keystreets.ts), whose major and severe counts are gated per street) and its `--selftest` ([roads-selftest.ts](../scripts/check/roads-selftest.ts): each defect kind put into the loaded map must be caught), `pnpm world:check`; `vite build`; `pnpm budgets:check` (the first drive counts the map files and the built page's script); each check against its baseline in [scripts/check/](../scripts/check/) ([README](../scripts/check/README.md)); [scripts/release.ts](../scripts/release.ts) `--dry-run` (Cloudflare limits). A PR then uploads a preview at `https://pr-<n>-seataxi.adarsh-solanki.workers.dev`, links it on the PR and smoke-tests it in headless Chrome ([scripts/smoke.ts](../scripts/smoke.ts), `pnpm smoke`: a first frame with no console, page, request or shader errors; the screenshot is the `smoke` artifact); `main` migrates production D1 and deploys. Merging to `main` is the deploy. On `main` the roads and world checks run with `--ratchet`, and the `ratchet` job (the only one that can push) commits any baseline the run came in under to `main` as github-actions[bot] with `[skip ci]`.

## Conventions

- **Build once.** Anything the client would otherwise compute at load (lookup tables and grids, atlases, collision meshes, LOD) is computed in the build and shipped in the map files for the page to view in place (see the [scripts/lib/tables.ts](../scripts/lib/tables.ts) header). Numbers both sides need live in one import-free module ([src/streamconfig.ts](../src/streamconfig.ts): tile and district size, `RESIDENT_RADIUS`) or are exported by the runtime module that owns them (`MIN_SPEED` in src/routing.ts); some are still copied elsewhere (`WALK_EDGE_MIN`).
- **Baselines only go down.** A check fails on a finding site its committed baseline doesn't hold (same kind, same or worse severity, within 8 m for roads, 25 m for the world) or a count above the baseline's ([baseline.ts](../scripts/check/baseline.ts)). A fix doesn't touch the baseline: main's CI ratchets it down after the merge. A PR that changes a check rewrites its baseline (`--write-baseline`). `budgets:check` (not ratcheted) also fails past hard limits (first drive 11 MB with the script) or 5% over baseline.
- **Separate checkouts.** Work in an `ovnfs` checkout of the repo (`ovnfs new --name <you> --rev origin/main`), never in the shared folder; PR into `main`.
- **Build lock.** Map builds are serialized (they take minutes and about 2.4 GB): `until mkdir /tmp/seataxi-build.lock 2>/dev/null; do sleep 2; done; pnpm -s map:build; rmdir /tmp/seataxi-build.lock`, releasing it even on failure; a lock held on purpose carries an `OWNER` note inside. The build does not take it itself yet.
- **No local map?** `pnpm dev:prodmap` serves the checkout with `/map` proxied to production's map, `PR_PREVIEW=<n> pnpm dev:prodmap` to PR #n's preview ([vite.prodmap.config.ts](../vite.prodmap.config.ts)).
- **Wrangler** is a pinned devDependency (in the lockfile, so CI's deploy never fetches an unpinned tool while holding the Cloudflare token): `pnpm exec wrangler …`, as [scripts/release.ts](../scripts/release.ts) runs it.
- **Commits** go through the agent's eval `commit` helper (`commit.draft()` then `.commit(subject, body)`), which commits only your own lines in a shared tree.

## Biggest modules

| file | lines | note |
|---|---|---|
| [scripts/lib/streets.ts](../scripts/lib/streets.ts) | 6,295 | roads, road heights, street meshes, furniture |
| [scripts/lib/highways.ts](../scripts/lib/highways.ts) | 4,288 | highway region and its own height solver |
| [scripts/lib/landmarks.ts](../scripts/lib/landmarks.ts) | 2,735 | hand-built landmarks |
| [scripts/lib/city.ts](../scripts/lib/city.ts) | 2,632 | buildings, trees, residential land |
| [src/streamtiles.ts](../src/streamtiles.ts) | 2,693 | tile decode and `StreamWorld` from line 1217 |
| [src/traffic.ts](../src/traffic.ts) | 2,028 | `Traffic` class from line 603 |
| [src/results.ts](../src/results.ts) | 1,901 | `ResultsScreen` from line 822 |
| [src/streetlife.ts](../src/streetlife.ts) | 1,623 | `StreetLife` class from line 368 |
| [scripts/build-map.ts](../scripts/build-map.ts) | 1,612 | `main()` from line 855 |
| [src/lore.ts](../src/lore.ts) | 1,526 | game data and copy |
| [src/main.ts](../src/main.ts) | 1,442 | entry, HUD, shift lifecycle |
| [src/car.ts](../src/car.ts) | 1,359 | `Car.step` from line 402 |
| [src/challenges.ts](../src/challenges.ts) | 1,205 | |
