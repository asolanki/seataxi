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
 * Facade shader. Per-vertex aFacade = (u, v, seed, w) where u/v are meters along the wall
 * and above street level, and w packs the facade kind (low 3 bits) and the wall height.
 * Kinds mirror `Facade` in scripts/lib/city.ts.
 */
const FACADE_GLSL = /* glsl */ `
  float kind = mod(vFacade.w, 8.0);
  float wallH = floor(vFacade.w / 8.0 + 0.01); // wall top, meters above street
  float u = vFacade.x;
  float v = vFacade.y;
  float seed = vFacade.z;
  vec3 base = diffuseColor.rgb;
  vec3 skyGlass = vec3(0.50, 0.62, 0.72);
  vec3 darkGlass = vec3(0.13, 0.17, 0.21);
  float vTop = wallH;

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

    float upper = step(gf, v) * step(v, vTop - (curtain ? 0.0 : 1.0));
    vec3 col = base;
    if (curtain) {
      // Tower glass carries a slow sky gradient so towers read as glass from far away.
      vec3 tower = mix(vec3(0.22, 0.32, 0.42), skyGlass, smoothstep(0.0, wallH, v) * 0.75 + 0.15 * h21(vec2(floor(u / 9.0), seed)));
      float mullion = box1(f.x, 0.05, 0.95, aa.x);
      float spandrel = box1(f.y, 0.24, 1.0, aa.y);
      float glassMask = mullion * spandrel;
      vec3 detailed = mix(base * 1.08, mix(tower, glass, 0.35), glassMask);
      col = mix(mix(base, tower, 0.82), detailed, detail);
      col = mix(base, col, upper);
    } else {
      float win = box1(f.x, 0.27, 0.73, aa.x) * box1(f.y, 0.24, 0.88, aa.y);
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

    // Ground floor: shop glass with mullions and a kick plate.
    float gfx = fract(u / (curtain ? 3.0 : 2.6));
    float shop = box1(v, 0.55, gf - 0.75, fwidth(v) + 0.02) * box1(gfx, 0.06, 0.94, fwidth(u / 2.6) + 0.02);
    float shopsOn = kind > 2.5 ? 1.0 : (curtain ? 0.9 : 0.55);
    col = mix(col, mix(darkGlass, vec3(0.32, 0.36, 0.38), 0.35), shop * shopsOn);

    diffuseColor.rgb = col;
  } else if (kind > 3.5 && kind < 4.5) {
    // ---- parapet: plain, with a light coping on top ----
    diffuseColor.rgb = mix(base, base * 1.25, smoothstep(wallH - 0.2, wallH - 0.15, v));
  } else if (kind > 5.5) {
    // ---- parking garage: open decks between slabs ----
    vec2 g = vec2(u / 8.0, v / 3.0);
    vec2 f = fract(g);
    vec2 aa = fwidth(g) + 0.02;
    float open = box1(f.y, 0.32, 0.86, aa.y) * box1(f.x, 0.07, 0.93, aa.x) * step(0.5, v);
    diffuseColor.rgb = mix(base, vec3(0.16, 0.17, 0.18), open);
  }

  // Grime toward the sidewalk keeps walls grounded.
  if (kind > 0.5 && kind < 4.5) diffuseColor.rgb *= mix(0.84, 1.0, smoothstep(0.0, 5.0, v));
`;

const FACADE_HELPERS = /* glsl */ `
  varying vec4 vFacade;
  float h21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  // Anti-aliased 1D box: 1 inside [a, b].
  float box1(float x, float a, float b, float w) { return smoothstep(a - w, a + w, x) * (1.0 - smoothstep(b - w, b + w, x)); }
`;

export function buildingMaterial(gradient: THREE.Texture) {
  // Double-sided so parapets, awnings and rooftop units read from every angle.
  const material = new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: gradient, side: THREE.DoubleSide });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = `attribute vec4 aFacade;\nvarying vec4 vFacade;\n${shader.vertexShader}`.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
       vFacade = vec4(aFacade.x * 0.1, aFacade.y * 0.1 - 100.0, aFacade.z / 1000.0, aFacade.w);`,
    );
    shader.fragmentShader = `${FACADE_HELPERS}\n${shader.fragmentShader}`.replace('#include <color_fragment>', `#include <color_fragment>\n${FACADE_GLSL}`);
  };
  material.customProgramCacheKey = () => 'seataxi-facade-v3';
  return material;
}
