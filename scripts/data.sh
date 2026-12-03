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
      buildings.bin)
    du -h "$tmp/$ASSET"
    gh release create "$tag" "$tmp/$ASSET" --prerelease --latest=false \
      --title "Map data $tag" \
      --notes "Source data for \`pnpm map:build\` (OpenStreetMap © contributors, ODbL; USGS 3DEP elevation and lidar, USDA NAIP imagery, public domain; King County Assessor building records, free to redistribute, not to sell). Pinned by data/VERSION; fetched by \`pnpm data:pull\`."
    echo "$tag" > data/VERSION
    rm -rf "$tmp"
    echo "published $tag; commit data/VERSION"
    ;;
  metro-pull)
    # The metro branch's prebuilt cells (scripts/metro-build.ts `cell` outputs: gzip tiles, vector
    # chunks, sign atlases, join.bin), pinned by data/METRO_CELLS, into scratch/metro/; and the
    # core's metro inputs they were built with (`core`: its PBF extract, deck solves, freeway set and
    # DEM tiles, listed in build/core/inputs.txt) into data/cache/metro/.
    tag=$(cat data/METRO_CELLS)
    mkdir -p scratch/metro data/cache/metro
    gh release download "$tag" --pattern metro-cells.tar.gz --output - | tar -xzf - -C scratch/metro
    gh release download "$tag" --pattern metro-core-inputs.tar.gz --output - | tar -xzf - -C data/cache/metro
    echo "scratch/metro <- $tag: $(cd scratch/metro && ls -d c-*/ | tr -d / | tr '\n' ' ')"
    echo "data/cache/metro <- $tag: $(tr '\n' ' ' < data/cache/metro/build/core/inputs.txt)"
    ;;
  metro-publish)
    # scripts/data.sh metro-publish c-1-2 c-2-2 ...: upload those cell builds and the core's metro
    # inputs (a local `metro-build.ts core` run writes them) and pin them.
    shift
    [ $# -gt 0 ] || { echo "usage: scripts/data.sh metro-publish <cell dir>..." >&2; exit 2; }
    tag="metro-cells-$(date -u +%Y%m%d-%H%M)"
    tmp=$(mktemp -d)
    (cd scratch/metro && tar -czf "$tmp/metro-cells.tar.gz" $(for d in "$@"; do
      echo "$d/cell.json" "$d/map.json" "$d/join.bin"
      find "$d/tiles" "$d/vector" "$d/signs" -name '*.gz'
    done))
    (cd data/cache/metro && tar -czf "$tmp/metro-core-inputs.tar.gz" build/core/inputs.txt $(cat build/core/inputs.txt))
    du -h "$tmp/metro-cells.tar.gz" "$tmp/metro-core-inputs.tar.gz"
    gh release create "$tag" "$tmp/metro-cells.tar.gz" "$tmp/metro-core-inputs.tar.gz" --prerelease --latest=false \
      --title "Metro cells $tag" \
      --notes "Prebuilt metro cell builds ($*) and the core's metro inputs for the metro branch's joined-map preview (scripts/metro-build.ts). OpenStreetMap © contributors (ODbL); USGS 3DEP elevation and lidar, USDA NAIP imagery, public domain; King County Assessor building records. Pinned by data/METRO_CELLS; fetched by \`scripts/data.sh metro-pull\`."
    echo "$tag" > data/METRO_CELLS
    rm -rf "$tmp"
    echo "published $tag; commit data/METRO_CELLS"
    ;;
  *)
    echo "usage: scripts/data.sh pull|publish|metro-pull|metro-publish <cell>..." >&2
    exit 2
    ;;
esac
