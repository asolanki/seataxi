import * as THREE from 'three';

/** Three-step toon ramp shared by every lit surface. */
export function toonGradient(): THREE.DataTexture {
  const tones = new Uint8Array([96, 186, 255]);
  const tex = new THREE.DataTexture(tones, tones.length, 1, THREE.RedFormat);
  tex.minFilter = tex.magFilter = THREE.NearestFilter;
  tex.needsUpdate = true;
  return tex;
}

export function flatMaterial(gradient: THREE.Texture, opts: THREE.MeshToonMaterialParameters = {}) {
  return new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: gradient, ...opts });
}

/**
 * A one-triangle mesh that is never drawn: it lets PostFX.warm compile `material` for a draw that
 * arrives later (the region, the far field). A program depends on which vertex attributes the
 * real geometry carries, so the stand-in carries the same ones.
 */
export function standIn(material: THREE.Material, attributes: { normal?: boolean; color?: boolean; uv?: boolean } = {}): THREE.Mesh {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 0, 1], 3));
  if (attributes.normal) geometry.setAttribute('normal', new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0], 3));
  if (attributes.color) geometry.setAttribute('color', new THREE.Float32BufferAttribute([1, 1, 1, 1, 1, 1, 1, 1, 1], 3));
  if (attributes.uv) geometry.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2));
  return new THREE.Mesh(geometry, material);
}

/**
 * Terrain ground-class colours, indexed by the class packed in map.bin: urban pavement, park
 * green, seabed, residential yard (lawn). The terrain shader classifies the ground from the
 * green cast of these colours, so the classic three keep their bytes; `Ground.Lawn` in
 * scripts/build-map.ts must add the fourth (2 bits per cell still hold all four).
 */
export const GROUND_COLORS = [
  new THREE.Color('#8f8b82'), // urban
  new THREE.Color('#6a9a58'), // park
  new THREE.Color('#5f6f62'), // seabed
  new THREE.Color('#7f9d56'), // residential yard
];

/** 0 = day, 1 = night: lights windows (building shader) and street lamps. Shared by reference. */
export const NIGHT = { value: 0 };

/**
 * 0..1 golden hour: a low warm sun that glass throws back (building shader, water) and a warm grade
 * (post). Written by the time of day (main.ts setTimeOfDay). Shared by reference.
 */
export const GOLDEN = { value: 0 };

/**
 * 0..1 street wetness, written by `Weather` (rain now, drying slowly afterwards). Darkens
 * pavement, adds a grazing-angle sky sheen and puddles in the ground shader. Shared by reference.
 */
export const WET = { value: 0 };

/** Sky colour the wet ground reflects (fake, no reflection pass). `Weather` greys it for overcast. */
export const WET_SKY = { value: new THREE.Color('#c8d4de') };

/**
 * Look gates, 0 = off, 1 = on, for A/B performance captures and for tuning the image live.
 * Dev builds expose the object as `window.__look`.
 */
export const LOOK = { ao: 1, bloom: 1, grade: 1, sky: 1, water: 1, pools: 1 };
if (import.meta.env.DEV) (window as unknown as Record<string, unknown>).__look = LOOK;

/**
 * The storefront glyph atlas (public/map/glyphs.bin, scripts/lib/glyphatlas.ts): every sign
 * font's glyphs as one signed distance field, a byte per texel. Blank until the file arrives; the
 * building shader samples it for Facade.Lettering glyphs, whose u/v are atlas texels. Shared by
 * every building material.
 */
export const GLYPH_ATLAS: { value: THREE.Texture } = { value: blankField() };
/** 1 / the atlas size in texels. */
export const GLYPH_TEXEL = { value: new THREE.Vector2(1, 1) };

/** A one-texel field: outside everything, so lettering is cut away until its field arrives. */
function blankField(): THREE.DataTexture {
  const texture = new THREE.DataTexture(new Uint8Array(1), 1, 1, THREE.RedFormat, THREE.UnsignedByteType);
  texture.needsUpdate = true;
  return texture;
}

/** A signed distance field (R8) with mips; the GPU keeps the only copy. */
export function fieldTexture(data: Uint8Array, width: number, height: number, anisotropy: number): THREE.DataTexture {
  const texture = new THREE.DataTexture(data, width, height, THREE.RedFormat, THREE.UnsignedByteType);
  texture.internalFormat = 'R8';
  texture.generateMipmaps = true;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.anisotropy = anisotropy;
  texture.needsUpdate = true;
  texture.onUpdate = () => {
    texture.image.data = null;
  };
  return texture;
}

/** Bind the glyph atlas once its bytes arrive. */
export function bindGlyphAtlas(size: { width: number; height: number }, pixels: Promise<ArrayBuffer>, anisotropy: number) {
  pixels
    .then((buffer) => {
      GLYPH_ATLAS.value = fieldTexture(new Uint8Array(buffer, 0, size.width * size.height), size.width, size.height, anisotropy);
      GLYPH_TEXEL.value.set(1 / size.width, 1 / size.height);
    })
    .catch((error) => console.warn('SeaTaxi: storefront glyph atlas failed to load', error));
}

/** A stream tile's traced-sign fields (its art page) for that tile's building material. */
export interface ArtUniforms { atlas: { value: THREE.Texture }; texel: { value: THREE.Vector2 } }
const NO_ART: ArtUniforms = { atlas: { value: blankField() }, texel: { value: new THREE.Vector2(1, 1) } };
/**
 * Facade shader. Per-vertex aFacade = (u, v, seed, w) where u/v are meters along the wall
 * and above street level, and w packs the facade kind (low 4 bits) and the wall height.
 * Kinds mirror `Facade` in scripts/lib/city.ts.
 */
