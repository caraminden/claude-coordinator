// The app rail (#238): Citadel and the contraptions enabled for you, as icons down the left edge,
// drawn only when you have at least one (Cara, 2026-11-01: "B · An app rail on the left edge", "Only
// shows if you have an app enabled"). Wide screens: a fixed column with the page moved right of it.
// Phones: hidden, and slid out as a list by a swipe right past the left drawer (drawers.js, in Citadel
// and in a contraption that uses it), else a left-edge swipe or its handle in a contraption. A
// contraption can place it instead (mountRail): an icon column where the slot is narrow, a list where
// it's wide; a slot hidden on a phone leaves the switcher to slide out as above.
// Citadel imports this; a contraption's page loads it as /apps/_citadel/rail.js, which draws the rail
// by itself. Every contraption opens inside Citadel's window (#/apps/<name>, frames.js; #274): there a
// contraption's rail.js draws nothing and lends Citadel's rail instead. What a contraption includes and leaves free: kit/skills/contraption-ui/rail-and-drawers.md.
// Standalone on purpose (its own styles, and no imports but the files beside it: appswitch.js, reorder.js and
// Citadel UI's ui/), since contraptions load it from outside Citadel's pages.

import { dragReorder, inOrder, moved } from './reorder.js';
import { optimistic } from './ui/optimistic.js';
import { appHash, appLink, classifyLink, mountLinkHandler } from './extlinks.js';
import { menu, mountAppMenu } from './app-menu.js';
import { openMenu } from './ui/menu.js';

/** @typedef {{ name: string; title: string; icon?: string | null; up?: boolean; url?: string; requests?: number; scheme?: number; hidden?: boolean }} MyContraption */
/** @typedef {{ name: string | null; title: string; href: string; icon: string | null; current: boolean; down?: boolean; requests?: number; scheme?: number; hidden?: boolean }} RailItem */
/** @typedef {'prompt' | 'intent' | 'tab' | 'ios'} InstallMode */
/** @typedef {Event & { prompt(): Promise<void>; userChoice: Promise<{ outcome: string }> }} InstallPromptEvent */
/** @typedef {EventTarget & { matches: boolean }} Narrow A MediaQueryList, or in a frame an EventTarget that Citadel's state messages drive. */
/** @typedef {{ hasRail: boolean; own: string[]; apps: Record<string, string>; domain: string | null; title: string | null; desktop: boolean }} HostState */

/** An app's own right-click items (app-menu.js, #1665), also on `window.citadel.menu`. */
export { menu };

const NARROW = '(max-width: 800px)'; // drawers.js's breakpoint
const EDGE = 44; // px from the left edge a contraption's swipe has to start in, as in drawers.js
const inContraption = import.meta.url.includes('/apps/_citadel/');
// Citadel's own root: "/c/" live, "/preview/N/c/" in a preview; from a contraption, the host's /c/ (src/http.ts ownPath),
// or with contraptions on their own hosts (src/apps.ts), Citadel's address as /apps/_citadel/api/mine gives it.
let root = new URL(inContraption ? '../../c/' : './', import.meta.url);

/**
 * Citadel and a contraption's page may be on different origins (src/apps.ts, APPS_DOMAIN), so they talk only by
 * postMessage, each checking the other window is the one it framed or was framed by. Contraption → Citadel: hello
 * { installed }, rail { open }, bar (its .cui-topbar, frames.js), key and blur (Alt+`, appswitch.js). Citadel →
 * contraption: state { hasRail, narrow, own, apps, domain, title, desktop }, strip { vars }, deployed { auto } (a new version is
 * live: reload, or with `auto` answer held while unsent text would be lost; it answers reloading before it does, #1690). Its right-click menu (app-menu.js) to
 * Citadel: points {} (answered points { points }: where a point can go), point { note, to, draw, minute, crop | rect }, inspect { x, y } (pick.js). A contraption's installed window → Citadel's page in its
 * layer: layer { app }, go { app }, away (it's put away); and back: layer-close. Nothing secret goes in one, so the target is '*'.
 */
export const FRAME = 'citadel-frame-1';
/**
 * @param {MessageEvent} e
 * @param {MessageEventSource | null | undefined} from
 */
const isMessage = (e, from) => !!from && e.source === from && e.data?.protocol === FRAME && typeof e.data.type === 'string';
/**
 * @param {Window | null | undefined} win
 * @param {string} type
 * @param {Record<string, unknown>} [data]
 */
const post = (win, type, data = {}) => win?.postMessage({ protocol: FRAME, type, ...data }, '*');
const framedIn = typeof window === 'object' && window.parent !== window ? window.parent : null;

// Inside Citadel's frame (frames.js): Citadel's rail is the rail, and this page's switcher opens it. Its state comes from Citadel.
/** Where a point from this app can go (pick.js pointChoices), as Citadel's page last said. @type {{ key: string, label: string }[]} */
let hostPoints = [];
/** @type {HostState} */
let hostState = { hasRail: false, own: [], apps: {}, domain: null, title: null, desktop: false };
const host =
  inContraption && framedIn
    ? {
        openRail: () => post(framedIn, 'rail', { open: true }),
        closeRail: () => post(framedIn, 'rail', { open: false }),
        hasRail: () => hostState.hasRail,
      }
    : null;
