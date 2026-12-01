// Citadel's tripwire for Gemini turns (#2583, ADR 0049): the PreToolUse hook every Gemini turn's ~/.gemini/config/hooks.json
// runs (src/gemini-turn.ts writes it), as `node /etc/gemini/citadel-hook.mjs <the turn's tripwire file>`. That file is
// { script: <the turn's pinned src/tripwire.ts>, config: <its TripwireConfig>, mcp: [server names], rules: [approval rules],
// mode?, web? }. Mode "contraption" is an app's turn (#2588): only its own MCP servers, and search_web when `web`, as Codex's.
//
// agy (1.5.21, probed 2026-12-01) blocks a call on {"decision":"deny"}, and on a hook that crashes, exits non-zero,
// prints garbage, times out or is missing, but runs it on a hook that exits 0 and prints nothing. So this one always
// prints a decision, and anything but a clean pass is a deny. Only the tools below are allowed; agy's others (its own
// ask_question, subagents, swarm, schedule, workflows, the browser, image generation) are off, but for mode "image". The tripwire's ask tier
// and the scheme's approval rules need a person's card, which these turns can't show, so both are plain blocks.
//
// mode "image" (#2590): citadel-gemini-review --image-gen's run: generate_image on its reference images only (image()).
//
// mode "review" in the file (#2589): citadel-gemini-review's read-only run (src/gemini-review.ts). agy has no read-only
// sandbox, so this hook is the whole guard: the file reads above and run_command with read-only programs only
// (readOnlyReason), no writes, no MCP and no web.
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ruleHit } from '../codex/citadel-hook.mjs';

const say = (decision, reason) => {
  process.stdout.write(`${JSON.stringify(reason ? { decision, reason } : { decision })}\n`);
  process.exit(0);
};
class Deny extends Error {}
const deny = (why) => {
  throw new Deny(why);
};

