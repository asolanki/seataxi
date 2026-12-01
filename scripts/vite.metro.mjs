// Serves the checkout's game with a joined metro map as /map/ (scripts/metro-build.ts assemble):
// METRO_PUBLIC=scratch/metro/<name> pnpm exec vite --config scripts/vite.metro.mjs --port N --strictPort
export default { publicDir: process.env.METRO_PUBLIC };
