// Which of a Taskmaster's shell and Read calls only read, so they run without an approval card (#2814). Its allow rules
// (coordinatorAccess, src/turn-launch.ts) match text, so they can't tell `sed -n 5p` from `sed -i`, nor clear a chain with
// one part they don't name. This reads the call instead, in the turn's own PreToolUse hook (src/hook-run.ts), which knows
// the shell's folder. It only ever answers "a read": anything it can't follow is left to the rules, and so to a card.
// The tripwire runs beside it and Claude Code's deny rules still win over it.
import { readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import type { HookResult } from './pre-tool-hook.ts';
import { commandWrites, plainSed } from './side-guard.ts';
import { lex } from './tripwire.ts';
import { under } from './tripwire-base.ts';

/** Where a Taskmaster's reads may go (coordinatorAccess makes it with the rules, from the same folders). */
export interface ReadPlaces {
  /** Files and folders it may read. */
  dirs: string[];
  /** Places inside those it may not, unless `dirs` names a folder further in: other sessions' transcripts, backups. */
  closed: string[];
  /** Checkouts it may run read-only git in. */
  git: string[];
  /** Folders whose every subfolder is such a checkout: the schemes' `tickets/`. */
  trees: string[];
}

/** A command's flags, every one of them known not to write, run or read a file it names; one that's missing means a card. */
interface Spec {
  /** Short flags with no value. */
  short?: string;
  /** Short flags that take one. */
  value?: string;
  /** Long flags, spelled out; a trailing `=` means the value may be the next word. */
  long?: string;
  /** `-20` is a count. */
  count?: boolean;
  /** What its other words are: files, text, or a pattern (a program) and then files. */
  words: 'paths' | 'text' | 'pattern';
  /** The most files it may name: uniq writes its second. */
  most?: number;
}

/** Claude Code's grep is ugrep, which takes `-3`, and an --include with a slash, to mean the folder it runs in: neither is here. */
const GREP: Spec = {
  short: 'nilcvwxEFGPohHrsqazbILTUy',
  value: 'ABCme',
  long: 'include= exclude= exclude-dir= color colour max-count= line-number ignore-case recursive files-with-matches files-without-match count only-matching no-filename with-filename invert-match word-regexp line-regexp extended-regexp fixed-strings perl-regexp basic-regexp quiet silent no-messages text null context= after-context= before-context= regexp= line-buffered',
  words: 'pattern',
};
const SPECS: Record<string, Spec> = {
  cat: { short: 'nAbsTvEet', words: 'paths' },
  head: { short: 'qvz', value: 'nc', long: 'lines= bytes= quiet verbose', count: true, words: 'paths' },
  tail: { short: 'qvz', value: 'nc', long: 'lines= bytes= quiet verbose', count: true, words: 'paths' },
  wc: { short: 'lwcmL', long: 'lines words bytes chars max-line-length', words: 'paths' },
  nl: { value: 'bwsvni', words: 'paths' },
  tac: { words: 'paths' },
  rev: { words: 'paths' },
  ls: { short: 'laAhtrS1dRFisGogpXUnc', long: 'color full-time all almost-all human-readable reverse recursive directory time-style= time= sort= group-directories-first', words: 'paths' },
  stat: { short: 'fLt', value: 'c', long: 'format= printf= file-system dereference terse', words: 'paths' },
  du: { short: 'shackmxb', value: 'd', long: 'max-depth= exclude= apparent-size summarize human-readable total bytes all', words: 'paths' },
  cut: { short: 'sz', value: 'dfcb', long: 'delimiter= fields= characters= bytes= output-delimiter= complement only-delimited', words: 'paths' },
  sort: { short: 'nrufhVbgcsdiMzRC', value: 'kt', long: 'key= field-separator= numeric-sort reverse unique human-numeric-sort version-sort general-numeric-sort ignore-case stable', words: 'paths' },
  uniq: { short: 'cdiuDz', value: 'fsw', long: 'count repeated unique ignore-case skip-fields= skip-chars= check-chars=', words: 'paths', most: 1 },
  comm: { short: '123', words: 'paths' },
  cmp: { short: 'sbl', value: 'n', words: 'paths' },
  diff: { short: 'uqbBwiaysE', value: 'U', long: 'brief unified side-by-side suppress-common-lines ignore-all-space ignore-space-change ignore-blank-lines color width= label=', words: 'paths' },
  column: { short: 't', value: 'sc', words: 'paths' },
  readlink: { short: 'femnz', words: 'paths' },
  realpath: { short: 'emqsz', words: 'paths' },
  file: { short: 'biL', long: 'brief mime mime-type', words: 'paths' },
  md5sum: { short: 'bt', words: 'paths' },
  sha1sum: { short: 'bt', words: 'paths' },
  sha256sum: { short: 'bt', words: 'paths' },
  sed: { short: 'nErsz', value: 'e', long: 'quiet silent regexp-extended expression=', words: 'pattern' },
  awk: { value: 'Fv', long: 'field-separator= assign=', words: 'pattern' },
  jq: { short: 'rcnesSjaMCR', long: 'raw-output compact-output null-input exit-status slurp sort-keys join-output ascii-output monochrome-output color-output raw-input tab', words: 'pattern' },
  grep: GREP,
  egrep: GREP,
  fgrep: GREP,
  tr: { short: 'dscCt', long: 'delete squeeze-repeats complement truncate-set1', words: 'text' },
  basename: { short: 'az', value: 's', words: 'text' },
  dirname: { short: 'z', words: 'text' },
  which: { short: 'a', words: 'text' },
  date: { short: 'uR', value: 'd', long: 'date= utc iso-8601 universal rfc-3339=', words: 'text' },
  journalctl: { short: 'rxeqak', value: 'unopgSUbt', long: 'user since= until= unit= user-unit= lines= output= no-pager grep= reverse quiet utc priority= boot no-hostname case-sensitive identifier= all catalog dmesg output-fields=', words: 'text' },
};
/** Allowed with any arguments already (READ_ONLY_COMMANDS, `cmd:*` with nothing denied), and what only prints text. */
const ANY_ARGS = new Set(['echo', 'printf', 'pwd', 'true', 'uptime', 'free', 'df', 'ps', 'nproc', 'citadel-db', 'citadel-where', 'who-touches', 'ci-failures']);
const FIND_VALUE = new Set('-name -iname -path -ipath -wholename -regex -iregex -regextype -type -maxdepth -mindepth -mtime -mmin -atime -amin -ctime -cmin -size -perm -user -group -newermt -printf'.split(' '));
const FIND_FLAG = new Set('-not -o -or -a -and ! ( ) -print -print0 -ls -prune -empty -readable -writable -executable -xdev -mount -quit -true -false'.split(' '));
const GIT_GREP: Spec = {
  short: 'nilIwvhHcoEFGPLpWaq',
  value: 'eABCm',
  long: 'line-number ignore-case name-only files-with-matches files-without-match count and or not all-match break heading color max-depth= context= after-context= before-context= max-count= show-function function-context word-regexp extended-regexp basic-regexp fixed-strings perl-regexp only-matching cached quiet invert-match text',
  count: true,
  words: 'text',
};
const GIT = new Set('log show status diff blame ls-files ls-tree rev-parse rev-list merge-base cat-file describe for-each-ref shortlog name-rev show-ref cherry count-objects worktree branch remote tag stash'.split(' '));
const GH = /^(pr (view|list|checks|diff|status)|run (list|view)|issue (view|list)|repo (list|view)|release (list|view)|workflow (list|view)|label list)$/;
const GH_API: Spec = { short: 'i', value: 'qt', long: 'jq= template= paginate slurp include cache=', words: 'text' };
const SQLITE = /^-(json|header|noheader|column|csv|line|list|box|markdown|table|tabs|quote|bail|batch)$/;
/** SQL that reaches a file past -safe: the shell's own dot commands, and tables made of files. */
const SQL_FILES = /^\s*\.|fsdir|zipfile|\bvirtual\b/im;
const CURL: Spec = { short: 'sS', value: 'mwo', words: 'text' };
const HEALTH = ['http://127.0.0.1:8573/api/health', 'http://localhost:8573/api/health'];
/** Quoted text, an escaped character, or a comment, read left to right as the shell does. */
const QUOTED = /\\.|'[^']*'|"(?:\\.|[^"\\])*"|(?<=^|(?<!\\)[ \t\n;|&])#[^\n]*/gs;
const NOWHERE = /(?:\d|&)?>>?[ \t]*\/dev\/null(?![^\s;|&])|\d?>&[12](?![^\s;|&])/g;

