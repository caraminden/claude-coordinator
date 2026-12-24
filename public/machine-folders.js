// "Folders minions may use" on a computer's open row (#2939): one list and one Add for both kinds. A folder for the minions
// in your schemes is added from here through its agent (#2373); one only your marked minions reach (/host/<name>, Build 7 T8)
// is listed on that PC itself, so its Add and Remove end in a line to run there.
import { api, h, view } from './base.js';
import { moreHelp, toneChip } from './look.js';
import { isMine } from './machine-card.js';
import { managesRoles } from './machine-role-cards.js';
import { folderName, markedFolderCommand, markedFolderRemove } from './machine-worker-row.js';
import { optimistic } from './ui/optimistic.js';
import { toast } from './ui/status.js';

/** @typedef {import('./types.js').MachineRow} Row */
/** @typedef {Row['workspaces'][number] & { gone?: boolean }} FolderRow */
/** @typedef {{ id: number, name: string, repo: string, lent?: boolean }} CloneScheme */
/** @typedef {{ id: number, name: string, why: string }} SkippedScheme */
/** @typedef {{ paths: string[], schemes: CloneScheme[], skipped?: SkippedScheme[], loading?: boolean, failed?: boolean, at?: number }} FolderHints */
/** @typedef {{ who: 'schemes' | 'marked', path: string, name: string | null, write: boolean }} Draft `name` null: taken from the path */
/**
 * How the page changes its list: a change to a row, a row as the server answered, a PATCH of its fields, a redraw.
 * @typedef {{ change: (m: Row, change: (row: Row) => void) => void, put: (row: Row | undefined) => void, patch: (m: Row, fields: Partial<Row>, label: string) => void, redraw: () => void }} Hooks
 */

/** What the agent found to suggest and the schemes to clone, fetched once per machine while the page is open (#2373). @type {Map<number, FolderHints>} */
const folderHints = new Map();
/** The Add open on each machine, half-typed path included, kept over redraws. @type {Map<number, Draft>} */
const adding = new Map();
/** The failed clones dismissed, by when they started. @type {Set<number>} */
const clonesSeen = new Set();
/** The marked folder whose Remove line shows: "<machine>:<name>". */
let removing = '';

/** @param {Row} m @param {Hooks} hooks @returns {FolderHints} */
function hintsFor(m, { redraw }) {
  const had = folderHints.get(m.id);
  // A failed ask is asked again on a draw 15 s later, so a blip doesn't stick until the page reloads.
  if (!had || (had.failed && Date.now() - (had.at ?? 0) > 15_000)) {
    folderHints.set(m.id, { paths: [], schemes: [], loading: true });
    api(`api/machines/${m.id}/folders/suggest`)
      .then((r) => folderHints.set(m.id, { paths: r.paths ?? [], schemes: r.schemes ?? [], skipped: r.skipped ?? [] }))
      .catch(() => folderHints.set(m.id, { paths: [], schemes: [], failed: true, at: Date.now() }))
      .finally(redraw);
  }
  return /** @type {FolderHints} */ (folderHints.get(m.id));
}

/** The row as the page holds it now: an answer may have replaced `m`. @param {Row} m @returns {Row} */
const current = (m) => /** @type {Row[]} */ (view?.machines ?? []).find((x) => x.id === m.id) ?? m;

/** Lets the minions in its schemes use a folder, or stops them. @param {Row} m @param {string} name @param {boolean} on @param {Hooks} hooks */
function lendFolder(m, name, on, { patch }) {
  const lend = current(m).lend ?? { server: null, workspaces: [] };
  const rest = lend.workspaces.filter((n) => n !== name);
  patch(m, { lend: { ...lend, workspaces: on ? [...rest, name] : rest } }, `${on ? 'let minions use' : 'keep minions out of'} ${name} on ${m.name}`);
}

/** Adds a folder by its path: it shows at once as adding, and goes again with a toast if the agent refuses it. @param {Row} m @param {string} path @param {Hooks} hooks */
function addFolder(m, path, hooks) {
  /** @type {FolderRow} */
  const pending = { name: path.split(/[\\/]/).filter(Boolean).pop() || path, path, read: [], tasks: [], adding: true };
  optimistic({
    key: `machine:${m.id}:folders`,
    apply: () => hooks.change(m, (x) => (x.workspaces = [...(x.workspaces ?? []), pending])),
    send: () =>
      api(`api/machines/${m.id}/folders`, { method: 'POST', body: { path } }).then((r) => {
        folderHints.delete(m.id);
        hooks.put(r.machine);
        // Its Add said who uses it, so it is lent too: the agent's answer alone only lists it.
        if (r.name && !r.machine?.lend?.workspaces.includes(r.name)) lendFolder(m, r.name, true, hooks);
      }),
    undo: () => hooks.change(m, (x) => (x.workspaces = (x.workspaces ?? []).filter((w) => w !== pending))),
    label: `add ${path} to ${m.name}`,
  });
}

