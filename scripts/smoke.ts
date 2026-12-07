/**
 * Smoke test of a deployed build (CI runs it on each PR's preview): load the page in headless
 * Chrome, wait for the first frame (the loading screen leaving after `seataxi-first-frame`), keep
 * watching a few seconds more, save a screenshot, and fail on any console error, page error, failed
 * request or shader compile error on the way.
 *
 *   pnpm smoke --url https://pr-12-seataxi.adarsh-solanki.workers.dev/ [--shot smoke.png]
 *              [--timeout 100] [--browser ws://… | http://host:port] [--chrome path]
 *
 * Without --browser it launches Chrome headless with WebGL on SwiftShader (no GPU on CI runners).
 */
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { browserUrl, Cdp, sleep } from './cdp.ts';

const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    shot: { type: 'string', default: 'smoke.png' },
    timeout: { type: 'string', default: '100' },
    browser: { type: 'string' },
    chrome: { type: 'string' },
  },
});
if (!values.url) throw new Error('smoke: --url is required');

/** After the first frame, frames this long (ms) for late shader compiles and the far field's start. */
const SETTLE = 5000;
/**
 * Warnings that are errors here: a program's compile or link log (three.js warns with it when a
 * shader compiles with problems) and GL errors. Not three.js's notes on missing extensions
 * (THREE.WebGLRenderer: KHR_parallel_shader_compile …), which SwiftShader lacks.
 */
const SHADER = /THREE\.WebGL(Program|Shader)\b|GL_INVALID|WebGL: INVALID/;

const started = Date.now();
const cdp = await Cdp.connect(await browserUrl(values.browser, values.chrome, ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']));
const tab = await cdp.openTab();
const problems: string[] = [];
const text = (args: { value?: unknown; description?: string }[]) => args.map((a) => String(a.value ?? a.description ?? '')).join(' ');
cdp.on('Runtime.consoleAPICalled', (p) => {
  const line = text(p.args as { value?: unknown; description?: string }[]);
  if (p.type === 'error' || p.type === 'assert' || (p.type === 'warning' && SHADER.test(line))) problems.push(`console.${p.type}: ${line}`.slice(0, 800));
});
cdp.on('Runtime.exceptionThrown', (p) => {
  const d = p.exceptionDetails as { text: string; exception?: { description?: string } };
  problems.push(`page error: ${d.exception?.description ?? d.text}`.slice(0, 800));
});
// Failed requests, CSP and other browser-side errors the page's console shows.
cdp.on('Log.entryAdded', (p) => {
  const e = p.entry as { level: string; text: string; url?: string };
  if (e.level === 'error') problems.push(`browser: ${e.text}${e.url ? ` (${e.url})` : ''}`.slice(0, 800));
});

await tab.send('Runtime.enable');
await tab.send('Log.enable');
await tab.send('Page.enable');
await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
await tab.send('Page.navigate', { url: values.url });
let ok = true;
try {
  await tab.until('performance.getEntriesByName("seataxi-first-frame").length > 0 && !document.querySelector("#st-loading:not(.st-exit)")', Number(values.timeout) * 1000, 'the first frame');
  console.log(`first frame after ${((Date.now() - started) / 1000).toFixed(1)} s`);
  await sleep(SETTLE);
  const gl = await tab.eval<string>('(() => { const c = document.querySelector("body > canvas"); const g = c && (c.getContext("webgl2") || c.getContext("webgl")); return g ? g.getParameter(g.RENDERER) : "no WebGL context"; })()');
  console.log(`renderer: ${gl}`);
} catch (e) {
  ok = false;
  problems.push(String(e instanceof Error ? e.message : e));
}
const shot = await tab.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
writeFileSync(values.shot, Buffer.from(shot.data, 'base64'));
console.log(`screenshot: ${values.shot}`);
await tab.close();
cdp.close();
if (problems.length) {
  console.log(`\n${problems.length} problem${problems.length > 1 ? 's' : ''}:`);
  for (const p of problems) console.log(`  ${p}`);
}
console.log(`\nsmoke ${ok && !problems.length ? 'passed' : 'FAILED'} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
process.exit(ok && !problems.length ? 0 : 1);
