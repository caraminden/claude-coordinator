// citadel-cloud (#2200, docs/adr/0042-cloud-helpers.md): one step of a home minion's turn run in a Claude Code cloud session,
// the way it runs a Grunt or citadel-heavy. The minion keeps its chat, cards, tools and shared folder; the session runs on
// the turn's own Claude login (sender pays) and draws on that person's plan. On every turn's PATH (src/turn-launch.ts pins
// this file with cloud-turn.mjs and cloud-run-vm.mjs beside it), so it imports nothing that reaches the database.
//
//   citadel-cloud run [--minutes 30] [--files a,b] [--out <dir>] [--windows] -- <command>
//       A command job: <command> (bash) runs where Cara's four priorities put it (pickPlace below): a PC lending this
//       scheme CI with room, GitHub's free runners on a public repo, a cloud session on your branch's last commit, or
//       perigee's own heavy-job slot. Wherever it runs its output streams here; in the cloud its runner pushes a progress
//       line every 2 minutes and the output's end, its exit code and the --files named come back. A cloud session that
//       can't start or goes quiet falls back to perigee's slot by itself.
//   citadel-cloud brief <file> [--minutes 30] [--model sonnet|opus] [--out <dir>]
//       A brief job (research, a review): the session reads <file> and works on its own up to --minutes, then pushes its
//       reply and files. Nobody can answer a question there: one it asks comes back as text.
//   citadel-cloud check <out>     exit 0 once a step running on its own needs collecting (for `citadel-wait cmd`)
//   citadel-cloud collect <out>   bring it home: its reply, exit code and files, or a run here if it didn't deliver;
//       76 again while it still runs, and a second collect only repeats the first's exit code
//
//   --windows lets a repo's .sh script or a bare bash command go to a scheme CI that runs on Windows (Peek's), which it
//   otherwise skips for a Linux place: there it ran nothing (Peek #1036, 2026-11-29).
//
// Exit codes: the command's own wherever it ran (124 past its --minutes; 1 for an exit 0 that looks like it ran nothing,
// ranNothing below), 75 citadel-heavy handed it to the server,
// 76 a cloud step over HAND_MINUTES runs on on its own (wait on check, then collect: it prints both), 69 a brief the cloud
// couldn't take (run it as a Grunt), 2 a usage error, 143 stopped. Run it as a background command and
// wait with `citadel-wait pid`; not under citadel-job, which leaves out your Claude login (no cloud there).
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { NO_TESTS, testCount } from './cloud-run-vm.mjs';
import { readResult, RESULT } from './cloud-turn.mjs';
import { type Facts, pickPlace, type Place, type StepAsk, type StepRan } from './cloud-pick.ts';
import { jsonLines } from './json-lines.ts';

/** Exit code for "run it at home" (EX_UNAVAILABLE), as citadel-heavy's 75 is "the server has it". */
export const AT_HOME = 69;
/** A session's progress line is due every 2 minutes; none for this long means it isn't running the job. */
export const QUIET_MS = 8 * 60_000;
/** A background command with a timeout runs up to 2 hours in a session (CLOUD.stepMinutes, src/cloud-pool.ts). */
export const MAX_MINUTES = 110;
/**
 * A cloud command step longer than this runs on its own once it has started (Cara's "Both, by length"): the helper exits
 * ON_ITS_OWN, the minion hands the server a wait on `citadel-cloud check` and ends its turn, and `citadel-cloud collect`
 * brings it home when it wakes. Only a wait the turn typed itself is handed over (citadel-job's waitsAlone), so the
 * helper can't do that last step for it. shortcut: a brief always waits in the turn (up to MAX_MINUTES); hand briefs over
 * too if people ask.
 */
export const HAND_MINUTES = 20;
/** Exit code for "it runs on in the cloud: wait on check, then collect". */
export const ON_ITS_OWN = 76;
/** CLOUD's start and poll (src/cloud-pool.ts), which this can't import: it reaches the database. */
const START_MS = 180_000;
const POLL_MS = 20_000;
const SKIP = '[skip ci]';

export interface Job {
  kind: 'run' | 'brief';
  cmd: string;
  brief: string;
  minutes: number;
  files: string[];
  out: string;
  model: string;
  /** --windows: a bash script may go to a scheme's Windows CI anyway. */
  windows?: boolean;
}

/** What the helper reaches outside itself: swapped out by test/cloud-helper.test.ts. */
export const io = {
  claude: 'claude',
  cwd: () => process.cwd(),
  helpersOff: () => helpersOff(),
  log: (line: string) => console.log(line),
  pollMs: POLL_MS,
  quietMs: QUIET_MS,
  everyMs: 60_000,
  place: () => readPlace(),
  /** Plot 13 S6: the server's pick, or null while its scheduler doesn't place cloud steps (switched off, or an older server). */
  ask: (a: StepAsk) => askServer(a),
  /** A step's news for its books row; true when the server took it. */
  step: (key: string, news: { state: 'started' } | { state: 'ended'; code: number; ran?: StepRan }) => stepNews(key, news),
  isPublic: (cwd: string) => isPublic(cwd),
  node: (cwd: string) => nodeHere(cwd),
  heavy: 'citadel-heavy',
  line: (text: string, detail: string, event: number | null) => postLine(text, detail, event),
  lineMs: 120_000,
  /** Whether a turn is here to hand a long wait to the server (citadel-wait's own test). */
  /** How long a command waits in the turn before it's handed to run on its own: a short one never is (Cara's "Both, by length"). */
  handMs: HAND_MINUTES * 60_000,
  /** A minute, for --minutes at home (turned down by tests). */
  minuteMs: 60_000,
  /** Starts --minutes' clock at home; the call it returns clears it. A test starts it once the command is running. */
  limit: (ms: number, end: () => void): (() => void) => {
    const t = setTimeout(end, ms);
    return () => clearTimeout(t);
  },
  canHand: () => !!process.env.CLAUDE_PID && !!process.env.COORDINATOR_TOKEN,
  heavyDir: () => process.env.CITADEL_HEAVY_DIR || join(homedir(), '.local/share/claude-coordinator/projects/.heavy'),
};

