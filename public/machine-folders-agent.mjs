// Folders added from the Machines page (#2373; src/machine-folders.ts). Cara, 2026-11-29: "Can we make setting up
// workspace folders for a machine a bit less manual?" and "allow you to add a git repo for the relevant scheme
// automatically". The owner types or picks a path, or picks a scheme to clone, and the machine's agent checks it and
// writes machine-agent.json itself: only the one entry under "workspaces" changes, the rest of the text stays as its
// owner wrote it. Since #2468 its tasks, read folders, git_sync and the screenshots switch are edited there the same way. The agent downloads this file from the
// app at each use (machine-agent.mjs takeModule), as it does role-setup-agent.mjs, and it imports the agent beside it.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { expand, hostPath, NAME, realDir, run } from './machine-agent.mjs';

/** Where the JSON value starting at i ends. Loose on purpose: spliceFolder checks its result by parsing it. */
function jsonEnd(text, i) {
  const c = text[i];
  if (c === '"') {
    for (i++; i < text.length; i++) {
      if (text[i] === '\\') i++;
      else if (text[i] === '"') return i + 1;
    }
    throw new Error('a string never ends');
  }
  if (c === '{' || c === '[') {
    let depth = 0;
    for (; i < text.length; i++) {
      const ch = text[i];
      if (ch === '"') i = jsonEnd(text, i) - 1;
      else if (ch === '{' || ch === '[') depth++;
      else if ((ch === '}' || ch === ']') && --depth === 0) return i + 1;
    }
    throw new Error('a { or [ never closes');
  }
  while (i < text.length && !/[\s,}\]]/.test(text[i])) i++;
  return i;
}

const skipSpace = (text, i) => {
  while (i < text.length && /\s/.test(text[i])) i++;
  return i;
};

/** The members of the object whose { is at `open`: each key, where it starts and where its value starts and ends; and its }. */
function jsonMembers(text, open) {
  const members = [];
  let i = skipSpace(text, open + 1);
  if (text[i] === '}') return { members, close: i };
  for (;;) {
    const start = i;
    const key = JSON.parse(text.slice(i, (i = jsonEnd(text, i))));
    const valueStart = skipSpace(text, skipSpace(text, i) + 1);
    const end = jsonEnd(text, valueStart);
    members.push({ key, start, valueStart, end });
    i = skipSpace(text, end);
    if (text[i] !== ',') return { members, close: i };
    i = skipSpace(text, i + 1);
  }
}

/** The spaces before position i when nothing else is on its line; null when something is (a one-line file). */
function indentAt(text, i) {
  const lead = text.slice(text.lastIndexOf('\n', i - 1) + 1, i);
  return /^[ \t]*$/.test(lead) ? lead : null;
}

/** A value as one line: `{ "k": v }`, `["a", "b"]`. */
const oneLine = (v) =>
  Array.isArray(v)
    ? `[${v.map(oneLine).join(', ')}]`
    : v && typeof v === 'object'
      ? Object.keys(v).length
        ? `{ ${Object.entries(v)
            .map(([k, x]) => `${JSON.stringify(k)}: ${oneLine(x)}`)
            .join(', ')} }`
        : '{}'
      : JSON.stringify(v);

/**
 * machine-agent.json's text with the value at `keys` (["workspaces", "delve", "tasks", "build"]) set to `value`, or taken
 * out (value null). Only that member's text changes: a new one goes after its object's last member, objects on the way
 * that aren't there yet are written a line each, and the value itself on one line. Null when the splice can't be proved
 * right (it parses to anything but the one change), so nothing written by hand is ever rewritten.
 * @param {string} text @param {string[]} keys @param {unknown} value
 */
