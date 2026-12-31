// Every scheme's shared folder, its text files saved each night (#3189): one bare git repo per scheme at
// projects/<id>/shared-history.git, beside the shared folder and never in it. deploy/backup.sh runs `run`.
//
//   node tools/shared-history.ts run                                  save tonight's versions, every scheme, and bundle each for off-box
//   node tools/shared-history.ts versions <scheme> <path>             the days a file changed
//   node tools/shared-history.ts get <scheme> <path> [YYYY-MM-DD]     print it as it was that night (or last), deleted or not
//   node tools/shared-history.ts deleted <scheme>                     files an earlier night has and the last one doesn't
//   node tools/shared-history.ts remove <scheme> <path>               take a file or folder out of every night (a secret)
//   node tools/shared-history.ts restore <scheme> <file>.bundle       make a scheme's history again from its off-box copy
//
// <scheme> is the number in its address (/p/<id>), <path> is from the shared folder's top, days are Pacific.
// Every night is kept, and nothing serves these repos. `run` also writes each one whole to one file,
// backups/shared-history/<day>/<scheme>.bundle (today's only), which deploy/offbox.sh puts in the desktop's set (#3191).
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pacificDay } from '../src/pacific.ts';
import { thrown } from '../src/thrown.ts';

const MAX_FILE = 1024 * 1024;
/** One scheme's changed text in one night, as it is held in memory: the rest waits for the next night, and says so. */
const MAX_NIGHT = 500 * 1024 * 1024;
const REF = 'refs/heads/main';
const CACHES = new Set(['node_modules', '__pycache__', '.cache', '.venv', 'venv']);
/** People's kept app chats (src/replay-keep.ts), at the folder's top: Citadel promises they go after 30 days, or when the person opts out. */
const CHATS = '.replay';

export interface Night {
  files: number;
  bytes: number;
  /** Files written or deleted since the last save. */
  changed: number;
  /** What went wrong, for the Status page and the alert: no file names, as people outside a scheme read it too. */
  problems: string[];
  /** Files left out or missed, by name, for the backup's own log. */
  notes: string[];
}

const schemeDir = (dataDir: string, id: string) => {
  if (!/^\d+$/.test(id)) throw new Error(`"${id}" is not a scheme's number`);
  return join(dataDir, 'projects', id);
};
const schemeIds = (dataDir: string): string[] => {
  const projects = join(dataDir, 'projects');
  return existsSync(projects) ? readdirSync(projects).filter((n) => /^\d+$/.test(n)) : [];
};
const bundlesDir = (dataDir: string) => join(dataDir, 'backups', 'shared-history');
const repoOf = (dataDir: string, id: string) => join(schemeDir(dataDir, id), 'shared-history.git');
const git = (repo: string, args: string[], input?: Buffer): Buffer => execFileSync('git', ['--git-dir', repo, ...args], { input, maxBuffer: 2 ** 30, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, TZ: 'America/Los_Angeles', GIT_LITERAL_PATHSPECS: '1' } });

function makeRepo(repo: string): void {
  mkdirSync(repo, { recursive: true, mode: 0o700 });
  git(repo, ['init', '--quiet', '--bare', '--initial-branch=main']);
  git(repo, ['config', 'gc.autoDetach', 'false']); // systemd ends what outlives the backup
  git(repo, ['config', 'core.protectNTFS', 'false']); // it refuses names like git~1, and one refused name fails the whole save
}

/** Whether anything was ever saved in it: a scheme whose shared folder is still empty has a repo with no night. */
const hasNights = (repo: string): boolean => spawnSync('git', ['--git-dir', repo, 'rev-parse', '--verify', '--quiet', REF]).status === 0;

/** A file's bytes when it is text, 'big' when it is text over the limit, else null. Media is told by its first 8 KB, so it isn't read whole. */
function text(path: string): Buffer | 'big' | null {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(8192);
    const head = buf.subarray(0, readSync(fd, buf, 0, buf.length, 0));
    if (head.includes(0)) return null;
    // Up to 3 bytes off the end: the cut can fall inside a character.
    if (statSync(path).size > MAX_FILE) return [0, 1, 2, 3].some((n) => isUtf8(head.subarray(0, head.length - n))) ? 'big' : null;
  } finally {
    closeSync(fd);
  }
  const all = readFileSync(path);
  return !all.includes(0) && isUtf8(all) ? all : null;
}

