// A lent folder's tasks, read folders and git sync, and the screenshots switch, edited on its machine's card (#2468).
// Cara, 2026-11-29: "We should make it able to do everything via the UI". Each change goes to the machine's agent,
// which writes only that entry of machine-agent.json (public/machine-folders-agent.mjs editFolders); a task stays a
// fixed command with no shell, and only its owner or an admin edits it here (src/routes/machine-folders.ts).
import { api, h } from './base.js';
import { toneChip } from './look.js';
import { optimistic } from './ui/optimistic.js';
import { toast } from './ui/status.js';

/** @typedef {import('./types.js').MachineRow} Row */
/** @typedef {Row['workspaces'][number]} FolderRow */
/** @typedef {import('./machine-types.d.ts').MachineTask} Task */
/** @typedef {{ change: (m: Row, edit: (row: Row) => void) => void, put: (row: Row | undefined) => void }} RowHooks */
/** @typedef {{ was: string | null, name: string, command: string, args: boolean, about: string, run?: string[] }} TaskDraft */

/**
 * A command line split into its parts, the way a person writes one: spaces split, "double" or 'single' quotes keep
 * spaces in one part, and nothing else is special (a Windows path's backslashes stay). open: a quote never closed.
 * @param {string} line @returns {{ argv: string[], open: boolean }}
 */
export function splitCommand(line) {
  /** @type {string[]} */
  const argv = [];
  /** @type {string | null} */
  let part = null;
  /** @type {string | null} */
  let quote = null;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null;
      else part += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      part ??= '';
    } else if (/\s/.test(ch)) {
      if (part !== null) argv.push(part);
      part = null;
    } else part = (part ?? '') + ch;
  }
  if (part !== null) argv.push(part);
  return { argv, open: quote !== null };
}

