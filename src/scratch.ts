// An `rm` of a minion's own scratch folder whose path holds a variable (`rm -rf $O/$j`) is one Claude Code asks about every
// time, in bypassPermissions too: the variable may be empty. Here that call is rewritten to what Claude Code itself suggests,
// `rm -rf ${O:?}/${j:?}`, which stops when one is, so it runs with no card (#2828). A soft check in the turn's PreToolUse
// hook (src/hook-run.ts), beside the tripwire. It allows nothing: Claude Code's rules judge the rewritten call. (An `allow`
// from a hook doesn't lift that caution: real turns, Claude Code 2.1.355, 2026-12-22.)
//
// It doesn't follow the order of the steps. A path is guarded when it is a full path in this minion's scratch for every value
// its variables get anywhere in the call (or have in the environment), and the variables those values are made of are guarded
// too. So whichever steps ran, each variable holds one of those values or the shell stops. What's left is a value set in a way
// it doesn't see: a name the call mentions in any other way (`read D`, `D+=x`, `$((D=1))`) is left alone, and so is a call
// that runs words it can't read (`eval`, `source`). True in bash and in zsh, the Bash tool's two shells.
// Nor may a guard stop a call that worked (`[ -d a ] && D=$TMPDIR/a; rm -rf "$D"` does nothing when a is missing). So a variable
// is guarded only where it is sure to be set, or where the path would leave the scratch without it (`$D/x`); one that is
// neither leaves its `rm` as it was. Not knowing costs a card, as before.
// shortcut: a link out of scratch that the same call makes is followed, as it is for a path with no variable; `ln` is refused.
import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { HookResult } from './pre-tool-hook.ts';
import { under, type TripwireConfig, type Word } from './tripwire-base.ts';
import { braces, commandOf, KEYWORDS, lex, MKTEMP_DIR, pathsOf } from './tripwire.ts';

/** Commands that run words this can't see, change how the shell reads them, or make a link. */
const UNSEEN = /^(eval|\.|source|alias|autoload|builtin|emulate|enable|foreach|function|nocorrect|noglob|repeat|setopt|unsetopt|shopt|zmodload|ln|)$/;
/** Commands that set the names they are given, or run the text they are given later. */
const SETS = /^(export|declare|typeset|local|readonly|private|integer|float|read|mapfile|readarray|printf|print|let|getopts|vared|unset|set|wait|trap|strftime|zparseopts|zstat|zformat|zstyle)$/;
/** Names a shell sets by itself, or ties to another name (zsh's `path` and `PATH`), so a value can come from outside the call's text. */
const SHELL_VARS =
  /^(_|IFS|ENV|HOME|GLOBIGNORE|BASH\w*|COMP_\w+|READLINE_\w+|SHELLOPTS|COPROC|DIRSTACK|EPOCH\w+|E?[UG]ID|FUNCNAME|GROUPS|HIST\w+|histchars|LINENO|LINES|COLUMNS|MAPFILE|(OLD)?PWD|OPT(ARG|IND|ERR)|PIPESTATUS|PPID|S?RANDOM|REPLY|SECONDS|SHLVL|ARGC|argv|(CD|F|MAN|MAIL|MODULE_|)PATH|(cd|f|man|mail|module_|)path|fignore|FIGNORE|dirstack|ERRNO|[Mm](ATCH|BEGIN|END|atch|begin|end)|options|pipestatus|reply|status|PS\d|R?PROMPT\d?|prompt|PSVAR|psvar|WATCH|watch|WORDCHARS|KEYBOARD_HACK|TRY_BLOCK_\w+|TTY\w*|USERNAME|LOGCHECK|LANG|LC_\w+|TERM\w*|ZSH_\w+|ZLE_\w+|zsh_\w+)$/;
/**
 * Text that spells a word another way (`$'…'`, `$"…"`), splits a path at will (IFS), names a variable by another's value
 * (`${!x}`), or that zsh reads another way than bash (`$D[1]`, `$D:h`, `$=D`, `${(P)D}`, the number glob `<1-5>`).
 */
