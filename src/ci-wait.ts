// CI runs as a minion's wait (#546): the jobs and steps of a run in flight, polled from GitHub about every 20 s
// for a minion's open PR (the PR watcher, src/github.ts, names its runs) and for a landing's own CI gate
// (tools/land.sh pushes land/<branch> and waits for tests.yml there). Stops once the run ends. "Usual" is the median
// of the workflow's last five green runs. Cost: one jobs call per run per poll, conditional on its ETag, read as the
// login the PR watcher uses (the box's own for a landing, as land.sh's), never from a turn.
import { promisify } from 'node:util';
import { ghGet, type GhGet, type Job } from './ci-health.ts';
import { median, type TestCounts } from './waits.ts';
import type { PrSnapshot } from './github.ts';
import type { GithubEnv } from './scheme-repo.ts';
import { ciState, ciVerdict } from './ci-verdict.ts';
import { every } from './every.ts';
import { thrown } from './thrown.ts';
import { LoginPauses, rateLimited } from './gh-api.ts';
import type { GhRun, GhRunsBody } from './gh-bodies.ts';
import { shipJobs, workedUsuals, type PoolWhy, type ShipCi } from './ship-jobs.ts';
import type { KnownRef } from './pool-backup.ts';
import { execFile } from './program-thread.ts';

export const POLL_MS = 20_000;
/** Past this many runs in flight, each is looked at every SLOW_MS instead. */
export const BUSY = 10;
export const SLOW_MS = 60_000;
/** A finished run's pass or fail stays this long, until its minion hears of it. */
export const KEEP_MS = 5 * 60_000;
const RATE_LIMITED_MS = 15 * 60_000;
/** A run's test counts show while its job sent them this recently (it sends about every 2 s while its suite runs). */
export const TESTS_FRESH_MS = 45_000;
const USUAL_MS = 60 * 60_000;
/** land.sh's CI workflow (CI_WORKFLOW there). */
export const LAND_WORKFLOW = 'tests.yml';

/** Where a CI run stands, in words for a wait. */
export interface CiNow {
  /** queued (no job started), jobs (some running), passed, skipped (every job, so nothing tested), failed, cancelled. */
  stage: string;
  /** The shortest form: "queued", "1/3 jobs", "step 5/8", "passed". */
  short: string;
  /** "test-linux step 5 of 8: the full suite (cara-desktop-2)". */
  text: string;
  /** One job's step underway, by name ("the full suite"), for the readout's short line (#630). */
  step?: string;
  since: number;
  ended?: number;
  done?: number;
  total?: number;
  /** Test files failed so far in the run's suite (POST /api/ci-tests, #1368). */
  failed?: string[];
}

const isRateLimited = (err: unknown) => typeof err === 'object' && err !== null && 'rateLimited' in err && !!err.rateLimited;
const at = (s: string | null | undefined) => (s ? Date.parse(s) : NaN);
const passed = (j: Job) => {
  const s = ciState(j.status, j.conclusion);
  return s === 'pass' || s === 'skip';
};
interface Step {
  name: string;
  status: string;
  conclusion: string | null;
}

/** A job's place in its steps: the one running (or next), of how many. */
function stepOf(j: Job): { n: number; of: number; name: string } {
  const steps = (j.steps ?? []) as Step[];
  let i = steps.findIndex((s) => s.status === 'in_progress');
  if (i < 0) i = Math.min(steps.filter((s) => s.status === 'completed').length, steps.length - 1);
  return { n: i + 1, of: steps.length, name: steps[i]?.name ?? '' };
}

/**
 * A run's (or a PR's runs') jobs as where CI stands; null with no jobs yet. `over` once the runs themselves have
 * ended: until then, jobs that wait on others may not be listed yet, so all listed ones done isn't a verdict.
 */