/** The usage line for a bad call. */
const USAGE = 'usage: citadel-cloud run [--minutes N] [--files a,b] [--out <dir>] [--windows] -- <command> | citadel-cloud brief <file> [--minutes N] [--model sonnet|opus] [--out <dir>] | citadel-cloud check|collect <out>';

/**
 * The command after `--` as one bash line (#2706; Peek #1252, #1256): one word is a shell line already (`-- 'npm test && x'`);
 * several are an argv, quoted for bash, so `-- sh -c 'cd a && b'` runs as written. Joined with plain spaces, `sh -c` ran
 * only `cd` and the rest ran outside it, in the wrong folder, where a test glob matched nothing and "passed".
 */
export const shellLine = (argv: string[]) => (argv.length === 1 ? argv[0] : argv.map((a) => (/^[\w./:=+,@%-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' '));

/** The job a command line asks for, or a usage error. */
export function parse(args: string[], now = Date.now()): Job | string {
  const [kind, ...rest] = args;
  if (kind !== 'run' && kind !== 'brief') return USAGE;
  const dash = rest.indexOf('--');
  const opts = kind === 'run' ? (dash < 0 ? rest : rest.slice(0, dash)) : rest.slice(1);
  const val = (name: string) => {
    const i = opts.indexOf(`--${name}`);
    return i < 0 ? null : (opts[i + 1] ?? '');
  };
  const minutes = Number(val('minutes') ?? 30);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_MINUTES) return `--minutes: a whole number from 1 to ${MAX_MINUTES} (a session's command stops at 2 hours)`;
  const model = val('model') ?? 'sonnet';
  if (!['sonnet', 'opus', 'haiku'].includes(model)) return '--model: sonnet, opus or haiku';
  const files = (val('files') ?? '').split(',').filter(Boolean);
  if (files.length > 19) return '--files: at most 19 (with the output, 20 come home)';
  const out = val('out') ?? join(process.env.TMPDIR || tmpdir(), `citadel-cloud-${now.toString(36)}`);
  if (kind === 'run') {
    const cmd = dash < 0 ? '' : shellLine(rest.slice(dash + 1));
    return cmd.trim() ? { kind, cmd, brief: '', minutes, files, out, model: 'sonnet', ...(opts.includes('--windows') ? { windows: true } : {}) } : `run: the command goes after --\n${USAGE}`;
  }
  const file = rest[0];
  if (!file || file.startsWith('--')) return `brief: name the file the session reads\n${USAGE}`;
  let brief: string;
  try {
    brief = readFileSync(file, 'utf8');
  } catch (err) {
    return `brief: ${(err as Error).message}`;
  }
  return { kind, cmd: '', brief, minutes, files, out, model };
}

/**
 * Why Citadel's cloud helpers switch keeps this step home ('cloud-helpers', src/cloud-flakes.ts; Cara, 2026-11-27, "Ship dark,
 * switch off"), or null when it's on. tools/cloud-flake.ts reads the same route; this copy imports nothing from there, which
 * reaches the database. Outside a turn, or when it can't be read, it counts as off.
 */
export async function helpersOff(read?: () => Promise<unknown>): Promise<string | null> {
  const base = process.env.COORDINATOR_API;
  const ticket = process.env.COORDINATOR_TICKET;
  if (!base || !ticket) return "outside a minion's turn there's no cloud helpers switch to read";
  try {
    const got = read
      ? await read()
      : await fetch(`${base}/api/tickets/${ticket}/cloud-helpers/switch`, { headers: { Authorization: `Bearer ${process.env.COORDINATOR_TOKEN ?? ''}` } }).then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.json();
        });
    return (got as { on?: unknown }).on === true ? null : "Citadel's cloud helpers are off (an admin switch, off by default)";
  } catch (err) {
    return `couldn't read the cloud helpers switch: ${(err as Error).message}`;
  }
}

/** Why this turn can't reach a cloud session at all, or null. */
export function noCloud(cwd: string, claude: string): string | null {
  if (process.env.CITADEL_CLOUD === '0') return 'CITADEL_CLOUD=0';
  if (process.env.CITADEL_JOB) return "under citadel-job there's no Claude login to start a session on: run it as a background command in your turn";
  if (spawnSync('sh', ['-c', `command -v "$0"`, claude], { stdio: 'ignore' }).status !== 0) return 'no claude CLI here';
  const url = spawnSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).stdout?.trim() ?? '';
  if (!/github\.com[:/]/.test(url) && process.env.CITADEL_CLOUD_ORIGIN !== url) return `this checkout's origin is ${url || 'missing'}, not GitHub, where a session clones it (a scratch clone of a worktree: run it from the worktree)`;
  return null;
}

/** The runner, sent in the brief so it works in any scheme's repo. */
const runner = () => readFileSync(join(import.meta.dirname, 'cloud-run-vm.mjs'));

/** The Node a step gets here, so it gets the same in the cloud whichever folder it runs in; null in a repo with no package.json, or with no released Node here. */
function nodeHere(cwd: string): string | null {
  if (!spawnSync('git', ['-C', cwd, 'ls-files', ':(top)package.json', ':(top)*/package.json'], { encoding: 'utf8' }).stdout?.trim()) return null;
  const v = spawnSync('node', ['-v'], { cwd, encoding: 'utf8' }).stdout?.trim() ?? '';
  return /^v\d+\.\d+\.\d+$/.test(v) ? v : null;
}

