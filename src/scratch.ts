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
// shortcut: a link out of scratch that the same call makes is followed, as it is for a path with no variable; `ln` is refused.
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

/** One command of the call: whether it is sure to run, and the whole statement it is in. */
interface Step {
  words: Word[];
  sure: boolean;
  statement: number;
}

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

  const segs: Step[] = [];
  let words: Word[] = [];
  let redir = false;
  let op = '';
  let setup = true;
  let depth = 0;
  let statement = 0;
  // A `$( … )` is read by itself, then the command around it goes on.
  const around: ({ words: Word[]; redir: boolean; op: string; setup: boolean } | null)[] = [];
  for (const t of [...lex(numbered, cfg.home), { kind: 'op' as const, text: ';' }]) {
    if (t.kind !== 'op') {
      if (t.kind === 'word' && !redir) words.push(t.word);
      redir = t.kind === 'redir';
      continue;
    }
    const start = words.findIndex((w) => w.unknown || !KEYWORDS.has(w.text));
    const step = start < 0 ? [] : words.slice(start);
    // zsh's `rm a/*(N) b`: the paren doesn't end the command. And a `case` in a `$( … )` closes it early.
    if ((t.text === '(' && step.length > 1) || (around.length && step[0]?.text === 'case')) return null;
    if (t.text === '$(') {
      around.push({ words, redir, op, setup });
      op = '';
      setup = true;
    } else {
      if (t.text === '(') around.push(null);
      for (const w of [...words.slice(0, start < 0 ? words.length : start), ...step.slice(0, 1)]) depth += /^(then|do|\{|case)$/.test(w.text) ? 1 : /^(elif|fi|done|\}|esac)$/.test(w.text) ? -1 : 0;
      const may: boolean = op === '||' || (op === '&&' && !setup);
      if (step.length) segs.push({ words: step, sure: !may && depth === 0, statement });
      if (words.length) setup = !may && (ASSIGNS.test(spelling(words[0])) || /^(cd|mkdir|export|set)$/.test(words[0].text));
      if (!depth && /^(;|\n|&)$/.test(t.text)) statement++;
      // `a &&` goes on to the next line.
      if (t.text !== '\n' || words.length) op = t.text;
    }
    const back = t.text === ')' ? around.pop() : null;
    words = back?.words ?? [];
    redir = back?.redir ?? false;
    if (back) ({ op, setup } = back);
  }

  const set = new Map<string, Word[]>();
  const loops = new Map<string, Word[]>();
  const times = new Map<string, number>();
  const add = (to: Map<string, Word[]>, name: string, words: Word[]) => {
    to.set(name, [...(to.get(name) ?? []), ...words]);
    times.set(name, (times.get(name) ?? 0) + 1);
  };
  /** The statements a name is set in; true for one that is always set. */
  const setIn = new Map<string, Set<number | true>>(Object.keys(env).flatMap((name) => (env[name] ? [[name, new Set([true as const])]] : [])));
  const isSet = (name: string, statement: number) => !!setIn.get(name)?.has(true) || !!setIn.get(name)?.has(statement);
  const alone = (words: Word[]) => words.flatMap((w) => /^\0__at(\d+)\0$/.exec(spelling(w))?.[1] ?? []).map((k) => names[Number(k)]);
  const rms: { args: Word[]; statement: number }[] = [];
  for (const { words, sure, statement } of segs) {
    const given = words[0].text === 'export' ? words.slice(1) : words;
    if (given.length && given.every((w) => ASSIGNS.test(spelling(w)))) {
      for (const w of given) {
        const text = spelling(w);
        const eq = text.indexOf('=');
        const value = text.slice(eq + 1);
        const word: Word = w.unknown ? { text: value, unknown: true, tmpl: value } : { text: value, unknown: false };
        const name = text.slice(0, eq);
        const where = sure && alone([word]).every((from) => isSet(from, statement)) ? true : statement;
        setIn.set(name, new Set([...(setIn.get(name) ?? []), where]));
        add(set, name, [word]);
      }
      continue;
    }
    // zsh's `if x { … }` and `for D in x { … }`.
    if (words.some((w) => /^[{}]$/.test(w.text))) return null;
    if (words[0].text === 'for' && words[2]?.text === 'in') {
      setIn.set(words[1].text, new Set([...(setIn.get(words[1].text) ?? []), true]));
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
    if (name === 'rm' && at === 0) rms.push({ args, statement });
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
    // Left unset, it stops at `:?`; one the call sets empty means to be. Unquoted, a space splits a value, and a glob in a loop's list gives file names, which may hold one.
    const values = [...new Set(found.slice(env[name] ? 0 : 1))];
    if (!values.length || values.includes('') || values.length > MANY || values.some((v) => /[\s*?[\]{}\\~]/.test(v))) throw new Unsure();
    return values;
  };
  const here = { cwd: null, vars: new Set<string>(), values: new Map<string, string[]>() };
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
  for (const { args, statement } of rms) {
    // Left unset by a step that didn't run, `rm -rf "$D"` alone does nothing: a guard would only stop a call that works.
    if (!alone(args).every((name) => isSet(name, statement))) continue;
    const used = new Set<number>();
    try {
      if (args.every((w) => (!w.unknown && w.text.startsWith('-')) || texts(w, [], used).every(inside))) for (const k of used) guard.add(k);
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
