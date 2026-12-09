import * as THREE from 'three';
import { GOLDEN, LOOK, NIGHT, WET } from './materials';

/**
 * Final image: ink outlines from depth (silhouettes and creases), a depth-only ambient
 * occlusion pass that grounds buildings, cars and awnings on the pavement, a bloom pass that
 * makes the sun, lit windows and street lamps glow, and a per-time-of-day colour grade.
 * The scene renders once into a multisampled target with a depth texture; the extra passes run
 * at half and quarter resolution, so the whole look costs well under a millisecond at 1440p.
 */

/** World radius (m) of the contact shading: a curb, a wheel, a shop awning. */
const AO_RADIUS = 1.5;
/** Maximum darkening of a fully occluded pixel. */
const AO_STRENGTH = 0.85;
/** AO is wasted (and noisy) a long way from the camera; fade it out by here. */
const AO_FADE_NEAR = 100;
const AO_FADE_FAR = 260;
/** Half-resolution AO is blurred once before the composite. */
const AO_BLUR = 1.6;

/** Bright-pass threshold in linear light: daylight only blooms the sun and white paint. */
const BLOOM_THRESHOLD_DAY = 0.82;
const BLOOM_THRESHOLD_NIGHT = 0.3;
/** Composite strength. Night lights carry more of the image, so they bloom harder. */
const BLOOM_DAY = 0.16;
const BLOOM_NIGHT = 0.62;
/** Second bloom blur round widens the glow; the first keeps it tight around lamps. */
const BLOOM_WIDE = 2.4;

