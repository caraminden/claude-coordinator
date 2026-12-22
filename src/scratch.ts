// An `rm` of a minion's own scratch folder whose path holds a variable (`rm -rf $O/$j`) is one Claude Code asks about every
// time, in bypassPermissions too: the variable may be empty. Here that call is rewritten to what Claude Code itself suggests,
// `rm -rf ${O:?}/${j:?}`, which stops when one is, so it runs with no card (#2828). A soft check in the turn's PreToolUse
// hook (src/hook-run.ts), beside the tripwire. It allows nothing: Claude Code's rules judge the rewritten call. (An `allow`
// from a hook doesn't lift that caution: real turns, Claude Code 2.1.355, 2026-12-22.)
//
// It rewrites only when every `rm` it sees stays in this minion's scratch, whatever each step before it did, so it is
// stricter than the tripwire's walk, whose helpers it uses. A variable counts only where it is sure to be set, a folder only
// where the cd is sure to have worked, and at anything it doesn't follow the call goes on as it was.
import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { HookResult } from './pre-tool-hook.ts';
import { under, type TripwireConfig, type Word } from './tripwire-base.ts';
import { assignment, braces, commandOf, expand, KEYWORDS, lex, pathsOf, SHELLS, type Segment, type State } from './tripwire.ts';

