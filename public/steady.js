// A redraw of a list leaves you where you were (#3158). The lists swap their rows for new ones on every minion's news:
// the keyboard's place went with the old row, and a row leaving or joining above moved another one under the pointer.
// It follows rows by their data-id, and other things by a data-keep of their own (what else reads data-id takes them for minions).

/** @type {{ x: number, y: number, at: number } | null} */
let mouse = null; // where a mouse last moved; a touch has no resting place
/** Where a redraw scrolled a list that was at its top, to put back once the pointer leaves it. Any other scroll since is the person's own. @type {Map<Element, { top: number, area: Element }>} */
const nudged = new Map();
/** Run each time a redraw has measured, which lays out the whole page, the chat beside the list too. @type {(() => void)[]} */
export const onMeasured = [];
const POINTING_MS = 2000; // a mouse still this long is parked, not aiming

/** @param {Node | null} over what the pointer is on now */
function putBack(over) {
  for (const [box, { top, area }] of nudged) {
    if (area.contains(over)) continue;
    if (box.scrollTop === top) box.scrollTop = 0;
    nudged.delete(box);
  }
}

globalThis.document?.addEventListener(
  'pointermove',
  (e) => {
    if (e.pointerType !== 'mouse') return;
    mouse = { x: e.clientX, y: e.clientY, at: performance.now() };
    putBack(/** @type {Node} */ (e.target));
  },
  { capture: true, passive: true },
);
globalThis.document?.documentElement?.addEventListener('pointerleave', (e) => {
  if (e.pointerType !== 'mouse') return;
  mouse = null;
  putBack(null);
});

/** @param {Element} el @returns {Element} what scrolls it: the nearest box with more than it shows (a mid-width window's sidebar has none), else the page */
function scrollerOf(el) {
  for (let at = /** @type {Element | null} */ (el); at && at !== document.body; at = at.parentElement) if (at.scrollHeight > at.clientHeight && /auto|scroll/.test(getComputedStyle(at).overflowY)) return at;
  return /** @type {Element} */ (document.scrollingElement);
}

/** A pinned minion has two rows, so its pin's is a key of its own. @param {Element} el */
const keyOf = (el) => /** @type {HTMLElement} */ (el).dataset.keep ?? `${el.closest('.g-pinned') ? 'pin' : ''}${/** @type {HTMLElement} */ (el).dataset.id}`;
/** @param {Element} root */
const keyed = (root) => /** @type {NodeListOf<HTMLElement>} */ (root.querySelectorAll('[data-id], [data-keep]'));

/**
 * Redraw `root` and keep the keyboard's place in it and what is on screen: the row under a moving mouse, or the first ones in
 * sight when it is scrolled. At its top with no one pointing, news shows on top as before.
 * @param {Element} root @param {() => void} draw
 */
export function steady(root, draw) {
  const refocus = keepFocus();
  const settle = keepPlace(root);
  for (const told of onMeasured) told();
  draw();
  settle();
  for (const told of onMeasured) told();
  refocus();
}

function keepFocus() {
  const was = document.activeElement;
  if (!was || was === document.body) return () => {};
  const item = was.closest('[data-id], [data-keep]');
  const key = item && keyOf(item);
  const kind = `${was.localName}${was.classList.length ? `.${CSS.escape(was.classList[0])}` : ''}`;
  const nth = item ? [...item.querySelectorAll(kind)].indexOf(was) : 0;
  /** @param {Element} el */
  const says = (el) => `${el.getAttribute('href')} ${el.textContent}`;
  const said = says(was);
  /** @type {Element[]} */
  const above = [];
  for (let at = was.parentElement; at; at = at.parentElement) above.push(at);
  return () => {
    if (was.isConnected || document.activeElement !== document.body) return;
    const host = above.find((el) => el.isConnected);
    if (!host) return;
    const now = key && [...keyed(host)].find((el) => keyOf(el) === key);
    // With no key, only the one that says the same: a guess between two would put the next Enter on the wrong one.
    const same = key ? [] : [...host.querySelectorAll(kind)].filter((el) => says(el) === said);
    const el = !key ? same.length === 1 && same[0] : item === was ? now : now && now.querySelectorAll(kind)[nth];
    if (el) /** @type {HTMLElement} */ (el).focus({ preventScroll: true });
  };
}

/** @param {Element} root */
function keepPlace(root) {
  const none = () => {};
  if (!root.isConnected) return none;
  const box = scrollerOf(root);
  const held = nudged.get(box)?.top === box.scrollTop; // until the pointer leaves, however long it rests: putting it back sooner moves the row under it
  if (!held) nudged.delete(box);
  const over = mouse && (held || performance.now() - mouse.at < POINTING_MS) ? document.elementFromPoint(mouse.x, mouse.y) : null;
  const pointing = !!over && root.contains(over);
  const atTop = held || box.scrollTop <= 0;
  if (atTop && !held && !pointing) return none;
  // Pointing at something else in the same scroller (Needs you, over the minions list): scrolling would move that.
  if (over && !pointing && box.contains(over)) return none;
  const page = box === document.scrollingElement;
  // A phone's panel keeps Needs you and the search box stuck over the rows: sight starts under them.
  const top = Math.max(page ? 0 : box.getBoundingClientRect().top, box.querySelector('.panel-pin')?.getBoundingClientRect().bottom ?? 0);
  const bottom = page ? innerHeight : box.getBoundingClientRect().bottom;
  /** @type {{ key: string, top: number, far: number }[]} */
  const inSight = [];
  for (const el of keyed(root)) {
    const r = el.getBoundingClientRect();
    if (r.top >= bottom) break;
    if (!r.height || r.top < top) continue;
    const y = pointing && mouse ? mouse.y : top;
    inSight.push({ key: keyOf(el), top: r.top, far: Math.max(r.top - y, y - r.bottom, 0) });
  }
  inSight.sort((a, b) => a.far - b.far);
  return () => {
    const now = new Map([...keyed(root)].map((el) => [keyOf(el), el]));
    const shifts = inSight.flatMap(({ key, top }) => {
      const el = now.get(key);
      return el ? [Math.round(el.getBoundingClientRect().top - top)] : [];
    });
    // The nearest row that stayed among its neighbours: one that moved to another section goes alone, and isn't followed there.
    const by = shifts.find((s, i) => !s || shifts.some((other, j) => j !== i && other === s)) ?? shifts[0];
    if (by) box.scrollTop += by;
    if (held || (atTop && by)) nudged.set(box, { top: box.scrollTop, area: page ? (root.closest('.sidebar') ?? root) : box }); // the page is never left
  };
}
