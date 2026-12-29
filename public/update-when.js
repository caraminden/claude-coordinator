// When a new front end loads (Josh, 2026-11-20, "Reload out of sight"). A tab you are looking at never refreshes
// on its own: the new version loads once the tab is hidden, or on the next in-app navigation. Unsent work holds
// both back, and hidden tabs each wait for a random moment (`due`), so a ship isn't met by all of them at once (#3084). A restart with the same front end gives the same version, so `pending` is never set and nothing reloads.
/**
 * @param {{ pending: boolean, hidden: boolean, due: boolean, navigating: boolean, unsent: boolean }} s
 * @returns {boolean} true to reload now
 */
export function shouldReload({ pending, hidden, due, navigating, unsent }) {
  if (!pending || unsent) return false;
  return (hidden && due) || navigating;
}

/**
 * When a hidden tab may load the version it just heard of: any moment in the next 5 minutes. Every hidden tab on every device
 * hears of a ship at once, from a server that has only just started (#3084).
 */
export const reloadMoment = () => Date.now() + Math.random() * 5 * 60_000;