/** The parts back as a line splitCommand reads the same: a part with a space or a quote in it is quoted. @param {string[]} argv */
export const joinCommand = (argv) => argv.map((a) => (a && !/[\s"']/.test(a) ? a : a.includes('"') ? `'${a}'` : `"${a}"`)).join(' ');

/** The task form open per folder, as typed, kept over redraws: by `${machine id}:${folder}`. @type {Map<string, TaskDraft>} */
const drafts = new Map();
/** A half-typed read folder per folder. @type {Map<string, string>} */
const readDrafts = new Map();

/** @param {Row} m @param {string} folder */
const at = (m, folder) => `api/machines/${m.id}/folders/${encodeURIComponent(folder)}`;

/** Changes one folder of the row the list holds. @param {RowHooks} hooks @param {Row} m @param {string} folder @param {(w: FolderRow) => FolderRow} edit */
const changeFolder = (hooks, m, folder, edit) => hooks.change(m, (x) => (x.workspaces = (x.workspaces ?? []).map((w) => (w.name === folder ? edit(w) : w))));

/** Saves a draft as a task: it shows at once, and goes back with a toast if the agent refuses it. @param {RowHooks} hooks @param {Row} m @param {FolderRow} w @param {TaskDraft} d */
function saveTask(hooks, m, w, d) {
  const name = d.name.trim();
  // A command as written in the file, left as it was: its exact parts, even ones no line of text can quote (both ' and ").
  const { argv, open } = d.run && d.command === joinCommand(d.run) ? { argv: d.run, open: false } : splitCommand(d.command);
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(name)) return toast("A task's name is letters, digits, - and _, at most 40");
  if (open) return toast('A quote in the command is never closed');
  if (!argv.length) return toast('Type the command: the program, then its arguments');
  if ((w.tasks ?? []).some((t) => t.name === name && t.name !== d.was)) return toast(`${w.name} already has a task called ${name}`);
  const before = w.tasks ?? [];
  /** @type {Task} */
  const task = { name, run: argv, about: d.about.trim(), args: d.args };
  const key = `${m.id}:${w.name}`;
  drafts.delete(key);
  optimistic({
    key: `machine:${m.id}:folders`,
    apply: () => changeFolder(hooks, m, w.name, (x) => ({ ...x, tasks: d.was ? (x.tasks ?? []).map((t) => (t.name === d.was ? task : t)) : [...(x.tasks ?? []), task] })),
    send: () => api(`${at(m, w.name)}/tasks/${encodeURIComponent(name)}`, { method: 'PUT', body: { run: argv, about: task.about, args: d.args, ...(d.was && d.was !== name ? { was: d.was } : {}) } }).then((r) => hooks.put(r.machine)),
    undo: () => {
      changeFolder(hooks, m, w.name, (x) => ({ ...x, tasks: before }));
      drafts.set(key, d);
    },
    label: `${d.was ? 'change' : 'add'} task ${name} on ${m.name}`,
  });
}

/** @param {RowHooks} hooks @param {Row} m @param {FolderRow} w @param {Task} t */
function removeTask(hooks, m, w, t) {
  if (!confirm(`Take task ${t.name} off ${w.name}? Minions can no longer run ${joinCommand(t.run)} there.`)) return;
  const before = w.tasks ?? [];
  optimistic({
    key: `machine:${m.id}:folders`,
    apply: () => changeFolder(hooks, m, w.name, (x) => ({ ...x, tasks: (x.tasks ?? []).filter((y) => y.name !== t.name) })),
    send: () => api(`${at(m, w.name)}/tasks/${encodeURIComponent(t.name)}`, { method: 'DELETE' }).then((r) => hooks.put(r.machine)),
    undo: () => changeFolder(hooks, m, w.name, (x) => ({ ...x, tasks: before })),
    label: `take task ${t.name} off ${m.name}`,
  });
}

/** @param {RowHooks} hooks @param {Row} m @param {FolderRow} w @param {string} path @param {boolean} remove */
function changeRead(hooks, m, w, path, remove) {
  const before = w.read ?? [];
  optimistic({
    key: `machine:${m.id}:folders`,
    apply: () => changeFolder(hooks, m, w.name, (x) => ({ ...x, read: remove ? (x.read ?? []).filter((r) => r !== path) : [...(x.read ?? []), path] })),
    send: () =>
      api(`${at(m, w.name)}/read`, { method: 'POST', body: { path, ...(remove ? { remove: true } : {}) } }).then((r) => {
        if (!remove) readDrafts.delete(`${m.id}:${w.name}`);
        hooks.put(r.machine);
      }),
    undo: () => changeFolder(hooks, m, w.name, (x) => ({ ...x, read: before })),
    label: `${remove ? 'take out' : 'add'} read folder ${path} on ${m.name}`,
  });
}

/** @param {RowHooks} hooks @param {Row} m @param {FolderRow} w @param {boolean} on */
function setGitSync(hooks, m, w, on) {
  optimistic({
    key: `machine:${m.id}:folders`,
    apply: () => changeFolder(hooks, m, w.name, (x) => ({ ...x, git_sync: on })),
    send: () => api(at(m, w.name), { method: 'PATCH', body: { git_sync: on } }).then((r) => hooks.put(r.machine)),
    undo: () => changeFolder(hooks, m, w.name, (x) => ({ ...x, git_sync: !on })),
    label: `turn git sync ${on ? 'on' : 'off'} for ${w.name}`,
  });
}

/** The form for a new task or one being changed. @param {RowHooks} hooks @param {Row} m @param {FolderRow} w @param {TaskDraft} d @param {() => void} redraw */
function taskForm(hooks, m, w, d, redraw) {
  const id = `machine-${m.id}-${w.name}-task`;
  const name = h('input', { id: `${id}-name`, value: d.name, placeholder: 'build', autocomplete: 'off', maxlength: 40 });
  const command = h('input', { id: `${id}-run`, value: d.command, placeholder: m.report?.os === 'windows' ? 'dotnet build Game.sln' : 'make all', autocomplete: 'off', spellcheck: 'false' });
  const about = h('input', { id: `${id}-about`, value: d.about, placeholder: 'What it does, for minions', autocomplete: 'off', maxlength: 200 });
  const args = h('input', { id: `${id}-args`, type: 'checkbox', checked: d.args });
  const parts = h('div', { class: 'machine-task-argv small' });
  const showParts = () => {
    const { argv, open } = splitCommand(command.value);
    parts.replaceChildren(...(argv.length ? [h('span', { class: 'muted' }, 'Runs '), ...argv.map((a) => h('code', {}, a))] : [h('span', { class: 'muted' }, 'The program, then its arguments. Quote a part with spaces in it.')]), open ? h('span', { class: 'error' }, ' a quote is never closed') : '');
  };
  showParts();
  const keep = () => drafts.set(`${m.id}:${w.name}`, { ...d, name: name.value, command: command.value, about: about.value, args: args.checked });
  for (const el of [name, command, about, args]) el.addEventListener('input', keep);
  args.addEventListener('change', keep);
  command.addEventListener('input', showParts);
  const save = () => (keep(), saveTask(hooks, m, w, /** @type {TaskDraft} */ (drafts.get(`${m.id}:${w.name}`))));
  for (const el of [name, command, about]) el.addEventListener('keydown', (e) => /** @type {KeyboardEvent} */ (e).key === 'Enter' && save());
  return h(
    'div',
    { class: 'machine-task-form' },
    h('label', { for: `${id}-name` }, 'Name'),
    name,
    h('label', { for: `${id}-run` }, 'Command'),
    h('div', {}, command, parts),
    h('label', { for: `${id}-about` }, 'About'),
    about,
    h('label', { class: 'row small machine-task-args' }, args, h('span', {}, 'Takes arguments: a minion may add its own at the end')),
    h('p', { class: 'muted small machine-task-note' }, 'No shell: |, > and && reach the program as plain text.'),
    h(
      'div',
      { class: 'row machine-task-buttons' },
      h('button', { type: 'button', class: 'small', onclick: save }, d.was ? 'Save task' : 'Add task'),
      h(
        'button',
        {
          type: 'button',
          class: 'secondary small',
          onclick: () => {
            drafts.delete(`${m.id}:${w.name}`);
            redraw();
          },
        },
        'Cancel',
      ),
    ),
  );
}

/**
 * A folder's path, git sync, read folders and tasks, each with its edit, for its owner or an admin on an agent that
 * takes them (the row's tasks_here).
 * @param {RowHooks} hooks @param {Row} m @param {FolderRow} w @param {() => void} redraw
 */
export function editableFolder(hooks, m, w, redraw) {
  const key = `${m.id}:${w.name}`;
  const draft = drafts.get(key);
  const sync = h('input', { type: 'checkbox', checked: w.git_sync !== false });
  sync.onchange = () => setGitSync(hooks, m, w, sync.checked);
  const read = h('input', { value: readDrafts.get(key) ?? '', placeholder: m.report?.os === 'windows' ? '%APPDATA%\\Godot\\app_userdata\\Game' : '/home/you/shared-assets', autocomplete: 'off', 'aria-label': `A folder minions may also read in ${w.name}: its full path` });
  read.oninput = () => readDrafts.set(key, read.value);
  const addRead = () => {
    const p = read.value.trim();
    if (!p) return (toast(`Type the full path of a folder on ${m.name} first`), read.focus());
    changeRead(hooks, m, w, p, false);
  };
  read.onkeydown = (e) => e.key === 'Enter' && addRead();
  const open = (/** @type {TaskDraft} */ d) => {
    drafts.set(key, d);
    redraw();
  };
  const tasks = w.tasks ?? [];
  return h(
    'div',
    { class: 'machine-workspace machine-folder-edit small' },
    h('div', { class: 'row machine-folder-line' }, h('code', {}, w.path ?? ''), h('label', { class: 'row', title: 'Minions may check out pushed branches here. Off for a folder you keep on a branch yourself (an Obsidian vault, say): give it a pull task instead' }, sync, h('span', {}, 'Git sync'))),
    h(
      'div',
      { class: 'machine-folder-read' },
      h('span', { class: 'muted' }, 'Also readable'),
      ...(w.read ?? []).map((r) => h('span', { class: 'machine-chip' }, h('code', {}, breakable(r)), h('button', { type: 'button', class: 'link small', title: 'Minions no longer read it', 'aria-label': `Take out ${r}`, onclick: () => changeRead(hooks, m, w, r, true) }, '×'))),
      h('div', { class: 'row' }, read, h('button', { type: 'button', class: 'secondary small', onclick: addRead }, 'Add')),
    ),
    h('div', { class: 'muted' }, tasks.length ? 'Tasks' : 'No tasks yet: minions can only git sync here'),
    tasks.length
      ? h(
          'ul',
          { class: 'machine-task-list' },
          tasks.map((t) =>
            draft?.was === t.name
              ? h('li', {}, taskForm(hooks, m, w, draft, redraw))
              : h(
                  'li',
                  { class: 'machine-task' },
                  h('div', {}, h('div', {}, h('code', { class: 'machine-task-name' }, t.name), ' ', breakable(joinCommand(t.run))), t.args || t.about ? h('div', { class: 'muted machine-task-about' }, t.args ? toneChip('neutral', 'takes arguments') : '', t.about ?? '') : ''),
                  h(
                    'span',
                    { class: 'machine-task-acts' },
                    h('button', { type: 'button', class: 'link small', onclick: () => open({ was: t.name, name: t.name, command: joinCommand(t.run), run: t.run, args: !!t.args, about: t.about ?? '' }) }, 'Edit'),
                    h('button', { type: 'button', class: 'link small', onclick: () => removeTask(hooks, m, w, t) }, 'Remove'),
                  ),
                ),
          ),
        )
      : '',
    draft && draft.was === null ? taskForm(hooks, m, w, draft, redraw) : draft ? '' : h('button', { type: 'button', class: 'secondary small', onclick: () => open({ was: null, name: '', command: '', args: false, about: '' }) }, 'Add task'),
  );
}

/** A path or command that may break after each \\ or /, so it wraps between folders, not mid-name. @param {string} s */
const breakable = (s) => s.split(/(?<=[\\/])/).flatMap((part, i) => (i ? [h('wbr', {}), part] : [part]));

/** The screenshots switch, for a test box: minions there may take pictures of its screen. @param {RowHooks} hooks @param {Row} m */
export function screenshotsSwitch(hooks, m) {
  const box = h('input', { type: 'checkbox', checked: m.screenshots === true });
  box.onchange = () => {
    const on = box.checked;
    optimistic({
      key: `machine:${m.id}:folders`,
      apply: () => hooks.change(m, (x) => (x.screenshots = on)),
      send: () => api(`api/machines/${m.id}/screenshots`, { method: 'PUT', body: { on } }).then((r) => hooks.put(r.machine)),
      undo: () => hooks.change(m, (x) => (x.screenshots = !on)),
      label: `turn screenshots ${on ? 'on' : 'off'} on ${m.name}`,
    });
  };
  return h('label', { class: 'row small', title: 'For a test box: minions get a screenshot tool that takes a picture of this screen' }, box, h('span', {}, 'Screenshots: minions may take pictures of this screen'));
}
