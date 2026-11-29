// Each Plot's own colour (Cara, 2026-11-29: "Each Plot its own colour"): its number picks a hue from a fixed palette, so the
// same Plot is the same colour on every redraw and page. Hues keep clear of the type colours (sidebar.css .g-feature … .g-promoted),
// the build group's blue and the state hues (running, waiting, held, deploying), and none is purple (255-290). Cycles after the palette.
export const PLOT_HUES = [120, 350, 68, 243, 165, 300];

/** @param {number | null | undefined} build the Plot's number; a Plot with none gets the first hue. */
export function plotHue(build) {
  const n = Number.isInteger(build) ? /** @type {number} */ (build) : 0;
  return PLOT_HUES[((n % PLOT_HUES.length) + PLOT_HUES.length) % PLOT_HUES.length];
}