/** What the session is told. A command job: only run the runner until it says DONE. A brief: the work, then the result's shape. */
export function sessionText(job: Job, branch: string, ref: string, beat: string, ticket: number): string {
  if (job.kind === 'brief')
    return [
      `Citadel's cloud helper for minion #${ticket}: your reply goes to the branch ${branch}. Work on your own; nobody can answer a question here, so pick and say what you picked.`,
      `Finish within ${job.minutes} minutes. Start a command that takes minutes in the background with a timeout, wait for it in the same turn, and never end your turn while one still runs.`,
      '',
      '--- The brief ---',
      job.brief.trim(),
      '--- End of the brief ---',
      '',
      `When it's done: write .citadel/result.json as {"job": "${branch}", "reply": "<your answer, markdown>", "files": ["<paths under .citadel/out/>"]} (at most 20 files of 5 MB each in .citadel/out/), commit them and run \`git push origin HEAD:refs/heads/${branch}\`. A hook may also ask you to push your own working branch: do both, but this push is the one Citadel reads. ${SKIP} goes in the commit message.`,
    ].join('\n');
  const vm = { ref, branch, beat, cmd: job.cmd, minutes: job.minutes, files: job.files, node: io.node(io.cwd()) };
  const arg = Buffer.from(JSON.stringify(vm)).toString('base64');
  return [
    `Citadel's cloud helper for minion #${ticket}: run one command job, its result to ${branch}. Do nothing else: don't read or change the repo, don't commit or push anything yourself, and ask nobody anything.`,
    '',
    '1. Write the runner, in one Bash call:',
    `echo ${runner().toString('base64')} | base64 -d > /tmp/citadel-run.mjs`,
    '2. Run this in the foreground with a timeout of 600000 ms (10 minutes):',
    `node /tmp/citadel-run.mjs ${arg}`,
    '3. It prints STILL RUNNING, DONE, STOPPED or FAILED. On STILL RUNNING run exactly the same command again, and again, until it prints one of the others. Never end your turn before that: the job stops with your turn.',
    '4. Then end your turn with its last line. The runner pushes the result itself; if a hook asks you to push your working branch, there is nothing of yours to push: say so and stop.',
  ].join('\n');
}

let stopping: (() => void) | null = null;
/** Stop the running step: the driver ends, and the deleted source branch makes the runner kill its job at its next beat. */
export const stop = () => stopping?.();

