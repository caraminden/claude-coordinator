// The scheme's property registry: the Settings link's review count, the Properties tab and a minion's property chip.
import { api, h, icon, me, view } from './base.js';
import { threadRefs } from './core.js';
import { settingsHelp, settingsRow, settingsTabs, settingsTitle, tuneUpButton } from './settings.js';
import { filterChoices, samePicks, valueCounts, viewPicks } from './propfilter.js';
import { sharedRead } from './shared-read.js';
import { otherOwner, takeOver } from './payer.js';
import { renderSidebar } from './sidebar.js';
import { optimistic } from './ui/optimistic.js';
import { loadingLine } from './ui/state.js';

/** @import { Ticket, View } from './types.js' */
/** @import { Picks, PropKey, PropRegValue, PropValue } from './propfilter.js' */
/** @typedef {PropRegValue & { aliases: string[], reviewed?: boolean, created_by?: string, description?: string }} RegValue */
/** @typedef {Omit<PropKey, 'values'> & { values: RegValue[], scope: string, label?: string, description?: string, multi?: boolean, created_by?: string }} RegKey */
/** @typedef {{ keys: RegKey[], globalOwner?: number }} Registry */
/** @typedef {{ id?: number, name: string, picks: Record<string, PropValue[]> }} SavedView */

// ---------- properties (the scheme's property registry) ----------

/** A property as people read it: always with its key, since one word can be a value of two keys. */
const propertyValue = (/** @type {PropValue | PropValue[]} */ v) => (Array.isArray(v) ? v.join(', ') : String(v));

/** The "tag N" chip in a minion's header; it opens to the minion's properties. */
export function propertyChip(/** @type {Ticket} */ t) {
  const count = Object.keys(t.properties ?? {}).length;
  const body = h('div', {});
  const chip = h(
    'details',
    { class: 'prop-chip' },
    h('summary', { class: 'tag-chip', title: 'Properties', 'aria-label': `${count} properties` }, icon('tag'), String(count)),
    h('div', { class: 'prop-pop' }, h('h4', {}, 'Properties'), body, h('div', { class: 'foot' }, h('span', {}, 'Minions and the Taskmaster set these'), h('span', { class: 'spacer' }), h('a', { href: `#/p/${t.project_id}/properties` }, 'All keys'))),
  );
  // Drawn on opening: which values the filter offers, and whether assigned exists, depend on the registry, which may load later.
  chip.addEventListener('toggle', () => {
    if (!chip.open) return;
    // Read on opening: a header part that didn't change is kept, chip and all, while its minion's values may have (#1531).
    const entries = Object.entries(t.properties ?? {});
    const assignable = propFilter.projectId === t.project_id && propFilter.keys?.some((k) => k.key === 'assigned' && k.status === 'active');
    const rows = entries.filter(([k]) => !(assignable && k === 'assigned')).flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, filterLinks(t, k, v))]);
    if (assignable) rows.push(h('dt', {}, 'assigned'), h('dd', {}, assignPicker(t)));
    body.replaceChildren(rows.length ? h('dl', {}, rows) : h('p', { class: 'muted small' }, 'None yet. The minion sets its own as the work becomes clear.'));
  });
  return closeOnClickAway(chip);
}

/** Who the minion is assigned to: type a name or pick one people already go by; empty unassigns it. */
function assignPicker(/** @type {Ticket} */ t) {
  let current = /** @type {string} */ (t.properties?.assigned ?? '');
  const userKeys = /** @type {RegKey[]} */ (propFilter.keys).filter((k) => k.value_kind === 'user').map((k) => k.key);
  // One spelling per person, the one already in use before the signed-in name, as the server matches them.
  const byLower = new Map();
  for (const n of /** @type {string[]} */ ([...[.../** @type {View} */ (view).tickets.values()].flatMap((m) => userKeys.flatMap((k) => m.properties?.[k] ?? [])), me])) if (n && !byLower.has(n.toLowerCase())) byLower.set(n.toLowerCase(), n);
  const names = [...byLower.values()].sort();
  const list = h(
    'datalist',
    { id: `assign-names-${t.id}` },
    names.map((n) => h('option', { value: n })),
  );
  const note = h('span', { class: 'muted small', role: 'status' });
  const input = h('input', { type: 'text', class: 'assign-input', value: current, placeholder: 'Nobody', list: list.id, 'aria-label': 'Assigned to', maxlength: '60' });
  input.addEventListener('change', () => {
    const name = input.value.trim();
    const was = current;
    if (name === was) return;
    // Shown as saved at once; the minions list and this header redraw from the broadcast that follows, and a refusal puts the old name back.
    const show = (/** @type {string} */ n, /** @type {string} */ text) => {
      current = input.value = n;
      note.textContent = text;
    };
    optimistic({
      sets: `assign:${t.id}`,
      apply: () => show(name, name ? 'Saved' : 'Unassigned'),
      send: () => api(`api/tickets/${t.id}/properties`, { method: 'PUT', body: { properties: { assigned: name || null } } }),
      undo: () => current === name && show(was, ''), // unless something else changed it since
      label: name ? `assign it to ${name}` : 'unassign it',
    });
  });
  input.addEventListener('keydown', (/** @type {KeyboardEvent} */ e) => {
    if (e.key === 'Enter') input.blur();
  });
  // Handover (#690): typing a name hands it to them; this makes it yours in one tap.
  const take =
    otherOwner(t) &&
    me &&
    h(
      'button',
      {
        type: 'button',
        class: 'small',
        onclick: () =>
          takeOver(t, (/** @type {boolean} */ done) => {
            current = input.value = /** @type {string} */ (done ? me : (t.properties?.assigned ?? ''));
            /** @type {HTMLButtonElement} */ (take).hidden = done;
            note.textContent = done ? 'Saved' : '';
          }),
      },
      'Take it over',
    );
  return [input, list, take || '', note];
}