export function spliceAt(text, keys, value) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  if (!text.trim()) text = `{}${nl}`;
  // A new line at the indent given, or a space in a one-line file.
  const line = (indent) => (indent === null ? ' ' : nl + indent);
  const deeper = (indent) => (indent === null ? null : `${indent}  `);
  try {
    const raw = JSON.parse(text);
    const want = structuredClone(raw);
    let o = want;
    for (const k of keys.slice(0, -1)) {
      if (value === null && !(o[k] && typeof o[k] === 'object' && !Array.isArray(o[k]))) return text;
      if (!o[k] || typeof o[k] !== 'object' || Array.isArray(o[k])) o[k] = {};
      o = o[k];
    }
    const last = keys.at(-1);
    if (value === null) {
      if (!Object.hasOwn(o, last)) return text;
      delete o[last];
    } else o[last] = value;

    // Down the text to the deepest object on the way that is there.
    let open = skipSpace(text, 0);
    if (text[open] !== '{') return null;
    let holder = null;
    let at = 0;
    for (; at < keys.length - 1; at++) {
      const m = jsonMembers(text, open).members.findLast((x) => x.key === keys[at]);
      if (!m || text[m.valueStart] !== '{') break;
      holder = m;
      open = m.valueStart;
    }
    const { members, close } = jsonMembers(text, open);
    const indent = indentAt(text, holder ? holder.start : open);
    // What goes in at this object: the rest of the keys as objects a line each around the value.
    const nested = (i, ind) => (i === keys.length - 1 ? oneLine(value) : `{${line(deeper(ind))}${JSON.stringify(keys[i + 1])}: ${nested(i + 1, deeper(ind))}${line(ind)}}`);
    const m = members.findLast((x) => x.key === keys[at]);
    let out;
    if (value === null) {
      const i = members.findLastIndex((x) => x.key === last);
      if (members.length === 1) out = `${text.slice(0, open)}{}${text.slice(close + 1)}`;
      else if (i > 0) out = text.slice(0, members[i - 1].end) + text.slice(members[i].end);
      else out = text.slice(0, members[0].start) + text.slice(members[1].start);
    } else if (m) {
      // There but not an object on the way (or the value itself): its value is replaced.
      out = text.slice(0, m.valueStart) + nested(at, indentAt(text, m.start)) + text.slice(m.end);
    } else if (members.length) {
      const after = members.at(-1);
      const ind = indentAt(text, after.start);
      out = `${text.slice(0, after.end)},${line(ind)}${JSON.stringify(keys[at])}: ${nested(at, ind)}${text.slice(after.end)}`;
    } else {
      const ind = deeper(indent);
      out = `${text.slice(0, open)}{${line(ind)}${JSON.stringify(keys[at])}: ${nested(at, ind)}${line(indent)}}${text.slice(close + 1)}`;
    }
    return JSON.stringify(JSON.parse(out)) === JSON.stringify(want) ? out : null;
  } catch {
    return null;
  }
}

/**
 * machine-agent.json's text with folder `name` added as `value`, or taken out (value null): spliceAt on its entry.
 * @param {string} text @param {string} name @param {Record<string, unknown> | null} value
 */
export const spliceFolder = (text, name, value) => spliceAt(text, ['workspaces', name], value);

/** The splice, or why the file is left as it is, with what to write there by hand. */
function spliced(file, text, keys, value, what) {
  const out = spliceAt(text, keys, value);
  if (out !== null) return out;
  const where = keys.map((k) => JSON.stringify(k)).join(' → ');
  throw new Error(`${file} is laid out in a way this can't change without touching what was written by hand (a key twice?): ${what} there by hand, ${value === null ? `taking out ${where}` : `setting ${where} to ${oneLine(value)}`}`);
}

/** A folder name from a folder's own name: letters, digits, - and _. */
export function folderName(base) {
  return (
    String(base)
      .replace(/[^A-Za-z0-9_-]+/g, '-')
      .replace(/^[-_]+|-+$/g, '')
      .slice(0, 40) || 'folder'
  );
}

const realOrNull = (p, env) => {
  try {
    return realDir(expand(String(p ?? ''), env));
  } catch {
    return null;
  }
};