const FACADE_GLSL = /* glsl */ `
  float kind = mod(vFacade.w, 16.0);
  float wallH = floor(vFacade.w / 16.0 + 0.01); // wall top, meters above street
  float u = vFacade.x;
  float v = vFacade.y;
  float seed = vFacade.z;
  // Screen derivatives of u/v, taken here (uniform control flow) for the lettering fields' mips and edges.
  vec4 atlasGrad = vec4(dFdx(vFacade.xy), dFdy(vFacade.xy));
  vec3 base = diffuseColor.rgb;
  vec3 skyGlass = vec3(0.50, 0.62, 0.72);
  vec3 darkGlass = vec3(0.13, 0.17, 0.21);
  float vTop = wallH;
  float glow = 0.0; // lit window share at night
  float sheen = 0.0; // glass share, for the low sun's glint
  float neon = 0.0; // lit signage and lanterns: their own colour, brighter at night
  vec3 lit = vec3(0.0); // a sculpture's baked light (kind 11)
  float selfLit = 0.0; // lightbox faces: the surface itself glows, brighter at night
  float wash = 0.0; // sign faces and lettering in their lamps' light after dark
  if (kind > 0.5 && kind < 3.5) {
    // ---- windowed walls: punched (1), curtain (2), storefront (3) ----
    bool curtain = kind > 1.5 && kind < 2.5;
    float bay = curtain ? mix(1.4, 1.9, fract(seed * 5.3)) : mix(2.6, 3.4, fract(seed * 7.13));
    float floorH = curtain ? mix(3.6, 4.1, fract(seed * 2.9)) : mix(3.3, 3.9, fract(seed * 3.71));
    float gf = curtain ? 5.0 : 4.3;
    vec2 g = vec2(u / bay, (v - gf) / floorH);
    vec2 f = fract(g);
    vec2 id = floor(g);
    vec2 aa = fwidth(g) * 1.2 + 0.015;
    float detail = 1.0 - smoothstep(0.22, 0.8, max(aa.x, aa.y));
    float pane = h21(id + seed * 17.0);

    vec3 glass = mix(darkGlass, skyGlass, clamp(f.y * 0.8 + 0.1, 0.0, 1.0));
    glass *= mix(0.78, 1.12, pane);
    if (pane > 0.86) glass = mix(glass, vec3(0.86, 0.82, 0.72), 0.55); // drawn blinds

    // Punched walls (apartments, halls, offices off the shop streets) carry their sash windows down
    // through the ground floor: the grid's row below gf. Storefronts and towers keep the shop glass.
    float bottom = kind < 1.5 ? gf - floorH : gf;
    float upper = step(bottom, v) * step(v, vTop - (curtain ? 0.0 : 1.0));
    vec3 col = base;
    if (curtain) {
      // Tower glass carries a slow sky gradient so towers read as glass from far away.
      // Pale tagged glass (white/silver towers) keeps its own colour; default glass leans blue.
      float pale = smoothstep(0.45, 0.7, dot(base, vec3(0.299, 0.587, 0.114)));
      vec3 tower = mix(vec3(0.22, 0.32, 0.42), skyGlass, smoothstep(0.0, wallH, v) * 0.75 + 0.15 * h21(vec2(floor(u / 9.0), seed)));
      tower = mix(tower, base * mix(0.85, 1.0, smoothstep(0.0, wallH, v)), pale * 0.6);
      // Near-black tagged glass (Columbia Center's) stays black, with only a faint sky sheen.
      float dark = 1.0 - smoothstep(0.02, 0.06, dot(base, vec3(0.299, 0.587, 0.114)));
      tower = mix(tower, base * 1.3 + skyGlass * 0.08 * smoothstep(0.0, wallH, v), dark * 0.8);
      float mullion = box1(f.x, 0.05, 0.95, aa.x);
      float spandrel = box1(f.y, 0.24, 1.0, aa.y);
      float glassMask = mullion * spandrel;
      // Lit panes per window; far away (sub-pixel panes) the wall glows at the average share.
      glow = mix(0.22, glassMask * step(0.6, h21(id * 1.7 + seed * 5.0)), detail) * upper;
      sheen = mix(0.75, glassMask, detail) * upper;
      vec3 detailed = mix(base * 1.08, mix(tower, glass, 0.35), glassMask);
      col = mix(mix(base, tower, 0.82), detailed, detail);
      col = mix(base, col, upper);
    } else {
      float win = box1(f.x, 0.27, 0.73, aa.x) * box1(f.y, 0.24, 0.88, aa.y);
      glow = mix(0.14, win * step(0.5, h21(id * 1.3 + seed * 9.0)), detail) * upper;
      sheen = mix(0.2, win, detail) * upper;
      float sill = box1(f.x, 0.22, 0.78, aa.x) * box1(f.y, 0.16, 0.24, aa.y);
      vec3 detailed = mix(base, glass, win);
      detailed = mix(detailed, base * 1.28, sill);
      col = mix(mix(base, glass, 0.22), detailed, detail);
      col = mix(base, col, upper);
      // Cornice: a light molding band under a darker cap.
      float cornice = smoothstep(vTop - 1.1, vTop - 1.0, v) * (1.0 - smoothstep(vTop - 0.7, vTop - 0.6, v));
      col = mix(col, base * 1.22, cornice * step(8.0, wallH));
      col = mix(col, base * 0.82, smoothstep(vTop - 0.6, vTop - 0.5, v) * step(8.0, wallH));
    }

    // Ground floor: shop glass with mullions and a kick plate, on storefronts and tower lobbies.
    float shopBay = curtain ? 3.0 : 2.6;
    float gfx = fract(u / shopBay);
    float shop = box1(v, 0.55, gf - 0.75, fwidth(v) + 0.02) * box1(gfx, 0.06, 0.94, fwidth(u / shopBay) + 0.02);
    float shopsOn = kind > 2.5 ? 1.0 : (curtain ? 0.9 : 0.0);
    col = mix(col, mix(darkGlass, vec3(0.32, 0.36, 0.38), 0.35), shop * shopsOn);
    // After hours only some shops keep their lights on, a few bays each.
    float open = step(0.55, h21(vec2(floor(u / (shopBay * 3.0)), seed * 3.1)));
    glow = max(glow, shop * shopsOn * open * 0.7);
    sheen = max(sheen, shop * shopsOn);

    diffuseColor.rgb = col;
  } else if (kind > 3.5 && kind < 4.5) {
    // ---- parapet: plain, with a light coping on top ----
    diffuseColor.rgb = mix(base, base * 1.25, smoothstep(wallH - 0.2, wallH - 0.15, v));
  } else if (kind > 13.5) {
    // ---- recorded facade band (kind 14, scripts/lib/facades.ts): the wall's material and its window grid,
    // packed per band: the seed carries the window kind, bay width, glass width and height shares and the
    // frame tone; w's high bits the floor height, the material and whether v counts from the sidewalk ----
    float packedS = floor(seed * 1000.0 + 0.5);
    float wkind = mod(packedS, 8.0);
    float bay = 1.0 + mod(floor(packedS / 8.0), 32.0) * 0.2;
    float gw = 0.25 + mod(floor(packedS / 256.0), 8.0) * 0.1;
    float gh = 0.3 + mod(floor(packedS / 2048.0), 8.0) * 0.09;
    float tone = floor(packedS / 16384.0);
    float floorH = (mod(wallH, 64.0) + 20.0) * 0.1;
    float material = mod(floor(wallH / 64.0), 8.0);
    float streetBand = mod(floor(wallH / 512.0), 2.0);
    diffuseColor.rgb = recordedWall(base, u, v, material, floorH, bay);
    vec2 g = vec2(u / bay, v / floorH);
    vec2 f = fract(g);
    vec2 id = floor(g);
    vec2 aa = fwidth(g) * 1.2 + 0.01;
    float detail = 1.0 - smoothstep(0.22, 0.8, max(aa.x, aa.y));
    bool windowed = wkind < 4.5;
    // Glass from a sill a little under the floor's middle; frames a few centimetres round it.
    float y0 = wkind > 3.5 ? 0.22 : (1.0 - gh) * 0.42;
    float y1 = wkind > 3.5 ? 0.98 : y0 + gh;
    vec2 e = vec2(0.06 / bay, 0.06 / floorH);
    float glassM = recordedWindows(f, aa, wkind, gw, y0, y1, vec2(0.0));
    float frameM = clamp(recordedWindows(f, aa, wkind, gw, y0, y1, e) - glassM, 0.0, 1.0);
    float sill = wkind < 2.5 ? box1(f.x, 0.5 - gw * 0.5 - 2.0 * e.x, 0.5 + gw * 0.5 + 2.0 * e.x, aa.x) * box1(f.y, y0 - 3.5 * e.y, y0 - e.y, aa.y) : 0.0;
    float lintel = material < 0.5 && wkind < 2.5 ? box1(f.x, 0.5 - gw * 0.5 - e.x, 0.5 + gw * 0.5 + e.x, aa.x) * box1(f.y, y1 + e.y, y1 + 4.0 * e.y, aa.y) : 0.0;
    float onWall = windowed ? step(0.0, v) : 0.0;
    glassM *= onWall; frameM *= onWall; sill *= onWall; lintel *= onWall;
    float pane = h21(id + seed * 17.0);
    vec3 glass = mix(darkGlass, skyGlass, clamp(f.y * 0.8 + 0.1, 0.0, 1.0)) * mix(0.78, 1.12, pane);
    if (pane > 0.84) glass = mix(glass, vec3(0.86, 0.82, 0.72), 0.5); // drawn blinds
    vec3 frameCol = tone < 0.5 ? diffuseColor.rgb * 1.22 : tone < 1.5 ? vec3(0.9, 0.89, 0.84) : vec3(0.15, 0.14, 0.13);
    vec3 col = diffuseColor.rgb;
    col = mix(col, diffuseColor.rgb * 0.8, lintel);
    col = mix(col, tone > 1.5 ? diffuseColor.rgb * 1.2 : vec3(0.86, 0.85, 0.81), sill);
    col = mix(col, frameCol, frameM);
    col = mix(col, glass, glassM);
    // Far away the grid averages into the wall: its glass share.
    float share = windowed ? (wkind > 3.5 ? 0.7 : gw * gh * (wkind > 2.5 ? 1.6 : 1.0)) : 0.0;
    col = mix(mix(diffuseColor.rgb, glass, share * 0.8 * onWall), col, detail);
    // Night: half the rooms lit, as on the other windowed kinds; far away the wall glows at that average.
    // The packed seed runs to 65; its golden-ratio fraction keeps the hash's argument as small as
    // the other kinds' (seeds 0..1), so the lit rooms scatter alike on every GPU.
    float roomSeed = fract(packedS * 0.618034);
    glow = mix(0.5 * share, glassM * step(0.5, h21(id * 1.3 + roomSeed * 9.0)), detail) * onWall;
    sheen = mix(share, glassM, detail) * onWall;
    if (streetBand > 0.5) col *= mix(0.84, 1.0, smoothstep(0.0, 5.0, v));
    diffuseColor.rgb = col;
  } else if (kind > 12.5) {
    // ---- storefront lettering, traced sign art and sign board faces (kind 13). w's high bits are flags:
    // 1 neon ink, 2 lit from behind, 4 a board face (solid, its vertex colour), 8 traced art (the tile's
    // art page; else the glyph atlas), 16 a bright lit face. Glyphs and art are cut out of their quad by the signed distance
    // field, antialiased through alpha to coverage, so they sit on any board, wall or glass ----
    float flags = wallH;
    float neonInk = mod(flags, 2.0);
    float litFace = mod(floor(flags / 2.0), 2.0);
    if (mod(floor(flags / 4.0), 2.0) < 0.5) {
      bool art = mod(floor(flags / 8.0), 2.0) > 0.5;
      vec2 texel = art ? artTexel : glyphTexel;
      vec2 st = vec2(u, v) * texel;
      vec4 g = atlasGrad * texel.xyxy;
      float field = art ? textureGrad(artAtlas, st, g.xy, g.zw).r : textureGrad(glyphAtlas, st, g.xy, g.zw).r;
      // Distance to the outline in field texels (positive inside), then in screen pixels.
      float dist = (field * 255.0 - 128.0) * SDF_SPREAD / 127.0;
      float px = max(length(atlasGrad.xy), length(atlasGrad.zw));
      float cov = clamp(dist / max(px, 1e-3) + 0.5, 0.0, 1.0);
      // After dark neon glows a little past its tube.
      diffuseColor.a = max(cov, neonInk * night * smoothstep(-SDF_SPREAD, 0.0, dist) * 0.55);
      if (diffuseColor.a < 0.01) discard;
      neon = neonInk;
    }
    // A lit face glows faintly by day and, after dark, brighter than the shop windows; a bright one
    // (flag 16) as strongly as neon.
    float bright = mod(floor(flags / 16.0), 2.0);
    selfLit = litFace * mix(0.9, 1.5, bright);
    wash = (1.0 - neonInk) * SIGN_WASH;
  } else if (kind > 11.5) {
    // ---- storefront kit glazing (kind 12): frame in the vertex colour, mullions, a transom bar and the door;
    // the seed packs the door's centre and the glass height (dm), w the panel width (dm) ----
    float packedS = floor(seed * 1000.0 + 0.5);
    float glassH = mod(packedS, 64.0) * 0.1;
    float doorU = floor(packedS / 64.0) * 0.1;
    float panelW = wallH * 0.1;
    float bayW = panelW / max(1.0, floor(panelW / 1.7 + 0.5));
    vec2 aa = fwidth(vec2(u, v)) * 1.2 + 0.004;
    float inner = box1(u, 0.07, panelW - 0.07, aa.x) * box1(v, 0.07, glassH - 0.07, aa.y);
    float transomY = glassH - 0.55;
    float doorZone = box1(u, doorU - 0.55, doorU + 0.55, aa.x) * (1.0 - step(transomY, v));
    float mull = (1.0 - box1(mod(u, bayW), 0.035, bayW - 0.035, aa.x)) * (1.0 - doorZone);
    float transom = box1(v, transomY - 0.04, transomY + 0.04, aa.y);
    float doorFrame = doorZone * (1.0 - box1(u, doorU - 0.45, doorU + 0.45, aa.x) * box1(v, 0.25, transomY - 0.08, aa.y));
    float frame = clamp(max(max(1.0 - inner, mull), max(transom, doorFrame)), 0.0, 1.0);
    vec3 glass = mix(darkGlass, skyGlass * 0.7, clamp(v / max(glassH, 0.5) * 0.5 + 0.08, 0.0, 1.0));
    diffuseColor.rgb = mix(glass, base, frame);
    // After dark the shop is lit from its ceiling: brightest under the transom, falling off toward
    // the floor, and not every bay alike, so a lit front reads as a room, not a lamp.
    float lamps = mix(0.3, 0.55, smoothstep(0.1, 0.9, v / max(glassH, 0.5))) * mix(0.7, 1.0, h21(vec2(floor(u / bayW), seed * 13.0)));
    glow = (1.0 - frame) * lamps;
    sheen = 1.0 - frame;
  } else if (kind > 10.5) {
    // ---- lit sculpture (kind 11): light baked per vertex where the toon ramp has none to give, a daylight
    // lift in u (a statue in a bridge's shade) and warm floodlights in v at night, both x1000 ----
    lit = mix(vec3(u), vec3(1.0, 0.88, 0.7) * v, night) * 0.001;
  } else if (kind > 9.5) {
    // ---- neon: sign letters, clock rings and lanterns glow in their own colour ----
    neon = 1.0;
  } else if (kind > 8.5 && kind < 9.5) {
    // ---- house: painted lap siding, punched sash windows and a front door ----
    // 21 cm boards with a lit lower edge; below a pixel the laps average into the paint.
    float board = 0.21;
    float lapFade = 1.0 - smoothstep(0.05, 0.22, fwidth(v));
    float lap = fract(v / board);
    vec3 siding = mix(base * 1.04, base * 0.9, lap);
    siding = mix(base, siding, lapFade);
    // Bays: two sash windows per floor with pale casings, a mullion and a mid rail. The floors
    // divide the wall up to its eaves (wallH is rounded, so up to half a meter above them): a
    // bungalow's 2.7 m wall is one window-high floor, a foursquare's 6 m two.
    float bay = mix(2.1, 2.9, fract(seed * 8.7));
    float eavesH = wallH - 0.5;
    float floors = max(1.0, floor(eavesH / 2.6));
    float floorH = clamp(eavesH / floors, 2.3, mix(3.0, 3.3, fract(seed * 3.9)));
    vec2 wg = vec2(u / bay, v / floorH);
    vec2 wf = fract(wg);
    vec2 wid = floor(wg);
    vec2 wa = fwidth(wg) * 1.4 + 0.004;
    float wdetail = 1.0 - smoothstep(0.18, 0.6, max(wa.x, wa.y));
    vec3 glass = mix(darkGlass, skyGlass, clamp(wf.y * 0.7 + 0.2, 0.0, 1.0)) * mix(0.82, 1.08, h21(wid + seed * 11.0));
    float sash = box1(wf.x, 0.24, 0.76, wa.x) * box1(wf.y, 0.30, 0.86, wa.y);
    float casing = box1(wf.x, 0.19, 0.81, wa.x) * box1(wf.y, 0.25, 0.91, wa.y);
    float sill = box1(wf.x, 0.17, 0.83, wa.x) * box1(wf.y, 0.22, 0.26, wa.y);
    float mull = box1(wf.x, 0.485, 0.515, wa.x) * box1(wf.y, 0.30, 0.86, wa.y);
    float midrail = box1(wf.y, 0.565, 0.595, wa.y) * box1(wf.x, 0.24, 0.76, wa.x);
    // A door in one three-bay span in two, in its middle bay, with a dark pane and a painted
    // panel; that bay's ground-floor window gives way to it.
    float doorBay = bay * 3.0;
    float dx = fract(u / doorBay);
    float dxa = fwidth(u / doorBay) * 1.4 + 0.004;
    float doorOn = step(0.5, h21(vec2(floor(u / doorBay), seed * 5.7)));
    float middle = step(0.5, mod(wid.x, 3.0)) * step(mod(wid.x, 3.0), 1.5);
    // Windows on every floor whose casing fits under the eaves, the ground floor's included
    // (one-storey bungalows were blank walls when only upper floors had them).
    float upper = step((wid.y + 0.91) * floorH, eavesH + 0.01) * step(0.0, wid.y) * (1.0 - doorOn * middle * step(wid.y, 0.5));
    vec3 trim = vec3(0.90, 0.89, 0.84);
    vec3 col = siding;
    col = mix(col, trim, casing * upper);
    col = mix(col, glass, sash * upper);
    col = mix(col, trim, (mull + midrail) * sash * upper);
    col = mix(col, trim * 0.94, sill * upper);
    float door = box1(dx, 0.34, 0.66, dxa) * (1.0 - step(2.05, v)) * step(0.02, v);
    vec3 doorPaint = mix(vec3(0.17, 0.16, 0.15), base * 0.5, 0.35);
    col = mix(col, doorPaint, door * doorOn);
    col = mix(col, trim * 0.9, box1(dx, 0.30, 0.70, dxa) * box1(v, 2.0, 2.12, fwidth(v) * 1.4 + 0.004) * doorOn);
    col = mix(siding, col, wdetail);
    glow = mix(0.1, sash * step(0.6, h21(wid * 1.3 + seed * 9.0)) * upper, wdetail);
    diffuseColor.rgb = col;
  } else if (kind > 7.5) {
    // ---- tiled: fine mosaic cladding under a ribbon-window grid (Sutton Place's lavender tile) ----
    float bay = mix(2.9, 3.2, fract(seed * 7.31));
    float floorH = mix(3.0, 3.2, fract(seed * 3.37));
    float gf = 4.2; // to the top of the taller ground floor
    vec2 g = vec2(u / bay, (v - gf) / floorH);
    vec2 f = fract(g);
    vec2 id = floor(g);
    vec2 aa = fwidth(g) * 1.2 + 0.012;
    float detail = 1.0 - smoothstep(0.2, 0.75, max(aa.x, aa.y));

    // Mosaic: 14 cm squares, each a shade off the wall colour, with thin darker joints. Once a
    // tile falls below a pixel the field averages back to the wall colour instead of shimmering.
    vec2 t = vec2(u, v) / 0.14;
    vec2 ta = fwidth(t) + 0.0015;
    vec2 tf = abs(fract(t) - 0.5) * 2.0;
    float joint = smoothstep(0.86, 0.98, max(tf.x, tf.y) + (ta.x + ta.y) * 2.0);
    vec3 mosaic = base * mix(0.9, 1.1, h21(floor(t) + seed * 41.0));
    mosaic = mix(mosaic, base * 0.82, joint);
    mosaic = mix(base, mosaic, 1.0 - smoothstep(0.35, 0.9, max(ta.x, ta.y)));

    // Ribbon windows: pale aluminium frames and mullions, drawn blinds in some panes, and the
    // dark spandrel panels that band every floor.
    float upper = step(gf, v) * step(v, wallH - 0.35);
    float win = box1(f.x, 0.24, 0.94, aa.x) * box1(f.y, 0.1, 0.9, aa.y);
    float mull = max(max(box1(f.x, 0.445, 0.465, aa.x), box1(f.x, 0.705, 0.725, aa.x)), box1(f.y, 0.56, 0.575, aa.y));
    float band = box1(f.y, 0.9, 1.1, aa.y);
    float pane = h21(id + seed * 17.0);
    vec3 glass = mix(darkGlass, skyGlass, clamp(f.y * 0.7 + 0.2, 0.0, 1.0)) * mix(0.8, 1.1, pane);
    glass = mix(glass, vec3(0.84, 0.84, 0.8), step(0.78, pane) * 0.55);
    vec3 panel = mix(base, vec3(0.34, 0.3, 0.31), 0.7) * mix(0.9, 1.06, pane);
    vec3 col = mosaic;
    col = mix(col, panel, band * upper);
    col = mix(col, glass, win * upper);
    col = mix(col, vec3(0.84, 0.84, 0.82), win * mull * upper);
    // Ground floor: dark lobby glass between tile piers.
    float lobby = box1(v, 0.6, gf - 0.7, fwidth(v) + 0.02) * box1(fract(u / 3.4), 0.07, 0.93, fwidth(u / 3.4) + 0.02);
    col = mix(col, mix(darkGlass, vec3(0.3, 0.32, 0.31), 0.3), lobby * 0.9);
    // Far away the grid averages into the wall: mosaic with a share of glass and spandrel.
    col = mix(mix(mix(mosaic, panel, 0.22 * upper), glass, 0.62 * upper), col, detail);
    glow = mix(0.12, win * step(0.55, h21(id * 1.3 + seed * 9.0)), detail) * upper;
    glow = max(glow, lobby * 0.5 * step(0.5, h21(vec2(floor(u / 3.4), seed * 3.1))));
    diffuseColor.rgb = col;
  } else if (kind > 6.5 && kind < 7.5) {
    // ---- diagrid: blue-green glass behind a light-grey diamond steel net ----
    vec2 d = vec2(u + v, u - v) / 6.0;
    vec2 dl = abs(fract(d) - 0.5);
    vec2 aa = fwidth(d) * 1.5 + 0.01;
    float net = max(1.0 - smoothstep(0.035, 0.035 + aa.x, 0.5 - dl.x), 1.0 - smoothstep(0.035, 0.035 + aa.y, 0.5 - dl.y));
    vec3 glass = mix(vec3(0.24, 0.36, 0.40), vec3(0.52, 0.66, 0.70), clamp(v / max(wallH, 1.0), 0.0, 1.0));
    glass *= mix(0.9, 1.08, h21(floor(d * 2.0) + seed));
    diffuseColor.rgb = mix(glass, vec3(0.78, 0.8, 0.8), net);
    // At night the reading rooms light the whole skin evenly behind the net.
    glow = 0.35 * (1.0 - net);
  } else if (kind > 5.5) {
    // ---- parking garage: open decks between slabs ----
    vec2 g = vec2(u / 8.0, v / 3.0);
    vec2 f = fract(g);
    vec2 aa = fwidth(g) + 0.02;
    float open = box1(f.y, 0.32, 0.86, aa.y) * box1(f.x, 0.07, 0.93, aa.x) * step(0.5, v);
    diffuseColor.rgb = mix(base, vec3(0.16, 0.17, 0.18), open);
  }

  // Grime toward the sidewalk keeps walls grounded.
  if ((kind > 0.5 && kind < 4.5) || (kind > 7.5 && kind < 10.5)) diffuseColor.rgb *= mix(0.84, 1.0, smoothstep(0.0, 5.0, v));
  // Night: some windows (and the shopfronts) are lit. Most are warm sodium, a few offices burn
  // cool white, so a night skyline reads as lit rooms instead of one orange texture.
  // Kit shopfronts (kind 12) glow warm: bars and cafes, not offices.
  vec3 lampTint = kind > 11.5 && kind < 12.5 ? vec3(1.0, 0.76, 0.45) : mix(vec3(1.0, 0.74, 0.4), vec3(0.72, 0.86, 1.0), step(0.82, h21(vec2(seed, 7.3))));
  totalEmissiveRadiance += lampTint * glow * night * WINDOW_GLOW;
  totalEmissiveRadiance += base * neon * mix(0.35, 1.6, night);
  totalEmissiveRadiance += diffuseColor.rgb * lit;
  totalEmissiveRadiance += diffuseColor.rgb * selfLit * mix(0.25, 1.0, night);
  totalEmissiveRadiance += diffuseColor.rgb * wash * night;
`;