const NO_CARDS = 'Gemini turns cannot show an Approve / Deny card, so it is blocked. If the work needs it, ask the people on the minion with mcp__thread__ask_question, or say what you needed it for and stop.';
const GUARD = 'This guard stops known accidents in Citadel (src/tripwire.ts). If a person really wants this, they can run it themselves.';
/** agy's own config, login and the binary: a turn that changed them could run without this hook. */
const SELF = /(^|[\s/'"=:;&|(`$])(\.gemini|agy|antigravity)(?=$|[\s/'"=:;&|)`])/;
/** agy's tools a turn may use besides the turn's MCP servers. */
const FREE = new Set(['search_web', 'update_steps', 'finish', 'wait', 'wait_5_seconds', 'command_status']);
const READS = new Set(['read_file', 'view_file', 'list_dir', 'find_by_name', 'grep_search']);
const WRITES = new Set(['write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content']);
/** A review's tools besides the reads and run_command. */
const REVIEW_FREE = new Set(['update_steps', 'finish', 'wait', 'wait_5_seconds']);
/**
 * The programs a review's run_command may run, and every option each one takes: `s` short letters alone, `v` short
 * letters with a value, `l` long options alone, `lv` long options with a value, `num` a bare -20 (head, tail). Anything
 * else is denied, so a bundled, shortened or new spelling of a writing option (sort -uo, git grep --open=) has no way
 * through, as it had past a list of bad options. git's reading commands share one list; find and sed are below.
 */
const SPECS = {
  cat: { s: 'nAbEsTv' },
  head: { s: 'qv', v: 'nc', num: true },
  tail: { s: 'qv', v: 'nc', num: true },
  wc: { s: 'lwcmL' },
  ls: { s: 'laAhR1trdFS' },
  pwd: {},
  true: {},
  cd: {},
  echo: { any: true },
  rg: {
    s: 'nNiISswFlcvxHhoUuL',
    v: 'egtTCABmd',
    l: ['line-number', 'no-line-number', 'no-heading', 'heading', 'ignore-case', 'smart-case', 'fixed-strings', 'files-with-matches', 'files-without-match', 'files', 'count', 'word-regexp', 'invert-match', 'hidden', 'no-ignore', 'multiline', 'only-matching', 'with-filename', 'no-filename', 'trim', 'vimgrep', 'follow'],
    lv: ['regexp', 'glob', 'iglob', 'type', 'type-not', 'context', 'after-context', 'before-context', 'max-count', 'max-depth', 'sort', 'max-columns'],
  },
  grep: {
    s: 'niIrRlLwFEcvxhHosP',
    v: 'eCABm',
    l: ['recursive', 'line-number', 'ignore-case', 'files-with-matches', 'files-without-match', 'word-regexp', 'fixed-strings', 'extended-regexp', 'count', 'invert-match', 'no-filename', 'with-filename', 'only-matching', 'no-messages'],
    lv: ['regexp', 'context', 'after-context', 'before-context', 'max-count', 'include', 'exclude', 'exclude-dir'],
  },
  git: {
    s: 'pwsarvltezbuRWimC',
    num: true,
    v: 'nULSG',
    // Some take a value or not (--stat, --abbrev): they're in both lists, so --stat and --stat=200 both pass.
    l: [
      'stat',
      'numstat',
      'shortstat',
      'name-only',
      'name-status',
      'oneline',
      'graph',
      'cached',
      'staged',
      'patch',
      'no-patch',
      'no-color',
      'word-diff',
      'summary',
      'decorate',
      'all',
      'short',
      'porcelain',
      'show-current',
      'list',
      'remotes',
      'abbrev-commit',
      'abbrev',
      'no-abbrev',
      'abbrev-ref',
      'first-parent',
      'no-merges',
      'merges',
      'reverse',
      'follow',
      'full-history',
      'show-toplevel',
      'show-prefix',
      'is-inside-work-tree',
      'verify',
      'ignore-all-space',
      'ignore-space-change',
      'minimal',
      'histogram',
      'patience',
      'no-renames',
      'find-renames',
      'root',
      'raw',
      'date-order',
      'topo-order',
      'left-right',
      'cherry-pick',
      'boundary',
      'others',
      'exclude-standard',
      'modified',
      'deleted',
      'is-ancestor',
      'merged',
      'no-merged',
      'cc',
      'name-rev',
      'branch',
      'count',
      'check',
      'color-words',
      'function-context',
      'no-prefix',
      'always',
      'tags',
      'ignore-space-at-eol',
    ],
    lv: ['format', 'pretty', 'since', 'until', 'after', 'before', 'author', 'committer', 'grep', 'max-count', 'skip', 'diff-filter', 'relative', 'unified', 'stat', 'date', 'abbrev', 'abbrev-ref', 'short', 'contains', 'merged', 'no-merged', 'find-renames', 'color'],
  },
};
/** git branch's listing options only: its other letters (-u, -m, -c, -d, -f) set, rename, copy or delete branches. */
const GIT_BRANCH = { s: 'arlv', l: ['list', 'show-current', 'all', 'remotes', 'verbose', 'no-color'], lv: ['contains', 'merged', 'no-merged', 'format', 'sort'] };
/** git's reading commands (git grep is left out: its -O runs a pager command, and rg does the same job). */
const GIT_READS = new Set(['diff', 'log', 'show', 'status', 'rev-parse', 'merge-base', 'blame', 'ls-files', 'ls-tree', 'cat-file', 'shortlog', 'describe', 'rev-list', 'branch']);
/** find's tests a review may use, with a value and without; its actions (-exec, -delete, -fprint) are not among them. */
const FIND_VALUED = new Set(['-name', '-iname', '-path', '-ipath', '-wholename', '-type', '-maxdepth', '-mindepth', '-newer', '-size', '-mtime', '-mmin', '-regex', '-iregex']);
const FIND_ALONE = new Set(['-print', '-print0', '-not', '!', '-o', '-a', '-or', '-and', '-empty', '-prune', '-L', '-H', '-P']);
const SED_FLAGS = new Set(['-n', '--quiet', '--silent', '-E', '-r', '--regexp-extended', '-s', '--separate', '-z', '--null-data', '-u', '--unbuffered']);
/** sed's line prints ('1,20p', '$p', '5,+3p;40p'): its only script a review runs, since sed's w and e commands write and run. */
const SED_PRINT = /^\s*(\d+|\$)(\s*,\s*(\d+|\$|\+\d+))?\s*p\s*(;\s*(\d+|\$)(\s*,\s*(\d+|\$|\+\d+))?\s*p\s*)*;?\s*$/;
/** Bash's brace expansion, which could make an option (`{-delete,}`) after this hook has read the word. */
const BRACES = /\{[^}]*(,|\.\.)[^}]*\}/;
const REVIEW_HELP =
  "Citadel's Gemini reviewer is read-only: git diff, log, show, status, blame and the like, rg, grep, cat, head, tail, sed -n 'A,Bp', ls, find with tests only, wc, each with its common reading options, joined by |, && or ;, quoted with '…' (or \"…\" holding no $), with no variables, $(…), brace lists, globs outside quotes, redirects (but to /dev/null), new lines or background jobs. read_file, list_dir and grep_search work too.";