/** Takes a folder out of machine-agent.json there (the folder itself stays), after a confirm that says what goes with it. @param {Row} m @param {FolderRow} w @param {Hooks} hooks */
function removeFolder(m, w, hooks) {
  const tasks = w.tasks?.length ?? 0;
  const extra = [tasks ? `its ${tasks === 1 ? 'task' : `${tasks} tasks`}` : '', w.read?.length ? 'its read folders' : ''].filter(Boolean).join(' and ');
  if (!confirm(`Take ${w.name} off ${m.name}? Minions lose it, and its entry in machine-agent.json goes${extra ? `, with ${extra}` : ''}. The folder itself stays on that computer.`)) return;
  const mark = (/** @type {boolean} */ on) => hooks.change(m, (x) => (x.workspaces = (x.workspaces ?? []).map((y) => (y.name === w.name ? { ...y, removing: on } : y))));
  optimistic({
    key: `machine:${m.id}:folders`,
    apply: () => mark(true),
    send: () => api(`api/machines/${m.id}/folders/${encodeURIComponent(w.name)}`, { method: 'DELETE' }).then((r) => hooks.put(r.machine)),
    undo: () => mark(false),
    label: `take ${w.name} off ${m.name}`,
  });
}

/** Clones a scheme's repo there: the row says it is cloning (the server keeps that), then the folder shows or why not. @param {Row} m @param {CloneScheme} scheme @param {Hooks} hooks */
function cloneFolder(m, scheme, hooks) {
  optimistic({
    key: `machine:${m.id}:clone`,
    apply: () => hooks.change(m, (x) => (x.folder_clone = { scheme: scheme.name, repo: scheme.repo, state: 'cloning', error: null, since: Date.now() })),
    send: () => api(`api/machines/${m.id}/folders/clone`, { method: 'POST', body: { scheme: scheme.id } }).then((r) => hooks.put(r.machine)),
    undo: () => hooks.change(m, (x) => (x.folder_clone = null)),
    label: `clone ${scheme.repo} on ${m.name}`,
  });
}

/** The scheme's-repo dropdown under the path box. @param {Row} m @param {Hooks} hooks */
function clonePick(m, hooks) {
  const hints = hintsFor(m, hooks);
  const pick = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      { id: `machine-${m.id}-folder-clone`, 'aria-label': `A scheme's repo to clone on ${m.name}`, disabled: m.folder_clone?.state === 'cloning' || !hints.schemes.length },
      h('option', { value: '' }, hints.loading ? 'Loading schemes…' : hints.failed ? "Couldn't ask its agent: try again shortly" : hints.schemes.length ? "Or clone a scheme's repo…" : 'No scheme of yours has a GitHub repo'),
      ...hints.schemes.map((s) => h('option', { value: String(s.id) }, `${s.name} (${s.repo})${s.lent ? ' · lent here' : ''}`)),
    )
  );
  pick.onchange = () => {
    const s = hints.schemes.find((x) => String(x.id) === pick.value);
    pick.blur();
    if (s) adding.delete(m.id), cloneFolder(m, s, hooks);
  };
  const skipped = hints.skipped?.length ? ` Not listed: ${hints.skipped.map((x) => `${x.name} (${x.why})`).join('; ')}.` : '';
  return h('div', { class: 'row' }, pick, moreHelp(`clone-${m.id}`, 'Where a clone goes', `A clone goes in ${m.report?.os === 'windows' ? 'C:\\work' : '~/work'}, using the GitHub login already on that computer; Citadel sends none.${skipped}`));
}