/**
 * Golden hour: glass facing the low sun throws it back (after the lights, where the sun's direction
 * and its shadow are known). Each pane sits a hair off true, so a wall catches the sun in patches as
 * you pass, warm gold from blocks away; glass in shadow stays dark.
 */
const SUN_GLINT_GLSL = /* glsl */ `
  #if NUM_DIR_LIGHTS > 0
  if (golden > 0.0 && sheen > 0.0) {
    vec3 mirror = reflect(-geometryViewDir, geometryNormal);
    float tilt = (h21(floor(vFacade.xy * vec2(0.35, 0.27)) + vFacade.z) - 0.5) * 0.08;
    float catchSun = smoothstep(0.9, 0.985, dot(mirror, directLight.direction) + tilt);
    totalEmissiveRadiance += directLight.color * sheen * catchSun * golden * SUN_GLINT;
  }
  #endif
`;

const FACADE_HELPERS = /* glsl */ `
  varying vec4 vFacade;
  uniform float night, golden;
  const float SUN_GLINT = 0.55;
  uniform sampler2D glyphAtlas;
  uniform vec2 glyphTexel;
  uniform sampler2D artAtlas;
  uniform vec2 artTexel;
  const float WINDOW_GLOW = 0.75;
  // Sign faces and their lettering after dark, as if in their own lamps' light.
  const float SIGN_WASH = 0.45;
  // The fields' reach either side of an outline, texels (SDF_SPREAD in scripts/lib/glyphatlas.ts).
  const float SDF_SPREAD = 3.0;
  float h21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  // Anti-aliased 1D box: 1 inside [a, b].
  float box1(float x, float a, float b, float w) { return smoothstep(a - w, a + w, x) * (1.0 - smoothstep(b - w, b + w, x)); }
  // A recorded wall's material (facades.ts MATERIAL_CODE): brick, terracotta, stucco, concrete, panel, wood
  // siding, glass. Joints fade into the paint once they fall under a pixel.
  vec3 recordedWall(vec3 base, float u, float v, float material, float floorH, float bay) {
    if (material < 0.5) {
      // Running-bond brick: 21.5 x 7.5 cm courses, pale mortar.
      float course = v / 0.075;
      float row = floor(course);
      float bu = u / 0.215 + 0.5 * mod(row, 2.0);
      vec2 w = vec2(fwidth(bu), fwidth(course));
      float joint = max(1.0 - box1(fract(course), 0.14, 1.0, w.y), 1.0 - box1(fract(bu), 0.05, 1.0, w.x));
      vec3 brick = base * mix(0.86, 1.1, h21(vec2(floor(bu), row)));
      return mix(base, mix(brick, mix(base, vec3(0.8, 0.78, 0.74), 0.5), joint), 1.0 - smoothstep(0.1, 0.4, max(w.x, w.y)));
    }
    if (material < 1.5) {
      // Glazed terracotta blocks, 60 x 45 cm, with fine pale joints and a little sheen.
      vec2 t = vec2(u / 0.6, v / 0.45);
      vec2 w = fwidth(t);
      float joint = max(1.0 - box1(fract(t.y), 0.04, 1.0, w.y), 1.0 - box1(fract(t.x + 0.5 * mod(floor(t.y), 2.0)), 0.03, 1.0, w.x));
      vec3 block = base * mix(0.95, 1.06, h21(floor(t)));
      return mix(base, mix(block, base * 1.12, joint), 1.0 - smoothstep(0.1, 0.4, max(w.x, w.y)));
    }
    if (material < 2.5) {
      // Stucco: a soft, blotchy trowel finish.
      vec2 t = vec2(u, v) * 1.3;
      float n = h21(floor(t)) * 0.5 + h21(floor(t * 2.7)) * 0.5;
      return base * mix(1.0, mix(0.95, 1.04, n), 1.0 - smoothstep(0.3, 0.9, max(fwidth(t.x), fwidth(t.y))));
    }
    if (material < 3.5) {
      // Board-formed or precast concrete: lifts every 1.2 m and faint tie holes.
      vec2 t = vec2(u / 2.4, v / 1.2);
      vec2 w = fwidth(t);
      float joint = 1.0 - box1(fract(t.y), 0.02, 1.0, w.y);
      float ties = box1(fract(t.x * 4.0), 0.47, 0.53, w.x * 4.0) * box1(fract(t.y * 2.0), 0.45, 0.55, w.y * 2.0);
      vec3 c = base * mix(0.95, 1.04, h21(floor(t)));
      return mix(base, mix(c, base * 0.82, max(joint, ties * 0.6)), 1.0 - smoothstep(0.1, 0.4, max(w.x, w.y)));
    }
    if (material < 4.5) {
      // Metal or fibre-cement panels: a grid of dark reveals, two panels a floor.
      vec2 t = vec2(u / (bay * 0.5), v / (floorH * 0.5));
      vec2 w = fwidth(t);
      float joint = max(1.0 - box1(fract(t.y), 0.02, 0.98, w.y), 1.0 - box1(fract(t.x), 0.015, 0.985, w.x));
      vec3 c = base * mix(0.96, 1.05, h21(floor(t)));
      return mix(base, mix(c, base * 0.55, joint), 1.0 - smoothstep(0.1, 0.4, max(w.x, w.y)));
    }
    if (material < 5.5) {
      // Lap siding, 18 cm boards.
      float lap = fract(v / 0.18);
      return mix(base, mix(base * 1.05, base * 0.88, lap), 1.0 - smoothstep(0.05, 0.2, fwidth(v)));
    }
    // Glass wall: the colour leans to the sky upward.
    return mix(base, vec3(0.5, 0.62, 0.72), clamp(v / 30.0, 0.0, 0.4));
  }
  // A floor cell's window mask (f in the bay x floor grid): punched, paired, triple, ribbon, curtain;
  // grown by e (bay and floor units) for the frame round it.
  float recordedWindows(vec2 f, vec2 aa, float wkind, float gw, float y0, float y1, vec2 e) {
    float rows = box1(f.y, y0 - e.y, y1 + e.y, aa.y);
    float x0 = 0.5 - gw * 0.5 - e.x;
    float x1 = 0.5 + gw * 0.5 + e.x;
    if (wkind < 0.5) return box1(f.x, x0, x1, aa.x) * rows;
    if (wkind < 1.5) {
      float gap = 0.05 - e.x;
      return (box1(f.x, x0, 0.5 - gap, aa.x) + box1(f.x, 0.5 + gap, x1, aa.x)) * rows;
    }
    if (wkind < 2.5) {
      float third = (x1 - x0) / 3.0;
      float gap = 0.025 - e.x;
      return (box1(f.x, x0, x0 + third - gap, aa.x) + box1(f.x, x0 + third + gap, x1 - third - gap, aa.x) + box1(f.x, x1 - third + gap, x1, aa.x)) * rows;
    }
    // Ribbon and curtain: glass across the whole bay, broken by mullions at the bay edges and its middle.
    float mullW = 0.035 - e.x;
    float mull = 1.0 - box1(fract(f.x * 2.0), mullW * 2.0, 1.0 - mullW * 2.0, aa.x * 2.0);
    return (1.0 - mull) * rows;
  }
`;

