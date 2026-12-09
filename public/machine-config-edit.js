// The rest of machine-agent.json on a machine's card (#2472): the MCP servers it offers and the jobs block's limits and
// folders, and since #2475 the programs minions may start (run_on_host) and a test box's screen lock file. Cara, 2026-11-29: "We should make it able to do everything via the UI". As with folders and tasks
// (public/machine-folder-edit.js), each change goes to the machine's agent, which writes only that key; only its owner
// or an admin edits here (src/routes/machine-folders.ts). A server is a fixed command with no shell, and the names of the
// environment variables it needs (#2628), never values: it gets the agent's own environment, so a key or token never
// travels through Citadel.
import { api, h } from './base.js';
import { breakable, changeConfig, configFor, joinCommand, splitCommand, took } from './machine-folder-edit.js';
import { optimistic } from './ui/optimistic.js';
import { toast } from './ui/status.js';

/** @typedef {import('./types.js').MachineRow} Row */
/** @typedef {{ change: (m: Row, edit: (row: Row) => void) => void, put: (row: Row | undefined) => void }} RowHooks */
/** @typedef {{ name: string, from?: string, gone?: boolean }} FoundServer */
/** @typedef {{ was: string | null, name: string, command: string, run?: string[], env?: string }} ServerDraft */
/** @typedef {{ limit: string, disk: string, gpu: boolean }} JobsDraft */
/** @typedef {import('./machine-types.d.ts').MachineProgram} Program */
/** @typedef {{ was: string | null, name: string, path: string, about: string, args: boolean }} ProgramDraft */

const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,59}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
const PROGRAM_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;

/** The server form open per machine, as typed, kept over redraws. @type {Map<number, ServerDraft>} */
const serverDrafts = new Map();
/** The jobs limits as typed, and a half-typed jobs folder, per machine. @type {Map<number, JobsDraft>} */
const jobsDrafts = new Map();
/** @type {Map<number, { name: string, path: string }>} */
const jobFolderDrafts = new Map();
/** The program form open per machine, as typed. @type {Map<number, ProgramDraft>} */
const programDrafts = new Map();
/** The screen lock path as typed, per machine. @type {Map<number, string>} */
const lockDrafts = new Map();

/** The ticked server follows its rename on the row, and is unticked when it goes (the server does the same). @param {Row} x @param {string} from @param {string | null} to */
function moveTick(x, from, to) {
  const found = /** @type {FoundServer[]} */ (/** @type {{ found?: FoundServer[] }} */ (x).found ?? []);
  /** @type {{ found?: FoundServer[] }} */ (x).found = to === null ? found.filter((f) => f.name !== from) : found.map((f) => (f.name === from ? { ...f, name: to } : f));
  if (x.lend?.server === from) x.lend = { ...x.lend, server: to };
}

