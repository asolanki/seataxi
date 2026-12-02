/**
 * Colours from measured building records (buildingdata.ts), shared by the city (city.ts) and the
 * far field (farfield.ts).
 *
 * Roofs: NAIP shows a roof in summer sun, much brighter than the shaded albedo the toon material
 * wants, so the photo colour is darkened and its hue pushed a little to survive the shading.
 *
 * Walls: no open source sees walls, so a building with an assessor record takes a palette for its
 * era and material: brick where the assessor counts half the exterior as brick or stone (or a
 * pre-war masonry commercial building), else the paint of its decade. Seattle's house stock by
 * era: Craftsman, foursquare and Tudor (to 1939) in shingle browns, sage, forest, rust and navy;
 * post-war cottages and ramblers (1940-69) in white, cream and pastels; 1970-99 in stained wood,
 * tan and grey siding; the townhouses and infill since 2000 in charcoal, white, grey panel and
 * cedar. Apartment and commercial blocks follow the same eras in their own materials.
 */
import * as THREE from 'three';
import { BuildingUse, type BuildingRecord } from './buildingdata.ts';

/**
 * A house's ridge over its ground by assessor storeys, from lidar over 747 Capitol Hill,
 * Wallingford and Madrona houses: 1 storey 6.4 m, 1.5 storeys 8.0, 2 storeys 9.0, 2.5 storeys 10.4.
 */
export const houseRidge = (storeys: number) => 6.4 + (storeys - 1) * 2.6;

/** NAIP sunlit roof → toon albedo: darkening, and chroma boost around the grey axis. */
const ROOF_PHOTO_GAIN = 0.55;
const ROOF_PHOTO_CHROMA = 1.3;
/** A dark, blue-cast house roof keeps only part of its blue: the sky's tint on slate and charcoal shingle. */
const ROOF_SHADE_CHROMA = 0.6;

/**
 * The roof colour for a photographed roof, or null where the photo shows a shadow rather than the
 * roof: NAIP flies in October, and downtown's low roofs lie in the towers' shadows, which skylight
 * turns dark blue. A house roof keeps its colour (trees are masked out already), but in that dark
 * blue cast it is a slate or charcoal roof under the low sun's skylight, a north pitch or a tall
 * tree's shade: aerials in summer sun show those roofs blue-grey, not the navy a boost would make.
 */
export function roofFromPhoto([r, g, b]: [number, number, number], house: boolean): THREE.Color | null {
  const shaded = b > r + 25 && 0.2126 * r + 0.7152 * g + 0.0722 * b < 110;
  if (!house && shaded) return null;
  const m = (r + g + b) / 3;
  const chroma = shaded ? ROOF_SHADE_CHROMA : ROOF_PHOTO_CHROMA;
  const ch = (v: number) => THREE.MathUtils.clamp(((m + (v - m) * chroma) * ROOF_PHOTO_GAIN) / 255, 0, 1);
  return new THREE.Color().setRGB(ch(r), ch(g), ch(b), THREE.SRGBColorSpace);
}

const HOUSE_ERAS: { until: number; walls: string[] }[] = [
  { until: 1939, walls: ['#6f7f6a', '#8a6a4a', '#5f6f62', '#a86f52', '#3f5566', '#cfc3ab', '#7f8f7a', '#9c5a44', '#d8cfb8', '#4a5f70', '#b5825f', '#6b5844'] },
  { until: 1969, walls: ['#e8e2d2', '#dcd5c2', '#c9c1a8', '#a8b4b0', '#b9c4cc', '#d8c3a5', '#e2dccb', '#c4c8b6', '#9fb0a6'] },
  { until: 1999, walls: ['#b8a98f', '#8f8676', '#a9a091', '#c4b8a6', '#7a6a58', '#bdb3a0', '#9a9d94', '#cfc6b4'] },
  { until: Infinity, walls: ['#3d4045', '#f0efeb', '#8e9296', '#5a5e62', '#c9c7c0', '#a0784f', '#2f3a44', '#e4e1da'] },
];
const BLOCK_ERAS: { until: number; walls: string[] }[] = [
  { until: 1939, walls: ['#b8ae9c', '#c9bda9', '#d6cbb6', '#a98a70', '#c4b39c', '#e2dccb'] },
  { until: 1969, walls: ['#d8d2c4', '#c2bdb2', '#e0d7c3', '#a9a59c', '#b9c0c4', '#cfc7b4'] },
  { until: 1999, walls: ['#b8ab96', '#a39d92', '#c4b8a6', '#9a958c', '#bdb8ae', '#8f8a80'] },
  { until: Infinity, walls: ['#4a4f55', '#d9d8d3', '#8e9296', '#6d7378', '#b7b3aa', '#a37c55', '#3a4048', '#c6c9c9'] },
];
export const BRICK_WALLS = ['#8a4a3a', '#9c5a44', '#a86f52', '#7a3f32', '#93503d'];

/** Wall colour for a building the assessor knows, or null (no record, or no year). */
export function wallFromRecord(r: BuildingRecord | null | undefined, house: boolean, seed: number): THREE.Color | null {
  if (!r || (!r.year && r.use === BuildingUse.None)) return null;
  const pick = (list: string[]) => new THREE.Color(list[Math.floor(seed * list.length) % list.length]);
  // ConstrClass 3 is masonry: before the war that is brick.
  if (r.brick >= 50 || (r.use === BuildingUse.Commercial && r.cls === 3 && r.year > 0 && r.year < 1950)) return pick(BRICK_WALLS);
  if (!r.year) return null;
  const eras = house ? HOUSE_ERAS : BLOCK_ERAS;
  return pick(eras.find((e) => r.year <= e.until)!.walls);
}