/**
 * The building material. `art` is a stream tile's own traced-sign page; tiles without one share
 * a material whose page is blank. Every instance compiles to the same program.
 */
export function buildingMaterial(gradient: THREE.Texture, art: ArtUniforms = NO_ART) {
  // Double-sided so parapets, awnings and rooftop units read from every angle.
  const material = new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: gradient, side: THREE.DoubleSide });
  // Lettering and traced art are cut out by their fields; with MSAA their edges stay smooth.
  material.alphaToCoverage = true;
  material.onBeforeCompile = (shader) => {
    shader.uniforms.night = NIGHT;
    shader.uniforms.golden = GOLDEN;
    shader.uniforms.glyphAtlas = GLYPH_ATLAS;
    shader.uniforms.glyphTexel = GLYPH_TEXEL;
    shader.uniforms.artAtlas = art.atlas;
    shader.uniforms.artTexel = art.texel;
    shader.vertexShader = `attribute vec4 aFacade;\nvarying vec4 vFacade;\n${shader.vertexShader}`.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
       vFacade = vec4(aFacade.x * 0.1, aFacade.y * 0.1 - 100.0, aFacade.z / 1000.0, aFacade.w);`,
    );
    shader.fragmentShader = `${FACADE_HELPERS}\n${shader.fragmentShader}`
      .replace('#include <color_fragment>', `#include <color_fragment>\n${FACADE_GLSL}`)
      .replace('#include <lights_fragment_begin>', `#include <lights_fragment_begin>\n${SUN_GLINT_GLSL}`);
  };
  // Cache key changes whenever FACADE_GLSL does; the shader is patched in, so three.js can't tell.
  material.customProgramCacheKey = () => 'seataxi-facade-v12';
  return material;
}