/** Saves a draft as a server: it shows at once, and goes back with a toast if the agent refuses it. @param {RowHooks} hooks @param {Row} m @param {ServerDraft} d */
function saveServer(hooks, m, d) {
  const name = d.name.trim();
  const { argv, open } = d.run && d.command === joinCommand(d.run) ? { argv: d.run, open: false } : splitCommand(d.command);
  if (!SERVER_NAME.test(name)) return toast("A server's name is letters, digits, -, _ and ., at most 60");
  if (open) return toast('A quote in the command is never closed');
  if (!argv.length) return toast('Type the command: the program, then its arguments');
  const envNames = (d.env ?? '').split(/[\s,]+/).filter(Boolean);
  const badEnv = envNames.find((n) => !ENV_NAME.test(n));
  if (badEnv) return toast(`"${badEnv}" isn't a variable name: letters, digits and _, not starting with a digit. Names only, never a value`);
  const env = [...new Set(envNames)];
  const servers = configFor(m, () => {}).config?.servers ?? [];
  if (name !== d.was && servers.some((x) => x.name === name)) return toast(`${m.name} already has a server called ${name}`);
  serverDrafts.delete(m.id);
  /** @type {() => void} */
  let undoConfig = () => {};
  /** @type {Row | null} */
  let was = null;
  optimistic({
    key: `machine:${m.id}:folders`,
    apply: () => {
      undoConfig = changeConfig(m, (c) => {
        const at = c.servers.findIndex((x) => x.name === d.was);
        const entry = { name, run: argv, ...(env.length ? { env } : {}) };
        if (at >= 0) c.servers[at] = entry;
        else c.servers.push(entry);
      });
      hooks.change(m, (x) => {
        was = structuredClone(x);
        if (d.was && d.was !== name) moveTick(x, d.was, name);
        else if (!d.was) /** @type {{ found?: FoundServer[] }} */ (x).found = [{ name, from: 'file' }, .../** @type {FoundServer[]} */ (/** @type {{ found?: FoundServer[] }} */ (x).found ?? [])];
      });
    },
    send: () => api(`api/machines/${m.id}/servers/${encodeURIComponent(name)}`, { method: 'PUT', body: { run: argv, env, ...(d.was && d.was !== name ? { was: d.was } : {}) } }).then(took(hooks, m)),
    undo: () => {
      undoConfig();
      if (was) hooks.put(was);
      serverDrafts.set(m.id, d);
    },
    label: `${d.was ? 'change' : 'add'} server ${name} on ${m.name}`,
  });
}

/** @param {RowHooks} hooks @param {Row} m @param {{ name: string, run: string[] }} s */
function removeServer(hooks, m, s) {
  const ticked = m.lend?.server === s.name;
  if (!confirm(`Take server ${s.name} out of machine-agent.json on ${m.name}?${ticked ? ' It is ticked, so minions lose its tools.' : ''}`)) return;
  /** @type {() => void} */
  let undoConfig = () => {};
  /** @type {Row | null} */
  let was = null;
  optimistic({
    key: `machine:${m.id}:folders`,
    apply: () => {
      undoConfig = changeConfig(m, (c) => (c.servers = c.servers.filter((x) => x.name !== s.name)));
      hooks.change(m, (x) => {
        was = structuredClone(x);
        moveTick(x, s.name, null);
      });
    },
    send: () => api(`api/machines/${m.id}/servers/${encodeURIComponent(s.name)}`, { method: 'DELETE' }).then(took(hooks, m)),
    undo: () => {
      undoConfig();
      if (was) hooks.put(was);
    },
    label: `take server ${s.name} off ${m.name}`,
  });
}

/** The form for a new server or one being changed. @param {RowHooks} hooks @param {Row} m @param {ServerDraft} d @param {() => void} redraw */
function serverForm(hooks, m, d, redraw) {
  const id = `machine-${m.id}-server`;
  const name = h('input', { id: `${id}-name`, value: d.name, placeholder: 'godot', autocomplete: 'off', maxlength: 60 });
  const command = h('input', { id: `${id}-run`, value: d.command, placeholder: 'uvx godot-ai attach', autocomplete: 'off', spellcheck: 'false' });
  const env = h('input', { id: `${id}-env`, value: d.env ?? '', placeholder: 'GODOT_TOKEN, API_KEY', autocomplete: 'off', spellcheck: 'false' });
  const parts = h('div', { class: 'machine-task-argv small' });
  const showParts = () => {
    const { argv, open } = splitCommand(command.value);
    parts.replaceChildren(...(argv.length ? [h('span', { class: 'muted' }, 'Runs '), ...argv.map((a) => h('code', {}, a))] : [h('span', { class: 'muted' }, 'The program, then its arguments. Quote a part with spaces in it.')]), open ? h('span', { class: 'error' }, ' a quote is never closed') : '');
  };
  showParts();
  const keep = () => serverDrafts.set(m.id, { ...d, name: name.value, command: command.value, env: env.value });
  for (const el of [name, command, env]) el.addEventListener('input', keep);
  command.addEventListener('input', showParts);
  const save = () => (keep(), saveServer(hooks, m, /** @type {ServerDraft} */ (serverDrafts.get(m.id))));
  for (const el of [name, command, env]) el.addEventListener('keydown', (e) => /** @type {KeyboardEvent} */ (e).key === 'Enter' && save());
  return h(
    'div',
    { class: 'machine-task-form' },
    h('label', { for: `${id}-name` }, 'Name'),
    name,
    h('label', { for: `${id}-run` }, 'Command'),
    h('div', {}, command, parts),
    h('label', { for: `${id}-env` }, 'Needs these variables'),
    env,
    h('p', { class: 'muted small machine-task-note' }, "No shell, and no keys: the command shows on this page, so a token it needs goes in an environment variable on that computer. List the variables' names here (never a value) and the check says which one is missing there."),
    h(
      'div',
      { class: 'row machine-task-buttons' },
      h('button', { type: 'button', class: 'small', onclick: save }, d.was ? 'Save server' : 'Add server'),
      h(
        'button',
        {
          type: 'button',
          class: 'secondary small',
          onclick: () => {
            serverDrafts.delete(m.id);
            redraw();
          },
        },
        'Cancel',
      ),
    ),
  );
}

