// Citadel's tripwire for Gemini turns (#2583, ADR 0049): the PreToolUse hook every Gemini turn's ~/.gemini/config/hooks.json
// runs (src/gemini-turn.ts writes it), as `node /etc/gemini/citadel-hook.mjs <the turn's tripwire file>`. That file is
// { script: <the turn's pinned src/tripwire.ts>, config: <its TripwireConfig>, mcp: [server names], rules: [approval rules],
// mode?, web? }. Mode "contraption" is an app's turn (#2588): only its own MCP servers, and search_web when `web`, as Codex's.
//
// agy (1.5.21, probed 2026-12-01) blocks a call on {"decision":"deny"}, and on a hook that crashes, exits non-zero,
// prints garbage, times out or is missing, but runs it on a hook that exits 0 and prints nothing. So this one always
// prints a decision, and anything but a clean pass is a deny. Only the tools below are allowed; agy's others (its own
// ask_question, subagents, swarm, schedule, workflows, the browser, image generation) are off. The tripwire's ask tier
// and the scheme's approval rules need a person's card, which these turns can't show, so both are plain blocks.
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
/** The programs a review's run_command may run: each reads only, once readOnlyReason has taken away its writing options. */
const READERS = new Set(['cat', 'head', 'tail', 'wc', 'ls', 'nl', 'cut', 'tr', 'diff', 'stat', 'pwd', 'echo', 'printf', 'true', 'basename', 'dirname', 'realpath', 'readlink', 'jq', 'grep', 'egrep', 'fgrep', 'rg', 'cd', 'column', 'comm', 'sort', 'uniq', 'tree', 'find', 'sed', 'git']);
const GIT_READS = new Set(['diff', 'log', 'show', 'status', 'rev-parse', 'merge-base', 'blame', 'ls-files', 'ls-tree', 'cat-file', 'grep', 'shortlog', 'describe', 'name-rev', 'rev-list', 'branch']);
const FIND_ACTS = new Set(['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls']);
const SED_FLAGS = new Set(['-n', '--quiet', '--silent', '-E', '-r', '--regexp-extended', '-s', '--separate', '-z', '--null-data', '-u', '--unbuffered']);
/** sed's line prints ('1,20p', '$p', '5,+3p;40p'): its only script a review runs, since sed's w and e commands write and run. */
const SED_PRINT = /^\s*(\d+|\$)(\s*,\s*(\d+|\$|\+\d+))?\s*p\s*(;\s*(\d+|\$)(\s*,\s*(\d+|\$|\+\d+))?\s*p\s*)*;?\s*$/;
const REVIEW_HELP = "Citadel's Gemini reviewer is read-only: git diff/log/show/status/blame and the like, rg, grep, cat, head, tail, sed -n 'A,Bp', ls, find, wc, joined by |, && or ;, with no variables, $(…), redirects (but to /dev/null) or background jobs. read_file, list_dir and grep_search work too.";

/** Why one program's words write or run something, or null. */
function programReason(words) {
  const [cmd, ...args] = words;
  const has = (re) => args.some((a) => re.test(a));
  if (!READERS.has(cmd)) return `${cmd} is not one of the reviewer's read-only programs.`;
  if (cmd === 'sort' && has(/^(-o|--output)/)) return 'sort -o writes a file.';
  if (cmd === 'tree' && has(/^-o/)) return 'tree -o writes a file.';
  if (cmd === 'uniq' && args.filter((a) => !a.startsWith('-')).length > 1) return "uniq's second file is its output.";
  if (cmd === 'rg' && has(/^--pre(=|$)/)) return 'rg --pre runs a program on each file.';
  if (cmd === 'find' && args.some((a) => FIND_ACTS.has(a))) return 'find may only list files here: no -exec, -delete or -fprint.';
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
  }
  if (cmd === 'git') {
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) {
      if (args[i] === '-C') i += 2;
      else if (args[i] === '--no-pager' || args[i] === '-P') i++;
      else return `git ${args[i]} is off here.`;
    }
    const sub = args[i];
    const rest = args.slice(i + 1);
    if (!GIT_READS.has(sub)) return `git ${sub ?? ''} is not one of the reviewer's read-only git commands.`.replace('  ', ' ');
    if (rest.some((a) => /^--output(=|$)/.test(a) || a === '--ext-diff')) return '--output and --ext-diff are off here.';
    if (sub === 'grep' && rest.some((a) => /^(-O|--open-files-in-pager)/.test(a))) return 'git grep -O runs a pager.';
    if (sub === 'branch' && rest.some((a) => !a.startsWith('-') || /^(-[dDmMcCfu]|--(delete|move|copy|force|set-upstream|unset-upstream|edit-description))/.test(a))) return 'git branch only lists branches here.';
  }
  return null;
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
      const why = readOnlyReason(lex(command, config.home));
      if (why) deny(`${why} ${REVIEW_HELP}`);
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
