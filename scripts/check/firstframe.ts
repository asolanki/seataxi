/**
 * The first frame holds its landmark: for each start (src/starts.ts) at desktop (1440 x 900) and
 * phone (390 x 844, touch) size, open a deployed build, tap the start's tile in the picker (in each
 * mode: Take rides, then Just drive), wait for its first frame (FIRST_FRAME_MS after the game shows
 * it), and fail unless the start's landmark point is
 *
 * - on screen, MARGIN px inside the edges;
 * - clear of every visible HUD element, by MARGIN px (its box when it paints a background, a
 *   border or an image; its text when it only has text);
 * - in sight: the depth the frame drew around it (a 5 x 5 patch, SPREAD px apart) is not nearer
 *   than the landmark less its size (`landmark.r`) in most of the patch, so a lamp post across it
 *   passes and a building in front fails.
 *
 * It reads the frame through three.js's devtools hook (installed before the page loads; three
 * announces each renderer to it): the main view's camera, and its depth (the post-processing
 * target's depth texture, read back through a pass drawn just after the scene), so it needs no
 * hook of the game's and checks any build. CI runs it on each PR's preview after the smoke test.
 *
 * The two sizes run side by side, in a tab each.
 *
 *   pnpm firstframe:check --url https://pr-12-seataxi.adarsh-solanki.workers.dev/ [--only fremont]
 *                         [--sizes desktop,phone] [--modes rides,drive] [--scale 0.5] [--shots dir]
 *                         [--browser ws://… | http://host:port] [--chrome path]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { browserUrl, Cdp, sleep, type Tab } from '../cdp.ts';
import { FIRST_FRAME_MS, STARTS, type Start } from '../../src/starts.ts';

const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    only: { type: 'string' },
    sizes: { type: 'string', default: 'desktop,phone' },
    modes: { type: 'string', default: 'rides,drive' },
    // Device pixels per CSS pixel: CI draws on SwiftShader, so a quarter of the pixels by default.
    scale: { type: 'string', default: '0.5' },
    shots: { type: 'string' },
    timeout: { type: 'string', default: '90' },
    browser: { type: 'string' },
    chrome: { type: 'string' },
  },
});
if (!values.url) throw new Error('firstframe: --url is required');

/** The landmark point must be this far (CSS px) inside the screen edges and from any HUD box. */
const MARGIN = 8;
/** Depth samples around the landmark point, this many drawing-buffer px apart. */
const SPREAD = 3;

const SIZES = {
  desktop: { width: 1440, height: 900, mobile: false },
  phone: { width: 390, height: 844, mobile: true },
} as const;
type Size = keyof typeof SIZES;

/** What the page saw of the landmark through the main view: HOOK's `look`. */
interface Sight {
  ndc: [number, number];
  front: boolean;
  distance: number;
  fov: number;
  aspect: number;
  /** Depth samples nearer than the landmark less its size, of `samples`, and the nearest of them (m). */
  hidden: number;
  samples: number;
  nearest: number;
}

/**
 * Before the page's scripts: a stand-in for three.js's devtools hook, which each WebGLRenderer
 * announces itself to. Its `render` is wrapped: a draw through an orthographic camera of a
 * ShaderMaterial quad (a post-processing pass) lends its scene, mesh and material classes; the next
 * draw of a Scene through a perspective camera (the main view) into a target with a depth texture
 * answers a pending `__firstFrameProbe` (the landmark) with `__firstFrameSight`.
 */
