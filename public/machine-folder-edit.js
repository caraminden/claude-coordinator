// A lent folder's tasks, read folders and git sync, and the screenshots switch, edited on its machine's card (#2468),
// and a task's hints and screen switch (#2472).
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
/** @typedef {import('./machine-types.d.ts').MachineConfig} Config */
/** @typedef {import('./machine-types.d.ts').TaskHint} Hint */
/** A hint as typed: the exit code and pattern as text, either may be empty. @typedef {{ exit: string, match: string, say: string }} HintDraft */
/** @typedef {{ was: string | null, name: string, command: string, args: boolean, about: string, run?: string[], hints?: HintDraft[], screen?: boolean }} TaskDraft */
/** @typedef {{ config: Config | null, loading?: boolean, failed?: boolean, at: number }} ConfigState */

/** The parts of machine-agent.json past the row (#2472: servers' commands, tasks' hints, the jobs block), by machine id. @type {Map<number, ConfigState>} */
const configs = new Map();

/**
 * What its agent says is in machine-agent.json, asked once while the page is open and again on a draw after a failure
 * (15 s) or two minutes. shortcut: a hand edit there shows within two minutes, not at once; push it with the row if that's too slow.
 * @param {Row} m @param {() => void} redraw @returns {ConfigState}
 */
export function configFor(m, redraw) {
  const had = configs.get(m.id);
  const age = Date.now() - (had?.at ?? 0);
  if (!had || (!had.loading && (had.failed ? age > 15_000 : age > 120_000))) {
    configs.set(m.id, { config: had?.config ?? null, loading: true, at: Date.now() });
    api(`api/machines/${m.id}/config`)
      .then(
        (r) => configs.set(m.id, { config: r.config ?? null, at: Date.now() }),
        () => configs.set(m.id, { config: had?.config ?? null, failed: true, at: Date.now() }),
      )
      .finally(redraw);
  }
  return /** @type {ConfigState} */ (configs.get(m.id));
}

/**
 * A change to the config held for a machine, shown at once; it returns the undo. @param {Row} m @param {(c: Config) => void} edit
 * @returns {() => void}
 */
export function changeConfig(m, edit) {
  const st = configs.get(m.id);
  if (!st?.config) return () => {};
  const before = structuredClone(st.config);
  edit(st.config);
  return () => configs.set(m.id, { ...st, config: before });
}

/** An edit's answer: the row as it now is, and the file as the agent now reads it. @param {RowHooks} hooks @param {Row} m */
export const took = (hooks, m) => (/** @type {{ machine?: Row, config?: Config | null }} */ r) => {
  if (r.config) configs.set(m.id, { config: r.config, at: Date.now() });
  hooks.put(r.machine);
};

/** @param {Hint} x @returns {HintDraft} */
const hintDraft = (x) => ({ exit: x.exit === undefined ? '' : String(x.exit), match: x.match ?? '', say: x.say });