/** The contraption showing: this page's own, or in Citadel the one framed (null in Citadel's own views). */
const showing = () => (inContraption ? location.pathname.match(/\/apps\/([^/]+)\//) : location.hash.match(/^#\/apps\/([^/]+)$/))?.[1] ?? null;

/**
 * Whether this page runs inside an app's own native shell (a Capacitor WebView loading the contraption by `server.url`):
 * a single-app window, where the switcher rail, its swipe handle and Alt+` have nothing to switch to. Needs nothing from
 * the app: Capacitor injects `window.Capacitor` even for a remote page (`isNativePlatform()` true, `getPlatform()` 'android'
 * or 'ios'), and a shell of another make can add "CitadelApp" to its user agent (capacitor.config `appendUserAgent`).
 * @param {{ Capacitor?: unknown; navigator?: { userAgent?: string } } | null} [win]
 */
export function inNativeApp(win = typeof window === 'object' ? window : null) {
  if (!win) return false;
  const cap = /** @type {{ isNativePlatform?: () => boolean; getPlatform?: () => string } | undefined} */ (win.Capacitor);
  try {
    if (typeof cap?.isNativePlatform === 'function' ? cap.isNativePlatform() : cap?.getPlatform?.() && cap.getPlatform() !== 'web') return true;
  } catch {}
  return /\bCitadelApp\b/.test(win.navigator?.userAgent ?? '');
}

/**
 * The rail's entries for the contraptions `mine` (GET /api/contraptions/mine), with `current` the
 * contraption showing (null: Citadel's own views): Citadel first, then each contraption, which opens in
 * Citadel's window (#/apps/<name>): in the page from Citadel itself, through Citadel's root from a
 * contraption's own page. None at all when nothing is enabled. One that isn't up (its service is down,
 * or its keys don't open) is a greyed tile, so the page fetches nothing from it; the rail asks again every
 * 15 s until it's back (recheckSoon). A `hidden` one (#3247) keeps its entry, drawn out of sight: it still opens by its link.
 * @param {MyContraption[] | null | undefined} mine
 * @param {string | null} current
 * @param {string} [citadel]
 * @param {boolean} [inCitadel]
 * @returns {RailItem[]}
 */
export function railItems(mine, current, citadel = '/', inCitadel = false) {
  if (!mine?.length) return [];
  const items = mine.map((c) => {
    const down = c.up === false;
    // Through Citadel UI's own route (src/apps.ts kit), so a page never loads another contraption's host.
    const icon = !c.icon || down ? null : /^https?:/.test(c.icon) ? c.icon : `/apps/_citadel/icon/${c.name}`;
    // Its minions' requests waiting on you (#2460): a count on its icon.
    return { name: c.name, title: c.title, href: `${inCitadel ? '' : citadel}#/apps/${c.name}`, icon, current: c.name === current, down, ...(c.requests ? { requests: c.requests } : {}), ...(c.scheme ? { scheme: c.scheme } : {}), ...(c.hidden ? { hidden: true } : {}) };
  });
  return [{ name: null, title: 'Citadel', href: citadel, icon: `${citadel}icon.svg`, current: !items.some((i) => i.current) }, ...items];
}

/**
 * Whether an entry opens apart from this page, from `installed`: a contraption's own installed app, whose
 * every other entry is Citadel's. It opens in Citadel's layer over the page, in the same window (#311,
 * Josh 2026-11-04: "Same window, as Citadel"). A link would leave the app's scope: Chrome's strip with a
 * close X, a Custom Tab on Android, or a second window (#274's new-window handoff).
 * Findings: shared/project/reports/app-switching-across-apps-2026-11-04.md.
 * @param {RailItem} item
 * @param {boolean} installed
 */
export const opensApart = (item, installed) => installed && !item.current;

/** @type {HTMLElement | null} */
let nav = null;
/** @type {HTMLElement | null} */
let backdrop = null;
/** @type {HTMLButtonElement | null} */
let handle = null;
let shown = 0; // bumped by each show and hide, so a fetch that finishes after signing out draws nothing
/** @type {HTMLElement | null} */
let opener = null; // where focus was before the switcher opened
/** @type {HTMLElement | null} */
let slot = null; // the contraption's own container for it (mountRail), else it is fixed to the left edge
let edgeTaken = false; // drawers.js has a left drawer, so the left edge is its (leaveEdge)
// Framed, it's Citadel's window that is narrow or not (the frame is the rail's width narrower), as Citadel's state says.
// Null only with neither a frame nor matchMedia, where nothing reads it: typed as present, as before.
const narrow = /** @type {Narrow} */ (host ? Object.assign(new EventTarget(), { matches: false }) : typeof matchMedia === 'function' ? matchMedia(NARROW) : null);
const installed = typeof matchMedia === 'function' && matchMedia('(display-mode: standalone), (display-mode: window-controls-overlay)').matches;
// Citadel's page in a contraption's layer (below): the contraption under it, whose entry puts the layer away (its layer message).
const inLayer = !inContraption && !!framedIn;
/** @type {string | null | undefined} */
let layerApp;
// One that reloads while put away is so from the start: the parent's message only comes once it has loaded.
if (inLayer && /** @type {HTMLElement | null | undefined} */ (window.frameElement?.closest('.citadel-layer'))?.hidden) document.documentElement.classList.add('put-away');

/** @type {HTMLDivElement | null} */
let layer = null; // a contraption's installed window: Citadel's page over it, kept once opened (#311)
/** @type {HTMLElement | null} */
let layerOpener = null;
/** @type {Pick<RailItem, 'name' | 'href'> | null} */
let layerGo = null; // the rail entry the layer is yet to go to
let layerLoaded = false;

/**
 * In a contraption's installed window: show Citadel's page over this one at `item`, in the same window.
 * @param {Pick<RailItem, 'name' | 'href'>} item
 */
function openLayer(item) {
  closeRail();
  // Citadel's entry goes back to Citadel's last own view, as its own rail's does: Citadel's page knows which (go).
  /** @param {HTMLIFrameElement} f */
  const go = (f) => {
    post(f.contentWindow, 'layer', { app: showing() });
    // A page that reloaded stays where it is (it only goes where it was last asked to), and put away if it was.
    if (/** @type {HTMLDivElement} */ (layer).hidden) post(f.contentWindow, 'away');
    else if (layerGo) post(f.contentWindow, 'go', { app: layerGo.name });
    // One still loading hears it at its load. On an app's own host its document can't be read: loaded once is all that shows.
    if (layerLoaded && (f.contentDocument?.readyState ?? 'complete') === 'complete') layerGo = null;
  };
  layerGo = item;
  const frame = /** @type {HTMLIFrameElement | null | undefined} */ (layer?.firstChild);
  if (!frame) {
    layer = document.createElement('div');
    layer.className = 'citadel-layer';
    const f = document.createElement('iframe');
    f.title = 'Citadel';
    f.src = item.href;
    f.addEventListener('load', () => {
      layerLoaded = true;
      go(f);
    });
    layer.append(f);
    document.documentElement.append(layer); // beside <body>, which goes inert under it
  } else {
    /** @type {HTMLDivElement} */ (layer).hidden = false;
    go(frame);
  }
  if (!document.body.inert) layerOpener = /** @type {HTMLElement | null} */ (document.activeElement);
  document.body.inert = true;
  /** @type {HTMLIFrameElement} */ (/** @type {HTMLDivElement} */ (layer).firstChild).focus();
}

/** Back to the contraption's own page. */
function closeLayer() {
  if (!layer || layer.hidden) return;
  layer.hidden = true;
  const frame = /** @type {HTMLIFrameElement} */ (layer.firstChild);
  post(frame.contentWindow, 'away'); // a hidden iframe still counts as visible to its page
  document.body.inert = false;
  if (layerOpener?.isConnected) layerOpener.focus({ preventScroll: true });
  else frame.blur();
  layerOpener = null;
}

/**
 * Citadel's page in a layer: put away or back, for base.js chatInSight; core.js is told unless it is about to route.
 * @param {boolean} on
 * @param {boolean} [tell]
 */
function putAway(on, tell = true) {
  document.documentElement.classList.toggle('put-away', on);
  if (tell) document.dispatchEvent(new Event('citadel-layer'));
}

/** Whether the rail is showing (so the phone's swipe past the left panel has somewhere to go). */
export const hasRail = () => (host ? host.hasRail() && narrow.matches : !!nav);

/** Citadel: tell its contraption frames whether its rail is there to lend, and whether its window is narrow. */
const frameEls = () => /** @type {HTMLIFrameElement[]} */ ([...document.querySelectorAll('#frames iframe')]);
const frameWindows = () => frameEls().map((f) => f.contentWindow);
/** @param {(MessageEventSource | null)[]} [to] */
function tellFrames(to = frameWindows()) {
  if (inContraption) return;
  const desktop = !!(/** @type {{ citadelDesktop?: unknown }} */ (window).citadelDesktop); // the desktop app (desktop/preload.cjs), whose preload a frame doesn't get
  for (const w of to) {
    const name = frameEls().find((f) => f.contentWindow === w)?.dataset.app;
    post(/** @type {Window} */ (w), 'state', { hasRail: !!nav, narrow: !!narrow?.matches, own: ownHosts(), apps: appHosts(), domain: appsDomain(), title: titles.get(name) ?? null, desktop });
  }
}

/** The hosts that are Citadel's own: its page, and each contraption's own host (#827). Links to them stay in Citadel. */
const ownHosts = () => [location.hostname, root.hostname];
// Each app's own host -> its name: a link to one opens in Citadel's app view (extlinks.js appLink).
// The apps domain (APPS_DOMAIN), read off an app's address <name>.<domain>: every host on it is Citadel's.
const appsDomain = () => {
  const u = shortUrls.values().next().value;
  return u ? new URL(u).hostname.split('.').slice(1).join('.') || null : null;
};
const appHosts = () => Object.fromEntries([...shortUrls].map(([name, u]) => [new URL(u).hostname, name]));

/**
 * drawers.js: a swipe from the left edge pulls out its left drawer, and only past that the switcher (false: not any more).
 * @param {boolean} [taken]
 */
export function leaveEdge(taken = true) {
  edgeTaken = taken;
  handle?.remove();
  handle = null;
  if ((nav || host) && !slot) addHandle();
}

/** A contraption's slim tab on the left edge that opens the switcher, unless drawers.js has that edge. */
function addHandle() {
  if (!inContraption || edgeTaken) return;
  handle = document.createElement('button');
  handle.type = 'button';
  handle.className = 'citadel-rail-handle';
  handle.title = 'Apps';
  handle.setAttribute('aria-label', 'Open apps');
  handle.hidden = !!host && !narrow?.matches;
  handle.addEventListener('click', openRail);
  document.body.append(handle);
}

/** Phones: slide the rail out as the app switcher, over whatever is open. */
export function openRail() {
  if (host) return host.openRail();
  if (!nav || !narrow?.matches) return;
  if (nav.classList.contains('placed')) {
    // A slot showing on a phone is the contraption's own switcher page; a hidden one lends the switcher out.
    if (/** @type {HTMLElement} */ (slot).getClientRects().length) return;
    nav.classList.remove('placed');
    backdrop ??= makeBackdrop();
    document.body.append(backdrop, nav);
    nav.getBoundingClientRect(); // lay it out shut first, so it slides in
  }
  if (!nav.classList.contains('open')) opener = /** @type {HTMLElement | null} */ (document.activeElement);
  nav.classList.add('open');
  /** @type {HTMLElement} */ (backdrop).hidden = false;
  /** @type {HTMLElement | null} */ (nav.querySelector('a.current:not([hidden])') ?? nav.querySelector('a'))?.focus({ preventScroll: true });
}

export function closeRail() {
  if (host) return host.closeRail();
  if (!nav?.classList.contains('open')) return;
  nav.classList.remove('open');
  /** @type {HTMLElement} */ (backdrop).hidden = true;
  if (nav.contains(document.activeElement)) opener?.isConnected ? opener.focus({ preventScroll: true }) : /** @type {HTMLElement} */ (document.activeElement).blur();
  opener = null;
}

/**
 * A contraption places the rail itself, in `el`: its left edge on wide screens (56px wide), its
 * leftmost swipe page on a phone. Resolves to whether there is a rail (false: nothing enabled, drop the page).
 * @param {HTMLElement} el
 * @returns {Promise<boolean>}
 */
export function mountRail(el) {
  if (host) return showRail(); // false: drop the slot, Citadel's rail is beside the frame
  slot = el;
  el.style.containerType = 'inline-size'; // the rail lays itself out by the slot's width
  return showRail();
}

/**
 * How the rail's Install button installs the app showing (#297; Josh, 2026-11-05: "Citadel's kit, every
 * app"), or null to hide it. `own`: on the app's own page (else Citadel's, the app framed, where the
 * browser only sees Citadel). `standalone`: this page is an installed app's. `prompt`: the browser handed
 * over beforeinstallprompt. `installed`: this browser has installed the app before.
 *   prompt: the browser's own install dialog.
 *   intent: Android: open the app's page in Chrome proper (an installed app's links open in a Custom Tab, whose menu has no Install).
 *   tab:    open the app's page in a new tab, whose own button then installs it.
 *   ios:    iOS has no prompt: say Share, then Add to Home Screen.
 * @param {{ own: boolean; standalone: boolean; prompt: boolean; installed: boolean; android: boolean; ios: boolean }} at
 * @returns {InstallMode | null}
 */
export function installMode({ own, standalone, prompt, installed, android, ios }) {
  if (installed || (own && standalone)) return null;
  if (own) return prompt ? 'prompt' : ios ? 'ios' : android ? 'intent' : null; // a desktop browser with no prompt can't
  return standalone && android ? 'intent' : 'tab';
}

/**
 * An Android link that opens `url` in Chrome itself, or as a plain link where Chrome isn't there.
 * @param {URL} url
 */
export const chromeIntent = (url) => `intent://${url.host}${url.pathname}${url.search}#Intent;scheme=${url.protocol.slice(0, -1)};package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(url.href)};end`;

/** @type {Record<InstallMode, (t: string) => string>} */
const INSTALL_TIPS = {
  prompt: (t) => `Install ${t} as its own app`,
  intent: (t) => `Open ${t} in Chrome, where you can install it as its own app`,
  tab: (t) => `Open ${t} on its own page, where your browser offers to install it as its own app`,
  ios: (t) => `How to add ${t} to your Home Screen`,
};
const ua = typeof navigator === 'object' ? navigator.userAgent : '';
const isAndroid = /Android/i.test(ua);
const isIOS = /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
/** @type {InstallPromptEvent | null} */
let installPrompt = null; // beforeinstallprompt, kept for the button: a contraption's own page only
// Shared by Citadel and every app on the origin, so Citadel's rail knows an app's page saw itself installed.
/** @param {string | null} name */
const installedKey = (name) => `citadel-installed:${name}`;
/** @param {string | null} name */
const knownInstalled = (name) => {
  try {
    return localStorage.getItem(installedKey(name)) === '1';
  } catch {
    return false;
  }
};
/**
 * @param {string | null} name
 * @param {boolean} on
 */
const markInstalled = (name, on) => {
  try {
    if (on) localStorage.setItem(installedKey(name), '1');
    else localStorage.removeItem(installedKey(name));
  } catch {}
};
// Framed in Citadel, a contraption's page shares what its own window saw (hello), since its storage is its origin's.
if (typeof window === 'object' && host) post(framedIn, 'hello', { installed: knownInstalled(showing()) });
if (typeof window === 'object' && inContraption && !host) {
  const me = showing();
  if (me && installed) markInstalled(me, true);
  addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // the rail's button offers it instead of Chrome's banner; Chrome's menu still has Install
    installPrompt = /** @type {InstallPromptEvent} */ (e);
    if (me) markInstalled(me, false); // offered, so not installed (any more)
    syncInstall();
  });
  addEventListener('appinstalled', () => {
    installPrompt = null;
    if (me) markInstalled(me, true);
    syncInstall();
  });
}
// Citadel's rail: an app installed from the tab its button opened hides the button here too.
if (typeof window === 'object' && !inContraption)
  addEventListener('storage', (e) => {
    if (e.key?.startsWith('citadel-installed:')) syncInstall();
  });