/** Save one scheme's folder. Null when it has no shared folder and never had one saved. */
function saveScheme(dataDir: string, id: string, now: number, maxNight: number): Night | null {
  const root = join(schemeDir(dataDir, id), 'shared', 'project');
  const repo = repoOf(dataDir, id);
  const night: Night = { files: 0, bytes: 0, changed: 0, problems: [], notes: [] };
  if (!existsSync(root)) {
    if (!existsSync(repo)) return null;
    night.problems.push(`scheme ${id}'s shared folder is gone`);
    return night;
  }
  if (!existsSync(join(repo, 'HEAD'))) makeRepo(repo);

  const has = hasNights(repo);
  const before = new Map<string, string>(); // path -> blob id
  if (has)
    for (const row of git(repo, ['ls-tree', '-r', '-z', REF]).toString().split('\0')) {
      const tab = row.indexOf('\t');
      if (tab > 0) before.set(row.slice(tab + 1), row.slice(0, tab).split(' ')[2]);
    }

  const seen = new Set<string>();
  const unread: string[] = [];
  const still = new Set<string>(); // there but not saved tonight (too big now, or no longer text): its last version stays, as it isn't deleted
  const stream: Buffer[] = [];
  let size = 0;
  let waiting = 0;
  const quoted = (p: string) => `"${p.replace(/["\\]/g, '\\$&').replaceAll('\n', '\\n')}"`;
  const failed = (rel: string, err: unknown) => {
    const { code, message } = thrown(err);
    if (code === 'ENOENT' && !rel.includes('\uFFFD')) return; // deleted since the listing, unless its name isn't UTF-8: then it can't be opened
    unread.push(rel);
    night.notes.push(`scheme ${id}: can't read ${rel || 'its shared folder'} (${code ?? message})`);
  };
  const walk = (rel: string) => {
    let entries;
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true });
    } catch (err) {
      return failed(rel, err);
    }
    for (const e of entries) {
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (/^\.git$/i.test(e.name)) continue; // a clone's folder or a worktree's file: git refuses to store the name
      if (e.isDirectory()) {
        if (!CACHES.has(e.name) && path !== CHATS) walk(path);
        continue;
      }
      if (!e.isFile()) continue; // a link's target is kept where it lives
      let body: Buffer | 'big' | null;
      try {
        body = text(join(root, path));
      } catch (err) {
        failed(path, err);
        continue;
      }
      if (body === 'big') night.notes.push(`scheme ${id}: ${path} is over 1 MB, so it isn't saved`);
      else if (!body && before.has(path)) night.notes.push(`scheme ${id}: ${path} is no longer text, so only its earlier versions are kept`);
      if (!body || body === 'big') {
        still.add(path);
        continue;
      }
      seen.add(path);
      night.files++;
      night.bytes += body.length;
      if (before.get(path) === createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex')) continue;
      if (size + body.length > maxNight) {
        waiting++;
        continue;
      }
      size += body.length;
      night.changed++;
      stream.push(Buffer.from(`M 100644 inline ${quoted(path)}\ndata ${body.length}\n`), body, Buffer.from('\n'));
    }
  };
  walk('');
  if (unread.length) night.problems.push(`scheme ${id}: ${unread.length} of its files or folders can't be read`);
  if (waiting) night.problems.push(`scheme ${id}: ${waiting} changed files wait for the next night, as over ${maxNight / 1024 / 1024} MB changed in this one`);

  const gone = [...before.keys()].filter((p) => !seen.has(p) && !still.has(p) && !unread.some((u) => u === '' || p === u || p.startsWith(`${u}/`)));
  night.changed += gone.length;
  if (!night.changed) return night;
  const message = `${night.files} files`;
  const head = `commit ${REF}\ncommitter Citadel <citadel@localhost> ${Math.floor(now / 1000)} +0000\ndata ${message.length}\n${message}\n${has ? `from ${REF}^0\n` : ''}`;
  // Deletions first: a file can have become a folder of the same name.
  git(repo, ['fast-import', '--quiet', '--date-format=raw'], Buffer.concat([Buffer.from(head + gone.map((p) => `D ${quoted(p)}\n`).join('')), ...stream, Buffer.from('\n')]));
  git(repo, ['gc', '--auto', '--quiet']);
  return night;
}

