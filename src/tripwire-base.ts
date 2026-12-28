// The tripwire's shared types and helpers, for src/tripwire.ts and src/tripwire-git.ts.
// It imports no local file, and neither tripwire file may import the other back: pinnedCopy in turn-launch.ts
// follows ./ imports before it writes, so a cycle would recurse until the server fails to start.

import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export interface TripwireConfig {
  home: string;
  /** The live data dir (DATA_DIR of the server that started the turn). */
  data: string;
  /** The checkout that server runs from. */
  checkout: string;
  /** The turn's own scheme (project id); its folder under data/projects is the one writable part. */
  project: number;
  claudeConfig: string;
  /** Whether tools/deploy.sh exists in the checkout; read from disk when left out. */
  deployScript?: boolean;
  /** Whether this turn can show an approval card (minions can; Taskmasters can't), so ask-tier calls ask. */
  ask?: boolean;
  /** The turn's environment, for paths like "$TMPDIR/x"; the hook's own (the turn's) when left out. */
  env?: Record<string, string | undefined>;
  /** The turn's own folder (its pinned tripwire and hook config), read-only to the turn; Codex turns set it (#337). */
  turnDir?: string;
  /** Where Citadel puts the turn's private copies of its app's live data (src/app-copy.ts): its to change and delete. */
  copies?: string;
  /** Contraptions' folders this turn reads but never writes: the Citadel scheme's Taskmaster's (#656). */
  readOnly?: string[];
  /** Folders whose .env files this turn never reads, directly or by a recursive search: a Taskmaster's, other schemes' and contraptions' (#656). */
  envFiles?: string[];
}

/** The folder in a turn's own that holds its copies of an app's data (TripwireConfig.copies). */
export const COPIES = 'app-copy';

/** Why a call is stopped, and whether a person may approve it once on a card instead. */
export interface Verdict {
  reason: string;
  ask: boolean;
}
export const hard = (reason: string): Verdict => ({ reason, ask: false });

export const under = (p: string, root: string) => p === root || p.startsWith(root.endsWith('/') ? root : root + '/');

/**
 * A word of the command. `unknown` when it holds an expansion the lexer can't see through; then `tmpl`
 * is its text with each expansion marked: \0NAME\0 for a variable (\0__1\0 for $1, which a call of a
 * function binds), \0__name\0 for a $(basename …), \0\0 for anything else ($(…), $@, ${x%/*}), so a
 * variable the command sets, or the turn's environment, can fill it in later. `src` is the expansion as
 * written, for a word that is one expansion and nothing else (after a `P=` or `--ppid=`): see ownPids.
 */
export interface Word {
  text: string;
  unknown: boolean;
  tmpl?: string;
  src?: string;
}

/** A word that is one expansion and nothing else, after a `P=` or `--ppid=`; its name, if it has one. */
export const SOLE = /^(?:[A-Za-z_]\w*=|--ppid=)?\0(\w*)\0$/;

/**
 * Which pids a command shows are its own (#3021): `$!`, `$$`, `$(cat x.pid)` on a pidfile in the turn's TMPDIR or
 * worktree, and a variable the command has set from one of those and never named as a plain word or set otherwise
 * (`read P`, `P=1`). shortcut: trusts what the pidfile holds, as a plain `kill $(cat x.pid)` does, and misses `((P++))` and
 * a sourced file that sets P; tighten it if a turn trips over one. `paths` reads a path as the command wrote it, [] when it holds something unknown.
 */
