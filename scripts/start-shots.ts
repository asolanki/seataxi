/**
 * The neighbourhood picker's tiles: each start's first frame (src/starts.ts), from a running dev
 * build (`pnpm dev`, or `pnpm dev:prodmap` on the deployed map), without the HUD, written as
 * small webp files the picker shows (public/starts/<id>.webp). Re-run when a start moves or the
 * city around one changes.
 *
 *   pnpm starts:shots --url http://localhost:5173/ [--only fremont,ballard] [--out public/starts] [--browser …]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { browserUrl, Cdp, sleep } from './cdp.ts';
import { STARTS } from '../src/starts.ts';

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:5173/' },
    out: { type: 'string', default: 'public/starts' },
    only: { type: 'string' },
    browser: { type: 'string' },
    chrome: { type: 'string' },
  },
});
/** The frame is shot at this size and scaled down by SCALE: a 480 x 300 tile, sharp on a 2x screen at its largest. */
const WIDTH = 1440;
const HEIGHT = 900;
const SCALE = 1 / 3;
/** After the stream hold lets go: long enough for the street's props, signs and the far field to come in. */
const SETTLE = 4000;

const only = values.only?.split(',');
const starts = STARTS.filter((s) => !only || only.includes(s.id));
mkdirSync(values.out!, { recursive: true });
const cdp = await Cdp.connect(await browserUrl(values.browser, values.chrome, ['--enable-gpu', '--ignore-gpu-blocklist']));
const tab = await cdp.openTab();
await tab.send('Runtime.enable');
await tab.send('Page.enable');
await tab.send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
const url = new URL(values.url!);
url.searchParams.set('start', starts[0].id);
await tab.send('Page.navigate', { url: url.href });
await tab.until(`!!window.__game && !document.querySelector('#picker:not(.pk-exit)')`, 120_000, 'the first start');
// The frame as the player first sees it, minus the HUD and the minimap (drawn into the canvas).
await tab.eval(`document.getElementById('hud').style.visibility = 'hidden'; document.getElementById('touch').hidden = true; __game.minimap.render = () => {}; void 0`);
for (const s of starts) {
  await tab.eval(`__game.car.placeAt(${s.x}, ${s.y}, ${s.z}, ${s.yaw}); void 0`);
  await sleep(500);
  await tab.until('!__game.world.streamHold(__game.car.mesh.position.x, __game.car.mesh.position.z)', 60_000, `${s.id}'s tiles`);
  // Set it down again on the loaded street, then let the camera and the street settle.
  await tab.eval(`__game.car.placeAt(${s.x}, ${s.y}, ${s.z}, ${s.yaw}); void 0`);
  await sleep(SETTLE);
  const { data } = await tab.send<{ data: string }>('Page.captureScreenshot', { format: 'webp', quality: 78, clip: { x: 0, y: 0, width: WIDTH, height: HEIGHT, scale: SCALE } });
  const file = `${values.out}/${s.id}.webp`;
  writeFileSync(file, Buffer.from(data, 'base64'));
  console.log(`${file}  ${(data.length * 0.75 / 1024).toFixed(0)} KB`);
}
await tab.close();
cdp.close();
process.exit(0);
