/**
 * Release to Cloudflare (Workers static assets plus the worker/ script, configured in wrangler.jsonc).
 * The map is built locally from data/cache (not in git), so Cloudflare can't build it from the repo:
 * build here, prune, check, apply the D1 migrations (worker/migrations: the preview database for a
 * preview, production's for a deploy), upload.
 *
 *   pnpm map:build             # public/map from data/cache (when the map changed)
 *   pnpm release               # vite build, then deploy to production
 *                              #   https://seataxi.adarshsolanki.com, its alias https://seataxi.advrsh.com
 *                              #   (and seataxi.<account>.workers.dev)
 *   pnpm release --preview     # upload a version without deploying it, at the `preview` alias URL
 *   pnpm release --preview=pr-12   # same, at its own alias (CI uses one per pull request)
 *   pnpm release --dry-run     # prune and check only
 *
 * One-time: `pnpm exec wrangler login` (wrangler is a pinned devDependency, in the lockfile).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const DIST = join(ROOT, 'dist');
/** Workers static asset limits (free plan): https://developers.cloudflare.com/workers/platform/limits/ */
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_FILES = 20_000;
/** Files (and streamed directories) the game can't start or draw its maps without. */
const REQUIRED = ['index.html', 'map/map.json.gz', 'map/map.bin.gz', 'map/tiles', 'map/districts', 'map/vector', 'map/signs', 'map/glyphs.bin.gz'];

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const previewArg = process.argv.slice(2).find((a) => a === '--preview' || a.startsWith('--preview='));
const previewAlias = previewArg ? previewArg.split('=')[1] || 'preview' : null;
if (previewAlias !== null && !/^[a-z0-9-]{1,40}$/.test(previewAlias)) throw new Error(`Bad preview alias: ${previewAlias}`);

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
const sha = git('rev-parse', '--short', 'HEAD');
const dirty = git('status', '--porcelain', '--untracked-files=no') !== '';
const message = `${sha}${dirty ? '+dirty' : ''} ${git('log', '-1', '--format=%s')}`.slice(0, 100);
const command = previewAlias !== null
  ? ['versions', 'upload', '--preview-alias', previewAlias, '--tag', sha, '--message', message]
  : ['deploy', '--tag', sha, '--message', message];
const wrangler = (...a: string[]) => spawnSync('pnpm', ['exec', 'wrangler', ...a], { cwd: ROOT, stdio: 'inherit' }).status ?? 1;
const migrated = wrangler('d1', 'migrations', 'apply', previewAlias !== null ? 'seataxi-preview' : 'seataxi', '--remote');
if (migrated !== 0) process.exit(migrated);
process.exit(wrangler(...command));