/** A property's values, each a button that adds it to the minions list's filter when the filter offers it. */
function filterLinks(/** @type {Ticket} */ t, /** @type {string} */ key, /** @type {PropValue | PropValue[]} */ value) {
  const offered = propFilter.projectId === t.project_id && filterChoices(propFilter.keys ?? [], [t]).find((c) => c.key === key)?.values;
  if (!offered) return h('span', { class: 'pv' }, propertyValue(value));
  return [value].flat().map((v) =>
    offered.includes(v)
      ? h(
          'button',
          {
            type: 'button',
            class: 'pv pv-pick',
            title: `Filter the minions list by ${key}: ${v}`,
            onclick: (/** @type {Event} */ e) => {
              /** @type {HTMLDetailsElement} */ (/** @type {HTMLElement} */ (e.currentTarget).closest('details')).open = false;
              pick(key, v, true);
            },
          },
          String(v),
        )
      : h('span', { class: 'pv' }, String(v)),
  );
}

/** Close a <details> popover on a click elsewhere. */
export function closeOnClickAway(/** @type {HTMLDetailsElement} */ chip) {
  chip.addEventListener('toggle', () => {
    if (!chip.open) return;
    const away = (/** @type {Event} */ e) => {
      if (chip.contains(/** @type {Node} */ (e.target))) return;
      chip.open = false;
      document.removeEventListener('click', away);
    };
    setTimeout(() => document.addEventListener('click', away));
  });
  return chip;
}

// ---------- the minions list's property filter ----------

// The scheme's keys, the values ticked per key, which parts of the panel are open, and the scheme's
// saved views (null until loaded), kept across minion switches like the search.
export const propFilter = /** @type {{ projectId: number | null, keys: RegKey[] | null, picks: Picks, open: boolean, openKeys: Map<string, boolean>, views: SavedView[] | null }} */ ({ projectId: null, keys: null, picks: new Map(), open: false, openKeys: new Map(), views: null });

/**
 * Under the minions search: a Filters button that opens a panel with a collapsible checklist per
 * key, and the ticked values as chips that untick on a click.
 */
// Each scheme's keys and saved views as last fetched: a scheme you switch to draws its Filters button in the first paint.
/** @type {Map<number, { keys: RegKey[], views: SavedView[] | null }>} */
const filterSeen = new Map();

// The registry is asked for by the filter and the Settings count in the same load: one read serves both, until a few
// seconds after it's answered (counted from the answer, so a slow open doesn't ask twice, #1528).
const registry = sharedRead((/** @type {number} */ projectId) => api(`api/projects/${projectId}/properties`));
const readRegistry = registry.read;
const forgetRegistry = registry.forget;

/** Fetch a scheme's filter data before it is shown (project.js waits on it the first time); a scheme seen before shows its last and refreshes behind. */
export function preparePropFilter(/** @type {number} */ projectId) {
  const load = Promise.all([readRegistry(projectId), api(`api/projects/${projectId}/views`).catch(() => null)])
    .then(([reg, views]) => {
      const had = filterSeen.get(projectId);
      filterSeen.set(projectId, { keys: reg.keys, views });
      if (propFilter.projectId === projectId && had && JSON.stringify(had) !== JSON.stringify(filterSeen.get(projectId))) {
        Object.assign(propFilter, { keys: reg.keys, views });
        renderPropFilter();
      }
    })
    .catch(() => {});
  return filterSeen.has(projectId) ? undefined : load;
}

