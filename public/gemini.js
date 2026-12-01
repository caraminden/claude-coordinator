// Settings → Your account's Gemini card (#2583, ADR 0049): sign in to Antigravity inside your own container, the
// Gemini switch (only one of Gemini's and Codex's is on at once), and Gemini's usage. Google shows a code after the
// person signs in; they paste it here and it goes to agy in their container (src/gemini-link.ts), nowhere else.
import { api, h } from './base.js';
import { ceilingFields, markCeiling, reviewBox } from './ai-use.js';
import { gemini, setGemini } from './core.js';
import { codexLevel } from './codexusage.js';
import { meter } from './look.js';
import { geminiLines, geminiTop } from './geminiusage.js';
import { loadingLine } from './ui/state.js';

/** @typedef {{ error?: string, state?: string, override?: import('./types/usage.js').GeminiState | null, url?: string, until?: number }} GeminiCardState */

let hint = '';

/** The Gemini switch: runs the person's minions, Taskmasters and apps on Gemini. */
export function geminiToggle() {
  const box = h('input', { type: 'checkbox', onchange: () => flip(box) });
  const el = h(
    'span',
    { class: 'codex-toggle gemini-toggle' },
    h('label', { class: 'toggle', title: 'Run your minions, Taskmasters and apps on Gemini (Google) instead of Claude. A Claude model picked for a minion runs as the Gemini model of the same tier. Turns off the Codex override.' }, box, 'Run my turns on Gemini'),
    h('span', { class: 'hint', hidden: true }),
  );
  const sync = () => {
    if (!el.isConnected && el.dataset.drawn) return removeEventListener('citadel-gemini', sync);
    el.dataset.drawn = '1';
    box.checked = !!gemini?.on;
    box.disabled = !gemini || (!gemini.on && !gemini.ready);
    const text = hint || (gemini && !gemini.on && !gemini.ready ? `Gemini isn't ready: ${gemini.why}.` : '');
    const hn = /** @type {HTMLElement} */ (el.querySelector('.hint'));
    hn.textContent = text;
    hn.hidden = !text;
  };
  addEventListener('citadel-gemini', sync);
  sync();
  return el;
}

/** @param {HTMLInputElement} box */ async function flip(box) {
  box.disabled = true;
  hint = '';
  try {
    setGemini(await api('api/me/gemini/switch', { method: 'PUT', body: { on: box.checked } }));
  } catch (err) {
    hint = /** @type {Error} */ (err).message;
    setGemini(gemini);
  }
}

/** Gemini's quotas as bars, or a line saying they come after the first turn. */
function usageBlock() {
  const u = gemini?.usage;
  const top = geminiTop(u);
  const lines = geminiLines(u);
  if (!lines.length) return h('p', { class: 'muted small gemini-usage-none' }, 'Gemini usage: none yet. It fills in after your first Gemini turn.');
  return h(
    'div',
    { class: 'gemini-usage-block' },
    h(
      'dl',
      { class: 'kv' },
      ...(u?.quotas ?? []).flatMap((q) => [
        h('dt', {}, q.name),
        h('dd', { 'data-level': q.usedPercent == null ? '' : codexLevel(q.usedPercent) }, q.usedPercent == null ? `?% used${q.resets ? `, resets ${q.resets}` : ''}` : markCeiling(meter(q.usedPercent / 100, `${Math.round(q.usedPercent)}% used${q.resets ? `, resets ${q.resets}` : ''}`), 'gemini', 'quota')),
      ]),
    ),
    u?.tokens ? h('p', { class: 'muted small' }, lines.at(-1)) : '',
    top == null && !u?.tokens ? '' : h('p', { class: 'muted small' }, `As of ${new Date(/** @type {number} */ (u?.updatedAt)).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}.`),
  );
}

/** The linked row's chip: says when the switch has every turn on Gemini, so the closed row tells it. */
const linkedChip = () => (gemini?.on ? 'Linked · your turns on Gemini' : 'Linked');

