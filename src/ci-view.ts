// What GitHub's answers hold and how the CI page shows them (#968, #1019): runs, jobs, runners, the saved view, whose
// minion a run tests. Moved out of src/ci-health.ts (#1954). No GitHub calls of its own.
import { promisify } from 'node:util';
import { runUrl, servers } from './ci-problems.ts';
import type { Ticket } from './db.ts';
import type { WaitsOn } from './waits-on.ts';
import { COMMAND_MS } from './exec.ts';
import { execFile } from './program-thread.ts';
const run = promisify(execFile);

export interface Run {
  id: number;
  name: string;
  workflow_id: number;
  head_branch: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  updated_at?: string;
  run_attempt?: number;
  run_number?: number;
  run_started_at?: string;
  html_url?: string;
  /** What started it: push, pull_request, schedule, workflow_dispatch… */
  event?: string;
  /** Its workflow file, ".github/workflows/drift.yml". */
  path?: string;
  /** The run name: a workflow with a run-name shows its inputs here (flake-proof.yml: "flake-proof test/x.test.ts"). */
  display_title?: string;
  triggering_actor?: { login?: string } | null;
}
export interface Job {
  id: number;
  run_id: number;
  name: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  started_at?: string | null;
  completed_at?: string | null;
  runner_name: string | null;
  labels: string[];
  steps?: { name?: string; status?: string; number?: number; conclusion?: string | null; started_at?: string | null; completed_at?: string | null }[];
}
/** The parts of a GitHub list answer this file reads (the others are left out). */
export interface GhBody {
  workflows?: { id: number; name: string; path?: string; state?: string }[];
  workflow_runs?: Run[];
  runners?: Runner[];
  jobs?: Job[];
  artifacts?: { id: number; name: string; expired: boolean; expires_at?: string | null }[];
  default_branch?: string;
  private?: boolean;
  commit?: { sha?: string };
  value?: unknown;
  total_count?: number;
  /** A file's bytes, base64. */
  content?: string;
  message?: string;
}
/** One annotation on a check run. */
export interface GhNote {
  annotation_level?: string;
  message?: string;
}
export interface Runner {
  name: string;
  status: string;
  busy?: boolean;
  labels?: { name: string }[];
}
/** A run as the CI page lists it. */
export interface ViewRun {
  id: number;
  name: string;
  branch: string;
  event?: string;
  status: string;
  conclusion: string | null;
  at: string;
  url: string;
  /** Its jobs lost with their machine or to a failed address lookup, and what became of them (#2909, src/ci-lost.ts). */
  lost?: string;
  /** The minion whose change it tests (#1019, runMinion), when one is. */
  minion?: number | null;
  /** #2231: where its jobs ran (GitHub's runners, or the scheme's own), how long from its push to its last job once done, and its split on GitHub's runners. Absent in older views. */
  where?: Where | null;
  secs?: number | null;
  shards?: Shards | null;
  /** Why the ship script moved this run off GitHub (#2231): the run after it on its branch took over. */
  moved?: string;
}
export type Where = 'github' | 'own';
/** A run's matrix on GitHub's runners (a ship's 20 shards, ADR 0043): how many, started, green, red and still waiting for a slot. */
export interface Shards {
  n: number;
  started: number;
  done: number;
  red: number;
  queued: number;
}
/** A ship's CI gone somewhere else (#2231), from the ship script's retro log: off GitHub to the scheme's own runners (`ci to desktop`), or to perigee's suite (`ci fallback`). */
export interface Fallback {
  at: number;
  to: 'own' | 'perigee';
  branch: string;
  why: string;
  minion?: number | null;
}
/** A scheme's CI as the last poll read it, for the CI page (#968): runners, the queue, each workflow's verdict on main, recent runs. */
export interface CiView {
  at: number;
  slug: string;
  branch: string;
  /** Null when its runners can't be listed (no repo admin's linked GitHub). */
  runners: { name: string; status: string; busy: boolean; labels: string[]; job: string | null }[] | null;
  waiting: { name: string; labels: string[]; since: string; run: number; branch?: string; event?: string; minion?: number | null }[];
  /** Jobs running now, on which runner, since when and for which minion (Cara, 2026-11-18: "show what is running on the CI"); absent in older views. */
  running?: { name: string; runner: string; since: string; run: number; branch?: string; event?: string; minion?: number | null; workflow?: string; sha?: string }[];
  /** The queue per set of runner labels, with how many online runners serve it (null when they can't be listed). */
  queues?: { labels: string[]; jobs: number; runners: number | null }[];
  /** Runs GitHub holds back (status `pending`, a concurrency group), oldest first, each with the run ahead of it (#2330); absent in older views. */
  pending?: PendingRun[];
  /** `quiet`: in the scheme's ci_quiet and not its ci_watch, so its red rings no one (TWIReader #990); set by snapshot from the settings now. */
  workflows: { name: string; file: string; verdict: ViewRun | null; skipped: string[]; quiet?: boolean }[];
  runs: ViewRun[];
  /** The last day's ship CI fallbacks, oldest first (#2231); absent in older views and for a scheme whose ship script writes no retro log. */
  fallbacks?: Fallback[];
}
export const viewRun = (slug: string, r: Run, minion: (r: Run) => number | null = () => null, jobs?: Job[]): ViewRun => ({
  id: r.id,
  name: r.name,
  branch: r.head_branch,
  event: r.event,
  status: r.status,
  conclusion: r.conclusion,
  at: r.created_at,
  url: r.html_url ?? runUrl(slug, r),
  minion: minion(r),
  ...(jobs && runShape(r, jobs)),
});