export async function renderPropFilter() {
  const el = document.getElementById('prop-filter');
  if (!el) return;
  const projectId = /** @type {View} */ (view).projectId;
  if (propFilter.projectId !== projectId) Object.assign(propFilter, { projectId, keys: null, picks: new Map(), open: false, openKeys: new Map(), views: null, ...filterSeen.get(projectId) });
  if (!propFilter.keys || !propFilter.views) {
    const [reg, views] = await Promise.all([
      propFilter.keys ? { keys: propFilter.keys } : loadProperties(),
      // Views that fail to load leave the filter working without chips, and load again on the next redraw.
      propFilter.views ?? api(`api/projects/${projectId}/views`).catch(() => null),
    ]).catch(() => []);
    if (!reg || propFilter.projectId !== projectId) return;
    Object.assign(propFilter, { keys: reg.keys, views });
    filterSeen.set(projectId, { keys: reg.keys, views });
  }
  renderSavedViews();
  if (!el.isConnected) return;
  // Every list change redraws this, so put keyboard focus back where it was.
  const focused = el.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.pf : null;
  const { picks } = propFilter;
  const tickets = [.../** @type {View} */ (view).tickets.values()];
  const open = tickets.filter((t) => t.status !== 'closed');
  const choices = filterChoices(/** @type {RegKey[]} */ (propFilter.keys), tickets);
  if (!choices.length && !picks.size) return el.replaceChildren();
  const ticked = [...picks.values()].reduce((n, set) => n + set.size, 0);
  el.replaceChildren(
    h(
      'button',
      {
        type: 'button',
        class: `tag-chip pf-toggle${ticked ? ' on' : ''}`,
        'aria-expanded': String(propFilter.open),
        'data-pf': 'toggle',
        onclick: () => {
          propFilter.open = !propFilter.open;
          renderPropFilter();
        },
      },
      ticked ? `Filters · ${ticked}` : 'Filters',
    ),
    ...[...picks].flatMap(([key, set]) => [...set].map((v) => h('button', { type: 'button', class: 'tag-chip pf-pick', title: `Stop filtering by ${key}: ${v}`, onclick: () => pick(key, v, false) }, `${key}: ${v} ×`))),
    picks.size
      ? h(
          'button',
          {
            type: 'button',
            class: 'secondary small pf-clear',
            onclick: () => {
              picks.clear();
              renderSidebar();
            },
          },
          'Clear',
        )
      : '',
    propFilter.open
      ? h(
          'div',
          { class: 'pf-panel' },
          choices.map((c) => filterSection(c, valueCounts(c.key, open, picks))),
        )
      : '',
  );
  if (focused) /** @type {HTMLElement | null} */ (el.querySelector(`[data-pf="${CSS.escape(focused)}"]`))?.focus();
}

/** Tick or untick one value, then redraw the list (which redraws the filter). */
function pick(/** @type {string} */ key, /** @type {PropValue} */ v, /** @type {boolean} */ on) {
  const set = propFilter.picks.get(key) ?? new Set();
  if (on) set.add(v);
  else set.delete(v);
  if (set.size) propFilter.picks.set(key, set);
  else propFilter.picks.delete(key);
  renderSidebar();
}

/** A key's collapsible checklist; each value shows how many open minions it would let through, given the other keys' picks. */
function filterSection(/** @type {{ key: string, values: PropValue[] }} */ { key, values }, /** @type {Map<PropValue, number>} */ counts) {
  const picked = propFilter.picks.get(key) ?? new Set();
  const sec = h(
    'details',
    { class: 'pf-key', open: propFilter.openKeys.get(key) ?? picked.size > 0 },
    h('summary', { 'data-pf': `key:${key}` }, key, picked.size ? h('span', { class: 'pf-n' }, String(picked.size)) : ''),
    values.map((v) => {
      const n = counts.get(v) ?? 0;
      return h('label', { class: n ? 'pf-opt' : 'pf-opt none' }, h('input', { type: 'checkbox', checked: picked.has(v), 'data-pf': `value:${key}:${v}`, onchange: (/** @type {Event} */ e) => pick(key, v, /** @type {HTMLInputElement} */ (e.target).checked) }), String(v), h('span', { class: 'pf-n' }, String(n)));
    }),
  );
  sec.addEventListener('toggle', () => propFilter.openKeys.set(key, sec.open));
  return sec;
}