/** The config's text and its object, refusing a file it can't edit without guessing. */
function readForEdit(file) {
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  let raw;
  try {
    raw = text.trim() ? JSON.parse(text) : {};
  } catch (err) {
    throw new Error(`${file} isn't valid JSON (${err.message}): fix it by hand first`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${file} must hold one { … } object: fix it by hand first`);
  const ws = raw.workspaces;
  if (ws !== undefined && (!ws || typeof ws !== 'object' || Array.isArray(ws))) throw new Error(`"workspaces" in ${file} must be { <name>: { path } }: fix it by hand first`);
  return { text, have: ws ?? {} };
}

/** Writes the config through a temporary file, keeping the old text beside it as machine-agent.json.bak. */
function writeConfig(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  // A config kept elsewhere through a link stays a link: its target is the file written.
  const at = existsSync(file) ? realpathSync(file) : file;
  if (existsSync(at)) copyFileSync(at, `${at}.bak`);
  const tmp = `${at}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, at);
}

/** Writes the splice unless it changes nothing. */
const save = (file, text, out) => out !== text && writeConfig(file, out);

/** The keys of a folder's entry the page edits: one with any other key stays its owner's to take out by hand. */
const PAGE_KEYS = new Set(['path', 'read', 'git_sync', 'tasks']);
/** The keys of a task the page edits. */
const TASK_KEYS = new Set(['run', 'about', 'args']);

/** A folder of the config as written, refusing one that isn't there or isn't { path, … }. */
function folderIn(file, have, name) {
  if (!Object.hasOwn(have, name)) throw new Error(`There is no folder "${name}" in ${file}`);
  const w = have[name];
  if (!w || typeof w !== 'object' || Array.isArray(w)) throw new Error(`Folder ${name} in ${file} isn't { "path": … }: fix it by hand first`);
  return w;
}

/** A task as the page sends it, checked: the command is a fixed list (no shell), its first item the program. */
function cleanTask(ask) {
  const run = ask.run;
  if (!Array.isArray(run) || !run.length || run.length > 50 || !run.every((a) => typeof a === 'string' && a && a.length <= 1000 && !a.includes('\0'))) throw new Error("A task's command is the program and then its arguments, each one on its own (no shell): at least the program, at most 50 parts");
  const about = ask.about === undefined ? '' : ask.about;
  if (typeof about !== 'string' || about.length > 200 || /[\r\n]/.test(about)) throw new Error("A task's about is one line of at most 200 characters");
  if (ask.args !== undefined && typeof ask.args !== 'boolean') throw new Error('"takes arguments" is yes or no');
  return { run, about: about.trim(), args: ask.args === true };
}

/**
 * Changes machine-agent.json as the Machines page asks; each op changes one entry's text and keeps the rest as it was:
 * - add { path, name? }: a folder (the name defaults to the folder's own). A path must be a full path to a folder that
 *   exists here and isn't one already listed. What a person typed is what is written (%USERPROFILE% stays as it is).
 * - remove { name }: a folder, with the tasks and read folders the page edits.
 * - task { name, task, was?, run, about?, args? }: adds or changes a task of folder `name` (renamed from `was`); keys of
 *   its own the page doesn't edit (hints, screen) stay.
 * - untask { name, task }; read { name, path, remove? }: a folder minions may read too; git_sync { name, on };
 *   screenshots { on }.
 * @returns {{ name?: string, path?: string }}
 */
export function editFolders(file, ask, env = process.env) {
  const { text, have } = readForEdit(file);
  const name = String(ask.name ?? '').trim();
  if (ask.op === 'remove') {
    const w = folderIn(file, have, name);
    // An entry as the page writes it: one with settings of its owner's (a key the page doesn't edit) stays theirs.
    const own = Object.keys(w).filter((k) => !PAGE_KEYS.has(k));
    if (own.length) throw new Error(`Folder ${name} has settings written by hand in ${file} (${own.join(', ')}): take it out there`);
    // A task's hints or screen, written by hand, aren't the page's to throw away either.
    const tasks = w.tasks && typeof w.tasks === 'object' ? Object.entries(w.tasks) : [];
    const kept = tasks.filter(([, t]) => !t || typeof t !== 'object' || Object.keys(t).some((k) => !TASK_KEYS.has(k))).map(([n]) => n);
    if (kept.length) throw new Error(`Folder ${name} has task${kept.length === 1 ? '' : 's'} ${kept.join(', ')} with settings written by hand in ${file} (hints or screen): take it out there`);
    save(file, text, spliced(file, text, ['workspaces', name], null, `take out folder ${name}`));
    return { name };
  }
  if (ask.op === 'screenshots') {
    if (typeof ask.on !== 'boolean') throw new Error('screenshots is on or off');
    save(file, text, spliced(file, text, ['screenshots'], ask.on ? true : null, `turn screenshots ${ask.on ? 'on' : 'off'}`));
    return {};
  }
  if (ask.op === 'git_sync') {
    folderIn(file, have, name);
    if (typeof ask.on !== 'boolean') throw new Error('git_sync is on or off');
    // On is the default, so on takes the key out.
    save(file, text, spliced(file, text, ['workspaces', name, 'git_sync'], ask.on ? null : false, `turn git_sync ${ask.on ? 'on' : 'off'} for folder ${name}`));
    return { name };
  }
  if (ask.op === 'read') {
    const w = folderIn(file, have, name);
    if (w.read !== undefined && !Array.isArray(w.read)) throw new Error(`"read" of folder ${name} in ${file} isn't a list: fix it by hand first`);
    const had = /** @type {unknown[]} */ (w.read ?? []);
    const typed = String(ask.path ?? '').trim();
    if (!typed) throw new Error('Give the full path of a folder on that computer');
    let next;
    if (ask.remove === true) {
      const real = realOrNull(typed, env);
      next = had.filter((r) => r !== typed && (real === null || realOrNull(r, env) !== real));
      if (next.length === had.length) throw new Error(`${typed} isn't a read folder of ${name}`);
    } else {
      let real;
      try {
        real = realDir(expand(typed, env));
      } catch (err) {
        throw new Error(`${err.message} on this computer`);
      }
      if (realOrNull(w.path, env) === real || had.some((r) => realOrNull(r, env) === real)) throw new Error(`${typed} is already readable in ${name}`);
      next = [...had, typed];
    }
    save(file, text, spliced(file, text, ['workspaces', name, 'read'], next.length ? next : null, `${ask.remove === true ? 'take out' : 'add'} read folder ${typed} of folder ${name}`));
    return { name, path: typed };
  }
  if (ask.op === 'task' || ask.op === 'untask') {
    const w = folderIn(file, have, name);
    if (w.tasks !== undefined && (!w.tasks || typeof w.tasks !== 'object' || Array.isArray(w.tasks))) throw new Error(`"tasks" of folder ${name} in ${file} isn't { <name>: { run } }: fix it by hand first`);
    const tasks = w.tasks ?? {};
    const task = String(ask.task ?? '').trim();
    const at = (t) => ['workspaces', name, 'tasks', t];
    if (ask.op === 'untask') {
      if (!Object.hasOwn(tasks, task)) throw new Error(`Folder ${name} has no task "${task}"`);
      save(file, text, spliced(file, text, at(task), null, `take out task ${task} of folder ${name}`));
      return { name };
    }
    if (!NAME.test(task)) throw new Error(`"${task}" can't be a task's name: use letters, digits, - and _, at most 40`);
    const was = ask.was === undefined ? task : String(ask.was);
    if (was !== task && !Object.hasOwn(tasks, was)) throw new Error(`Folder ${name} has no task "${was}"`);
    if (was !== task && Object.hasOwn(tasks, task)) throw new Error(`Folder ${name} already has a task called ${task}`);
    const { run, about, args } = cleanTask(ask);
    const old = tasks[was] && typeof tasks[was] === 'object' && !Array.isArray(tasks[was]) ? tasks[was] : {};
    const value = { ...old, run, about, args };
    if (!about) delete value.about;
    if (!args) delete value.args;
    const what = `${Object.hasOwn(tasks, was) ? 'change' : 'add'} task ${task} of folder ${name}`;
    const out = was === task ? text : spliced(file, text, at(was), null, what);
    save(file, text, spliced(file, out, at(task), value, what));
    return { name };
  }
  if (ask.op !== 'add') throw new Error(`"${ask.op}" isn't something this agent does to folders`);
  const typed = String(ask.path ?? '').trim();
  if (!typed) throw new Error('Give the full path of a folder on that computer');
  let real;
  try {
    real = realDir(expand(typed, env));
  } catch (err) {
    throw new Error(`${err.message} on this computer`);
  }
  for (const [n, w] of Object.entries(have)) if (realOrNull(w?.path, env) === real) throw new Error(`${typed} is already there, as folder ${n}`);
  let added = name;
  if (added) {
    if (!NAME.test(added)) throw new Error(`"${added}" can't be a folder's name: use letters, digits, - and _, at most 40`);
    if (Object.hasOwn(have, added)) throw new Error(`There is already a folder called ${added}: give this one another name`);
  } else {
    const base = folderName(basename(real));
    added = base;
    for (let n = 2; Object.hasOwn(have, added); n++) added = `${base.slice(0, 36)}-${n}`;
  }
  save(file, text, spliced(file, text, ['workspaces', added], { path: typed }, `add folder ${added}`));
  return { name: added, path: typed };
}

/** Where git repos usually sit on this PC: their folders, at most 40, leaving out those already listed. */
export function suggestFolders({ home = homedir(), platform = process.platform, taken = /** @type {string[]} */ ([]) } = {}) {
  const under = (dirs) => dirs.map((d) => join(home, d));
  const roots = platform === 'win32' ? ['C:\\work', 'D:\\work', home, ...under(['work', 'source\\repos', 'Projects', 'Documents', 'Documents\\GitHub', 'GitHub', 'code', 'src', 'dev', 'repos', 'git'])] : [home, ...under(['work', 'Projects', 'projects', 'code', 'src', 'dev', 'repos', 'git', 'Documents'])];
  const seen = new Set(taken.map((p) => hostPath(p)));
  const out = [];
  for (const root of roots) {
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const p = join(root, e.name);
      if (!existsSync(join(p, '.git'))) continue;
      const real = hostPath(p);
      if (seen.has(real)) continue;
      seen.add(real);
      out.push(p);
      if (out.length >= 40) return out;
    }
  }
  return out;
}