/**
 * The building meshes' shadow pass: three's depth material, except that lettering and traced-art
 * quads (Facade.Lettering without the board-face flag) cast nothing. Their fields cut the letters
 * out only in the colour pass, so the stock depth material would cast each quad as a full
 * rectangle onto its board, wall or glass a few centimetres behind. The quads collapse to a point
 * in the vertex shader, which keeps the pass free of discard.
 */
export const BUILDING_DEPTH = new THREE.MeshDepthMaterial();
BUILDING_DEPTH.onBeforeCompile = (shader) => {
  shader.vertexShader = `attribute vec4 aFacade;\n${shader.vertexShader}`.replace(
    '#include <begin_vertex>',
    `#include <begin_vertex>
     float facadeFlags = floor(aFacade.w / 16.0 + 0.01);
     if (abs(mod(aFacade.w, 16.0) - 13.0) < 0.5 && mod(floor(facadeFlags / 4.0), 2.0) < 0.5) transformed = vec3(0.0);`,
  );
};
BUILDING_DEPTH.customProgramCacheKey = () => 'seataxi-facade-depth-v1';

/**
 * Shadow-pass depth materials for instanced casters, one per instancing variant. three's stock
 * depth material is a single material shared by every caster, so the shadow pass looks its
 * program up again each time it moves between plain, instanced and instance-coloured casters
 * (several times a frame). Each variant keeps its program here; the GLSL is the stock one.
 * Alpha-tested or displaced materials need three's own per-material copies and must not use these.
 */
