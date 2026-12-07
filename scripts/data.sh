#!/usr/bin/env bash
# The map's source data (OSM extracts and USGS elevation in data/cache, ~430 MB) is not in git. CI and
# new machines fetch a pinned snapshot: a release asset on this GitHub repo named in data/VERSION.
#
#   pnpm data:pull      download the snapshot in data/VERSION into data/cache
#   pnpm data:publish   upload data/cache as a new snapshot and pin it in data/VERSION (commit that file)
set -euo pipefail
cd "$(dirname "$0")/.."
ASSET=seataxi-data.tar.gz

case "${1:-}" in
  pull)
    tag=$(cat data/VERSION)
    mkdir -p data/cache
    gh release download "$tag" --pattern "$ASSET" --output - | tar -xzf - -C data/cache
    echo "data/cache <- $tag"
    ;;
  publish)
    tag="data-$(date -u +%Y%m%d-%H%M)"
    tmp=$(mktemp -d)
    # Exactly what `pnpm map:build` reads; per-tile fetch fragments, data/cache/buildings/ (the
    # building fetch's lidar/NAIP work files) and data/cache/metro are left out.
    (cd data/cache && tar -czf "$tmp/$ASSET" \
      osm.json dem.json dem-??.tif \
      region-osm.json region-dem.json region-dem-??.tif \
      far-osm.json far-dem.json far-dem.tif far-buildings.json \
      horizon-dem.json horizon-dem.tif \
      osm-street.json city.json \
      buildings.bin)
    du -h "$tmp/$ASSET"
    gh release create "$tag" "$tmp/$ASSET" --prerelease --latest=false \
      --title "Map data $tag" \
      --notes "Source data for \`pnpm map:build\` (OpenStreetMap © contributors, ODbL; USGS 3DEP elevation and lidar, USDA NAIP imagery, public domain; King County Assessor building records, free to redistribute, not to sell; City of Seattle (SDOT, Seattle City Light, SPU) and King County Metro asset inventories, open data). Pinned by data/VERSION; fetched by \`pnpm data:pull\`."
    echo "$tag" > data/VERSION
    rm -rf "$tmp"
    echo "published $tag; commit data/VERSION"
    ;;
  *)
    echo "usage: scripts/data.sh pull|publish" >&2
    exit 2
    ;;
esac
