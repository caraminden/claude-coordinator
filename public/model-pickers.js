// The model, effort, Workflow and Tools pickers beside Send, and the phone's settings button that holds them.
/** @import { Ticket } from './types.js' */
import { api, h, openView, view } from './base.js';
import { codex, gemini } from './core.js';
import { ticketCopies } from './ticket-copies.js';
import { optimistic } from './ui/optimistic.js';
import { CLAUDE_MODELS, EFFORT_LEVELS } from './model-table.js';

const MODELS = CLAUDE_MODELS;
// Codex's (#337, src/codex.ts CODEX_MODELS): one-off picks, for people whose own container is signed in to Codex.
const CODEX_MODELS = [
  ['gpt-6.3-astra', 'GPT-6.3 Astra'],
  ['gpt-6.2-astra', 'GPT-6.2 Astra'],
  ['gpt-6-astra', 'GPT-6 Astra'],
  ['gpt-6.2-sol', 'GPT-6.2 Sol'],
  ['gpt-6.1-sol', 'GPT-6.1 Sol'],
  ['gpt-6-luna', 'GPT-6 Luna'],
];
const EFFORTS = EFFORT_LEVELS;
/** @param {string} id */
export const modelName = (id) => [...MODELS, ...CODEX_MODELS, ...GEMINI_MODELS].find(([m]) => m === id)?.[1] ?? id;
// Gemini's (#2583, src/gemini.ts GEMINI_MODELS): for people signed in to Antigravity in their own container.
const GEMINI_MODELS = [
  ['gemini-4-neon', 'Gemini 4 Neon'],
  ['gemini-4-carbon', 'Gemini 4 Carbon'],
  ['gemini-helium', 'Gemini Helium'],
  ['gemini-4-hydrogen', 'Gemini 4 Hydrogen'],
];
/** Why Gemini can't be picked here, briefly, or null. */
const geminiBlocked = () => (!gemini ? 'sign in first' : gemini.ready ? null : /container/.test(gemini.why ?? '') ? 'link your Claude first' : 'sign in to Gemini first');
/** Why Codex can't be picked here, briefly, or null. */
function codexBlocked() {
  const cx = /** @type {{ ready?: boolean, why?: string } | null} */ (codex);
  if (!cx) return 'sign in first';
  if (cx.ready) return null;
  return /container/.test(cx.why ?? '') ? 'link your Claude first' : 'sign in to Codex first';
}

/** Model, effort and (minions only) the Workflow switch for this thread, beside Send; a change applies from its next turn. */
/** @param {number} chatId */
export function modelPicker(chatId) {
  /** @param {string} field */
  const save = (field) => (/** @type {Event} */ e) => {
    const target = /** @type {HTMLSelectElement} */ (e.target);
    const value = field === 'workflow' ? target.value === 'on' : target.value || null;
    setTicketField(chatId, field, value, field === 'workflow' ? (value ? 'on' : 'off') : /** @type {string} */ (value ?? 'the default'));
  };
  const model = h('select', { class: 'picker', id: 'model-picker', 'data-part': 'model-picker', title: 'Model for this minion', 'aria-label': 'Model for this minion', onchange: save('model') });
  const effort = h('select', { class: 'picker', id: 'effort-picker', 'data-part': 'effort-picker', title: 'Effort for this minion', 'aria-label': 'Effort for this minion', onchange: save('effort') });
  // Workflow (#359): off by default, as the tool adds ~2k tokens to every call; the Taskmaster never gets it.
  const workflow = h('select', { class: 'picker', id: 'workflow-picker', onchange: save('workflow') }, h('option', { value: '' }, 'Workflow off'), h('option', { value: 'on' }, 'Workflow on'));
  // Each picker in a row with its name, which only phones show; on desktop the rows are display: contents.
  const because = h('span', { class: 'picker-because', id: 'picker-because' });
  /** @param {string} name @param {HTMLElement} control @param {string} [id] */
  const row = (name, control, id) => h('span', { class: 'picker-row', id }, h('span', { class: 'picker-label', 'aria-hidden': 'true' }, name), control);
  const pickers = h('span', { class: 'pickers', id: 'pickers' }, row('Model', model), row('Effort', effort), row('Workflow', workflow, 'workflow-row'), row('Tools', toolsPicker(chatId), 'tools-row'), because);
  return settingsMenu(pickers);
}