/** Why `args` hold an option `spec` doesn't list, or null. A detached value may not start with '-', so it can't hide one. */
function optionsReason(cmd, args, spec) {
  if (spec.any) return null;
  const no = (w) => `${cmd} ${w} is not an option the reviewer allows.`;
  const value = (i) => (args[i] === undefined || /^-(?!\d+$)/.test(args[i]) ? null : i);
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (w === '--') return null;
    if (w === '-' || !w.startsWith('-')) {
      if (cmd === 'cd' && i > 0) return 'cd takes one folder.';
      continue;
    }
    if (spec.num && /^-\d+$/.test(w)) continue;
    if (w.startsWith('--')) {
      const [name, val] = [w.slice(2).split('=')[0], w.includes('=') ? w.slice(w.indexOf('=') + 1) : null];
      if (val === null && spec.l?.includes(name)) continue;
      if (!spec.lv?.includes(name)) return no(w);
      if (val === null && value(++i) === null) return `${cmd} ${w} needs a value that isn't an option.`;
      continue;
    }
    for (let j = 1; j < w.length; j++) {
      if (spec.s?.includes(w[j])) continue;
      if (!spec.v?.includes(w[j])) return no(w);
      if (j === w.length - 1 && value(++i) === null) return `${cmd} ${w} needs a value that isn't an option.`;
      break;
    }
  }
  return null;
}

/** Why one program's words write or run something, or null. */
function programReason(words) {
  const [cmd, ...args] = words;
  const bad = args.find((a) => BRACES.test(a));
  if (bad) return `Brace lists (${bad}) are off here: write each word out.`;
  if (cmd === 'find') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (FIND_VALUED.has(a)) i++;
      else if ((a.startsWith('-') || a === '!') && !FIND_ALONE.has(a)) return `find ${a} is off here: find may only list files.`;
    }
    return null;
  }
  if (cmd === 'sed') {
    let script = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-e' || a === '--expression') {
        if (!SED_PRINT.test(args[++i] ?? '')) return "sed runs only line prints here, like sed -n '1,40p'.";
        script = true;
      } else if (a.startsWith('-')) {
        if (!SED_FLAGS.has(a)) return `sed ${a} is off here (sed -i writes): use sed -n 'A,Bp'.`;
      } else if (!script) {
        if (!SED_PRINT.test(a)) return "sed runs only line prints here, like sed -n '1,40p'.";
        script = true;
      }
    }
    return null;
  }
  if (cmd === 'git') {
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) {
      if (args[i] === '-C' && args[i + 1] && !args[i + 1].startsWith('-')) i += 2;
      else if (args[i] === '--no-pager' || args[i] === '-P') i++;
      else return `git ${args[i]} is off here.`;
    }
    const sub = args[i];
    if (!GIT_READS.has(sub)) return `git ${sub ?? '(no command)'} is not one of the reviewer's read-only git commands.`;
    const rest = args.slice(i + 1);
    if (sub === 'branch' && rest.some((a) => !a.startsWith('-'))) return 'git branch only lists branches here.';
    return optionsReason(`git ${sub}`, rest, sub === 'branch' ? GIT_BRANCH : SPECS.git);
  }
  if (!Object.hasOwn(SPECS, cmd) || cmd === 'git') return `${cmd} is not one of the reviewer's read-only programs.`;
  return optionsReason(cmd, args, SPECS[cmd]);
}

