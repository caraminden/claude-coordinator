// How Citadel may use each of your AIs (#2597): Settings → Your account's "Use for automatic code reviews" box on the
// Codex and Gemini cards, and each card's usage ceiling, marked on its usage bars. Each person's own (api/me/ai-use),
// read by their turns at launch and by every start of work on that AI (src/ai-use.ts).
import { api, h } from './base.js';
import { optimistic } from './ui/optimistic.js';

/** @typedef {'codex' | 'gemini'} ReviewAi */
/** @typedef {'claude' | 'codex' | 'gemini'} Ai */
/** @typedef {'session' | 'week' | 'quota'} Ceiling */
/** @typedef {Partial<Record<Ai, { review?: boolean } & Partial<Record<Ceiling, number>>>>} AiUse */

/** @type {AiUse | null} */
let use = null;
/** @type {Promise<AiUse> | null} */
let loading = null;
const load = () =>
  (loading ??= api('api/me/ai-use').then(
    (/** @type {AiUse} */ u) => (use = u),
    (/** @type {Error} */ err) => {
      loading = null;
      throw err;
    },
  ));

const NAMES = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };

/** The review box for one AI: ticked unless the person turned it off. Saves at once; a failed save puts it back with a Retry toast. @param {ReviewAi} ai */
export function reviewBox(ai) {
  const box = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox', disabled: true }));
  const err = h('p', { class: 'cui-notice', 'data-tone': 'danger', role: 'status', hidden: true });
  const sync = () => {
    box.checked = use?.[ai]?.review !== false;
    box.disabled = !use;
  };
  /** Only this box's part of the cache: a failed save of one never puts back another's. @param {boolean} on */
  const set = (on) => {
    const { review: _, ...rest } = use?.[ai] ?? {};
    use = { ...use, [ai]: on ? rest : { ...rest, review: false } };
    if (box.isConnected) sync();
  };
  box.addEventListener('change', () => {
    const on = box.checked;
    optimistic({
      sets: `ai-use:${ai}`,
      apply: () => set(on),
      send: () => api('api/me/ai-use', { method: 'PUT', body: { ai, review: on } }),
      undo: () => set(!on),
      label: `Saving ${NAMES[ai]}'s review setting`,
    }).catch(() => {});
  });
  const show = () => {
    err.hidden = true;
    sync();
  };
  if (use) sync();
  else
    load().then(show, (/** @type {Error} */ e) => {
      err.replaceChildren(`Couldn't load this setting (${e.message}). `, h('button', { type: 'button', class: 'small secondary', onclick: () => load().then(show, () => {}) }, 'Try again'));
      err.hidden = false;
    });
  return h('div', { class: 'codex-override ai-use' }, h('label', { class: 'toggle' }, box, 'Use for automatic code reviews'), err, h('p', { class: 'muted small' }, `Reviews your minions' changes and checks critics' work. Untick to skip ${NAMES[ai]} from your next turn; a turn that runs on ${NAMES[ai]} keeps it.`));
}

/** Each AI's ceilings, their words, and what an empty one means: today's numbers (src/account-pick.ts, the reviews' FULL_PERCENT). */
const FIELDS = /** @type {Record<Ai, [Ceiling, string][]>} */ ({
  claude: [
    ['session', '5-hour'],
    ['week', 'Weekly'],
  ],
  codex: [
    ['session', '5-hour'],
    ['week', 'Weekly'],
  ],
  gemini: [['quota', 'Each quota']],
});
const TODAY = {
  claude: 'Empty: Citadel moves to another account at 90% of a 5-hour window or 97% of a week.',
  codex: 'Empty: reviews and images stop at 80%, and turns run until Codex’s own limit.',
  gemini: 'Empty: reviews stop at 80%, and turns run until Gemini’s own limit.',
};
const PAST = {
  claude: 'Past it on every account, turns go to your API key if you added one, else wait for a reset.',
  codex: 'Past it, Codex turns run on Claude, and reviews and images skip Codex.',
  gemini: 'Past it, Gemini turns run on Claude, and reviews skip Gemini.',
};