const INSTANCED_DEPTH = new THREE.MeshDepthMaterial();
const COLOURED_INSTANCED_DEPTH = new THREE.MeshDepthMaterial();

/** The depth material for an instanced shadow caster; pick it once `mesh.instanceColor` is final. */
export function instancedDepth(mesh: THREE.InstancedMesh): THREE.MeshDepthMaterial {
  return mesh.instanceColor ? COLOURED_INSTANCED_DEPTH : INSTANCED_DEPTH;
}

/**
 * Ground shader: draws roadway, gutters, curbs and sidewalks from the street field
 * (two signed distance fields plus the nearest street's direction), so curb lines are crisp at
 * any distance and corners wrap around junctions without any per-street geometry.
 */
const STREET_HELPERS = /* glsl */ `
  uniform sampler2D tStreet;
  uniform sampler2D tKind;
  uniform vec4 streetGrid; // x0, z0, cell, unused
  uniform vec2 streetSize; // cols, rows
  uniform float wet;       // 0..1 pavement wetness
  uniform vec3 wetSky;     // colour the wet ground mirrors
  uniform float night;     // 0..1: the sheen fades as daylight goes
  varying vec3 vWorld;
  float sh(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float sn(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(sh(i), sh(i + vec2(1, 0)), u.x), mix(sh(i + vec2(0, 1)), sh(i + vec2(1, 1)), u.x), u.y);
  }
  vec3 lin(vec3 c) { return pow(c, vec3(2.2)); }
  // 1 on a line of the given width where x crosses a multiple of 'period' (anti-aliased).
  float gridLine(float x, float period, float width) {
    float f = fract(x / period);
    float d = min(f, 1.0 - f) * period;
    float w = fwidth(x) * 0.75;
    return 1.0 - smoothstep(width, width + w, d);
  }
`;

