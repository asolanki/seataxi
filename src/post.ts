import * as THREE from 'three';

/**
 * Final image: ink outlines from depth (silhouettes and creases), a gentle color grade,
 * and a vignette. The scene renders once into a multisampled target with a depth texture;
 * one full-screen pass composites everything.
 */
export class PostFX {
  private readonly target: THREE.WebGLRenderTarget;
  private readonly quad: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private readonly screen = new THREE.Scene();
  private readonly ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  constructor(private readonly renderer: THREE.WebGLRenderer) {
    const size = renderer.getDrawingBufferSize(new THREE.Vector2());
    // 8-bit sRGB storage: half the bandwidth of half-float through MSAA, resolve and the
    // composite, with no banding (sRGB spends its precision on the darks). Highlights clip at 1,
    // which the grade below would flatten anyway.
    this.target = new THREE.WebGLRenderTarget(size.x, size.y, {
      type: THREE.UnsignedByteType,
      colorSpace: THREE.SRGBColorSpace,
      samples: 4,
      depthTexture: new THREE.DepthTexture(size.x, size.y),
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    this.quad = new THREE.Mesh(
      geo,
      new THREE.ShaderMaterial({
        depthTest: false,
        depthWrite: false,
        uniforms: {
          tColor: { value: this.target.texture },
          tDepth: { value: this.target.depthTexture },
          texel: { value: new THREE.Vector2(1 / size.x, 1 / size.y) },
          near: { value: 0.1 },
          far: { value: 4000 },
          projInv: { value: new THREE.Matrix4() },
          ink: { value: new THREE.Color('#1c2430') },
        },
        vertexShader: /* glsl */ `
          varying vec2 vUv;
          void main() {
            vUv = position.xy * 0.5 + 0.5;
            gl_Position = vec4(position.xy, 0.0, 1.0);
          }`,
        fragmentShader: /* glsl */ `
          uniform sampler2D tColor, tDepth;
          uniform vec2 texel;
          uniform float near, far;
          uniform mat4 projInv;
          uniform vec3 ink;
          varying vec2 vUv;

          float lin(float d) {
            float z = d * 2.0 - 1.0;
            return (2.0 * near * far) / (far + near - z * (far - near));
          }
          vec3 viewPos(vec2 uv, float d) {
            vec4 v = projInv * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
            return v.xyz / v.w;
          }

          void main() {
            vec3 col = texture2D(tColor, vUv).rgb;
            float dC = texture2D(tDepth, vUv).r;
            float edge = 0.0;
            if (dC < 1.0) {
              float dL = texture2D(tDepth, vUv - vec2(texel.x, 0.0)).r;
              float dR = texture2D(tDepth, vUv + vec2(texel.x, 0.0)).r;
              float dD = texture2D(tDepth, vUv - vec2(0.0, texel.y)).r;
              float dU = texture2D(tDepth, vUv + vec2(0.0, texel.y)).r;
              float lc = lin(dC);
              // Depth discontinuities: second difference ignores smooth slopes.
              float lap = (abs(lin(dL) + lin(dR) - 2.0 * lc) + abs(lin(dD) + lin(dU) - 2.0 * lc)) / lc;
              float silhouette = smoothstep(0.012, 0.035, lap);
              // Creases: normals reconstructed on each side of the pixel disagree.
              vec3 pC = viewPos(vUv, dC);
              vec3 nA = normalize(cross(viewPos(vUv + vec2(texel.x, 0.0), dR) - pC, viewPos(vUv + vec2(0.0, texel.y), dU) - pC));
              vec3 nB = normalize(cross(pC - viewPos(vUv - vec2(texel.x, 0.0), dL), pC - viewPos(vUv - vec2(0.0, texel.y), dD)));
              float crease = smoothstep(0.12, 0.3, 1.0 - dot(nA, nB)) * (1.0 - smoothstep(60.0, 180.0, lc));
              edge = max(silhouette, crease) * (1.0 - smoothstep(350.0, 1300.0, lc));
            }

            // Grade in gamma space: soft S-curve, a touch of saturation, warm highs / cool lows.
            vec3 g = pow(max(col, 0.0), vec3(1.0 / 2.2));
            g = mix(g, g * g * (3.0 - 2.0 * g), 0.22);
            float l = dot(g, vec3(0.299, 0.587, 0.114));
            g = mix(vec3(l), g, 1.12);
            g *= mix(vec3(0.95, 0.98, 1.04), vec3(1.03, 1.0, 0.95), smoothstep(0.25, 0.85, l));
            float vig = smoothstep(1.0, 0.35, length((vUv - 0.5) * vec2(1.1, 1.0)));
            g *= mix(0.84, 1.0, vig);
            col = pow(max(g, 0.0), vec3(2.2));

            col = mix(col, col * ink * 2.2, edge * 0.85);
            gl_FragColor = vec4(col, 1.0);
            #include <colorspace_fragment>
          }`,
      }),
    );
    this.quad.frustumCulled = false;
    this.screen.add(this.quad);
  }

  setSize(width: number, height: number) {
    const dpr = this.renderer.getPixelRatio();
    const w = Math.floor(width * dpr);
    const h = Math.floor(height * dpr);
    this.target.setSize(w, h);
    this.quad.material.uniforms.texel.value.set(1 / w, 1 / h);
  }

  render(scene: THREE.Scene, camera: THREE.PerspectiveCamera) {
    const u = this.quad.material.uniforms;
    u.near.value = camera.near;
    u.far.value = camera.far;
    u.projInv.value.copy(camera.projectionMatrixInverse);
    this.renderer.setRenderTarget(this.target);
    this.renderer.render(scene, camera);
    this.renderer.setRenderTarget(null);
    this.renderer.render(this.screen, this.ortho);
  }
}