function installButton() {
  const b = document.createElement('button');
  Object.assign(b, { type: 'button', className: 'install', hidden: true });
  // A down arrow into a tray, drawn here since this file brings no icons.
  b.innerHTML = '<span class="glyph"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg></span><span class="label"></span>';
  b.addEventListener('click', async () => {
    closeRail();
    const name = showing();
    const url = new URL(`/apps/${name}/`, location.href);
    const mode = b.dataset.mode;
    if (mode === 'prompt' && installPrompt) {
      const p = installPrompt;
      installPrompt = null; // one use each
      syncInstall();
      try {
        await p.prompt();
        if ((await p.userChoice).outcome === 'accepted') markInstalled(name, true);
      } catch {}
      syncInstall();
    } else if (mode === 'intent') location.href = chromeIntent(url);
    else if (mode === 'tab')
      open(shortUrls.get(/** @type {string} */ (name)) ?? url, '_blank', 'noopener'); // a person sees the app's own host when there is one (#827)
    else if (mode === 'ios') showHint(`To add ${b.dataset.title} to your Home Screen: in Safari, tap Share, then Add to Home Screen.`);
  });
  return b;
}

/** Show or hide the Install button for the app showing, and say what it will do. */
function syncInstall() {
  const b = /** @type {HTMLButtonElement | null | undefined} */ (nav?.querySelector('button.install'));
  if (!b) return;
  const name = showing();
  const title = name && /** @type {HTMLElement} */ (nav).querySelector(`a[data-app="${CSS.escape(name)}"] .label`)?.textContent;
  const mode = title ? installMode({ own: inContraption, standalone: installed, prompt: !!installPrompt, installed: knownInstalled(name), android: isAndroid, ios: isIOS }) : null;
  b.hidden = !mode;
  b.dataset.mode = mode ?? '';
  if (!mode) return;
  b.dataset.title = /** @type {string} */ (title);
  b.title = INSTALL_TIPS[mode](/** @type {string} */ (title));
  /** @type {HTMLElement} */ (b.querySelector('.label')).textContent = `Install ${title}`;
}

