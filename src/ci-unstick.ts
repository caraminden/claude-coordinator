// #2582: a run GitHub leaves `pending` though nothing holds its concurrency group (Peek's main desktop run 46726867362
// sat so 35+ min on Dec 1, holding a PC release) is cancelled and started again. Peek Auras' Taskmaster, for Cara
// (2026-12-01): "When a run has stayed GitHub-pending for ~10 min and no run in its concurrency group is in progress, cancel
// it and re-dispatch the workflow on the same ref (or card the scheme if it can't)". Peek #1159 proved the by-hand fix:
// cancel, then a fresh run left pending at once. CI health (src/ci-health.ts) calls this each poll, for every scheme.
//
// Started again by a re-run of the same run (its commit, event and id kept, so a release page waiting on that commit
// still finds it); a re-run GitHub refuses falls back to a workflow_dispatch on its branch. A run that can't be started
// again, or whose re-run sits pending again, becomes a CI problem that rings the scheme's people and wakes its Taskmaster once.
//
// Each new run that sticks is restarted too, up to PER_HOUR an hour per workflow and branch (#2655; Peek Auras'
// Taskmaster, for Cara, 2026-12-03: "say up to 3 per workflow per hour, and only ring people when one fails or the limit
// is hit"). The next one in that hour is told, not cancelled, so nothing loops.
//
// A run whose own job is queued for a self-hosted machine isn't stuck, whatever its status says, nor is one behind it: GitHub
// has let it go and hands the job to any runner that comes, so the runner pool starts one (#3117). All 28 runs restarted
// from Dec 22 to 29 were such a run or waited behind one, because the pool refused it a runner. Only when GitHub gave the job
// to none of POOL.untakenAfter runners is that run, the one holding the group, restarted.
import { setTimeout as sleep } from 'node:timers/promises';
import type { Problem } from './ci-problems.ts';
import type { GhBody, Run } from './ci-view.ts';
import type { Store } from './db.ts';
import { thrown } from './thrown.ts';

/** How long a run sits pending before it counts as stuck (a starting number, from the ask). */
export const STUCK_MS = 10 * 60_000;
/** How long its group must have been free: GitHub starts a held run seconds after the run before it ends, so a fresher end is GitHub about to. */
export const FREE_MS = 3 * 60_000;
/** Stuck runs restarted per workflow and branch within AGAIN_MS; one more is told instead. */
export const PER_HOUR = 3;
export const AGAIN_MS = 60 * 60_000;
/** A cancel GitHub hasn't finished in this long is given up on. */
const CANCEL_MS = 10 * 60_000;
/** Records are kept this long (CI health reads a day of runs). */
const KEEP_MS = 2 * 24 * 3600_000;
/** A ship's runs (land/, and an early next train's) are left alone: tools/land/ci.sh waits on them and reads a cancel as a verdict. Its own limits move a run nobody starts to the desktop or perigee. */
export const SHIP_RUN = /^(?:land|early)\//;
/** Statuses of a run that holds its group: everything but finished and held. */
const GOING = ['in_progress', 'queued', 'waiting', 'requested'];

/** One stuck run and what was done about it, kept per scheme. */
export interface Unstuck {
  run: number;
  workflow: number;
  name: string;
  branch: string;
  sha: string;
  /** When it was found stuck and cancelled (or told, for `failed` with no cancel). */
  at: number;
  /** cancelled: waiting for GitHub to finish the cancel; rerun / dispatched: started again; failed: told to people; moved: GitHub started it first. */
  step: 'cancelled' | 'rerun' | 'dispatched' | 'failed' | 'moved';
  /** The attempt a re-run or dispatch was asked for on: a restart can't have heard the answer, so the next look checks. */
  asking?: number;
  why?: string;
  /** Told because PER_HOUR was hit: never cancelled, so it doesn't count toward it. */
  limited?: true;
}

export interface UnstickDeps {
  /** A GitHub GET's body; throws when GitHub doesn't answer, null for a 403 or 404. */
  read: <T>(path: string) => Promise<T | null>;
  post: (path: string, fields?: Record<string, string>) => Promise<{ status: number }>;
  /** Keep the records: called before each POST, so a restart never cancels or re-runs twice. */
  save: (records: Unstuck[]) => void;
  /** Each step, findable (a `ci-unstick` health event and the server log). */
  log: (line: string) => void;
  /** Runs whose queued job GitHub gave to none of the runners the pool started for it (src/runner-pool.ts untaken). */
  untaken?: () => number[];
  /** Waits between looks at a cancel; a no-op in tests. */
  wait?: (ms: number) => Promise<void>;
}