/**
 * A server's command and its Edit and Remove, beside its tick, for one from machine-agent.json; '' for Claude Code's.
 * @param {RowHooks} hooks @param {Row} m @param {FoundServer} f @param {() => void} redraw
 */
export function serverActs(hooks, m, f, redraw) {
  const s = configFor(m, redraw).config?.servers.find((x) => x.name === f.name);
  if (f.from !== 'file' || !s) return '';
  const d = serverDrafts.get(m.id);
  if (d?.was === s.name) return serverForm(hooks, m, d, redraw);
  return h(
    'div',
    { class: 'machine-task machine-server' },
    h('div', {}, h('div', { class: 'small' }, breakable(joinCommand(s.run))), ...(s.env?.length ? [h('div', { class: 'small muted' }, 'Needs ', ...s.env.flatMap((n, i) => (i ? [', ', h('code', {}, n)] : [h('code', {}, n)])))] : [])),
    h(
      'span',
      { class: 'machine-task-acts' },
      h(
        'button',
        {
          type: 'button',
          class: 'link small',
          onclick: () => {
            serverDrafts.set(m.id, { was: s.name, name: s.name, command: joinCommand(s.run), run: s.run, env: (s.env ?? []).join(', ') });
            redraw();
          },
        },
        'Edit',
      ),
      h('button', { type: 'button', class: 'link small', onclick: () => removeServer(hooks, m, s) }, 'Remove'),
    ),
  );
}

/** Add server, or its form. @param {RowHooks} hooks @param {Row} m @param {() => void} redraw */
export function serverAdder(hooks, m, redraw) {
  const st = configFor(m, redraw);
  const d = serverDrafts.get(m.id);
  if (d && d.was === null) return serverForm(hooks, m, d, redraw);
  if (d) return '';
  if (!st.config) return h('span', { class: 'muted small' }, st.failed ? `Couldn't read machine-agent.json's servers from ${m.name}` : '');
  return h(
    'button',
    {
      type: 'button',
      class: 'secondary small machine-server-add',
      onclick: () => {
        serverDrafts.set(m.id, { was: null, name: '', command: '' });
        redraw();
      },
    },
    'Add server',
  );
}

/** Sends a change to the jobs block, shown at once. @param {RowHooks} hooks @param {Row} m @param {Record<string, unknown>} body @param {(j: NonNullable<import('./machine-types.d.ts').MachineConfig['jobs']>) => void} edit @param {string} label */
function patchJobs(hooks, m, body, edit, label) {
  /** @type {() => void} */
  let undo = () => {};
  optimistic({
    key: `machine:${m.id}:folders`,
    apply: () => {
      undo = changeConfig(m, (c) => c.jobs && edit(c.jobs));
      hooks.change(m, () => {});
    },
    send: () => api(`api/machines/${m.id}/jobs-block`, { method: 'PATCH', body }).then(took(hooks, m)),
    undo: () => {
      undo();
      hooks.change(m, () => {});
    },
    label,
  });
}

