/**
 * Signs for businesses whose record carries none: a plausible sign derived from what the business
 * is (its OSM category), whatever branding is known (a chain's colours and type, the record's own
 * paint, awning and facade colours) and a seed from its OSM key, so the same business always gets
 * the same sign and no two neighbours on a wall share a template (sign type, type style, board).
 *
 * The rule follows what Seattle's commercial streets carry: painted fascia boards, lightbox
 * cabinets, channel letters with depth (most lit), projecting blades (bars and cafes), window
 * vinyl, neon (bars), lettering painted on the wall, lettered awning valances; each type at the
 * sizes such signs come in, and lit after dark the way that type is lit.
 */
import type { LetterStyle } from './glyphatlas.ts';
import type { AwningRecord, LetterLine, SignRecord, StorefrontRecord } from './storefrontkit.ts';

/** What a derived look is drawn from. `band` is the sign band's height over the glass (m). */
export interface LookInput {
  key: string;
  name: string;
  /** OSM amenity / shop / craft / office value. */
  kind: string;
  record?: StorefrontRecord;
  /** Width of the tenant's share of its wall, m. */
  share: number;
  /** Its door along the share, 0..1 from the left seen from the street. */
  door: number;
  band: number;
  secondary: boolean;
  /** The host's recorded facade draws its own awnings: no derived awning. */
  facadeAwnings: boolean;
  /** Whether a blade `m` metres from the share's left end has open air beside both its faces. */
  bladeRoom: (m: number) => boolean;
}

export interface Look {
  signs: SignRecord[];
  /** A derived awning (a lettered valance), when the record has none. */
  awning?: AwningRecord;
  /** Derived here, not recorded. */
  derived: boolean;
  /** Sign type, type style and board or ink: neighbours on a wall never share one. */
  template: string;
}

/** The look every sign from this file cites as its source. */
export const DERIVED_SOURCE = 'derived';

type Category = 'food' | 'cafe' | 'drink' | 'finance' | 'health' | 'beauty' | 'fashion' | 'shop' | 'grocery' | 'venue' | 'office' | 'lodging';
type Type = 'painted' | 'lightbox' | 'channel' | 'blade' | 'window' | 'wall' | 'neon' | 'valance' | 'marquee';

const CATEGORY_KINDS: Record<Category, string[]> = {
  food: ['restaurant', 'fast_food', 'food_court', 'bakery', 'pastry', 'deli', 'pizza', 'butcher', 'seafood', 'chocolate', 'confectionery', 'ice_cream', 'frozen_yogurt', 'caterer'],
  cafe: ['cafe', 'coffee', 'tea', 'bubble_tea', 'juice_bar'],
  drink: ['bar', 'pub', 'nightclub', 'biergarten', 'brewery', 'winery', 'distillery', 'alcohol', 'wine', 'beverages', 'hookah_lounge', 'stripclub'],
  finance: ['bank', 'atm', 'bureau_de_change', 'money_lender', 'money_transfer', 'financial', 'insurance', 'accountant', 'tax_advisor', 'pawnbroker'],
  health: ['clinic', 'dentist', 'doctors', 'pharmacy', 'chemist', 'optician', 'physiotherapist', 'veterinary', 'hospital', 'medical_supply', 'hearing_aids', 'chiropractor', 'healthcare'],
  beauty: ['hairdresser', 'beauty', 'cosmetics', 'perfumery', 'tattoo', 'massage', 'nail_salon', 'spa', 'public_bath', 'barber'],
  fashion: ['clothes', 'shoes', 'boutique', 'jewelry', 'bag', 'fashion_accessories', 'second_hand', 'fabric', 'tailor', 'watches', 'leather'],
  shop: [],
  grocery: ['supermarket', 'convenience', 'grocery', 'greengrocer', 'department_store', 'variety_store', 'general', 'kiosk', 'tobacco', 'e-cigarette', 'cannabis', 'mobile_phone', 'electronics', 'fuel', 'car_wash', 'car_repair', 'post_office', 'parcel_locker', 'copyshop', 'laundry', 'dry_cleaning', 'mattress', 'bed'],
  venue: ['theatre', 'cinema', 'arts_centre', 'music_venue', 'events_venue', 'gallery', 'art_gallery', 'museum', 'community_centre', 'library', 'social_centre', 'dance', 'fitness_centre', 'sports_centre', 'bowling_alley', 'amusement_arcade', 'games'],
  office: ['company', 'estate_agent', 'lawyer', 'architect', 'coworking', 'travel_agency', 'employment_agency', 'government', 'ngo', 'association', 'it', 'consulting', 'school', 'college', 'language_school', 'driving_school', 'place_of_worship'],
  lodging: ['hotel', 'hostel', 'motel', 'guest_house'],
};
const CATEGORY = new Map(Object.entries(CATEGORY_KINDS).flatMap(([c, kinds]) => kinds.map((k) => [k, c as Category])));

