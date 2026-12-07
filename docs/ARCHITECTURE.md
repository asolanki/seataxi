# SeaTaxi architecture

> In flux: streaming (`src/streamtiles.ts`, `src/map.ts`, the build's output section; StreamMain) and the road-height solver (`scripts/lib/streets.ts`, `scripts/lib/highways.ts`; RoadSolver) are being reworked, so those sections will change.

A browser driving game over a toon-shaded Seattle: three.js r187, Rapier 0.21 (WASM), Vite, TypeScript. The map is built offline into `public/map/` (gitignored); the page only decodes what the build wrote. Coordinates everywhere: metres, origin at the original city centre, +x east, +z south, +y up (NAVD88) ([scripts/build-map.ts](../scripts/build-map.ts) header).

## Map build

1. **Source data.** [scripts/fetch-data.ts](../scripts/fetch-data.ts) (`pnpm map:fetch`) downloads OSM (Overpass) and USGS 3DEP elevation into `data/cache/` (not in git). CI and new machines take a pinned snapshot instead: [scripts/data.sh](../scripts/data.sh) `pull` fetches the GitHub release asset named in [data/VERSION](../data/VERSION); `publish` uploads a new one. The playable area is [scripts/area.ts](../scripts/area.ts); inputs kept in git are in [scripts/data/](../scripts/data/) (storefront records per zone, the park-detail OSM extract).
2. **Build.** [scripts/build-map.ts](../scripts/build-map.ts) (`pnpm map:build`), one `main()` with the work in [scripts/lib/](../scripts/lib/), in this order:
   - terrain and lakes ([mapdata.ts](../scripts/lib/mapdata.ts));
   - roads: built, roadbeds moved, tunnel lids raised, covered freeway sunk, carved into the terrain, street meshes, barriers, portals, piers, seawall ([streets.ts](../scripts/lib/streets.ts), [structures.ts](../scripts/lib/structures.ts), [waterfront.ts](../scripts/lib/waterfront.ts));
   - buildings with storefronts and lettering, sitters, houseboats, landmarks, parks ([city.ts](../scripts/lib/city.ts), [storefronts.ts](../scripts/lib/storefronts.ts), [storefrontkit.ts](../scripts/lib/storefrontkit.ts), [landmarks.ts](../scripts/lib/landmarks.ts), [parks.ts](../scripts/lib/parks.ts));
   - the highway region and far field outside the core ([highways.ts](../scripts/lib/highways.ts), [farfield.ts](../scripts/lib/farfield.ts)), stadiums, trees and street furniture;
   - a street-grade audit against the raw lidar, printed in every build log ([grades.ts](../scripts/lib/grades.ts));
   - output: collision ([collision.ts](../scripts/lib/collision.ts)), route graph ([routes.ts](../scripts/lib/routes.ts)), lookup tables ([tables.ts](../scripts/lib/tables.ts)), scenery cells ([scenery.ts](../scripts/lib/scenery.ts)), water table ([watertable.ts](../scripts/lib/watertable.ts)), tiles, sizes.
3. **Output** in `public/map/`, each file with a `.gz` sibling (the page fetches `.gz` first; the release ships only `.gz`):

| file | holds | read by |
|---|---|---|
| `map.json` | the index: grid layouts, buffer views, tile list, spawn, places, table layout, signs, sitters, encampments, neighbourhoods, monorail, Dick's sites, far/region layer tables, attribution | [src/map.ts](../src/map.ts) |
| `map.bin` | whole-map rasters only: 8 m coarse terrain, 4 m ground class, 2 m shoreline heights | [src/map.ts](../src/map.ts), [src/water.ts](../src/water.ts) |
| `tables.bin` | route graph, street polylines, traffic and street-life graphs, segment and prop grids, street props | [src/tables.ts](../src/tables.ts) |
| `tiles/<id>.bin` | one 500 m stream tile: buildings, markings, decks, landmarks, their collision mesh, 2 m heights and ground class, street rasters, scenery instances, lettering runs, water marks | [src/streamtiles.ts](../src/streamtiles.ts) |
| `vector.bin` | minimap and full map: water, parks, blocks, streets ([mapvector.ts](../scripts/lib/mapvector.ts)) | [src/vectormap.ts](../src/vectormap.ts), [src/mapgl.ts](../src/mapgl.ts) |
| `signs.bin` | street-name blade atlas | [src/signs.ts](../src/signs.ts) |
| `glyphs.bin` | storefront glyph atlas | [src/materials.ts](../src/materials.ts) `bindGlyphAtlas`, [src/lettering.ts](../src/lettering.ts) |
| `region.bin`, `far.bin` | deferred highway region (with colliders) and low-detail surroundings, meshopt-packed ([scripts/lib/meshpack.ts](../scripts/lib/meshpack.ts)) | [src/highways.ts](../src/highways.ts), [src/farfield.ts](../src/farfield.ts), [src/meshpack.ts](../src/meshpack.ts) |
| `named-streets.bin` | streets storefronts front on; checks only, never loaded by the game | [scripts/check/world-buildings.ts](../scripts/check/world-buildings.ts) |

## Runtime (`src/`)

[src/main.ts](../src/main.ts) is the entry: boot, the Rapier world (fixed 1/60 s step), the frame loop, the shift lifecycle and the HUD (markup in [index.html](../index.html)).

- **Loading and streaming.** [loading.ts](../src/loading.ts) is the boot screen. [map.ts](../src/map.ts) `loadMap` fetches `map.json`, `map.bin`, `tables.bin` and the spawn ring (tiles within `RESIDENT_RADIUS` = 800 m) in parallel; `buildMap` builds the scene, then signs and glyphs arrive on their own; `loadFarField` fetches `region.bin` then `far.bin` once the near ring settles. [streamtiles.ts](../src/streamtiles.ts) `StreamWorld` owns resident tiles: per-tile heightfield colliders, 2 m terrain chunks, released behind the taxi. [scenery.ts](../src/scenery.ts), [lettering.ts](../src/lettering.ts), [waterline.ts](../src/waterline.ts) ride on the tiles.
- **Physics and car.** [car.ts](../src/car.ts) `Car` is a raycast car (one rigid body, four spring rays, impulses at contacts). [input.ts](../src/input.ts), [camera.ts](../src/camera.ts), [surroundings.ts](../src/surroundings.ts) (walls and props felt beside the body), [breakaway.ts](../src/breakaway.ts) (knocked-over furniture), [override.ts](../src/override.ts) and [boostfx.ts](../src/boostfx.ts) (boost).
- **Roads and street tables.** [tables.ts](../src/tables.ts) decodes `tables.bin`; [routing.ts](../src/routing.ts) `Router` routes on it; [streets.ts](../src/streets.ts) `StreetLookup` names the street, cross street and neighbourhood; [navigation.ts](../src/navigation.ts) draws the in-world guidance.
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

- **Build once.** Anything the client would otherwise compute at load (lookup tables and grids, atlases, collision meshes, LOD) is computed in the build and shipped in the map files for the page to view in place (see the [scripts/lib/tables.ts](../scripts/lib/tables.ts) header). Some constants both sides need are still copied, e.g. `RESIDENT_RADIUS` in build-map.ts, src/streamtiles.ts and scripts/check/budgets.ts: change every copy.
- **Baselines only go down.** A check fails on a finding site its committed baseline doesn't hold (same kind, same or worse severity, within 8 m for roads, 25 m for the world) or a count above the baseline's ([baseline.ts](../scripts/check/baseline.ts)). A fix doesn't touch the baseline: main's CI ratchets it down after the merge. A PR that changes a check rewrites its baseline (`--write-baseline`). `budgets:check` (not ratcheted) also fails past hard limits (first drive 11.5 MB with the script, back to 11 once the script is split) or 5% over baseline.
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
| [src/traffic.ts](../src/traffic.ts) | 1,989 | `Traffic` class from line 601 |
| [src/streamtiles.ts](../src/streamtiles.ts) | 1,979 | tile decode and `StreamWorld` |
| [src/results.ts](../src/results.ts) | 1,901 | `ResultsScreen` from line 822 |
| [src/lore.ts](../src/lore.ts) | 1,526 | game data and copy |
| [scripts/build-map.ts](../scripts/build-map.ts) | 1,435 | `main()` is lines 784-1433 |
| [src/main.ts](../src/main.ts) | 1,410 | entry, HUD, shift lifecycle |
| [src/car.ts](../src/car.ts) | 1,359 | `Car.step` from line 402 |
| [src/streetlife.ts](../src/streetlife.ts) | 1,238 | |
| [src/challenges.ts](../src/challenges.ts) | 1,205 | |