/** Whether the pickers sit behind ⚙ (a narrow composer, composer.css): named rows there say "Default" and "Off". Told by
 * settingsMenu's watcher: asking the page lays the whole chat out, on every update to its minion (#3108). */
let behindGear = false;
let closeSettings = () => {};

/**
 * A narrow composer (#365): one settings button beside Send in place of the row of pickers, which it opens as a menu
 * of named rows. A wide composer never shows the button, and the pickers stay inline (composer.css).
 */
/** @param {HTMLElement} pickers */
function settingsMenu(pickers) {
  const button = h('button', { type: 'button', class: 'picker settings-button', id: 'settings-picker', 'aria-haspopup': 'true', 'aria-expanded': 'false', 'aria-controls': 'pickers' }, h('span', { class: 'gear', 'aria-hidden': 'true' }, '⚙'), h('span', { class: 'dot', 'aria-hidden': 'true' }));
  const wrap = h('span', { class: 'settings-picker' }, button, pickers);
  const close = () => {
    wrap.classList.remove('open');
    button.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true);
  };
  // A tap outside closes it. Not focusout: a select that disables itself while it saves, or a checkbox
  // Safari doesn't focus, would drop the focus and shut the menu under the person's thumb.
  /** @param {Event} e */
  const outside = (e) => !wrap.contains(/** @type {Node | null} */ (e.target)) && close();
  button.addEventListener('click', () => {
    if (wrap.classList.contains('open')) return close();
    wrap.classList.add('open');
    button.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', outside, true);
  });
  wrap.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && wrap.classList.contains('open')) {
      close();
      button.focus();
    }
  });
  closeSettings = close;
  // The texts differ behind ⚙, so the composer widening or narrowing past it refills them, and shuts the menu.
  behindGear = false; // a button that shows is reported before its first paint; one that doesn't, never
  if (typeof ResizeObserver === 'function')
    new ResizeObserver(([e]) => {
      if (!button.isConnected) return; // a chat just left
      behindGear = e.contentRect.width > 0;
      close();
      renderModelPicker();
    }).observe(button);
  return wrap;
}

/** The folder's last part, the name people know a plugin by ("tools/plugins/devtools" → "devtools"). */
/** @param {string} dir */
const pluginName = (dir) => /** @type {string} */ (dir.replace(/\/+$/, '').split('/').pop());

/**
 * Tools (#361, #2351): what this minion's turns get beyond the defaults, as checkboxes in a menu over the button: the
 * media tools, the lent machines and server tools it names, and the scheme's optional plugin folders. Minions only.
 */
/** @param {number} chatId */
function toolsPicker(chatId) {
  const button = h('button', { type: 'button', class: 'picker plugin-button', id: 'tools-picker', 'aria-haspopup': 'true', 'aria-expanded': 'false', hidden: true });
  const menu = h('div', { class: 'plugin-menu', id: 'tools-menu', hidden: true });
  const wrap = h('span', { class: 'plugin-picker', id: 'tools-picker-wrap', hidden: true }, button, menu);
  const close = () => {
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
  };
  button.addEventListener('click', () => {
    if (!menu.hidden) return close();
    menu.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    menu.querySelector('input')?.focus();
  });
  wrap.addEventListener('focusout', (e) => !wrap.contains(/** @type {Node | null} */ (e.relatedTarget)) && close());
  wrap.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !menu.hidden) {
      close();
      button.focus();
    }
  });
  menu.addEventListener('change', (e) => {
    const field = /** @type {HTMLInputElement} */ (e.target).dataset.field;
    /** @param {string} f */
    const picks = (f) => [...menu.querySelectorAll(`input[data-field="${f}"]`)].filter((b) => /** @type {HTMLInputElement} */ (b).checked).map((b) => /** @type {HTMLInputElement} */ (b).value);
    if (field === 'media') setTicketField(chatId, 'media', /** @type {HTMLInputElement} */ (e.target).checked, /** @type {HTMLInputElement} */ (e.target).checked ? 'on' : 'off');
    if (field === 'machines') setTicketField(chatId, 'machines', picks('machines'), picks('machines').join(', ') || 'no machines');
    if (field === 'plugin_dirs') setTicketField(chatId, 'plugin_dirs', picks('plugin_dirs'), picks('plugin_dirs').map(pluginName).join(', ') || 'no plugins');
  });
  return wrap;
}