const at = (iso: string | undefined) => Date.parse(iso ?? '') || 0;
const sameGroup = (a: Run, b: Run, perRef: boolean) => a.workflow_id === b.workflow_id && (!perRef || a.head_branch === b.head_branch);

/** A workflow file's top-level concurrency group as written; null when it has none. */
export function groupOf(yml: string | null): string | null {
  const line = /^concurrency:[ \t]*(.*)$/m.exec(yml ?? '');
  if (!line) return null;
  return line[1].trim() || (/^concurrency:[^\n]*\n(?:[ \t]+[^\n]*\n)*?[ \t]+group:[ \t]*([^\n]+)/m.exec(yml ?? '')?.[1] ?? '');
}

/** A run's workflow file at its commit, or null when it can't be read. */
export async function workflowYml(slug: string, r: Run, read: UnstickDeps['read']): Promise<string | null> {
  const file = r.path ? await read<GhBody>(`repos/${slug}/contents/${r.path.split('@')[0]}?ref=${encodeURIComponent(r.head_sha)}`).catch(() => null) : null;
  return typeof file?.content === 'string' ? Buffer.from(file.content, 'base64').toString() : null;
}

/** A run's jobs, by a fresh read. */
const jobsOf = async (slug: string, run: number, read: UnstickDeps['read']) => (await read<GhBody>(`repos/${slug}/actions/runs/${run}/jobs?per_page=100`))?.jobs ?? [];

/**
 * Whether another run holds a run's concurrency group (its workflow file's, null when unread), by fresh reads: one going,
 * or one GitHub still calls pending though it has jobs (#3117: a run the group holds back has none). `polled`: runs already
 * in hand, for a pending one GitHub's filtered list leaves out (#2629).
 */
export async function groupBusy(slug: string, r: Run, yml: string | null, read: UnstickDeps['read'], polled: Run[] = []): Promise<boolean> {
  const inStatus = async (s: string) => ((await read<GhBody>(`repos/${slug}/actions/workflows/${r.workflow_id}/runs?status=${s}&per_page=100`))?.workflow_runs ?? []).concat(polled.filter((x) => x.status === s));
  const perRef = groupPerRef(yml);
  const kin = (x: Run) => x.id !== r.id && sameGroup(x, r, perRef);
  const pending = await inStatus('pending'); // read first, so one that starts meanwhile is seen going (#3118)
  for (const s of GOING) if ((await inStatus(s)).some(kin)) return true;
  // With no top-level group, a job its own job-level group holds (it reads pending) keeps no other run waiting.
  const grouped = yml === null || groupOf(yml) !== null;
  for (const id of new Set(pending.filter(kin).map((x) => x.id))) if ((await jobsOf(slug, id, read)).some((j) => grouped || j.status !== 'pending')) return true;
  return false;
}

/**
 * Whether a workflow file's top-level concurrency group names the ref (`desktop-${{ github.ref }}`): then a run's group
 * is its workflow and branch. Anything else (a fixed name, a conditional, no top-level group, a file that can't be read) is read as
 * the whole workflow, the narrower call: a run going on any branch keeps it held.
 */