/** @type {HTMLDivElement | null} */
let hint = null;
/**
 * A short note by the rail's foot, gone at the next tap or after 10 s.
 * @param {string} text
 */
function showHint(text) {
  hint?.remove();
  hint = document.createElement('div');
  hint.className = 'citadel-rail-hint';
  hint.setAttribute('role', 'status');
  hint.textContent = text;
  document.body.append(hint);
  const gone = () => {
    hint?.remove();
    hint = null;
    removeEventListener('pointerdown', gone, true);
  };
  setTimeout(() => addEventListener('pointerdown', gone, true), 0);
  setTimeout(gone, 10_000);
}

// Citadel's own view before a frame, where its entry goes back to (#675, Cara 2026-11-14: "If I switch from a contraption
// back to citadel can we maintain the state of which minion I was looking at?"). Kept in the tab's sessionStorage, so a
// reload on a frame (a deploy's front-end reload) still goes back there, and in localStorage for a phone app the system
// restarted or a contraption's own window; #/ (the start scheme) only when neither holds one.
const viewKey = `citadel-last-view:${root.pathname}`;
const storedView = () => {
  try {
    return sessionStorage.getItem(viewKey) ?? localStorage.getItem(viewKey);
  } catch {
    return null;
  }
};
let lastView = (!inContraption && storedView()) || '#/';