/** Save every scheme's folder; one that fails is named in `problems` and the rest are still saved. */
export function saveAll(dataDir: string, now = Date.now(), maxNight = MAX_NIGHT): Night & { schemes: number } {
  const all = { schemes: 0, files: 0, bytes: 0, changed: 0, problems: [] as string[], notes: [] as string[] };
  for (const id of schemeIds(dataDir)) {
    try {
      const n = saveScheme(dataDir, id, now, maxNight);
      if (!n) continue;
      all.schemes++;
      all.files += n.files;
      all.bytes += n.bytes;
      all.changed += n.changed;
      all.problems.push(...n.problems);
      all.notes.push(...n.notes);
    } catch (err) {
      all.problems.push(`scheme ${id} couldn't be saved`);
      all.notes.push(`scheme ${id}: ${thrown(err).message?.trim()}`);
    }
  }
  return all;
}

/** A new repo at `fresh` filled from a bundle. Git checks every object as it comes in, so a damaged one throws, and leaves nothing. */
function unbundle(file: string, fresh: string): void {
  rmSync(fresh, { recursive: true, force: true });
  makeRepo(fresh);
  try {
    git(fresh, ['fetch', '--quiet', resolve(file), `${REF}:${REF}`]);
  } catch (err) {
    rmSync(fresh, { recursive: true });
    throw err;
  }
}

/**
 * Every history as one file each, in a folder for the day that takes the place of the last one, so a deleted scheme's and a
 * removed file's copies go with it. Each is proved by restoring it to a scratch repo, as making one copies damaged data without
 * a word. One that fails is left out and named: the desktop has its earlier days until 14 newer ones push them out.
 */
export function bundleAll(dataDir: string, now = Date.now()): string[] {
  const problems: string[] = [];
  const dir = bundlesDir(dataDir);
  const fresh = join(dir, '.new');
  rmSync(fresh, { recursive: true, force: true });
  mkdirSync(fresh, { recursive: true, mode: 0o700 });
  for (const id of schemeIds(dataDir)) {
    const repo = repoOf(dataDir, id);
    if (!existsSync(repo)) continue;
    const file = join(fresh, `${id}.bundle`);
    try {
      git(repo, ['rev-parse', '--git-dir']); // a damaged repo fails here; without this it would read as one with no nights
      if (!hasNights(repo)) continue;
      git(repo, ['bundle', 'create', '--quiet', file, REF]);
      const proof = join(dir, '.proof');
      unbundle(file, proof);
      rmSync(proof, { recursive: true });
    } catch (err) {
      rmSync(file, { force: true });
      console.error(`Shared folder history: scheme ${id}: ${thrown(err).message?.trim()}`);
      problems.push(`scheme ${id}'s history couldn't be copied for the desktop`);
    }
  }
  if (!readdirSync(fresh).length) rmSync(dir, { recursive: true });
  else {
    for (const old of readdirSync(dir)) if (old !== '.new') rmSync(join(dir, old), { recursive: true });
    renameSync(fresh, join(dir, pacificDay(now)));
  }
  return problems;
}

/** Make a scheme's history again from a bundle. Never over one that is there: it may hold nights the copy lacks. */
export function restore(dataDir: string, id: string, file: string): void {
  const repo = repoOf(dataDir, id);
  if (existsSync(repo)) throw new Error(`scheme ${id} already has a history at ${repo}: move that folder away first`);
  const fresh = `${repo}.new`;
  unbundle(file, fresh);
  renameSync(fresh, repo);
}

const day = (s: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`"${s}" is not a day like 2026-12-30`);
  return s;
};

/** A file as the last save on or before `on` had it; one deleted by then comes back as it last was. */
export function getFile(dataDir: string, id: string, path: string, on?: string): { savedOn: string; body: Buffer } {
  const repo = repoOf(dataDir, id);
  const until = on ? [`--before=${day(on)} 23:59:59`] : [];
  const [commit, savedOn] = git(repo, ['log', '-1', '--no-renames', '--diff-filter=AMT', '--format=%H %cd', '--date=format-local:%Y-%m-%d', ...until, REF, '--', path])
    .toString()
    .trim()
    .split(' ');
  if (!commit) throw new Error(`scheme ${id}'s history has no ${path}${on ? ` on or before ${on}` : ''}`);
  return { savedOn, body: git(repo, ['cat-file', 'blob', `${commit}:${path}`]) };
}

/** The days a file changed, newest first, each with what happened (A added, M changed, D deleted). */
export const versions = (dataDir: string, id: string, path: string): string => git(repoOf(dataDir, id), ['log', '--no-renames', '--format=%cd', '--date=format-local:%Y-%m-%d %H:%M', '--name-status', REF, '--', path]).toString().replaceAll('\n\n', '\n');

