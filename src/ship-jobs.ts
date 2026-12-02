// A ship's CI run as the Releases card's Ship stage shows it (#2600): each job with its step underway, the machine it
// runs on, how long it has run against its usual, and a job waiting for a machine said as such. A stalled job (well past
// its usual, or stuck on one step) reads apart from a slow one that still moves. Pure: CiRuns (src/ci-wait.ts) reads
// the jobs from GitHub, this says what they mean. A branch's own run in flight (main's, a CI package's CI stage, #2603)
// lists its jobs the same way (mainCi).
import type { Job, Run } from './ci-health.ts';
import { median } from './stats.ts';

/** Past its usual by this much and twice its usual: stalled, not slow. */
export const STALL_OVER_MS = 10 * 60_000;
/** One step underway this long (or the job's whole usual, if longer): stalled. With no usual known, STEP_ALONE_MS. */
export const STEP_STALL_MS = 15 * 60_000;
export const STEP_ALONE_MS = 30 * 60_000;
/** Started but no step past "Set up job" this long: stalled (the runner took it and does nothing, land.sh's CI_STARVE). */
export const SETUP_STALL_MS = 5 * 60_000;

/** Why a queued job waits, from Citadel's runner pool (its line) or the fallback; null when the pool doesn't know it. */
export type PoolWhy = (repo: string, job: { id: number; run: number }) => { why: string | null; machine: string | null; starting: boolean; none: boolean } | null;

export interface ShipJob {
  name: string;
  state: 'running' | 'queued' | 'passed' | 'failed';
  /** The step underway (or next) of how many, while it runs. */
  step?: { n: number; of: number; name: string };
  /** Where it runs: the machine's name, or the runner's when it isn't one of Citadel's. */
  machine?: string;
  /** When it started (queued: when it was queued), ms. */
  since: number;
  ended?: number;
  /** Its usual length, s: the median of its last green runs. Null when not known. */
  usual: number | null;
  /** A running job: moving within its usual (ok), past it but moving (slow), or stalled. */
  pace?: 'ok' | 'slow' | 'stalled';
  /** Slow or stalled: why, in words. Queued: what it waits for. */
  why?: string;
  /** Queued: no machine can take it at all (not just busy). */
  none?: boolean;
  url?: string;
}

export interface ShipCi {
  runs: { id: number; url: string }[];
  jobs: ShipJob[];
}

interface Step {
  name: string;
  status?: string;
  conclusion?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
}
const at = (s: string | null | undefined) => (s ? Date.parse(s) : NaN);
const mins = (ms: number) => (ms < 60_000 ? 'under 1m' : `${Math.round(ms / 60_000)}m`);

/** A running job's step underway (or the next one), of how many, and since when it is on it. */
function stepNow(j: Job): { n: number; of: number; name: string; since: number } {
  const steps = (j.steps ?? []) as Step[];
  let i = steps.findIndex((s) => s.status === 'in_progress');
  if (i < 0) i = Math.min(steps.filter((s) => s.status === 'completed').length, Math.max(0, steps.length - 1));
  const s = steps[i];
  const since = at(s?.started_at) || at(steps[i - 1]?.completed_at) || at(j.started_at) || at(j.created_at);
  return { n: i + 1, of: steps.length, name: s?.name ?? '', since };
}

/**
 * How a running job is doing. Stalled when it has run twice its usual and at least 10 min past it, when one step has
 * run 15 min or its whole usual (whichever is longer; 30 min with no usual), or when it has sat in "Set up job" 5 min.
 * Slow when it is past its usual and none of those. Else ok.
 */