const selfHosted = (j: Job) => j.labels.some((l) => /^self-hosted$/i.test(l));
const RED_JOB = new Set(['failure', 'timed_out']);
/**
 * #2231: where a run's jobs ran, how long from its push to its last job, and its matrix on GitHub's runners. A job GitHub skipped
 * ran nowhere (a ship's run on GitHub skips the desktop's `test` job; a desktop run skips `times`). Any job on the scheme's own
 * runners makes it theirs. The shards are the biggest matrix (jobs named `name (…)`) on GitHub's runners, two jobs at least.
 */
export function runShape(r: Run, jobs: Job[]): Pick<ViewRun, 'where' | 'secs' | 'shards'> {
  const ran = jobs.filter((j) => j.run_id === r.id && j.conclusion !== 'skipped');
  const where: Where | null = ran.some(selfHosted) ? 'own' : ran.length ? 'github' : null;
  const ends = ran.map((j) => Date.parse(j.completed_at ?? '')).filter(Number.isFinite);
  const end = ends.length ? Math.max(...ends) : Date.parse(r.updated_at ?? '');
  const secs = r.status === 'completed' && Number.isFinite(end) ? Math.max(0, Math.round((end - Date.parse(r.created_at)) / 1000)) : null;
  const groups = Map.groupBy(
    ran.filter((j) => !selfHosted(j) && / \(.+\)$/.test(j.name)),
    (j) => j.name.replace(/ \(.+\)$/, ''),
  );
  const biggest = [...groups.values()].sort((a, b) => b.length - a.length)[0];
  const shards =
    biggest && biggest.length >= 2
      ? {
          n: biggest.length,
          started: biggest.filter((j) => j.status === 'in_progress' || j.status === 'completed').length,
          done: biggest.filter((j) => j.conclusion === 'success').length,
          red: biggest.filter((j) => RED_JOB.has(j.conclusion ?? '')).length,
          queued: biggest.filter((j) => j.status === 'queued' || j.status === 'waiting' || j.status === 'pending').length,
        }
      : null;
  return { where, secs, shards };
}

/** The ship script's fallback lines (#2231) as the CI page lists them: `ci to desktop · <branch> · <why>` and `ci fallback · <branch> · <why>[ · …]`. */
export function fallbacksOf(lines: { at: number; kind: string; parts: string[] }[]): Fallback[] {
  return lines
    .filter((l) => (l.kind === 'ci to desktop' || l.kind === 'ci fallback') && l.parts[0])
    .map((l) => ({ at: l.at, to: l.kind === 'ci to desktop' ? ('own' as const) : ('perigee' as const), branch: l.parts[0], why: l.parts[1] ?? '' }))
    .sort((a, b) => a.at - b.at);
}