const ODD = /\$['"]|\bIFS\b|\$\{!|\$\w+(\[|:[A-Za-z&])|\$[=^~+]|\$\{[^\w#!?@*$-]|<\d*-\d*>/;
/** The most paths one word may stand for. */
const MANY = 256;

/** Thrown when a word's values can't all be told. */
class Unsure extends Error {}

/** A word's text, with each variable in it between two \0. */
const spelling = (w: Word) => (w.unknown ? (w.tmpl ?? w.text) : w.text);
const ASSIGNS = /^[A-Za-z_]\w*=/;

/** The words of a step that only sets variables; null for any other. */
const assigned = (words: Word[]) => {
  const given = words[0]?.text === 'export' ? words.slice(1) : words;
  return given.length && given.every((w) => ASSIGNS.test(spelling(w))) ? given : null;
};

/** A block of the call (`( … )`, `{ … }`, an `if`, a loop) while it is read. */
interface Block {
  kind: string;
  words: Word[];
  redir: boolean;
  /** What came before the step being read. */
  op: string;
  /** Whether that step is sure to run once the block does. */
  sure: boolean;
  /** Names sure to be set from here to the end of the block. */
  set: Set<string>;
  /** Names set in this chain of `&&`, and whether they are sure to be set after it too. */
  chain: Map<string, boolean>;
  /** Past a `||`, where what is set may not be. */
  or: boolean;
}
const block = (kind: string, set: string[] = []): Block => ({ kind, words: [], redir: false, op: '', sure: true, set: new Set(set), chain: new Map(), or: false });

/** The command with each variable that ends up in an `rm` of the turn's own scratch as `${NAME:?}`; null when there is nothing to guard. */
export function guardedRm(command: string, cfg: TripwireConfig): string | null {
  const env = cfg.env ?? process.env;
  const tmp = env.TMPDIR ?? '';
  if (dirname(tmp) !== join(cfg.data, 'projects', String(cfg.project), 'tmp') || !/^\d+$/.test(basename(tmp))) return null;
  if (!/\brm\b/.test(command) || ODD.test(command)) return null;

  // Number each `$NAME`, `${NAME}` and `${NAME:?}` in the text, so a word says which of them it holds (one in '…' or a quoted heredoc stays text).
  const plain = /\$(?:\{([A-Za-z_]\w*)(?::\?[^{}$`"']*)?\}|([A-Za-z_]\w*))/g;
  const names: string[] = [];
  const numbered = command.replace(plain, (_, a, b) => `\${__at${names.push(a ?? b) - 1}}`);

  // A `$(mktemp …)` prints nothing when it fails, so it may only be a variable's whole value: `:?` then stops.
  if (command.match(/\bmktemp\b/g)?.length !== command.match(/(?<![\w$/.-])[A-Za-z_]\w*=("?)\$\(\s*mktemp\b[^()`]*\)\1(?=[\s;&|)]|$)/g)?.length) return null;

  const segs: Word[][] = [];
  /** The numbered variables a guard can't stop a working call at: sure to be set there, or the path leaves the scratch without it. */
  const safe = new Set<number>();
  const blocks = [
    block(
      '',
      Object.keys(env).filter((name) => env[name]),
    ),
  ];
  for (const t of [...lex(numbered, cfg.home), { kind: 'op' as const, text: ';' }]) {
    let top = blocks[blocks.length - 1];
    if (t.kind !== 'op') {
      if (t.kind === 'word' && !top.redir) top.words.push(t.word);
      top.redir = t.kind === 'redir';
      continue;
    }
    // A `$( … )` is read by itself, then the command around it goes on.
    if (t.text === '$(') {
      blocks.push(block('$('));
      continue;
    }
    const all = top.words;
    top.words = [];
    top.redir = false;
    // `a &&` goes on to the next line.
    if (t.text === '\n' && !all.length && /^(&&|\|)/.test(top.op)) continue;
    const start = all.findIndex((w) => w.unknown || !KEYWORDS.has(w.text));
    const words = start < 0 ? [] : all.slice(start);
    // zsh's `rm a/*(N) b`: the paren doesn't end the command. And a `case` in a `$( … )` closes it early.
    if ((t.text === '(' && words.length > 1) || (words[0]?.text === 'case' && blocks.some((b) => b.kind.endsWith('(')))) return null;
    for (const w of all.slice(0, start < 0 ? all.length : start + 1)) {
      if (/^(if|while|until|for|case|\{)$/.test(w.text)) blocks.push(block(w.text));
      else if (/^(elif|else)$/.test(w.text)) blocks.splice(-1, 1, block(w.text));
      else if (/^(fi|done|esac|\})$/.test(w.text)) blocks.pop();
      if (!blocks.length) return null;
    }
    top = blocks[blocks.length - 1];
    const sets = assigned(words);
    // An `export` reads all its words before it sets any, so in `export O=x J=$O` that `$O` is the old one.
    const exported: string[] = [];
    for (const w of words) {
      const text = spelling(w);
      for (const { 1: k, index } of text.matchAll(/\0__at(\d+)\0/g)) {
        const name = names[Number(k)];
        const leads = words[0].text === 'rm' && index === 0 && text[k.length + 6] === '/';
        if (leads || blocks.some((b) => b.set.has(name) || (b.chain.has(name) && !exported.includes(name)))) safe.add(Number(k));
      }
      // In a pipe it is set in a shell of its own.
      if (!sets?.includes(w) || top.or || /^\|&?$/.test(top.op) || /^\|&?$/.test(t.text)) continue;
      const name = text.slice(0, text.indexOf('='));
      if (words[0].text === 'export' && !top.chain.has(name)) exported.push(name);
      top.chain.set(name, top.sure);
    }
    if (words[0]?.text === 'for' && words[1]) top.set.add(words[1].text);
    if (words.length) segs.push(words);
    // After a plain assignment, a `cd` or a `mkdir -p` the next step is taken to run: when one of those fails, stopping is right.
    const plainly = sets ? !sets.some((w) => /\0/.test(spelling(w).replace(/\0__(at\d+|mktemp_dir)\0/g, ''))) : /^(cd|mkdir -p)( |$)/.test(words.map((w) => w.text).join(' '));
    if (all.length) top.sure &&= plainly && !all.some((w) => w.text === '!');

    if (t.text === '(') blocks.push(block('('));
    else if (t.text === ')' && top.kind !== 'case') {
      if (!blocks.pop()?.kind.endsWith('(') || !blocks.length) return null;
      if (top.kind === '(') Object.assign(blocks[blocks.length - 1], { sure: false, op: '' });
    } else {
      top.op = t.text;
      if (t.text === '&&') continue;
      top.sure = !t.text.startsWith('|');
      if (t.text === '||') {
        top.or = true;
        top.chain = new Map([...top.chain].filter(([, sure]) => sure));
      }
      if (!top.sure) continue;
      // The chain ends. With `&` all of it ran in a shell of its own.
      if (t.text !== '&') for (const [name, sure] of top.chain) if (sure) top.set.add(name);
      top.chain = new Map();
      top.or = false;
      // The next pattern of a `case`.
      if (/^(\)|;[;&|])/.test(t.text)) top.set.clear();
    }
  }

  const set = new Map<string, Word[]>();
  const loops = new Map<string, Word[]>();
  const times = new Map<string, number>();
  const add = (to: Map<string, Word[]>, name: string, words: Word[]) => {
    to.set(name, [...(to.get(name) ?? []), ...words]);
    times.set(name, (times.get(name) ?? 0) + 1);
  };
  const rms: Word[][] = [];
  for (const words of segs) {
    const sets = assigned(words);
    if (sets) {
      for (const w of sets) {
        const text = spelling(w);
        const eq = text.indexOf('=');
        const value = text.slice(eq + 1);
        add(set, text.slice(0, eq), [w.unknown ? { text: value, unknown: true, tmpl: value } : { text: value, unknown: false }]);
      }
      continue;
    }
    // zsh's `if x { … }` and `for D in x { … }`.
    if (words.some((w) => /^[{}]$/.test(w.text))) return null;
    if (words[0].text === 'for' && words[2]?.text === 'in') {
      add(loops, words[1].text, words.slice(3));
      continue;
    }
    const { name, args } = commandOf({ words, redirects: [] });
    const at = words.length - args.length - 1;
    if (!words[at] || words[at].unknown || UNSEEN.test(name) || words.slice(0, at).some((w) => UNSEEN.test(w.text))) return null;
    // `export $(cat .env)`, `read "$x"`: a name it is given at run time. (`printf "$x"` only prints.)
    const prints = name === 'printf' && args[0] && !args[0].text.startsWith('-');
    if (SETS.test(name) && !prints && args.some((w) => w.unknown && !ASSIGNS.test(spelling(w)))) return null;
    if (name === 'set' && !args.every((w) => /^([-+][euvxo]+|pipefail)$/.test(w.text))) return null;
    // Behind another command (`xargs rm`, `sudo rm`) it may get more words, or run as someone else.
    if (name === 'rm' && at === 0) rms.push(args);
  }

  /** Whether the call only reads this name, but for the assignments and loops counted above. */
  const seen = new Map<string, boolean>();
  const onlyRead = (name: string) => {
    const was = seen.get(name);
    if (was !== undefined) return was;
    // Take out its reads (`$D`, `${D}`, `${#D}`, `${D%/*}`), then each `D=` and `for D in`; nothing else may name it.
    const rest = command.replace(new RegExp(`\\$${name}(?!\\w)|\\$\\{#?${name}(?!\\w)[^}=+]*\\}`, 'g'), '/');
    let n = 0;
    const left = rest.replace(new RegExp(`(?<![\\w$/.-])${name}=(?!\\()|(?<![\\w$/.-])for\\s+${name}\\s+in(?!\\w)`, 'g'), () => (n++, '/'));
    // `a/D.txt` and `-D` don't set it; `-vD`, `${D:=x}` and `--D` do.
    const other = new RegExp(`(?<![\\w$/.-])${name}(?![\\w/.:-])|\\{#?${name}(?!\\w)|--${name}(?!\\w)|${name}--|-\\w*${name}(?=[=+[-])|-\\w+${name}(?!\\w)`);
    const ok = !SHELL_VARS.test(name) && n === (times.get(name) ?? 0) && !other.test(left);
    seen.set(name, ok);
    return ok;
  };

  /** Every text a word may stand for, noting the numbered variables it goes through. */
  const texts = (w: Word, via: string[], used: Set<number>): string[] => {
    let out = [''];
    // `$(mktemp -d)` makes it in TMPDIR.
    const text = onlyRead('TMPDIR') && !times.has('TMPDIR') ? spelling(w).replace(`\0${MKTEMP_DIR}\0`, tmp) : spelling(w);
    for (const [i, part] of text.split(/\0__at(\d+)\0/).entries()) {
      if (part.includes('\0') || (w.unknown && w.tmpl === undefined)) throw new Unsure();
      let next = [part];
      if (i % 2) {
        used.add(Number(part));
        next = valuesOf(names[Number(part)], via, used);
      }
      out = out.flatMap((a) => next.map((b) => a + b));
      if (out.length > MANY) throw new Unsure();
    }
    return out;
  };
  const spread = (text: string) => {
    const all = braces(text);
    // It drops what is past its 32nd.
    if (all.length >= 32) throw new Unsure();
    return all;
  };
  const valuesOf = (name: string, via: string[], used: Set<number>): string[] => {
    if (via.includes(name) || !onlyRead(name)) throw new Unsure();
    const to = [...via, name];
    const found = [env[name] ?? '', ...(set.get(name) ?? []).flatMap((w) => texts(w, to, used)), ...(loops.get(name) ?? []).flatMap((w) => texts(w, to, used).flatMap(spread))];
    // One the call sets empty means to be. Unquoted, a space splits a value, and a glob in a loop's list gives file names, which may hold one.
    const values = [...new Set(found.slice(env[name] ? 0 : 1))];
    if (!values.length || values.includes('') || values.length > MANY || values.some((v) => /[\s*?[\]{}\\~]/.test(v))) throw new Unsure();
    return values;
  };
  const here = { cwd: null, vars: new Set<string>(), values: new Map<string, string[]>(), repo: { from: [], on: [] } };
  const pathsIn = (text: string) => pathsOf({ text, unknown: false }, here, cfg);
  const roots = [tmp, ...pathsIn(tmp)];
  /** Whether a path the rm is given is a full one in the turn's own scratch, whatever links are there now. */
  const inside = (text: string) => {
    const parts = text.split('/');
    // A glob in a folder's name may go through a link; `.*` may be `..`.
    if (!under(text, tmp) || /[\s{}\\]/.test(text) || parts.includes('..') || /[*?[].*\//.test(text) || /^\.\.?[*?[]/.test(parts.at(-1) ?? '')) return false;
    const paths = pathsIn(text);
    return paths.length > 0 && paths.every((p) => roots.some((r) => under(p, r) && p !== r));
  };

  const guard = new Set<number>();
  for (const args of rms) {
    const used = new Set<number>();
    try {
      const own = args.every((w) => (!w.unknown && w.text.startsWith('-')) || texts(w, [], used).every(inside));
      if (own && [...used].every((k) => safe.has(k))) for (const k of used) guard.add(k);
    } catch (err) {
      if (!(err instanceof Unsure)) throw err;
    }
  }
  if (!guard.size) return null;
  let n = 0;
  const guarded = command.replace(plain, (was) => {
    const k = n++;
    return guard.has(k) && !was.includes(':?') ? `\${${names[k]}:?}` : was;
  });
  return guarded === command ? null : guarded;
}

/** The hook's answer to one raw call: the same call with its `rm` guarded, or nothing. */
export function scratchResult(stdin: string, cfg: TripwireConfig): HookResult {
  const { tool_input: input } = JSON.parse(stdin) as { tool_input?: { command?: unknown } };
  const command = typeof input?.command === 'string' ? guardedRm(input.command, cfg) : null;
  return command ? { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...input, command } } }) } : {};
}
/** For src/hook-run.ts, whose type import also has the turn's pinned copies carry this file. */
export type ScratchCheck = typeof scratchResult;