/** This person's saved views in the scheme as chips above the filter: a click ticks a view's values, ＋ saves the ticks as one. */
function renderSavedViews() {
  const el = document.getElementById('saved-views');
  const { picks, keys, views } = propFilter;
  if (!el || !views) return;
  const apply = (/** @type {Picks} */ next) => {
    propFilter.picks = next;
    renderSidebar();
  };
  const chips = views.map((v) => {
    const vp = viewPicks(v.picks, /** @type {RegKey[]} */ (keys));
    const on = picks.size > 0 && samePicks(picks, vp);
    return h(
      'span',
      { class: `tag-chip sv${on ? ' on' : ''}` },
      h('button', { type: 'button', class: 'sv-name', 'aria-pressed': String(on), title: on ? 'Show every minion again' : 'Show only these minions', onclick: () => apply(on ? new Map() : vp) }, v.name),
      on ? h('button', { type: 'button', class: 'sv-del', title: `Delete the view ${v.name}`, 'aria-label': `Delete the view ${v.name}`, onclick: () => deleteView(v) }, '🗑') : '',
    );
  });
  const unsaved = picks.size > 0 && !views.some((v) => samePicks(picks, viewPicks(v.picks, /** @type {RegKey[]} */ (keys))));
  el.replaceChildren(...chips, unsaved ? h('button', { type: 'button', class: 'secondary small sv-save', onclick: saveView }, '＋ Save view') : '');
}

// Saving and deleting show in the chips at once; the server's list replaces ours once it answers, unless a
// later save or delete changed ours since, and a refusal puts that one view back as it was.
/**
 * @param {(views: SavedView[]) => SavedView[]} next
 * @param {(projectId: number) => Promise<SavedView[]> | SavedView[] | null} send
 * @param {(views: SavedView[]) => SavedView[]} undo
 * @param {string} label
 */
function changeViews(next, send, undo, label) {
  const projectId = /** @type {number} */ (propFilter.projectId);
  /** @type {SavedView[]} */
  let mine;
  const show = (/** @type {SavedView[]} */ views) => {
    if (propFilter.projectId !== projectId) return;
    propFilter.views = mine = views;
    renderSavedViews();
  };
  optimistic({
    key: `views:${projectId}`,
    apply: () => show(next(/** @type {SavedView[]} */ (propFilter.views))),
    send: () => /** @type {Promise<SavedView[]>} */ (send(projectId)),
    undo: () => propFilter.projectId === projectId && propFilter.views && show(undo(propFilter.views)),
    label,
  }).then(
    (views) => propFilter.views === mine && show(views),
    () => {},
  );
}

function saveView() {
  const name = prompt('Name this view (only you see it):')?.trim();
  if (!name) return;
  if (/** @type {SavedView[]} */ (propFilter.views).some((v) => v.name === name) && !confirm(`Replace the view "${name}" with what's ticked now?`)) return;
  const picks = Object.fromEntries([...propFilter.picks].map(([k, set]) => [k, [...set]]));
  /** @type {SavedView} */
  const mine = { name, picks };
  /** @type {SavedView | undefined} */
  let replaced;
  changeViews(
    (views) => {
      replaced = views.find((v) => v.name === name);
      return replaced ? views.map((v) => (v === replaced ? mine : v)) : [...views, mine].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    },
    async (projectId) => {
      const views = await api(`api/projects/${projectId}/views`, { method: 'POST', body: { name, picks } });
      mine.id = views.find((/** @type {SavedView} */ v) => v.name === name)?.id; // a delete queued behind this one needs it
      return views;
    },
    // Unless a later save or delete replaced it.
    (views) => (views.includes(mine) ? (replaced ? views.map((v) => (v === mine ? /** @type {SavedView} */ (replaced) : v)) : views.filter((v) => v !== mine)) : views),
    `save the view "${name}"`,
  );
}

function deleteView(/** @type {SavedView} */ v) {
  if (!confirm(`Delete the view "${v.name}"? What's ticked stays ticked.`)) return;
  let at = -1;
  changeViews(
    (views) => {
      at = views.indexOf(v);
      return views.filter((x) => x !== v);
    },
    // A view whose save never reached the server (it failed behind this) has nothing to delete there.
    (projectId) => (v.id ? api(`api/projects/${projectId}/views/${v.id}`, { method: 'DELETE' }) : propFilter.views),
    // Back where it was, unless a later save under its name took its place or its own save never went through.
    (views) => (at < 0 || !v.id || views.some((x) => x.name === v.name) ? views : views.toSpliced(Math.min(at, views.length), 0, v)),
    `delete the view "${v.name}"`,
  );
}