export function ciNow(jobs: Job[], over = true): CiNow | null {
  const since = Math.min(...jobs.map((j) => at(j.created_at)).filter((t) => !Number.isNaN(t)));
  if (!Number.isFinite(since)) return null;
  const done = jobs.filter((j) => j.status === 'completed');
  if (over && done.length === jobs.length) {
    const ended = Math.max(...jobs.map((j) => at(j.completed_at)).filter((t) => !Number.isNaN(t)));
    const failed = jobs.filter((j) => !passed(j));
    // Every job skipped or neutral (a draft's PR CI, #558) tested nothing: not green.
    const stage = !failed.length ? (jobs.some((j) => j.conclusion === 'success') ? 'passed' : 'skipped') : failed.every((j) => j.conclusion === 'cancelled') ? 'cancelled' : 'failed';
    const bad = failed.filter((j) => j.conclusion !== 'cancelled');
    const text =
      stage === 'passed'
        ? `passed, ${jobs.length === 1 ? 'its job' : `all ${jobs.length} jobs`} green`
        : stage === 'skipped'
          ? `ran nothing, ${jobs.length === 1 ? 'its job' : `all ${jobs.length} jobs`} skipped`
          : stage === 'cancelled'
            ? 'cancelled'
            : `failed in ${bad
                .map((j) => {
                  const s = ((j.steps ?? []) as Step[]).find((x) => x.conclusion === 'failure');
                  return s ? `${j.name} (${s.name})` : j.name;
                })
                .join(', ')}`;
    return { stage, short: stage, text, since, ended: Number.isFinite(ended) ? ended : undefined };
  }
  const running = jobs.filter((j) => j.status === 'in_progress');
  if (!running.length && !done.length) {
    const labels = [...new Set(jobs.flatMap((j) => j.labels ?? []).filter((l) => l !== 'self-hosted'))];
    return { stage: 'queued', short: 'queued', text: `queued for a runner${labels.length ? ` (${labels.join(', ')})` : ''}`, since };
  }
  // A matrix (shard (1) … shard (19)) reads as one clause with a count, not a clause per job.
  const base = (j: Job) => j.name.replace(/ \(\d+\)$/, '');
  const groups = new Map<string, Job[]>();
  for (const j of running) groups.set(base(j), [...(groups.get(base(j)) ?? []), j]);
  const where = [...groups].map(([name, js]) => {
    if (js.length === 1 && jobs.filter((j) => base(j) === name).length === 1) {
      const j = js[0];
      const s = stepOf(j);
      return `${j.name} step ${s.n} of ${s.of}${s.name ? `: ${s.name}` : ''}${j.runner_name ? ` (${j.runner_name})` : ''}`;
    }
    const all = jobs.filter((j) => base(j) === name);
    const byStep = new Map<string, number>();
    for (const j of js) if (stepOf(j).name) byStep.set(stepOf(j).name, (byStep.get(stepOf(j).name) ?? 0) + 1);
    const [top] = [...byStep].sort((a, b) => b[1] - a[1]);
    return `${name}: ${all.filter((j) => j.status === 'completed').length} of ${all.length} done, ${js.length} running${top?.[0] ? `, mostly at ${top[0]}` : ''}`;
  });
  const bad = done.filter((j) => !passed(j) && j.conclusion !== 'cancelled');
  const badBy = new Map<string, number>();
  for (const j of bad) badBy.set(base(j), (badBy.get(base(j)) ?? 0) + 1);
  const red = [...badBy].map(([n, c]) => (c === 1 ? `${bad.find((j) => base(j) === n)!.name} failed` : `${c} ${n}s failed`));
  const text = [...red, ...where].join(', ') || `${done.length} of ${jobs.length} jobs done, the next not started yet`;
  // One job says more by its steps; several, by how many are done.
  if (jobs.length === 1) {
    const s = stepOf(jobs[0]);
    return { stage: 'jobs', short: `step ${s.n}/${s.of}`, text, since, done: s.n - 1, total: s.of, ...(s.name ? { step: s.name } : {}) };
  }
  return { stage: 'jobs', short: `${done.length}/${jobs.length} jobs`, text, since, done: done.length, total: jobs.length };
}