/** Its words sorted by the spec's flags, or null when one isn't on it. */
function sorted(args: string[], spec: Spec): { flags: Set<string>; values: Record<string, string[]>; pattern: string | null; plain: string[] } | null {
  const long = new Map((spec.long ?? '').split(' ').map((n) => [n.replace('=', ''), n.endsWith('=')]));
  const flags = new Set<string>();
  const values: Record<string, string[]> = {};
  const plain: string[] = [];
  const take = (name: string, value: string | undefined) => {
    if (value === undefined) return false;
    (values[name] ??= []).push(value);
    return true;
  };
  // A flag is never taken for a value: some values are optional (`journalctl -n --vacuum-time=1s`).
  const next = (i: number) => (args[i]?.startsWith('-') ? undefined : args[i]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      plain.push(...args.slice(i + 1));
      break;
    }
    if (!a.startsWith('-') || a === '-') plain.push(a);
    else if (a.startsWith('--')) {
      const [, name, , value] = /^--([^=]*)(=(.*))?$/s.exec(a)!;
      // An empty value is one the program may fill with the next word. A grep's is always joined on: two greps with different
      // rules answer to that name, and one word read as the wrong thing makes a file of the pattern.
      if (!name || !long.has(name) || value === '' || (spec === GREP && long.get(name) && value === undefined)) return null;
      if (value !== undefined) take(name, value);
      else if (long.get(name) && !take(name, next(++i))) return null;
      flags.add(name);
    } else if (!(spec.count && /^-\d+$/.test(a))) {
      for (let j = 1; j < a.length; j++) {
        flags.add(a[j]);
        if (spec.value?.includes(a[j])) {
          if (!take(a[j], a.slice(j + 1) || next(++i))) return null;
          break;
        }
        if (!spec.short?.includes(a[j])) return null;
      }
    }
  }
  const given = ['e', 'regexp', 'expression'].some((n) => values[n]);
  const pattern = spec.words === 'pattern' && !given ? (plain.shift() ?? null) : null;
  return spec.words === 'pattern' && !given && pattern === null ? null : { flags, values, pattern, plain };
}

