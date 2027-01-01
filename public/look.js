// Citadel's look for its own pages (#1068, Josh picked "Rows that open" with the card take's colour): the parts a page
// builds its first look from, with settingsRow, the row that opens. The rules for using them: .claude/rules/citadel-look.md;
// their styles: settings.css, "Citadel's look".
import { api, h, icon } from './base.js';
import { optimistic } from './ui/optimistic.js';
import { waitsChip, waitsNext, yoursToGive } from './waits-on.js';
/** @import { Child } from './base.js' */
/** @import { AttentionItem } from './types/ci.js' */

/** A scheme's hue, "1" to "6" (--cat-N), from its name, so a scheme is the same colour on every page. @param {string} name */
export function schemeHue(name) {
  let n = 0;
  for (const c of String(name)) n = (n * 31 + c.charCodeAt(0)) >>> 0;
  return String((n % 6) + 1);
}

/** A scheme's name (or an app's, in its scheme's hue) as a square tag. @param {string} scheme @param {string} [label] */
export const schemeTag = (scheme, label = scheme) => h('span', { class: 'scheme-tag', 'data-scheme': scheme, 'data-cat': schemeHue(scheme), title: label }, label);

/** A status as a toned chip: tone is ok, warn, danger, info, violet or neutral (Citadel UI's cui-chip). @param {string} tone @param {Child} text */
export const toneChip = (tone, text) => h('span', { class: 'cui-chip state-chip', 'data-tone': tone }, text);

/**
 * Stat tiles: each [value, label, hue] (hue a data-hue name, running by default); a falsy tile is left out.
 * @param {...([Child, Child, string?] | false | 0 | '' | null | undefined)} tiles
 */
export const statTiles = (...tiles) => h('div', { class: 'stat-tiles' }, .../** @type {[Child, Child, string?][]} */ (tiles.filter(Boolean)).map(([value, label, hue = 'running']) => h('div', { class: 'stat-tile', 'data-hue': hue }, h('b', {}, value), h('span', {}, label))));

/**
 * An item row with a bar in its hue down the left: `lead` (a number or a short word), the text, and `meta` on the
 * right. `hue` is a data-hue name, `cat` a scheme's (schemeHue); `free` draws it dashed and quiet, for an empty slot.
 * @param {{ hue?: string | null, cat?: string | null, lead?: Child, meta?: Child, free?: boolean }} [row]
 * @param {...Child} text
 */
export const hueRow = ({ hue, cat, lead, meta, free } = {}, ...text) =>
  h('div', { class: `hue-row${free ? ' free' : ''}`, 'data-hue': hue, 'data-cat': cat }, lead != null ? h('b', { class: 'hue-row-lead' }, lead) : null, h('span', { class: 'hue-row-text' }, ...text), meta != null ? h('span', { class: 'hue-row-meta' }, meta) : null);

/**
 * An empty state as a card: a mark, what it is, and what would fill it. `hue` defaults to done (green).
 * @param {Child} title
 * @param {Child} [line]
 * @param {{ mark?: string, hue?: string }} [opts]
 */
export const emptyCard = (title, line, { mark = '✓', hue } = {}) => h('div', { class: 'empty-card', 'data-hue': hue }, h('span', { class: 'empty-card-mark', 'aria-hidden': 'true' }, mark), h('div', {}, h('b', {}, title), line ? h('span', {}, line) : null));

/** A bar for `frac` (0 to 1) in --h, beside its words. Its width is set through the CSSOM: the CSP refuses style="". @param {number} frac @param {Child} words */
export function meter(frac, words) {
  const fill = h('i');
  fill.style.setProperty('--pct', `${Math.max(frac > 0 ? 2 : 0, Math.min(100, frac * 100)).toFixed(1)}%`);
  return h('span', { class: 'meter' }, h('span', { class: 'meter-text' }, words), h('span', { class: 'meter-bar', 'aria-hidden': 'true' }, fill));
}

/** Little squares, `on` of `of` filled: slots in use, steps done. @param {number} on @param {number} of */
export const pips = (on, of) => h('span', { class: 'pips', 'aria-hidden': 'true' }, ...Array.from({ length: of }, (_, i) => h('i', { class: i < on ? 'on' : null })));