/**
 * Set one of the pickers' fields on the minion: shown at once, sent behind (one chat's changes in click order),
 * and put back if the server refuses. plugin_dirs goes as a list and is kept, as the server gives it, one per line.
 */
/** @param {number} chatId @param {string} field @param {string | boolean | string[] | null} value @param {string} shown @param {Ticket | null} [row] the minion, when it isn't the open chat's (a right-click on its row) */
export function setTicketField(chatId, field, value, shown, row = null) {
  const open = view?.id === chatId ? openView().ticket : null;
  const t = /** @type {Ticket & Record<string, unknown>} */ (open ?? row);
  if (!t) return;
  const was = t[field];
  /** @param {unknown} v */
  const show = (v) => {
    for (const x of ticketCopies(chatId, t)) Object.assign(x, { [field]: v });
    if (view?.ticket === /** @type {unknown} */ (t)) renderModelPicker();
  };
  const mine = Array.isArray(value) ? value.join('\n') : value;
  optimistic({
    key: `pickers:${chatId}`,
    sets: `pickers:${chatId}:${field}`, // per field: a model that goes through doesn't stand for a failed effort
    apply: () => show(mine),
    send: () => api(`api/tickets/${chatId}`, { method: 'PATCH', body: { [field]: value } }),
    undo: () => t[field] === mine && show(was), // unless something else changed it since
    label: `set ${field === 'plugin_dirs' ? 'plugins' : field} to ${shown}`,
  });
}

/**
 * The model and effort pickers as rows of a minion's right-click menu (#3242): Claude's models; the others need a sign-in
 * only the chat's own picker explains. Fable is left out for a scheme that isn't open, which may have switched it off. @param {Ticket} t @returns {import('./ui/menu.js').MenuItem[]}
 */
export function modelItems(t) {
  /** @param {'model' | 'effort'} field @param {string | null} value @param {string} label @returns {import('./ui/menu.js').MenuItem} */
  const choice = (field, value, label) => ({ label, checked: (t[field] || null) === value, run: () => setTicketField(t.id, field, value, value ? label : 'the default', t) });
  const def = (/** @type {string | null | undefined} */ v) => `Default${v ? ` (${v})` : ''}`;
  const fableOff = view?.projectId !== t.project_id || view?.project?.fable_ok === 'off';
  const models = MODELS.filter(([id]) => t.model === id || !(fableOff && /fable/.test(id)));
  const other = t.model && !models.some(([id]) => id === t.model) ? [[t.model, modelName(t.model)]] : [];
  return [
    { label: `Model: ${t.model ? modelName(t.model) : 'default'}`, icon: '◆', items: [choice('model', null, def(!t.model && t.last_model ? modelName(t.last_model) : null)), ...[...other, ...models].map(([id, name]) => choice('model', id, name))] },
    { label: `Effort: ${t.effort ?? 'default'}`, icon: '⚡', items: [choice('effort', null, def(t.default_effort)), ...EFFORTS.map((e) => choice('effort', e, e))] },
  ];
}

/**
 * Fill the pickers from the thread: its choice, or with none, the default (the effort the scheme or the
 * Taskmaster pin gives it, the model it came out as on its last turn, else just "Model" / "Effort"). The default shows grey; a choice shows in full ink.
 */
