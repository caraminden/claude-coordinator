// The host's read-only checks for a turn in a person's container (#621, Cara 2026-11-12: "any scheme member should have
// access to everything they need"): the database (secrets masked, src/db-view.ts), a user unit's journal and status.
// A container can't see the live database or reach the host's systemd user bus, so the host_check tool asks the server.
// judge_replay (#2074) runs the minion's own tools/judge-replay.ts --record in its worktree, on the host, over the live
// database: the replay opens it read-only (tools/judge-replays/store.ts), and only the record reaches the worktree.
// shot (#3251) is citadel-shot for a turn that can't see the database itself: the server's own copy of the tool runs here.
import { access, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { HttpError } from './http.ts';
import { execFile } from './program-thread.ts';

export interface HostCheckOptions {
  /** The database file to query. */
  db: string;
  systemctl: string;
  journalctl: string;
  /** For judge_replay: the calling minion's worktree and the environment its host-side tools get (Runner.hostEnv, as a land's). */
  worktree?: { cwd: string; env: Record<string, string> } | null;
  shot?: ShotPlace | null;
}

/** For shot: whose ask it is, and where it runs. */
export interface ShotPlace {
  /** The checkout whose tools/citadel-shot.ts runs and whose code it shoots: this server's. */
  code: string;
  /** Where the copy of the data goes while it runs: never a folder a container mounts. */
  scratch: string;
  /** The caller's files folder, which its turn and the chat both read. */
  files: string;
  env: Record<string, string>;
  /** The login of the person whose ask the turn is; null when it is no one's. */
  asker: string | null;
  /** They see every scheme (access.ts adminAskRefusal), so they may shoot as anyone. */
  admin: boolean;
}

/** What one check prints, at most: the tail is kept. */
export const MAX_OUTPUT = 60_000;
/** A unit name or a glob of them (`citadel-*`); no shell runs, and it always comes after `--` or `-u`. */
const UNIT = /^[\w@.:*-]{1,120}$/;
const SINCE = /^[\w :+.-]{1,40}$/;
/** A judge id as src/judges.ts names them (any-nudge, ci-red). */
const JUDGE = /^[a-z0-9][a-z0-9-]{0,40}$/;
/** The flake counter's 3 days take about 600 s (#2075). The answer beats past the MCP server's 5-minute fetch (slowJson). */
export const REPLAY_TIMEOUT = 900_000;

/** A shot takes about 10 s; its copy's server alone may take 60 to answer on a busy box. */
const SHOT_TIMEOUT = 180_000;

/** What a check says about itself beside its text: `failed` when its command exited non-zero, as on a SQL error (citadel-db's exit, #2539). */
export interface CheckEnd {
  failed?: boolean;
}

const run = (bin: string, args: string[], input: string | null = null, timeout = 30_000, where: { cwd?: string; env?: Record<string, string> } = {}, end: CheckEnd = {}) =>
  new Promise<string>((ok) => {
    execFile(bin, args, { timeout, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, ...where, input: input ?? undefined }, (err, out, errText) => {
      const text = `${out}${errText ? `${out ? '\n' : ''}${errText}` : ''}`.trimEnd();
      if (err) end.failed = true;
      // 124: coreutils timeout stopped it (judge_replay, shot). A signal from anyone else (a restart) must not read as a whole report.
      const why = err?.killed ? `(stopped after ${timeout / 1000} s)` : bin === 'timeout' && err?.code === 124 ? `(stopped after ${args[2]} s)` : err?.signal ? `(cut off by ${err.signal}, as by a restart of the server: run it again)` : err && !text ? String(err.message) : '';
      const all = [text, why].filter(Boolean).join('\n') || '(no output)';
      ok(all.length > MAX_OUTPUT ? `… (earlier output cut)\n${all.slice(-MAX_OUTPUT)}` : all);
    });
  });

/** Run one check from a tool call's arguments; a bad argument is a 400 that says what to send. */
export function hostCheck(opts: HostCheckOptions, body: Record<string, unknown>, end: CheckEnd = {}): Promise<string> {
  const unit = body?.unit === undefined ? null : String(body.unit);
  if (unit !== null && !UNIT.test(unit)) throw new HttpError(400, 'unit must be a systemd unit name, like claude-coordinator.service');
  switch (body?.what) {
    case 'db': {
      if (typeof body.sql !== 'string' || !body.sql.trim() || body.sql.length > 20_000) throw new HttpError(400, 'sql must be one SQL statement (at most 20,000 characters)');
      return run(process.execPath, [join(import.meta.dirname, 'db-view.ts'), opts.db], body.sql, undefined, {}, end);
    }
    case 'journal': {
      const lines = body.lines === undefined ? 100 : Number(body.lines);
      if (!Number.isInteger(lines) || lines < 1 || lines > 5000) throw new HttpError(400, 'lines must be a whole number from 1 to 5000');
      if (body.since !== undefined && (typeof body.since !== 'string' || !SINCE.test(body.since))) throw new HttpError(400, 'since must be a time journalctl reads, like "1 hour ago" or "2026-11-12 18:00"');
      if (body.grep !== undefined && (typeof body.grep !== 'string' || !body.grep || body.grep.length > 200)) throw new HttpError(400, 'grep must be a pattern of at most 200 characters');
      const args = ['--user', '--no-pager', '-o', 'short-iso', '-n', String(lines), ...(unit ? ['-u', unit] : []), ...(body.since ? ['--since', body.since] : []), ...(body.grep ? ['-g', body.grep] : [])];
      return run(opts.journalctl, args);
    }
    case 'status':
      if (!unit) throw new HttpError(400, 'status needs a unit');
      return run(opts.systemctl, ['--user', 'status', '--no-pager', '--lines=20', '--', unit]);
    case 'units':
      return run(opts.systemctl, ['--user', 'list-units', '--no-pager', '--all', '--plain', ...(unit ? ['--', unit] : [])]);
    case 'judge_replay':
      return judgeReplay(opts, body);
    case 'shot':
      return shot(opts, body, end);
    default:
      throw new HttpError(400, 'what must be db, journal, status, units, judge_replay or shot');
  }
}

/** The route's answer: the check's text, and `failed` when its command exited non-zero, as on a SQL error, for citadel-db's exit (#2539). */
export async function hostCheckAnswer(opts: HostCheckOptions, body: Record<string, unknown>): Promise<{ output: string } & CheckEnd> {
  const end: CheckEnd = {};
  return { output: await hostCheck(opts, body, end), ...end };
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

/** judge_replay (#2074): the worktree's own judge-replay, with --record, over the live database; a bad argument rejects with a 400. */
async function judgeReplay(opts: HostCheckOptions, body: Record<string, unknown>): Promise<string> {
  const id = body.judge;
  if (typeof id !== 'string' || !JUDGE.test(id)) throw new HttpError(400, 'judge must be a judge id, like any-nudge: node tools/judge-replay.ts --list names them');
  const days = body.days === undefined ? 3 : Number(body.days);
  if (!Number.isInteger(days) || days < 1 || days > 60) throw new HttpError(400, 'days must be a whole number from 1 to 60');
  const scheme = body.scheme === undefined ? null : Number(body.scheme);
  if (scheme !== null && !(Number.isInteger(scheme) && scheme > 0)) throw new HttpError(400, 'scheme must be a scheme id');
  const wt = opts.worktree;
  if (!wt || !(await exists(join(wt.cwd, 'tools', 'judge-replay.ts')))) throw new HttpError(400, "judge_replay runs this minion's tools/judge-replay.ts, and its worktree has none");
  // Registered judges with a replay have tools/judge-replays/<id>.ts; judge-replay itself refuses one src/judges.ts doesn't register.
  if (!(await exists(join(wt.cwd, 'tools', 'judge-replays', `${id}.ts`)))) throw new HttpError(400, `No replay for a judge ${id} in your worktree: node tools/judge-replay.ts --list names them`);
  const args = [join(wt.cwd, 'tools', 'judge-replay.ts'), id, '--record', '--db', opts.db, '--days', String(days), ...(scheme ? ['--scheme', String(scheme)] : [])];
  // coreutils timeout kills the replay's whole process group (its git and gh too); execFile's own timeout would kill only node.
  return run('timeout', ['-k', '5', String(REPLAY_TIMEOUT / 1000), process.execPath, ...args], null, REPLAY_TIMEOUT + 10_000, { cwd: wt.cwd, env: wt.env });
}

/** citadel-shot's arguments as the server runs them: nothing that picks its code or folder or runs a script, and only the asker's own view unless they see every scheme. */
export function shotArgs(args: unknown, who: Pick<ShotPlace, 'asker' | 'admin'>): string[] {
  if (!Array.isArray(args) || args.length > 60 || !args.every((a): a is string => typeof a === 'string' && a.length <= 2000 && !a.includes('\0'))) throw new HttpError(400, "args must be citadel-shot's words, as text");
  const out: string[] = [];
  let as = who.admin ? null : who.asker;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--as' || a === '--step' || a === '--alt') {
      if (i + 1 >= args.length) throw new HttpError(400, `${a} needs a value`);
      const value = args[++i];
      if (a === '--as') {
        if (!who.admin && value !== who.asker) throw new HttpError(403, `This turn is ${who.asker ?? 'no one'}'s ask, so it can only shoot as them: leave --as out`);
        as = value;
      } else if (a === '--step' && /^\s*eval\b/m.test(value)) throw new HttpError(400, "the server takes this shot, and it runs no scripts: use click, wait or another of ui-shot's steps in place of eval");
      else out.push(a, value);
    } else if (a.startsWith('--') && a !== '--phone' && a !== '--help') throw new HttpError(400, `the server takes this shot, and it goes in your files folder: leave ${a} out`);
    else out.push(a);
  }
  if (!who.admin && !who.asker) throw new HttpError(403, "This turn is no one's ask, so there is no one to shoot as");
  return as === null ? out : [...out, '--as', as];
}

