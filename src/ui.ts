/**
 * HUD scale: 1 at 1200x800 and below, growing with the window up to UI_MAX. Applied as the CSS
 * variable --ui, which index.html uses as `zoom` on the HUD, menu and overlays.
 */
const UI_BASE_WIDTH = 1200;
const UI_BASE_HEIGHT = 800;
const UI_MAX = 1.75;

/** Current scale; canvases inside the HUD multiply their CSS size by it for a crisp backing store. */
export let uiScale = 1;

export function applyUiScale(width: number, height: number) {
  uiScale = Math.min(UI_MAX, Math.max(1, Math.min(width / UI_BASE_WIDTH, height / UI_BASE_HEIGHT)));
  document.documentElement.style.setProperty('--ui', uiScale.toFixed(3));
}