/** Characters a review's command may hold outside quotes: no $, backticks, backslashes, braces, globs, parens, ! or #. */
const PLAIN = /[A-Za-z0-9 \t_\-./:=,@%+^~|;&]/;
/**
 * Why a review's raw command holds shell syntax the tripwire's lex() can't follow (a heredoc body, $'\x2d', a nested
 * brace list, a glob onto ~/.gemini), or null. Checked before lex(): only plain words, '…' and "…" without $ ` \ !,
 * joined by |, &&, || and ;, with > /dev/null (or 2>) the one redirect.
 */
export function rawReason(command) {
  let q = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (q === "'") {
      if (c === "'") q = null;
    } else if (q === '"') {
      if (c === '"') q = null;
      else if ('$`\\!'.includes(c)) return `"${c}" is off inside double quotes here: use single quotes.`;
    } else if (c === "'" || c === '"') q = c;
    else if (c === '&' && command[i + 1] !== '&' && command[i - 1] !== '&') return '"&" (a background job) is off here.';
    // bash expands ~+, ~- and ~N (the folder stack) where lex() sees a plain word: a word-start ~ is the home folder alone.
    else if (c === '~' && (i === 0 || /[\s;|&=:]/.test(command[i - 1])) && !/^~([/\s;|&]|$)/.test(command.slice(i, i + 2))) return '"~" is the home folder alone here (~/ or ~): ~+, ~- and ~user are off.';
    else if (c === '>' || (c === '2' && command[i + 1] === '>')) {
      const m = /^2?>\s*\/dev\/null(?=[\s;|&]|$)/.exec(command.slice(i));
      if (!m || (i > 0 && !/[\s;|&]/.test(command[i - 1]))) return 'Redirects write files: only > /dev/null is allowed here.';
      i += m[0].length - 1;
    } else if (!PLAIN.test(c)) return `"${c === '\n' ? 'a new line' : c}" is off here outside single quotes (no $, backticks, backslashes, braces, globs, parens, redirects or new lines).`;
  }
  return q ? 'An unclosed quote is off here.' : null;
}

/** Why a review's shell command isn't read-only, from the tripwire's lex() tokens, or null. */
export function readOnlyReason(toks) {
  let words = [];
  const end = () => {
    const why = words.length ? programReason(words) : null;
    words = [];
    return why;
  };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.kind === 'op') {
      if (!['|', '&&', '||', ';', '\n'].includes(t.text)) return `${t.text === '$(' ? '$(…) and backticks' : `"${t.text}"`} are off here.`;
      const why = end();
      if (why) return why;
    } else if (t.kind === 'redir') {
      const to = toks[i + 1]?.kind === 'word' ? toks[++i].word : null;
      if (t.op.startsWith('<') && t.op !== '<>') continue;
      if ((t.op === '>' || t.op === '>>') && to?.text === '/dev/null' && !to.unknown) continue;
      return 'Redirects write files: only > /dev/null is allowed here.';
    } else {
      if (t.word.unknown) return 'Variables and $(…) are off here: write the value out.';
      if (!words.length && /^[A-Za-z_]\w*=/.test(t.word.text)) return 'Setting variables is off here.';
      words.push(t.word.text);
    }
  }
  return end();
}

/** Each path-like argument of a file tool (Path, AbsolutePath, SearchDirectory and the like). */
const pathArgs = (args) =>
  Object.entries(args ?? {})
    .filter(([k, v]) => /path|file|dir/i.test(k) && typeof v === 'string' && v)
    .map(([, v]) => v);