/** Your own Gemini: sign in to Antigravity with your Google plan, inside your Claude container. */
export function geminiCard() {
  const card = h('div', { class: 'account-card' }, loadingLine('Loading Gemini…'));
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let poll;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let tick;
  let shown = '';
  const again = (ms = 2000) => (poll = setTimeout(() => api('api/me/gemini').then(render, () => card.isConnected && again(5000)), ms));
  const render = (/** @type {GeminiCardState} */ st) => {
    clearTimeout(poll);
    if (!card.isConnected && shown) return clearInterval(tick);
    if (st.override !== undefined) setGemini(st.override);
    const title = (/** @type {string} */ chip, cls = '') => h('h3', {}, 'Gemini', h('span', { class: `link-chip ${cls}` }, chip));
    const errLine = st.error ? h('p', { class: 'error', role: 'status' }, st.error) : '';
    const act = (/** @type {string} */ label, /** @type {string} */ method, cls = '', ask = '', path = 'api/me/gemini') =>
      h(
        'button',
        {
          type: 'button',
          class: `small ${cls}`,
          onclick: async (/** @type {Event} */ e) => {
            if (ask && !confirm(ask)) return;
            /** @type {HTMLButtonElement} */ (e.target).disabled = true;
            render(await api(path, { method }).catch((err) => ({ ...st, error: err.message })));
          },
        },
        label,
      );
    const note = h('p', { class: 'muted small' }, 'Gemini runs on your own Google AI plan, counting against its limits. You sign in with Google inside your own container on the server: Citadel never sees your password or token.');
    const toggle =
      st.override && (st.state === 'linked' || st.override.on) ? h('div', { class: 'codex-override' }, geminiToggle(), h('p', { class: 'muted small' }, 'Runs your minions, Taskmasters and apps on Gemini instead of Claude until you turn it off. Each conversation carries over word for word both ways.')) : '';
    // Waiting for the code: redraw only when the state moves on, so a half-pasted code stays in its box.
    const key = `${st.state}|${st.url ?? ''}|${st.error ?? ''}`;
    if (st.state === 'waiting' && shown === key) return again();
    shown = key;
    clearInterval(tick);
    if (st.state === 'no container') return card.replaceChildren(title('Needs your Claude', 'off'), errLine, h('p', { class: 'muted' }, 'Gemini signs in inside your own Claude container, so link your Claude above first.'), toggle);
    if (st.state === 'starting' || st.state === 'checking') {
      again();
      return card.replaceChildren(title(st.state === 'starting' ? 'Starting' : 'Checking', 'off'), errLine, h('p', {}, st.state === 'starting' ? "Starting your container and Google's sign-in. After an update this rebuilds Citadel's image, which can take a few minutes." : 'Checking your code with Google…'));
    }
    if (st.state === 'waiting') {
      again();
      const input = h('input', { type: 'text', class: 'gemini-code', autocomplete: 'off', spellcheck: 'false', 'aria-label': "Google's code", placeholder: "Paste Google's code" });
      const left = h('span', { class: 'muted small' });
      const count = () => {
        const s = Math.max(0, Math.round(((st.until ?? 0) - Date.now()) / 1000));
        left.textContent = s ? `${s} s left to paste it` : 'Time is up: start again.';
      };
      count();
      tick = setInterval(count, 1000);
      const send = async () => {
        if (!input.value.trim()) return;
        render(await api('api/me/gemini/code', { method: 'POST', body: { code: input.value.trim() } }).catch((err) => ({ ...st, error: err.message })));
      };
      input.addEventListener('keydown', (e) => e.key === 'Enter' && send());
      return card.replaceChildren(
        title('Signing in', 'off'),
        errLine,
        h('p', {}, '1. ', h('a', { href: st.url, target: '_blank', rel: 'noopener noreferrer' }, "Open Google's sign-in"), ' and sign in with the Google account that has your Gemini plan.'),
        h('p', {}, '2. Google then shows a code. Paste it here within a minute:'),
        h('div', { class: 'row' }, input, h('button', { type: 'button', class: 'small', onclick: send }, 'Sign in'), act('Cancel', 'DELETE', 'secondary')),
        left,
        note,
      );
    }
    if (st.state === 'linked') {
      return card.replaceChildren(
        title(linkedChip(), 'ok'),
        errLine,
        h('p', {}, 'Signed in to Antigravity with Google.'),
        usageBlock(),
        h('div', { class: 'row' }, act('Sign out', 'DELETE', 'secondary', "Sign out of Gemini? Your turns can't run on it until you sign in again.", 'api/me/gemini?unlink=1')),
        toggle,
        reviewBox('gemini'),
        ceilingFields('gemini'),
        note,
      );
    }
    return card.replaceChildren(
      title('Not linked', 'off'),
      errLine,
      h('p', {}, 'Sign in to Gemini with your Google AI plan, and your minions can run on Gemini 4 Neon, Carbon or Hydrogen: pick one in a minion’s model menu, or switch all your turns over below once signed in.'),
      h('div', { class: 'row' }, act('Link Gemini', 'POST')),
      toggle,
      note,
    );
  };
  api('api/me/gemini')
    .then(render)
    .catch((err) => card.replaceChildren(h('p', { class: 'error' }, err.message)));
  addEventListener('citadel-gemini', function redraw() {
    if (!card.isConnected) return removeEventListener('citadel-gemini', redraw);
    const block = card.querySelector('.gemini-usage-block, .gemini-usage-none');
    if (block) block.replaceWith(usageBlock());
    const chip = card.querySelector(':scope > h3 .link-chip.ok');
    if (chip) chip.textContent = linkedChip();
  });
  return card;
}
