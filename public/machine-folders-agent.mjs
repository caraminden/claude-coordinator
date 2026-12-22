// Folders added from the Machines page (#2373; src/machine-folders.ts). Cara, 2026-11-29: "Can we make setting up
// workspace folders for a machine a bit less manual?" and "allow you to add a git repo for the relevant scheme
// automatically". The owner types or picks a path, or picks a scheme to clone, and the machine's agent checks it and
// writes machine-agent.json itself: only the one entry under "workspaces" changes, the rest of the text stays as its
// owner wrote it. Since #2468 its tasks, read folders, git_sync and the screenshots switch are edited there the same way. The agent downloads this file from the
// app at each use (machine-agent.mjs takeModule), as it does role-setup-agent.mjs, and it imports the agent beside it.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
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
  return { text, raw, have: ws ?? {} };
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
const TASK_KEYS = new Set(['run', 'about', 'args', 'hints', 'screen']);
/** The top-level keys the page edits; any other stays a hand edit. */
const TOP_KEYS = new Set(['workspaces', 'servers', 'screenshots', 'jobs', 'programs', 'screen_lock']);
/** An MCP server's name, as machine-agent.mjs SERVER_NAME (kept here: an agent from before has no export of it). */
const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,59}$/;
/** A program's name, as machine-agent.mjs PROGRAM_NAME (kept here for the same reason). */
const PROGRAM_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;
/** The jobs block's time limit when it gives none (machine-agent.mjs JOB_LIMIT_H). */
const JOB_LIMIT_H = 12;

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
/** A command the agent runs as it is: the program, then each argument on its own. */
/** A server's env: the names of variables it needs, never values (#2628). */
const goodEnv = (env) => Array.isArray(env) && env.length <= 50 && env.every((n) => typeof n === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(n));
const goodRun = (run) => Array.isArray(run) && run.length > 0 && run.length <= 50 && run.every((a) => typeof a === 'string' && a && a.length <= 1000 && !a.includes('\0'));

/**
 * What the page shows of the file besides the row's summary, as written: each server's command, each task's hints and
 * screen switch, the jobs block, and the top-level keys only a hand edit changes. A server's env is its variables' names
 * (#2628), never a value: it runs with the agent's own environment.
 */
export function shownConfig(raw) {
  const servers = Object.entries(isObject(raw.servers) ? raw.servers : {}).flatMap(([name, v]) => (SERVER_NAME.test(name) && isObject(v) && goodRun(v.run) ? [{ name, run: v.run, ...(goodEnv(v.env) && v.env.length ? { env: v.env } : {}) }] : []));
  /** @type {Record<string, Record<string, { hints: { say: string, exit?: number, match?: string }[], screen: boolean }>>} */
  const tasks = {};
  for (const [folder, w] of Object.entries(isObject(raw.workspaces) ? raw.workspaces : {})) {
    if (!isObject(w) || !isObject(w.tasks)) continue;
    for (const [name, t] of Object.entries(w.tasks)) {
      if (!isObject(t)) continue;
      const hints = (Array.isArray(t.hints) ? t.hints : []).filter((x) => isObject(x) && typeof x.say === 'string').map((x) => ({ say: x.say, ...(Number.isInteger(x.exit) ? { exit: x.exit } : {}), ...(typeof x.match === 'string' ? { match: x.match } : {}) }));
      (tasks[folder] ??= {})[name] = { hints, screen: t.screen !== false };
    }
  }
  const j = raw.jobs;
  const jobs = isObject(j)
    ? {
        dir: typeof j.dir === 'string' ? j.dir : '',
        ...(typeof j.distro === 'string' ? { distro: j.distro } : {}),
        folders: Object.fromEntries(Object.entries(isObject(j.folders) ? j.folders : {}).filter(([, p]) => typeof p === 'string')),
        max_limit_h: typeof j.max_limit_h === 'number' ? j.max_limit_h : null,
        max_disk_gb: typeof j.max_disk_gb === 'number' ? j.max_disk_gb : null,
        gpu: j.gpu === true,
      }
    : null;
  // Each program as written (a %VAR% stays as it is), those loadPrograms would leave out too: the card lists its problem.
  // Every entry, even one loadPrograms skips (no path), so the card can fix or take it out.
  const programs = Object.entries(isObject(raw.programs) ? raw.programs : {}).map(([name, v]) => {
    const p = isObject(v) ? v : {};
    return { name, path: typeof p.path === 'string' ? p.path : '', about: typeof p.about === 'string' ? p.about : '', args: p.args === true };
  });
  const screen_lock = raw.screen_lock === undefined ? null : String(raw.screen_lock);
  return { servers, tasks, jobs, programs, screen_lock, hand: Object.keys(raw).filter((k) => !TOP_KEYS.has(k)) };
}

