// A Taskmaster's shell commands run without asking, each in a box the kernel keeps (tools/command-box, #2834, ADR 0059).
// Here: what the box lets a command read and write, and the hook's answer. The rules it replaces matched a command's text,
// so they had to card every loop and script; the box holds whatever the text says, so only what leaves the machine asks.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { HookResult } from './pre-tool-hook.ts';
import { askRules, onlyCaution } from './scratch.ts';
import type { ReadPlaces } from './taskmaster-reads.ts';
import { under } from './tripwire-base.ts';
import { lex } from './tripwire.ts';

/** <turn>/box.json, as tools/command-box reads it. A folder not named here can't be read or written at all. */
export interface CommandBox {
  /** The oldest Landlock it will do with: 9 (Linux 7.1) covers unix sockets, and without that a script could ask systemd to run it outside. */
  landlock: number;
  /** Readable as they are: the system, the tools, and Claude Code itself, whose shell start-up makes `grep` and `find` run from its own program. */
  system: string[];
  /** Readable but for `closed` and the secret files under them (.env, contraption.key, .credentials). */
  read: string[];
  /** The outermost of `read`, and the command that finds those files in them. */
  roots: string[];
  search: string[];
  closed: string[];
  /** Citadel's data folder: the launcher knows the leftovers in it (`leftovers` there, #3109). */
  data: string;
  write: string[];
  /** Its scheme's repo, where a helper outside the box runs its plain `git fetch`es. */
  repo: string | null;
  /** Where Claude Code keeps the sessions of the turn's working folder: this one's own kept output is readable. Never the folder of all of those: a look in each took a busy box past a hook's time (#3109). */
  sessions: string;
  /** Tools' caches go in its temp folder: ~/.cache is closed. */
  cache: string;
}

/** The folders a turn's box is made from (launchPlan). */
export interface BoxFolders {
  reads: ReadPlaces;
  /** The live data folder. */
  data: string;
  repo: string | null;
  /** Its working, chat, shared and memory folders. */
  own: (string | null)[];
  tmp: string;
  configDir: string;
  /** The folder with this turn's session in it (transcriptPath). */
  sessions: string;
  pin: string;
}

const SYSTEM = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/opt', '/proc', '/sys', '/dev', '/var/log'];
/** Beside its closed folders: the databases with logins (coordinator.db) and transcripts (state.db) in them, which `citadel-db` reads, hiding secrets; people's own folders; and every turn's folder, with its transcript (its own pin is in `system`). */
const CLOSED = ['people', 'run/turns', ...['coordinator.db', 'state.db'].flatMap((n) => ['', '-wal', '-shm'].map((s) => n + s))];

/** shortcut: not in node_modules, .git or target, which double the walk; add them if a real key ever sits in one. */
const search = (dirs: string[]) => ['find', '-H', ...dirs, ...'( -name node_modules -o -name .git -o -name target ) -prune -o ( -name .env -o -name .env.* -o -name contraption.key -o -name .credentials* ) -print0'.split(' ')];

export function commandBox(f: BoxFolders): CommandBox {
  const home = (p: string) => join(homedir(), p);
  const read = [...new Set(f.reads.dirs)];
  const roots = read.filter((d) => !read.some((o) => o !== d && under(d, o)));
  return {
    landlock: 9,
    system: [...SYSTEM, f.pin, ...['.local/bin', '.local/share/claude', '.local/share/mise', '.config/mise', '.local/state/mise', '.gitconfig', '.config/git'].map(home), ...['shell-snapshots', 'rm-guard'].map((d) => join(f.configDir, d))],
    read,
    roots,
    search: search(roots),
    closed: [...f.reads.closed, ...CLOSED.map((n) => join(f.data, n))],
    data: f.data,
    write: [...new Set([...f.own, f.tmp].filter((d): d is string => !!d))],
    repo: f.repo,
    sessions: f.sessions,
    cache: join(f.tmp, '.cache'),
  };
}

/** The flags with a value that `git`, and `gh pr`, take before their subcommand. */
const VALUE = new Set(['-R', '--repo', '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
/** `gh api` flags that send something; a plain GET only reads. */
const SENDS = /^(-X|-f|-F|--method|--field|--raw-field|--input)/;
/** What moves a branch there: a merge, a ref or a file written, by path or by graphql name. */
const MOVES = /\/(merges?|git\/refs|contents)\b|mergePullRequest|enablePullRequestAutoMerge|mergeBranch|(update|create|delete)Refs?\b|createCommitOnBranch/;

/**
 * Whether a command pushes, merges a pull request or moves a branch through `gh api`: no box holds what happens on GitHub, so a person still sees a card.
 * One inside a script's own text isn't seen.
 */
export function goesOut(command: string): boolean {
  const words = lex(command, homedir()).map((t) => (t.kind === 'word' ? t.word.text : null));
  return words.some((w, i) => {
    if (w === null) return false;
    // Up to the operator that ends this command.
    const end = words.indexOf(null, i);
    const args = words.slice(i + 1, end < 0 ? undefined : end) as string[];
    /** The first word that is no flag, from `at` on. */
    const sub = (at: number) => {
      while (args[at]?.startsWith('-')) at += VALUE.has(args[at]) ? 2 : 1;
      return args[at];
    };
    if (basename(w) === 'git') return sub(0) === 'push';
    if (basename(w) !== 'gh') return false;
    if (args[0] === 'pr') return sub(1) === 'merge';
    const said = args.join(' ');
    return args[0] === 'api' && args.some((a) => SENDS.test(a)) && MOVES.test(said) && !/(^| )(-X ?|--method[ =])GET( |$)/.test(said);
  });
}

const boxed = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: "Citadel: it runs in this turn's box, which writes only in its own folders." } });