/** An awk program that can't write, run a command or open a file of its own choosing: no pipe, redirect, or call that does. */
const plainAwk = (program: string) => !/[>|@]|system|getline|ARGV|ENVIRON|PROCINFO|close|fflush/.test(program.replace(/>=|\|\|/g, ''));
const plainJq = (program: string) => !/env|ENV|input_filename|import|include|get_search_list/.test(program);

/** Files no Taskmaster reads, wherever they sit (the rules' own denies, coordinatorAccess). */
const SECRET = /(^|\/)(\.env(\.[^/]*)?|contraption\.key|\.credentials[^/]*)$/;
/** An --include that names none of them. */
const CODE = /^\*\.(\w+|\{\w+(,\w+)+\})$/;
const codeOnly = (names: string[] = []) => names.length > 0 && names.every((n) => CODE.test(n) && n.match(/\w+/g)!.every((x) => ['ts', 'js', 'mjs', 'cjs', 'tsx', 'jsx', 'md', 'css', 'html', 'rs', 'py', 'sh', 'toml', 'yml', 'yaml', 'txt', 'lua', 'gd', 'sql'].includes(x)));

/** Whether a search of everything in a folder would read one of those, or the folder is too big to tell. A package's own files aren't looked at. */
function holdsSecret(dir: string): boolean {
  const todo = [dir];
  for (let n = 0; todo.length; n++) {
    if (n > 3000) return true;
    const at = todo.pop()!;
    try {
      for (const e of readdirSync(at, { withFileTypes: true })) {
        if (SECRET.test(e.name)) return true;
        if (e.isDirectory() && e.name !== 'node_modules' && e.name !== '.git') todo.push(join(at, e.name));
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOTDIR' && (err as NodeJS.ErrnoException).code !== 'ENOENT') return true;
    }
  }
  return false;
}

/** Where a path really is, a missing tail kept; null when it can't be told. */
function real(p: string): string | null {
  try {
    return realpathSync(p);
  } catch (err) {
    const up = dirname(p);
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || up === p) return null;
    const at = real(up);
    return at && join(at, p.slice(up.length));
  }
}

const isFolder = (p: string) => !!statSync(p, { throwIfNoEntry: false })?.isDirectory();