/** Run one job to its end; the exit code. */
export async function cloud(job: Job, on: (state: string, detail?: string) => void = () => {}, /** Called when the code returned is the command's own, which may be 69 or 76 too. */ own: () => void = () => {}): Promise<number> {
  const off = await io.helpersOff();
  const cwd = io.cwd();
  const why = off ?? noCloud(cwd, io.claude);
  if (why) return home(why);
  const git = (...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const ticket = Number(process.env.COORDINATOR_TICKET) || 0;
  const t = Date.now().toString(36);
  const branch = `cloud/t${ticket}-${t}`;
  const ref = `cloud/src-t${ticket}-${t}`;
  const beat = `${branch}-beat`;
  if (job.kind === 'run') {
    if (git('status', '--porcelain', '--untracked-files=no')) io.log('citadel-cloud: uncommitted changes stay here: the session runs your last commit');
    try {
      // --no-verify: a repo's pre-push check (Peek's runs its tests, and refuses any commit but HEAD on the VM) is for its own
      // branches; this one only carries the commit to the session, and every one of its pushes skips the check (#3257).
      git('push', '-q', '--no-verify', 'origin', `HEAD:refs/heads/${ref}`);
    } catch (err) {
      const e = err as Error & { stderr?: string };
      // The server's own words (a GitHub rule's are a few lines), not git's frame around them or a hook's whole log.
      const said = (e.stderr ?? '').split('\n').map((l) => l.replace(/^remote:/, '').trim());
      const words = said.filter((l) => l && !/^To |^error: failed to push/.test(l)).slice(-6);
      return home(`couldn't push your commit for the session: ${words.join('\n') || e.message}`);
    }
  }
  mkdirSync(job.out, { recursive: true });
  const file = join(job.out, '.job.json');
  writeFileSync(
    file,
    JSON.stringify({
      claude: io.claude,
      cwd,
      branch,
      session: null,
      sha: null,
      text: sessionText(job, branch, ref, beat, ticket),
      files: job.out,
      model: job.model,
      effort: job.kind === 'run' ? 'low' : null,
      cost: 0.4,
      limitMs: (job.minutes + 15) * 60_000,
      pollMs: io.pollMs,
      startMs: START_MS,
      beat: job.kind === 'run' ? beat : null,
      quietMs: job.kind === 'run' ? io.quietMs : null,
      cards: false,
    }),
  );
  const began = Date.now();
  const mins = () => Math.round((Date.now() - began) / 60_000);
  let code: number | null = null;
  let reply = '';
  let result: { is_error?: boolean; result?: string } | null = null;
  let url = '';
  let stopped = false;
  let handed = false;
  const driver = spawn(process.execPath, [join(import.meta.dirname, 'cloud-turn.mjs'), file], { cwd, stdio: ['pipe', 'pipe', 'inherit'], detached: true });
  driver.stdin.end();
  let last = Date.now();
  const say = (line: string) => {
    last = Date.now();
    io.log(`citadel-cloud: ${line}`);
  };
  const tick = setInterval(() => {
    if (Date.now() - last >= io.everyMs) say(`running, ${mins()} min${url ? `, ${url}` : ''}`);
  }, 1000);
  stopping = () => {
    stopped = true;
    try {
      if (driver.pid) process.kill(-driver.pid, 'SIGTERM');
    } catch {}
  };
  jsonLines<{ type?: string; subtype?: string; session?: string; url?: string; text?: string; code?: number; is_error?: boolean; result?: string; message?: { content?: { text?: string }[] } }>(driver.stdout, (ev) => {
    if (ev.type === 'system' && ev.subtype === 'cloud' && ev.url && !url) {
      say(`session ${(url = ev.url)}, its result on ${branch}`);
      on('started', `Its session: ${url}`);
    } else if (ev.subtype === 'cloud_progress' && ev.text) {
      say(ev.text);
      on(ev.text, `Its session: ${url}`);
      // Running, by its own beat: a long one goes on without this process (and its driver), which the turn can't keep.
      if (job.kind === 'run' && job.minutes > HAND_MINUTES && Date.now() - began >= io.handMs && io.canHand() && !handed) {
        handed = true;
        const hand: Hand = { cwd, branch, ref, beat, url, began, minutes: job.minutes, quietMs: io.quietMs, job, event: null };
        writeFileSync(join(job.out, '.hand.json'), JSON.stringify(hand));
        stopping?.();
      }
    } else if (ev.subtype === 'cloud_result' && Number.isInteger(ev.code)) code = ev.code ?? null;
    else if (ev.type === 'assistant') reply = (ev.message?.content ?? []).map((c) => c.text ?? '').join('\n') || reply;
    else if (ev.type === 'result') result = ev;
  });
  await new Promise((r) => driver.once('exit', r));
  clearInterval(tick);
  stopping = null;
  if (handed) {
    on('runs on its own in the cloud; Citadel watches for its result', `Its session: ${url}`);
    io.log(`citadel-cloud: it runs on in the cloud on its own (${url}). ${waitFor(job.out)}`);
    return ON_ITS_OWN;
  }
  for (const b of [ref, beat, branch]) if (job.kind === 'run' || b === branch) spawnSync('git', ['-C', cwd, 'push', '-q', '--no-verify', 'origin', '--delete', b], { stdio: 'ignore' });
  const cost = `about $${planCost(Date.now() - began).toFixed(2)} of your plan's usage (an estimate)`;
  if (stopped) return (say(`stopped after ${mins()} min; ${url ? 'the cloud job stops at its next beat' : 'no session had started'}`), 143);
  const r = result as { is_error?: boolean; result?: string } | null;
  if (!r || r.is_error) return home(`${(r?.result ?? 'the session ended with no result').slice(0, 1500)}${url ? `\nIts session: ${url}; ${cost}` : ''}`);
  if (job.kind === 'run' && code === null) return home(`the session's result has no exit code, so the command didn't run through Citadel's runner${url ? ` (${url})` : ''}`);
  io.log(reply);
  const end = job.kind === 'run' ? ended(code, mins()) : `✔ done after ${mins()} min`;
  io.log(`citadel-cloud: ${end}, ${cost}. Files: ${job.out}`);
  on(end, `${reply}\n\nIts session: ${url}; ${cost}.`);
  if (job.kind === 'brief') return 0;
  own();
  return code ?? 1;
}

/** A finished step's state on its chat line: plain words for success and its limit (124, as `timeout`), the exit code kept for a failure. */
const ended = (code: number | null | undefined, mins: number) => (code === 0 ? `✔ done after ${mins} min` : code === 124 ? `stopped at its time limit, after ${mins} min` : `✗ failed (exit ${code}) after ${mins} min`);

/** Under this, an exit 0 with no output most likely ran nothing (Peek #1040: a bash script on a Windows PC "passed" in 0.2 s, twice). */
export const EMPTY_MS = 1000;
/** Whether a finished command looks like it ran nothing: exit 0, fast, and no output but citadel-heavy's own lines. */
export const ranNothing = (code: number, out: string, ms: number) => code === 0 && ms < EMPTY_MS && !out.split('\n').some((l) => l.trim() && !l.startsWith('citadel-heavy:'));

/** A citadel-heavy workflow that runs on Windows: a windows runner, or a step in Windows PowerShell or cmd (pwsh runs on Linux too). */
export const windowsCi = (yml: string) => /^\s*runs-on:.*windows/im.test(yml) || /^\s*shell:\s*(powershell|cmd)\s*$/m.test(yml);
/** A repo's .sh script or a bare bash/sh run as a command (first in the line or after ; & | (, past VAR=x), which needs a Linux box with the repo's toolchain. */
export const bashScript = (cmd: string) => /(^|[;&|(])\s*(\w+=\S*\s+)*((ba)?sh(\s|$)|[^\s;&|()]*\.sh(?=$|[\s;&|)]))/.test(cmd);

export { type Facts, pickPlace, type Place, SLOWER } from './cloud-pick.ts';

/** The server's half of the facts: the switch and a PC's room. Unreadable counts as off and no room. */
async function readPlace(): Promise<{ on: boolean; machine: boolean }> {
  const base = process.env.COORDINATOR_API;
  const ticket = process.env.COORDINATOR_TICKET;
  if (!base || !ticket) return { on: false, machine: false };
  try {
    const r = await fetch(`${base}/api/tickets/${ticket}/cloud-helpers/place`, { headers: { Authorization: `Bearer ${process.env.COORDINATOR_TOKEN ?? ''}` } });
    const got = (r.ok ? await r.json() : {}) as { on?: unknown; machine?: unknown };
    return { on: got.on === true, machine: got.machine === true };
  } catch {
    return { on: false, machine: false };
  }
}

/** The server's answer to a step's ask (Plot 13 S6, routes/cloud-helpers.ts): null on its 409 (switched off) or any failure, and the step picks here as before. */
async function askServer(a: StepAsk): Promise<{ place: Place; why: string; wait: string | null; key: string } | null> {
  const base = process.env.COORDINATOR_API;
  const ticket = process.env.COORDINATOR_TICKET;
  if (!base || !ticket) return null;
  try {
    const r = await fetch(`${base}/api/tickets/${ticket}/cloud-helpers/ask`, { method: 'POST', headers: { Authorization: `Bearer ${process.env.COORDINATOR_TOKEN ?? ''}`, 'Content-Type': 'application/json' }, body: JSON.stringify(a) });
    if (!r.ok) return null;
    const got = (await r.json()) as { place?: unknown; why?: unknown; wait?: unknown; key?: unknown };
    if (!['machine', 'github', 'cloud', 'home'].includes(got.place as string) || typeof got.why !== 'string' || typeof got.key !== 'string') return null;
    return { place: got.place as Place, why: got.why, wait: typeof got.wait === 'string' ? got.wait : null, key: got.key };
  } catch {
    return null;
  }
}

/** POST a step's news; a failed post is a missing line in the books, never a failed step. True when the server took it. */
async function stepNews(key: string, news: object): Promise<boolean> {
  const base = process.env.COORDINATOR_API;
  const ticket = process.env.COORDINATOR_TICKET;
  if (!base || !ticket) return false;
  try {
    const r = await fetch(`${base}/api/tickets/${ticket}/cloud-helpers/step?key=${encodeURIComponent(key)}`, { method: 'POST', headers: { Authorization: `Bearer ${process.env.COORDINATOR_TOKEN ?? ''}`, 'Content-Type': 'application/json' }, body: JSON.stringify(news), signal: AbortSignal.timeout(15_000) });
    return r.ok;
  } catch {
    return false;
  }
}

/** A cloud session's plan usage, estimated from its minutes (#2200's estimate), in dollars. */
export const planCost = (ms: number) => Math.round(Math.max(0.4, (ms / 60_000) * 0.025) * 100) / 100;

/** Whether origin is a public GitHub repo (GitHub's runners are free there); a failed look counts as private. */
function isPublic(cwd: string): boolean {
  const url = spawnSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).stdout?.trim() ?? '';
  const slug = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url)?.[1];
  if (!slug) return false;
  return spawnSync('gh', ['api', `repos/${slug}`, '--jq', '.private'], { encoding: 'utf8', timeout: 20_000 }).stdout?.trim() === 'false';
}