/** The hints typed, as the agent takes them, or why not; rows left empty drop out. @param {HintDraft[]} drafts @returns {Hint[] | string} */
export function hintsFrom(drafts) {
  /** @type {Hint[]} */
  const out = [];
  for (const d of drafts) {
    const [exit, match, say] = [d.exit.trim(), d.match.trim(), d.say.trim()];
    if (!exit && !match && !say) continue;
    if (!say) return 'Each hint needs words for the minion';
    if (!exit && !match) return `Give the hint "${say}" an exit code or text to look for`;
    if (exit && !/^-?\d{1,10}$/.test(exit)) return `${exit} isn't an exit code: a whole number`;
    if (match) {
      try {
        new RegExp(match, 'i');
      } catch {
        return `${match} isn't a pattern the agent can read`;
      }
    }
    out.push({ ...(exit ? { exit: Number(exit) } : {}), ...(match ? { match } : {}), say });
  }
  return out;
}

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
  // Hints and screen go only once the form has them from the file: a form opened before it loaded leaves them as written.
  const hints = d.hints && hintsFrom(d.hints);
  if (typeof hints === 'string') return toast(hints);
  const extra = { ...(hints ? { hints } : {}), ...(d.screen !== undefined ? { screen: d.screen } : {}) };
  const before = w.tasks ?? [];
  /** @type {() => void} */
  let undoConfig = () => {};
  /** @type {Task} */
  const task = { name, run: argv, about: d.about.trim(), args: d.args };
  const key = `${m.id}:${w.name}`;
  drafts.delete(key);
  optimistic({
    key: `machine:${m.id}:folders`,
    apply: () => {
      undoConfig = changeConfig(m, (c) => {
        const ts = (c.tasks[w.name] ??= {});
        const had = ts[d.was ?? name] ?? { hints: [], screen: true };
        if (d.was) delete ts[d.was];
        ts[name] = { hints: hints ?? had.hints, screen: d.screen ?? had.screen };
      });
      changeFolder(hooks, m, w.name, (x) => ({ ...x, tasks: d.was ? (x.tasks ?? []).map((t) => (t.name === d.was ? task : t)) : [...(x.tasks ?? []), task] }));
    },
    send: () => api(`${at(m, w.name)}/tasks/${encodeURIComponent(name)}`, { method: 'PUT', body: { run: argv, about: task.about, args: d.args, ...(d.was && d.was !== name ? { was: d.was } : {}), ...extra } }).then(took(hooks, m)),
    undo: () => {
      undoConfig();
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
    send: () => api(`${at(m, w.name)}/tasks/${encodeURIComponent(t.name)}`, { method: 'DELETE' }).then(took(hooks, m)),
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
        took(hooks, m)(r);
      }),
    undo: () => changeFolder(hooks, m, w.name, (x) => ({ ...x, read: before })),
    label: `${remove ? 'take out' : 'add'} read folder ${path} on ${m.name}`,
  });
}

/** @param {RowHooks} hooks @param {Row} m @param {FolderRow} w @param {boolean} on */
function setGitSync(hooks, m, w, on) {
  optimistic({
    key: `machine:${m.id}:folders`,
    sets: `machine:${m.id}:git-sync:${w.name}`,
    apply: () => changeFolder(hooks, m, w.name, (x) => ({ ...x, git_sync: on })),
    send: () => api(at(m, w.name), { method: 'PATCH', body: { git_sync: on } }).then(took(hooks, m)),
    undo: () => changeFolder(hooks, m, w.name, (x) => ({ ...x, git_sync: !on })),
    label: `turn git sync ${on ? 'on' : 'off'} for ${w.name}`,
  });
}