const HOOK = `(() => {
  const N = 5;
  const hook = new EventTarget();
  window.__THREE_DEVTOOLS__ = hook;
  hook.addEventListener('observe', (e) => {
    const renderer = e.detail;
    if (!renderer || !renderer.isWebGLRenderer || renderer.__firstFrame) return;
    renderer.__firstFrame = true;
    const render = renderer.render;
    let kit = null, busy = false;
    renderer.render = function (scene, camera) {
      const target = this.getRenderTarget();
      const out = render.apply(this, arguments);
      if (busy) return out;
      const first = scene.children[0];
      if (!kit && camera.isOrthographicCamera && first && first.isMesh && first.material && first.material.type === 'ShaderMaterial') {
        kit = { Scene: scene.constructor, Mesh: first.constructor, Shader: first.material.constructor, geometry: first.geometry, camera };
      }
      const probe = window.__firstFrameProbe;
      if (!probe || !kit || !scene.isScene || !camera.isPerspectiveCamera || !target || !target.depthTexture) return out;
      window.__firstFrameProbe = null;
      busy = true;
      try { window.__firstFrameSight = look(this, camera, target, probe); } finally { busy = false; }
      return out;
    };
    function look(r, camera, target, p) {
      const V = camera.position.constructor;
      const at = new V(p.x, p.y, p.z);
      const cam = at.clone().applyMatrix4(camera.matrixWorldInverse);
      const ndc = cam.clone().applyMatrix4(camera.projectionMatrix);
      const sight = { ndc: [ndc.x, ndc.y], front: cam.z < 0, distance: camera.position.distanceTo(at), fov: camera.fov, aspect: camera.aspect, hidden: 0, samples: N * N, nearest: Infinity };
      if (!sight.front) return sight;
      // The depth-buffer value of the landmark's depth less its size: nearer than that hides it.
      const z = Math.min(cam.z + p.r, -camera.near);
      const e = camera.projectionMatrix.elements;
      const limit = ((e[10] * z + e[14]) / -z) * 0.5 + 0.5;
      const material = new kit.Shader({
        uniforms: {
          tDepth: { value: target.depthTexture },
          at: { value: [(ndc.x + 1) / 2, (ndc.y + 1) / 2] },
          spread: { value: [${SPREAD} / target.width, ${SPREAD} / target.height] },
          limit: { value: limit }, near: { value: camera.near }, far: { value: camera.far },
        },
        vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
        fragmentShader: '#include <packing>\\nuniform sampler2D tDepth; uniform vec2 at; uniform vec2 spread; uniform float limit; uniform float near; uniform float far;\\n' +
          'void main() { float d = texture2D(tDepth, at + (gl_FragCoord.xy - ' + (N / 2).toFixed(1) + ') * spread).x;\\n' +
          '  gl_FragColor = vec4(d < limit ? 1.0 : 0.0, clamp(-perspectiveDepthToViewZ(d, near, far) / 2000.0, 0.0, 1.0), 0.0, 1.0); }',
        depthTest: false, depthWrite: false,
      });
      const quad = new kit.Mesh(kit.geometry, material);
      quad.frustumCulled = false;
      const scene = new kit.Scene();
      scene.add(quad);
      const rt = new target.constructor(N, N, { depthBuffer: false });
      r.setRenderTarget(rt);
      render.call(r, scene, kit.camera);
      const px = new Uint8Array(N * N * 4);
      r.readRenderTargetPixels(rt, 0, 0, N, N, px);
      r.setRenderTarget(target);
      rt.dispose();
      material.dispose();
      for (let i = 0; i < N * N; i++) {
        if (px[i * 4] < 128) continue;
        sight.hidden++;
        sight.nearest = Math.min(sight.nearest, (px[i * 4 + 1] / 255) * 2000);
      }
      return sight;
    }
  });
})()`;

interface Box { id: string; x: number; y: number; w: number; h: number }

/** In the page: the visible HUD within `margin` px of the screen point (x, y). */
const HUD_OVER = (x: number, y: number, margin: number): Box[] => {
  const over: Box[] = [];
  const canvas = document.querySelector('body > canvas');
  const visible = (el: Element) => {
    for (let e: Element | null = el; e; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) < 0.05) return false;
    }
    return true;
  };
  const name = (el: Element) => {
    for (let e: Element | null = el; e; e = e.parentElement) if (e.id) return `#${e.id}${e === el ? '' : ` ${el.tagName.toLowerCase()}`}`;
    return el.tagName.toLowerCase();
  };
  const add = (el: Element, r: DOMRect) => {
    if (r.width > 0 && r.height > 0 && x > r.left - margin && x < r.right + margin && y > r.top - margin && y < r.bottom + margin) {
      over.push({ id: name(el), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
    }
  };
  const alpha = (color: string) => {
    const m = /rgba?\(([^)]+)\)/.exec(color);
    return m ? Number(m[1].split(/[ ,/]+/)[3] ?? 1) : 1;
  };
  for (const el of document.body.querySelectorAll('*')) {
    if (el === canvas || el.closest('script, style, #picker')) continue;
    const s = getComputedStyle(el);
    const paints = alpha(s.backgroundColor) > 0.05 || s.backgroundImage !== 'none' || (parseFloat(s.borderTopWidth) > 0 && alpha(s.borderTopColor) > 0.05) || /^(IMG|CANVAS|svg|VIDEO)$/.test(el.tagName);
    const text = [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim());
    if ((!paints && !text.length) || !visible(el)) continue;
    const box = el.getBoundingClientRect();
    // A layer over the whole view (the speed lines) is part of the picture, not a panel on it.
    if (box.width * box.height > innerWidth * innerHeight * 0.9) continue;
    if (paints) add(el, box);
    else {
      for (const n of text) {
        const range = document.createRange();
        range.selectNodeContents(n);
        add(el, range.getBoundingClientRect());
      }
    }
  }
  return over;
};