/** The command as citadel-heavy's history names it (CITADEL_HEAVY_WHAT, cut the same way). */
const whatOf = (cmd: string) => {
  const w = cmd.replace(/[\t\n]/g, ' ');
  return w.length <= 100 ? w : `${w.slice(0, 97)}...`;
};
/** This scheme's part of CITADEL_HEAVY_WHO ("Citadel #12 (title)" → "Citadel"), as citadel-heavy matches past runs. */
const scheme = (who: string) => who.split(/ #| \(/)[0];
const median = (xs: number[]) => (xs.length ? xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)] : null);

/** The cloud's runs of `cmd` over perigee's, the newest 5 of each; null when either has none. */
export function slower(cmd: string, dir = io.heavyDir()): number | null {
  const what = whatOf(cmd);
  const who = scheme(process.env.CITADEL_HEAVY_WHO ?? '');
  const runs = (file: string, keep: (reason: string) => boolean) => {
    if (!existsSync(join(dir, file))) return null;
    const secs = readFileSync(join(dir, file), 'utf8')
      .split('\n')
      .map((l) => l.split('\t'))
      .filter((f) => f.length >= 7 && f[2] === what && scheme(f[1]) === who && keep(f[3]) && /^[01]$/.test(f[6]))
      .map((f) => Number(f[5]))
      .filter((n) => n > 0);
    return median(secs.slice(-5));
  };
  const home = runs('history', (r) => !r.startsWith('ci:'));
  const cloud = runs('cloud-history', () => true);
  return home && cloud ? cloud / home : null;
}

/** A cloud run's line for `slower`, in citadel-heavy's history shape; `book`: its books row's key, when the server booked it as it asked (the books then skip the line). */
function remember(cmd: string, seconds: number, code: number, book: string | null = null): void {
  try {
    mkdirSync(io.heavyDir(), { recursive: true });
    const who = (process.env.CITADEL_HEAVY_WHO ?? '').replace(/[\t\n]/g, ' ');
    appendFileSync(join(io.heavyDir(), 'cloud-history'), `${new Date().toISOString()}\t${who}\t${whatOf(cmd)}\tcloud\t0\t${seconds}\t${code}\t${book ? `k:${book}` : '-'}\n`);
  } catch {}
}

