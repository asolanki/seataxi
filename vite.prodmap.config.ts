// The dev server on a deployed build's map instead of public/map, for a checkout without a local map
// build: `pnpm dev:prodmap` proxies /map to production, `PR_PREVIEW=95 pnpm dev:prodmap` to PR #95's
// preview (or PR_PREVIEW=<url> to any deployment). Everything else is served from this checkout.
import { defineConfig } from 'vite';

const preview = process.env.PR_PREVIEW;
const target = !preview
  ? 'https://seataxi.adarshsolanki.com'
  : /^https?:\/\//.test(preview) ? preview : `https://pr-${preview}-seataxi.adarsh-solanki.workers.dev`;

export default defineConfig({
  server: { proxy: { '/map': { target, changeOrigin: true } } },
});
