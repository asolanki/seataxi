/**
 * The page's entry. Small on purpose: it puts up the neighbourhood picker and asks for the map's
 * index and overview at once, then loads the game (main.ts, the bulk of the code) behind it, so
 * the player is choosing while the script and the map download side by side.
 */
import './fonts';
import './telemetry';
import './picker';
import { prefetch } from './prefetch';

// The map's first two files don't depend on where the drive starts (map.ts takes them).
if (typeof DecompressionStream !== 'undefined') {
  prefetch('/map/map.json.gz');
  prefetch('/map/map.bin.gz');
}
// Dynamic on purpose: it splits the game into its own chunk, so this one (and the picker) is up
// before the game's ~2 MB of script has downloaded.
await import('./main');