/** A command through citadel-heavy: a PC's CI, GitHub's runners or perigee's slot. Its exit code (75: the server has it). */
async function heavy(place: Exclude<Place, 'cloud'>, job: Job, on: (state: string, detail?: string) => void): Promise<number> {
  const args = place === 'home' ? ['--here', 'bash', '-c', job.cmd] : ['bash', '-c', job.cmd];
  // --windows goes along (#2643): citadel-heavy keeps a job off a Windows-only workflow unless it was asked for.
  // Away from home citadel-heavy doesn't judge it again (#2667): an unseen command counts as light there and would run here
  // at once, while this step already picked the place from its past runs and records it as run there.
  const env = { ...process.env, CITADEL_HEAVY_WHAT: whatOf(job.cmd), ...(place === 'home' ? {} : { CITADEL_HEAVY_JUDGE: '0' }), ...(place === 'github' ? { CITADEL_HEAVY_GITHUB: '1' } : {}), ...(job.windows ? { CITADEL_HEAVY_WINDOWS: '1' } : {}) };
  // Its own process group, so a stop or the limit ends the command too, not only citadel-heavy: an orphan would hold
  // the pipe open and the step past its limit.
  const child = spawn(io.heavy, args, { cwd: io.cwd(), stdio: ['inherit', 'pipe', 'pipe'], env, detached: true });
  const kill = () => {
    try {
      process.kill(-(child.pid ?? 0), 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
  };
  // The output still streams to the turn; its end is kept for the chat line.
  let out = '';
  // Each stream is read whole for test summaries as it comes (the kept end may have lost early ones), on its own so lines
  // from the two never run together.
  const tests = { out: testCount(), err: testCount() };
  const decode = { out: new TextDecoder(), err: new TextDecoder() };
  const keep = (to: NodeJS.WriteStream) => (b: Buffer) => {
    to.write(b);
    out = (out + b.toString()).slice(-16_384);
    const k = to === process.stdout ? 'out' : 'err';
    tests[k].feed(decode[k].decode(b, { stream: true }));
  };
  child.stdout.on('data', keep(process.stdout));
  child.stderr.on('data', keep(process.stderr));
  const tail = (n: number) => out.trimEnd().split('\n').slice(-n).join('\n');
  const began = Date.now();
  const mins = () => Math.round((Date.now() - began) / 60_000);
  const timer = setInterval(() => on(`${mins()} min${tail(1) ? `: ${tail(1).slice(0, 200)}` : ''}`, tail(30)), io.lineMs);
  stopping = kill;
  // --minutes holds here too, as in the cloud: past it the step stops with 124 (timeout's code).
  let late = false;
  const unlimit = io.limit(job.minutes * io.minuteMs, () => ((late = true), kill()));
  const code = await new Promise<number>((r) => {
    child.once('error', () => r(127));
    child.once('close', (c, sig) => r(late ? 124 : (c ?? (sig === 'SIGTERM' ? 143 : 1))));
  });
  clearInterval(timer);
  unlimit();
  stopping = null;
  const ms = Date.now() - began;
  if (ranNothing(code, out, ms)) {
    // Exit 1, not 0: a check read as green having run nothing costs more than a quiet command read once as a failure.
    const next = place === 'home' ? 'check it does what you meant' : 'check it runs on that machine, or run it with citadel-heavy --here';
    const why = `ran nothing? exit 0 in ${(ms / 1000).toFixed(1)} s with no output, so it counts as a failure (exit 1): the command itself exited 0, so read that as a pass only if a quick silent run is right for it; else ${next}`;
    io.log(`citadel-cloud: ⚠ ${why}`);
    on(`⚠ ${why}`, tail(30));
    return 1;
  }
  const said = [tests.out.end(), tests.err.end()];
  if (code === 0 && said.some((t) => t.seen) && !said.some((t) => t.ran)) {
    io.log(NO_TESTS);
    on(NO_TESTS.replace(/^citadel-cloud: /, ''), tail(30));
    return 1;
  }
  // --files come to --out as they do from the cloud, so the minion reads them in one place wherever it ran.
  if (place === 'home' && job.files.length) {
    mkdirSync(job.out, { recursive: true });
    for (const f of job.files) if (existsSync(join(io.cwd(), f))) copyFileSync(join(io.cwd(), f), join(job.out, basename(f)));
  }
  on(code === 75 ? 'handed to Citadel to finish as a minion job' : code === 124 ? `stopped at its ${job.minutes}-minute limit` : code === 143 ? `stopped after ${mins()} min` : ended(code, mins()), tail(30));
  return code;
}

/** What a step running on its own leaves in its out folder for `check` and `collect`. */
interface Hand {
  cwd: string;
  branch: string;
  ref: string;
  beat: string;
  url: string;
  began: number;
  minutes: number;
  quietMs: number;
  job: Job;
  /** Its chat line, rewritten once more by collect. */
  event: number | null;
  /** Its books row's key, when the server booked it (S6): collect says when it ended. */
  book?: string | null;
}
/** A collected step's exit code, kept so a second check or collect neither waits nor runs it again. */
const COLLECTED = '.collected.json';
/** The most one result file may weigh (cloud-turn's MAX_BYTES). */
const MAX_FILE_BYTES = 5 * 1024 * 1024;
function collected(out: string, code: number): number {
  writeFileSync(join(out, COLLECTED), JSON.stringify({ code }));
  rmSync(join(out, '.hand.json'), { force: true });
  return code;
}

const wasCollected = (out: string): number | null => (existsSync(join(out, '.hand.json')) || !existsSync(join(out, COLLECTED)) ? null : (JSON.parse(readFileSync(join(out, COLLECTED), 'utf8')) as { code: number }).code);

/** How the minion hands the wait on a step running on its own to Citadel. */
const waitFor = (out: string) =>
  `Hand the wait to Citadel and end your turn:\n  citadel-wait cmd 'citadel-cloud check ${out}'\n(in the foreground; exit 75 means Citadel has it: end your turn). When it wakes you, run:\n  citadel-cloud collect ${out}\nas a background command and wait for it: it brings the result home, or runs the step here if the session didn't deliver.`;

const readHand = (out: string): Hand => JSON.parse(readFileSync(join(out, '.hand.json'), 'utf8')) as Hand;

/** Why a step on its own needs collecting now (its result, its silence, its limit), or null while it runs. */
export function due(out: string, now = Date.now()): string | null {
  if (wasCollected(out) !== null) return 'it is already collected';
  const h = readHand(out);
  const git = (...a: string[]) => spawnSync('git', ['-C', h.cwd, ...a], { encoding: 'utf8', timeout: 60_000 });
  if (git('ls-remote', '--exit-code', 'origin', `refs/heads/${h.branch}`).status === 0) return 'its result is pushed';
  if (now - h.began > (h.minutes + 15) * 60_000) return 'it passed its time limit';
  const fetched = git('fetch', '-q', 'origin', `+refs/heads/${h.beat}:refs/citadel-cloud/${h.beat}`);
  const at = fetched.status === 0 ? Number(git('log', '-1', '--format=%ct', `refs/citadel-cloud/${h.beat}`).stdout.trim()) * 1000 : 0;
  // The VM's clock writes the beat's time; a skew of minutes only moves this by as much.
  return at && now - at > h.quietMs ? `no progress for ${Math.round((now - at) / 60_000)} min` : null;
}

/** Bring a step that ran on its own home: its reply, exit code and files, or a run here when it didn't deliver. */
export async function collect(out: string): Promise<number> {
  const before = wasCollected(out);
  if (before !== null) return (io.log(`citadel-cloud: already collected (exit ${before}); its files are in ${out}`), before);
  const h = readHand(out);
  // Woken early (a person's message): the step runs on, so stopping it here would run it twice.
  const ready = due(out);
  if (!ready) {
    io.log(`citadel-cloud: it still runs in the cloud on its own (${h.url}).\n${waitFor(out)}`);
    return ON_ITS_OWN;
  }
  const git = (...a: string[]) => execFileSync('git', ['-C', h.cwd, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  const line = liveLine(h.job, h.event);
  line.at('cloud');
  const local = `refs/citadel-cloud/${h.branch}`;
  let result: { reply: string; files: string[]; code?: number } | null = null;
  /** Files it listed that couldn't come home (over the cap or unreadable): their branch stays on origin. */
  const missing: string[] = [];
  /** The branch is on origin but fetching or reading it failed. */
  let unread = false;
  const read = () => {
    git('fetch', '-q', 'origin', `+refs/heads/${h.branch}:${local}`);
    const got = readResult(git('show', `${local}:${RESULT}`), h.branch);
    for (const f of got.files) {
      try {
        const body = execFileSync('git', ['-C', h.cwd, 'cat-file', 'blob', `${local}:${f}`], { maxBuffer: MAX_FILE_BYTES + 1 });
        if (body.length > MAX_FILE_BYTES) throw new Error('over the cap');
        writeFileSync(join(out, f.split('/').at(-1)!), body);
      } catch {
        missing.push(f);
      }
    }
    return got;
  };
  try {
    result = read();
  } catch {
    result = null;
    // Not pushed at all is a session that never delivered; pushed but unreadable is a blip to try again.
    // ls-remote --exit-code says 2 only for a missing ref; any other failure (a network blip) means we can't tell, so treat it as pushed.
    const pushed = spawnSync('git', ['-C', h.cwd, 'ls-remote', '--exit-code', 'origin', `refs/heads/${h.branch}`], { stdio: 'ignore', timeout: 60_000 }).status !== 2;
    if (pushed) {
      missing.length = 0;
      try {
        result = read();
      } catch {
        unread = true;
      }
    }
  }
  for (const r of [local, `refs/citadel-cloud/${h.beat}`]) spawnSync('git', ['-C', h.cwd, 'update-ref', '-d', r], { stdio: 'ignore' });
  // The source branch going is also the Stop: a job still running there ends at its next beat. The result branch stays when something couldn't be read.
  const keep = unread || missing.length > 0;
  for (const b of keep ? [h.ref, h.beat] : [h.ref, h.beat, h.branch]) spawnSync('git', ['-C', h.cwd, 'push', '-q', '--no-verify', 'origin', '--delete', b], { stdio: 'ignore' });
  if (unread) {
    // Its result exists, so running the step again here would waste it: exit non-zero and let the minion collect again (.hand.json stays).
    const why = `the result is on branch ${h.branch} but couldn't be read (${h.url}); run citadel-cloud collect ${out} again`;
    io.log(`citadel-cloud: ${why}`);
    line.set("the cloud result couldn't be read yet; collect again", why);
    await line.done();
    return 1;
  }
  if (missing.length) io.log(`citadel-cloud: couldn't bring home ${missing.join(', ')}; they stay on branch ${h.branch} on origin`);
  const mins = Math.round((Date.now() - h.began) / 60_000);
  if (!result || !Number.isInteger(result.code)) {
    const why = `the session didn't deliver a result: ${ready} (${h.url})`;
    io.log(`citadel-cloud: ${why}; runs ${WHERE.home} instead`);
    line.set("the cloud session didn't deliver, so it runs here", why);
    line.at('home');
    const cost = planCost(Date.now() - h.began);
    const code = await heavy('home', h.job, withWhy(line.set, oneLine(why)));
    await line.done();
    if (h.book) await io.step(h.book, { state: 'ended', code, ran: { place: 'home', from: 'cloud', why: oneLine(why), seconds: Math.round((Date.now() - h.began) / 1000), cost, what: what(h.job) } });
    return collected(out, code);
  }
  const took = h.book ? await io.step(h.book, { state: 'ended', code: result.code ?? 1, ran: { place: 'cloud', from: null, why: null, seconds: Math.round((Date.now() - h.began) / 1000), cost: planCost(Date.now() - h.began), what: what(h.job) } }) : false;
  remember(h.job.cmd, mins * 60, result.code === 0 ? 0 : 1, took ? (h.book ?? null) : null);
  io.log(result.reply);
  io.log(`citadel-cloud: ${ended(result.code, mins)}. Files: ${out}`);
  line.set(ended(result.code, mins), `${result.reply}\n\nIts session: ${h.url}.${missing.length ? `\nNot brought home (still on branch ${h.branch}): ${missing.join(', ')}.` : ''}`);
  await line.done();
  return collected(out, result.code ?? 1);
}

const WHERE: Record<Place, string> = { machine: 'on a machine lending this scheme CI', github: "on GitHub's own runners", cloud: 'in a cloud session', home: "here, in perigee's heavy-job slot" };

/** POST the step's chat line, or rewrite it; its event id, or null when it couldn't (a missing line, never a failed step). */
async function postLine(text: string, detail: string, event: number | null): Promise<number | null> {
  const base = process.env.COORDINATOR_API;
  const ticket = process.env.COORDINATOR_TICKET;
  if (!base || !ticket) return null;
  try {
    const r = await fetch(`${base}/api/tickets/${ticket}/cloud-helpers/line`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.COORDINATOR_TOKEN ?? ''}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, detail: detail.slice(-8000), ...(event === null ? {} : { event }) }),
    });
    return r.ok ? (((await r.json()) as { event?: number }).event ?? null) : null;
  } catch {
    return null;
  }
}