/** @type {Set<string>} */
const openHelp = new Set();
/**
 * A "?" beside a setting that opens its longer explanation under it, for a click or a tap; `label` says what it explains.
 * It stays open over a page's redraws by `key`.
 * @param {string} key @param {string} label @param {...Child} body
 */
export const moreHelp = (key, label, ...body) =>
  h('details', { class: 'more-help', open: openHelp.has(key), ontoggle: (/** @type {Event} */ e) => openHelp[/** @type {HTMLDetailsElement} */ (e.currentTarget).open ? 'add' : 'delete'](key) }, h('summary', { 'aria-label': label, title: label }, '?'), h('div', { class: 'more-help-body small' }, ...body));

/**
 * A row that opens (#995, Cara picked "Side menu, rows that open"): an icon tile in its own hue, a title, a one-line summary
 * and a chevron; the body (help, field, Save) opens beneath it on a click. Returns the row and its summary line, which its page keeps up to date.
 * @param {{ icon?: string, hue?: string | null, title: Child, summary?: Child, open?: boolean, key?: string | null, part?: string | null }} row
 * @param {...Child} body
 * @returns {[HTMLDetailsElement, HTMLSpanElement]}
 */
export function settingsRow({ icon: ic, hue, title, summary = '', open = false, key, part }, ...body) {
  const sum = h('span', { class: 'settings-row-sum' }, summary);
  // `key`: a page that redraws (the CI page, every few seconds) keeps a row open that a person opened (#1068).
  // `part`: its name for "show me where" links (#1122, src/show-parts.ts).
  const row = h(
    'details',
    { class: 'settings-row', 'data-hue': hue, 'data-part': part ?? null, open: key && openRows.has(key) ? openRows.get(key) : open, ontoggle: key ? (/** @type {Event} */ e) => openRows.set(key, /** @type {HTMLDetailsElement} */ (e.currentTarget).open) : null },
    h('summary', {}, h('span', { class: 'settings-tile' }, icon(ic)), h('span', { class: 'settings-row-text' }, h('span', { class: 'settings-row-title' }, title), sum), h('span', { class: 'settings-row-chev' }, icon('forward'))),
    h('div', { class: 'settings-row-body' }, ...body),
  );
  return [row, sum];
}

/** @type {Map<string, boolean>} */
const openRows = new Map(); // a keyed row's open state, by key
/** Have a keyed row open at its next draw, for a link to something inside it. @param {string} key */
export const openSettingsRow = (key) => void openRows.set(key, true);

/** @type {Map<string, number>} */
const shownOf = new Map(); // how many rows a list shows past its first few, by key
/** Rows one press adds: a year of them drawn at once freezes the tab (#3110). */
const SHOW_STEP = 200;

/**
 * A long list cut to its first `n`, with a "Show all" toggle under it (200 more a press, when there are more than that).
 * `wrap(items)` builds the list (a table, a box of rows) from the items shown. How far it is open is kept by `key` across a
 * page's redraws. With `row`, `items` are the data and only the shown ones are built: a list that grows with time passes it.
 * @template T
 * @overload
 * @param {{ key: string, items: T[], n?: number, noun?: string, row: (x: T) => Child, wrap?: (xs: Child[]) => Element }} list
 * @returns {HTMLDivElement}
 */
/**
 * @template T
 * @overload
 * @param {{ key: string, items: T[], n?: number, noun?: string, wrap: (xs: T[]) => Element }} list
 * @returns {HTMLDivElement}
 */
/**
 * @overload
 * @param {{ key: string, items: Child[], n?: number, noun?: string }} list
 * @returns {HTMLDivElement}
 */