/** How often each category carries each sign type (relative weights). */
const TYPES: Record<Category, Partial<Record<Type, number>>> = {
  food: { painted: 4, channel: 3, lightbox: 2, valance: 2, blade: 1, wall: 1, neon: 1, window: 1 },
  cafe: { painted: 3, blade: 3, window: 2, valance: 2, wall: 1, neon: 1, channel: 1 },
  drink: { neon: 3, blade: 3, painted: 2, wall: 2, channel: 1, valance: 1 },
  finance: { channel: 6, lightbox: 1 },
  health: { channel: 4, lightbox: 2, window: 2, painted: 1 },
  beauty: { window: 3, painted: 2, blade: 2, channel: 2, neon: 1 },
  fashion: { painted: 3, channel: 3, window: 2, blade: 1, wall: 1, valance: 1 },
  shop: { painted: 3, channel: 2, lightbox: 2, window: 2, blade: 2, valance: 1, wall: 1 },
  grocery: { lightbox: 4, channel: 3, painted: 1, window: 1 },
  venue: { blade: 3, painted: 2, wall: 2, channel: 1, marquee: 1 },
  office: { channel: 3, window: 3, painted: 1 },
  lodging: { channel: 2, blade: 2, valance: 2 },
};

/** Type style weights per category. */
const STYLES: Record<Category, Partial<Record<LetterStyle, number>>> = {
  food: { sans: 3, serif: 2, display: 3, script: 2, slab: 1 },
  cafe: { sans: 2, serif: 2, script: 3, slab: 2, display: 1 },
  drink: { script: 3, display: 3, serif: 2, slab: 2, sans: 1 },
  finance: { sans: 5, serif: 2 },
  health: { sans: 5, serif: 1, display: 1 },
  beauty: { script: 3, serif: 3, sans: 2, display: 1 },
  fashion: { serif: 3, sans: 3, display: 2, script: 1, slab: 1 },
  shop: { sans: 3, serif: 2, slab: 2, display: 2, script: 1 },
  grocery: { sans: 4, display: 2, slab: 2 },
  venue: { display: 3, serif: 2, slab: 2, sans: 2 },
  office: { sans: 5, serif: 2 },
  lodging: { serif: 3, sans: 2, script: 1 },
};

// Colour families, as the signs look in daylight.
const DARK_BOARDS = ['#1f3b2d', '#5a1a1f', '#1b2a44', '#16181a', '#2f4f4f', '#3b2a1e', '#4a2c4f', '#244b5a', '#6b2d1a', '#2a2f35'];
const LIGHT_BOARDS = ['#efe6cf', '#f4f1ea', '#d9a62e', '#c9d6c3', '#e7c9b0', '#b7d3d8', '#e4dccb'];
const LIGHT_INKS = ['#f2ead7', '#e8c25a', '#ffffff', '#f3d9a4', '#e9e2cf'];
const DARK_INKS = ['#1a1a1a', '#5a1a1f', '#1b2a44', '#1f3b2d', '#3b2a1e'];
const CHANNEL_ON_DARK = ['#ffffff', '#e8c25a', '#d8342c', '#f2ead7', '#9fd3e6', '#f28c28'];
const CHANNEL_ON_LIGHT = ['#16181a', '#b3202a', '#1b3d7a', '#1f5b3a', '#6d7378', '#7a3b8f'];
const LIGHTBOXES: [string, string][] = [
  ['#ffffff', '#c8102e'], ['#ffffff', '#003a70'], ['#ffffff', '#1a1a1a'], ['#c8102e', '#ffffff'], ['#0b5394', '#ffffff'],
  ['#1a1a1a', '#ffffff'], ['#f6c400', '#1a1a1a'], ['#0f7a3d', '#ffffff'], ['#ffffff', '#0f7a3d'], ['#f2e6c8', '#7a1f24'],
];
const NEONS = ['#ff3b4a', '#ff5fd2', '#41d9ff', '#ffd23f', '#7dff6b', '#ff8a2a', '#b46bff', '#fff4e0'];
const VINYLS = ['#ffffff', '#e3c26a', '#f2ead7', '#d8342c'];
const AWNINGS = ['#1f3b2d', '#5a1a1f', '#1b2a44', '#16181a', '#c9a227', '#2e6f6a', '#7a4a2a', '#b1442e', '#3d4a3a'];
const PLAQUES: [string, string][] = [['#16181a', '#f2eee2'], ['#b08d57', '#1a1a1a'], ['#f4f1ea', '#1b2a44'], ['#1f3b2d', '#e8c25a'], ['#5a1a1f', '#f2ead7'], ['#2a2f35', '#ffffff']];
const LAMP_GLOW = '#ffd9a0';

