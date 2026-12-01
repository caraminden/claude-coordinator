// How Citadel may use each of your AIs (#2597): Settings → Your account's "Use for automatic code reviews" box on the
// Codex and Gemini cards. Each person's own (api/me/ai-use); their turns' second-opinion reviews read it at launch.
import { api, h } from './base.js';
import { toast } from './ui/status.js';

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

/** The review box for one AI: ticked unless the person turned it off. Saves at once, and puts it back on a failed save. @param {ReviewAi} ai */
export function reviewBox(ai) {
  const box = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox', disabled: true }));
  const sync = () => {
    box.checked = use?.[ai]?.review !== false;
    box.disabled = !use;
  };
  /** @param {boolean} on */
  const save = async (on) => {
    const was = use;
    use = { ...use, [ai]: on ? {} : { review: false } };
    sync();
    try {
      use = await api('api/me/ai-use', { method: 'PUT', body: { ai, review: on } });
    } catch (err) {
      use = was;
      if (box.isConnected) sync();
      toast(`Couldn't save ${NAMES[ai]}'s review setting: ${/** @type {Error} */ (err).message}`, { tone: 'danger', action: { label: 'Retry', run: () => save(on) } });
    }
  };
  box.addEventListener('change', () => save(box.checked));
  if (use) sync();
  else load().then(sync, () => (box.title = "Couldn't load this setting: reload the page to try again."));
  return h(
    'div',
    { class: 'codex-override ai-use' },
    h('label', { class: 'toggle' }, box, 'Use for automatic code reviews'),
    h('p', { class: 'muted small' }, `A second opinion on your minions' changes before they ship, and on critics' checks. Unticked, they skip ${NAMES[ai]} from your next turn on, except on turns that run on ${NAMES[ai]}, where it is the only reviewer.`),
  );
}