const STREET_GLSL = /* glsl */ `
  {
    vec2 suv = ((vWorld.xz - streetGrid.xy) / streetGrid.z + 0.5) / streetSize;
    vec4 sf = texture2D(tStreet, suv);
    float dRoad = (sf.r * 255.0 - 128.0) * 0.05;
    float dWalk = (sf.g * 255.0 - 128.0) * 0.05;
    vec2 c2 = sf.ba * 2.0 - 1.0;
    float th = 0.5 * atan(c2.y, c2.x);
    vec2 along = vec2(cos(th), sin(th));
    vec2 across = vec2(-along.y, along.x);
    // One-hot surface weights (asphalt, pavers, concrete, alley), sharpened into a clean seam.
    vec4 kw = smoothstep(0.3, 0.7, texture2D(tKind, suv));
    kw /= max(kw.r + kw.g + kw.b + kw.a, 1e-3);
    float a = dot(vWorld.xz, along);
    float b = dot(vWorld.xz, across);
    float wR = fwidth(dRoad) * 0.75 + 0.005;
    float wW = fwidth(dWalk) * 0.75 + 0.005;
    float detail = 1.0 - smoothstep(0.08, 0.3, fwidth(a));

    // ---- sidewalk: concrete panels, a light curb, a shadow line where it meets the road ----
    vec3 walk = lin(vec3(0.80, 0.785, 0.745)) * (0.96 + 0.06 * sn(vWorld.xz * 1.7));
    float joints = max(gridLine(a, 1.5, 0.025), gridLine(dRoad, 1.6, 0.025) * step(0.5, dRoad));
    walk = mix(walk, walk * 0.8, joints * detail);
    float curbTop = smoothstep(-wR, wR, dRoad) * (1.0 - smoothstep(0.32 - wR, 0.32 + wR, dRoad));
    walk = mix(walk, lin(vec3(0.88, 0.87, 0.83)), curbTop);
    walk = mix(walk, walk * 0.75, 1.0 - smoothstep(0.0, 0.05 + wW, abs(dWalk))); // back edge
    float inWalk = 1.0 - smoothstep(-wW, wW, dWalk);

    // ---- roadway ----
    vec3 road = lin(vec3(0.34, 0.355, 0.37));
    road *= 0.93 + 0.1 * sn(vWorld.xz * 2.3) * detail;
    road *= 0.9 + 0.16 * smoothstep(0.3, 0.8, sn(vWorld.xz * 0.09));
    // Patched trenches: long rectangles of fresher, darker asphalt.
    vec2 cellP = floor(vec2(a / 11.0, b / 3.2));
    vec2 inCell = fract(vec2(a / 11.0, b / 3.2));
    float patchMask = step(0.88, sh(cellP)) * step(0.15, inCell.x) * step(inCell.x, 0.85) * step(0.2, inCell.y) * step(inCell.y, 0.8);
    road = mix(road, road * 0.9, patchMask * detail);
    // Tar snakes: sealed cracks, squiggly dark lines in patches of older pavement.
    float crackLine = 1.0 - smoothstep(0.0, 0.015 + fwidth(vWorld.x) * 0.02, abs(sn(vWorld.xz * 0.33) - 0.5));
    road *= 1.0 - 0.35 * crackLine * smoothstep(0.55, 0.7, sn(vWorld.xz * 0.045 + 7.0)) * detail;
    // Darker oily band in the middle of each lane where cars drip.
    road *= 1.0 - 0.06 * (1.0 - smoothstep(0.0, 0.9, abs(fract((dRoad + 0.4) / 3.3) - 0.5) * 3.3)) * step(dRoad, -1.0);
    // Pavers (Pike Place, pedestrian streets): running-bond brick.
    vec2 brick = vec2(a / 0.24, b / 0.12);
    brick.x += 0.5 * mod(floor(brick.y), 2.0);
    vec2 bf = fract(brick);
    float mortar = smoothstep(0.03, 0.09, min(bf.x, 1.0 - bf.x)) * smoothstep(0.05, 0.14, min(bf.y, 1.0 - bf.y));
    vec3 pavers = mix(lin(vec3(0.5, 0.45, 0.4)), lin(vec3(0.56, 0.37, 0.30)) * (0.88 + 0.18 * sh(floor(brick))), mix(0.8, mortar, detail));
    // Concrete pavement (freeways, many Seattle streets): lane-wide panels with sawn joints.
    vec3 concretePave = lin(vec3(0.6, 0.6, 0.58)) * (0.94 + 0.08 * sn(vWorld.xz * 1.3)) * (0.94 + 0.1 * sh(floor(vec2(a / 4.5, dRoad / 3.3))));
    concretePave = mix(concretePave, concretePave * 0.72, max(gridLine(a, 4.5, 0.025), gridLine(dRoad, 3.3, 0.025)) * detail);
    // Alleys: lighter, more patched asphalt.
    vec3 alley = mix(road, lin(vec3(0.46, 0.46, 0.45)), 0.4 + 0.3 * sn(vWorld.xz * 0.4));
    road = road * kw.r + pavers * kw.g + concretePave * kw.b + alley * kw.a;
    // Concrete gutter pan along the curb, and the curb's own shadow line.
    // Asphalt streets and alleys only: pavers and freeway concrete run to the edge.
    float gutterOn = kw.r + kw.a;
    float gutter = smoothstep(-0.5 - wR, -0.5 + wR, dRoad) * gutterOn;
    road = mix(road, lin(vec3(0.6, 0.59, 0.56)), gutter * 0.9);
    road = mix(road, road * 0.55, (1.0 - smoothstep(0.0, 0.07 + wR, -dRoad)) * step(dRoad, 0.0));
    // Utility covers: one round lid in some lane cells.
    vec2 mc = vec2(a / 19.0, b / 4.0);
    vec2 mid = floor(mc);
    vec2 mpos = (mid + vec2(0.3 + 0.4 * sh(mid + 3.1), 0.5)) * vec2(19.0, 4.0);
    float md = length(vec2(a, b) - mpos);
    float lid = step(0.82, sh(mid)) * (1.0 - smoothstep(0.42, 0.42 + fwidth(a), md)) * step(dRoad, -1.2);
    road = mix(road, mix(road * 0.6, road * 0.85, smoothstep(0.3, 0.36, md)), lid * detail);
    float inRoad = 1.0 - smoothstep(-wR, wR, dRoad);

    // Ground: downtown sidewalks run to the building line, so pave the strip behind the walk too.
    // The terrain shader reads the 2 m vertex class, whose colour stair-steps along the triangle
    // grid, so it re-derives the class from the green cast and re-thresholds it with low-frequency
    // noise: organic park and lawn edges instead of a 2 m staircase.
    vec3 g = diffuseColor.rgb;
    vec3 urbanC = lin(vec3(0.561, 0.545, 0.510));
    vec3 lawnC = lin(vec3(0.500, 0.620, 0.335));
    vec3 parkC = lin(vec3(0.416, 0.604, 0.345));
    // Greenness of the vertex colour (linear working space, as three uploads vertex colours):
    // urban pavement ≈ -0.06, a residential lawn ≈ 0.09 and a park ≈ 0.16 with GROUND_COLORS.
    float greenness = g.g - g.r * 1.15;
    float edgeNoise = sn(vWorld.xz * 0.42) - 0.5;
    float greenW = smoothstep(0.005, 0.035, greenness + edgeNoise * 0.06);
    float parkW = smoothstep(0.114, 0.142, greenness + edgeNoise * 0.04);
    // Yards: mown lawn with darker garden beds and hedges where the low-frequency noise peaks.
    float mow = sn(vWorld.xz * 0.9) * 0.55 + sn(vWorld.xz * 2.8 + 3.7) * 0.45;
    vec3 lawn = lawnC * (0.93 + 0.14 * mow);
    float bed = smoothstep(0.62, 0.8, sn(vWorld.xz * 0.34 + 9.1));
    lawn = mix(lawn, lawn * vec3(0.66, 0.72, 0.56), bed);
    // Distant grass averages to one tone; the mottle and beds only exist up close.
    lawn = mix(lawnC, lawn, 1.0 - smoothstep(0.06, 0.3, fwidth(vWorld.x)));
    vec3 grass = mix(lawn, parkC * (0.96 + 0.08 * mow), parkW);
    if (vWorld.y > 1.2) g = mix(urbanC, grass, greenW);
    // The pavement band behind the walk only exists on true urban ground: a lawn keeps its edge.
    float urban = 1.0 - smoothstep(0.12, 0.45, greenW);
    vec3 plaza = lin(vec3(0.72, 0.705, 0.67)) * (0.95 + 0.06 * sn(vWorld.xz * 0.9));
    plaza = mix(plaza, plaza * 0.85, max(gridLine(a, 3.0, 0.03), gridLine(dWalk, 3.0, 0.03)) * detail);
    float frontage = urban * (1.0 - smoothstep(6.0, 7.5, dWalk));
    g = mix(g, plaza, frontage);

    diffuseColor.rgb = mix(mix(g, walk, inWalk), road, inRoad);

    // ---- rain: soaked asphalt, a grazing-angle sky sheen, gutter puddles ----
    // Asphalt and alleys darken most; concrete pavement and pavers in between; sidewalks and
    // plazas least, since they are porous and stay pale. Only paved surfaces react, never grass.
    float wetRoad = inRoad * (kw.r + kw.a * 0.9 + kw.b * 0.5 + kw.g * 0.4);
    float wetWalk = inWalk * 0.45 + frontage * 0.5;
    float wetAmt = clamp(wet * (wetRoad + wetWalk), 0.0, 1.0);
    // Puddles: low-frequency patches stretched along the street, pooling in the gutter pan.
    // Contrast fades with distance (detail) so the noise cannot alias into sparkle.
    if (wetAmt > 0.001) {
      vec3 WET_V = normalize(cameraPosition - vWorld);
      // Fake reflection: no env map or extra pass, just more sky light the more grazing the view.
      float fres = 1.0 - clamp(dot(normalize(vNormal), WET_V), 0.0, 1.0);
      fres *= fres;
      fres *= fres;
      float day = mix(1.0, 0.5, night);
      diffuseColor.rgb *= 1.0 - wetAmt * 0.42;
      diffuseColor.rgb += wetSky * day * fres * wetAmt * 0.7;
      // Puddles only form on the roadway, so sidewalks and plazas skip the noise.
      if (wetRoad > 0.01) {
        float pool = sn(vec2(a * 0.37, b * 0.9)) * 0.62 + sn(vec2(a * 0.12 + 5.3, b * 0.26 - 2.7)) * 0.38;
        pool += 0.22 * (1.0 - smoothstep(0.0, 1.4, -dRoad));
        float puddle = smoothstep(0.58, 0.76, pool) * wetRoad * smoothstep(0.15, 0.6, wet) * mix(0.4, 1.0, detail);
        // Standing water mirrors the sky; steep views keep the asphalt showing through the water.
        vec3 mirror = wetSky * day * (0.22 + 0.78 * fres) * 0.9;
        diffuseColor.rgb = mix(diffuseColor.rgb, mirror, puddle * 0.75);
      }
    }
  }
`;

export interface StreetTextures {
  field: THREE.DataTexture;
  kind: THREE.DataTexture;
  grid: THREE.Vector4;
  size: THREE.Vector2;
}

export function terrainMaterial(gradient: THREE.Texture, street: StreetTextures) {
  const material = new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: gradient });
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, {
      tStreet: { value: street.field },
      tKind: { value: street.kind },
      streetGrid: { value: street.grid },
      streetSize: { value: street.size },
      wet: WET,
      wetSky: WET_SKY,
      night: NIGHT,
    });
    shader.vertexShader = `varying vec3 vWorld;\n${shader.vertexShader}`.replace(
      '#include <project_vertex>',
      `#include <project_vertex>\n vWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;`,
    );
    shader.fragmentShader = `${STREET_HELPERS}\n${shader.fragmentShader}`.replace('#include <color_fragment>', `#include <color_fragment>\n${STREET_GLSL}`);
  };
  material.customProgramCacheKey = () => 'seataxi-street-v5';
  return material;
}