/** @param {{ key: string, items: Child[], n?: number, noun?: string, row?: (x: unknown) => Child, wrap?: (xs: Child[]) => Element }} list */
export function showFirst({ key, items, n = 5, noun = 'rows', row, wrap = (xs) => h('div', { class: 'hue-rows' }, ...xs) }) {
  const box = h('div', { class: 'show-first' });
  const draw = () => {
    const most = items.length <= n + 1 ? items.length : (shownOf.get(key) ?? n); // never hide just one
    const left = Math.max(0, items.length - most);
    const cut = items.slice(0, most);
    box.replaceChildren(
      wrap(row ? cut.map(row) : cut),
      ...(items.length > n + 1
        ? [
            h(
              'button',
              {
                type: 'button',
                class: 'show-more',
                'aria-expanded': String(!left),
                onclick: () => {
                  if (left) shownOf.set(key, most + SHOW_STEP);
                  else shownOf.delete(key);
                  draw();
                  /** @type {HTMLButtonElement | null} */ (box.querySelector('.show-more'))?.focus();
                },
              },
              !left ? (n === 1 ? 'Show the latest only' : `Show the first ${n} only`) : left > SHOW_STEP ? `Show ${SHOW_STEP} more of ${left} ${noun}` : `Show all ${items.length} ${noun}`,
            ),
          ]
        : []),
    ); // replaceChildren writes a null as "null"
  };
  draw();
  return box;
}

// ---------- the attention strip (#2353; Cara, 2026-11-28, #2344's board B: "A strip on top of every page") ----------
// What on this page needs a person or is stuck, with its fix, and nothing else (Cara, 2026-11-29, #2377: "dont need a
// "nothing needs you" if something needs me, put it there, otherwise nothing"): no calm card, and no moving rows, whose
// work shows where it lives (Releases' next release, CI's runners, Machines' jobs). Its items are /api/attention's
// (src/attention.ts); quiet and moving ones stay in the page's rows.

/** @typedef {'releases' | 'ci' | 'status' | 'machines'} StripPage */
const STRIP_PAGES = /** @type {StripPage[]} */ (['releases', 'ci', 'status', 'machines']);
/** Each page's name in the strip's "Also" links. */
export const STRIP_WORDS = { releases: 'Releases', ci: 'CI', status: 'Status', machines: 'Machines' };

/** A fix pressed here, by item id: its line shows green at once and until the item leaves the read (or 5 min pass). @type {Map<string, { label: string, what: string, scheme: number, pages: StripPage[], at: number }>} */
const fixes = new Map();
/** Notes a fix pressed for item `i`, under `label` ("Resume dragonbox"): its done line shows on the pages and scheme `i` is on. @param {AttentionItem} i @param {string} label @param {number} [at] */
export const noteFix = (i, label, at = Date.now()) => void fixes.set(i.id, { label, what: i.what, scheme: i.scheme, pages: i.pages, at });
const FIX_HOLDS_MS = 5 * 60_000;

/** @param {AttentionItem} i */
const loud = (i) => i.group === 'you' || i.group === 'stuck';

/** A page's own you and stuck items not yet fixed here: its tab's badge. @param {AttentionItem[]} items @param {StripPage} page */
export const stripCount = (items, page) => items.filter((i) => loud(i) && i.pages.includes(page) && !fixes.has(i.id)).length;

/**
 * What a page's strip shows, from every item in its scope: its you and stuck items (a fixed one stays, drawn as its
 * done line) and the other pages' you and stuck items not shown here. `shown` is false when that is nothing: then the
 * strip draws nothing at all. Fixes no read lists any more, or that a read still lists after 5 minutes, drop. A done
 * line stays on the page and scheme its fix was pressed for (`scope`: the scheme shown, or 'all').
 * @param {AttentionItem[]} items @param {StripPage} page @param {number} [now] @param {number | 'all'} [scope]
 */
export function stripModel(items, page, now = Date.now(), scope = /** @type {number | 'all'} */ ('all')) {
  for (const [id, f] of fixes) {
    const listed = items.some((i) => i.id === id);
    if ((!listed && now - f.at > 60_000) || (listed && now - f.at > FIX_HOLDS_MS)) fixes.delete(id);
  }
  const here = items.filter((i) => loud(i) && i.pages.includes(page));
  const open = here.filter((i) => !fixes.has(i.id));
  const also = STRIP_PAGES.filter((p) => p !== page)
    .map((p) => {
      const of = items.filter((i) => loud(i) && !fixes.has(i.id) && i.pages.includes(p) && !i.pages.includes(page));
      return { page: p, n: of.length, items: of };
    })
    .filter((x) => x.n);
  const done = [...fixes].filter(([id, f]) => !here.some((i) => i.id === id) && f.pages.includes(page) && (scope === 'all' || f.scheme === scope)).map(([id, f]) => ({ id, ...f }));
  return { here, open: open.length, also, done, shown: here.length + also.length + done.length > 0 };
}