export function groupPerRef(yml: string | null): boolean {
  const group = groupOf(yml);
  if (!group) return false;
  // A conditional (Citadel's own tests.yml: a ref for some branches, else 'citadel-off-land' for all) may fall back to a fixed name.
  if (/&&|\|\||\?|\bcase\(|\bstartsWith\(|\bcontains\(/.test(group)) return false;
  return /github\.(?:ref|head_ref|ref_name|sha|run_id)\b|github\.event\.pull_request/.test(group);
}

/**
 * The runs pending past STUCK_MS that may be stuck, from a poll's runs (newest first, any branch): not a ship's, not
 * done already, with no run of their workflow going in the list, nothing newer on their branch, and nothing in their
 * workflow ended within FREE_MS. The group's own file and fresh reads settle it (unstick). `untaken`: runs whose job GitHub
 * won't hand out, which hold back the newer ones (#3117).
 */
export function stuckRuns(runs: Run[], records: Unstuck[], now: number, untaken: ReadonlySet<number> = new Set()): Run[] {
  const done = new Set(records.map((r) => r.run));
  return runs.filter((r) => {
    if (r.status !== 'pending' || done.has(r.id) || SHIP_RUN.test(r.head_branch ?? '') || now - at(r.created_at) < STUCK_MS) return false;
    const kin = runs.filter((x) => x.id !== r.id && x.workflow_id === r.workflow_id);
    // A newer run on its branch replaced it, or is about to: GitHub's own to sort out.
    if (!untaken.has(r.id) && kin.some((x) => x.head_branch === r.head_branch && (at(x.created_at) > at(r.created_at) || x.id > r.id))) return false;
    if (kin.some((x) => GOING.includes(x.status))) return false;
    return !kin.some((x) => x.status === 'completed' && now - at(x.updated_at ?? x.created_at) < FREE_MS);
  });
}

/**
 * Whether a run pending past the wait is held for good reason: its own job is queued for a self-hosted machine, which the
 * runner pool gives it unless GitHub handed it to none of them (`untaken`, #3117), or has just started, or another run holds its group.
 */
async function held(slug: string, r: Run, runs: Run[], read: UnstickDeps['read'], untaken: ReadonlySet<number>): Promise<boolean> {
  if ((await jobsOf(slug, r.id, read)).some((j) => j.status === 'in_progress' || (j.status === 'queued' && !untaken.has(r.id) && j.labels?.includes('self-hosted')))) return true;
  return groupBusy(slug, r, await workflowYml(slug, r, read), read, runs);
}

/** Each poll: carry on with the runs found stuck before, then deal with newly stuck ones. Returns the records, to keep. */
export async function unstick(slug: string, runs: Run[], had: Unstuck[], now: number, deps: UnstickDeps): Promise<Unstuck[]> {
  const records = had.filter((r) => now - r.at < KEEP_MS);
  const save = () => deps.save(records);
  // Pending past the wait with its group free, by the poll's list alone (a re-run keeps its run's created_at).
  const untaken = new Set(deps.untaken?.());
  const stuckNow = new Map(stuckRuns(runs, [], now, untaken).map((r) => [r.id, r]));
  for (const rec of records) {
    // Saved while asking: if the run is as it was, with nothing newer, a restart lost the request. Told, never asked twice.
    if (rec.asking !== undefined) {
      const r = await deps.read<Run>(`repos/${slug}/actions/runs/${rec.run}`).catch(() => null);
      if (!r) continue;
      const lost = r.status === 'completed' && r.conclusion === 'cancelled' && (r.run_attempt ?? 1) === rec.asking && !runs.some((x) => x.workflow_id === rec.workflow && x.head_branch === rec.branch && x.id > rec.run);
      delete rec.asking;
      if (lost) fail(rec, 'a restart came while Citadel was starting it again', deps, save);
      else save();
    } else if (rec.step === 'cancelled') await restart(slug, rec, now, deps, save);
    // Its re-run sits pending again past the wait: told, never cancelled twice.
    else if (rec.step === 'rerun' && now - rec.at >= STUCK_MS) {
      const r = stuckNow.get(rec.run);
      if (r && !(await held(slug, r, runs, deps.read, untaken))) fail(rec, 'its re-run sat pending again', deps, save);
    }
  }
  for (const r of stuckRuns(runs, records, now, untaken)) {
    const rec: Unstuck = { run: r.id, workflow: r.workflow_id, name: r.name, branch: r.head_branch, sha: r.head_sha, at: now, step: 'cancelled' };
    // Fresh reads: the poll's list holds 50 runs, and the run may have started since.
    const fresh = await deps.read<Run>(`repos/${slug}/actions/runs/${r.id}`);
    if (fresh?.status !== 'pending') continue;
    if (await held(slug, r, runs, deps.read, untaken)) continue;
    records.push(rec);
    // PER_HOUR already this hour on this workflow and branch: something GitHub-side keeps doing it.
    if (records.filter((x) => x !== rec && x.workflow === rec.workflow && x.branch === rec.branch && x.step !== 'moved' && !x.limited && now - x.at < AGAIN_MS).length >= PER_HOUR) {
      rec.limited = true;
      fail(rec, `the limit of ${PER_HOUR} restarts an hour was hit: another run of ${rec.name} on ${rec.branch} stuck`, deps, save);
      continue;
    }
    save(); // before the cancel, so a restart can't cancel twice
    let status: number;
    try {
      status = (await deps.post(`repos/${slug}/actions/runs/${r.id}/cancel`)).status;
    } catch (err) {
      status = 0;
      rec.why = String(thrown(err).message ?? err).slice(0, 200);
    }
    if (status < 200 || status >= 300) {
      // GitHub may have started it between the reads and the cancel.
      const now2 = await deps.read<Run>(`repos/${slug}/actions/runs/${r.id}`).catch(() => null);
      if (now2 && now2.status !== 'pending') {
        rec.step = 'moved';
        save();
        continue;
      }
      fail(rec, `GitHub refused to cancel it (${status ? `HTTP ${status}` : rec.why})`, deps, save);
      continue;
    }
    deps.log(`cancelled run ${r.id} (${r.name} on ${r.head_branch}, ${r.head_sha.slice(0, 7)}): pending ${Math.round((now - at(r.created_at)) / 60_000)} min with its concurrency group free`);
    await restart(slug, rec, now, deps, save);
  }
  return records;
}

/** A cancelled run, started again once GitHub has finished the cancel: re-run, else dispatched on its branch, else told. */
async function restart(slug: string, rec: Unstuck, now: number, deps: UnstickDeps, save: () => void) {
  let done: Run | null = null;
  for (let i = 0; i < 5 && !done; i++) {
    if (i) await (deps.wait ?? ((ms) => sleep(ms, undefined, { ref: false })))(3000);
    const r = await deps.read<Run>(`repos/${slug}/actions/runs/${rec.run}`).catch(() => null);
    if (r?.status === 'completed') done = r;
  }
  if (!done) {
    if (now - rec.at >= CANCEL_MS) fail(rec, "GitHub didn't finish cancelling it", deps, save);
    return; // the next poll looks again
  }
  rec.step = 'rerun';
  rec.asking = done.run_attempt ?? 1;
  save(); // before the re-run, so a restart can't start it twice
  const rerun = await deps.post(`repos/${slug}/actions/runs/${rec.run}/rerun`).catch(() => ({ status: 0 }));
  if (rerun.status >= 200 && rerun.status < 300) {
    delete rec.asking;
    deps.log(`re-ran run ${rec.run} (${rec.name} on ${rec.branch})`);
    return;
  }
  rec.step = 'dispatched';
  save();
  const sent = await deps.post(`repos/${slug}/actions/workflows/${rec.workflow}/dispatches`, { ref: rec.branch }).catch(() => ({ status: 0 }));
  delete rec.asking;
  if (sent.status >= 200 && sent.status < 300) {
    deps.log(`GitHub refused to re-run run ${rec.run} (HTTP ${rerun.status}); started ${rec.name} on ${rec.branch} again by workflow_dispatch`);
    return;
  }
  fail(rec, `GitHub refused both a re-run (HTTP ${rerun.status}) and a workflow_dispatch on ${rec.branch} (HTTP ${sent.status}${sent.status === 422 ? ': it may have no workflow_dispatch trigger' : ''})`, deps, save);
}

function fail(rec: Unstuck, why: string, deps: UnstickDeps, save: () => void) {
  rec.step = 'failed';
  rec.why = why;
  save();
  deps.log(`run ${rec.run} (${rec.name} on ${rec.branch}) is stuck pending and Citadel couldn't start it again: ${why}`);
}

/**
 * The runs Citadel couldn't start again, while they still wait (pending, or left cancelled) with nothing newer on their
 * branch (a newer one pending behind one still pending is held by it, #3117): each rings the scheme's people and wakes its Taskmaster once, as it opens.
 */
export function unstuckProblems(scheme: string, records: Unstuck[], runs: Run[]): Problem[] {
  return records.flatMap((rec) => {
    const r = runs.find((x) => x.id === rec.run);
    if (rec.step !== 'failed' || !r || !(r.status === 'pending' || r.conclusion === 'cancelled')) return [];
    if (runs.some((x) => x.workflow_id === rec.workflow && x.head_branch === rec.branch && x.id !== rec.run && at(x.created_at) > at(r.created_at) && !(r.status === 'pending' && x.status === 'pending'))) return [];
    return [
      {
        key: `unstick:${rec.run}`,
        title: `CI: run ${rec.run} (${rec.name} on ${rec.branch}) sat pending on GitHub with its concurrency group free, and Citadel couldn't start it again`,
        why: rec.why,
        fix: `start it by hand: \`gh run rerun ${rec.run}\` (cancel it first if it still waits), or cancel it and \`gh workflow run\` ${rec.name} on ${rec.branch}`,
        plain: { what: `${scheme}'s ${rec.name} run on ${rec.branch} is stuck waiting on GitHub and needs a restart by hand`, next: `${r.status === 'pending' ? 'Cancel it, then re-run' : 'Re-run'} it on GitHub; this clears once it runs or a newer run on ${rec.branch} starts` },
      },
    ];
  });
}

/** One scheme's poll (CI health): its records kept in a setting, each step a `ci-unstick` health event; the problems to raise. */
export async function unstickScheme(store: Pick<Store, 'getSetting' | 'setSetting' | 'addHealthEvent'>, p: { id: number; name: string }, slug: string, runs: Run[], now: number, io: Pick<UnstickDeps, 'read' | 'post' | 'untaken'>): Promise<Problem[]> {
  const key = `ci-unstick:${p.id}`;
  const log = (line: string) => {
    console.log(`CI unstick: ${p.name}: ${line}`);
    store.addHealthEvent('ci-unstick', now, null, `${p.name}: ${line}`);
  };
  const records = await unstick(slug, runs, store.getSetting<Unstuck[]>(key) ?? [], now, { ...io, log, save: (r) => store.setSetting(key, r) });
  return unstuckProblems(p.name, records, runs);
}
