import * as THREE from 'three';

/** Three-step toon ramp shared by every lit surface. */
export function toonGradient(): THREE.DataTexture {
  const tones = new Uint8Array([90, 180, 255]);
  const tex = new THREE.DataTexture(tones, tones.length, 1, THREE.RedFormat);
  tex.minFilter = tex.magFilter = THREE.NearestFilter;
  tex.needsUpdate = true;
  return tex;
}

export function flatMaterial(gradient: THREE.Texture, opts: THREE.MeshToonMaterialParameters = {}) {
  return new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: gradient, ...opts });
}

/**
 * Facade shader: window grids and storefronts drawn from per-vertex (u, v, seed).
 * Runs on MeshToonMaterial so buildings keep the same lighting ramp as everything else.
 */
const WINDOW_GLSL = /* glsl */ `
  // Facade: u/v are meters along and above the wall; kind 1 = wall, 0 = roof.
  float wall = step(0.5, vFacade.w);
  float seed = vFacade.z;
  float winWidth = mix(2.1, 3.3, fract(seed * 7.13));
  float floorH = mix(3.3, 3.9, fract(seed * 3.71));
  float groundFloor = 4.3;

  vec2 grid = vec2(vFacade.x / winWidth, (vFacade.y - groundFloor) / floorH);
  vec2 f = fract(grid);
  vec2 aa = fwidth(grid) * 1.1 + 0.02;
  float mx = smoothstep(0.14 - aa.x, 0.14 + aa.x, f.x) * smoothstep(0.14 - aa.x, 0.14 + aa.x, 1.0 - f.x);
  float my = smoothstep(0.20 - aa.y, 0.20 + aa.y, f.y) * smoothstep(0.08 - aa.y, 0.08 + aa.y, 1.0 - f.y);
  // Fade the grid out once panes shrink below a pixel, so distant walls stay calm instead of moiré.
  float detail = 1.0 - smoothstep(0.25, 0.85, max(aa.x, aa.y));
  float windows = mx * my * step(groundFloor, vFacade.y) * wall * detail;

  // Glass picks up the sky: lighter toward the top of each pane.
  vec3 glass = mix(vec3(0.16, 0.22, 0.27), vec3(0.42, 0.55, 0.63), clamp(f.y, 0.0, 1.0));
  diffuseColor.rgb = mix(diffuseColor.rgb, glass, windows * 0.9);

  // Storefront band at street level.
  float storefront = wall * step(0.9, vFacade.y) * step(vFacade.y, groundFloor - 0.7);
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.14, 0.17, 0.2), storefront * 0.72);

  // Grime and a slightly darker base so walls read as grounded.
  float base = smoothstep(0.0, 6.0, vFacade.y);
  diffuseColor.rgb *= mix(0.86, 1.0, base);
`;

export function buildingMaterial(gradient: THREE.Texture) {
  const material = new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: gradient });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = `attribute vec4 aFacade;\nvarying vec4 vFacade;\n${shader.vertexShader}`.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
       vFacade = vec4(aFacade.x * 0.1, aFacade.y * 0.1, aFacade.z / 1000.0, aFacade.w);`,
    );
    shader.fragmentShader = `varying vec4 vFacade;\n${shader.fragmentShader}`.replace('#include <color_fragment>', `#include <color_fragment>\n${WINDOW_GLSL}`);
  };
  material.customProgramCacheKey = () => 'seataxi-buildings';
  return material;
}

/** Vertical gradient sky dome; fog blends the horizon into it. */
export function skyDome(top: string, horizon: string) {
  const material = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: { top: { value: new THREE.Color(top) }, horizon: { value: new THREE.Color(horizon) } },
    vertexShader: /* glsl */ `
      varying float vHeight;
      void main() {
        vHeight = normalize(position).y;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 top;
      uniform vec3 horizon;
      varying float vHeight;
      void main() {
        gl_FragColor = vec4(mix(horizon, top, smoothstep(-0.03, 0.62, vHeight)), 1.0);
      }`,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(3000, 24, 12), material);
  mesh.frustumCulled = false;
  return mesh;
}