export function pace(elapsed: number, usual: number | null, step: { n: number; name: string; since: number }, now: number): { pace: 'ok' | 'slow' | 'stalled'; why?: string } {
  const u = usual == null ? null : usual * 1000;
  const on = now - step.since;
  if ((step.n <= 1 || /^set up job$/i.test(step.name)) && elapsed >= SETUP_STALL_MS) return { pace: 'stalled', why: `no step has run in ${mins(elapsed)}` };
  if (u != null && elapsed >= 2 * u && elapsed - u >= STALL_OVER_MS) return { pace: 'stalled', why: `${mins(elapsed - u)} past its usual ${mins(u)}` };
  const stepLimit = u == null ? STEP_ALONE_MS : Math.max(STEP_STALL_MS, u);
  if (on >= stepLimit) return { pace: 'stalled', why: `on one step for ${mins(on)}` };
  if (u != null && elapsed > u) return { pace: 'slow', why: `${mins(elapsed - u)} past its usual ${mins(u)}, still moving` };
  return { pace: 'ok' };
}

/** A ship's runs' jobs as the card shows them: running ones first (stalled before slow before ok), then waiting, then finished. Skipped jobs never ran, so they're left out. */
export function shipJobs(repo: string, jobs: Job[], usual: (job: Job) => number | null, now: number, poolWhy?: PoolWhy, machineOf?: (runner: string) => string | undefined): ShipJob[] {
  const out: ShipJob[] = [];
  for (const j of jobs) {
    if (j.conclusion === 'skipped') continue;
    const u = usual(j);
    const base = { name: j.name, usual: u, ...((j as { html_url?: string }).html_url ? { url: (j as { html_url?: string }).html_url } : {}) };
    if (j.status === 'completed') {
      const ok = j.conclusion === 'success' || j.conclusion === 'neutral';
      out.push({ ...base, state: ok ? 'passed' : 'failed', since: at(j.started_at) || at(j.created_at), ...(at(j.completed_at) ? { ended: at(j.completed_at) } : {}) });
    } else if (j.status === 'in_progress') {
      const s = stepNow(j);
      const since = at(j.started_at) || at(j.created_at);
      const p = pace(now - since, u, s, now);
      out.push({ ...base, state: 'running', since, ...(s.of ? { step: { n: s.n, of: s.of, name: s.name } } : {}), ...(j.runner_name ? { machine: machineOf?.(j.runner_name) ?? j.runner_name } : {}), pace: p.pace, ...(p.why ? { why: p.why } : {}) });
    } else {
      const pool = poolWhy?.(repo, { id: j.id, run: j.run_id }) ?? null;
      const why = pool?.none ? 'no machine can take it' : pool?.starting && pool.machine ? `a runner is starting on ${pool.machine}` : pool?.why ? `waiting for ${pool.why.replace(/^waiting (for )?/, '')}` : j.status === 'waiting' ? 'held for an approval' : 'waiting for a runner';
      out.push({ ...base, state: 'queued', since: at(j.created_at), why, ...(pool?.none ? { none: true } : {}) });
    }
  }
  const rank = (j: ShipJob) => (j.state === 'running' ? (j.pace === 'stalled' ? 0 : j.pace === 'slow' ? 1 : 2) : j.state === 'queued' ? 3 : j.state === 'failed' ? 4 : 5);
  return out
    .map((j, i) => [j, i] as const)
    .sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1])
    .map(([j]) => j);
}

/** The card's one line for a ship's CI: "CI: 3 of 8 jobs done · test 2 looks stalled", the running ones by name and step. */
export function shipCiText(ci: ShipCi): string {
  const { jobs } = ci;
  if (!jobs.length) return 'CI: its run has started, no job yet';
  const done = jobs.filter((j) => j.state === 'passed' || j.state === 'failed').length;
  const failed = jobs.filter((j) => j.state === 'failed').map((j) => j.name);
  if (done === jobs.length) return failed.length ? `CI failed in ${failed.join(', ')}` : 'CI passed: going onto main';
  const running = jobs.filter((j) => j.state === 'running');
  const queued = jobs.filter((j) => j.state === 'queued');
  const parts = [`${done} of ${jobs.length} jobs done`];
  if (failed.length) parts.push(`${failed.join(', ')} failed`);
  const stalled = running.filter((j) => j.pace === 'stalled');
  if (stalled.length) parts.push(`${stalled.map((j) => j.name).join(', ')} ${stalled.length === 1 ? 'looks' : 'look'} stalled`);
  const moving = running.filter((j) => j.pace !== 'stalled');
  if (moving.length) parts.push(moving.map((j) => (j.step ? `${j.name} step ${j.step.n}/${j.step.of}` : `${j.name} starting`)).join(', '));
  const none = queued.filter((j) => j.none).length;
  if (none) parts.push(`${none} with no machine`);
  if (queued.length > none) parts.push(`${queued.length - none} waiting`);
  return `CI: ${parts.join(' · ')}`;
}

