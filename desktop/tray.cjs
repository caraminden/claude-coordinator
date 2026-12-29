// The tray icon's dot and menu (#3035), kept apart from Electron so test/desktop-companion.test.ts can run them. What they show
// comes from Citadel's page (public/this-computer.js), or from the app itself while the page can't load.
const DOTS = { ok: [22, 163, 74], paused: [130, 130, 130], needs: [217, 119, 6], trouble: [220, 38, 38] };
const PAUSES = { hour: 'For 1 hour', morning: 'Until 8 AM', resumed: 'Until I resume' };

/** What a page may ask the tray to show, or null: a known tone, two short lines and which actions to offer, the Claude sign-in among them. */
function cleanState(s) {
  if (!s || typeof s !== 'object' || !(Object.hasOwn(DOTS, s.tone) || s.tone === 'none')) return null;
  const text = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 80) : '');
  return text(s.word) ? { tone: s.tone, word: text(s.word), line: text(s.line), pause: s.pause === 'pause' || s.pause === 'resume' ? s.pause : null, ...(s.fix === true && { fix: true }), ...(s.signin === true && { signin: true }) } : null;
}

/** Draw a dot with a clear ring round it on the lower right of a square bitmap (4 bytes a pixel, BGRA, premultiplied), in place. */
function drawDot(bitmap, size, tone) {
  const rgb = DOTS[tone];
  if (!rgb) return bitmap;
  const r = size * 0.27, c = size - r;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x + 0.5 - c, y + 0.5 - c), i = (y * size + x) * 4;
      const cut = Math.max(0, Math.min(1, r + size * 0.07 + 0.5 - d)), fill = Math.max(0, Math.min(1, r + 0.5 - d));
      const over = [rgb[2], rgb[1], rgb[0], 255];
      for (let k = 0; k < 4; k++) bitmap[i + k] = Math.round(bitmap[i + k] * (1 - cut) + over[k] * fill);
    }
  }
  return bitmap;
}

/**
 * The menu's items. `state`: cleanState's, or null before the page has said; `on`: { pause(kind | null), fix, signin, open, quit, tailscale };
 * `linked`: this PC has a connection, which stays up without the app. The app itself sets state.tailscale, never a page.
 */
function menuOf(state, on, linked) {
  const items = [];
  if (state) items.push({ label: state.word, enabled: false }, ...(state.line ? [{ label: state.line, enabled: false }] : []));
  if (state?.signin) items.push({ label: 'Sign in to Claude', click: on.signin });
  if (state?.tailscale) items.push({ label: 'Open Tailscale', click: on.tailscale });
  if (state?.fix) items.push({ label: 'Fix it', click: on.fix });
  if (state?.pause === 'resume') items.push({ label: 'Resume now', click: () => on.pause(null) });
  if (state?.pause === 'pause') items.push({ type: 'separator' }, { label: 'Pause this PC', enabled: false }, ...Object.entries(PAUSES).map(([kind, label]) => ({ label: `    ${label}`, click: () => on.pause(kind) })));
  if (items.length) items.push({ type: 'separator' });
  return [...items, { label: 'Open Citadel', click: on.open }, { label: linked ? 'Quit (this PC stays connected)' : 'Quit Citadel', click: on.quit }];
}

module.exports = { cleanState, drawDot, menuOf };