/** A task's hints as the page sends them, checked as the agent reads them: what to say, on an exit code or a pattern in its output. */
function cleanHints(hints) {
  if (!Array.isArray(hints) || hints.length > 20) throw new Error("A task's hints are a list of at most 20");
  return hints.map((x) => {
    if (!isObject(x)) throw new Error('Each hint is { say, exit or match }');
    const say = typeof x.say === 'string' ? x.say.trim() : '';
    if (!say || say.length > 500 || /[\r\n]/.test(say)) throw new Error("A hint's words are one line of at most 500 characters");
    if (x.exit !== undefined && !(Number.isInteger(x.exit) && Math.abs(x.exit) <= 2 ** 32)) throw new Error("A hint's exit code is a whole number");
    if (x.match !== undefined && (typeof x.match !== 'string' || !x.match || x.match.length > 300)) throw new Error("A hint's pattern is at most 300 characters");
    if (x.exit === undefined && x.match === undefined) throw new Error('Each hint needs an exit code or a pattern to look for in the output');
    if (x.match !== undefined) {
      try {
        new RegExp(x.match, 'i');
      } catch (err) {
        throw new Error(`The hint pattern ${x.match} isn't a regular expression the agent can read: ${err.message}`);
      }
    }
    return { ...(x.exit !== undefined ? { exit: x.exit } : {}), ...(x.match !== undefined ? { match: x.match } : {}), say };
  });
}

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
 * - task also takes hints ([{ say, exit?, match? }], [] takes them out) and screen (false: it doesn't wait for the screen).
 * - server { server, was?, run, env? }: an MCP server this computer offers (#439), added, changed or renamed; unserver { server }.
 * - jobs { max_limit_h?, max_disk_gb?, gpu?, folders? }: the jobs block's limits (editJobs).
 * - program { program, was?, path, about?, args? }: a program minions marked for this PC may start (run_on_host), added,
 *   changed or renamed (editProgram); unprogram { program }.
 * - screen_lock { path }: a test box's screen lock file; an empty path takes the key out.
 * - config {}: changes nothing. Every op answers with config, the file as the page shows it (shownConfig).
 * @returns {{ name?: string, path?: string, config: ReturnType<typeof shownConfig> }}
 */
export function editFolders(file, ask, env = process.env) {
  const done = editOne(file, ask, env);
  // Every answer carries the file as it now is, so the page shows what was written (an agent from before passes it on).
  return { ...done, config: shownConfig(readForEdit(file).raw) };
}

function editOne(file, ask, env) {
  const { text, raw, have } = readForEdit(file);
  const name = String(ask.name ?? '').trim();
  if (ask.op === 'config') return {};
  if (ask.op === 'remove') {
    const w = folderIn(file, have, name);
    // An entry as the page writes it: one with settings of its owner's (a key the page doesn't edit) stays theirs.
    const own = Object.keys(w).filter((k) => !PAGE_KEYS.has(k));
    if (own.length) throw new Error(`Folder ${name} has settings written by hand in ${file} (${own.join(', ')}): take it out there`);
    // A task's keys the page doesn't edit, written by hand, aren't the page's to throw away either (hints and screen are, since #2472).
    const tasks = w.tasks && typeof w.tasks === 'object' ? Object.entries(w.tasks) : [];
    const kept = tasks.filter(([, t]) => !t || typeof t !== 'object' || Object.keys(t).some((k) => !TASK_KEYS.has(k))).map(([n]) => n);
    if (kept.length) throw new Error(`Folder ${name} has task${kept.length === 1 ? '' : 's'} ${kept.join(', ')} with settings written by hand in ${file} (keys the page doesn't edit): take it out there`);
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
    if (ask.screen !== undefined && typeof ask.screen !== 'boolean') throw new Error('"uses the screen" is yes or no');
    const old = tasks[was] && typeof tasks[was] === 'object' && !Array.isArray(tasks[was]) ? tasks[was] : {};
    const value = { ...old, run, about, args };
    if (!about) delete value.about;
    if (!args) delete value.args;
    // Hints and screen change only when the page sends them; a page from before keeps what is written.
    if (ask.hints !== undefined) {
      const hints = cleanHints(ask.hints);
      if (hints.length) value.hints = hints;
      else delete value.hints;
    }
    // On is the default, so on takes the key out.
    if (ask.screen === true) delete value.screen;
    else if (ask.screen === false) value.screen = false;
    const what = `${Object.hasOwn(tasks, was) ? 'change' : 'add'} task ${task} of folder ${name}`;
    const out = was === task ? text : spliced(file, text, at(was), null, what);
    save(file, text, spliced(file, out, at(task), value, what));
    return { name };
  }
  if (ask.op === 'server' || ask.op === 'unserver') {
    if (raw.servers !== undefined && !isObject(raw.servers)) throw new Error(`"servers" in ${file} isn't { <name>: { run } }: fix it by hand first`);
    const servers = raw.servers ?? {};
    const server = String(ask.server ?? '').trim();
    const at = (n) => ['servers', n];
    if (ask.op === 'unserver') {
      if (!Object.hasOwn(servers, server)) throw new Error(`There is no server "${server}" in ${file}`);
      save(file, text, spliced(file, text, at(server), null, `take out server ${server}`));
      return {};
    }
    if (!SERVER_NAME.test(server)) throw new Error(`"${server}" can't be a server's name: use letters, digits, -, _ and ., at most 60, starting with a letter or digit`);
    const was = ask.was === undefined ? server : String(ask.was);
    if (was !== server && !Object.hasOwn(servers, was)) throw new Error(`There is no server "${was}" in ${file}`);
    if (was !== server && Object.hasOwn(servers, server)) throw new Error(`There is already a server called ${server}`);
    if (!goodRun(ask.run)) throw new Error("A server's command is the program and then its arguments, each one on its own (no shell): at least the program, at most 50 parts");
    if (ask.env !== undefined && !goodEnv(ask.env)) throw new Error("A server's env is the names of the variables it needs (letters, digits and _, not starting with a digit), at most 50, never their values");
    // Keys of its own the page doesn't edit stay; env is the names only, and an empty list takes the key out.
    const value = { ...(isObject(servers[was]) ? servers[was] : {}), run: ask.run };
    if (ask.env !== undefined) {
      if (ask.env.length) value.env = [...new Set(ask.env)];
      else delete value.env;
    }
    const what = `${Object.hasOwn(servers, was) ? 'change' : 'add'} server ${server}`;
    const out = was === server ? text : spliced(file, text, at(was), null, what);
    save(file, text, spliced(file, out, at(server), value, what));
    return {};
  }
  if (ask.op === 'jobs') return editJobs(file, text, raw, ask, env);
  if (ask.op === 'program' || ask.op === 'unprogram') return editProgram(file, text, raw, ask, env);
  if (ask.op === 'screen_lock') {
    const typed = String(ask.path ?? '').trim();
    if (typed) {
      // As loadConfig reads it: the file needn't be there yet, but its folder must, and it can't be a folder itself.
      let p;
      try {
        p = join(realDir(dirname(expand(typed, env))), basename(typed));
      } catch (err) {
        throw new Error(`The screen lock's folder: ${err.message} on this computer`);
      }
      if (existsSync(p) && statSync(p).isDirectory()) throw new Error(`${typed} is a folder: the screen lock is a file in one`);
    }
    if (raw.screen_lock !== undefined && String(raw.screen_lock) !== typed) screenFree(String(raw.screen_lock), env);
    save(file, text, spliced(file, text, ['screen_lock'], typed || null, typed ? `set screen_lock to ${typed}` : 'take out screen_lock'));
    return {};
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

/**
 * The jobs block's limits and folders (#858), each key given changed by itself: max_limit_h (null: the default),
 * max_disk_gb, gpu and folders ({ <name>: <path> }, the whole list). Its dir and distro are GPU Set up's, and a block
 * that isn't there yet is Set up's to make.
 */
function editJobs(file, text, raw, ask, env) {
  const j = raw.jobs;
  if (j === undefined) throw new Error("Jobs aren't set up on this computer: the GPU role's Set up on its card turns them on");
  if (!isObject(j)) throw new Error(`"jobs" in ${file} isn't { dir, folders, … }: fix it by hand first`);
  /** @type {[string, unknown][]} */
  const changes = [];
  if (ask.max_limit_h !== undefined) {
    const h = ask.max_limit_h;
    if (h !== null && (typeof h !== 'number' || !(h > 0) || h > 48)) throw new Error('The time limit is a number of hours, at most 48');
    if ((j.max_limit_h ?? null) !== h && !(h === JOB_LIMIT_H && j.max_limit_h === undefined)) changes.push(['max_limit_h', h]);
  }
  if (ask.max_disk_gb !== undefined) {
    const gb = ask.max_disk_gb;
    if (typeof gb !== 'number' || !(gb > 0) || gb > 100_000) throw new Error('The disk cap is a number of GB');
    if (j.max_disk_gb !== gb) changes.push(['max_disk_gb', gb]);
  }
  if (ask.gpu !== undefined) {
    if (typeof ask.gpu !== 'boolean') throw new Error('GPU is on or off');
    // Off is the default, so off takes the key out.
    if ((j.gpu === true) !== ask.gpu) changes.push(['gpu', ask.gpu ? true : null]);
  }
  if (ask.folders !== undefined) {
    if (!isObject(ask.folders) || Object.keys(ask.folders).length > 40) throw new Error("The jobs' folders are { <name>: <path> }, at most 40");
    if (j.folders !== undefined && !isObject(j.folders)) throw new Error(`"folders" of "jobs" in ${file} isn't { <name>: <path> }: fix it by hand first`);
    const had = j.folders ?? {};
    const next = {};
    for (const [n, p] of Object.entries(ask.folders)) {
      if (!NAME.test(n)) throw new Error(`"${n}" can't be a jobs folder's name: use letters, digits, - and _, at most 40`);
      const typed = typeof p === 'string' ? p.trim() : '';
      if (!typed || typed.length > 500) throw new Error(`Give the full path of jobs folder ${n} on that computer`);
      // Only a new or moved one is checked: one written before stays as it is (the card lists its problem, if any).
      if (had[n] !== typed) {
        if (j.distro) throw new Error(`Jobs here run in ${j.distro}, which can't read Windows folders yet, so they can't have folders`);
        let real;
        try {
          real = realDir(expand(typed, env));
        } catch (err) {
          throw new Error(`Jobs folder ${n}: ${err.message} on this computer`);
        }
        if (real.includes(',')) throw new Error(`Jobs folder ${n}: ${real} has a comma, which podman's mounts can't take`);
      }
      next[n] = typed;
    }
    if (JSON.stringify(next) !== JSON.stringify(had)) changes.push(['folders', Object.keys(next).length || j.folders !== undefined ? next : null]);
  }
  let out = text;
  for (const [k, v] of changes) out = spliced(file, out, ['jobs', k], v, `${v === null ? 'take out' : 'set'} jobs → ${k}`);
  save(file, text, out);
  return {};
}

/**
 * Refuses moving or taking out a screen lock someone holds or waits for: the holder would let go of the new path and
 * leave the old lock behind. The line folder beside the lock is machine-agent.mjs's screenLineDir.
 */
function screenFree(old, env) {
  let p;
  try {
    p = expand(old, env);
  } catch {
    return;
  }
  let waiting = [];
  try {
    waiting = readdirSync(join(dirname(p), 'screen-line'));
  } catch {}
  if (existsSync(p) || waiting.length) throw new Error(`The screen is in use (${p}${waiting.length ? `, ${waiting.length} waiting` : ''}): change the lock once it's free, or delete that file by hand if nothing holds it`);
}

/**
 * A program of the programs block (Build 7 T8). What loadPrograms would leave out is refused here; a program not
 * installed yet may be listed, as startProgram refuses it at start. Keys of its own the page doesn't edit stay. A new
 * one (no was) never replaces one already there; an existing name loadPrograms skips can still be renamed or taken out.
 */
function editProgram(file, text, raw, ask, env) {
  if (raw.programs !== undefined && !isObject(raw.programs)) throw new Error(`"programs" in ${file} isn't { <name>: { path } }: fix it by hand first`);
  const programs = raw.programs ?? {};
  const name = String(ask.program ?? '').trim();
  const at = (n) => ['programs', n];
  if (ask.op === 'unprogram') {
    if (!Object.hasOwn(programs, name)) throw new Error(`There is no program "${name}" in ${file}`);
    save(file, text, spliced(file, text, at(name), null, `take out program ${name}`));
    return {};
  }
  if (!PROGRAM_NAME.test(name)) throw new Error(`"${name}" can't be a program's name: use letters, digits, -, _ and ., at most 40, starting with a letter or digit`);
  const was = ask.was === undefined ? null : String(ask.was);
  if (was !== null && !Object.hasOwn(programs, was)) throw new Error(`There is no program "${was}" in ${file}`);
  if (was !== name && Object.hasOwn(programs, name)) throw new Error(`There is already a program called ${name}`);
  const typed = typeof ask.path === 'string' ? ask.path.trim() : '';
  if (!typed || typed.length > 500 || typed.includes('\0')) throw new Error("Give the program's full path on that computer");
  let path;
  try {
    path = expand(typed, env);
  } catch (err) {
    throw new Error(`${err.message}, so ${typed} can't be found`);
  }
  if (!isAbsolute(path)) throw new Error(`${typed} must be a full path`);
  const about = ask.about === undefined ? '' : ask.about;
  if (typeof about !== 'string' || about.length > 300 || /[\r\n]/.test(about)) throw new Error("A program's about is one line of at most 300 characters");
  if (ask.args !== undefined && typeof ask.args !== 'boolean') throw new Error('"takes arguments" is yes or no');
  const value = { ...(was !== null && isObject(programs[was]) ? programs[was] : {}), path: typed, about: about.trim(), args: ask.args === true };
  if (!value.about) delete value.about;
  if (!value.args) delete value.args;
  const what = `${was === null ? 'add' : 'change'} program ${name}`;
  const out = was === null || was === name ? text : spliced(file, text, at(was), null, what);
  save(file, text, spliced(file, out, at(name), value, what));
  return {};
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
 * The clones running in this agent, by repo and target. Kept on globalThis: the agent imports this module anew for each
 * ask (takeModule), so one of its own would never be shared.
 * @type {Map<string, Promise<{ name: string, path: string, had?: true, adopted?: true }>>}
 */
const cloning = (globalThis[Symbol.for('citadel.folder-clones')] ??= new Map());

/**
 * Clones a scheme's GitHub repo into cloneParent()/<repo> and adds it as a folder; a finished clone of that repo already
 * there is added as it is, and one already listed is left alone. Asked again while the same clone runs (the link to the
 * app dropped, #2793), it waits for that one. git runs with prompts off, so a missing login fails at once
 * instead of waiting on a window nobody sees.
 * @returns {Promise<{ name: string, path: string, had?: true, adopted?: true }>}
 */
export async function cloneFolder(file, ask, { env = process.env, platform = process.platform, home = homedir(), git = 'git', parent = cloneParent(platform, home) } = {}) {
  const slug = githubSlug(ask.url);
  if (!slug || !/^https:\/\//.test(String(ask.url))) throw new Error("That isn't a GitHub repo's https address");
  const target = join(parent, slug.split('/')[1]);
  const key = `${slug} ${target}`;
  if (!cloning.has(key))
    cloning.set(
      key,
      cloneInto(file, ask, { slug, target, env, git }).finally(() => cloning.delete(key)),
    );
  return cloning.get(key);
}

async function cloneInto(file, ask, { slug, target, env, git }) {
  let adopted = false;
  if (existsSync(target)) {
    const r = await run(git, ['-C', target, 'remote', 'get-url', 'origin'], { env });
    if (r.code !== 0 || githubSlug(r.stdout) !== slug) throw new Error(`${target} is already there and isn't a clone of ${slug}: move it, or add it by its path`);
    const { have } = readForEdit(file);
    const real = realOrNull(target, env);
    const listed = real && Object.entries(have).find(([, w]) => realOrNull(w?.path, env) === real);
    if (listed) return { name: listed[0], path: target, had: true };
    // git writes origin before it fetches, and holds index.lock while it checks out: a clone cut off looks like one until then.
    const head = await run(git, ['-C', target, 'rev-parse', '--verify', 'HEAD'], { env });
    if (head.code !== 0 || existsSync(join(target, '.git', 'index.lock'))) throw new Error(`${target} is a clone of ${slug} that isn't finished: if git is still running there, wait for it; if not, move or delete that folder. Then try again`);
    adopted = true;
  } else {
    mkdirSync(dirname(target), { recursive: true });
    const r = await run(git, ['clone', '--', String(ask.url), target], { env: { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }, timeout: 20 * 60_000 });
    if (r.code !== 0) throw new Error(cloneProblem(r.out, slug));
  }
  const added = editFolders(file, { op: 'add', path: target, name: ask.name }, env);
  return { name: added.name, path: target, ...(adopted ? { adopted: true } : {}) };
}