/** This person saved or deleted a view in this scheme, maybe in another tab. */
export function onViewsChanged(/** @type {number} */ projectId, /** @type {string} */ name) {
  if (name !== me || view?.kind !== 'project' || projectId !== view.projectId || propFilter.projectId !== projectId) return;
  if (!propFilter.views) return renderPropFilter(); // not loaded yet: it loads them
  // The chips stay as they are until the list comes, and a save or delete clicked meanwhile keeps its own.
  const before = propFilter.views;
  api(`api/projects/${projectId}/views`).then(
    (views) => {
      if (propFilter.projectId !== projectId || propFilter.views !== before) return;
      propFilter.views = views;
      renderSavedViews();
    },
    () => {},
  );
}

/** Whether people on this scheme's page change a key: its own keys, and global ones only on Citadel's. */
const keyEditable = (/** @type {Registry} */ reg, /** @type {RegKey} */ k) => k.scope === 'scheme' || reg.globalOwner === /** @type {View} */ (view).projectId;

/** What waits on a person: proposed keys and values, and values a Taskmaster added. */
function toReview(/** @type {Registry} */ reg) {
  return reg.keys.filter((k) => keyEditable(reg, k)).flatMap((k) => [...(k.status === 'proposed' ? [k.key] : []), ...k.values.filter((v) => v.status === 'proposed' || (v.status === 'active' && !v.reviewed)).map((v) => `${k.key}: ${v.value}`)]);
}

async function loadProperties() {
  const projectId = /** @type {View} */ (view).projectId;
  const reg = await readRegistry(projectId);
  return view?.projectId === projectId ? reg : null;
}