/** The Actions runs a PR's pending checks belong to, by their details links. */
export function pendingRuns(pr: PrSnapshot): number[] {
  const ids = pr.checks
    .filter((c) => c.status === 'pending')
    .map((c) => /\/actions\/runs\/(\d+)\//.exec(c.url ?? '')?.[1])
    .filter(Boolean);
  return [...new Set(ids.map(Number))];
}

interface Watch {
  slug: string;
  as: GithubEnv;
  /** "PR #88", or "" for a landing. */
  what: string;
  runs: number[];
  /** A landing's: its branch, worktree and head commit, and when its CI phase began (its run is found by these). */
  branch?: string;
  cwd?: string;
  sha?: string;
  since?: number;
  /** Run id → its workflow's usual, s (null while unknown). */
  usual: Map<number, number | null>;
  /** Run id → its jobs as last read. */
  jobs: Map<number, Job[]>;
  ended?: number;
  lastAt: number;
  /** An early run (#1905): the next ship's stacked train, tested while the ship ahead is. Its watch stays until land.sh lets it go. */
  early?: boolean;
  /** While its run is queued: how many of the repo's queued runs are older (Josh, 2026-11-11: "Count from GitHub"). */
  ahead?: number;
  /** A scheme ship's (#2600): the ref land.sh pushed (land/<branch>, land/<lane>/<branch>) and the commit it waits on there (sha, short). */
  ref?: string;
}

export interface CiRunsDeps {
  /** Called with a minion whose CI changed, to re-send its row (Waits.check). */
  changed: (ticketId: number) => void;
  get?: GhGet;
  now?: () => number;
  /** A worktree's head commit, or null. */
  head?: (cwd: string) => Promise<string | null>;
  /** The run has a job no machine could take for 10 minutes that hasn't gone to GitHub (the runner pool's fallback, Build 11 P5). */
  machineWait?: (slug: string, runId: number) => boolean;
  /** A queued job's wait in Citadel's runner pool, for a ship's card (#2600). */
  poolWhy?: PoolWhy;
  /** A runner's machine by name (pool-m7-… is machine 7's), for a ship's card. */
  machineOf?: (runner: string) => string | undefined;
}

const run = promisify(execFile);
async function gitHead(cwd: string): Promise<string | null> {
  try {
    return (await run('git', ['rev-parse', 'HEAD'], { cwd, timeout: 15_000 })).stdout.trim() || null;
  } catch {
    return null;
  }
}

/** The CI run each minion waits on, polled from GitHub while in flight. */
export class CiRuns {
  private watches = new Map<number, Watch>();
  private cache = new Map<string, { etag: string | null; body: unknown }>();
  private usuals = new Map<string, { at: number; usual: number | null }>();
  /** Each workflow's jobs' usual lengths in s, by job name: the median over its last five green ship runs, read at most hourly (#2600). */
  private jobUsuals = new Map<string, { at: number; by: Map<string, { usual: number; did: Set<string> }> }>();
  /** Other schemes' ships' CI (#2600), by minion: kept apart from `watches`, which drive minion rows and Citadel's own land line. */
  private shipWatches = new Map<number, Watch>();
  /** Each repo's queued runs, read once a poll while one of its watched runs is queued. */
  private queues = new Map<string, { id: number; created_at: string }[] | null>();
  private shown = new Map<number, string>();
  /** Run id → its suite's test files done, of how many, as its own job last sent them (#1368), and when. */
  private tests = new Map<string, TestCounts & { at: number }>();
  private pauses = new LoginPauses();
  private busy = false;
  private said = new Set<string>();
  private d: CiRunsDeps;
  private get: GhGet;
  constructor(d: CiRunsDeps) {
    this.d = d;
    this.get = d.get ?? ghGet;
  }

  private now = () => (this.d.now ?? Date.now)();

  start() {
    every('ci wait', POLL_MS, () => this.tick());
  }

  /** What the PR watcher saw of a minion's PR: its runs in flight are watched; a closed PR or one without is let go. */
  pr(ticketId: number, slug: string, as: GithubEnv, pr: PrSnapshot | null) {
    const w = this.watches.get(ticketId);
    if (w?.branch) return; // its landing's run says more
    const runs = pr?.state === 'OPEN' ? pendingRuns(pr) : [];
    if (!runs.length) {
      // A run this side saw end stays until KEEP_MS; one the watcher saw end first is over too.
      if (w && (!pr || pr.state !== 'OPEN' || !w.ended)) this.drop(ticketId);
      return;
    }
    // The watcher looks every 2 min, so it may still call a run pending that ended here.
    if (w && runs.every((r) => w.runs.includes(r))) return;
    this.watches.set(ticketId, { slug, as, what: `PR #${pr!.number}`, runs, usual: new Map(), jobs: new Map(), lastAt: 0 });
  }

  /** The minions whose landing waits for CI now, by id: their branch and when that wait began (Waits.poll). */
  landings(slug: string | null, now: Map<number, { branch: string; cwd: string | null; since: number }>) {
    for (const [id, w] of this.watches) if (w.branch && !w.early && !now.has(id)) this.drop(id);
    if (!slug) return;
    for (const [id, { branch, cwd, since }] of now) {
      const w = this.watches.get(id);
      if (!branch || (w?.branch === branch && w.since === since)) continue;
      this.watches.set(id, { slug, as: undefined, what: '', runs: [], branch, cwd: cwd ?? undefined, since, usual: new Map(), jobs: new Map(), lastAt: 0 });
    }
  }

  /** The next ships in line whose stacked early run is going, by minion: their branch, the commit it tests and when it was pushed. One watch each, found by that commit. */
  early(slug: string | null, now: Map<number, { branch: string; top: string; since: number }>) {
    for (const [id, w] of this.watches) if (w.early && (!slug || now.get(id)?.top !== w.sha)) this.drop(id);
    if (!slug) return;
    for (const [id, { branch, top, since }] of now) {
      if (this.watches.has(id)) continue; // a landing's or PR's own watch says more
      this.watches.set(id, { slug, as: undefined, what: '', runs: [], branch, sha: top, since, early: true, usual: new Map(), jobs: new Map(), lastAt: 0 });
    }
  }

  private drop(id: number) {
    this.watches.delete(id);
    this.check(id);
  }

  /** The run a minion's watch follows (a landing's gate run once found), for the land alarm (#561). */
  runOf(ticketId: number): number | null {
    const w = this.watches.get(ticketId);
    return w && !w.early ? (w.runs[0] ?? null) : null; // an early run isn't the landing's gate
  }

  /** A CI job's test file counts while its suite runs (POST /api/ci-tests): its run's watches show them at once. */
  testCounts(repo: string, runId: number, c: TestCounts) {
    // Run ids are unique per repo, not across repos: the key holds both.
    const key = `${repo.toLowerCase()}#${runId}`;
    this.tests.delete(key);
    this.tests.set(key, { ...c, at: this.now() });
    if (this.tests.size > 50) this.tests.delete(this.tests.keys().next().value!);
    for (const [id, w] of this.watches) if (w.slug.toLowerCase() === repo.toLowerCase() && w.runs.includes(runId)) this.check(id);
  }

  /** Where a minion's CI stands, with what it is for ("PR #88", "" for a landing) and the usual length in s. */
  view(ticketId: number): (CiNow & { what: string; usual: number | null; early?: boolean }) | null {
    const w = this.watches.get(ticketId);
    if (!w) return null;
    const c = ciNow([...w.jobs.values()].flat(), !!w.ended);
    if (!c) return null;
    const usuals = [...w.usual.values()].filter((u): u is number => u != null);
    // While its suite runs, the run's test files count instead of its steps: the step's name gives way to them (#1368).
    const t = c.stage === 'jobs' ? w.runs.map((r) => this.tests.get(`${w.slug.toLowerCase()}#${r}`)).find((t) => t && this.now() - t.at < TESTS_FRESH_MS) : undefined;
    if (t) {
      const what = t.rerun ? 'failed files rerun alone' : 'test files';
      Object.assign(c, { step: `${t.done}/${t.total} ${what}`, text: `${c.text} · ${t.done} of ${t.total} ${what}${t.file ? ` · ${t.file}` : ''}`, done: t.done, total: t.total });
      if (t.failed) c.failed = t.failed;
    }
    // Build 11 P5 (spec section 5): "A ship's line shows 'waiting for a machine'".
    if (c.stage === 'queued' && w.runs.some((r) => this.d.machineWait?.(w.slug, r))) Object.assign(c, { short: 'no machine', text: 'waiting for a machine' });
    else if (c.stage === 'queued' && w.ahead != null) {
      c.short = w.ahead ? `${w.ahead} ahead` : 'queued';
      c.text += w.ahead ? `, ${w.ahead} run${w.ahead === 1 ? '' : 's'} ahead` : ', none ahead';
    }
    return { ...c, what: w.what, usual: usuals.length ? Math.max(...usuals) : null, ...(w.early && { early: true }) };
  }

  private check(id: number) {
    const json = JSON.stringify(this.view(id));
    if (this.shown.get(id) === json) return;
    if (json === 'null') this.shown.delete(id);
    else this.shown.set(id, json);
    this.d.changed(id);
  }

  async tick() {
    const now = this.now();
    if (this.busy) return;
    this.busy = true;
    this.queues.clear();
    try {
      const inFlight = [...this.watches.values(), ...this.shipWatches.values()].reduce((n, w) => n + (w.ended ? 0 : Math.max(1, w.runs.length)), 0);
      for (const w of [...this.shipWatches.values()]) {
        if (this.pauses.paused(w.as, now) || (inFlight > BUSY && now - w.lastAt < SLOW_MS)) continue;
        w.lastAt = now;
        await this.pollOne(w);
      }
      for (const [id, w] of [...this.watches]) {
        if (w.ended) {
          if (now - w.ended >= KEEP_MS && !w.early) this.drop(id);
          else if (w.branch && !w.early && !this.pauses.paused(w.as, now) && (await this.reformed(w).catch((err: unknown) => this.failed(w, err)))) w.lastAt = now;
          continue;
        }
        if (this.pauses.paused(w.as, now) || (inFlight > BUSY && now - w.lastAt < SLOW_MS)) continue;
        w.lastAt = now;
        await this.pollOne(w);
        if (this.watches.get(id) === w) this.check(id);
      }
    } finally {
      this.busy = false;
    }
  }

  private async pollOne(w: Watch) {
    await this.poll(w).catch((err: unknown) => this.failed(w, err));
  }

  /** A watch's read failed: GitHub's rate limit pauses the waits read as its login. */
  private failed(w: Watch, err: unknown): false {
    if (isRateLimited(err)) {
      this.pauses.pause(w.as, this.now() + RATE_LIMITED_MS);
      console.error('GitHub rate limit reached; pausing CI waits on that login.');
    } else this.sayOnce(`${w.slug}:${thrown(err).message}`, `CI wait poll of ${w.slug} failed (said once until a restart): ${thrown(err).message ?? err}`);
    return false;
  }

  /** A landing's red run, replaced by a newer one on land/<branch> (a train re-formed after the red): take it up afresh. */
  private async reformed(w: Watch): Promise<boolean> {
    const red = [...w.jobs.values()].flat().some((j) => j.conclusion === 'failure' || j.conclusion === 'cancelled' || j.conclusion === 'timed_out');
    if (!red || !w.runs.length) return false;
    const body: GhRunsBody | null = await this.read(`repos/${w.slug}/actions/workflows/${LAND_WORKFLOW}/runs?per_page=5&branch=${encodeURIComponent(`land/${w.branch}`)}`, w.as);
    const next = (body?.workflow_runs ?? []).find((r) => r.id > w.runs[0] && at(r.created_at) >= w.since! - 60_000);
    if (!next) return false;
    Object.assign(w, { runs: [], jobs: new Map(), usual: new Map(), ended: undefined, ahead: undefined });
    return true;
  }

  private async poll(w: Watch) {
    if (w.ref) {
      // Every poll (an ETag'd 304 while nothing moves): the newest run of each workflow on the commit land.sh waits on,
      // so a second workflow starting later, or land.sh's fresh run of the same commit, replaces what was there.
      const body: GhRunsBody | null = await this.read(`repos/${w.slug}/actions/runs?branch=${encodeURIComponent(w.ref)}&per_page=20`, w.as);
      const newest = new Map<string, number>();
      for (const r of body?.workflow_runs ?? []) if (r.head_sha?.startsWith(w.sha!) && !newest.has(r.path ?? r.name ?? '')) newest.set(r.path ?? r.name ?? '', r.id);
      w.runs = [...newest.values()];
      for (const id of w.jobs.keys()) if (!w.runs.includes(id)) w.jobs.delete(id);
    } else if (w.branch && !w.runs.length) {
      // As land.sh finds it: the newest run of the commit it lands (its worktree's head once past the rebase), which may
      // be an earlier try's. Without the commit, the newest run of the land/<branch> it pushes, since this wait began.
      if (w.sha === undefined) w.sha = (w.cwd && (await (this.d.head ?? gitHead)(w.cwd))) || '';
      const runs = `repos/${w.slug}/actions/workflows/${LAND_WORKFLOW}/runs?per_page=5&`;
      // A red or cancelled run from before this wait is one land.sh replaces with a new run, so it isn't this wait's.
      const fresh = (r: GhRun) => at(r.created_at) >= w.since! - 60_000;
      const bySha = async () => {
        const body: GhRunsBody | null = await this.read(`${runs}head_sha=${w.sha}`, w.as);
        return (body?.workflow_runs ?? []).find((r) => fresh(r) || r.status !== 'completed' || !r.conclusion || r.conclusion === 'success');
      };
      // In a train the run is on the train's top, a descendant of this worktree's head: it is on land/<branch> all the same.
      const byBranch = async () => {
        const body: GhRunsBody | null = await this.read(`${runs}branch=${encodeURIComponent(`${w.early ? 'early' : 'land'}/${w.branch}`)}`, w.as);
        return (body?.workflow_runs ?? []).find(fresh);
      };
      const run = (w.sha && (await bySha())) || (await byBranch());
      if (!run) return;
      w.runs = [run.id]; // its usual is the landing's own CI stage's (Waits)
      w.usual.set(run.id, null);
    }
    let complete = true;
    for (const id of w.runs) {
      const body: { jobs?: Job[] } | null = await this.read(`repos/${w.slug}/actions/runs/${id}/jobs?per_page=100`, w.as);
      if (Array.isArray(body?.jobs)) w.jobs.set(id, body.jobs);
      const jobs = w.jobs.get(id) ?? [];
      if (!w.ref && !w.usual.has(id)) w.usual.set(id, await this.usual(w, id));
      if (w.ref || (w.branch && !w.early)) await this.readJobUsuals(w, id);
      // Jobs that wait on others may not be listed yet, so the run itself says when it's over.
      if (!jobs.length || jobs.some((j) => j.status !== 'completed')) complete = false;
      else if ((await this.read<GhRun>(`repos/${w.slug}/actions/runs/${id}`, w.as))?.status !== 'completed') complete = false;
    }
    const c = ciNow([...w.jobs.values()].flat(), false);
    if (w.ref) return; // a ship's watch lasts as long as its landing waits on CI: ships() lets it go
    w.ahead = c?.stage === 'queued' ? await this.ahead(w, c.since) : undefined;
    if (complete) {
      w.ended = this.now();
      for (const id of w.runs) this.cache.delete(`repos/${w.slug}/actions/runs/${id}/jobs?per_page=100`);
    }
  }

  /**
   * How many of the repo's queued runs are older than this one: its runners are the repo's own, so other repos'
   * runs don't hold them. shortcut: counts runs, not jobs, and every queued workflow whatever its runner labels;
   * count queued jobs by label if a repo's workflows come to use different runners.
   */
  private async ahead(w: Watch, since: number): Promise<number | undefined> {
    let runs = this.queues.get(w.slug);
    if (runs === undefined) {
      try {
        const body: GhRunsBody | null = await this.read(`repos/${w.slug}/actions/runs?status=queued&per_page=100`, w.as);
        runs = body?.workflow_runs ?? [];
        // More than one page: the oldest may be missing, so no count rather than a wrong one.
        if ((body?.total_count ?? 0) > runs!.length) runs = null;
      } catch (err) {
        if (isRateLimited(err)) throw err;
        runs = null;
      }
      this.queues.set(w.slug, runs!);
    }
    if (!runs) return undefined; // "queued" alone
    const mine = runs!.filter((r) => w.runs.includes(r.id)).map((r) => at(r.created_at));
    const from = mine.length ? Math.min(...mine) : since;
    return runs!.filter((r) => !w.runs.includes(r.id) && at(r.created_at) < from).length;
  }

  /** The median length of a run's workflow's last five green runs, s; the workflow's read at most hourly. */
  private async usual(w: Watch, runId: number): Promise<number | null> {
    let body: GhRunsBody | null,
      key = '';
    try {
      const workflow = (await this.read<GhRun>(`repos/${w.slug}/actions/runs/${runId}`, w.as))?.workflow_id;
      if (!workflow) return null;
      key = `${w.slug}:${workflow}`;
      const had = this.usuals.get(key);
      if (had && this.now() - had.at < USUAL_MS) return had.usual;
      body = await this.read(`repos/${w.slug}/actions/workflows/${workflow}/runs?status=success&per_page=5`, w.as);
    } catch (err) {
      if (isRateLimited(err)) throw err;
      return null; // the run still shows, with elapsed alone
    }
    const took = (body?.workflow_runs ?? []).map((r) => (at(r.updated_at) - at(r.created_at)) / 1000).filter((s: number) => s > 0);
    const usual = median(took.map(Math.round));
    this.usuals.set(key, { at: this.now(), usual });
    return usual;
  }

  /** The run's workflow's jobs' usual lengths (s, by job name), from its last five green ship runs' jobs, by `workedUsuals`, read at most hourly. */
  private async readJobUsuals(w: Watch, runId: number): Promise<void> {
    try {
      const path = `repos/${w.slug}/actions/runs/${runId}`;
      // The run's workflow never changes: once read, no call per poll.
      const workflow = ((this.cache.get(path)?.body as GhRun | null | undefined) ?? (await this.read<GhRun>(path, w.as)))?.workflow_id;
      if (!workflow) return;
      const key = `${w.slug}:${workflow}`;
      const had = this.jobUsuals.get(key);
      if (had && this.now() - had.at < USUAL_MS) return;
      this.jobUsuals.set(key, { at: this.now(), by: had?.by ?? new Map() }); // one read an hour, even when it fails
      // A ship's own green runs (land/**): on main a repo's jobs may skip their work on a commit that already passed (Peek's
      // test jobs take 14 s there), which would make every ship's job look stalled. Any green run when no ship's is listed.
      const body: GhRunsBody | null = await this.read(`repos/${w.slug}/actions/workflows/${workflow}/runs?status=success&per_page=30`, w.as);
      const all = body?.workflow_runs ?? [];
      const ships = all.filter((r) => r.head_branch?.startsWith('land/'));
      const runs: { run: { id: number; status: string }; all: Job[] }[] = [];
      for (const r of (ships.length ? ships : all).slice(0, 5)) {
        const jobs = (await this.read<{ jobs?: Job[] }>(`repos/${w.slug}/actions/runs/${r.id}/jobs?per_page=100`, w.as))?.jobs ?? [];
        runs.push({ run: { id: r.id, status: 'completed' }, all: jobs });
      }
      this.jobUsuals.set(key, { at: this.now(), by: workedUsuals(runs) });
    } catch (err) {
      if (isRateLimited(err)) throw err; // the jobs still show, with elapsed alone
    }
  }

  /** A job's usual length in s, by its run's workflow (null while unknown). */
  private jobUsual(w: Watch, job: Job): number | null {
    const workflow = (this.cache.get(`repos/${w.slug}/actions/runs/${job.run_id}`)?.body as GhRun | null | undefined)?.workflow_id;
    const u = workflow ? this.jobUsuals.get(`${w.slug}:${workflow}`)?.by.get(job.name) : undefined;
    const doing = ((job.steps ?? []) as { name: string; status?: string; conclusion?: string | null }[]).filter((x) => x.status === 'in_progress' || x.conclusion === 'success');
    return u && !doing.some((x) => !u.did.has(x.name)) ? u.usual : null; // a step no kept run did: no usual
  }

  /**
   * Which ships of other schemes wait on CI (#2600), by minion: the repo, the ref land.sh pushed and the commit it named
   * ("waiting for CI on <sha> (origin's <ref>)"). One watch each, let go once it isn't listed (its landing moved on).
   */
  ships(now: Map<number, { slug: string; as: GithubEnv; ref: string; sha: string }>) {
    for (const [id, w] of this.shipWatches) {
      const n = now.get(id);
      if (!n || n.ref !== w.ref || n.sha !== w.sha || n.slug !== w.slug) this.shipWatches.delete(id);
    }
    for (const [id, s] of now) if (!this.shipWatches.has(id)) this.shipWatches.set(id, { slug: s.slug, as: s.as, what: '', runs: [], ref: s.ref, sha: s.sha, since: this.now(), usual: new Map(), jobs: new Map(), lastAt: 0 });
  }

  /** The refs ships wait on CI for, with when each wait began and the runs found for it so far: the runner pool's backup's known refs (#2638). */
  known(): KnownRef[] {
    const out: KnownRef[] = [];
    for (const [minion, w] of [...this.watches, ...this.shipWatches]) {
      const ref = w.ref ?? (w.branch ? `${w.early ? 'early' : 'land'}/${w.branch}` : null);
      if (ref && w.since !== undefined && w.ended === undefined) out.push({ repo: w.slug.toLowerCase(), ref, since: w.since, minion, runs: [...w.runs], open: w.runs.filter((r) => !w.jobs.get(r)?.every((j) => j.status === 'completed')) });
    }
    return out;
  }

  /** A ship's CI for its Releases card (#2600): another scheme's ship's runs, or Citadel's own landing's; null before its run is found. */
  shipCi(ticketId: number): ShipCi | null {
    const w = this.shipWatches.get(ticketId) ?? this.watches.get(ticketId);
    if (!w || (!w.ref && (!w.branch || w.early)) || !w.runs.length) return null;
    const jobs = w.runs.flatMap((r) => w.jobs.get(r) ?? []);
    return {
      runs: w.runs.map((id) => ({ id, url: `https://github.com/${w.slug}/actions/runs/${id}` })),
      jobs: shipJobs(w.slug, jobs, (j) => this.jobUsual(w, j), this.now(), this.d.poolWhy, this.d.machineOf),
    };
  }

  /** A GitHub answer's body, from cache on a 304; anything but a 200 or 304 throws. */
  private async read<T>(path: string, as: GithubEnv): Promise<T | null> {
    const had = this.cache.get(path);
    const r = await this.get(path, had?.etag ?? null, as);
    if (r.status === 304 && had) return had.body as T | null;
    if (r.status === 200) {
      this.cache.set(path, { etag: r.etag, body: r.body });
      if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value!);
      return r.body as T | null;
    }
    if (rateLimited(r)) throw Object.assign(new Error('rate limited'), { rateLimited: true });
    throw new Error(`GitHub answered ${r.status} for ${path}`);
  }

  private sayOnce(key: string, text: string) {
    if (this.said.has(key)) return;
    this.said.add(key);
    console.warn(text);
  }
}
