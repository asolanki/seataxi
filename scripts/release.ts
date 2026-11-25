/**
 * Release to Cloudflare Pages by direct upload. The map is built locally from data/cache (not in
 * git), so Cloudflare's Git integration can't build it: build here, prune, check, upload.
 *
 *   pnpm map:build             # public/map from data/cache (when the map changed)
 *   pnpm release               # vite build, then upload to production
 *                              #   https://seataxi.pages.dev and https://seataxi.adarshsolanki.com
 *   pnpm release --preview     # upload as the `preview` branch (its own *.seataxi.pages.dev URL)
 *   pnpm release --dry-run     # prune and check only
 *
 * One-time: `pnpm dlx wrangler@4.168.0 login`, and the Pages project `seataxi` (production branch
 * main) with the custom domain attached in the Cloudflare dashboard.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const WRANGLER = 'wrangler@4.168.0';
const PROJECT = 'seataxi';
const ROOT = new URL('..', import.meta.url).pathname;
const DIST = join(ROOT, 'dist');
/** Cloudflare Pages limits: https://developers.cloudflare.com/pages/platform/limits/ */
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_FILES = 20_000;
/** Files the game can't start without. */
const REQUIRED = ['index.html', 'map/map.json.gz', 'map/map.bin.gz'];

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const branch = args.has('--preview') ? 'preview' : 'main';

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
const mb = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;

if (!existsSync(DIST)) throw new Error('No dist/: run `pnpm build` first (pnpm release does).');
for (const f of REQUIRED) if (!existsSync(join(DIST, f))) throw new Error(`dist/${f} is missing: run \`pnpm map:build\`, then release.`);

// The game fetches every map file's .gz sibling first (src/map.ts fetchPacked) and only falls back to
// the plain file in browsers without DecompressionStream, so ship the .gz: 64 MB instead of 410 MB,
// and far.bin (70 MB) would break the per-file limit anyway.
let pruned = 0;
for (const f of walk(join(DIST, 'map'))) {
  if (!f.endsWith('.gz') && existsSync(`${f}.gz`)) {
    pruned += statSync(f).size;
    rmSync(f);
  }
}

const files = walk(DIST);
const sizes = files.map((f) => ({ f: relative(DIST, f), bytes: statSync(f).size }));
const tooBig = sizes.filter((s) => s.bytes > MAX_FILE_BYTES);
const total = sizes.reduce((s, x) => s + x.bytes, 0);
const largest = [...sizes].sort((a, b) => b.bytes - a.bytes).slice(0, 3);
console.log(`dist: ${files.length} files, ${mb(total)} (pruned ${mb(pruned)} of uncompressed map files)`);
console.log(`largest: ${largest.map((s) => `${s.f} ${mb(s.bytes)}`).join(', ')}`);
if (tooBig.length) throw new Error(`Over Cloudflare's 25 MiB per-file limit: ${tooBig.map((s) => `${s.f} ${mb(s.bytes)}`).join(', ')}`);
if (files.length > MAX_FILES) throw new Error(`${files.length} files is over Cloudflare's ${MAX_FILES}-file limit.`);
if (dryRun) process.exit(0);

const git = (...a: string[]) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' }).trim();
const sha = git('rev-parse', 'HEAD');
const dirty = git('status', '--porcelain', '--untracked-files=no') !== '';
const deploy = spawnSync('pnpm', [
  'dlx', WRANGLER, 'pages', 'deploy', DIST,
  '--project-name', PROJECT,
  '--branch', branch,
  '--commit-hash', sha,
  '--commit-message', git('log', '-1', '--format=%s'),
  `--commit-dirty=${dirty}`,
], { cwd: ROOT, stdio: 'inherit' });
process.exit(deploy.status ?? 1);