/** Check one agy PreToolUse input ({ toolCall: { name, args }, cwd }) against a turn's tripwire file: throws Deny with why, or returns. */
export async function check(input, cfgFile) {
  const { script, config, mcp, rules, mode, web } = cfgFile;
  const tool = String(input?.toolCall?.name ?? '');
  const args = input?.toolCall?.args && typeof input.toolCall.args === 'object' ? input.toolCall.args : {};
  const cwd = typeof input?.cwd === 'string' ? input.cwd : null;
  const { tripwire, commandReason, lex } = await import(script);
  const stop = (v) => {
    if (v?.ask) deny(`${v.reason}\n[tripwire] ${NO_CARDS}`);
    if (v) deny(`${v.reason}\n[tripwire] ${GUARD}`);
  };
  const at = (p) => (isAbsolute(p) ? p : cwd ? resolve(cwd, p) : deny(`${p} is relative but the call has no working directory, so the tripwire cannot check it.`));
  const rule = (name, ti) => {
    const r = ruleHit(rules, name, ti);
    if (r) deny(`This call matches the scheme's approval rule ${r}, which waits for a person. ${NO_CARDS}`);
  };
  const servers = Array.isArray(mcp) ? mcp : [];
  const self = (s) => SELF.test(s) && deny("Gemini's own config, login and binary are off limits in its turns: the tripwire runs from them.");

  if (mode === 'contraption') {
    if (tool === 'search_web' && web === true) return;
    // agy's own turn-flow tools touch nothing.
    if (tool === 'finish' || tool === 'wait' || tool === 'wait_5_seconds') return;
    const own = tool === 'call_mcp_tool' ? String(args.ServerName ?? '') : (servers.filter((s) => tool.startsWith(`mcp_${s}_`)).sort((a, b) => b.length - a.length)[0] ?? '');
    if (own && servers.includes(own)) return;
    deny(`${tool || 'This tool'} is off: this app's turn runs only its own tools${servers.length ? ` (${servers.map((s) => `mcp__${s}`).join(', ')})` : ''}.`);
  }
  if (mode === 'image') return image(tool, args, cfgFile, at);
  const reads = () => {
    const paths = pathArgs(args);
    if (!paths.length) deny(`This ${tool} call names no path, so the tripwire cannot check it.`);
    if (WRITES.has(tool)) rule('Edit', args);
    for (const p of paths) {
      self(at(p));
      stop(tripwire({ tool_name: WRITES.has(tool) ? 'Write' : 'Read', tool_input: { file_path: at(p) }, cwd }, { ...config, ask: false }));
    }
  };

  if (mode === 'review') {
    if (REVIEW_FREE.has(tool)) return;
    if (READS.has(tool)) return reads();
    if (tool !== 'run_command') deny(`${tool || 'This tool'} is off. ${REVIEW_HELP}`);
  } else if (FREE.has(tool)) return;
  if (tool === 'run_command') {
    const command = args.CommandLine;
    if (typeof command !== 'string') deny('This shell call has no command.');
    self(command);
    if (mode === 'review') {
      const toks = rawReason(command) === null ? lex(command, config.home) : null;
      const why = toks ? readOnlyReason(toks) : rawReason(command);
      if (why) deny(`${why} ${REVIEW_HELP}`);
      for (const t of toks) if (t.kind === 'word') self(` ${t.word.text}`);
      if (typeof args.Cwd === 'string') self(` ${args.Cwd}`);
    }
    rule('Bash', { command });
    const dir = typeof args.Cwd === 'string' && args.Cwd ? at(args.Cwd) : cwd;
    return stop(commandReason(command, { cwd: dir, vars: new Set(), values: new Map() }, { ...config, ask: true }));
  }
  if (tool === 'manage_task') {
    // Reading or stopping a background command is fine; typing into one is a command the tripwire never saw.
    if (typeof args.Input === 'string' && args.Input) deny('Typing into a running command is off in Gemini turns: run a new command instead.');
    return;
  }
  if (READS.has(tool) || WRITES.has(tool)) return reads();
  // An MCP call: call_mcp_tool { ServerName, ToolName }, or mcp_<server>_<tool> for an eager server.
  let server = null;
  let name = null;
  if (tool === 'call_mcp_tool') [server, name] = [String(args.ServerName ?? ''), String(args.ToolName ?? '')];
  else {
    server = servers.filter((s) => tool.startsWith(`mcp_${s}_`)).sort((a, b) => b.length - a.length)[0] ?? null;
    if (server) name = tool.slice(`mcp_${server}_`.length);
  }
  if (server !== null && servers.includes(server) && name) return rule(`mcp__${server}__${name}`, args);
  if (server && servers.includes(server)) deny(`This ${server} call names no tool.`);
  if (server !== null || tool.startsWith('mcp_')) deny(`${server || tool} is not one of this turn's MCP servers (${servers.join(', ') || 'none'}).`);
  if (tool === 'ask_question') deny("agy's own ask_question has nobody to answer it here: ask with Citadel's mcp__thread__ask_question (call_mcp_tool, server thread).");
  deny(`${tool || 'This tool'} is off in Citadel's Gemini turns: use run_command, read_file, write_file, edit_file, search_web, update_steps and this turn's MCP tools (call_mcp_tool).`);
}