/** How many of a branch's newest finished runs `workedUsuals` looks through, and how many runs that did their work it takes. */
const WORKED_SCAN = 20;
const WORKED_TAKE = 5;

/** A run with every job it has, as the Releases readers keep them (src/release-readers.ts RunJobs). */
type RunWithJobs = { run: Pick<Run, 'id' | 'status'>; all?: Job[] };

/**
 * Each job's usual length on a branch, s, by name (#2603): the median of its newest green runs that did their work. A
 * repo's job may skip its work on main when its commit already passed as a ship (Peek's test jobs take 14 s there): such
 * a run skipped a step that another green run of the same job ran, so it is left out. A job with no green run in the
 * newest WORKED_SCAN finished runs has no usual. `did`: the steps those runs did, so a job in flight doing a step none of
 * them did (every run in the window skipped its work) is judged by no usual, not by the light runs' seconds.
 */
export function workedUsuals(runs: RunWithJobs[]): Map<string, { usual: number; did: Set<string> }> {
  const took = new Map<string, { s: number; skipped: string[] }[]>();
  const ran = new Map<string, Set<string>>();
  for (const r of runs.filter((x) => x.run.status === 'completed' && x.all).slice(0, WORKED_SCAN)) {
    for (const j of r.all!) {
      const s = (at(j.completed_at) - at(j.started_at)) / 1000;
      if (j.conclusion !== 'success' || !(s > 0)) continue;
      const steps = (j.steps ?? []) as Step[];
      const did = ran.get(j.name) ?? new Set<string>();
      for (const x of steps) if (x.conclusion === 'success') did.add(x.name);
      ran.set(j.name, did);
      took.set(j.name, [...(took.get(j.name) ?? []), { s, skipped: steps.flatMap((x) => (x.conclusion === 'skipped' ? [x.name] : [])) }]);
    }
  }
  const out = new Map<string, { usual: number; did: Set<string> }>();
  for (const [name, list] of took) {
    const did = ran.get(name)!;
    const u = median(
      list
        .filter((t) => !t.skipped.some((x) => did.has(x)))
        .slice(0, WORKED_TAKE)
        .map((t) => t.s),
    );
    if (u != null) out.set(name, { usual: Math.round(u), did });
  }
  return out;
}

/** A branch's run in flight as its Releases card's job list (#2603, the Ship stage's list): null before the run lists a job. `runs`: the branch's newest runs, for usuals. */
export function mainCi(slug: string, r: RunWithJobs, runs: RunWithJobs[], now: number, poolWhy?: PoolWhy, machineOf?: (runner: string) => string | undefined): ShipCi | null {
  if (!r.all?.length) return null;
  const worked = workedUsuals(runs);
  const usual = (j: Job) => {
    const w = worked.get(j.name);
    const doing = ((j.steps ?? []) as Step[]).filter((x) => x.status === 'in_progress' || x.conclusion === 'success');
    return w && !doing.some((x) => !w.did.has(x.name)) ? w.usual : null;
  };
  const jobs = shipJobs(slug, r.all, usual, now, poolWhy, machineOf);
  return jobs.length ? { runs: [{ id: r.run.id, url: `https://github.com/${slug}/actions/runs/${r.run.id}` }], jobs } : null;
}