/**
 * The ship runs on GitHub the ship script moved off (#2231), by run id, each with its `ci to desktop` line: for each line, the
 * newest push to its `land/` branch made before it, still running or stopped at most MOVED_TAIL_MS before it. land.sh cancels
 * that run, dispatches the desktop run and then writes the line, so the dispatched take-over is never the moved one, and a
 * flake rerun pushed just before keeps the line from reaching the red run it reran.
 */
export const MOVED_TAIL_MS = 3 * 60_000;
type Movable = { id: number; head_branch: string; created_at: string; updated_at?: string; event?: string };
export function movedRuns(runs: Movable[], fallbacks: Fallback[]): Map<number, Fallback> {
  const out = new Map<number, Fallback>();
  for (const f of fallbacks) {
    if (f.to !== 'own') continue;
    const pushes = runs.filter((r) => r.head_branch === `land/${f.branch}` && r.event !== 'workflow_dispatch' && Date.parse(r.created_at) <= f.at);
    const r = pushes.sort((x, y) => Date.parse(y.created_at) - Date.parse(x.created_at))[0];
    if (r && f.at <= Date.parse(r.updated_at ?? r.created_at) + MOVED_TAIL_MS) out.set(r.id, f);
  }
  return out;
}

/** One push-to-verdict reading (#2231): a ship run with a verdict, from its push (a fallback's: the GitHub run's push) to its last job. */
export interface ShipTime {
  runId: number;
  sha: string;
  branch: string;
  workflow: string;
  at: number;
  value: number;
  /** #2578: the run's own log said its suite included the pipeline's test files ("tier all"); set by the poll for GitHub's runs, which send no suite-time row. */
  pipeline?: boolean;
}
/**
 * The last day's ship runs' push-to-verdict, for the Numbers tab: each `land/` run that ended green or red, on GitHub or the
 * scheme's own runners. A run moved off GitHub has no verdict of its own; the run that took it over (the next on its branch,
 * within FALLBACK_MS) counts from the first run's push. A GitHub run's verdict waits out MOVED_TAIL_MS first: one that failed
 * before its tests ran is moved to the desktop after it ends, and its line can come after a read.
 */
const FALLBACK_MS = 15 * 60_000;
export function shipTimes(runs: Run[], jobs: Job[], fallbacks: Fallback[], now: number): ShipTime[] {
  const out: ShipTime[] = [];
  const moved = movedRuns(runs, fallbacks);
  const land = runs.filter((r) => r.head_branch.startsWith('land/')).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  for (const [i, r] of land.entries()) {
    if (r.status !== 'completed' || !(r.conclusion === 'success' || RED_JOB.has(r.conclusion ?? ''))) continue;
    if (moved.has(r.id)) continue;
    const shape = runShape(r, jobs);
    if (shape.secs == null || !shape.where) continue;
    if (shape.where === 'github' && Date.parse(r.created_at) + shape.secs * 1000 + MOVED_TAIL_MS > now) continue;
    const prev = land.slice(0, i).findLast((x) => x.head_branch === r.head_branch);
    const from = prev && moved.has(prev.id) && Date.parse(r.created_at) - Date.parse(prev.created_at) <= FALLBACK_MS ? Date.parse(prev.created_at) : Date.parse(r.created_at);
    const end = Date.parse(r.created_at) + shape.secs * 1000;
    out.push({ runId: r.id, sha: r.head_sha, branch: r.head_branch, workflow: `${r.name} on ${shape.where === 'github' ? 'GitHub' : 'own runners'}`, at: end, value: Math.round((end - from) / 1000) });
  }
  return out;
}

/**
 * #2578: each new GitHub ship run with its tier ("tier all" = pipeline-tier) from a shard's `run-tests: tier` log line, the one
 * signal a run on GitHub's runners still has (they can't upload a suite-time row). A run whose logs didn't come waits for the next
 * poll for UNREAD_HOLD_MS after its verdict (the runs list holds only the last 50, so a longer wait could lose it), then is filed plain,
 * as is a run with no shard jobs (another scheme's workflow) or logs with no tier line.
 */