/** The open Add: the path, who uses it, and for marked minions the line to run there. @param {Row} m @param {Draft} d @param {{ schemes: boolean, marked: boolean }} can @param {Hooks} hooks */
function adder(m, d, can, hooks) {
  const { redraw } = hooks;
  const win = m.report?.os === 'windows' || !!m.worker?.wsl;
  const id = `machine-${m.id}-folder`;
  const marked = d.who === 'marked';
  const path = /** @type {HTMLInputElement} */ (h('input', { id: `${id}-path`, list: marked ? null : `${id}-hints`, value: d.path, placeholder: win ? 'C:\\work\\my-repo' : '/home/you/my-repo', autocomplete: 'off', spellcheck: 'false', 'aria-label': `A folder on ${m.name}: its full path` }));
  const name = /** @type {HTMLInputElement} */ (h('input', { id: `${id}-name`, value: d.name ?? folderName(d.path), maxlength: 40, autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Its short name, for minions' }));
  const line = h('div', { class: 'worker-command' });
  const draw = () => line.replaceChildren(markedFolderCommand(m, { name: name.value.trim(), path: d.path, write: d.write }) ?? h('p', { class: 'muted small' }, 'Type its full path, and a short name (a-z, 0-9, - and _), to get the line that adds it.'));
  path.oninput = () => {
    d.path = path.value;
    if (d.name === null) name.value = folderName(d.path);
    draw();
  };
  name.oninput = () => {
    d.name = name.value;
    draw();
  };
  const go = () => {
    const p = path.value.trim();
    if (!p) return void (toast(`Type the full path of a folder on ${m.name} first`), path.focus());
    adding.delete(m.id);
    path.blur();
    addFolder(m, p, hooks);
  };
  if (!marked) path.onkeydown = (/** @type {KeyboardEvent} */ e) => e.key === 'Enter' && go();
  const who = (/** @type {Draft['who']} */ to, /** @type {string} */ words, /** @type {string} */ why) =>
    h('button', { type: 'button', class: `chip${d.who === to ? ' on' : ''}`, 'aria-pressed': String(d.who === to), disabled: !can[to], title: can[to] ? undefined : why, onclick: () => ((d.who = to), redraw()) }, words);
  const write = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox', id: `${id}-write`, checked: d.write }));
  write.onchange = () => {
    d.write = write.checked;
    draw();
  };
  if (marked) draw();
  return h(
    'div',
    { class: 'machine-folder-add' },
    h('label', { class: 'small', for: path.id }, `Folder on ${m.name}`),
    path,
    h('div', { class: 'small', id: `${id}-who` }, 'Who uses it?'),
    h('div', { class: 'row', role: 'group', 'aria-labelledby': `${id}-who` }, who('schemes', 'Minions in my schemes', 'Its agent has to be online, and up to date, to add one'), who('marked', 'Only my marked minions', 'For a computer your own minions run on')),
    marked
      ? [
          h('p', { class: 'muted small' }, `Only a minion marked to run on ${m.name}, on your own turn, sees it, at /host/${folderName(d.path) || '<name>'}.`),
          h('label', { class: 'small', for: name.id }, 'Its short name'),
          name,
          h('label', { class: 'row small machine-lend-tick' }, write, h('span', {}, 'Minions may write there (read-only otherwise)')),
          h('p', { class: 'cui-notice small', 'data-tone': 'warn' }, h('b', {}, "Citadel can't roll these folders back."), ' What a minion changes or deletes there stays changed. Keep a backup of anything in them you care about, and give write access only where you need it.'),
          h('p', { class: 'small' }, `This kind is added on the computer itself. In ${win ? 'PowerShell' : 'a terminal'} on ${m.name}:`),
          line,
        ]
      : h('datalist', { id: `${id}-hints` }, ...hintsFor(m, hooks).paths.map((p) => h('option', { value: p }))),
    h('div', { class: 'row' }, marked ? null : h('button', { type: 'button', onclick: go }, 'Add folder'), h('button', { type: 'button', class: 'secondary', onclick: () => (adding.delete(m.id), redraw()) }, marked ? 'Done' : 'Cancel')),
    marked ? null : clonePick(m, hooks),
  );
}

/** How a clone of a scheme's repo is going, or why it failed. @param {Row} m @param {Hooks} hooks */
function cloneNote(m, { redraw }) {
  const c = m.folder_clone;
  if (c?.state === 'cloning') return h('p', { class: 'cui-notice small', 'data-tone': 'info', role: 'status' }, h('span', { class: 'cui-spin', 'aria-hidden': 'true' }), ` Cloning ${c.repo} for ${c.scheme}… it shows here to tick once it's there.`);
  if (c?.state !== 'failed' || clonesSeen.has(c.since)) return null;
  return h('p', { class: 'cui-notice small', 'data-tone': 'danger', role: 'alert' }, `Couldn't clone ${c.repo}: ${c.error} `, h('button', { type: 'button', class: 'link', onclick: () => (clonesSeen.add(c.since), redraw()) }, 'Dismiss'));
}

/** One line of the list. @param {{ name: string, path?: string, act?: Node | null }} o @param {...(Node | string | null)} under */
const line = ({ name, path, act }, ...under) => h('div', { class: 'mfolder', 'data-folder': name }, h('div', { class: 'mfolder-text' }, h('code', {}, path ?? name), h('div', { class: 'small mfolder-who' }, ...under)), act ?? null);

/**
 * The box: each folder with who uses it, and one Add.
 * @param {Row} m @param {Hooks} hooks
 */
export function foldersPart(m, hooks) {
  const { redraw } = hooks;
  const w = m.worker?.host ? m.worker : null;
  const mine = isMine(m);
  const lend = m.lend ?? { server: null, workspaces: [] };
  const managed = m.managed !== false;
  const listed = /** @type {FolderRow[]} */ (m.workspaces ?? []);
  // Ticked but not there now (removed from that computer, or it is offline): still shown, so it can be unticked.
  const gone = managed ? lend.workspaces.filter((n) => !listed.some((x) => x.name === n)) : [];
  const marks = w?.folders ?? [];
  const can = { schemes: mine && m.managed === true && m.folders_here === true, marked: mine && !!w };
  const tick = (/** @type {string} */ name) => {
    const box = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox', checked: lend.workspaces.includes(name), disabled: !managesRoles(m) }));
    box.onchange = () => lendFolder(m, name, box.checked, hooks);
    return h('label', { class: 'row machine-lend-tick' }, box, h('span', {}, 'Minions in my schemes'));
  };
  const quiet = (/** @type {string} */ words, /** @type {string} */ label, /** @type {() => void} */ onclick, title = '') => h('button', { type: 'button', class: 'secondary small', 'aria-label': label, title: title || undefined, onclick }, words);
  const rows = [
    ...listed.map((x) =>
      x.adding || x.removing
        ? line({ name: x.name, path: x.path }, h('span', { class: 'muted machine-folder-busy' }, x.adding ? 'Adding…' : 'Taking off…'))
        : line(
            { name: x.name, path: x.path, act: can.schemes ? quiet('Remove', `Remove ${x.name}`, () => removeFolder(m, x, hooks), 'Take it out of machine-agent.json there; the folder itself stays') : null },
            managed ? tick(x.name) : h('span', { class: 'muted' }, m.workspace_tools ? 'Minions in my schemes' : 'No minion uses it'),
          ),
    ),
    ...gone.map((n) => line({ name: n }, tick(n), h('span', { class: 'muted' }, m.managed === true ? 'Not found there now' : 'Shows its path once it connects'))),
    ...marks.map((f) => {
      const key = `${m.id}:${f.name}`;
      return [
        line(
          { name: `host-${f.name}`, path: f.path, act: mine ? quiet(removing === key ? 'Close' : 'Remove', `Remove ${f.name}`, () => ((removing = removing === key ? '' : key), redraw())) : null },
          h('span', { class: 'muted' }, 'Only my marked minions, at ', h('code', {}, `/host/${f.name}`)),
          toneChip(f.write ? 'warn' : 'neutral', f.write ? 'read-write' : 'read-only'),
          f.ready ? null : toneChip('warn', 'not mounted'),
        ),
        removing === key ? h('div', { class: 'worker-command' }, h('p', { class: 'small' }, `To take ${f.name} off, run this on ${m.name}. The folder itself stays.`), markedFolderRemove(m, f.name)) : null,
      ];
    }),
  ].flat();
  if (!rows.length && !mine) return null;
  const draft = adding.get(m.id);
  const offline = !m.online;
  const old = mine && m.managed === true && !m.folders_here && (m.report?.agent ?? 0) < 9;
  const tools = (m.roles ?? []).find((r) => r.role === 'tools');
  const why = offline ? 'Its agent has to be online to add one' : 'Its agent is too old to add one from here';
  return h(
    'section',
    { class: 'mbox mfolders' },
    h('div', { class: 'mbox-head' }, h('div', { class: 'mbox-title' }, h('h4', {}, 'Folders minions may use'))),
    ...rows,
    rows.length ? null : h('p', { class: 'muted small' }, 'No folders yet.'),
    w && w.folders === null && !offline ? h('p', { class: 'muted small' }, 'Folders for your marked minions show once its worker is back.') : null,
    ...(w?.folder_problems ?? []).map((p) => h('p', { class: 'cui-notice small', 'data-tone': 'danger' }, p)),
    lend.workspaces.length && managed && tools && !tools.on ? h('p', { class: 'muted small' }, 'Tools and folders is off above, so no scheme gets these yet.') : null,
    cloneNote(m, hooks),
    old ? h('p', { class: 'cui-notice small', 'data-tone': 'info' }, m.agent_self_update ? 'Its agent adds folders from here once it updates itself, after the next deploy.' : 'Update its agent (Update, on its row) to add folders from here.') : null,
    !mine
      ? null
      : draft
        ? adder(m, draft, can, hooks)
        : h(
            'button',
            {
              type: 'button',
              class: 'secondary mfolder-new',
              id: `machine-${m.id}-folder-new`,
              disabled: !can.schemes && !can.marked,
              title: can.schemes || can.marked ? undefined : why,
              onclick: () => (adding.set(m.id, { who: can.schemes ? 'schemes' : 'marked', path: '', name: null, write: false }), redraw(), document.getElementById(`machine-${m.id}-folder-path`)?.focus()),
            },
            '+ Add a folder',
          ),
  );
}