const SCREEN_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = position.xy * 0.5 + 0.5;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }`;

const DEPTH_HELPERS = /* glsl */ `
  uniform float near, far;
  uniform mat4 projInv;
  float lin(float d) {
    float z = d * 2.0 - 1.0;
    return (2.0 * near * far) / (far + near - z * (far - near));
  }
  vec3 viewPos(vec2 uv, float d) {
    vec4 v = projInv * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
    return v.xyz / v.w;
  }`;

/** Samples in the contact-shading kernel below. */
const AO_KERNEL_SIZE = 12;

/**
 * A hemisphere of 12 cosine-ish samples in tangent space. Varied lengths (0.35–1× radius)
 * give soft contact shading instead of a hard ring.
 */
const AO_KERNEL = /* glsl */ `
  const vec3 AO_KERNEL[12] = vec3[12](
    vec3(0.350, 0.000, 0.015),
    vec3(-0.589, 0.540, 0.101),
    vec3(0.047, -0.531, 0.114),
    vec3(0.582, 0.759, 0.292),
    vec3(-0.676, -0.119, 0.277),
    vec3(0.360, -0.229, 0.220),
    vec3(-0.204, 0.759, 0.506),
    vec3(-0.243, -0.468, 0.422),
    vec3(0.275, 0.100, 0.294),
    vec3(-0.491, 0.203, 0.689),
    vec3(0.125, -0.267, 0.534),
    vec3(0.030, 0.095, 0.335)
  );`;

export class PostFX {
  private readonly target: THREE.WebGLRenderTarget;
  /** Half-resolution contact occlusion, then one blur tap. */
  private readonly aoRaw: THREE.WebGLRenderTarget;
  private readonly aoBlur: THREE.WebGLRenderTarget;
  /** Quarter-resolution bloom chain: bright pass, then two separable blur rounds. */
  private readonly bloomA: THREE.WebGLRenderTarget;
  private readonly bloomB: THREE.WebGLRenderTarget;

  private readonly quad: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private readonly screen = new THREE.Scene();
  private readonly ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  private readonly finalMat: THREE.ShaderMaterial;
  private readonly aoMat: THREE.ShaderMaterial;
  private readonly aoBlurMat: THREE.ShaderMaterial;
  private readonly brightMat: THREE.ShaderMaterial;
  private readonly blurMat: THREE.ShaderMaterial;

  private width = 1;
  private height = 1;
  /** Bloom blur rounds per frame: 2 is the full glow, 1 drops the wide halo (phones). */
  private bloomRounds = 2;

  constructor(private readonly renderer: THREE.WebGLRenderer) {
    const size = renderer.getDrawingBufferSize(new THREE.Vector2());
    // 8-bit sRGB storage: half the bandwidth of half-float through MSAA, resolve and the
    // composite, with no banding (sRGB spends its precision on the darks). Highlights clip at 1,
    // which is also the bloom threshold's ceiling by day.
    this.target = new THREE.WebGLRenderTarget(size.x, size.y, {
      type: THREE.UnsignedByteType,
      colorSpace: THREE.SRGBColorSpace,
      samples: 4,
      depthTexture: new THREE.DepthTexture(size.x, size.y),
    });
    const small = (colorSpace: THREE.ColorSpace) => new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.UnsignedByteType,
      colorSpace,
      depthBuffer: false,
      stencilBuffer: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    this.aoRaw = small(THREE.NoColorSpace);
    this.aoBlur = small(THREE.NoColorSpace);
    this.bloomA = small(THREE.SRGBColorSpace);
    this.bloomB = small(THREE.SRGBColorSpace);

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));

    this.finalMat = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      uniforms: {
        tColor: { value: this.target.texture },
        tDepth: { value: this.target.depthTexture },
        tAo: { value: this.aoBlur.texture },
        tBloom: { value: this.bloomA.texture },
        texel: { value: new THREE.Vector2(1 / size.x, 1 / size.y) },
        near: { value: 0.1 },
        far: { value: 4000 },
        projInv: { value: new THREE.Matrix4() },
        ink: { value: new THREE.Color('#1c2430') },
        aoMix: { value: AO_STRENGTH },
        bloomMix: { value: BLOOM_DAY },
        night: { value: 0 },
        golden: { value: 0 },
        wet: { value: 0 },
        grade: { value: 1 },
      },
      vertexShader: SCREEN_VERT,
      fragmentShader: /* glsl */ `
        uniform sampler2D tColor, tDepth, tAo, tBloom;
        uniform vec2 texel;
        uniform vec3 ink;
        uniform float aoMix, bloomMix, night, golden, wet, grade;
        varying vec2 vUv;
        ${DEPTH_HELPERS}

        void main() {
          vec3 col = texture2D(tColor, vUv).rgb;
          // Contact shading, softened by the half-res blur and the bilinear upsample.
          col *= mix(1.0, texture2D(tAo, vUv).r, aoMix);
          // Bloom is added in linear light before the grade, so the glow keeps the light's colour.
          col += texture2D(tBloom, vUv).rgb * bloomMix;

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
          // Night cools the shadows and warms the practical lights; golden hour pushes the same
          // split further (amber light, blue shade); rain drains the colour.
          vec3 g = pow(max(col, 0.0), vec3(1.0 / 2.2));
          vec3 graded = mix(g, g * g * (3.0 - 2.0 * g), 0.22 + night * 0.08);
          float l = dot(graded, vec3(0.299, 0.587, 0.114));
          graded = mix(vec3(l), graded, 1.12 - wet * 0.25);
          graded *= mix(vec3(0.95, 0.98, 1.04), vec3(1.03, 1.0, 0.95), smoothstep(0.25, 0.85, l));
          vec3 nightTint = mix(vec3(0.90, 0.95, 1.10), vec3(1.07, 1.0, 0.90), smoothstep(0.18, 0.75, l));
          graded *= mix(vec3(1.0), nightTint, night * 0.85);
          vec3 goldTint = mix(vec3(0.93, 0.97, 1.07), vec3(1.08, 1.0, 0.87), smoothstep(0.2, 0.8, l));
          graded *= mix(vec3(1.0), goldTint, golden * 0.7);
          // Wet streets read blue-grey; lift their shadows slightly so the city stays legible.
          graded = mix(graded, graded * vec3(0.93, 0.98, 1.06) + 0.012, wet * 0.5);
          g = mix(g, graded, grade);
          float vig = smoothstep(1.0, 0.35, length((vUv - 0.5) * vec2(1.1, 1.0)));
          g *= mix(0.84 - night * 0.04, 1.0, vig);
          col = pow(max(g, 0.0), vec3(2.2));

          // Ink last, so neither bloom nor the grade can wash the outlines out.
          col = mix(col, col * ink * 2.2, edge * 0.85);
          gl_FragColor = vec4(col, 1.0);
          #include <colorspace_fragment>
        }`,
    });

    this.aoMat = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      uniforms: {
        tDepth: { value: this.target.depthTexture },
        texel: { value: new THREE.Vector2(1 / size.x, 1 / size.y) },
        near: { value: 0.1 },
        far: { value: 4000 },
        projInv: { value: new THREE.Matrix4() },
        proj: { value: new THREE.Matrix4() },
        radius: { value: AO_RADIUS },
        fadeNear: { value: AO_FADE_NEAR },
        fadeFar: { value: AO_FADE_FAR },
        aoTaps: { value: AO_KERNEL_SIZE },
      },
      vertexShader: SCREEN_VERT,
      fragmentShader: /* glsl */ `
        uniform sampler2D tDepth;
        uniform vec2 texel;
        uniform mat4 proj;
        uniform float radius, fadeNear, fadeFar;
        uniform int aoTaps;
        varying vec2 vUv;
        ${DEPTH_HELPERS}
        ${AO_KERNEL}
        float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }

        void main() {
          float dC = texture2D(tDepth, vUv).r;
          if (dC >= 1.0) { gl_FragColor = vec4(1.0); return; }
          vec3 pC = viewPos(vUv, dC);
          float z = -pC.z;
          if (z > fadeFar) { gl_FragColor = vec4(1.0); return; }

          // Surface normal from the depth buffer. One-sided up-facing surfaces (streets,
          // sidewalks) are what contact shading is for, so flat slopes must not self-occlude.
          vec3 pR = viewPos(vUv + vec2(texel.x, 0.0), texture2D(tDepth, vUv + vec2(texel.x, 0.0)).r);
          vec3 pL = viewPos(vUv - vec2(texel.x, 0.0), texture2D(tDepth, vUv - vec2(texel.x, 0.0)).r);
          vec3 pU = viewPos(vUv + vec2(0.0, texel.y), texture2D(tDepth, vUv + vec2(0.0, texel.y)).r);
          vec3 pD = viewPos(vUv - vec2(0.0, texel.y), texture2D(tDepth, vUv - vec2(0.0, texel.y)).r);
          vec3 n = cross(pR - pL, pU - pD);
          float nl = length(n);
          if (nl < 1e-9) { gl_FragColor = vec4(1.0); return; }
          n /= nl;
          if (n.z < 0.0) n = -n;

          vec3 helper = abs(n.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
          vec3 t = normalize(cross(helper, n));
          vec3 b = cross(n, t);
          // Rotate the kernel per pixel so 12 samples don't leave a visible rosette.
          float rnd = hash(gl_FragCoord.xy) * 6.2831853;
          float ca = cos(rnd), sa = sin(rnd);
          vec3 t2 = t * ca + b * sa;
          vec3 b2 = -t * sa + b * ca;

          float occ = 0.0;
          for (int i = 0; i < ${AO_KERNEL_SIZE}; i++) {
            if (i >= aoTaps) break;
            vec3 dir = t2 * AO_KERNEL[i].x + b2 * AO_KERNEL[i].y + n * AO_KERNEL[i].z;
            vec4 clip = proj * vec4(pC + dir * radius, 1.0);
            if (clip.w <= 0.001) continue;
            vec2 suv = clip.xy / clip.w * 0.5 + 0.5;
            if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) continue;
            float dS = texture2D(tDepth, suv).r;
            if (dS >= 1.0) continue;
            vec3 v = viewPos(suv, dS) - pC;
            float vv = dot(v, v);
            if (vv < 1e-6 || vv > radius * radius) continue;
            float ndv = dot(n, v) * inversesqrt(vv);
            occ += max(ndv - 0.04, 0.0) * (1.0 - vv / (radius * radius));
          }
          // Fewer taps see proportionally less occlusion: scale it back up so the shading keeps its weight.
          float ao = 1.0 - clamp(occ * 0.52 * (${AO_KERNEL_SIZE}.0 / float(aoTaps)), 0.0, 0.8);
          ao = mix(ao, 1.0, smoothstep(fadeNear, fadeFar, z));
          gl_FragColor = vec4(vec3(ao), 1.0);
        }`,
    });

    this.aoBlurMat = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      uniforms: {
        tInput: { value: this.aoRaw.texture },
        texel: { value: new THREE.Vector2(1, 1) },
      },
      vertexShader: SCREEN_VERT,
      fragmentShader: /* glsl */ `
        uniform sampler2D tInput;
        uniform vec2 texel;
        varying vec2 vUv;
        void main() {
          float s = texture2D(tInput, vUv).r * 0.2;
          s += texture2D(tInput, vUv + vec2(texel.x, 0.0) * ${AO_BLUR.toFixed(2)}).r * 0.1;
          s += texture2D(tInput, vUv - vec2(texel.x, 0.0) * ${AO_BLUR.toFixed(2)}).r * 0.1;
          s += texture2D(tInput, vUv + vec2(0.0, texel.y) * ${AO_BLUR.toFixed(2)}).r * 0.1;
          s += texture2D(tInput, vUv - vec2(0.0, texel.y) * ${AO_BLUR.toFixed(2)}).r * 0.1;
          s += texture2D(tInput, vUv + texel * ${AO_BLUR.toFixed(2)}).r * 0.1;
          s += texture2D(tInput, vUv - texel * ${AO_BLUR.toFixed(2)}).r * 0.1;
          s += texture2D(tInput, vUv + vec2(texel.x, -texel.y) * ${AO_BLUR.toFixed(2)}).r * 0.1;
          s += texture2D(tInput, vUv + vec2(-texel.x, texel.y) * ${AO_BLUR.toFixed(2)}).r * 0.1;
          gl_FragColor = vec4(vec3(s), 1.0);
        }`,
    });

    this.brightMat = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      uniforms: {
        tColor: { value: this.target.texture },
        threshold: { value: BLOOM_THRESHOLD_DAY },
      },
      vertexShader: SCREEN_VERT,
      fragmentShader: /* glsl */ `
        uniform sampler2D tColor;
        uniform float threshold;
        varying vec2 vUv;
        void main() {
          vec3 c = texture2D(tColor, vUv).rgb;
          float m = max(c.r, max(c.g, c.b));
          // A soft knee: a lit window blooms, a white wall only shimmers.
          c *= smoothstep(threshold, threshold + 0.16, m);
          gl_FragColor = vec4(c, 1.0);
          #include <colorspace_fragment>
        }`,
    });

    this.blurMat = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      uniforms: {
        tInput: { value: this.bloomA.texture },
        texel: { value: new THREE.Vector2(1, 1) },
        dir: { value: new THREE.Vector2(1, 0) },
      },
      vertexShader: SCREEN_VERT,
      fragmentShader: /* glsl */ `
        uniform sampler2D tInput;
        uniform vec2 texel, dir;
        varying vec2 vUv;
        void main() {
          vec2 o = texel * dir;
          vec3 c = texture2D(tInput, vUv).rgb * 0.227;
          c += (texture2D(tInput, vUv + o * 1.3846).rgb + texture2D(tInput, vUv - o * 1.3846).rgb) * 0.316;
          c += (texture2D(tInput, vUv + o * 3.2308).rgb + texture2D(tInput, vUv - o * 3.2308).rgb) * 0.070;
          gl_FragColor = vec4(c, 1.0);
          #include <colorspace_fragment>
        }`,
    });

    this.quad = new THREE.Mesh(geo, this.finalMat);
    this.quad.frustumCulled = false;
    this.screen.add(this.quad);
    this.resize(size.x, size.y);
  }

  /** Contact-shading samples per pixel (up to the kernel's 12), MSAA samples and bloom rounds: the phone tier trims all three. */
  setLook(aoTaps: number, samples: number, bloomRounds: number) {
    this.aoMat.uniforms.aoTaps.value = Math.max(1, Math.min(AO_KERNEL_SIZE, aoTaps));
    this.bloomRounds = bloomRounds;
    if (samples !== this.target.samples) {
      // The render target is rebuilt on its next use with the new sample count.
      this.target.samples = samples;
      this.target.dispose();
    }
  }

  /**
   * Compile the programs a frame draws with before the first one, in parallel where the driver can
   * (KHR_parallel_shader_compile), so no frame stalls on a link: the scene as it renders into the
   * post target (hidden things like the rain included), each screen pass into its own target, and
   * `later`, stand-ins for draws that arrive after the first frame. Resolves when the scene and the
   * passes are ready; `later` keeps compiling behind the first frames.
   */
  warm(scene: THREE.Scene, camera: THREE.Camera, later: THREE.Object3D[]): Promise<unknown> {
    const r = this.renderer;
    const ready: Promise<unknown>[] = [];
    r.setRenderTarget(this.target);
    ready.push(r.compileAsync(scene, camera));
    const passes: [THREE.ShaderMaterial, THREE.WebGLRenderTarget | null][] = [
      [this.aoMat, this.aoRaw], [this.aoBlurMat, this.aoBlur], [this.brightMat, this.bloomA], [this.blurMat, this.bloomB], [this.finalMat, null],
    ];
    for (const [material, target] of passes) {
      this.quad.material = material;
      r.setRenderTarget(target);
      ready.push(r.compileAsync(this.screen, this.ortho));
    }
    if (later.length) {
      r.setRenderTarget(this.target);
      void r.compileAsync(new THREE.Group().add(...later), camera, scene);
    }
    r.setRenderTarget(null);
    return Promise.all(ready);
  }

  setSize(width: number, height: number) {
    const dpr = this.renderer.getPixelRatio();
    this.resize(width * dpr, height * dpr);
  }

  private resize(width: number, height: number) {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    this.width = w;
    this.height = h;
    this.target.setSize(w, h);
    const aw = Math.max(1, Math.floor(w / 2));
    const ah = Math.max(1, Math.floor(h / 2));
    const bw = Math.max(1, Math.floor(w / 4));
    const bh = Math.max(1, Math.floor(h / 4));
    this.aoRaw.setSize(aw, ah);
    this.aoBlur.setSize(aw, ah);
    this.bloomA.setSize(bw, bh);
    this.bloomB.setSize(bw, bh);
    this.finalMat.uniforms.texel.value.set(1 / w, 1 / h);
    this.aoMat.uniforms.texel.value.set(1 / w, 1 / h);
    this.aoBlurMat.uniforms.texel.value.set(1 / aw, 1 / ah);
    this.blurMat.uniforms.texel.value.set(1 / bw, 1 / bh);
  }

  private pass(material: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null) {
    this.quad.material = material;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this.screen, this.ortho);
  }

  /** The scene's resolved depth from the last `render`, for passes drawn after it (photo mode's focus blur). */
  get depth(): THREE.DepthTexture {
    return this.target.depthTexture!;
  }

  /** Draw the finished frame into `out`, the canvas by default. */
  render(scene: THREE.Scene, camera: THREE.PerspectiveCamera, out: THREE.WebGLRenderTarget | null = null) {
    this.renderer.setRenderTarget(this.target);
    this.renderer.render(scene, camera);

    const night = NIGHT.value;
    const wet = WET.value;
    const u = this.finalMat.uniforms;
    u.near.value = camera.near;
    u.far.value = camera.far;
    u.projInv.value.copy(camera.projectionMatrixInverse);
    u.night.value = night;
    u.golden.value = GOLDEN.value;
    u.wet.value = wet;
    u.grade.value = LOOK.grade;
    u.aoMix.value = LOOK.ao * AO_STRENGTH;
    u.bloomMix.value = LOOK.bloom * THREE.MathUtils.lerp(BLOOM_DAY, BLOOM_NIGHT, night);

    if (LOOK.ao > 0) {
      const ao = this.aoMat.uniforms;
      ao.near.value = camera.near;
      ao.far.value = camera.far;
      ao.projInv.value.copy(camera.projectionMatrixInverse);
      ao.proj.value.copy(camera.projectionMatrix);
      this.pass(this.aoMat, this.aoRaw);
      this.pass(this.aoBlurMat, this.aoBlur);
    }

    if (LOOK.bloom > 0) {
      this.brightMat.uniforms.threshold.value = THREE.MathUtils.lerp(BLOOM_THRESHOLD_DAY, BLOOM_THRESHOLD_NIGHT, night);
      this.pass(this.brightMat, this.bloomA);

      // Tight round, then a wider one: a lamp gets a hot core and a soft halo.
      this.blurMat.uniforms.tInput.value = this.bloomA.texture;
      this.blurMat.uniforms.dir.value.set(1, 0);
      this.pass(this.blurMat, this.bloomB);
      this.blurMat.uniforms.tInput.value = this.bloomB.texture;
      this.blurMat.uniforms.dir.value.set(0, 1);
      this.pass(this.blurMat, this.bloomA);

      if (this.bloomRounds > 1) {
        this.blurMat.uniforms.tInput.value = this.bloomA.texture;
        this.blurMat.uniforms.dir.value.set(1, 0);
        this.blurMat.uniforms.texel.value.multiplyScalar(BLOOM_WIDE);
        this.pass(this.blurMat, this.bloomB);
        this.blurMat.uniforms.tInput.value = this.bloomB.texture;
        this.blurMat.uniforms.dir.value.set(0, 1);
        this.pass(this.blurMat, this.bloomA);
        this.blurMat.uniforms.texel.value.set(1 / Math.max(1, Math.floor(this.width / 4)), 1 / Math.max(1, Math.floor(this.height / 4)));
      }
    }

    this.pass(this.finalMat, out);
  }
}