/**
 * Shapes Claude Code can't follow, even in the text of a script the shell only passes on: `$${x}` and `$$('a')` (a price in a
 * JavaScript template, a page's own helper), zsh's `${(f)x}`, `${=x}` and `${${x}#y}`, sums in sums, and quoted names in a
 * `{…}` list inside `$(…)`. It then asks, in bypassPermissions too, as it "can't rule out a dangerous removal".
 */
const MISREADS = [/\$\$[{(]/, /\$\{[(=]|\$\{\$\{/, /\$\(\((?:(?!\)\)).)*\$\(/, /\$\([^)]*\{(?=[^{}\n]*")(?:"[^"\n]*"|[^\s"'{},])*(?:,(?:"[^"\n]*"|[^\s"'{},])*)+\}/];
/** A word that may remove something, wherever it stands: Claude Code's caution is about these. */
const REMOVES = /(?<![\w.-])(rm|rmdir|unlink|shred|zf_\w+)(?!\w)|-delete\b|--(delete|remove)|\bgit\b.*\bclean\b/;
/** Claude Code asks about these for a reason of their own. */
const PROTECTED = /\.(claude|git)\b/;

/** As typed, and with the quotes and backslashes that can split a word (`r''m`) gone. */
const texts = (command: string) => [command, command.replace(/["'\\]/g, '')];

/**
 * Whether a call has no word that may remove something, and no `ask` rule may be about it: a rule may when its first word stands
 * anywhere in the call, or when it has none. Then what is left of Claude Code's reasons to ask is its own caution.
 */
export function onlyCaution(command: string, rules: string[]): boolean {
  if (texts(command).some((t) => REMOVES.test(t))) return false;
  return rules.every((rule) => {
    if (!/^(Bash\b|\*)/.test(rule)) return true;
    const [, word, glob] = /^Bash\(([\w./-]+)(\*?)/.exec(rule) ?? [];
    return !!word && !texts(command).some((t) => new RegExp(`(?<![\\w.-])${word.replaceAll('.', '\\.')}${glob ? '' : '(?!\\w)'}`).test(t));
  });
}

/**
 * Is this prompt only Claude Code misreading a call that removes nothing (#2855)? Neither the prompt nor a hook is told why it
 * asks, and a hook's `allow` doesn't lift this one (real runs, Claude Code 2.1.355, 2026-12-22), so the prompt's answer does.
 * `rules`: the scheme's, and `askRules`.
 */
export function misread(command: string, rules: string[]): boolean {
  return MISREADS.some((r) => r.test(command)) && !texts(command).some((t) => PROTECTED.test(t)) && onlyCaution(command, rules);
}

/** The `ask` rules in the settings a turn runs with (its own as launched, its worktree's, its login's); null when one can't be read, so nobody can say what it asks about. */
export async function askRules(files: string[]): Promise<string[] | null> {
  try {
    const asks = await Promise.all(
      files.map(async (f) => {
        const text = await readFile(f, 'utf8').catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? '{}' : Promise.reject(e)));
        const { permissions } = JSON.parse(text) as { permissions?: { ask?: unknown } };
        return Array.isArray(permissions?.ask) ? permissions.ask.map(String) : [];
      }),
    );
    return asks.flat();
  } catch {
    return null;
  }
}