/** The step's one line in the minion's chat (Cara's "Live line per step"): what runs, where, and how it stands, rewritten in place. */
function liveLine(job: Job, from: number | null = null) {
  let event: number | null = from;
  let chain: Promise<unknown> = Promise.resolve();
  // The chat's note line shows plain text: a command in quotes, not markdown's backticks.
  const what = job.kind === 'run' ? `“${job.cmd.length > 120 ? `${job.cmd.slice(0, 117)}...` : job.cmd}”` : 'a brief';
  let where = '';
  const set = (state: string, detail = '') => {
    const text = `citadel-cloud: ${what} ${where} · ${state}`.replace(/\s+/g, ' ').slice(0, 400);
    chain = chain.then(async () => {
      event = (await io.line(text, detail, event)) ?? event;
    });
  };
  return { set, at: (place: Place) => (where = WHERE[place]), done: () => chain, event: () => event };
}

/** The helper's whole call: pick the place, run there, and bring a cloud job that didn't deliver home. */
export async function helper(job: Job): Promise<number> {
  const cwd = io.cwd();
  const yml = join(cwd, '.github/workflows/citadel-heavy.yml');
  const text = existsSync(yml) ? readFileSync(yml, 'utf8') : null;
  // Peek #1036: a repo's bash script on the scheme's Windows CI ran nothing, so it takes a Linux place unless --windows.
  const offWindows = text !== null && job.kind === 'run' && !job.windows && windowsCi(text) && bashScript(job.cmd);
  const workflow = text !== null && !offWindows;
  // GitHub's runners need the workflow's `runner` input (Citadel's own; the kit's template has none, and GitHub refuses the run).
  const runnerInput = workflow && /^\s+runner:/m.test(text ?? '');
  if (offWindows) io.log("citadel-cloud: skips this scheme's CI: its citadel-heavy workflow runs on Windows, and a bash script needs Linux and the repo's toolchain (--windows sends it there anyway)");
  const slow = job.kind === 'run' ? slower(job.cmd) : null;
  // Plot 13 S6: the server picks while its scheduler places cloud steps, and books the step as it asks; else the pick is made here, as before.
  const asked = await io.ask({ kind: job.kind, files: job.files.length, workflow, runnerInput, slower: slow, what: what(job) });
  let place: Place;
  let why: string;
  if (asked) ({ place, why } = asked);
  else {
    const server = await io.place();
    const facts: Facts = { ...server, workflow, public: job.kind === 'run' && runnerInput && !server.machine && !job.files.length && io.isPublic(cwd), slower: slow };
    ({ place, why } = pickPlace(facts, job));
  }
  const began = Date.now();
  left = null;
  // Every run is recorded under one books key (#2667): the server's when it booked the step as it asked, else this turn's own.
  const ticket = process.env.COORDINATOR_TICKET;
  const book = asked?.key ?? (ticket ? `${ticket}:${began}` : null);
  io.log(`citadel-cloud: runs ${WHERE[place]}: ${why}`);
  if (asked?.wait) io.log(`citadel-cloud: waits there: ${asked.wait}`);
  const line = liveLine(job);
  line.at(place);
  let ran: Place | null = place;
  let from: Place | null = null;
  let session: number | null = null;
  /** The cloud left the step running on its own (not a command that happens to exit 76). */
  let handed = false;
  /** The cloud session's usage estimate, taken as it ends: a run here after it isn't plan usage. */
  let cost: number | null = null;
  /** A cloud run's seconds and 0/1 for `slower`, kept until its record is sent (its line then names the books key). */
  let cloudRun: [number, number] | null = null;
  const code = await (async () => {
    if (place === 'home' && job.kind === 'brief') {
      line.set('not run: a Grunt takes it', why);
      ran = null;
      return home(why);
    }
    line.set('starting', `Why here: ${why}.${asked?.wait ? ` It waits there: ${asked.wait}.` : ''}`);
    if (place !== 'cloud') return heavy(place, job, line.set);
    let own = false;
    const c = await cloud(
      job,
      (state, detail) => {
        if (state === 'started') {
          session = Date.now();
          // Only to a row the server booked as it asked: an unbooked key's row is made whole by the record at the end.
          if (asked) void io.step(asked.key, { state: 'started' });
        }
        line.set(state, detail);
      },
      () => (own = true),
    );
    handed = !own && c === ON_ITS_OWN;
    if (session !== null) cost = planCost(Date.now() - session);
    if (c === 143) line.set(`stopped after ${Math.round((Date.now() - began) / 60_000)} min`);
    if (job.kind === 'brief' || own || c !== AT_HOME) {
      if (job.kind === 'run' && (c === 0 || c === 1)) cloudRun = [Math.round((Date.now() - began) / 1000), c];
      if (c === AT_HOME && !own) line.set("didn't deliver: a Grunt takes it", left ?? ''), (ran = null), (from = 'cloud');
      return c;
    }
    io.log(`citadel-cloud: runs ${WHERE.home} instead`);
    line.set("the cloud session didn't deliver, so it runs here", left ?? '');
    line.at('home');
    ran = 'home';
    from = 'cloud';
    return heavy('home', job, withWhy(line.set, left));
  })();
  await line.done();
  // A step on its own: collect rewrites the same line, and sends its record.
  if (handed) writeFileSync(join(job.out, '.hand.json'), JSON.stringify({ ...readHand(job.out), event: line.event(), book }));
  else {
    const took = book ? await io.step(book, { state: 'ended', code, ran: { place: ran, from, why: from ? left : ran === 'home' || ran === null ? oneLine(why) : null, seconds: Math.round((Date.now() - began) / 1000), cost, what: what(job) } }) : false;
    // The books skip a history line that names its row, so a record the server didn't take is booked from the line.
    if (cloudRun) remember(job.cmd, cloudRun[0], cloudRun[1], took ? book : null);
  }
  return code;
}

