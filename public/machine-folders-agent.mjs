// Folders added from the Machines page (#2373; src/machine-folders.ts). Cara, 2026-11-29: "Can we make setting up
// workspace folders for a machine a bit less manual?" and "allow you to add a git repo for the relevant scheme
// automatically". The owner types or picks a path, or picks a scheme to clone, and the machine's agent checks it and
// writes machine-agent.json itself: only the one entry under "workspaces" changes, the rest of the text stays as its
// owner wrote it. Tasks, read folders and git_sync stay hand edits in the file. The agent downloads this file from the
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

/**
 * machine-agent.json's text with folder `name` added as `value`, or taken out (value null). Only that entry's text
 * changes; null when the splice can't be proved right (it parses to anything but the one change), so nothing written by
 * hand is ever rewritten.
 * @param {string} text @param {string} name @param {Record<string, unknown> | null} value
 */
export function spliceFolder(text, name, value) {
  const raw = text.trim() ? JSON.parse(text) : {};
  const want = structuredClone(raw);
  if (value) want.workspaces = { ...(want.workspaces ?? {}), [name]: value };
  else delete want.workspaces?.[name];
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const entry =
    value &&
    `${JSON.stringify(name)}: { ${Object.entries(value)
      .map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`)
      .join(', ')} }`;
  // A new line at the indent given, or a space in a one-line file.
  const line = (indent) => (indent === null ? ' ' : nl + indent);
  const deeper = (indent) => (indent === null ? null : `${indent}  `);
  if (!text.trim()) return `{${nl}  "workspaces": {${nl}    ${entry ?? ''}${nl}  }${nl}}${nl}`;
  let out = null;
  try {
    const top = skipSpace(text, 0);
    if (text[top] !== '{') throw new Error('not an object');
    const { members, close } = jsonMembers(text, top);
    const ws = members.findLast((m) => m.key === 'workspaces');
    const inner = ws && text[ws.valueStart] === '{' ? jsonMembers(text, ws.valueStart) : null;
    if (value && inner?.members.length) {
      const last = inner.members.at(-1);
      out = `${text.slice(0, last.end)},${line(indentAt(text, last.start))}${entry}${text.slice(last.end)}`;
    } else if (value && inner) {
      const indent = indentAt(text, ws.start);
      out = `${text.slice(0, ws.valueStart)}{${line(deeper(indent))}${entry}${line(indent)}}${text.slice(inner.close + 1)}`;
    } else if (value && members.length) {
      const last = members.at(-1);
      const indent = indentAt(text, last.start);
      out = `${text.slice(0, last.end)},${line(indent)}"workspaces": {${line(deeper(indent))}${entry}${line(indent)}}${text.slice(last.end)}`;
    } else if (value) {
      out = `${text.slice(0, top)}{${nl}  "workspaces": {${nl}    ${entry}${nl}  }${nl}}${text.slice(close + 1)}`;
    } else if (inner) {
      const at = inner.members.findLastIndex((m) => m.key === name);
      const m = inner.members[at];
      if (inner.members.length === 1) out = `${text.slice(0, ws.valueStart)}{}${text.slice(inner.close + 1)}`;
      else if (at > 0) out = text.slice(0, inner.members[at - 1].end) + text.slice(m.end);
      else out = text.slice(0, m.start) + text.slice(inner.members[1].start);
    }
    if (out !== null && JSON.stringify(JSON.parse(out)) !== JSON.stringify(want)) out = null;
  } catch {
    out = null;
  }
  return out;
}

/** The splice, or why the file is left as it is. */
function spliced(file, text, name, value) {
  const out = spliceFolder(text, name, value);
  if (out === null) throw new Error(`${file} is laid out in a way this can't change without touching what was written by hand (a key twice?): ${value ? 'add' : 'take out'} folder ${name} there by hand`);
  return out;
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

/**
 * Adds a folder to the config ({ path, name? }: the name defaults to the folder's own) or takes one out ({ name }). A path
 * must be a full path to a folder that exists here and isn't one already listed. What a person typed is what is written
 * (%USERPROFILE% stays as it is), so the file reads as they'd write it.
 * @returns {{ name: string, path?: string }}
 */
export function editFolders(file, ask, env = process.env) {
  const { text, have } = readForEdit(file);
  if (ask.op === 'remove') {
    const name = String(ask.name ?? '');
    if (!Object.hasOwn(have, name)) throw new Error(`There is no folder "${name}" in ${file}`);
    // Only an entry as the page writes it ({ path }): one with tasks or settings of its owner's stays theirs to edit.
    const w = have[name];
    if (!w || typeof w !== 'object' || Object.keys(w).some((k) => k !== 'path')) throw new Error(`Folder ${name} has tasks or settings written by hand in ${file}: take it out there`);
    writeConfig(file, spliced(file, text, name, null));
    return { name };
  }
  const typed = String(ask.path ?? '').trim();
  if (!typed) throw new Error('Give the full path of a folder on that computer');
  let real;
  try {
    real = realDir(expand(typed, env));
  } catch (err) {
    throw new Error(`${err.message} on this computer`);
  }
  for (const [n, w] of Object.entries(have)) if (realOrNull(w?.path, env) === real) throw new Error(`${typed} is already there, as folder ${n}`);
  let name = String(ask.name ?? '').trim();
  if (name) {
    if (!NAME.test(name)) throw new Error(`"${name}" can't be a folder's name: use letters, digits, - and _, at most 40`);
    if (Object.hasOwn(have, name)) throw new Error(`There is already a folder called ${name}: give this one another name`);
  } else {
    const base = folderName(basename(real));
    name = base;
    for (let n = 2; Object.hasOwn(have, name); n++) name = `${base.slice(0, 36)}-${n}`;
  }
  writeConfig(file, spliced(file, text, name, { path: typed }));
  return { name, path: typed };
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