type Mode = 'rides' | 'drive';

async function check(tab: Tab, start: Start, size: Size, mode: Mode, shots?: string): Promise<{ ok: boolean; line: string }> {
  const began = Date.now();
  await tab.send('Page.navigate', { url: values.url });
  // The picker: the mode, then the start's tile, as a player taps them.
  const tile = `#picker .pk-tile[data-id="${start.id}"]`;
  await tab.until(`!!document.querySelector('${tile}')`, Number(values.timeout) * 1000, 'the picker');
  await tab.eval(`document.querySelector('#picker [data-mode="${mode}"]').click(); document.querySelector('${tile}').click(); void 0`);
  await tab.until(`performance.getEntriesByName('seataxi-shown').length > 0 && !document.querySelector('#picker:not(.pk-exit)')`, Number(values.timeout) * 1000, `${start.id} shown`);
  await sleep(FIRST_FRAME_MS);
  const l = start.landmark;
  await tab.eval(`window.__firstFrameSight = null; window.__firstFrameProbe = ${JSON.stringify(l)}; void 0`);
  await tab.until('!!window.__firstFrameSight', 20_000, 'a frame of the main view');
  const s = await tab.eval<Sight>('window.__firstFrameSight');
  const { width, height } = SIZES[size];
  const x = ((s.ndc[0] + 1) / 2) * width, y = ((1 - s.ndc[1]) / 2) * height;
  // tsx names functions with __name(); the page has none.
  const over = await tab.eval<Box[]>(`(() => { const __name = (f) => f; return (${HUD_OVER.toString()})(${x}, ${y}, ${MARGIN}); })()`);
  if (shots) {
    const { data } = await tab.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
    writeFileSync(`${shots}/${start.id}-${size}-${mode}.png`, Buffer.from(data, 'base64'));
  }
  const problems: string[] = [];
  if (!s.front) problems.push('behind the camera');
  else if (x < MARGIN || x > width - MARGIN || y < MARGIN || y > height - MARGIN) problems.push('off screen');
  if (over.length) problems.push(`under ${[...new Set(over.map((b) => b.id))].join(', ')}`);
  if (s.front && s.hidden * 2 > s.samples) problems.push(`hidden by something ${s.nearest.toFixed(0)} m out`);
  const hfov = (2 * Math.atan(Math.tan((s.fov * Math.PI) / 360) * s.aspect) * 180) / Math.PI;
  const where = `${l.name} at (${x.toFixed(0)}, ${y.toFixed(0)}) of ${width}x${height}, ${s.distance.toFixed(0)} m, ${s.hidden}/${s.samples} hidden; lens ${hfov.toFixed(0)}° x ${s.fov.toFixed(0)}°`;
  const took = `${((Date.now() - began) / 1000).toFixed(0)} s`;
  return { ok: !problems.length, line: `${problems.length ? 'FAIL' : 'ok  '} ${start.id.padEnd(15)} ${size.padEnd(8)} ${mode.padEnd(6)} ${where} (${took})${problems.length ? `: ${problems.join('; ')}` : ''}` };
}

const started = Date.now();
const only = values.only?.split(',');
const starts = STARTS.filter((s) => !only || only.includes(s.id));
const sizes = values.sizes!.split(',') as Size[];
const modes = values.modes!.split(',') as Mode[];
if (values.shots) mkdirSync(values.shots, { recursive: true });
const cdp = await Cdp.connect(await browserUrl(values.browser, values.chrome, ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']));
const lines = await Promise.all(sizes.map(async (size) => {
  const { width, height, mobile } = SIZES[size];
  const tab = await cdp.openTab();
  await tab.send('Runtime.enable');
  await tab.send('Page.enable');
  await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: HOOK });
  await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: Number(values.scale), mobile });
  if (mobile) {
    await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'pointer', value: 'coarse' }, { name: 'hover', value: 'none' }] });
  }
  const out: { ok: boolean; line: string }[] = [];
  for (const mode of modes) {
    for (const start of starts) {
      const r = await check(tab, start, size, mode, values.shots).catch((e: unknown) =>
        ({ ok: false, line: `FAIL ${start.id.padEnd(15)} ${size.padEnd(8)} ${mode.padEnd(6)} ${e instanceof Error ? e.message : e}` }));
      console.log(r.line);
      out.push(r);
    }
  }
  await tab.close();
  return out;
}));
const failed = lines.flat().filter((r) => !r.ok).length;
cdp.close();
console.log(`\nfirst frames ${failed ? `FAILED (${failed} of ${starts.length * sizes.length * modes.length})` : 'passed'} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
process.exit(failed ? 1 : 0);