const UNREAD_HOLD_MS = 30 * 60_000;
export async function shipTiers(times: ShipTime[], all: Job[], kept: number[], readLog: (jobId: number) => Promise<string | null>, now: number): Promise<ShipTime[]> {
  const out: ShipTime[] = [];
  for (const t of times) {
    const shards = all.filter((j) => j.run_id === t.runId && j.conclusion !== 'skipped' && /^shard\b/.test(j.name)).slice(0, 3);
    if (kept.includes(t.runId) || !t.workflow.endsWith(' on GitHub') || !shards.length) {
      out.push(t);
      continue;
    }
    let tier: string | undefined;
    let unread = false;
    for (const j of shards) {
      const log = await readLog(j.id);
      if (log == null) unread = true;
      else tier = /run-tests: tier (all|product)\b/.exec(log)?.[1];
      if (tier) break;
    }
    if (!tier && unread && now - t.at < UNREAD_HOLD_MS) continue;
    out.push(tier === 'all' ? { ...t, pipeline: true } : t);
  }
  return out;
}

/**
 * The minion a run tests (#1019, Cara 2026-11-18: "These lines in CI should link to the minions whose tests they are for"): the one whose
 * branch it ran on (a land's CI copy runs on land/<branch>, a ship's own check on check/<branch>, #1567, an early next train's on early/<branch>, #1568, a pre-ship run's on pre/<branch>, #2210), else the one whose branch tip is its commit (a land's push to the default branch).
 * shortcut: a branch that moved on after its land no longer tops the commit, so that push reads as the default branch's own; upgrade if lands start recording their commit.
 */