/** shot (#3251): tools/citadel-shot.ts on the host; the picture lands in the caller's files folder. */
async function shot(opts: HostCheckOptions, body: Record<string, unknown>, end: CheckEnd): Promise<string> {
  const at = opts.shot;
  if (!at) throw new HttpError(400, 'No shots here');
  const args = shotArgs(body.args, at);
  await mkdir(at.scratch, { recursive: true, mode: 0o700 });
  // A run killed outright leaves its copy of the data behind: the next one deletes it.
  for (const name of await readdir(at.scratch)) {
    const dir = join(at.scratch, name);
    if (Date.now() - ((await stat(dir).catch(() => null))?.mtimeMs ?? Infinity) > 2 * SHOT_TIMEOUT) await rm(dir, { recursive: true, force: true });
  }
  const env = { ...at.env, TMPDIR: at.scratch, CITADEL_LIVE_DATA_DIR: dirname(opts.db) };
  // TERM first, so it stops its server and browser and deletes the copy itself.
  // In a unit of its own, as src/app-shots.ts: copying the database is not the server's memory.
  return run(
    join(at.code, 'tools', 'heavy-unit'),
    ['--exec', '--what', 'citadel-shot', 'timeout', '-k', '10', String(SHOT_TIMEOUT / 1000), process.execPath, join(at.code, 'tools', 'citadel-shot.ts'), ...args, '--code', at.code, '--out', join(at.files, 'shots')],
    null,
    SHOT_TIMEOUT + 15_000,
    { cwd: at.code, env },
    end,
  );
}