/**
 * Every string in a call that could name a file, at any depth (agy's argument names were never seen, so no key list can
 * be trusted): every string under a path-like key (Path, ImagePaths, References, Uri), and elsewhere one with a slash or
 * an image extension. The prompt and a bare name (ImageName: "red_cube.png") are not paths.
 */
const pathValues = (v, key = '') =>
  typeof v === 'string' ? (/prompt|name$/i.test(key) || !(/path|file|dir|image|ref|ur[il]/i.test(key) || /[/\\]/.test(v) || /\.(png|jpe?g|webp|gif)$/i.test(v)) ? [] : [v]) : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => pathValues(x, Array.isArray(v) ? key : k)) : [];

/** Every subagent type a call names (TypeName, type_name), at any depth. */
const typeNames = (v) => (v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => (/^type_?name$/i.test(k) ? [x] : typeNames(x))) : []);

/**
 * mode "image" (#2590): citadel-gemini-review --image-gen's run, which only makes one picture. generate_image and the
 * image-generator subagent that calls it, the file `refs` (the run's reference images, checked by the driver) as its
 * only inputs, and reads of image files inside `brain` (agy's conversation folders, where generate_image saves) so it
 * can look at what it made; never their transcripts or notes. Nothing else: no shell, writes, MCP or web.
 */
function image(tool, args, cfgFile, at) {
  if (tool === 'finish' || tool === 'wait' || tool === 'wait_5_seconds' || tool === 'update_steps') return;
  if (tool === 'invoke_subagent') {
    const types = typeNames(args);
    if (!types.length || types.some((t) => t !== 'image-generator')) deny('Only the image-generator subagent runs here.');
    return;
  }
  const refs = new Set((Array.isArray(cfgFile.refs) ? cfgFile.refs : []).map((r) => resolve(String(r))));
  const brains = (Array.isArray(cfgFile.brain) ? cfgFile.brain : []).map((b) => resolve(String(b)));
  const inBrain = (p) => brains.some((b) => p.startsWith(`${b}/`)) && !p.split('/').includes('..') && /\.(png|jpe?g|webp)$/i.test(p);
  if (tool === 'generate_image') {
    for (const v of pathValues(args)) {
      const p = resolve(at(v.replace(/^file:\/\//, '')));
      if (!refs.has(p) && !inBrain(p)) deny(`generate_image may read only the reference images this run was given, not ${v}.`);
    }
    return;
  }
  if (READS.has(tool)) {
    const paths = pathArgs(args);
    if (!paths.length) deny(`This ${tool} call names no path, so the tripwire cannot check it.`);
    for (const v of paths) {
      const p = resolve(at(v.replace(/^file:\/\//, '')));
      if (!refs.has(p) && !inBrain(p)) deny(`${tool} is off here except for the images this run made or was given.`);
    }
    return;
  }
  deny(`${tool || 'This tool'} is off: this run only makes one image with generate_image.`);
}

// Run as the hook; imported (by its tests), it only exports check.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    const file = process.argv[2];
    if (!file) deny('Gemini runs in a Citadel container only through a Citadel turn, which brings the tripwire file (the hook got none).');
    await check(input, JSON.parse(readFileSync(file, 'utf8')));
    say('allow');
  } catch (err) {
    say('deny', err instanceof Deny ? `[tripwire] ${err.message}` : `[tripwire] The hook failed, so the call is blocked: ${err?.message ?? err}`);
  }
}