/** The paths a word names once the shell fills in `{a,b}`, `*` and `?`, or null for too many. */
function expand(p: string): string[] | null {
  const list = /\{([^{}]*,[^{}]*)\}/.exec(p);
  if (list) {
    const all = list[1].split(',').map((one) => expand(p.slice(0, list.index) + one + p.slice(list.index + list[0].length)));
    return all.length > 50 || all.includes(null) ? null : (all as string[][]).flat();
  }
  // Checked once the braces are gone, as they can make a `..` or a `.e*`.
  if (/[{}]|(^|\/)(\.\.(\/|$)|\.[^/]*[*?])/.test(p)) return null;
  let at = ['/'];
  for (const part of p.split('/').filter(Boolean)) {
    if (!/[*?]/.test(part)) at = at.map((d) => join(d, part));
    else {
      const re = new RegExp(
        `^${part
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*+/g, '.*')
          .replaceAll('?', '.')}$`,
        's',
      );
      at = at.flatMap((d) => {
        try {
          return readdirSync(d)
            .filter((n) => !n.startsWith('.') && re.test(n))
            .map((n) => join(d, n));
        } catch {
          return [];
        }
      });
    }
    if (at.length > 2000) return null;
  }
  return at.length ? at : [p];
}

/** What answers whether a place (links followed) may be read. `deep`: with all that is inside it; `named`: but only the files whose names an --include gives. */
function reach(places: ReadPlaces, own: string | null) {
  const dirs = [...places.dirs, ...(own ? [own] : [])].map((d) => real(d) ?? d);
  const closed = places.closed.map((d) => real(d) ?? d);
  return (at: string | null, deep = false, named = false): boolean => {
    if (!at || SECRET.test(at) || (deep && !named && holdsSecret(at)) || !dirs.some((d) => under(at, d))) return false;
    const shut = closed.find((c) => under(at, c));
    if (shut) return dirs.some((d) => d !== shut && under(d, shut) && under(at, d));
    return !deep || !closed.some((c) => under(c, at));
  };
}