/**
 * The strip: nothing at all unless something needs the viewer. Then a box with its header (how many here are for you,
 * links to the other pages' items) and its you and stuck items, each with the waits-on chip, its next step and its fix.
 * A fix that posts turns into its green done line at once while the request runs; a failure brings the item back with
 * a toast and Retry (optimistic). A fix that opens a card or a page is a link.
 * @param {{ items: AttentionItem[], page: StripPage, name: (scheme: number) => string, member?: (scheme: number) => boolean, also?: (page: StripPage, items: AttentionItem[]) => string | null, scope?: number | 'all', redraw: () => void, now?: number }} o
 */
export function attentionStrip({ items, page, scope = 'all', name, member = () => false, also = () => null, redraw, now = Date.now() }) {
  const m = stripModel(items, page, now, scope);
  const section = h('section', { class: 'attn-strip', 'aria-label': 'What needs you here' });
  if (!m.shown) return section;
  const tag = (/** @type {number} */ id) => schemeTag(name(id));
  /** @param {{ label: string, what: string, scheme: number }} f */
  const doneLine = (f) => h('div', { class: 'attn-done', role: 'status' }, h('span', { class: 'attn-done-mark', 'aria-hidden': 'true' }, '✓'), tag(f.scheme), h('b', {}, `${f.label}: done`), h('span', { class: 'attn-done-what' }, f.what));

  /** @param {AttentionItem} i */
  const fix = (i) => {
    const a = i.action;
    if (!a) return '';
    const cls = `attn-act${i.group === 'you' ? '' : ' secondary'}`;
    if ('href' in a) return h('a', { class: `button ${cls}`, href: a.href }, a.label);
    const who = i.waitsOn.who ? ` ${i.waitsOn.who}` : '';
    const press = () =>
      optimistic({
        key: `attn:${i.id}`,
        label: `${a.label.toLowerCase()}${who}`,
        apply: () => {
          noteFix(i, `${a.label}${who}`);
          redraw();
        },
        send: () => api(a.post, { method: 'POST', body: a.body }),
        undo: () => {
          fixes.delete(i.id);
          redraw();
        },
      });
    return h('button', { type: 'button', class: cls, onclick: press }, a.label);
  };

  /** @param {AttentionItem} i */
  const itemRow = (i) => {
    const f = fixes.get(i.id);
    if (f) return doneLine(f);
    const you = yoursToGive(i.waitsOn, member(i.scheme));
    return h(
      'div',
      { class: 'attn-item', 'data-group': i.group, 'data-key': i.id },
      h('div', { class: 'attn-main' }, h('div', { class: 'attn-top' }, tag(i.scheme), h('b', { class: 'attn-what' }, i.what), waitsChip(i.waitsOn, { you, now })), waitsNext(i.waitsOn, { you }), i.alt ? h('div', { class: 'attn-alt' }, `${i.action?.label ?? 'It'} ${i.alt}`) : ''),
      h('div', { class: 'attn-fix' }, fix(i)),
    );
  };

  // `also` gets the items the link counts, so on All it can open the scheme one of them is in.
  const links = m.also.flatMap(({ page: p, n, items: of }, k) => {
    const href = also(p, of);
    const words = `${n} on ${STRIP_WORDS[p]}`;
    return [k ? ', ' : '', href ? h('a', { href }, words) : words];
  });
  const head = h('div', { class: 'attn-head' }, m.open ? toneChip(m.here.some((i) => i.group === 'stuck' && !fixes.has(i.id)) ? 'danger' : 'warn', `${m.open} for you here`) : '', links.length ? h('span', { class: 'attn-also' }, m.open ? 'Also: ' : 'Needs you: ', ...links) : '');
  section.append(h('div', { class: 'attn-box' }, head, ...m.here.map(itemRow), ...m.done.map(doneLine)));
  return section;
}