/** The form for a new task or one being changed. @param {RowHooks} hooks @param {Row} m @param {FolderRow} w @param {TaskDraft} d @param {() => void} redraw */
function taskForm(hooks, m, w, d, redraw) {
  const id = `machine-${m.id}-${w.name}-task`;
  // The file's hints and screen switch fill the form once its agent has said them.
  const st = configFor(m, redraw);
  if (d.hints === undefined && st.config) {
    const had = d.was ? st.config.tasks[w.name]?.[d.was] : null;
    d.hints = (had?.hints ?? []).map(hintDraft);
    d.screen = had?.screen ?? true;
  }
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
  const screen = h('input', { id: `${id}-screen`, type: 'checkbox', checked: d.screen !== false });
  screen.onchange = () => {
    d.screen = screen.checked;
    keep();
  };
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
    // Only a test box has a screen line; elsewhere the switch does nothing, so it shows only where it was turned off.
    m.screen || d.screen === false ? h('label', { class: 'row small machine-task-args' }, screen, h('span', {}, "Uses the screen: waits its turn in the screen's line")) : '',
    h('span', { class: 'machine-task-hints-label' }, 'Hints'),
    d.hints ? hintsEditor(d, keep, redraw, id) : h('span', { class: 'muted small' }, st.failed ? `Couldn't read its hints from ${m.name}: they stay as written` : 'Reading its hints from the computer…'),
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

/** A task's hints, a row each: an exit code or a pattern in its output, and what the minion is told. @param {TaskDraft} d @param {() => void} keep @param {() => void} redraw @param {string} id */
function hintsEditor(d, keep, redraw, id) {
  const hints = /** @type {HintDraft[]} */ (d.hints);
  const rows = hints.map((x, i) => {
    /** @param {'exit' | 'match' | 'say'} k @param {Record<string, string | number>} attrs */
    const field = (k, attrs) => {
      const el = h('input', { id: `${id}-hint-${i}-${k}`, value: x[k], autocomplete: 'off', spellcheck: 'false', ...attrs });
      el.addEventListener('input', () => {
        x[k] = el.value;
        keep();
      });
      return el;
    };
    return h(
      'div',
      { class: 'machine-hint' },
      field('exit', { placeholder: 'Exit code', inputmode: 'numeric', 'aria-label': `Hint ${i + 1}: the exit code it is for`, class: 'machine-hint-exit' }),
      field('match', { placeholder: 'or text in its output (a pattern)', 'aria-label': `Hint ${i + 1}: a pattern in its output`, class: 'machine-hint-match' }),
      field('say', { placeholder: 'What to tell the minion', 'aria-label': `Hint ${i + 1}: what the minion is told`, maxlength: 500, class: 'machine-hint-say' }),
      h(
        'button',
        {
          type: 'button',
          class: 'link small',
          'aria-label': `Take out hint ${i + 1}`,
          onclick: () => {
            hints.splice(i, 1);
            keep();
            redraw();
          },
        },
        '×',
      ),
    );
  });
  return h(
    'div',
    { class: 'machine-hints' },
    ...rows,
    h(
      'button',
      {
        type: 'button',
        class: 'link small',
        onclick: () => {
          hints.push({ exit: '', match: '', say: '' });
          keep();
          redraw();
        },
      },
      hints.length ? 'Add another hint' : 'Add a hint: words for the minion when it fails a certain way',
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
  const read = h('input', { id: `machine-read-${key}`, value: readDrafts.get(key) ?? '', placeholder: m.report?.os === 'windows' ? '%APPDATA%\\Godot\\app_userdata\\Game' : '/home/you/shared-assets', autocomplete: 'off', 'aria-label': `A folder minions may also read in ${w.name}: its full path` });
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
  const extras = configFor(m, redraw).config?.tasks[w.name] ?? {};
  /** @param {Task} t */
  const chips = (t) => {
    const n = extras[t.name]?.hints.length ?? 0;
    return [t.args ? toneChip('neutral', 'takes arguments') : '', n ? toneChip('info', `${n} hint${n === 1 ? '' : 's'}`) : '', m.screen && extras[t.name]?.screen === false ? toneChip('neutral', 'no screen') : ''].flatMap((c) => (c ? [' ', c] : []));
  };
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
                  h('div', {}, h('div', {}, h('code', { class: 'machine-task-name' }, t.name), ' ', breakable(joinCommand(t.run)), ...chips(t)), t.about ? h('div', { class: 'muted' }, t.about) : ''),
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
export const breakable = (s) => s.split(/(?<=[\\/])/).flatMap((part, i) => (i ? [h('wbr', {}), part] : [part]));

/** The screenshots switch, for a test box: minions there may take pictures of its screen. @param {RowHooks} hooks @param {Row} m */
export function screenshotsSwitch(hooks, m) {
  const box = h('input', { type: 'checkbox', checked: m.screenshots === true });
  box.onchange = () => {
    const on = box.checked;
    optimistic({
      key: `machine:${m.id}:folders`,
      sets: `machine:${m.id}:screenshots`,
      apply: () => hooks.change(m, (x) => (x.screenshots = on)),
      send: () => api(`api/machines/${m.id}/screenshots`, { method: 'PUT', body: { on } }).then(took(hooks, m)),
      undo: () => hooks.change(m, (x) => (x.screenshots = !on)),
      label: `turn screenshots ${on ? 'on' : 'off'} on ${m.name}`,
    });
  };
  return h('label', { class: 'row small', title: 'For a test box: minions get a screenshot tool that takes a picture of this screen' }, box, h('span', {}, 'Screenshots: minions may take pictures of this screen'));
}