/**
 * The usage ceiling for one AI (#2597): a percent per window, past which Citadel starts nothing more on it for you until
 * it resets. Saves on change; empty goes back to today's numbers. A failed save puts the old number back with a Retry toast.
 * @param {Ai} ai
 */
export function ceilingFields(ai) {
  const err = h('p', { class: 'cui-notice', 'data-tone': 'danger', role: 'status', hidden: true });
  const inputs = FIELDS[ai].map(([c, words]) => {
    const input = /** @type {HTMLInputElement} */ (h('input', { type: 'number', min: 1, max: 100, step: 1, inputmode: 'numeric', disabled: true, 'aria-label': `${NAMES[ai]} ${words.toLowerCase()} ceiling, percent` }));
    const show = () => {
      const v = use?.[ai]?.[c];
      input.value = v == null ? '' : String(v);
      input.disabled = !use;
    };
    /** @param {number | null} v */
    const set = (v) => {
      const one = { ...use?.[ai] };
      if (v == null) delete one[c];
      else one[c] = v;
      use = { ...use, [ai]: one };
      if (input.isConnected) show();
      remark();
    };
    input.addEventListener('change', () => {
      const raw = input.value.trim();
      const v = raw === '' ? null : Number(raw);
      const was = use?.[ai]?.[c] ?? null;
      // badInput: text a number field can't read ("80.", "-") reads as '', which would clear the ceiling.
      if (input.validity.badInput || (v !== null && !(Number.isInteger(v) && v >= 1 && v <= 100))) {
        err.textContent = 'A ceiling is a whole percent from 1 to 100, or empty for today’s numbers.';
        err.hidden = false;
        return show();
      }
      err.hidden = true;
      if (v === was) return;
      optimistic({
        sets: `ai-use:${ai}:${c}`,
        apply: () => set(v),
        send: () => api('api/me/ai-use', { method: 'PUT', body: { ai, [c]: v } }),
        undo: () => set(was),
        label: `Saving ${NAMES[ai]}'s ${words.toLowerCase()} ceiling`,
      }).catch(() => {});
    });
    return { input, show, words };
  });
  const sync = () => inputs.forEach((i) => i.show());
  if (use) sync();
  else
    load().then(sync, (/** @type {Error} */ e) => {
      err.textContent = `Couldn't load your ceilings (${e.message}).`;
      err.hidden = false;
    });
  return h(
    'div',
    { class: 'ai-ceiling' },
    h('p', { class: 'ai-ceiling-head' }, h('strong', {}, 'Usage ceiling:'), ' Citadel starts nothing more on ', NAMES[ai], ' for you past:'),
    h(
      'div',
      { class: 'ai-ceiling-fields' },
      inputs.map((i) => h('label', { class: 'ai-ceiling-field' }, h('span', {}, i.words), i.input, h('span', { class: 'muted' }, '%'))),
    ),
    err,
    h('p', { class: 'muted small' }, `${PAST[ai]} ${TODAY[ai]}`),
  );
}

/** @param {HTMLElement} el */
function paint(el) {
  const v = use?.[/** @type {Ai} */ (el.dataset.ceilAi)]?.[/** @type {Ceiling} */ (el.dataset.ceilKind)];
  if (v == null) {
    delete el.dataset.ceiling;
    el.style.removeProperty('--ceil');
  } else {
    el.dataset.ceiling = String(v);
    el.style.setProperty('--ceil', `${v}%`);
  }
}
/** Every marked bar again: after a ceiling changes. */
const remark = () => document.querySelectorAll('[data-ceil-ai]').forEach((el) => paint(/** @type {HTMLElement} */ (el)));

/**
 * A tick on a usage bar (a `.usage` bar or look.js's meter) where the person's ceiling for that window is (#2597); none
 * while unset. Returns the bar.
 * @template {HTMLElement} T @param {T} el @param {Ai} ai @param {Ceiling} kind @returns {T}
 */
export function markCeiling(el, ai, kind) {
  el.dataset.ceilAi = ai;
  el.dataset.ceilKind = kind;
  if (use) paint(el);
  else
    load().then(
      () => paint(el),
      () => {},
    );
  return el;
}
