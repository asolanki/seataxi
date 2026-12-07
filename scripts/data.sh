#!/usr/bin/env bash
# The map's source data (OSM extracts and USGS elevation in data/cache, ~430 MB) is not in git. CI and
# new machines fetch a pinned snapshot: two release assets on this GitHub repo, tagged as data/VERSION
# names: the core's inputs (data/cache) and the lattice squares' (data/cache/areas: the metro OSM
# extract, the 2 m metro DEM tiles that meet the squares of scripts/area.ts CELL_GROUPS and each
# square's measured buildings, buildings/<id>.bin).
#
#   pnpm data:pull      download the snapshot in data/VERSION into data/cache (the squares' asset,
#                       200 MB, only when MAP_AREAS lists squares or with `pull areas`)
#   pnpm data:publish   upload data/cache as a new snapshot and pin it in data/VERSION (commit that file)
set -euo pipefail
cd "$(dirname "$0")/.."
ASSET=seataxi-data.tar.gz
AREAS_ASSET=seataxi-areas.tar.gz

case "${1:-}" in
  pull)
    tag=$(cat data/VERSION)
    mkdir -p data/cache
    gh release download "$tag" --pattern "$ASSET" --output - | tar -xzf - -C data/cache
    # The squares' inputs only when a build will read them: MAP_AREAS is anything but the core alone.
    if [ "${2:-}" = areas ] || ! grep -qE "^export const MAP_AREAS[^=]*= \['core'\];" scripts/area.ts; then
      mkdir -p data/cache/areas
      gh release download "$tag" --pattern "$AREAS_ASSET" --output - | tar -xzf - -C data/cache/areas
      echo "$tag" > data/cache/areas/VERSION
    fi
    # What the cache now holds: pnpm map:build refuses a cache whose tag is not data/VERSION's.
    echo "$tag" > data/cache/VERSION
    echo "data/cache <- $tag"
    ;;
  publish)
    tag="data-$(date -u +%Y%m%d-%H%M)"
    tmp=$(mktemp -d)
    # Exactly what `pnpm map:build` reads; per-tile fetch fragments, data/cache/buildings/ (the
    # building fetch's lidar/NAIP work files) and data/cache/areas (the squares' asset, below) are left out.
    # --no-xattrs: macOS tar's extended attributes make GNU tar on CI warn once per file.
    (cd data/cache && tar --no-xattrs -czf "$tmp/$ASSET" \
      osm.json dem.json dem-??.tif \
      region-osm.json region-dem.json region-dem-??.tif \
      far-osm.json far-dem.json far-dem.tif far-buildings.json \
      horizon-dem.json horizon-dem.tif \
      osm-street.json city.json \
      buildings.bin)
    (cd data/cache/areas && tar --no-xattrs -czf "$tmp/$AREAS_ASSET" metro.osm.pbf metro-dem.json metro-dem-*.tif buildings)
    du -h "$tmp/$ASSET" "$tmp/$AREAS_ASSET"
    gh release create "$tag" "$tmp/$ASSET" "$tmp/$AREAS_ASSET" --prerelease --latest=false \
      --title "Map data $tag" \
      --notes "Source data for \`pnpm map:build\` (OpenStreetMap © contributors, ODbL; USGS 3DEP elevation and lidar, USDA NAIP imagery, public domain; King County Assessor building records, free to redistribute, not to sell; City of Seattle (SDOT, Seattle City Light, SPU) and King County Metro asset inventories, open data). Pinned by data/VERSION; fetched by \`pnpm data:pull\`."
    echo "$tag" > data/VERSION
    echo "$tag" > data/cache/VERSION
    rm -rf "$tmp"
    echo "published $tag; commit data/VERSION"
    ;;
  *)
    echo "usage: scripts/data.sh pull|publish" >&2
    exit 2
    ;;
esac