export function runMinion(branch: string, sha: string, tickets: Pick<Ticket, 'number' | 'branch' | 'kind'>[], tips: Map<string, string[]>): number | null {
  const of = (b: string) => tickets.find((t) => t.kind === 'ticket' && t.branch === b)?.number ?? null;
  return of(branch.replace(/^(land|check|early|pre)\//, '')) ?? (tips.get(sha) ?? []).map(of).find((n) => n != null) ?? null;
}

/** The view's running jobs and its queue per set of labels, so a long queue reads "1 runner, 9 queued". */
export function runningNow(all: Job[], runs: Run[], runners: Runner[] | null, minion: (r: Run) => number | null): Pick<CiView, 'running' | 'queues'> {
  const ofRun = (j: Job) => {
    const r = runs.find((x) => x.id === j.run_id);
    return r ? { branch: r.head_branch, event: r.event, minion: minion(r), workflow: r.name, sha: r.head_sha.slice(0, 7) } : {};
  };
  const running = all.filter((j) => j.status === 'in_progress' && j.runner_name).map((j) => ({ name: j.name, runner: j.runner_name!, since: j.started_at ?? j.created_at, run: j.run_id, ...ofRun(j) }));
  const groups = new Map<string, Job[]>();
  for (const j of all.filter((x) => x.status === 'queued' || x.status === 'waiting')) {
    const key = [...j.labels].sort().join(',');
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(j);
  }
  const queues = [...groups.values()]
    .map((js) => ({
      labels: [...js[0].labels].sort(),
      jobs: js.length,
      runners: runners && servers(runners, js[0]).filter((r) => r.status === 'online').length,
    }))
    .sort((a, b) => b.jobs - a.jobs);
  return { running, queues };
}

/** A run held by a concurrency group: it has no jobs yet, and `behind` is the earlier unfinished run of its workflow it waits for. */
export interface PendingRun {
  run: number;
  name: string;
  sha: string;
  branch: string;
  event?: string;
  since: string;
  minion: number | null;
  behind: { run: number; name: string; sha: string; status: string; runner: string | null } | null;
}

/**
 * The runs GitHub holds (#2330, status `pending`: its concurrency group has another run going), oldest first. One with a job queued or
 * running is let go, whatever its status says: that job is on the page as waiting or running (#3117). GitHub names no group,
 * so the run it waits behind is the nearest earlier unfinished run of the same workflow, and `runner` is where that one's job runs.
 */
export function pendingRuns(runs: Run[], jobs: Job[], minion: (r: Run) => number | null): PendingRun[] {
  const at = (r: Run) => Date.parse(r.created_at);
  return runs
    .filter((r) => r.status === 'pending' && !jobs.some((j) => j.run_id === r.id && (j.status === 'queued' || j.status === 'in_progress')))
    .sort((a, b) => at(a) - at(b))
    .map((r) => {
      const ahead = runs.filter((x) => x.id !== r.id && x.workflow_id === r.workflow_id && x.status !== 'completed' && at(x) <= at(r) && (at(x) < at(r) || x.id < r.id)).sort((a, b) => at(b) - at(a))[0];
      const runner = ahead ? (jobs.find((j) => j.run_id === ahead.id && j.status === 'in_progress' && j.runner_name)?.runner_name ?? null) : null;
      return { run: r.id, name: r.name, sha: r.head_sha.slice(0, 7), branch: r.head_branch, event: r.event, since: r.created_at, minion: minion(r), behind: ahead ? { run: ahead.id, name: ahead.name, sha: ahead.head_sha.slice(0, 7), status: ahead.status, runner } : null };
    });
}

/** The machine a runner-pool runner (`pool-m7-l1-…`, src/runner-slots.ts poolName) runs on, by its id; null for any other runner. */
export const poolMachine = (runner: string): number | null => Number(/^pool-m(\d{1,9})-/.exec(runner)?.[1]) || null;

/** The name of the machine a runner-pool runner is on (`nameOf` looks it up), "machine 7" when unknown; undefined for any other runner. */
export function poolMachineName(runner: string, nameOf: (id: number) => string | undefined): string | undefined {
  const id = poolMachine(runner);
  return id ? (nameOf(id) ?? `machine ${id}`) : undefined;
}

/** What a run with no minion is, for the CI page: a schedule, a run by hand, the default branch itself, or its branch. */
export function runKind(r: { branch?: string; event?: string }, main: string): string {
  if (r.event === 'schedule') return 'scheduled run';
  if (r.event === 'workflow_dispatch') return `run by hand on ${r.branch ?? main}`;
  return r.branch === main ? `${main} itself` : (r.branch ?? '');
}

/** A repo's branch tips, commit → branch names; empty with no repo on this box or when git fails. */
export async function branchTips(dir: string | null | undefined): Promise<Map<string, string[]>> {
  const tips = new Map<string, string[]>();
  if (!dir) return tips;
  try {
    const { stdout } = await run('git', ['for-each-ref', '--format=%(objectname) %(refname:short)', 'refs/heads/'], { cwd: dir, timeout: COMMAND_MS });
    for (const [sha, ref] of stdout
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split(' ')))
      (tips.get(sha) ?? tips.set(sha, []).get(sha)!).push(ref);
  } catch {
    /* no tips: runs on minion branches still link */
  }
  return tips;
}

/**
 * #2231: the fallbacks off GitHub since the last ship run on GitHub that reached its own verdict, oldest first: the streak the
 * CI page rings on (ownFallbackProblems), as the perigee one rings on the land gate's. A ship still running clears nothing.
 */
export function fallbackStreak(runs: Run[], jobs: Job[], fallbacks: Fallback[], cleared = clearedAt(runs, jobs, fallbacks)): Fallback[] {
  return fallbacks.filter((f) => f.to === 'own' && f.at > cleared);
}

/** When the newest of those ship runs in `runs` was created; -Infinity with none. */
export function clearedAt(runs: Run[], jobs: Job[], fallbacks: Fallback[]): number {
  const onGithub = runs.filter((r) => r.head_branch.startsWith('land/') && runShape(r, jobs).where === 'github').sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  const moved = movedRuns(runs, fallbacks);
  let since = -Infinity;
  for (const r of onGithub) if (r.status === 'completed' && (r.conclusion === 'success' || RED_JOB.has(r.conclusion ?? '')) && !moved.has(r.id)) since = Date.parse(r.created_at);
  return since;
}
