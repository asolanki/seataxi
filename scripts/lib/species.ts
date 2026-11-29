/**
 * Tree species from OSM tags: whether a mapped tree is a conifer, how big it grows, and which
 * November colour it wears. The runtime (src/map.ts, LEAF_COLORS and NEEDLE_COLORS) paints the
 * class numbers below; keep the two in step.
 */
import type { Tags } from './mapdata.ts';

/** Broadleaf colour classes. 0 keeps the old green-with-a-few-turned-maples look. */
export const enum Leaf { Default = 0, Maple = 1, Red = 2, Gold = 3, Russet = 4, Evergreen = 5, Bronze = 6, Plane = 7, Green = 8 }
/** Conifer colour classes. 0 is the Douglas-fir green. */
export const enum Needle { Default = 0, Blue = 1, Bright = 2, Larch = 3 }

export interface Species {
  conifer: boolean;
  /** A Leaf or Needle class. */
  style: number;
  /** Crown scale relative to a street tree. */
  size: number;
}

const CONIFER: Record<string, true> = Object.fromEntries(
  [
    'pinus', 'picea', 'abies', 'pseudotsuga', 'thuja', 'tsuga', 'sequoia', 'sequoiadendron', 'cupressus', 'chamaecyparis',
    'cryptomeria', 'calocedrus', 'cedrus', 'juniperus', 'taxus', 'araucaria', 'cupressocyparis', 'metasequoia', 'larix', 'taxodium',
  ].map((g) => [g, true] as const),
);
const NEEDLE_STYLE: Record<string, Needle> = {
  picea: Needle.Blue, cedrus: Needle.Blue, cupressus: Needle.Blue,
  sequoia: Needle.Bright, sequoiadendron: Needle.Bright, cryptomeria: Needle.Bright, thuja: Needle.Bright, chamaecyparis: Needle.Bright, calocedrus: Needle.Bright,
  metasequoia: Needle.Larch, larix: Needle.Larch, taxodium: Needle.Larch,
};
const LEAF_STYLE: Record<string, Leaf> = {
  acer: Leaf.Maple,
  liquidambar: Leaf.Red, cornus: Leaf.Red, stewartia: Leaf.Red, nyssa: Leaf.Red, parrotia: Leaf.Red,
  ginkgo: Leaf.Gold, tilia: Leaf.Gold, ulmus: Leaf.Gold, fraxinus: Leaf.Gold, liriodendron: Leaf.Gold, betula: Leaf.Gold, populus: Leaf.Gold,
  gleditsia: Leaf.Gold, catalpa: Leaf.Gold, aesculus: Leaf.Gold, juglans: Leaf.Gold, juglan: Leaf.Gold, carya: Leaf.Gold, zelkova: Leaf.Gold,
  styphnolobium: Leaf.Gold, sophora: Leaf.Gold, cercidiphyllum: Leaf.Gold, robinia: Leaf.Gold,
  quercus: Leaf.Russet, fagus: Leaf.Russet, castanea: Leaf.Russet,
  magnolia: Leaf.Evergreen, ilex: Leaf.Evergreen, arbutus: Leaf.Evergreen, laurus: Leaf.Evergreen, jubaea: Leaf.Evergreen, trachycarpus: Leaf.Evergreen,
  prunus: Leaf.Bronze, malus: Leaf.Bronze, pyrus: Leaf.Bronze, crataegus: Leaf.Bronze, cercis: Leaf.Bronze, sorbus: Leaf.Bronze,
  platanus: Leaf.Plane,
  salix: Leaf.Green, alnus: Leaf.Green,
};
const EVERGREEN_OAKS = /ilex|agrifolia|suber|virginiana|chrysolepis|wislizeni/;
const SIZE: Record<string, number> = {
  sequoiadendron: 1.45, sequoia: 1.3, quercus: 1.2, platanus: 1.15, ulmus: 1.1, fraxinus: 1.1, aesculus: 1.1, pseudotsuga: 1.2, fagus: 1.15,
  liriodendron: 1.1, juglans: 1.05, ginkgo: 0.95, tilia: 1.0, prunus: 0.8, malus: 0.8, cercis: 0.75, cornus: 0.75, stewartia: 0.8,
  crataegus: 0.75, magnolia: 0.9, jubaea: 0.9, pyrus: 0.85, sorbus: 0.8,
};

/** `height` in metres, or null (OSM also writes "12 m" and feet). */
function heightOf(tags: Tags): number | null {
  const raw = tags.height ?? tags['est_height'];
  if (!raw) return null;
  const n = parseFloat(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return /ft|'/.test(raw) ? n * 0.3048 : n;
}
/** Common names that still say conifer when the genus is missing or spelled in English. */
const COMMON_CONIFER = /\b(fir|cedar|pine|spruce|hemlock|redwood|sequoia|cypress|juniper|yew|larch|arborvitae)\b/i;

/**
 * What the tags say about a tree, or null when they say nothing (the caller keeps its own
 * dice). Conifers come from the genus or `leaf_type=needleleaved`; an evergreen broadleaf with no
 * genus still gets the glossy dark class. A mapped `height` overrides the genus's size.
 */
export function speciesOf(tags: Tags): Species | null {
  const genus = (tags.genus ?? tags.species ?? tags.taxon ?? '').trim().split(/\s+/)[0].toLowerCase();
  const sci = `${tags.species ?? ''} ${tags.taxon ?? ''} ${tags['species:wikidata'] ?? ''}`.toLowerCase();
  let conifer = CONIFER[genus] === true || COMMON_CONIFER.test(`${tags.species ?? ''} ${tags.genus ?? ''} ${tags.name ?? ''}`);
  if (!conifer && !genus && tags.leaf_type === 'needleleaved') conifer = true;
  let style: number = conifer ? (NEEDLE_STYLE[genus] ?? Needle.Default) : (LEAF_STYLE[genus] ?? Leaf.Default);
  if (!conifer) {
    if (genus === 'quercus' && EVERGREEN_OAKS.test(sci)) style = Leaf.Evergreen;
    // A Japanese maple is the burgundy kind, not the street maple.
    else if (genus === 'acer' && /palmatum|japonicum|atropurpureum/.test(sci)) style = Leaf.Red;
    // A laurel hedge-tree is evergreen, whatever the cherries around it do.
    else if (genus === 'prunus' && /laurocerasus|lusitanica|ilicifolia/.test(sci)) style = Leaf.Evergreen;
    else if (!genus && tags.leaf_cycle === 'evergreen') style = Leaf.Evergreen;
  }
  const known = genus !== '' || tags.leaf_type === 'needleleaved' || tags.leaf_type === 'broadleaved' || tags.leaf_cycle === 'evergreen';
  if (!known) return null;
  let size = SIZE[genus] ?? 1;
  const h = heightOf(tags);
  if (h) size = conifer ? Math.min(1.8, Math.max(0.5, (h - 8.2) / 7)) : Math.min(1.8, Math.max(0.5, (h + 0.4) / 6.9));
  return { conifer, style, size };
}