/** In Citadel: mark the view showing (Citadel or a framed contraption), and point Citadel's entry back at its last own view. */
function syncRail() {
  if (inContraption || !nav) return;
  const now = showing();
  // Not a share's address (#/share?…), which only passes through on its way to a frame.
  if (!now && !location.hash.startsWith('#/share') && lastView !== (lastView = location.hash || '#/')) {
    // never a bare root: that link would reload Citadel, frames and all
    try {
      sessionStorage.setItem(viewKey, lastView);
      localStorage.setItem(viewKey, lastView);
    } catch {}
  }
  for (const a of /** @type {NodeListOf<HTMLAnchorElement>} */ (nav.querySelectorAll('a[data-app]'))) {
    const here = (a.dataset.app || null) === now;
    a.classList.toggle('current', here);
    if (here) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  /** @type {HTMLAnchorElement} */ (nav.querySelector('a')).href = root.pathname + lastView;
  syncInstall();
}

/** Take the rail away (signing out). */
export function hideRail() {
  shown++;
  // Citadel signing out: the next person starts afresh. Not a framed contraption's rail, which hides itself as it loads.
  if (!inContraption) {
    lastView = '#/';
    try {
      sessionStorage.removeItem(viewKey);
      localStorage.removeItem(viewKey);
    } catch {}
  }
  clearRail();
}

function clearRail() {
  clearTimeout(recheck);
  recheck = 0;
  for (const el of [nav, backdrop, handle]) el?.remove();
  nav = backdrop = handle = null;
  document.documentElement.classList.remove('has-citadel-rail');
  tellFrames();
}

function makeBackdrop() {
  const el = document.createElement('div');
  el.className = 'citadel-rail-backdrop';
  el.hidden = true;
  el.addEventListener('click', closeRail);
  return el;
}

const RECHECK_MS = 15_000;
const ICON_TRIES = 8; // about two minutes: a restart, not an icon that's gone
let recheck = 0; // a timer while an app is greyed out, so it comes back once it's up (#311)
let drawn = ''; // the entries drawn (but which is current, syncRail's), to redraw only when a recheck finds them changed
/** @param {RailItem[]} items */
const entries = (items) => JSON.stringify(items.map(({ current, ...i }) => i));
/** @type {string | null} */
let person = null; // a contraption's page: who is signed in, for Alt+` (appswitch.js)
// Citadel's own answers (drag to reorder) only where Citadel is this page's origin: a contraption's own host can't reach them.
const atCitadel = () => root.origin === location.origin;

/** Each app's own address, https://<name>.<domain>/, from `mine` when Citadel serves apps on their own hosts (APPS_DOMAIN, #827). */
/** @type {Map<string, string>} */
const shortUrls = new Map();
/** @type {Map<string | null | undefined, string>} */
const titles = new Map(); // each app's name to its title, for its menu's "From <app>" line

/**
 * The rail's entries, or null when Citadel didn't answer (no answer, or a 5xx from it or its proxy while it restarts).
 * A contraption's page asks its own host (src/apps.ts kit), which also says who is signed in and where Citadel is.
 */
const fetchItems = async () => {
  try {
    const res = await fetch(inContraption ? '/apps/_citadel/api/mine' : new URL('api/contraptions/mine', root), { headers: { Accept: 'application/json' } });
    if (res.status >= 500) return null;
    // An unread body keeps the request open (a proxy's 401 that never ends): let go of it, so the page can go network-idle.
    if (!res.ok) res.body?.cancel().catch(() => {});
    let mine = res.ok ? await res.json() : [];
    if (inContraption) {
      person = mine?.name ?? null;
      if (mine?.citadel) root = new URL(mine.citadel);
      mine = mine?.apps ?? [];
    }
    shortUrls.clear();
    for (const c of mine ?? []) if (typeof c?.title === 'string') titles.set(c.name, c.title);
    for (const c of mine ?? []) if (c?.url) shortUrls.set(c.name, c.url);
    if (!inContraption) tellFrames(); // a frame that loaded before this answer has no app hosts yet
    // A hide still saving: the rail keeps it, as it does a drop (below).
    for (const c of mine ?? []) if (hiding.has(c.name)) c.hidden = hiding.get(c.name);
    // A drop still saving: the rail keeps it, though this answer may predate it.
    return railItems(dragged ? inOrder(mine, (/** @type {MyContraption} */ c) => c.name, dragged) : mine, showing(), atCitadel() ? root.pathname : root.href, !inContraption);
  } catch {
    return null;
  }
};

/** Ask again soon; an open switcher, a hidden page or no answer (Citadel restarting) waits for the next round. */
function recheckSoon() {
  if (recheck) return;
  recheck = setTimeout(async () => {
    recheck = 0;
    if (!nav) return;
    if (nav.classList.contains('open') || document.hidden) return recheckSoon();
    const mark = shown;
    const items = await fetchItems();
    if (mark !== shown || !nav) return;
    if (!items || nav.classList.contains('open') || entries(items) === drawn) return recheckSoon();
    drawRail(items);
  }, RECHECK_MS);
}

/**
 * An icon that failed (its app restarting): its letter for now, the icon back in place once it loads.
 * @param {HTMLImageElement} pic
 * @param {HTMLElement} tile
 * @param {number} [tries]
 */
function retryIcon(pic, tile, tries = 1) {
  setTimeout(() => {
    if (!tile.isConnected) return;
    const again = Object.assign(new Image(), { alt: '' });
    again.onload = () => tile.isConnected && tile.replaceWith(again);
    again.onerror = () => tries < ICON_TRIES && retryIcon(pic, tile, tries + 1);
    again.src = pic.src;
  }, RECHECK_MS);
}

/** Ask for the rail's entries again and redraw it if they changed: a request's count moved (#2460). Nothing while it's shut away or open. */
export async function refreshRail() {
  if (!nav || host || nav.classList.contains('open')) return;
  const mark = shown;
  const items = await fetchItems();
  if (mark === shown && nav && items && !nav.classList.contains('open') && entries(items) !== drawn) drawRail(items);
}

/** Fetch your contraptions and draw the rail, or take it away when there are none. */
export async function showRail() {
  if (inNativeApp()) {
    hideRail();
    return false;
  } // an app's own shell: no rail, handle or Alt+` switcher
  if (host) {
    // Framed in Citadel: no rail of its own, just the phone's way to Citadel's switcher.
    hideRail();
    addStyles();
    addHandle();
    return false;
  }
  const mark = ++shown;
  const items = await fetchItems();
  if (mark !== shown) return false;
  if (!items) {
    // Citadel restarting: keep the rail drawn and ask again, or with none drawn yet, try the whole show again.
    if (nav) recheckSoon();
    else setTimeout(() => mark === shown && showRail(), RECHECK_MS);
    return !!nav;
  }
  return drawRail(items);
}

let switching = false;
/** A contraption's own page: Alt+` switches apps here too (appswitch.js, served beside this file). */
function startSwitch() {
  if (switching || !inContraption || host || !person) return;
  switching = true;
  import('./appswitch.js').then(
    (m) => m.initAppSwitch(person),
    () => (switching = false),
  );
}

/**
 * @param {RailItem[]} items
 * @returns {boolean}
 */
function drawRail(items) {
  clearRail();
  if (!items.length) return false;
  startSwitch();
  drawn = entries(items);
  if (items.some((i) => i.down)) recheckSoon();
  addStyles();
  nav = document.createElement('nav');
  nav.className = slot ? 'citadel-rail placed' : 'citadel-rail';
  nav.setAttribute('aria-label', 'Apps');
  items.forEach((item, i) => {
    if (i === 1) /** @type {HTMLElement} */ (nav).append(document.createElement('hr'));
    const a = document.createElement('a');
    a.href = item.href;
    a.dataset.app = item.name ?? '';
    if (item.scheme) a.dataset.scheme = String(item.scheme);
    a.hidden = !!item.hidden;
    a.title = item.down ? `${item.title} (unavailable)` : item.requests ? `${item.title} (${item.requests} request${item.requests === 1 ? '' : 's'} for you)` : item.title;
    if (item.current) {
      a.className = 'current';
      a.setAttribute('aria-current', 'page');
    }
    if (item.down) a.classList.add('down');
    const tile = document.createElement('span');
    tile.className = 'tile';
    tile.textContent = item.title.slice(0, 1).toUpperCase();
    /** @type {HTMLElement} */
    let pic = tile;
    if (item.icon) {
      pic = document.createElement('img');
      /** @type {HTMLImageElement} */ (pic).src = item.icon;
      /** @type {HTMLImageElement} */ (pic).alt = '';
      pic.addEventListener(
        'error',
        () => {
          pic.replaceWith(tile);
          retryIcon(/** @type {HTMLImageElement} */ (pic), tile);
        },
        { once: true },
      );
    }
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = item.title;
    a.append(pic, label);
    if (item.requests) {
      const n = document.createElement('span');
      n.className = 'requests';
      n.setAttribute('aria-hidden', 'true'); // the title says it
      n.textContent = item.requests > 9 ? '9+' : String(item.requests);
      a.append(n);
    }
    // Already here: just put the switcher away.
    a.addEventListener('click', (e) => {
      if (a.classList.contains('current')) e.preventDefault();
      closeRail();
      if (e.defaultPrevented) return;
      if (inLayer && layerApp !== undefined && (a.dataset.app || null) === layerApp) {
        e.preventDefault();
        post(framedIn, 'layer-close');
      } else if (inContraption && opensApart(item, installed)) {
        e.preventDefault();
        openLayer(item);
      }
    });
    /** @type {HTMLElement} */ (nav).append(a);
  });
  nav.append(hiddenButton(), installButton());
  syncHidden();
  // Press and hold an app (or drag it with a mouse) to move it; Citadel stays first (#649).
  if (atCitadel()) dragReorder(nav, { items: shownLinks, onDrop: reorderApps });
  syncRail();
  syncInstall();
  if (slot) {
    slot.append(nav);
    return true;
  }
  backdrop = makeBackdrop();
  document.body.append(backdrop, nav);
  document.documentElement.classList.add('has-citadel-rail');
  addHandle();
  tellFrames();
  return true;
}

const appLinks = () => /** @type {HTMLAnchorElement[]} */ ([.../** @type {HTMLElement} */ (nav).querySelectorAll('a[data-app]:not([data-app=""])')]);
const shownLinks = () => appLinks().filter((a) => !a.hidden);
const hiddenLinks = () => appLinks().filter((a) => a.hidden);
/** @type {(string | undefined)[] | null} */
let dragged = null; // the app names of a drop not yet saved
let drops = 0; // counts drops: each saves the whole list, so an older one's Retry has nothing to add

/**
 * Move an app from `from` to `to`: on the rail at once, saved behind; a failed save puts it back.
 * @param {number} from
 * @param {number} to
 */
function reorderApps(from, to) {
  // The hidden ones keep their place after the shown, as hidden schemes do.
  const shown = moved(
    shownLinks().map((a) => a.dataset.app),
    from,
    to,
  );
  const keys = [...shown, ...hiddenLinks().map((a) => a.dataset.app)];
  const drop = ++drops;
  /** @type {(string | undefined)[] | null} */
  let before = null; // the order just before this drop showed, to put back if its save fails
  let stale = false; // a Retry once a newer drop has been made: that one's order stands, so this does nothing
  /** @param {(string | undefined)[]} order */
  const show = (order) => {
    if (!nav) return;
    const end = nav.querySelector('button.hidden-apps');
    for (const a of inOrder(appLinks(), (/** @type {HTMLAnchorElement} */ a) => a.dataset.app, order)) nav.insertBefore(a, end);
    drawn = entries(inOrder(JSON.parse(drawn), (/** @type {RailItem} */ i) => i.name ?? '', ['', ...order]));
  };
  optimistic({
    sets: 'order:apps',
    apply: () => {
      stale = drop !== drops;
      if (stale || !nav) return;
      before = appLinks().map((a) => a.dataset.app);
      show((dragged = keys));
    },
    send: async () => {
      if (stale) return;
      const res = await fetch(new URL('api/me/order/apps', root), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys }) });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? `HTTP ${res.status}`);
    },
    undo: () => {
      if (!before) return;
      dragged = null;
      show(before);
    },
    label: 'save the order of your apps',
  }).then(
    () => dragged === keys && (dragged = null),
    () => {},
  );
}