/** Files the history has and the last save didn't, with the night each was first found gone. */
export function deleted(dataDir: string, id: string): string[] {
  const repo = repoOf(dataDir, id);
  const still = new Set(git(repo, ['ls-tree', '-r', '-z', '--name-only', REF]).toString().split('\0'));
  const out = new Map<string, string>();
  let on = '';
  // Each commit is `\x01<day>\0`, then (after a newline) its deleted paths, each ended by \0.
  for (const part of git(repo, ['log', '-z', '--no-renames', '--diff-filter=D', '--name-only', '--format=%x01%cd', '--date=format-local:%Y-%m-%d', REF]).toString().split('\0')) {
    const p = part.replace(/^\n/, '');
    if (p.startsWith('\x01')) on = p.slice(1).trim();
    else if (p && !still.has(p) && !out.has(p)) out.set(p, on);
  }
  return [...out].map(([p, d]) => `${d}  ${p}`);
}

/** Take a file or folder out of every night: the repo is written again without it, so no trace of it stays in the old one. */
export function remove(dataDir: string, id: string, path: string): void {
  const repo = repoOf(dataDir, id);
  if (!git(repo, ['log', '-1', '--format=%H', REF, '--', path]).length) throw new Error(`scheme ${id}'s history has no ${path}`);
  if (existsSync(join(schemeDir(dataDir, id), 'shared', 'project', path))) throw new Error(`${path} is still in the shared folder, so tonight would save it again: delete it there first`);
  const fresh = `${repo}.new`;
  rmSync(fresh, { recursive: true, force: true });
  makeRepo(fresh);
  const kept = execFileSync('git', ['--git-dir', repo, 'fast-export', REF, '--', ':/', `:(exclude,literal)${path}`], { maxBuffer: 2 ** 31 - 1 });
  git(fresh, ['fast-import', '--quiet'], kept);
  rmSync(`${repo}.old`, { recursive: true, force: true });
  renameSync(repo, `${repo}.old`);
  renameSync(fresh, repo);
  rmSync(`${repo}.old`, { recursive: true });
  // Today's bundle still has it. offbox.sh drops its own link to that on its next run, even if the next save fails.
  const bundles = bundlesDir(dataDir);
  if (existsSync(bundles)) for (const d of readdirSync(bundles)) rmSync(join(bundles, d, `${id}.bundle`), { force: true });
}

if (import.meta.main) {
  process.umask(0o077);
  const dataDir = process.env.DATA_DIR || join(homedir(), '.local/share/claude-coordinator');
  const [cmd, id = '', path = '', on] = process.argv.slice(2);
  try {
    if (cmd === 'run') {
      const all = saveAll(dataDir);
      all.problems.push(...bundleAll(dataDir));
      // Read by src/backup-freshness.ts. Renamed into place, so it is never read half-written.
      const record = join(dataDir, 'backups', 'shared-history.json');
      mkdirSync(join(dataDir, 'backups'), { recursive: true, mode: 0o700 });
      writeFileSync(`${record}.tmp`, JSON.stringify({ problems: all.problems }));
      renameSync(`${record}.tmp`, record);
      console.log(`Shared folder history: ${all.files} files, ${(all.bytes / 1e6).toFixed(1)} MB across ${all.schemes} schemes, ${all.changed} changed since the last save`);
      for (const p of [...all.problems, ...all.notes]) console.error(`Shared folder history: ${p}`);
      if (all.problems.length) process.exitCode = 1;
    } else if (cmd === 'versions' && path) process.stdout.write(versions(dataDir, id, path));
    else if (cmd === 'get' && path) {
      const f = getFile(dataDir, id, path, on);
      console.error(`${path} as saved on ${f.savedOn}`);
      process.stdout.write(f.body);
    } else if (cmd === 'deleted' && id) console.log(deleted(dataDir, id).join('\n'));
    else if (cmd === 'remove' && path) {
      remove(dataDir, id, path);
      console.log(`${path} is out of scheme ${id}'s history. The off-box copies have it until you delete them: deploy/desktop/README.md, "Taking a secret out"`);
    } else if (cmd === 'restore' && path) {
      restore(dataDir, id, path);
      console.log(`Scheme ${id}'s history is back from ${path}`);
    } else {
      console.error('Usage: node tools/shared-history.ts run | versions <scheme> <path> | get <scheme> <path> [YYYY-MM-DD] | deleted <scheme> | remove <scheme> <path> | restore <scheme> <file>.bundle');
      process.exitCode = 2;
    }
  } catch (err) {
    console.error(thrown(err).message);
    process.exitCode = 1;
  }
}
