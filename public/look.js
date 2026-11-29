// Citadel's look for its own pages (#1068, Josh picked "Rows that open" with the card take's colour): the parts a page
// builds its first look from, beside settingsRow in settings.js. The rules for using them: .claude/rules/citadel-look.md;
// their styles: settings.css, "Citadel's look".
import { ago, api, h, pacificClock } from './base.js';
import { shortSpan } from './releasemath.js';
import { optimistic } from './ui/optimistic.js';
import { waitsChip, waitsNext, waitsWhy, yoursToGive } from './waits-on.js';
/** @import { Child } from './base.js' */
/** @import { AttentionItem } from './types/ci.js' */

/** A scheme's hue, "1" to "6" (--cat-N), from its name, so a scheme is the same colour on every page. @param {string} name */
export function schemeHue(name) {
  let n = 0;
  for (const c of String(name)) n = (n * 31 + c.charCodeAt(0)) >>> 0;
  return String((n % 6) + 1);
}

/** A scheme's name (or an app's, in its scheme's hue) as a square tag. @param {string} scheme @param {string} [label] */
export const schemeTag = (scheme, label = scheme) => h('span', { class: 'scheme-tag', 'data-cat': schemeHue(scheme), title: label }, label);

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

const shownAll = new Set();

/**
 * A long list cut to its first `n`, with a "Show all" toggle under it. `wrap(items)` builds the list (a table, a
 * box of rows) from the items shown. The choice is kept by `key` across a page's redraws.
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
/** @param {{ key: string, items: Child[], n?: number, noun?: string, wrap?: (xs: Child[]) => Element }} list */
export function showFirst({ key, items, n = 5, noun = 'rows', wrap = (xs) => h('div', { class: 'hue-rows' }, ...xs) }) {
  const box = h('div', { class: 'show-first' });
  const draw = () => {
    const all = shownAll.has(key) || items.length <= n + 1; // never hide just one
    box.replaceChildren(
      wrap(all ? items : items.slice(0, n)),
      ...(items.length > n + 1
        ? [
            h(
              'button',
              {
                type: 'button',
                class: 'show-more',
                'aria-expanded': String(all),
                onclick: () => {
                  if (shownAll.has(key)) shownAll.delete(key);
                  else shownAll.add(key);
                  draw();
                  /** @type {HTMLButtonElement | null} */ (box.querySelector('.show-more'))?.focus();
                },
              },
              all ? `Show the first ${n} only` : `Show all ${items.length} ${noun}`,
            ),
          ]
        : []),
    ); // replaceChildren writes a null as "null"
  };
  draw();
  return box;
}

// ---------- the attention strip (#2353; Cara, 2026-11-28, #2344's board B: "A strip on top of every page") ----------
// What on this page needs a person or is stuck, with its fix, then what is moving with a live bar, and the calm card
// when nothing needs them anywhere. Its items are /api/attention's (src/attention.ts); quiet ones stay in the page's rows.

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
 * done line), its moving ones, the other pages' you and stuck items not shown here, and whether nothing needs a person
 * anywhere in the scope (the calm card). Fixes no read lists any more, or that a read still lists after 5 minutes, drop.
 * A done line stays on the page and scheme its fix was pressed for (`scope`: the scheme shown, or 'all').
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
  return { here, open: open.length, moving: items.filter((i) => i.group === 'moving' && i.pages.includes(page)), also, done, calm: !items.some((i) => loud(i) && !fixes.has(i.id)) };
}

/** A moving item's bar: how far from `since` to its eta (held under 95% till it's gone), or null with no eta. @param {AttentionItem} i @param {number} now */
export const movingFrac = (i, now) => (i.eta != null && i.eta > i.waitsOn.since ? Math.min(0.95, Math.max(0, (now - i.waitsOn.since) / (i.eta - i.waitsOn.since))) : null);

/** A moving item's time on its right: what's left ("~8m"), "any moment" past it, or how long so far with no eta. @param {AttentionItem} i @param {number} now */
export const movingTime = (i, now) => (i.eta == null ? `${shortSpan(now - i.waitsOn.since)} so far` : i.eta > now ? `~${shortSpan(i.eta - now)}` : 'any moment');

/** @param {HTMLElement} row @param {AttentionItem} i @param {number} now */
function tickMoving(row, i, now) {
  const frac = movingFrac(i, now);
  /** @type {HTMLElement} */ (row.querySelector('.attn-time')).textContent = movingTime(i, now);
  const bar = /** @type {HTMLElement} */ (row.querySelector('.attn-bar'));
  bar.classList.toggle('loose', frac == null);
  if (frac != null) /** @type {HTMLElement} */ (bar.firstChild).style.setProperty('--pct', `${(Math.max(frac, 0.02) * 100).toFixed(1)}%`);
}