/** @type {Map<string, boolean>} */
const hiding = new Map(); // apps whose hide or way back isn't saved yet
/** @param {string} name */
const linkOf = (name) => (nav ? appLinks().find((a) => a.dataset.app === name) : undefined);

/** Whether you took app `name` off your rail. @param {string} name */
export const appHidden = (name) => !!linkOf(name)?.hidden;

/**
 * Citadel's page: take app `name` off your own rail, or put it back (#3247): at once here, saved behind, and a failed save puts it back.
 * @param {string} name
 * @param {boolean} hidden
 */
export function hideApp(name, hidden) {
  /** @param {boolean} on */
  const show = (on) => {
    const a = linkOf(name);
    if (!a) return;
    const focused = a === document.activeElement;
    a.hidden = on;
    drawn = JSON.stringify(JSON.parse(drawn).map((/** @type {RailItem} */ { hidden: was, ...i }) => ((i.name === name ? on : was) ? { ...i, hidden: true } : i)));
    syncHidden();
    if (on && focused) /** @type {HTMLElement} */ (/** @type {HTMLElement} */ (nav).querySelector('button.hidden-apps')).focus({ preventScroll: true });
  };
  const settled = () => hiding.delete(name);
  optimistic({
    sets: `hidden-app:${name}`,
    apply: () => {
      hiding.set(name, hidden);
      show(hidden);
    },
    send: async () => {
      const res = await fetch(new URL(`api/contraptions/mine/${name}/hidden`, root), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hidden }) });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? `HTTP ${res.status}`);
      if (hiding.get(name) === hidden) settled();
    },
    undo: () => {
      settled();
      show(!hidden);
    },
    label: `${hidden ? 'hide' : 'show'} ${titles.get(name) ?? name}`,
  }).catch(() => {}); // a failure already said so in its toast
}

/** The way back: a button under the apps, there only while you have hidden some, that lists them. */
function hiddenButton() {
  const b = document.createElement('button');
  Object.assign(b, { type: 'button', className: 'hidden-apps', hidden: true });
  b.setAttribute('aria-haspopup', 'menu');
  // A crossed-out eye, drawn here since this file brings no icons.
  b.innerHTML = '<span class="glyph"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6zM4 4l16 16"/></svg></span><span class="label"></span>';
  b.addEventListener('click', () => {
    const at = b.getBoundingClientRect();
    const items = hiddenLinks().map((a) => ({ label: `Show ${a.querySelector('.label')?.textContent}`, icon: '◉', run: () => hideApp(/** @type {string} */ (a.dataset.app), false) }));
    openMenu({ kind: 'Apps', name: 'Hidden from your rail', items, returnTo: b }, at.right, at.top);
  });
  return b;
}

/** Show the button while an app is hidden. Citadel's page only: a contraption's own can't save a way back. */
function syncHidden() {
  const b = /** @type {HTMLButtonElement} */ (/** @type {HTMLElement} */ (nav).querySelector('button.hidden-apps'));
  const n = hiddenLinks().length;
  b.hidden = inContraption || !n;
  b.title = /** @type {HTMLElement} */ (b.querySelector('.label')).textContent = `Hidden apps (${n})`;
}

// Closing: Escape, a swipe back left across it, or a new view in Citadel.
if (typeof document !== 'undefined') {
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Escape' || !nav?.classList.contains('open')) return;
      e.preventDefault();
      e.stopImmediatePropagation(); // just the switcher: a drawer under it stays
      closeRail();
    },
    true,
  );
  /** @type {{ x: number; y: number; open: boolean | undefined } | null} */
  let swipe = null;
  document.addEventListener(
    'touchstart',
    (e) => {
      const t = e.touches[0];
      const open = nav?.classList.contains('open');
      // Open: a drag on it or its backdrop. Shut, in a contraption without drawers.js or a slot: one from the left edge.
      swipe =
        (nav || host) && !nav?.classList.contains('placed') && narrow.matches && e.touches.length === 1 && (open ? /** @type {HTMLElement} */ (nav).contains(/** @type {Node} */ (e.target)) || e.target === backdrop : inContraption && !slot && !edgeTaken && t.clientX <= EDGE)
          ? { x: t.clientX, y: t.clientY, open }
          : null;
    },
    { passive: true },
  );
  document.addEventListener('touchend', (e) => {
    if (!swipe) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - swipe.x;
    const sideways = Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(t.clientY - swipe.y) * 1.2;
    if (sideways && swipe.open && dx < 0) closeRail();
    if (sideways && !swipe.open && dx > 0) openRail();
    swipe = null;
  });
  addEventListener('hashchange', () => {
    closeRail();
    syncRail();
  });
  addEventListener('message', (e) => {
    const d = e.data;
    if (!inContraption) {
      // Citadel: a framed contraption's rail.js lends Citadel's rail through these.
      const frame = frameEls().find((f) => f.contentWindow === e.source);
      if (isMessage(e, frame?.contentWindow)) {
        const name = /** @type {HTMLIFrameElement} */ (frame).dataset.app;
        if (d.type === 'hello') {
          if (name && typeof d.installed === 'boolean' && d.installed !== knownInstalled(name)) {
            markInstalled(name, d.installed);
            syncInstall();
          }
          tellFrames([e.source]);
        } else if (d.type === 'rail') d.open ? openRail() : closeRail();
        else if (d.type === 'go-url' && typeof d.url === 'string') {
          if (classifyLink(d.url, location.href, { own: ownHosts(), apps: appHosts(), domain: appsDomain() }).kind === 'window') location.assign(d.url);
        } else if (d.type === 'app' && typeof d.url === 'string') {
          const link = appLink(d.url, location.href, ownHosts(), appHosts());
          if (link) location.hash = appHash(link); // core.js's route checks the path again
        }
      } else if (inLayer && isMessage(e, framedIn)) {
        if (d.type === 'away') return putAway(true);
        // Citadel's page in a contraption's installed window: which contraption is under it, and where to go.
        const app = d.app === null || (typeof d.app === 'string' && /^[a-z0-9-]+$/.test(d.app)) ? d.app : undefined;
        if (app === undefined) return;
        if (d.type === 'layer') layerApp = app;
        else if (d.type === 'go') {
          const was = location.hash;
          location.hash = app ? `#/apps/${app}` : lastView;
          putAway(false, location.hash === was); // elsewhere, the route says so once the new view is up
        }
      }
    } else if (host && isMessage(e, framedIn) && d.type === 'points') {
      hostPoints = Array.isArray(d.points) ? d.points.filter((/** @type {Record<string, unknown> | null} */ x) => typeof x?.key === 'string' && typeof x.label === 'string') : [];
    } else if (host && isMessage(e, framedIn) && d.type === 'state') {
      // A framed contraption: Citadel's rail and window, as Citadel says.
      hostState = {
        hasRail: !!d.hasRail,
        own: Array.isArray(d.own) ? d.own.filter((/** @type {unknown} */ x) => typeof x === 'string') : [],
        apps: d.apps && typeof d.apps === 'object' ? d.apps : {},
        domain: typeof d.domain === 'string' ? d.domain : null,
        title: typeof d.title === 'string' ? d.title : null,
        desktop: !!d.desktop,
      };
      if (narrow.matches !== !!d.narrow) {
        narrow.matches = !!d.narrow;
        narrow.dispatchEvent(new Event('change'));
      }
      reportBar();
    } else if (host && isMessage(e, framedIn) && d.type === 'strip') {
      // The title bar strip's room, for a page whose .cui-topbar runs up into it (frames.js fit).
      for (const k of STRIP_VARS) if (Number.isFinite(d.vars?.[k])) document.documentElement.style.setProperty(`--citadel-${k}`, `${d.vars[k]}px`);
    } else if (host && isMessage(e, framedIn) && d.type === 'deployed') {
      // This app's new version is live (frames.js appDeployed): reload where the page is, but never over unsent text by itself.
      if (d.auto && unsentHere()) post(framedIn, 'held');
      else {
        post(framedIn, 'reloading');
        location.reload();
      }
    } else if (!host && layer && isMessage(e, /** @type {HTMLIFrameElement | null | undefined} */ (layer.firstChild)?.contentWindow) && d.type === 'layer-close') closeLayer();
  });
  narrow?.addEventListener('change', () => {
    tellFrames();
    if (host && handle) handle.hidden = !narrow.matches;
    closeRail();
    // Lent out from its slot on a phone: back into the slot on a wide screen.
    if (!narrow.matches && slot && nav && nav.parentElement !== slot) {
      nav.classList.add('placed');
      slot.append(nav);
    }
  });
}