/** Whether a Bash command, run in `cwd`, only reads, and only what `places` names (`own`: this session's kept tool output). */
export function onlyReads(command: string, cwd: string, places: ReadPlaces, own: string | null = null): boolean {
  const bare = command.replace(QUOTED, (q) => (q[0] === '#' ? '' : '\x01')).replace(NOWHERE, ' ');
  // What the lexer reads otherwise than bash would, or what fills in to words not seen here: left to a person. So is a blank
  // that only one of them splits at, and a `#` the line above didn't take for a comment (#2814's review wrote a file past it).
  if (/[()<>`$[\]'"\\]|(?<!\S)~(?![/\s]|$)|#|[^\S \t\n]/.test(bare) || /[\0-\x08\x0b-\x1f\x7f]/.test(command)) return false;
  // A word the shell fills in may become several: it starts with plain text and has no quotes, so none of them is a flag.
  const filled = new Set(bare.split(/[\s;|&]+/).filter((w) => /[*?{}]/.test(w) && !/^--(include|exclude|exclude-dir)=/.test(w)));
  if ([...filled].some((w) => !/^[\w/.]/.test(w) || w.includes('\x01'))) return false;
  const reachable = reach(places, own);
  const git = places.git.map((d) => real(d) ?? d);
  const trees = places.trees.map((d) => real(d) ?? d);

  const mayRead = (p: string, deep = false, named = false): boolean => {
    if (p === '/dev/null') return true;
    const paths = expand(isAbsolute(p) ? p : `${cwd}/${p}`);
    return !!paths?.every((one) => reachable(real(one), deep, named));
  };
  const checkout = (p: string) => {
    const at = isAbsolute(p) && !/(^|\/)\.\.(\/|$)|[*?{]/.test(p) ? real(p) : null;
    return !!at && (git.includes(at) || trees.includes(dirname(at)));
  };

  const readsGit = (args: string[]): boolean => {
    let i = 0;
    let at = cwd;
    for (; args[i]?.startsWith('-'); i++) {
      if (args[i] === '-C') at = args[++i] ?? '';
      else if (args[i] !== '--no-pager') return false;
    }
    const [sub, ...rest] = args.slice(i);
    if (!checkout(at) || !GIT.has(sub === 'grep' ? 'log' : sub) || commandWrites(['git', ...args])) return false;
    // These change things by their other verbs, and `stash -m list` stashes, so only the plain looks: `remote show <url>` calls that address.
    if (sub === 'remote' && !/^(-v|get-url( --all)? [\w.-]+)?$/.test(rest.join(' '))) return false;
    if (sub === 'stash' && !['list', 'show'].includes(rest[0])) return false;
    if (sub === 'worktree' && !/^list( --porcelain| -v)?$/.test(rest.join(' '))) return false;
    // Its other flags read a file of their own (`-S`, `--ignore-revs-file`, `--contents`).
    if (sub === 'blame' && rest.some((a) => a.startsWith('-') && !/^(-[wslefMC]|-L.*|--|--date=[\w-]+|--porcelain|--line-porcelain)$/.test(a))) return false;
    // A diff with no repo, or of a path outside it, reads any two files or folders.
    if (rest.some((a) => /^--no-in/.test(a))) return false;
    if (sub === 'grep' && !sorted(rest, GIT_GREP)) return false;
    if (sub === 'tag' && rest.some((a) => a.startsWith('-') && !/^(-l|-n\d*|--list|--(sort|contains|merged|points-at)(=.*)?)$/.test(a))) return false;
    return rest.every((a) => {
      const path = a.startsWith('-') ? a.slice(a.indexOf('=') + 1) : a;
      return !/(^|[/:])\.\.\//.test(path) && !/(^|[/:])\.\.$/.test(path) && (!path.startsWith('/') || (under(real(path) ?? '/', real(at)!) && mayRead(path)));
    });
  };
  const readsFind = (args: string[]): boolean => {
    let i = 0;
    while (i < args.length && !/^[-(!]/.test(args[i])) i++;
    if (!(i ? args.slice(0, i) : ['.']).every((p) => mayRead(p))) return false;
    for (; i < args.length; i++) {
      if (FIND_VALUE.has(args[i])) i++;
      else if (args[i] === '-newer' ? !mayRead(args[++i] ?? '..') : !FIND_FLAG.has(args[i])) return false;
    }
    return true;
  };
  const reads = (words: string[]): boolean => {
    const [name, ...args] = /^TZ=\w+(\/\w+)*$/.test(words[0]) ? words.slice(1) : words;
    if (ANY_ARGS.has(name)) return true;
    if (name === 'git') return readsGit(args);
    if (name === 'find') return readsFind(args);
    if (name === 'ss') return args.length > 0 && args.every((a) => /^-[ltnp]+$/.test(a));
    if (name === 'systemctl') return args[0] === '--user' && ['status', 'is-active', 'show', 'list-units', 'list-timers'].includes(args[1]) && !commandWrites(words);
    if (name === 'curl') {
      const got = sorted(args, CURL);
      return got?.plain.length === 1 && HEALTH.includes(got.plain[0]) && (got.values.o ?? []).every((f) => f === '/dev/null') && !(got.values.w ?? []).some((f) => /^@|%(output|\{(stderr|onerror))/.test(f));
    }
    if (name === 'gh' && args[0] === 'api') return !commandWrites(words) && sorted(args.slice(1), GH_API)?.plain.length === 1 && !args.some((a) => a.includes('://'));
    if (name === 'gh') {
      const rest = args[0] === '-R' ? args.slice(2) : args;
      const verb = rest.slice(0, 2).join(' ');
      // -w opens a browser, but names the workflow in `run list`.
      return GH.test(verb) && (verb === 'run list' || !args.some((a) => /^-[^-]*w|^--w/.test(a)));
    }
    if (['sqlite3', 'uniq', 'diff', 'cmp'].includes(name) && args.some((a) => filled.has(a))) return false;
    if (name === 'sqlite3') {
      const plain = args.filter((a) => !a.startsWith('-'));
      return ['-readonly', '-safe'].every((f) => args.includes(f)) && args.every((a) => !a.startsWith('-') || /^-(readonly|safe)$/.test(a) || SQLITE.test(a)) && plain.length === 2 && !/^file:/i.test(plain[0]) && !SQL_FILES.test(plain[1]) && mayRead(plain[0]);
    }
    if (!Object.hasOwn(SPECS, name)) return false;
    const spec = SPECS[name];
    const got = sorted(args, spec);
    if (!got || (spec.most && got.plain.length > spec.most)) return false;
    if (name === 'journalctl' && !got.flags.has('user')) return false;
    const program = [got.pattern, ...(got.values.e ?? []), ...(got.values.expression ?? [])].filter((s) => s !== null);
    // A script the shell fills in isn't the one read here.
    if (['sed', 'awk', 'jq'].includes(name) && args.some((a) => filled.has(a) && !got.plain.includes(a))) return false;
    if (name === 'sed' && !program.every(plainSed)) return false;
    // Past its program, awk takes `-F` and what follows for files.
    if (name === 'awk' && (!program.every(plainAwk) || args.slice(args.indexOf(got.pattern!)).some((a) => /^-./.test(a)))) return false;
    if (name === 'jq' && !program.every(plainJq)) return false;
    // `date 01020304` sets the clock.
    if (name === 'date') return got.plain.every((a) => a.startsWith('+'));
    if (spec.words === 'text') return true;
    const search = name.endsWith('grep');
    const deep = search && ['r', 'recursive'].some((f) => got.flags.has(f));
    if (search && got.values.include?.some((g) => g.includes('/'))) return false;
    // With no file named, these read the folder they run in; the rest read what is piped to them.
    const files = got.plain.length || !(deep || ['ls', 'du'].includes(name)) ? got.plain : ['.'];
    // Two folders compared are read whole, names unseen.
    if (['diff', 'cmp'].includes(name) && files.some((f) => f !== '-' && isFolder(isAbsolute(f) ? f : join(cwd, f)))) return false;
    // Claude Code's own grep reads a folder it is given even with no -r, and the one it runs in for `-r x -`. An --exclude turns an --include round: the rest is read too.
    return files.every((f) => (f === '-' ? !deep : mayRead(f, search, !got.values.exclude && codeOnly(got.values.include))));
  };

  // Each simple command, with what follows it.
  const parts: { words: string[]; then: string }[] = [{ words: [], then: '' }];
  const toks = lex(command, homedir());
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.kind === 'op') {
      if (!['|', '&&', '||', ';', '\n'].includes(t.text)) return false;
      parts.at(-1)!.then = t.text;
      parts.push({ words: [], then: '' });
    } else if (t.kind === 'redir') {
      const to = toks[++i];
      if (!/^&?>>?$/.test(t.op) || to?.kind !== 'word' || to.word.unknown || to.word.text !== '/dev/null') return false;
    } else if (t.word.unknown) return false;
    else parts.at(-1)!.words.push(t.word.text);
  }
  const commands = parts.filter((p) => p.words.length);
  // A `cd` first moves the rest there; anywhere else it may not have run, so it isn't followed.
  const [first] = commands;
  if (first?.words[0] === 'cd') {
    const to = first.words[1] ?? '';
    if (first.words.length !== 2 || !isAbsolute(to) || /[*?{]/.test(to) || !['&&', ';', '\n', ''].includes(first.then) || !mayRead(to)) return false;
    // Its folder must be there, or what follows a `;` would read from the old one.
    if (!isFolder(to)) return false;
    cwd = to;
    commands.shift();
  }
  if (![...filled].every((w) => mayRead(w))) return false;
  return !!first && commands.every((c) => reads(c.words));
}

const KEYS = { Bash: ['command', 'description', 'timeout', 'run_in_background'], Read: ['file_path', 'offset', 'limit', 'pages', 'allow_large'] };

/** The hook's answer to one raw call: allow for a read, nothing for the rest, which the turn's rules and its card then settle. */
export function readsResult(stdin: string, places: ReadPlaces): HookResult {
  const call = JSON.parse(stdin) as { tool_name?: unknown; tool_input?: Record<string, unknown>; cwd?: unknown; transcript_path?: unknown };
  const input = call.tool_input ?? {};
  const tool = call.tool_name;
  if ((tool !== 'Bash' && tool !== 'Read') || typeof call.cwd !== 'string' || !Object.keys(input).every((k) => KEYS[tool].includes(k))) return {};
  // Long output this session's own calls left in a file.
  const own = typeof call.transcript_path === 'string' && call.transcript_path.endsWith('.jsonl') ? join(call.transcript_path.slice(0, -'.jsonl'.length), 'tool-results') : null;
  const { command, file_path: file } = input;
  // The Read tool has rules for these folders, but an extra login's `projects` links out of them, so its own kept output asked.
  const read = tool === 'Bash' ? typeof command === 'string' && onlyReads(command, call.cwd, places, own) : typeof file === 'string' && isAbsolute(file) && !/[*?{]|\s$/.test(file) && reach(places, own)(real(file));
  if (!read) return {};
  return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'Citadel: this only reads folders this turn may read.' } }) };
}