/** "owner/name" (lowercase) of a GitHub repo URL, as the app's src/repo-slug.ts reads it. */
export function githubSlug(url) {
  const m = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(String(url ?? '').trim());
  return m && !/^\.+$/.test(m[1]) && !/^\.+$/.test(m[2]) ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

/** Where a scheme's repo is cloned to: C:\work on Windows (where the test boxes keep theirs), ~/work elsewhere. */
export const cloneParent = (platform = process.platform, home = homedir()) => (platform === 'win32' ? 'C:\\work' : join(home, 'work'));

/** Why a clone failed, in words its owner can act on. Nothing here ever asks for or sends a login. */
export function cloneProblem(out, slug) {
  if (/ENOENT|not recognized|not found: git/i.test(out) && !/fatal:/.test(out)) return "git isn't installed on this computer (or isn't on the agent's PATH): install Git, then try again";
  if (/could not read (Username|Password)|terminal prompts disabled|Authentication failed|Repository not found|returned error: 40[134]|Permission denied|Invalid username or (password|token)/i.test(out))
    return `This computer has no GitHub login that can read ${slug}. Sign in to GitHub on it once, as the account the agent runs as (gh auth login, or a git clone by hand that asks), then try again. Citadel never sends a login.`;
  return `git clone failed: ${out.slice(-400)}`;
}

/**
 * Clones a scheme's GitHub repo into cloneParent()/<repo> and adds it as a folder; a clone of that repo already there is
 * added as it is, and one already listed is left alone. git runs with prompts off, so a missing login fails at once
 * instead of waiting on a window nobody sees.
 * @returns {Promise<{ name: string, path: string, had?: true, adopted?: true }>}
 */
export async function cloneFolder(file, ask, { env = process.env, platform = process.platform, home = homedir(), git = 'git', parent = cloneParent(platform, home) } = {}) {
  const slug = githubSlug(ask.url);
  if (!slug || !/^https:\/\//.test(String(ask.url))) throw new Error("That isn't a GitHub repo's https address");
  const target = join(parent, slug.split('/')[1]);
  let adopted = false;
  if (existsSync(target)) {
    const r = await run(git, ['-C', target, 'remote', 'get-url', 'origin'], { env });
    if (r.code !== 0 || githubSlug(r.stdout) !== slug) throw new Error(`${target} is already there and isn't a clone of ${slug}: move it, or add it by its path`);
    const { have } = readForEdit(file);
    const real = realOrNull(target, env);
    const listed = real && Object.entries(have).find(([, w]) => realOrNull(w?.path, env) === real);
    if (listed) return { name: listed[0], path: target, had: true };
    adopted = true;
  } else {
    mkdirSync(parent, { recursive: true });
    const r = await run(git, ['clone', '--', String(ask.url), target], { env: { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }, timeout: 20 * 60_000 });
    if (r.code !== 0) throw new Error(cloneProblem(r.out, slug));
  }
  const added = editFolders(file, { op: 'add', path: target, name: ask.name }, env);
  return { name: added.name, path: target, ...(adopted ? { adopted: true } : {}) };
}