export function ownPids(cfg: TripwireConfig, paths: (path: string) => string[]) {
  const tied = new Set<string>();
  const other = new Set<string>();
  const scheme = join(cfg.data, 'projects', String(cfg.project));
  const tmp = (cfg.env ?? process.env).TMPDIR;
  const mine = tmp && dirname(tmp) === join(scheme, 'tmp') ? [tmp, join(scheme, 'tickets', basename(tmp))] : [];
  const has = (w: Word | undefined): boolean => {
    const name = SOLE.exec(w?.tmpl ?? '')?.[1];
    const src = w?.src ?? '';
    // Not `${P:-1}`: its default is somebody else's.
    if (name) return tied.has(name) && !other.has(name) && src.replace(/^\$\{(.*)\}$/, '$$$1') === `$${name}`;
    if (src === '$!' || src === '$$') return true;
    const file = /^\s*cat\s+("?)([^\s"'`;|&<>()*?[\]\\,]+)\1(\s+2>\s*\/dev\/null)?\s*$/.exec(src)?.[2];
    const at = file ? paths(file) : [];
    // A variable that holds two paths is two files to cat.
    return at.length > 0 && at.every((p) => /pid[^/]*$/i.test(p) && !/\s/.test(p) && mine.some((d) => under(p, d)));
  };
  /** Takes in a command, its leading keywords dropped: `ps -o pid=` and `echo P=` set nothing. */
  const note = (name: string, words: Word[]) => {
    if (/^(ps|echo|kill)$/.test(name)) return;
    const alone = words.every((w) => /^[A-Za-z_]\w*=/.test(w.text));
    for (const w of words) {
      const m = /^([A-Za-z_]\w*)(\+?=|$)/.exec(w.text);
      if (m) (alone && has(w) ? tied : other).add(m[1]);
    }
  };
  return { has, note };
}

/** Whether a ps prints the pids of your own processes' children and nothing else: ps adds up what its options pick, so any other option refuses. */
export function ownChildren(args: Word[], own: (w: Word | undefined) => boolean): boolean {
  let parent = false;
  let pid = false;
  for (let k = 0; k < args.length; k++) {
    const opt = args[k];
    const value = !opt.unknown && /^(-o|--format|--ppid)$/.test(opt.text) ? args[++k] : opt;
    if (opt.text.startsWith('--ppid')) {
      if (!own(value)) return false;
      parent = true;
    } else if (value?.unknown !== false) return false;
    else if (/^(-o|--format)/.test(opt.text)) {
      if (!/^(-o|--format=)?pid=?$/.test(value.text)) return false;
      pid = true;
    } else if (!/^--no-?headers?$/.test(opt.text)) return false;
  }
  return parent && pid;
}

/** The commands that may save a memory note, with the options each may carry; `''` is a redirect or a file tool. Any other option can link, move a folder out or name a second target. */
const NOTE_SAVERS: Record<string, RegExp> = { '': /^$/, cp: /^-[finpuv]+$/, mkdir: /^-p$/, mv: /^-[finuv]+$/, sed: /^(-[Er]?i|--in-place|-[Ere])$/, tee: /^(-a|--append)$/, touch: /^$/ };
/** A sed script that only changes lines (s, d, and a, i or c last, whose text runs to the end): `w` writes another file and `e` runs a command. */
const PLAIN_SED = (() => {
  const line = String.raw`(?:\d+|\$|\/(?:\\.|[^/\\\n])+\/)`;
  const part = String.raw`(?:\\.|(?!\1)[^\\\n])*\1`;
  return new RegExp(String.raw`^\s*(?:(?:${line}(?:,${line})?\s*)?(?:d|s([/|#,@!~:])${part}${part}[gI\d]*|[aic]\\?[^\\\n]*$)\s*(?:;\s*|$))+$`);
})();
/** Nothing there, or a plain file with one name: a link or a second hard link would carry a write elsewhere. */
function plainFile(p: string): boolean {
  const f = lstatSync(p, { throwIfNoEntry: false });
  return !f || (f.isFile() && f.nlink === 1);
}

/**
 * Whether this write to `p` (from the word `w`), refused for being in the data dir, saves one of the scheme's own memory notes by an extra
 * account's path (#2989). Only plain forms do: anything it can't read in full, and any link in the folder, keeps the refusal. `at` reads a
 * word as src/tripwire.ts does: the values it may hold, and the paths those name.
 */
export function savesNote(p: string, w: Word, name: string, args: Word[], at: { values: (w: Word) => Word[]; paths: (w: Word) => string[] }, cfg: TripwireConfig): boolean {
  const accounts = join(cfg.data, 'claude-accounts');
  const [uid, n, projects, slug, memory] = under(p, accounts) ? p.slice(accounts.length + 1).split('/') : [];
  // The folder's name is projectSlug's (src/sessions.ts), which a file here can't import.
  if (projects !== 'projects' || memory !== 'memory' || slug !== join(cfg.data, 'projects', String(cfg.project), 'repo').replace(/[^a-zA-Z0-9]/g, '-')) return false;
  // `!`, and a `+` or `@` at the end, is how the lexer leaves an extglob: it cuts the word at the `(`.
  if ([p, ...at.values(w).map((v) => v.text)].some((t) => /[*?[{!]|[+@]$|(^|[/=])\.\.(\/|$)/.test(t))) return false;
  const options = Object.hasOwn(NOTE_SAVERS, name) ? NOTE_SAVERS[name] : null;
  if (!options || args.some((x) => !x.unknown && /^[-{]/.test(x.text) && !options.test(x.text))) return false;
  // The shell may split a variable's value into more words, or read it as an option.
  if ([w, ...args].some((x) => at.values(x).some((v) => v.unknown || (x.unknown && /^-|\s/.test(v.text))))) return false;
  if (name === 'sed') {
    const given = args.filter((_, k) => args[k - 1]?.text === '-e');
    const scripts = given.length ? given : args.filter((x) => !x.text.startsWith('-')).slice(0, 1);
    if (!scripts.every((x) => at.values(x).every((v) => PLAIN_SED.test(v.text)))) return false;
  }
  try {
    const folder = join(accounts, uid, n, projects, slug, memory);
    const [own, notes] = [join(folder, '..'), folder].map((d) => lstatSync(d, { throwIfNoEntry: false }));
    if ((own && !own.isDirectory()) || (notes && !notes.isDirectory())) return false;
    if (notes && readdirSync(folder, { recursive: true, withFileTypes: true }).some((e) => !e.isDirectory() && !plainFile(join(e.parentPath, e.name)))) return false;
    if (name !== 'mv') return true;
    // mv takes plain files it can see, never a folder, and a note only to another place in the folder: anywhere else deletes it.
    const words = args.filter((x) => !x.text.startsWith('-'));
    const to = at.paths(words.pop()!);
    const from = words.flatMap(at.paths);
    const inside = (x: string) => under(x, folder) || (!!notes && under(x, realpathSync(folder)));
    return from.every((x) => !/[*?[]/.test(x) && plainFile(x)) && (to.every(inside) || !from.some(inside));
  } catch {
    return false;
  }
}