let typedAt = 0;
if (typeof document === 'object' && host)
  for (const t of ['input', 'keydown'])
    document.addEventListener(
      t,
      () => {
        typedAt = Date.now();
      },
      true,
    );
const TYPING_MS = 5000; // as Citadel's own reload waits (core.js QUIET_MS)
const TEXT_FIELDS = 'textarea, input:not([type]), input[type=text], input[type=search], input[type=email], input[type=url], input[type=tel], input[type=number], [contenteditable]:not([contenteditable=false])';
/**
 * Whether reloading this framed page would lose something typed (#1690): typing in the last few seconds, or a text field
 * changed from what it loaded with (emptied too). A field the page fills in itself counts too, so that one gets the offer, not a reload.
 * What only the page knows (#1939: a message still being sent, files waiting in a tray) it says by cancelling
 * citadel-before-reload, as ui/composer.js does for its boxes.
 */
function unsentHere() {
  if (Date.now() - typedAt < TYPING_MS) return true;
  if (!document.dispatchEvent(new CustomEvent('citadel-before-reload', { cancelable: true }))) return true;
  return /** @type {HTMLInputElement[]} */ ([...document.querySelectorAll(TEXT_FIELDS)]).some((el) => (el.isContentEditable ? el.textContent.trim() !== '' : el.value !== el.defaultValue));
}

const STRIP_VARS = ['strip-h', 'strip-start', 'strip-end', 'strip-row', 'safe-top'];
// What counts as a control on the bar (base.css's no-drag list): the window's drag regions leave holes over these.
const CONTROLS = 'a, button, input, select, textarea, summary, label, [tabindex]';
/** @type {Element | null | undefined} */
let watchedBar;
let barQueued = false;

/**
 * A framed contraption: tell Citadel about this page's .cui-topbar (frames.js fit): where it and its controls are, its
 * colour and the page's title, again whenever it changes, so Citadel can fit it to the title bar strip.
 * shortcut: a bar drawn after the page's load without a resize counts from the next resize or Citadel state; observe the body if one does.
 */
function reportBar() {
  const bar = document.querySelector('.cui-topbar');
  /** @param {Element} el */
  const box = (el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  };
  // A modal dialog over the bar (#772): its backdrop's colour, so Citadel stops dragging by the bar and tints the strip under it.
  const modal = document.querySelector(':modal');
  post(framedIn, 'bar', {
    title: document.title,
    bar: bar ? box(bar) : null,
    controls: bar ? [...bar.querySelectorAll(CONTROLS)].filter((el) => el.getClientRects().length).map(box) : [],
    color: bar ? getComputedStyle(bar).backgroundColor : null,
    backdrop: modal ? getComputedStyle(modal, '::backdrop').backgroundColor : null,
  });
  if (watchedBar === undefined) {
    // From the first report, with or without a bar: a page may add its bar as it narrows (ToC's phone header).
    document.addEventListener('scroll', reportSoon, { capture: true, passive: true });
    addEventListener('resize', reportSoon);
    document.fonts?.ready.then(reportSoon);
    // A dialog opening or closing (showModal and close set and clear its open attribute).
    new MutationObserver(reportSoon).observe(document.documentElement, { subtree: true, attributeFilter: ['open'] });
  }
  if (bar === watchedBar) return;
  watchedBar = bar;
  if (!bar) return;
  new MutationObserver(reportSoon).observe(bar, { subtree: true, childList: true, attributes: true, characterData: true });
  new ResizeObserver(reportSoon).observe(bar);
}

function reportSoon() {
  if (barQueued) return;
  barQueued = true;
  requestAnimationFrame(() => {
    barQueued = false;
    reportBar();
  });
}

/** A framed contraption: Alt+` and the keys that follow while Alt is held are Citadel's switcher's (appswitch.js), so they go to it. */
function forwardKeys() {
  let switching = false;
  /** @param {KeyboardEvent} e */
  const on = (e) => {
    if (!switching && !(e.type === 'keydown' && e.code === 'Backquote' && e.altKey && !e.ctrlKey && !e.metaKey)) return;
    if (!switching && document.querySelector('dialog:modal')) return;
    switching = !(e.type === 'keyup' && !e.altKey);
    e.preventDefault();
    e.stopPropagation();
    const { type, code, key, altKey, shiftKey, ctrlKey, metaKey, isComposing } = e;
    post(framedIn, 'key', { event: { type, code, key, altKey, shiftKey, ctrlKey, metaKey, isComposing } });
  };
  addEventListener('keydown', on, true);
  addEventListener('keyup', on, true);
  addEventListener('blur', () => {
    switching = false;
    post(framedIn, 'blur');
  });
}

/**
 * The switcher as a list (a phone, or a wide slot), for the rail matched by `r`.
 * @param {string} r
 */
const list = (r) => `
  ${r} { align-items: stretch; gap: 6px;
    padding: calc(14px + var(--top-inset, env(safe-area-inset-top, 0px))) 12px calc(14px + env(safe-area-inset-bottom, 0px)) calc(12px + env(safe-area-inset-left, 0px)); }
  ${r} :is(a, button) { width: auto; height: auto; padding: 10px; gap: 12px; justify-content: flex-start; border-radius: 10px; }
  ${r} a.current { box-shadow: none; background: #3b3631; font-weight: 600; }
  ${r} :is(img, .tile, .glyph) { width: 36px; height: 36px; opacity: 1; }
  ${r} .label { position: static; width: auto; height: auto; clip-path: none; overflow: hidden; text-overflow: ellipsis; }
  ${r} hr { width: auto; margin: 4px 10px; }`;

