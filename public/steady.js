// A redraw of a list leaves you where you were (#3158). The lists swap their rows for new ones on every minion's news:
// the keyboard's place went with the old row, and a row leaving or joining above moved another one under the pointer.
// Rows and buttons it follows carry a data-id.

/** @type {{ x: number, y: number, at: number } | null} */
let mouse = null; // where a mouse last moved; a touch has no resting place
/** How far a redraw scrolled a list that was at its top, to put back once the pointer is done there. @type {Map<Element, number>} */
const nudged = new Map();
const POINTING_MS = 2000; // a mouse still this long is parked, not aiming

globalThis.document?.addEventListener(
  'pointermove',
  (e) => {
    if (e.pointerType !== 'mouse') return;
    mouse = { x: e.clientX, y: e.clientY, at: performance.now() };
    for (const [box, top] of nudged) {
      if (box.contains(/** @type {Node} */ (e.target))) continue;
      if (box.scrollTop <= top) box.scrollTop = 0;
      nudged.delete(box);
    }
  },
  { capture: true, passive: true },
);

/** @param {Element} el @returns {Element} what scrolls it: the nearest scroller, else the page */
function scrollerOf(el) {
  for (let at = /** @type {Element | null} */ (el); at && at !== document.body; at = at.parentElement) if (/auto|scroll/.test(getComputedStyle(at).overflowY)) return at;
  return /** @type {Element} */ (document.scrollingElement);
}

/** A pinned minion has two rows, so its pin's is a key of its own. @param {Element} el */
const keyOf = (el) => `${el.closest('.g-pinned') ? 'pin' : ''}${/** @type {HTMLElement} */ (el).dataset.id}`;
/** @param {Element} root */
const keyed = (root) => /** @type {NodeListOf<HTMLElement>} */ (root.querySelectorAll('[data-id]'));

/**
 * Redraw `root` and keep the keyboard's place in it and what is on screen: the row under a moving mouse, or the first ones in
 * sight when it is scrolled. At its top with no one pointing, news shows on top as before.
 * @param {Element} root @param {() => void} draw
 */
export function steady(root, draw) {
  const refocus = keepFocus();
  const settle = keepPlace(root);
  draw();
  settle();
  refocus();
}

function keepFocus() {
  const was = document.activeElement;
  if (!was || was === document.body) return () => {};
  const item = was.closest('[data-id]');
  const key = item && keyOf(item);
  const kind = `${was.localName}${was.classList.length ? `.${CSS.escape(was.classList[0])}` : ''}`;
  const nth = item ? [...item.querySelectorAll(kind)].indexOf(was) : 0;
  /** @type {Element[]} */
  const above = [];
  for (let at = was.parentElement; at; at = at.parentElement) above.push(at);
  return () => {
    if (was.isConnected || document.activeElement !== document.body) return;
    const host = above.find((el) => el.isConnected);
    const now = key ? [...(host ? keyed(host) : [])].find((el) => keyOf(el) === key) : host;
    const el = item === was ? now : now?.querySelectorAll(kind)[nth];
    /** @type {HTMLElement | undefined} */ (el)?.focus({ preventScroll: true });
  };
}

/** @param {Element} root */
function keepPlace(root) {
  const none = () => {};
  if (!root.isConnected) return none;
  const box = scrollerOf(root);
  const over = mouse && performance.now() - mouse.at < POINTING_MS ? document.elementFromPoint(mouse.x, mouse.y) : null;
  const pointing = !!over && root.contains(over);
  const atTop = box.scrollTop <= (nudged.get(box) ?? 0);
  if (atTop && !pointing) {
    return () => {
      if (nudged.delete(box)) box.scrollTop = 0;
    };
  }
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
    if (!by) return;
    box.scrollTop += by;
    if (atTop) nudged.set(box, box.scrollTop);
  };
}