export function renderModelPicker() {
  const model = /** @type {HTMLSelectElement | null} */ (document.getElementById('model-picker'));
  const effort = /** @type {HTMLSelectElement | null} */ (document.getElementById('effort-picker'));
  if (!model || !effort || !view?.ticket) return;
  const t = view.ticket;
  // Behind ⚙ each picker sits beside its name, so a default with nothing to show says "Default".
  const onPhone = behindGear;
  const defModel = !t.model && t.last_model ? modelName(t.last_model) : onPhone ? 'Default' : 'Model';
  const blocked = codexBlocked();
  const gBlocked = geminiBlocked();
  model.replaceChildren(
    h('option', { value: '' }, defModel),
    h(
      'optgroup',
      { label: 'Claude' },
      ...MODELS.map(([id, name]) => {
        // The scheme's Minion rules can turn Fable off (#1045): greyed, but a minion already on it keeps showing it.
        const noFable = openView().project?.fable_ok === 'off' && /fable/.test(id) && t.model !== id;
        return h('option', { value: id, disabled: noFable, title: noFable ? 'Fable is off in this scheme (Minion rules)' : null }, name);
      }),
    ),
    h('optgroup', { label: blocked ? `Codex (${blocked})` : 'Codex' }, ...CODEX_MODELS.map(([id, name]) => h('option', { value: id, disabled: !!blocked && t.model !== id, title: blocked ? `Codex: ${/** @type {{ why?: string } | null} */ (codex)?.why ?? 'sign in to Citadel to use Codex'}` : null }, name))),
    h('optgroup', { label: gBlocked ? `Gemini (${gBlocked})` : 'Gemini' }, ...GEMINI_MODELS.map(([id, name]) => h('option', { value: id, disabled: !!gBlocked && t.model !== id, title: gBlocked ? `Gemini: ${gemini?.why ?? 'sign in to Citadel to use Gemini'}` : null }, name))),
  );
  // A model set outside these lists (say, by an older version) still shows as itself.
  if (t.model && ![...MODELS, ...CODEX_MODELS, ...GEMINI_MODELS].some(([id]) => id === t.model)) model.append(h('option', { value: t.model }, t.model));
  model.value = t.model ?? '';
  // Why it runs on this model (#1061): a tooltip on the picker, and a line under the pickers in the phone menu.
  const why = t.picked_because ? `Picked because: ${t.picked_because}` : '';
  const note = document.getElementById('picker-because');
  if (note) note.textContent = why;
  const shownDefault = t.default_effort ?? t.last_effort;
  const defEffort = !t.effort && shownDefault ? shownDefault : onPhone ? 'Default' : 'Effort';
  effort.replaceChildren(h('option', { value: '' }, defEffort), ...EFFORTS.map((e) => h('option', { value: e }, e)));
  effort.value = t.effort ?? '';
  model.classList.toggle('is-default', !t.model);
  effort.classList.toggle('is-default', !t.effort);
  const later = t.status === 'running' ? '; a change applies from the next turn' : '';
  model.title = t.model ? `Model for this minion: ${modelName(t.model)}${later}` : `Model for this minion: the default${t.last_model ? ` (${modelName(t.last_model)} on its last turn)` : ''}${later}`;
  if (why) model.title += `. ${why}`;
  effort.title = t.effort ? `Effort for this minion: ${t.effort}${later}` : `Effort for this minion: the default${t.default_effort ? ` (${t.default_effort})` : t.last_effort ? ` (${t.last_effort} on its last turn)` : ''}${later}`;
  model.setAttribute('aria-label', model.title);
  effort.setAttribute('aria-label', effort.title);
  const workflow = /** @type {HTMLSelectElement | null} */ (document.getElementById('workflow-picker'));
  if (!workflow) return;
  /** @type {HTMLElement} */ (document.getElementById('workflow-row')).hidden = workflow.hidden = t.kind === 'coordinator';
  workflow.options[0].textContent = onPhone ? 'Off' : 'Workflow off';
  workflow.options[1].textContent = onPhone ? 'On' : 'Workflow on';
  workflow.value = t.workflow ? 'on' : '';
  workflow.classList.toggle('is-default', !t.workflow);
  workflow.title = `${t.workflow ? 'This minion can use the Workflow tool' : 'Workflow tool off for this minion'}: turning it on adds ~2k tokens to every call, and a change breaks the prompt cache once${later}`;
  workflow.setAttribute('aria-label', workflow.title);
  const picked = renderToolsPicker(t, later);
  renderSettingsButton(t, picked.plugins, later, picked.machines);
}

