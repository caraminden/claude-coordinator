// How Citadel may use each of your AIs (#2597): Settings → Your account's "Use for automatic code reviews" box on the
// Codex and Gemini cards. Each person's own (api/me/ai-use); their turns' second-opinion reviews read it at launch.
import { api, h } from './base.js';
import { optimistic } from './ui/optimistic.js';

/** @typedef {'codex' | 'gemini'} ReviewAi */
/** @typedef {Partial<Record<'claude' | 'codex' | 'gemini', { review?: boolean }>>} AiUse */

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

const NAMES = { codex: 'Codex', gemini: 'Gemini' };

/** The review box for one AI: ticked unless the person turned it off. Saves at once; a failed save puts it back with a Retry toast. @param {ReviewAi} ai */
export function reviewBox(ai) {
  const box = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox', disabled: true }));
  const err = h('p', { class: 'error small', hidden: true });
  const sync = () => {
    box.checked = use?.[ai]?.review !== false;
    box.disabled = !use;
  };
  /** Only this AI's part of the cache: a failed save of one box never puts back another's. @param {boolean} on */
  const set = (on) => {
    use = { ...use, [ai]: on ? {} : { review: false } };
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
  return h(
    'div',
    { class: 'codex-override ai-use' },
    h('label', { class: 'toggle' }, box, 'Use for automatic code reviews'),
    err,
    h('p', { class: 'muted small' }, `A second opinion on your minions' changes before they ship, and on critics' checks. Unticked, they skip ${NAMES[ai]} from your next turn on, except on turns that run on ${NAMES[ai]}, where it is the only reviewer.`),
  );
}