/** The moving rows on screen, ticked every 5 s while any shows: their bars and times are live between reads. @type {Map<HTMLElement, AttentionItem>} */
const ticking = new Map();
/** @type {ReturnType<typeof setInterval> | null} */
let ticker = null;
/** @param {HTMLElement} row @param {AttentionItem} i */
function keepTicking(row, i) {
  ticking.set(row, i);
  ticker ??= setInterval(() => {
    const now = Date.now();
    for (const [el, x] of ticking) if (el.isConnected) tickMoving(el, x, now);
    // A row drawn but not yet placed stays a moment; one gone from the page for good leaves.
    for (const [el] of ticking) if (!el.isConnected && !el.dataset.fresh) ticking.delete(el);
    for (const [el] of ticking) delete el.dataset.fresh;
    if (!ticking.size && ticker) {
      clearInterval(ticker);
      ticker = null;
    }
  }, 5_000);
}

/**
 * The strip: the calm card when nothing needs the viewer in this scope, then a box with its header (how many here are for
 * you, how many move, links to the other pages' items), its you and stuck items each with the waits-on chip, its next
 * step and its fix, and its moving items as rows with a live bar. A fix that posts turns into its green done line at
 * once while the request runs; a failure brings the item back with a toast and Retry (optimistic). A fix that opens a
 * card or a page is a link.
 * @param {{ items: AttentionItem[], page: StripPage, name: (scheme: number) => string, member?: (scheme: number) => boolean, also?: (page: StripPage, items: AttentionItem[]) => string | null, lastLive?: number | null, nextCheck?: number | null, scope?: number | 'all', redraw: () => void, now?: number }} o
 */
export function attentionStrip({ items, page, scope = 'all', name, member = () => false, also = () => null, lastLive = null, nextCheck = null, redraw, now = Date.now() }) {
  const m = stripModel(items, page, now, scope);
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
      { class: 'attn-item', 'data-group': i.group },
      h('div', { class: 'attn-main' }, h('div', { class: 'attn-top' }, tag(i.scheme), h('b', { class: 'attn-what' }, i.what), waitsChip(i.waitsOn, { you, now })), waitsNext(i.waitsOn, { you }), i.alt ? h('div', { class: 'attn-alt' }, `${i.action?.label ?? 'It'} ${i.alt}`) : ''),
      h('div', { class: 'attn-fix' }, fix(i)),
    );
  };

  /** @param {AttentionItem} i */
  const movingRow = (i) => {
    // Its why as a tooltip, with any web address left out of it: the page link, when there is one, is the title itself.
    const why = waitsWhy(i.waitsOn)
      .replace(/\s*\(?https?:\/\/\S+\)?/g, '')
      .trim();
    const href = i.waitsOn.page?.href;
    const what = href ? h('a', { class: 'attn-what', href }, i.what) : h('span', { class: 'attn-what' }, i.what);
    const row = h('div', { class: 'attn-move', title: why, 'data-fresh': '1' }, h('div', { class: 'attn-top' }, tag(i.scheme), what, h('span', { class: 'attn-time' })), h('span', { class: 'attn-bar', 'aria-hidden': 'true' }, h('i')));
    tickMoving(row, i, now);
    keepTicking(row, i);
    return row;
  };

  // `also` gets the items the link counts, so on All it can open the scheme one of them is in.
  const links = m.also.flatMap(({ page: p, n, items: of }, k) => {
    const href = also(p, of);
    const words = `${n} on ${STRIP_WORDS[p]}`;
    return [k ? ', ' : '', href ? h('a', { href }, words) : words];
  });
  const head = h(
    'div',
    { class: 'attn-head' },
    m.open ? toneChip(m.here.some((i) => i.group === 'stuck' && !fixes.has(i.id)) ? 'danger' : 'warn', `${m.open} for you here`) : m.calm ? '' : toneChip('ok', 'Nothing here needs you'),
    m.moving.length ? toneChip('info', `${m.moving.length} moving`) : '',
    links.length ? h('span', { class: 'attn-also' }, 'Also: ', ...links) : '',
  );
  const calm = m.calm
    ? emptyCard(
        'Nothing needs you',
        [m.moving.length ? `${m.moving.length} moving by ${m.moving.length === 1 ? 'itself' : 'themselves'}` : 'nothing moving', lastLive ? `last ship live ${ago(lastLive)}` : '', nextCheck && nextCheck > now ? `the next check at ${pacificClock(nextCheck)}` : ''].filter(Boolean).join(' · '),
      )
    : '';
  const rows = [...m.here.map(itemRow), ...m.done.map(doneLine), ...m.moving.map(movingRow)];
  const box = rows.length || (!m.calm && links.length) ? h('div', { class: 'attn-box' }, head, ...rows) : '';
  return h('section', { class: 'attn-strip', 'aria-label': 'What needs you here' }, calm, box);
}