/** Commands that run words this can't see, words that make another shape of the call, and `ln`: a path may then lead elsewhere. */
const UNSEEN = /^(xargs|parallel|systemd-run|busybox|sudo|doas|ln|case|select|function|coproc|elif|foreach|repeat|end|nocorrect|always|)$/;
/** Every builtin of bash and zsh, the Bash tool's two shells: only these can change the shell's variables, folder or options. */
const BUILTINS = new Set(
  (
    '. : [ alias autoload bg bind bindkey break builtin bye caller cap cd chdir clone command compadd comparguments compcall compctl compdescribe compfiles ' +
    'compgen compgroups complete compopt compquote compset comptags comptry compvalues continue declare dirs disable disown echo echotc echoti emulate ' +
    'enable eval exec exit export false fc fg float functions getcap getln getopts hash help history integer jobs kill let limit local log logout mapfile ' +
    'noglob popd print printf private pushd pushln pwd r read readarray readonly rehash return sched set setcap setopt shift shopt source stat strftime ' +
    'suspend sysopen sysread sysseek syswrite test times trap true ttyctl type typeset ulimit umask unalias unfunction unhash unlimit unset unsetopt vared ' +
    'wait whence where which zcompile zcurses zformat zftp zle zmodload zparseopts zprof zpty zregexparse zselect zsocket zstat zstyle ztcp ZFTP -'
  ).split(' '),
);
/** Those that change none of it. */
const HARMLESS = /^(:|\[|echo|exit|false|jobs|kill|pwd|stat|test|times|true|type|umask|which)$/;
const DECLARES = /^(export|declare|local|typeset)$/;
/** Variables a shell sets or reads by itself. */
const SHELL_VARS =
  /^(_|IFS|ENV|GLOBIGNORE|BASH\w*|COMP_\w+|READLINE_\w+|SHELLOPTS|COPROC|DIRSTACK|EPOCH\w+|E?[UG]ID|FUNCNAME|GROUPS|HISTCMD|histchars|LINENO|LINES|COLUMNS|MAPFILE|(OLD)?PWD|OPT(ARG|IND|ERR)|PIPESTATUS|PPID|S?RANDOM|REPLY|SECONDS|SHLVL|ARGC|argv|cdpath|CDPATH|dirstack|ERRNO|[Mm](ATCH|BEGIN|END|atch|begin|end)|options|pipestatus|reply|status|TRY_BLOCK_\w+|TTYIDLE|USERNAME|ZSH_\w+)$/;
/**
 * Text that sets a variable inside a word (`$((D=1))`, `${E:=x}`, `$[…]`), or that zsh reads another way than bash
 * (`$D[1]`, `$D:h`, `$=D`, `${(f)D}`).
 */
const IN_WORDS = /\$\(\((?:(?!\)\))[^])*?(=|\+\+|--)|\$\{[^}]*(=|\+\+|--)|\$\[|\$\w+(\[|:[A-Za-z&])|\$[=^~+]|\$\{[^\w#!?@*$-]/;
/** The most values `expand` gives before it drops the rest unseen. */
const MANY = 64;

/** Whether a value filled into a word has a space in it: unquoted, the shell splits the word there. */
const split = (w: Word, text: string) => w.unknown && (text.match(/\s/g)?.length ?? 0) > (w.tmpl?.match(/\s/g)?.length ?? 0);

/** Thrown at the first thing this can't follow. */
class Unsure extends Error {}

/** What a chain (`a && b`) or a block (then … fi, do … done, { … }) may have changed: kept to undo what may not have run. */
interface Frame {
  base: State;
  block: boolean;
  /** A chain whose every step so far is sure to have worked. */
  sure: boolean;
  /** Past a ||, where no step is sure to run. */
  or: boolean;
  names: Set<string>;
  /** Every name the chain set, sure steps too: a chain put in the background sets none of them here. */
  all: Set<string>;
  moved: boolean;
  /** The folder it started in. */
  from: string | null;
}

const copy = (s: State): State => ({ cwd: s.cwd, vars: new Set(s.vars), values: new Map(s.values) });

/** The command with each variable in an `rm`'s words as `${NAME:?}`; null when there is none, or it may leave the turn's own scratch. */
export function guardedRm(command: string, cwd: string | null, cfg: TripwireConfig): string | null {
  let words: Set<Word>;
  const toks = lex(command, cfg.home);
  try {
    words = walk(command, toks, cwd, cfg);
  } catch (err) {
    if (err instanceof Unsure) return null;
    throw err;
  }
  // Which `$NAME` in the text is in an rm's words: number them all and read the call again (one in a quoted heredoc or '…' stays text).
  const plain = /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g;
  let n = 0;
  const marked = lex(
    command.replace(plain, () => `\${__at${n++}}`),
    cfg.home,
  );
  const found = new Set<number>();
  for (const [i, t] of toks.entries()) {
    const m = marked[i];
    if (t.kind !== 'word' || !words.has(t.word) || m?.kind !== 'word') continue;
    for (const [, k] of (m.word.tmpl ?? '').matchAll(/\0__at(\d+)\0/g)) found.add(Number(k));
  }
  if (!found.size || marked.length !== toks.length) return null;
  n = 0;
  return command.replace(plain, (was, a, b) => (found.has(n++) ? `\${${a ?? b}:?}` : was));
}

/** The words of every `rm` in the call, all of them in the turn's own scratch; or Unsure. */
function walk(command: string, toks: ReturnType<typeof lex>, cwd: string | null, cfg: TripwireConfig): Set<Word> {
  const scheme = join(cfg.data, 'projects', String(cfg.project));
  const tmp = (cfg.env ?? process.env).TMPDIR ?? '';
  if (dirname(tmp) !== join(scheme, 'tmp') || !/^\d+$/.test(basename(tmp)) || command.includes("$'") || IN_WORDS.test(command)) throw new Unsure();
  const roots = [tmp, ...(existsSync(tmp) ? [realpathSync(tmp)] : [])];
  const inside = (p: string) => roots.some((r) => under(p, r) && p !== r);

  let st: State = { cwd, vars: new Set(), values: new Map() };
  let frames: Frame[] = [];
  let removed = false;
  const kept = new Set<Word>();

  const open = (block: boolean) => frames.push({ base: copy(st), block, sure: true, or: false, names: new Set(), all: new Set(), moved: false, from: st.cwd });
  const setName = (name: string, values: string[] | undefined) => {
    // zsh reads a leading `=ls` as the command's path.
    if (SHELL_VARS.test(name) || values?.some((v) => v.startsWith('='))) throw new Unsure();
    st.vars.add(name);
    // An empty value would let `${D:-x}` be x.
    if (values?.length && !values.includes('')) st.values.set(name, values);
    else st.values.delete(name);
    for (const f of frames) f.names.add(name), f.all.add(name);
  };
  const move = (to: string | null) => {
    st.cwd = to;
    for (const f of frames) f.moved = true;
  };
  /** After steps that may not have run: a name they set keeps its old values too, or is unknown when it had none. */
  const settle = (f: Frame) => {
    for (const n of f.names) {
      const was = f.base.values.get(n);
      const now = st.values.get(n);
      if (was && now) st.values.set(n, [...new Set([...was, ...now])]);
      else st.values.delete(n);
    }
    if (f.moved && st.cwd !== f.base.cwd) st.cwd = null;
  };
  const closeChain = (background = false) => {
    const f = frames.at(-1);
    if (!f || f.block) return;
    settle(f);
    if (background) {
      for (const n of f.all) st.values.delete(n);
      st.cwd = f.from;
    }
    frames.pop();
  };
  const closeBlock = () => {
    closeChain();
    const f = frames.pop();
    if (!f) throw new Unsure();
    settle(f);
  };

  /** Every path a word names, or Unsure when one of its values can't be told. */
  const paths = (w: Word): string[] => {
    const words = expand(w, st, cfg);
    if (words.length >= MANY || words.some((x) => x.unknown)) throw new Unsure();
    return words.flatMap(({ text }) => {
      // A variable's spaces split it into several words, and its empty value drops it; `~-` is the folder before this one.
      if (!text || /^=|(^|[=:])~/.test(text) || split(w, text)) throw new Unsure();
      const spelled = braces(text);
      const parts = spelled.flatMap((x) => x.split('/'));
      if (spelled.length >= 32 || parts.some((x) => x === '..' || x.includes('{') || /^\.\.?[*?[]/.test(x))) throw new Unsure();
      // A glob in a folder's name, or with a slash after it, may go through a link; one a cut variable holds may have been cut wrong.
      if (/[*?[]/.test(text) && (w.tmpl?.includes('\0__cut') || spelled.some((x) => /[*?[].*\//.test(x)))) throw new Unsure();
      const found = pathsOf({ text, unknown: false }, st, cfg);
      if (!found.length) throw new Unsure();
      return found;
    });
  };
  let loop: { name: string; values: string[] | undefined } | null = null;
  const lastDone = toks.findLastIndex((t) => t.kind === 'word' && t.word.text === 'done');
  /** At a loop's start: what a later part of its body changes, the next round starts with. */
  const nextRound = (from: number) => {
    for (const t of toks.slice(from, lastDone + 1)) {
      if (t.kind !== 'word') continue;
      const name = /^([A-Za-z_]\w*)=/.exec(t.word.text)?.[1];
      if (name) setName(name, undefined);
      // `read D`, `for D in …`
      else if (st.values.has(t.word.text)) setName(t.word.text, undefined);
      if (/^(cd|pushd|popd)$/.test(t.word.text)) move(null);
    }
  };

  /** One command. Whether it is sure to have worked, so what it set holds for what follows a `&&`. */
  const run = (seg: Segment, from: number, op: string): boolean => {
    let words = seg.words;
    let sure = true;
    // zsh takes a loop's body with no `do`.
    if (loop && words[0]?.text !== 'do') throw new Unsure();
    for (; words[0] && !words[0].unknown && KEYWORDS.has(words[0].text); words = words.slice(1)) {
      const k = words[0].text;
      if (k === 'elif') throw new Unsure();
      if (k === '!') sure = false;
      if (['fi', 'done', '}', 'else'].includes(k)) closeBlock();
      if (['while', 'until'].includes(k)) nextRound(from);
      if (['then', 'do', 'else', '{'].includes(k)) {
        open(true);
        if (k === 'do') nextRound(from);
        if (k === 'do' && loop) setName(loop.name, loop.values), (loop = null);
      }
    }
    // A chain's first step belongs to it: what follows `a && b` depends on a.
    if ((op === '&&' || op === '||') && (!frames.length || frames.at(-1)!.block)) open(false);
    if (!words.length) return false;
    // `D+=x`, `D[0]=x`, `{D}>file`, and zsh's `if x { … }`.
    if (words.some((w) => /^([A-Za-z_]\w*(\+|\[.*\]\+?)=|\{\w*\}?$|\}$)/.test(w.text))) throw new Unsure();

    if (words.every((w) => /^[A-Za-z_]\w*=/.test(w.text))) {
      for (const w of words) setName(...assignment(w, st, cfg));
      return sure && !words.some((w) => w.tmpl?.includes('\0\0'));
    }
    if (words[0].text === 'for') {
      const name = words[1]?.text ?? '';
      if (!/^[A-Za-z_]\w*$/.test(name) || (words.length > 2 && words[2].text !== 'in')) throw new Unsure();
      const values = words[2]?.text === 'in' ? words.slice(3).flatMap((w) => expand(w, st, cfg)) : [{ text: '', unknown: true }];
      // A glob gives file names, which may hold a space.
      loop = { name, values: values.length >= MANY || values.some((w) => w.unknown || /[*?[]/.test(w.text)) ? undefined : values.flatMap((w) => braces(w.text)) };
      return false;
    }

    const { name: said, args } = commandOf({ words, redirects: [] });
    const cmd = words[words.length - args.length - 1];
    const before = words.slice(0, words.length - args.length - 1).map((w) => basename(w.text));
    if (!cmd || before.some((t) => UNSEEN.test(t)) || (before.includes('env') && before.some((t) => t.startsWith('-')))) throw new Unsure();
    const spelled = expand(cmd, st, cfg);
    if (spelled.length !== 1 || spelled[0].unknown) throw new Unsure();
    const file = spelled[0].text;
    const name = cmd.unknown ? basename(file) : said;
    if (UNSEEN.test(name) || !/^([\w.+[\]-]+|:)$/.test(name)) throw new Unsure();
    // `env cd x` and `/usr/bin/cd x` change nothing here; `IFS= read x` does.
    const plain = !before.length && file === name;
    if (DECLARES.test(name) && plain) {
      for (const w of args) {
        if (/^[A-Za-z_]\w*=/.test(w.text)) setName(...assignment(w, st, cfg));
        else if (!/^(-x|[A-Za-z_]\w*)$/.test(w.text)) throw new Unsure();
      }
      return sure && !args.some((w) => w.tmpl?.includes('\0\0'));
    }
    if (/^(read|mapfile|readarray)$/.test(name) && file === name && before.every((t) => /^\w+=/.test(t))) {
      for (const w of args) {
        if (/^[A-Za-z_]\w*$/.test(w.text)) setName(w.text, undefined);
        else if (!/^-[rst]+$/.test(w.text)) throw new Unsure();
      }
      return false;
    }
    // `[[ D=1 -eq 1 ]]` sets D.
    if (name === '[[' && args.some((w) => /^-(eq|ne|lt|le|gt|ge)$/.test(w.text)) && args.some((w) => /=|\+\+|--/.test(w.text))) throw new Unsure();
    if (name === 'printf' || name === 'wait' ? args.some((w) => w.unknown || w.text.startsWith('-')) : name === 'set' ? !args.every((w) => /^([-+][euvxo]+|pipefail)$/.test(w.text)) : BUILTINS.has(name) && !HARMLESS.test(name) && !(plain && /^(cd|pushd|popd)$/.test(name))) throw new Unsure();
    if (/^(cd|pushd|popd)$/.test(name)) {
      const to = args.filter((w) => !/^-./.test(w.text));
      if (to.some((w) => w.text.startsWith('+'))) throw new Unsure();
      const word = to.length === 1 && name !== 'popd' && to[0].text !== '-' ? expand(to[0], st, cfg) : [];
      const known = word.length === 1 && !word[0].unknown && word[0].text && !split(to[0], word[0].text) ? pathsOf(word[0], st, cfg)[0] : undefined;
      if (known && /[*?[{~]/.test(known)) throw new Unsure();
      const stays = !!known && !removed && !!statSync(known, { throwIfNoEntry: false })?.isDirectory() && sure;
      // On its own, a cd that may fail leaves the shell where it was.
      move(known && (stays || frames.at(-1)?.block === false) ? known : null);
      return stays;
    }
    // An rm in its string isn't seen.
    if (SHELLS.has(name) && args.some((w) => w.unknown || /^-[a-z]*c/.test(w.text))) throw new Unsure();
    if (name === 'mv') removed = true;
    if (name !== 'rm') return false;
    removed = true;
    // After `--`, a word with a dash is a path.
    if (args.some((w, k) => w.text.startsWith('-') && args.slice(0, k).some((x) => x.text === '--'))) throw new Unsure();
    for (const w of args) {
      if (!w.unknown && w.text.startsWith('-')) continue;
      if (!paths(w).every(inside)) throw new Unsure();
      kept.add(w);
    }
    return false;
  };

  // Open parens: what ( … ) and $( … ) go back to after them.
  const stack: { st: State; frames: Frame[]; seg: Segment; redir: string | null; prev: string; start: number; sub: boolean }[] = [];
  let seg: Segment = { words: [], redirects: [] };
  let redir: string | null = null;
  let prev = '';
  let start = 0;
  for (const [at, tok] of [...toks, { kind: 'op' as const, text: ';' }].entries()) {
    if (tok.kind === 'redir') redir = tok.op;
    else if (tok.kind === 'word') {
      if (!seg.words.length && !seg.redirects.length) start = at;
      if (redir) seg.redirects.push({ op: redir, target: tok.word });
      else seg.words.push(tok.word);
      redir = null;
    } else if (tok.text === '$(' || tok.text === '(') {
      if (tok.text === '(') {
        // <( … ), (( … )) and a function's parens aren't followed; `D=( … )` is a list.
        if (redir || (prev === '(' && !seg.words.length)) throw new Unsure();
        const last = seg.words.at(-1)?.text ?? '';
        if (/^[A-Za-z_]\w*=$/.test(last)) {
          setName(last.slice(0, -1), undefined);
          seg = { words: [], redirects: [] };
        } else if (seg.words.some((w) => !KEYWORDS.has(w.text))) throw new Unsure();
        else {
          run(seg, start, '');
          seg = { words: [], redirects: [] };
        }
      }
      stack.push({ st: copy(st), frames, seg, redir, prev, start, sub: tok.text === '$(' });
      frames = [];
      seg = { words: [], redirects: [] };
      redir = null;
      prev = tok.text;
    } else {
      if (tok.text === ';;') throw new Unsure();
      // `a &&` goes on to the next line.
      if (tok.text === '\n' && !seg.words.length && !seg.redirects.length && /^(&&|\|\||\|&?)$/.test(prev)) continue;
      const piped = /^\|&?$/.test(prev) || /^\|&?$/.test(tok.text) || tok.text === '&';
      const top = frames.length;
      const was = copy(st);
      const sure = run(seg, start, tok.text) && !piped;
      // A pipe's parts, and a command put in the background, run in shells of their own: what they set stays there.
      if (piped && frames.length === top) {
        // zsh runs a pipe's last part in this shell.
        if (/^\|/.test(prev) && (st.cwd !== was.cwd || [...was.values].some(([n, v]) => st.values.get(n) !== v))) throw new Unsure();
        st = was;
      }
      const f = frames.at(-1);
      if (f && !f.block && (seg.words.length || prev === ')')) {
        if (f.sure && sure) (f.base = copy(st)), (f.names = new Set()), (f.moved = false);
        else f.sure = false;
        if (tok.text === '||') f.or = true;
        if (f.or) settle(f);
      }
      if (!/^(&&|\|\||\|&?)$/.test(tok.text)) closeChain(tok.text === '&');
      seg = { words: [], redirects: [] };
      redir = null;
      prev = tok.text;
      if (tok.text === ')') {
        const back = stack.pop();
        if (!back) throw new Unsure();
        ({ st, frames, seg, redir, start } = back);
        prev = back.sub ? back.prev : ')';
      }
    }
  }
  if (stack.length || frames.length) throw new Unsure();
  return kept;
}

/** The hook's answer to one raw call: the same call with its `rm` guarded, or nothing. */
export function scratchResult(stdin: string, cfg: TripwireConfig): HookResult {
  const { tool_input: input, cwd } = JSON.parse(stdin) as { tool_input?: { command?: unknown }; cwd?: unknown };
  const command = typeof input?.command === 'string' ? guardedRm(input.command, typeof cwd === 'string' && isAbsolute(cwd) ? cwd : null, cfg) : null;
  return command ? { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...input, command } } }) } : {};
}
/** For src/hook-run.ts, whose type import also has the turn's pinned copies carry this file. */
export type ScratchCheck = typeof scratchResult;