/** The hook's answer to one raw call: allow a Bash command where boxes work (the turn's first call finds out), nothing otherwise. */
export async function boxResult(stdin: string, launcher: string): Promise<HookResult> {
  const call = JSON.parse(stdin) as { tool_name?: unknown; tool_input?: { command?: unknown } };
  const command = call.tool_input?.command;
  if (call.tool_name !== 'Bash' || typeof command !== 'string' || goesOut(command)) return {};
  const settled = await readFile(join(dirname(launcher), '../../box-state'), 'utf8').catch(() => null);
  const works = settled?.startsWith('on') ?? (await new Promise<boolean>((done) => execFile(launcher, ['--probe'], { timeout: 4000 }, (err) => done(!err))));
  return works ? { stdout: boxed } : {};
}

/**
 * Whether a boxed turn's prompt for a command needs no person (#3028). Claude Code takes a `sed` program past `1,5p` for an edit of
 * its file, and asks about any edit under ~/.claude, a turn's own kept output included, whatever the hook above allowed (real
 * runs, 2.1.358, 2026-12-28); the prompt's answer does lift it. The box holds the command either way, so only what it can't hold
 * still asks: what goes out, an `ask` rule's call, and a removal, which could empty the turn's own folders.
 * `dir` is the turn's folder: no boxed command can write its box-state. `schemeRules` hold even if its settings file is gone.
 */
export async function boxSettles(command: string, dir: string, configDir: string, schemeRules: string[]): Promise<boolean> {
  const state = await readFile(join(dir, 'box-state'), 'utf8').catch(() => '');
  if (!state.startsWith('on') || goesOut(command)) return false;
  // A boxed turn reads its own settings and its login's, no folder's (--setting-sources user).
  const rules = await askRules([join(dir, 'settings.json'), join(configDir, 'settings.json')]);
  return !!rules && onlyCaution(command, [...schemeRules, ...rules]);
}

/** How old a folder's list may be before a turn's start has it looked through again: some 2 million files, 5 s warm and over a minute cold. */
const SEARCH_MS = 10 * 60_000;
/** Each folder's secret files, as last found; kept in <data>/run/box-secrets.json too, so a restart doesn't forget them. */
const found = new Map<string, { at: number; files: string[] }>();
const looking = new Map<string, Promise<void>>();

const replace = async (file: string, value: unknown) => {
  const part = `${file}.${randomUUID()}`;
  await writeFile(part, JSON.stringify(value));
  await rename(part, file);
};

function look(root: string, kept: string): Promise<void> {
  let run = looking.get(root);
  if (!run) {
    run = new Promise<string[]>((done, fail) => {
      // It exits 1 for a folder that went meanwhile; only one cut short or never started has no list.
      execFile('nice', search([root]), { timeout: 300_000, maxBuffer: 1 << 26 }, (err, out) => (err && (err.killed || err.code !== 1) ? fail(err) : done(out.split('\0').filter(Boolean))));
    })
      .then((files) => {
        found.set(root, { at: Date.now(), files });
        return replace(kept, [...found]);
      })
      .finally(() => looking.delete(root));
    looking.set(root, run);
  }
  return run;
}

/**
 * Leave the secret files' list in the turn's folder, for its box to close: the last one at once, a fresh one when that is
 * old. The launch doesn't wait; a command that comes before any list (a folder never looked through) looks for itself.
 */
export async function listSecrets(dir: string, box: CommandBox): Promise<void> {
  const kept = join(dir, '../../box-secrets.json');
  if (!found.size) {
    // Cut short or not there: look again.
    const last = await readFile(kept, 'utf8')
      .then(
        (text) => JSON.parse(text) as [string, { at: number; files: string[] }][],
        () => [],
      )
      .catch(() => []);
    for (const [root, list] of last) if (!found.has(root)) found.set(root, list);
  }
  const leave = () =>
    replace(
      join(dir, 'box-secrets.json'),
      box.roots.flatMap((r) => found.get(r)?.files ?? []),
    );
  const fresh = (r: string) => Date.now() - (found.get(r)?.at ?? 0) < SEARCH_MS;
  for (const r of box.roots) if (!found.has(r)) await look(r, kept);
  await leave();
  if (box.roots.every(fresh)) return;
  for (const r of box.roots) if (!fresh(r)) await look(r, kept);
  await leave();
}