/**
 * The jobs block's limits and the folders jobs may read, for its owner or an admin; '' when it has no jobs block (the
 * GPU role's Set up makes one) or the file hasn't been read yet.
 * @param {RowHooks} hooks @param {Row} m @param {() => void} redraw
 */
export function jobsBlockLimits(hooks, m, redraw) {
  const j = configFor(m, redraw).config?.jobs;
  if (!j) return '';
  const id = `machine-${m.id}-jobs`;
  const d = jobsDrafts.get(m.id) ?? { limit: String(j.max_limit_h ?? 12), disk: j.max_disk_gb === null ? '' : String(j.max_disk_gb), gpu: j.gpu };
  const limit = h('input', { id: `${id}-limit`, type: 'number', min: 0.5, max: 48, step: 0.5, value: d.limit, class: 'machine-jobs-num' });
  const disk = h('input', { id: `${id}-disk`, type: 'number', min: 1, step: 1, value: d.disk, class: 'machine-jobs-num' });
  const gpu = h('input', { id: `${id}-gpu`, type: 'checkbox', checked: d.gpu });
  const keep = () => jobsDrafts.set(m.id, { limit: limit.value, disk: disk.value, gpu: gpu.checked });
  for (const el of [limit, disk]) el.addEventListener('input', keep);
  gpu.addEventListener('change', keep);
  const save = () => {
    keep();
    const [h_, gb] = [Number(limit.value), Number(disk.value)];
    if (!(h_ > 0 && h_ <= 48)) return toast('The time limit is hours, more than 0 and at most 48');
    if (!(gb > 0)) return toast('The disk cap is a number of GB');
    /** @type {Record<string, unknown>} */
    const body = {};
    if (h_ !== (j.max_limit_h ?? 12)) body.max_limit_h = h_;
    if (gb !== j.max_disk_gb) body.max_disk_gb = gb;
    if (gpu.checked !== j.gpu) body.gpu = gpu.checked;
    jobsDrafts.delete(m.id);
    if (!Object.keys(body).length) return redraw();
    patchJobs(
      hooks,
      m,
      body,
      (x) => {
        x.max_limit_h = h_;
        x.max_disk_gb = gb;
        x.gpu = gpu.checked;
      },
      `change ${m.name}'s job limits`,
    );
  };
  const folders = Object.entries(j.folders);
  const fd = jobFolderDrafts.get(m.id) ?? { name: '', path: '' };
  const fname = h('input', { id: `machine-jobs-fname-${m.id}`, value: fd.name, placeholder: 'assets', autocomplete: 'off', maxlength: 40, 'aria-label': 'A name for the folder, as jobs ask for it', class: 'machine-jobs-fname' });
  const fpath = h('input', { id: `machine-jobs-fpath-${m.id}`, value: fd.path, placeholder: m.report?.os === 'windows' ? 'D:\\art\\renders' : '/home/you/renders', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Its full path on that computer' });
  const keepFolder = () => jobFolderDrafts.set(m.id, { name: fname.value, path: fpath.value });
  for (const el of [fname, fpath]) el.addEventListener('input', keepFolder);
  const addFolder = () => {
    const [n, p] = [fname.value.trim(), fpath.value.trim()];
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(n)) return toast("A jobs folder's name is letters, digits, - and _, at most 40");
    if (!p) return toast(`Type the folder's full path on ${m.name}`);
    if (Object.hasOwn(j.folders, n)) return toast(`Jobs already read a folder called ${n}`);
    jobFolderDrafts.delete(m.id);
    patchJobs(hooks, m, { folders: { ...j.folders, [n]: p } }, (x) => (x.folders = { ...x.folders, [n]: p }), `let jobs on ${m.name} read ${p}`);
  };
  fpath.addEventListener('keydown', (e) => /** @type {KeyboardEvent} */ (e).key === 'Enter' && addFolder());
  /** @param {string} n */
  const dropFolder = (n) => {
    const next = Object.fromEntries(folders.filter(([k]) => k !== n));
    patchJobs(hooks, m, { folders: next }, (x) => (x.folders = next), `stop jobs on ${m.name} reading ${n}`);
  };
  return h(
    'div',
    { class: 'machine-found machine-jobs-block small' },
    h('strong', { class: 'machine-jobs-head' }, 'GPU jobs on this computer (machine-agent.json)'),
    h(
      'div',
      { class: 'machine-jobs-limits' },
      h('label', { for: `${id}-limit` }, 'Time limit'),
      h('span', { class: 'row' }, limit, h('span', { class: 'muted' }, 'hours a job, at most 48')),
      h('label', { for: `${id}-disk` }, 'Disk cap'),
      h('span', { class: 'row' }, disk, h('span', { class: 'muted' }, 'GB for the jobs folder')),
      h('label', { class: 'row machine-jobs-gpu' }, gpu, h('span', {}, 'Jobs may use the GPU')),
      h('button', { type: 'button', class: 'small machine-jobs-save', onclick: save }, 'Save limits'),
    ),
    j.distro
      ? h('p', { class: 'muted' }, `Jobs run in ${j.distro}, which can't read this computer's own folders yet.`)
      : h(
          'div',
          { class: 'machine-folder-read' },
          h('span', { class: 'muted' }, folders.length ? 'Folders jobs may read' : 'Jobs read none of your folders yet'),
          ...folders.map(([n, p]) => h('span', { class: 'machine-chip' }, h('strong', {}, n), h('code', {}, breakable(p)), h('button', { type: 'button', class: 'link small', title: 'Jobs no longer read it', 'aria-label': `Stop jobs reading ${n}`, onclick: () => dropFolder(n) }, '×'))),
          h('div', { class: 'row' }, fname, fpath, h('button', { type: 'button', class: 'secondary small', onclick: addFolder }, 'Add')),
        ),
    h('p', { class: 'muted' }, 'Jobs folder: ', h('code', {}, breakable(j.dir || '?')), " (the GPU role's Set up chose it)"),
  );
}

/** Sends one change to the file, shown at once in the config held for the card, and put back with a toast if refused. @param {RowHooks} hooks @param {Row} m @param {{ path: string, method: string, body?: Record<string, unknown> }} req @param {(c: import('./machine-types.d.ts').MachineConfig) => void} edit @param {string} label @param {() => void} [back] */
function sendConfig(hooks, m, req, edit, label, back = () => {}) {
  /** @type {() => void} */
  let undo = () => {};
  optimistic({
    key: `machine:${m.id}:folders`,
    apply: () => {
      undo = changeConfig(m, edit);
      hooks.change(m, () => {});
    },
    send: () => api(`api/machines/${m.id}/${req.path}`, { method: req.method, ...(req.body ? { body: req.body } : {}) }).then(took(hooks, m)),
    undo: () => {
      undo();
      back();
      hooks.change(m, () => {});
    },
    label,
  });
}

/** Saves a draft as a program; the agent checks the path is a program there. @param {RowHooks} hooks @param {Row} m @param {ProgramDraft} d @param {Program[]} list */
function saveProgram(hooks, m, d, list) {
  const name = d.name.trim();
  const path = d.path.trim();
  const about = d.about.trim();
  if (!PROGRAM_NAME.test(name)) return toast("A program's name is letters, digits, -, _ and ., at most 40, starting with a letter or digit");
  if (!path) return toast(`Type the program's full path on ${m.name}`);
  if (name !== d.was && list.some((p) => p.name === name)) return toast(`${m.name} already has a program called ${name}`);
  programDrafts.delete(m.id);
  const p = { name, path, about, args: d.args };
  sendConfig(
    hooks,
    m,
    { path: `programs/${encodeURIComponent(name)}`, method: 'PUT', body: { path, about, args: d.args, ...(d.was ? { was: d.was } : {}) } },
    (c) => {
      const all = c.programs ?? [];
      const at = all.findIndex((x) => x.name === d.was);
      c.programs = at >= 0 ? all.map((x, i) => (i === at ? p : x)) : [...all, p];
    },
    `${d.was ? 'change' : 'add'} program ${name} on ${m.name}`,
    () => programDrafts.set(m.id, d),
  );
}

/** The form for a new program or one being changed. @param {RowHooks} hooks @param {Row} m @param {ProgramDraft} d @param {Program[]} list @param {() => void} redraw */
function programForm(hooks, m, d, list, redraw) {
  const id = `machine-${m.id}-program`;
  const win = m.report?.os === 'windows';
  const name = h('input', { id: `${id}-name`, value: d.name, placeholder: 'blender', autocomplete: 'off', maxlength: 40 });
  const path = h('input', { id: `${id}-path`, value: d.path, placeholder: win ? 'C:\\Program Files\\Blender Foundation\\Blender 4.2\\blender.exe' : '/usr/bin/blender', autocomplete: 'off', spellcheck: 'false', maxlength: 500 });
  const about = h('input', { id: `${id}-about`, value: d.about, placeholder: 'Opens a scene to look at', autocomplete: 'off', maxlength: 300 });
  const args = h('input', { id: `${id}-args`, type: 'checkbox', checked: d.args });
  const keep = () => programDrafts.set(m.id, { ...d, name: name.value, path: path.value, about: about.value, args: args.checked });
  for (const el of [name, path, about]) el.addEventListener('input', keep);
  args.addEventListener('change', keep);
  const save = () => (keep(), saveProgram(hooks, m, /** @type {ProgramDraft} */ (programDrafts.get(m.id)), list));
  for (const el of [name, path, about]) el.addEventListener('keydown', (e) => /** @type {KeyboardEvent} */ (e).key === 'Enter' && save());
  return h(
    'div',
    { class: 'machine-task-form' },
    h('label', { for: `${id}-name` }, 'Name'),
    name,
    h('label', { for: `${id}-path` }, 'Path'),
    path,
    h('label', { for: `${id}-about` }, 'About'),
    about,
    h('label', { class: 'row small machine-task-args' }, args, h('span', {}, 'Takes arguments: a minion may pass it its own')),
    h('p', { class: 'muted small machine-task-note' }, `Its full path on ${m.name} (%USERPROFILE% and the like work). It starts with no shell, and never while it sits in a folder minions can write to.`),
    h(
      'div',
      { class: 'row machine-task-buttons' },
      h('button', { type: 'button', class: 'small', onclick: save }, d.was ? 'Save program' : 'Add program'),
      h(
        'button',
        {
          type: 'button',
          class: 'secondary small',
          onclick: () => {
            programDrafts.delete(m.id);
            redraw();
          },
        },
        'Cancel',
      ),
    ),
  );
}

/**
 * The programs minions marked for this PC may start (run_on_host), as written in its file, each with Edit and Remove, and
 * Add program; '' until the file is read, or from an agent whose module is from before.
 * @param {RowHooks} hooks @param {Row} m @param {() => void} redraw
 */
export function programsBlock(hooks, m, redraw) {
  const list = configFor(m, redraw).config?.programs;
  if (!list) return '';
  const d = programDrafts.get(m.id);
  /** @param {Program} p */
  const remove = (p) => {
    if (!confirm(`Take program ${p.name} out of machine-agent.json on ${m.name}? Minions can no longer start it.`)) return;
    sendConfig(hooks, m, { path: `programs/${encodeURIComponent(p.name)}`, method: 'DELETE' }, (c) => (c.programs = (c.programs ?? []).filter((x) => x.name !== p.name)), `take program ${p.name} off ${m.name}`);
  };
  /** @param {ProgramDraft} next */
  const open = (next) => {
    programDrafts.set(m.id, next);
    redraw();
  };
  return h(
    'div',
    { class: 'machine-found machine-programs small' },
    h('strong', { class: 'machine-jobs-head' }, 'Programs minions may start (machine-agent.json)'),
    list.length || d ? '' : h('p', { class: 'muted' }, 'None yet. A minion marked for this computer can start only a program listed here, by its name.'),
    h(
      'ul',
      { class: 'machine-task-list' },
      ...list.map((p) =>
        h(
          'li',
          {},
          d?.was === p.name
            ? programForm(hooks, m, d, list, redraw)
            : h(
                'div',
                { class: 'machine-task' },
                h(
                  'div',
                  {},
                  h('span', { class: 'machine-task-name' }, p.name),
                  p.args ? h('span', { class: 'muted' }, ' · takes arguments') : '',
                  p.about ? h('span', { class: 'muted' }, ` · ${p.about}`) : '',
                  p.path ? h('code', { class: 'machine-program-path' }, breakable(p.path)) : h('span', { class: 'error machine-program-path' }, "No path, so minions can't start it"),
                ),
                h('span', { class: 'machine-task-acts' }, h('button', { type: 'button', class: 'link small', onclick: () => open({ was: p.name, name: p.name, path: p.path, about: p.about, args: p.args }) }, 'Edit'), h('button', { type: 'button', class: 'link small', onclick: () => remove(p) }, 'Remove')),
              ),
        ),
      ),
    ),
    d && d.was === null ? programForm(hooks, m, d, list, redraw) : d ? '' : h('button', { type: 'button', class: 'secondary small machine-server-add', onclick: () => open({ was: null, name: '', path: '', about: '', args: false }) }, 'Add program'),
  );
}

/** Whether the card shows the screen lock: a test box (its row has a screen) or a file that already names one. @param {Row} m @param {() => void} redraw */
export const showsScreenLock = (m, redraw) => !!m.screen || typeof configFor(m, redraw).config?.screen_lock === 'string';

/**
 * A test box's screen lock file, the one its CI desktop jobs take too: set, changed or cleared from the card.
 * @param {RowHooks} hooks @param {Row} m @param {() => void} redraw
 */
export function screenLockEdit(hooks, m, redraw) {
  const c = configFor(m, redraw).config;
  if (!c || c.screen_lock === undefined) return h('span', { class: 'muted small' }, 'Reading machine-agent.json…');
  const had = c.screen_lock ?? '';
  const input = h('input', { id: `machine-lock-${m.id}`, value: lockDrafts.get(m.id) ?? had, placeholder: m.report?.os === 'windows' ? 'C:\\citadel\\screen.lock' : '/var/lock/citadel-screen.lock', autocomplete: 'off', spellcheck: 'false', maxlength: 500, 'aria-label': 'The screen lock file' });
  input.addEventListener('input', () => lockDrafts.set(m.id, input.value));
  /** @param {string} path */
  const send = (path) => {
    if (path === had) {
      lockDrafts.delete(m.id);
      return redraw();
    }
    if (path === '' && !confirm(`Take the screen lock out of machine-agent.json on ${m.name}? Minions' tasks and its CI desktop jobs no longer wait for each other there.`)) return;
    lockDrafts.delete(m.id);
    sendConfig(
      hooks,
      m,
      { path: 'screen-lock', method: 'PUT', body: { path } },
      (x) => (x.screen_lock = path || null),
      path ? `set ${m.name}'s screen lock` : `take ${m.name}'s screen lock out`,
      () => lockDrafts.set(m.id, path),
    );
  };
  input.addEventListener('keydown', (e) => /** @type {KeyboardEvent} */ (e).key === 'Enter' && send(input.value.trim()));
  return h(
    'div',
    { class: 'machine-lock small' },
    h('div', { class: 'row machine-lock-edit' }, input, h('button', { type: 'button', class: 'secondary small', onclick: () => send(input.value.trim()) }, 'Save'), had ? h('button', { type: 'button', class: 'link small', onclick: () => send('') }, 'Clear') : ''),
    h('span', { class: 'muted' }, `${had ? "Minions' screen tasks and CI desktop jobs take turns with this file." : 'None: nothing waits for the screen here.'}${m.report?.os === 'windows' ? ' Its CI hooks use C:\\citadel-box\\screen.lock.' : ''}`),
  );
}