/** The panel's Orders tab and the Orders menu's Properties row: how many property proposals wait for a person's review. */
export async function renderSettingsCount() {
  const counts = () => [.../** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.panel-tabs .props-count, .orders-pane .props-count, .settings-home .props-count'))];
  if (!counts().length) return;
  const reg = await loadProperties().catch(() => null);
  if (!reg) return;
  const waiting = toReview(reg).length;
  // Looked up again after the fetch: a route change meanwhile may have drawn new ones.
  for (const el of counts()) {
    el.textContent = String(waiting || '');
    el.title = waiting ? `${waiting} properties to review` : '';
    el.hidden = !waiting;
  }
}

/** Changes on their way, per scheme: each draw replays them over the server's copy, so a refused one drops only its own. */
/** @type {Map<number, Set<(reg: Registry) => void>>} */
const pending = new Map();
/** @type {{ pid: number, reg: Registry } | null} */
let last = null; // the server's copy the page was drawn from
/** @type {Set<string>} */
const adding = new Set();

/** The registry as a review leaves it, shown before the server answers. */
/** @param {Registry} reg @param {string} key @param {RegValue['value'] | undefined} value @param {string} action */
function reviewed(reg, key, value, action) {
  const k = reg.keys.find((x) => x.key === key);
  if (!k) return;
  if (value === undefined && action === 'reject') reg.keys = reg.keys.filter((x) => x !== k);
  else if (action === 'reject' || action === 'merge') k.values = k.values.filter((v) => v.value !== value);
  else {
    if (value === undefined) Object.assign(k, { status: 'active', reviewed: true });
    for (const v of k.values) if (value === undefined ? v.status !== 'archived' : v.value === value) Object.assign(v, { status: action === 'archive' ? 'archived' : 'active', reviewed: true });
  }
}

const openProps = new Set(); // keys (and the new-key row) left open, across redraws

export function onPropertiesChanged(/** @type {number | null} */ projectId) {
  if (view?.kind !== 'project' || (projectId !== null && projectId !== view.projectId)) return;
  forgetRegistry();
  renderSettingsCount();
  propFilter.keys = null;
  renderPropFilter();
  if (view.main === 'properties') renderPropertiesPage();
}

/** Main panel: the registry as this scheme sees it, with proposals to settle and forms to add to it. */
export function propertiesPage() {
  const p = /** @type {View} */ (view).project;
  const section = h(
    'section',
    { class: 'artifacts-main props-main' },
    h(
      'div',
      { class: 'ticket-head' },
      h('div', { class: 'row' }, ...settingsTitle(), h('span', { class: 'spacer' }), tuneUpButton(), h('a', { class: 'close-view', href: `#/p/${p.id}`, title: 'Back to the Taskmaster', 'aria-label': 'Close' }, icon('close'))),
      settingsTabs(),
      h('div', { class: 'meta' }, 'The keys and values minions and their files carry. Aliases resolve to their value.'),
    ),
    h('div', { id: 'props-body', class: 'props-body' }, loadingLine('Loading…')),
  );
  setTimeout(renderPropertiesPage);
  return section;
}

let renderSeq = 0; // a draw whose read was answered after a newer draw began is dropped
/** @param {boolean} [now] draw from the copy already here, to show a change at once */
async function renderPropertiesPage(now) {
  const body = document.getElementById('props-body');
  if (!body) return;
  const mine = ++renderSeq;
  const pid = /** @type {View} */ (view).projectId;
  /** @type {Registry | null} */
  let reg;
  try {
    const server = now && last?.pid === pid ? last.reg : await loadProperties();
    if (mine !== renderSeq) return;
    if (server) last = { pid, reg: server };
    reg = server && structuredClone(server);
    if (reg) for (const apply of pending.get(pid) ?? []) apply(reg);
  } catch (err) {
    if (mine === renderSeq) body.replaceChildren(h('p', { class: 'muted' }, /** @type {Error} */ (err).message));
    return;
  }
  if (!reg || !body.isConnected) return;
  // A form being filled in keeps its node through the redraw (anyone's registry change redraws), so what's typed stays.
  const focused = document.activeElement;
  const typing = (/** @type {HTMLFormElement} */ form) => [...form.elements].some((e) => /** @type {HTMLInputElement} */ (e).type === 'text' && (e === focused || /** @type {HTMLInputElement} */ (e).value.trim()));
  /** @type {(name: string, build: () => HTMLFormElement) => HTMLFormElement} */
  const keep = (name, build) => {
    const old = /** @type {HTMLFormElement | null} */ (body.querySelector(`form[data-form="${CSS.escape(name)}"]`));
    return old && typing(old) ? old : build();
  };
  const NEW = '\0new-key';
  const queue = pending.get(pid) ?? new Set();
  pending.set(pid, queue);
  /**
   * One change to the registry: `apply` shows it at once, the request goes behind it, and a refusal takes it off again.
   * @param {string} label @param {string} path @param {unknown} payload @param {(reg: Registry) => void} apply @param {string} [id]
   */
  const change = (label, path, payload, apply, id) =>
    optimistic({
      key: `properties:${pid}`,
      label,
      apply: () => {
        if (id) adding.add(id);
        queue.add(apply);
        renderPropertiesPage(true);
      },
      send: async () => {
        const r = await api(`api/projects/${pid}/properties/${path}`, { method: 'POST', body: payload }).finally(() => id && adding.delete(id));
        queue.delete(apply);
        // Warnings mean the server added nothing.
        if (!r.warnings?.length && last?.pid === pid) apply(last.reg);
        forgetRegistry();
        renderPropertiesPage(!!r.warnings?.length);
        renderSettingsCount();
        return r;
      },
      undo: () => {
        queue.delete(apply);
        renderPropertiesPage(true);
      },
    });
  /**
   * An add: a second press while it is on its way sends nothing.
   * @param {string} what @param {string} path @param {unknown} payload @param {(reg: Registry) => void} apply @param {() => void} done
   * @returns {Promise<string[] | null>}
   */
  const addThen = async (what, path, payload, apply, done) => {
    const id = `${pid}:${path}:${JSON.stringify(payload)}`;
    if (adding.has(id)) return null;
    try {
      const r = await change(`add ${what}`, path, payload, apply, id);
      if (r.warnings?.length) return r.warnings;
      done();
    } catch {} // undone, and the toast said why
    return null;
  };
  const review = (/** @type {RegKey} */ k, /** @type {RegValue | null} */ v, /** @type {string} */ action, extra = {}) => change(`${action} ${v ? `${k.key}: ${v.value}` : k.key}`, 'review', { key: k.key, value: v?.value, action, ...extra }, (r) => reviewed(r, k.key, v?.value, action));
  const btn = (/** @type {string} */ label, /** @type {string} */ title, /** @type {() => unknown} */ onclick) => h('button', { type: 'button', class: 'secondary small', title, onclick }, label);

  const keyBlock = (/** @type {RegKey} */ k) => {
    const edit = keyEditable(/** @type {Registry} */ (reg), k);
    const kind = k.value_kind === 'integer' ? 'a whole number' : k.value_kind === 'user' ? "a person's login name" : k.value_kind === 'text' ? 'free text' : k.multi ? 'one or more values' : 'one value';
    const values = k.values.filter((v) => v.status !== 'archived');
    const archived = k.values.filter((v) => v.status === 'archived');
    const valueChip = (/** @type {RegValue} */ v) => {
      const flag = v.status === 'proposed' ? 'proposed' : !v.reviewed ? 'new' : '';
      const actions = !edit
        ? []
        : v.status === 'proposed'
          ? [btn('Approve', `Make ${k.key}: ${v.value} usable`, () => review(k, v, 'approve')), btn('Reject', 'Drop the proposal', () => review(k, v, 'reject'))]
          : [
              flag ? btn('Approve', `Mark ${k.key}: ${v.value} as reviewed`, () => review(k, v, 'approve')) : '',
              btn('Merge…', `Merge ${v.value} into another value: it becomes an alias, and what carries it moves over`, () => {
                const into = prompt(
                  `Merge ${k.key}: ${v.value} into which value?\n${values
                    .filter((o) => o !== v && o.status === 'active')
                    .map((o) => o.value)
                    .join(', ')}`,
                );
                if (into) review(k, v, 'merge', { into: into.trim() });
              }),
              btn('Archive', 'Stop offering it; what has it keeps it', () => review(k, v, 'archive')),
            ];
      return h(
        'div',
        { class: `pv-row${flag ? ` ${flag}` : ''}` },
        h('span', { class: 'pv' }, v.value),
        v.aliases.length ? h('span', { class: 'muted small' }, `also ${v.aliases.join(', ')}`) : '',
        flag ? h('span', { class: 'pv-flag' }, flag === 'new' ? `new · ${v.created_by}` : `proposed · ${v.created_by}`) : '',
        v.description ? h('span', { class: 'muted small pv-desc' }, threadRefs(v.description)) : '',
        h('span', { class: 'spacer' }),
        ...actions,
      );
    };
    const addForm = () => {
      const value = h('input', { type: 'text', placeholder: 'new value', 'aria-label': `New ${k.key} value`, autocomplete: 'off' });
      const aliases = h('input', { type: 'text', placeholder: 'aliases, comma-separated', 'aria-label': 'Aliases', autocomplete: 'off' });
      const warn = h('div', { class: 'pv-warn' });
      const add = async (/** @type {boolean} */ force) => {
        const payload = {
          key: k.key,
          force,
          values: [
            {
              value: value.value.trim(),
              aliases: aliases.value
                .split(',')
                .map((a) => a.trim())
                .filter(Boolean),
            },
          ],
        };
        const [{ value: name, aliases: also }] = payload.values;
        const warnings = await addThen(
          `${k.key}: ${name}`,
          'values',
          payload,
          (r) => {
            const values = r.keys.find((x) => x.key === k.key)?.values;
            if (values && !values.some((v) => v.value === name)) values.push(/** @type {RegValue} */ ({ value: name, aliases: also, status: 'active', reviewed: true, created_by: 'you', description: '' }));
          },
          // Not over the next value, typed while this one was saving.
          () => value.value.trim() === name && form.reset(),
        );
        warn.replaceChildren(...(warnings ? [h('span', {}, warnings.join(' ')), btn('Add anyway', 'It really is different', () => add(true))] : []));
      };
      const form = h(
        'form',
        {
          class: 'row pv-add',
          'data-form': `values:${k.key}`,
          onsubmit: (/** @type {Event} */ e) => {
            e.preventDefault();
            if (value.value.trim()) add(false);
          },
        },
        value,
        aliases,
        h('button', { type: 'submit', class: 'small' }, 'Add'),
        warn,
      );
      return form;
    };
    // Approving a key approves every value listed under it too.
    const waiting = values.filter((v) => v.status === 'proposed' || !v.reviewed).length;
    const approveKey = waiting ? `Approve key + ${waiting} value${waiting === 1 ? '' : 's'}` : 'Approve key';
    // A row that opens (#997); its open state outlives the redraw every registry change causes.
    const summary = [k.key, kind, k.status === 'proposed' ? `proposed by ${k.created_by}` : values.length ? `${values.length} value${values.length === 1 ? '' : 's'}` : '', waiting && k.status !== 'proposed' ? `${waiting} to review` : ''].filter(Boolean).join(' · ');
    const [row] = settingsRow(
      { icon: 'tag', hue: k.status === 'proposed' || waiting ? 'waiting' : k.scope === 'global' ? 'ink' : 'accent', title: k.label || k.key, summary, open: openProps.has(k.key) },
      edit && k.status === 'proposed'
        ? h(
            'div',
            { class: 'row' },
            btn(approveKey, waiting ? 'Make it and its values usable; archive or merge single values after' : 'Make it usable', () => review(k, null, 'approve')),
            btn('Reject', 'Drop the proposal', () => review(k, null, 'reject')),
          )
        : '',
      k.description ? h('p', { class: 'muted small prop-desc' }, threadRefs(k.description)) : '',
      values.length ? h('div', { class: 'pv-list' }, values.map(valueChip)) : '',
      archived.length
        ? h(
            'p',
            { class: 'muted small' },
            'Archived: ',
            archived.map((v) => [v.value, ' ', edit ? btn('Restore', `Offer ${v.value} again`, () => review(k, v, 'restore')) : '', ' ']),
          )
        : '',
      edit && k.value_kind === 'enum' && k.status !== 'archived' ? keep(`values:${k.key}`, addForm) : '',
    );
    row.classList.add('prop-key');
    row.addEventListener('toggle', () => openProps[row.open ? 'add' : 'delete'](k.key));
    return row;
  };

  const newKeyForm = () => {
    const key = h('input', { type: 'text', placeholder: 'camelCase key', 'aria-label': 'Key', autocomplete: 'off' });
    const label = h('input', { type: 'text', placeholder: 'Label', 'aria-label': 'Label', autocomplete: 'off' });
    const description = h('input', { type: 'text', placeholder: 'What it means and when to set it', 'aria-label': 'Description', autocomplete: 'off' });
    const kind = h(
      'select',
      { 'aria-label': 'Kind of value' },
      ['enum', 'integer', 'user', 'text'].map((v) => h('option', { value: v }, { enum: 'a list of values', integer: 'a whole number', user: 'a login name', text: 'free text' }[v])),
    );
    const multi = h('input', { type: 'checkbox' });
    const global = h('input', { type: 'checkbox' });
    const warn = h('div', { class: 'pv-warn' });
    const add = async (/** @type {boolean} */ force) => {
      const made = { key: key.value.trim(), label: label.value, description: description.value, value_kind: kind.value, multi: multi.checked, global: global.checked, force };
      const warnings = await addThen(
        made.key,
        'keys',
        made,
        (r) => {
          if (!r.keys.some((x) => x.key === made.key)) r.keys.push(/** @type {RegKey} */ (/** @type {unknown} */ ({ ...made, status: 'active', scope: made.global ? 'global' : 'scheme', values: [], created_by: 'you' })));
        },
        () => key.value.trim() === made.key && form.reset(),
      );
      warn.replaceChildren(...(warnings ? [h('span', {}, warnings.join(' ')), btn('Add anyway', 'It really is different', () => add(true))] : []));
    };
    const form = h(
      'form',
      {
        class: 'prop-new-key',
        'data-form': 'new-key',
        onsubmit: (/** @type {Event} */ e) => {
          e.preventDefault();
          if (key.value.trim()) add(false);
        },
      },
      h('div', { class: 'row pv-add' }, key, label, kind, h('label', { class: 'small' }, multi, ' several'), /** @type {Registry} */ (reg).globalOwner === /** @type {View} */ (view).projectId ? h('label', { class: 'small' }, global, ' every scheme') : ''),
      h('div', { class: 'row pv-add' }, description, h('button', { type: 'submit', class: 'small' }, 'Add key')),
      warn,
    );
    return form;
  };
  const newKeyRow = () => {
    const form = keep('new-key', newKeyForm);
    const [row] = settingsRow({ icon: 'plugplus', hue: 'done', title: 'New key', summary: 'Add a key for minions to carry', open: openProps.has(NEW) || typing(form) }, form);
    row.addEventListener('toggle', () => openProps[row.open ? 'add' : 'delete'](NEW));
    return row;
  };

  const live = (/** @type {RegKey} */ k) => k.status !== 'archived';
  const global = /** @type {Registry} */ (reg).keys.filter((k) => k.scope === 'global' && live(k));
  const own = /** @type {Registry} */ (reg).keys.filter((k) => k.scope === 'scheme' && live(k));
  body.replaceChildren(
    ...[
      h('h3', { class: 'settings-section' }, 'All schemes'),
      /** @type {Registry} */ (reg).globalOwner === /** @type {View} */ (view).projectId ? '' : settingsHelp('These belong to the whole app; change them from the Citadel scheme.'),
      h('div', { class: 'settings-rows' }, ...global.map(keyBlock)),
      h('h3', { class: 'settings-section' }, /** @type {View} */ (view).project.name),
      h('div', { class: 'settings-rows' }, ...(own.length ? own.map(keyBlock) : [h('p', { class: 'muted small settings-empty' }, 'No keys of its own yet.')])),
      h('h3', { class: 'settings-section' }, 'Add'),
      h('div', { class: 'settings-rows' }, newKeyRow()),
    ].filter(Boolean),
  );
  if (focused?.isConnected && !body.contains(document.activeElement) && body.contains(focused)) /** @type {HTMLElement} */ (focused).focus({ preventScroll: true });
}