/**
 * Chains and brands whose signs are the same everywhere: their sign type, type style and
 * colours (from their own published branding). The derived size and placement still vary.
 */
interface Brand { re: RegExp; type: Type; style: LetterStyle; ink: string; board?: string; upper?: boolean }
const BRANDS: Brand[] = [
  { re: /^starbucks/i, type: 'channel', style: 'sans', ink: '#00704a', upper: true },
  { re: /^chase\b/i, type: 'channel', style: 'sans', ink: '#117aca', upper: true },
  { re: /^bank of america/i, type: 'channel', style: 'sans', ink: '#012169', upper: true },
  { re: /^wells fargo/i, type: 'lightbox', style: 'serif', ink: '#ffcd41', board: '#d71e28', upper: true },
  { re: /^u\.?s\.? bank/i, type: 'channel', style: 'sans', ink: '#0c2074' },
  { re: /^keybank|^key bank/i, type: 'channel', style: 'sans', ink: '#cc0000' },
  { re: /^becu/i, type: 'channel', style: 'sans', ink: '#003b71', upper: true },
  { re: /^(umpqua|columbia bank)/i, type: 'channel', style: 'sans', ink: '#00703c' },
  { re: /^homestreet/i, type: 'channel', style: 'sans', ink: '#004b8d' },
  { re: /^t-mobile/i, type: 'channel', style: 'sans', ink: '#e20074' },
  { re: /^metro by t-mobile/i, type: 'channel', style: 'sans', ink: '#46196e' },
  { re: /^verizon/i, type: 'lightbox', style: 'sans', ink: '#ffffff', board: '#000000' },
  { re: /^at&t/i, type: 'channel', style: 'sans', ink: '#00a8e0' },
  { re: /^qfc\b/i, type: 'channel', style: 'slab', ink: '#d2232a', upper: true },
  { re: /^safeway/i, type: 'channel', style: 'sans', ink: '#e21a2c' },
  { re: /^walgreens/i, type: 'channel', style: 'script', ink: '#e31837' },
  { re: /^cvs/i, type: 'channel', style: 'sans', ink: '#cc0000', upper: true },
  { re: /^bartell/i, type: 'channel', style: 'script', ink: '#c8102e' },
  { re: /^trader joe/i, type: 'channel', style: 'script', ink: '#c8102e' },
  { re: /^whole foods/i, type: 'channel', style: 'serif', ink: '#00674b', upper: true },
  { re: /^target\b/i, type: 'channel', style: 'sans', ink: '#cc0000' },
  { re: /^7-eleven/i, type: 'lightbox', style: 'display', ink: '#008163', board: '#ffffff', upper: true },
  { re: /^subway/i, type: 'lightbox', style: 'display', ink: '#ffc20e', board: '#008c15', upper: true },
  { re: /^mcdonald/i, type: 'lightbox', style: 'sans', ink: '#ffc72c', board: '#da291c' },
  { re: /^taco bell/i, type: 'channel', style: 'sans', ink: '#702082' },
  { re: /^jack in the box/i, type: 'lightbox', style: 'display', ink: '#ffffff', board: '#e2231a' },
  { re: /^domino/i, type: 'lightbox', style: 'display', ink: '#ffffff', board: '#006491' },
  { re: /^chipotle/i, type: 'channel', style: 'display', ink: '#a81612', upper: true },
  { re: /^wingstop/i, type: 'lightbox', style: 'display', ink: '#ffffff', board: '#006938', upper: true },
  { re: /^panera/i, type: 'channel', style: 'serif', ink: '#56622a' },
  { re: /^jimmy john/i, type: 'lightbox', style: 'display', ink: '#ffffff', board: '#c8102e', upper: true },
  { re: /^mod pizza/i, type: 'channel', style: 'display', ink: '#1a1a1a', upper: true },
  { re: /^the ups store/i, type: 'lightbox', style: 'sans', ink: '#ffb500', board: '#351c15' },
  { re: /^fedex/i, type: 'channel', style: 'sans', ink: '#4d148c' },
  { re: /(post office|usps|united states postal)/i, type: 'channel', style: 'sans', ink: '#333366', upper: true },
  { re: /^dick's drive-in/i, type: 'lightbox', style: 'script', ink: '#e8601c', board: '#fff4e0' },
  { re: /^mattress firm/i, type: 'channel', style: 'sans', ink: '#d6001c' },
  { re: /^ace hardware/i, type: 'channel', style: 'sans', ink: '#d40029', upper: true },
  { re: /^sephora/i, type: 'channel', style: 'sans', ink: '#000000', upper: true },
  { re: /^lululemon/i, type: 'channel', style: 'sans', ink: '#d22030' },
  { re: /^planet fitness/i, type: 'channel', style: 'display', ink: '#5c2d91' },
  { re: /^zoomcare/i, type: 'channel', style: 'sans', ink: '#00a3e0' },
  { re: /^one medical/i, type: 'channel', style: 'sans', ink: '#1a1a1a' },
  { re: /^gentle dental/i, type: 'channel', style: 'sans', ink: '#0067a5' },
  { re: /^gong cha/i, type: 'lightbox', style: 'serif', ink: '#c8a96a', board: '#7b0f17' },
  { re: /^emerald city smoothie/i, type: 'lightbox', style: 'display', ink: '#ffffff', board: '#00843d' },
  { re: /^blick\b/i, type: 'channel', style: 'sans', ink: '#c8102e', upper: true },
  { re: /^crossroads trading/i, type: 'channel', style: 'serif', ink: '#1a1a1a' },
  { re: /^bevmo|^total wine/i, type: 'channel', style: 'sans', ink: '#c8102e' },
];

/** FNV-1a of the key and salt, then mulberry32: the same business always draws the same numbers. */
function rng(key: string, salt: number) {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Relative luminance of #rrggbb, 0..1. */
export function luminance(hex: string): number {
  const v = parseInt(hex.slice(1), 16);
  const lin = (c: number) => { const s = c / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin((v >> 16) & 255) + 0.7152 * lin((v >> 8) & 255) + 0.0722 * lin(v & 255);
}

export const categoryOf = (kind: string): Category => CATEGORY.get(kind) ?? 'shop';

/** The template a look shows a passer-by: its main sign's type, type style and board (or ink). */
export function templateOf(signs: SignRecord[], awning?: AwningRecord): string {
  const s = signs[0];
  if (!s) return awning?.valance ? `valance|${awning.valance.style}|${awning.colour}` : 'none';
  return `${s.kind}|${s.lines?.[0]?.style ?? 'art'}|${s.board ?? s.lines?.[0]?.colour ?? ''}`;
}

/**
 * The derived look for one business; `attempt` re-rolls it (a neighbour already shows the same
 * template). Every number is a fraction of the business's own share and sign band, so a narrow
 * bay gets a small sign and a wide one a long board.
 */
export function deriveLook(input: LookInput, signText: string, attempt = 0): Look {
  const rand = rng(input.key, attempt * 7919);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length) % list.length];
  const weighted = <K extends string>(w: Partial<Record<K, number>>): K => {
    const entries = Object.entries(w) as [K, number][];
    let x = rand() * entries.reduce((s, [, n]) => s + n, 0);
    for (const [k, n] of entries) if ((x -= n) < 0) return k;
    return entries[0][0];
  };
  const between = (a: number, b: number) => a + (b - a) * rand();
  const r = input.record;
  const category = categoryOf(input.kind);
  const brand = BRANDS.find((b) => b.re.test(input.name));
  // A chain's sign is read from its branding; every other derived sign from nothing but its category.
  const sourced: { src: string; date: string; basis?: 'brand' } = brand ? { src: DERIVED_SOURCE, date: '', basis: 'brand' } : { src: DERIVED_SOURCE, date: '' };
  // The wall behind wall-mounted lettering: the record's ground-floor paint or facade, else a mid tone.
  const wall = r?.storefront?.surround ?? r?.upper?.colour;
  const wallDark = wall ? luminance(wall) < 0.25 : rand() < 0.5;

  if (input.secondary) {
    // Upstairs and basement tenants: a plaque by the door, in one of the usual finishes.
    const [board, ink] = pick(PLAQUES);
    const style = weighted(STYLES[category]);
    const signs: SignRecord[] = [{ kind: 'fascia', board, lines: [{ text: style === 'script' ? signText : signText.toUpperCase(), style, colour: ink, size: between(0.07, 0.11) }], ...sourced }];
    return { signs, derived: true, template: templateOf(signs) };
  }

  let type: Type = brand?.type ?? weighted(TYPES[category]);
  if (type === 'valance' && (input.facadeAwnings || (r?.awning && r.awning.type !== 'none'))) type = 'painted';
  if (type === 'marquee' && !/^(theatre|cinema)$/.test(input.kind)) type = 'blade';
  // A blade hangs by one end of the share, the other, or the middle, wherever it has room (looksOf:
  // away from corners, other shops' fronts, other blades and buildings).
  // Not over an awning: the blade would hang into it.
  const awninged = input.facadeAwnings || (!!r?.awning && r.awning.type !== 'none');
  const bladeAt = awninged ? undefined : [0.6, input.share - 0.6, input.share / 2].find((m) => m > 0.3 && m < input.share - 0.3 && input.bladeRoom(m));
  if (type === 'blade' && bladeAt === undefined) type = 'painted';
  const style: LetterStyle = brand?.style ?? weighted(STYLES[category]);
  // Capitals more often than not, never for script; tracked out on some capital signs.
  const upper = brand?.upper ?? (style !== 'script' && rand() < (style === 'serif' ? 0.4 : 0.65));
  const text = upper ? signText.toUpperCase() : signText;
  const tracking = upper && style !== 'display' && rand() < 0.35 ? between(0.04, 0.14) : undefined;
  const line = (colour: string, size: number, extra: Partial<LetterLine> = {}): LetterLine => ({ text, style, colour, size, ...(tracking ? { tracking } : {}), ...extra });
  const band = Math.max(0.8, input.band);
  const capMax = Math.min(0.7, Math.max(0.3, band * 0.6));
  // About the middle of the share, as the sign band's centre: a sign far off it can leave the stretch of wall the street sees.
  const at = 0.5 + (rand() - 0.5) * 0.12;
  const share = input.share;
  const signs: SignRecord[] = [];
  let awning: AwningRecord | undefined;

  switch (type) {
    case 'painted': {
      // A painted board: dark with light letters or light with dark, often lamp-lit from goosenecks.
      const dark = rand() < 0.65;
      const board = brand?.board ?? (r?.awning?.colour && rand() < 0.5 ? r.awning.colour : pick(dark ? DARK_BOARDS : LIGHT_BOARDS));
      const ink = brand?.ink ?? pick(luminance(board) < 0.3 ? LIGHT_INKS : DARK_INKS);
      const height = Math.min(1.3, Math.max(0.45, band * between(0.5, 0.85)));
      const width = Math.max(1, Math.min(share - 0.3, share * between(0.55, 0.95)));
      signs.push({ kind: 'fascia', board, at, width, height, lines: [line(ink, height * between(0.4, 0.56))], ...(rand() < 0.3 ? { lamps: LAMP_GLOW } : {}), ...sourced });
      break;
    }
    case 'lightbox': {
      // A cabinet lit from inside: its face and letters glow after dark.
      const [board, ink] = brand?.board ? [brand.board, brand.ink] : pick(LIGHTBOXES);
      const size = Math.min(capMax, between(0.24, 0.42));
      signs.push({ kind: 'box', board, lit: true, at, height: size * between(1.8, 2.5), frame: pick(['#2a2a2a', '#8a8d90', '#16181a', '#d9d9d9']), lines: [line(ink, size)], ...sourced });
      break;
    }
    case 'channel': {
      // Letters built out from the wall, face-lit at night (most) or lit by nothing (some).
      const ink = brand?.ink ?? pick(wallDark ? CHANNEL_ON_DARK : CHANNEL_ON_LIGHT);
      const lit = brand ? true : rand() < 0.75;
      const raceway = rand() < 0.3 ? pick(['#2a2a2a', '#5b5f63', '#8a8d90']) : undefined;
      signs.push({ kind: 'channel', at, lit, depth: between(0.05, 0.13), ...(raceway ? { raceway } : {}), lines: [line(ink, Math.min(capMax, between(0.26, 0.55)))], ...sourced });
      break;
    }
    case 'blade': {
      // Projecting from the wall over the sidewalk, the name stacked a word a line when it is tall.
      const dark = rand() < 0.7;
      const board = pick(dark ? DARK_BOARDS : LIGHT_BOARDS);
      const ink = pick(luminance(board) < 0.3 ? [...LIGHT_INKS, ...NEONS.slice(0, 3)] : DARK_INKS);
      const words = text.split(/\s+/);
      const stacked = words.length > 1 && rand() < 0.6 ? stackWords(words, Math.min(3, words.length)) : [text];
      const size = between(0.15, 0.24);
      const tube = (category === 'drink' || category === 'venue') && rand() < 0.4 ? pick(NEONS) : undefined;
      signs.push({
        kind: 'blade', board, at: bladeAt! / share, width: between(0.7, 1.25),
        lit: !tube && rand() < 0.4, ...(tube ? { tube } : {}),
        lines: stacked.map((t) => ({ ...line(ink, size), text: t })), ...sourced,
      });
      break;
    }
    case 'window': {
      // Vinyl on the glass: the name at eye level, by the door or centred.
      const ink = pick(VINYLS);
      signs.push({ kind: 'window', at: rand() < 0.5 ? input.door : at, y: between(1.7, 2.3), lines: [line(ink, between(0.11, 0.2))], ...sourced });
      break;
    }
    case 'wall': {
      // Lettering painted on the wall itself: no board, unlit.
      const ink = pick(wallDark ? LIGHT_INKS : DARK_INKS);
      signs.push({ kind: 'wall', at, lines: [line(ink, Math.min(capMax + 0.1, between(0.3, 0.6)))], ...sourced });
      break;
    }
    case 'neon': {
      // Neon on the wall over the glass, or hung in the window.
      const inWindow = rand() < 0.45;
      signs.push({ kind: 'neon', at, ...(inWindow ? { mount: 'window' as const } : {}), lines: [line(pick(NEONS), inWindow ? between(0.16, 0.26) : Math.min(capMax, between(0.24, 0.42)), { neon: true })], ...sourced });
      break;
    }
    case 'valance': {
      // The name on the awning's valance.
      const colour = pick(AWNINGS);
      const stripe = rand() < 0.25 ? '#efe6cf' : undefined;
      awning = { type: rand() < 0.6 ? 'fixed' : 'retractable', colour, ...(stripe ? { stripe } : {}), valance: line(luminance(colour) < 0.3 ? pick(LIGHT_INKS) : pick(DARK_INKS), 0.2), ...sourced };
      break;
    }
    case 'marquee': {
      signs.push({ kind: 'marquee', board: '#16181a', lit: true, tube: pick(NEONS), at, lines: [line(pick(['#ffd23f', '#ffffff', '#ff3b4a']), Math.min(capMax, 0.4))], ...sourced });
      break;
    }
  }
  // A second sign on some independents' fronts: the name on the door glass, a small blade, or a neon
  // OPEN (a chain's front carries its one branded sign).
  const second = brand ? 0.5 : rand();
  if (signs[0]?.kind !== 'window' && second < 0.15) {
    signs.push({ kind: 'window', at: input.door, y: 1.55, lines: [{ text: signText, style, colour: pick(VINYLS), size: between(0.07, 0.11) }], ...sourced });
  } else if (signs[0]?.kind !== 'blade' && second < 0.25 && share > 4 && bladeAt !== undefined) {
    const board = pick(DARK_BOARDS);
    signs.push({ kind: 'blade', board, at: bladeAt / share, width: 0.7, lit: rand() < 0.5, lines: [{ text, style, colour: pick(LIGHT_INKS), size: 0.14 }], ...sourced });
  } else if ((category === 'food' || category === 'drink' || category === 'cafe' || category === 'grocery') && second > 0.8) {
    signs.push({ kind: 'neon', mount: 'window', at: input.door < 0.5 ? 0.78 : 0.22, lines: [{ text: 'OPEN', style: pick(['script', 'sans'] as const), colour: pick(['#ff3b4a', '#41d9ff', '#ff5fd2']), size: 0.14, neon: true }], ...sourced });
  }
  return { signs, awning, derived: true, template: templateOf(signs, awning) };
}

/** Words into `n` lines of about even length. */
function stackWords(words: string[], n: number): string[] {
  const total = words.join(' ').length;
  const out: string[] = [];
  let cur = '';
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (cur && out.length < n - 1 && next.length > total / n + 2) { out.push(cur); cur = w; } else cur = next;
  }
  out.push(cur);
  return out;
}