/** The phone settings button: a dot when anything is off its default, and the settings in its label. */
/** @param {Ticket} t @param {string[]} picked @param {string} later @param {string[]} [machines] */
function renderSettingsButton(t, picked, later, machines = []) {
  const button = document.getElementById('settings-picker');
  if (!button) return;
  const off = [t.model && modelName(t.model), t.effort && `${t.effort} effort`, t.workflow && t.kind !== 'coordinator' && 'Workflow on', t.media && t.kind !== 'coordinator' && 'Media on', machines.length && `machines: ${machines.join(', ')}`, picked.length && `plugins: ${picked.map(pluginName).join(', ')}`].filter(
    Boolean,
  );
  button.classList.toggle('is-default', !off.length);
  button.title = `Settings for this minion: ${off.length ? off.join(', ') : 'all on their defaults'}${later}`;
  button.setAttribute('aria-label', button.title);
}

/** @param {Ticket} t @param {string} later @returns {{ plugins: string[], machines: string[] }} */
function renderToolsPicker(t, later) {
  const none = { plugins: [], machines: [] };
  const wrap = document.getElementById('tools-picker-wrap');
  const button = document.getElementById('tools-picker');
  const menu = document.getElementById('tools-menu');
  if (!wrap || !button || !menu) return none;
  wrap.hidden = button.hidden = /** @type {HTMLElement} */ (document.getElementById('tools-row')).hidden = t.kind === 'coordinator';
  if (t.kind === 'coordinator') return none;
  const offeredPlugins = t.optional_plugin_dirs ?? [];
  // A plugin an admin has since taken off the list no longer loads, so it isn't shown as on.
  const plugins = (t.plugin_dirs ? t.plugin_dirs.split('\n') : []).filter((d) => offeredPlugins.includes(d));
  const machines = t.machines ? t.machines.split('\n').filter(Boolean) : [];
  // A machine since gone from the list still shows, ticked, so it can be taken off.
  const offeredMachines = [...(t.offered_machines ?? []), ...machines.filter((n) => !(t.offered_machines ?? []).includes(n))];
  const on = [...(t.media ? ['media'] : []), ...machines, ...plugins.map(pluginName)];
  button.textContent = !on.length ? 'No tools' : on.length === 1 ? on[0] : `${on.length} tools`;
  button.classList.toggle('is-default', !on.length);
  button.title = `${on.length ? `Extra tools for this minion: ${on.join(', ')}` : 'No extra tools for this minion'}: each costs tokens on every call, and a change breaks the prompt cache once${later}`;
  button.setAttribute('aria-label', button.title);
  const focused = menu.contains(document.activeElement) ? /** @type {HTMLInputElement} */ (document.activeElement) : null;
  /** @param {string} field @param {string} value @param {boolean} checked @param {string} text @param {string} title */
  const box = (field, value, checked, text, title) => h('label', { title }, h('input', { type: 'checkbox', value, checked, 'data-field': field }), ` ${text}`);
  menu.replaceChildren(
    h('p', { class: 'muted small' }, 'Extra tools for this minion'),
    box('media', 'media', !!t.media, 'Media (images, sound)', "generate_image, edit_image, generate_audio and generate_speech, on its person's OpenRouter key"),
    ...(offeredMachines.length ? [h('p', { class: 'muted small' }, 'Machines'), ...offeredMachines.map((n) => box('machines', n, machines.includes(n), n, n === 'windows' ? 'The pooled Windows test machines' : n))] : []),
    ...(offeredPlugins.length ? [h('p', { class: 'muted small' }, 'Plugins'), ...offeredPlugins.map((d) => box('plugin_dirs', d, plugins.includes(d), pluginName(d), d))] : []),
  );
  if (focused) /** @type {HTMLElement | null} */ (menu.querySelector(`input[data-field="${CSS.escape(focused.dataset.field ?? '')}"][value="${CSS.escape(focused.value)}"]`))?.focus();
  return { plugins, machines };
}