// A constructed sheet, since Citadel's Content-Security-Policy (and maybe a contraption's) refuses inline <style>.
/** @type {CSSStyleSheet | null} */
let sheet = null;
function addStyles() {
  if (sheet) return;
  sheet = new CSSStyleSheet();
  sheet.replaceSync(`
html.has-citadel-rail { --citadel-rail: calc(56px + env(safe-area-inset-left, 0px)); padding-left: var(--citadel-rail); }
.citadel-rail { position: fixed; top: 0; bottom: 0; left: 0; z-index: 50; box-sizing: border-box; width: var(--citadel-rail);
  display: flex; flex-direction: column; align-items: center; gap: 10px; overflow-y: auto; margin: 0;
  padding: calc(10px + var(--top-inset, env(safe-area-inset-top, 0px))) 0 calc(10px + env(safe-area-inset-bottom, 0px)) env(safe-area-inset-left, 0px);
  background: #2a2622; color: #f4efe9; font: 15px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; }
@media (prefers-color-scheme: dark) { .citadel-rail { background: #0f0e0d; border-right: 1px solid #34322e; } }
.citadel-rail :is(a, button) { flex: none; box-sizing: border-box; width: 42px; height: 42px; padding: 4px; border-radius: 12px;
  display: flex; align-items: center; justify-content: center; color: inherit; text-decoration: none; -webkit-tap-highlight-color: transparent; }
.citadel-rail a.current { box-shadow: inset 0 0 0 2px #fff; }
.citadel-rail :is(a, button):focus-visible { outline: 2px solid #fb923c; outline-offset: 1px; }
.citadel-rail img, .citadel-rail .tile { flex: none; width: 34px; height: 34px; border-radius: 9px; opacity: 0.65; }
.citadel-rail .tile { display: flex; align-items: center; justify-content: center; background: #5a534c; font-weight: 650; }
.citadel-rail a:is(.current, :hover, :focus-visible) :is(img, .tile) { opacity: 1; }
.citadel-rail a.down .tile { opacity: 0.35; }
.citadel-rail a { position: relative; }
.citadel-rail .requests { position: absolute; top: 0; right: 0; min-width: 16px; height: 16px; padding: 0 4px; box-sizing: border-box; border-radius: 8px;
  background: #dc2626; color: #fff; font: 700 10px/16px system-ui, sans-serif; text-align: center; pointer-events: none; }
.citadel-rail a.reorder-dragging { background: #3a3530; }
.citadel-rail a.reorder-dragging :is(img, .tile) { opacity: 1; }
.citadel-rail .label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.citadel-rail :is(a, button)[hidden] { display: none; }
.citadel-rail button.install { margin-top: auto; }
.citadel-rail button { border: 0; background: none; font: inherit; text-align: start; cursor: pointer; }
.citadel-rail .glyph { flex: none; width: 34px; height: 34px; display: flex; align-items: center; justify-content: center; opacity: 0.65; }
.citadel-rail button:is(:hover, :focus-visible) .glyph { opacity: 1; }
.citadel-rail hr { flex: none; width: 26px; border: 0; border-top: 1px solid #5a534c; margin: 2px 0; }
.citadel-rail-backdrop, .citadel-rail-handle { display: none; }
.citadel-rail-hint { position: fixed; z-index: 60; left: calc(var(--citadel-rail, 0px) + 12px); bottom: calc(16px + env(safe-area-inset-bottom, 0px));
  box-sizing: border-box; max-width: min(340px, calc(100vw - 24px)); padding: 10px 14px; border-radius: 10px;
  background: #2a2622; color: #f4efe9; box-shadow: 0 4px 18px rgb(0 0 0 / 0.3); font: 15px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; }
@media ${NARROW} { .citadel-rail-hint { left: 12px; } }
.citadel-layer { position: fixed; inset: 0; z-index: 2147483000; background: Canvas; }
.citadel-layer[hidden] { display: none; }
.citadel-layer iframe { display: block; width: 100%; height: 100%; border: 0; }
.citadel-rail-handle[hidden] { display: none !important; }
/* Placed in a contraption's slot: it fills the slot, and the slot's width picks column or list below. */
.citadel-rail.placed { position: static; width: auto; min-height: 100%; height: 100%; z-index: auto; visibility: visible; transform: none; box-shadow: none; transition: none; }
@container (min-width: 120px) { ${list('.citadel-rail.placed')} }
@media ${NARROW} {
  html.has-citadel-rail { padding-left: 0; }
  .citadel-rail:not(.placed) { width: min(86vw, 340px); visibility: hidden; transform: translateX(-100%);
    box-shadow: 0 0 24px rgb(0 0 0 / 0.3); transition: transform 0.25s cubic-bezier(0.2, 0.8, 0.2, 1), visibility 0.25s; overscroll-behavior: contain; }
  .citadel-rail.open { visibility: visible; transform: none; }
  ${list('.citadel-rail:not(.placed)')}
  .citadel-rail-backdrop:not([hidden]) { display: block; position: fixed; inset: 0; z-index: 49; background: rgb(0 0 0 / 0.4); touch-action: none; }
  .citadel-rail-handle { display: block; position: fixed; top: 50%; left: env(safe-area-inset-left, 0px); z-index: 48; width: 1.1rem; height: 4rem; margin-top: -2rem;
    padding: 0; border: 0; background: none; cursor: pointer; -webkit-tap-highlight-color: transparent; }
  .citadel-rail-handle::before { content: ''; position: absolute; top: 0.6rem; bottom: 0.6rem; left: 3px; width: 4px; border-radius: 999px; background: #8a847c; opacity: 0.6; }
}
@media (prefers-reduced-motion: reduce) { .citadel-rail { transition: none; } }`);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
}

// Links: Citadel's own pages act on a click; a framed contraption sends the address up to Citadel.
if (typeof document !== 'undefined' && !inContraption) {
  mountLinkHandler({
    own: ownHosts,
    apps: appHosts,
    domain: appsDomain,
    self: () => null,
    openWindow: (/** @type {string} */ url) => location.assign(url),
    openApp: (/** @type {{ name: string; to: string }} */ link) => {
      location.hash = appHash(link);
    },
  });
}
if (typeof document !== 'undefined' && host) {
  // classifyLink (extlinks.js) decides, from this page's own app and Citadel's lists as they are: never trimmed here.
  mountLinkHandler({
    own: () => hostState.own,
    apps: () => hostState.apps,
    domain: () => hostState.domain,
    self: showing,
    openWindow: (/** @type {string} */ url) => post(framedIn, 'go-url', { url }),
    openApp: (/** @type {unknown} */ _link, /** @type {string} */ url) => post(framedIn, 'app', { url }),
  });
}

// An app's own window, no Citadel around it: the same rule.
if (typeof document !== 'undefined' && inContraption && !framedIn) {
  mountLinkHandler({
    own: ownHosts,
    apps: appHosts,
    domain: appsDomain,
    self: () => showing() ?? appHosts()[location.hostname] ?? null,
    openWindow: (/** @type {string} */ url) => location.assign(url),
    openApp: (/** @type {{ name: string; to: string }} */ link) => openLayer({ name: link.name, href: new URL(appHash(link), root).href }),
  });
}

// A framed contraption reports its bar and passes Alt+` on from the start.
if (typeof document !== 'undefined' && host) {
  reportBar();
  forwardKeys();
  // Leaving the page: the next one may have no bar (or no rail.js to say so).
  addEventListener('pagehide', () => post(framedIn, 'bar', { title: '', bar: null, controls: [], color: null }));
}

// The right-click menu on an app's page (app-menu.js): Point goes up to Citadel's chat box when it frames the page.
if (typeof document !== 'undefined' && inContraption) {
  mountAppMenu({
    framed: !!host,
    title: () => hostState.title ?? titles.get(showing()) ?? (document.title || 'this app'),
    desktop: () => !!host && hostState.desktop,
    points: () => hostPoints,
    post: (/** @type {string} */ type, /** @type {Record<string, unknown>} */ data) => post(framedIn, type, data),
  });
}

// Last, so the styles above are defined when a framed page draws its handle straight away.
// <html data-citadel-rail="slot">: the contraption calls mountRail itself.
if (typeof document !== 'undefined' && inContraption && document.documentElement.dataset.citadelRail !== 'slot') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', showRail);
  else showRail();
}