/** What a step is in its books row: the command as the history names it, or "a brief". */
const what = (job: Job) => (job.kind === 'run' ? whatOf(job.cmd) : 'a brief');

/** A chat line's setter that keeps why the step left the cloud under each state's detail, last: a long detail is cut from its start. */
const withWhy = (set: (state: string, detail?: string) => void, why: string | null) => (state: string, detail?: string) => set(state, [detail, why && `Why it left the cloud: ${why}`].filter(Boolean).join('\n'));
/** The words without a login a URL in them carries. */
const noLogin = (s: string) => s.replace(/\/\/[^/\s@]+@/g, '//');
/** Why the last step to leave the cloud did, for its record (`StepRan.why`): one line, cut. */
let left: string | null = null;
// biome-ignore lint/suspicious/noControlCharactersInRegex: a terminal's leftovers are what it strips
const oneLine = (why: string) =>
  noLogin(why)
    .replace(/[\x00-\x20]+/g, ' ')
    .trim()
    .slice(0, 400);

/** The cloud can't take this step: say why, and that it runs at home. */
function home(reason: string): number {
  const why = noLogin(reason);
  left = oneLine(why);
  io.log(`citadel-cloud: not in the cloud: ${why}\ncitadel-cloud: exit ${AT_HOME}: run this step at home now (citadel-heavy, or a Grunt for a brief).`);
  return AT_HOME;
}

if (import.meta.main && ['check', 'collect'].includes(process.argv[2] ?? '')) {
  const [cmd, out] = process.argv.slice(2);
  if (!out || !['.hand.json', COLLECTED].some((f) => existsSync(join(out, f)))) {
    console.error(`usage: citadel-cloud ${cmd} <the out folder citadel-cloud named>`);
    process.exit(2);
  }
  if (cmd === 'check') {
    const why = due(out);
    if (why) console.log(`citadel-cloud: ${why}: collect it`);
    process.exit(why ? 0 : 1);
  }
  process.once('SIGTERM', stop);
  collect(out).then(
    (c) => process.exit(c),
    (err) => {
      console.error(`citadel-cloud: collect failed: ${(err as Error).message}`);
      process.exit(1);
    },
  );
} else if (import.meta.main) {
  const job = parse(process.argv.slice(2));
  if (typeof job === 'string') {
    console.error(job);
    process.exit(2);
  }
  // The job runs in its own process group: a hang-up of the minion's shell stops it too.
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(sig, stop);
  helper(job).then(
    (c) => process.exit(c),
    (err) => {
      home(`the helper failed: ${(err as Error).message}`);
      process.exit(AT_HOME);
    },
  );
}
