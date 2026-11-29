// Why each running CI job runs (#2340, Cara 2026-11-28: "why is it using all the runners?"): the page said the bare minion
// title of a main commit, so five runners read "#1000 Close compliance check gaps" for a minion that had shipped and
// closed. A job on main after a ship is an after-ship check for that commit's minion; a pull request's is a PR check; a
// second run of the same job on the same commit is a duplicate (the Windows duplicate itself is #2334's). Citadel's words
// only: GitHub says nothing of why.

import { asleepRunners } from './ci-problems.ts';
import { type CiView, poolMachineName } from './ci-view.ts';
import { asleepWait } from './waits-on.ts';

export type WhyKind = 'after-ship' | 'pr' | 'duplicate' | 'scheduled' | 'by-hand' | 'branch';

export interface CiWhy {
  kind: WhyKind;
  /** The row's words: "after-ship check on main · for #1000's commit (shipped, closed)". */
  text: string;
  /** The minion it is for, when one is known. */
  minion?: number;
}

export interface WhyJob {
  name: string;
  run: number;
  workflow?: string;
  sha?: string;
  branch?: string;
  event?: string;
  minion?: number | null;
}

/** What the page knows of a minion: whether it has closed. */
export type MinionState = (n: number) => 'open' | 'closed' | undefined;

/**
 * Each running job's why, by the job's index. A job whose twin (same job, same commit, an earlier run) is running too is
 * the duplicate: the later run. `main` is the scheme's default branch.
 */
export function whyOfRunning(jobs: readonly WhyJob[], main: string, state: MinionState): CiWhy[] {
  const key = (j: WhyJob) => `${j.workflow ?? ''}\u0000${j.name}\u0000${j.sha ?? ''}`;
  const first = new Map<string, number>();
  for (const j of jobs) if (j.sha && (first.get(key(j)) ?? Infinity) > j.run) first.set(key(j), j.run);
  return jobs.map((j) => {
    const m = j.minion ?? undefined;
    const twin = j.sha ? first.get(key(j)) : undefined;
    if (twin !== undefined && twin !== j.run) return { kind: 'duplicate', text: `duplicate of run ${twin}: the same job on the same commit${m ? `, for #${m}` : ''}`, ...(m && { minion: m }) };
    if (j.event === 'pull_request') return { kind: 'pr', text: `PR check${j.branch ? ` on ${j.branch}` : ''}${m ? ` · for #${m}` : ''}`, ...(m && { minion: m }) };
    if (j.event === 'schedule') return { kind: 'scheduled', text: 'scheduled check' };
    if (j.event === 'workflow_dispatch') return { kind: 'by-hand', text: `run by hand${j.branch ? ` on ${j.branch}` : ''}${m ? ` · for #${m}` : ''}`, ...(m && { minion: m }) };
    if (j.branch === main) {
      const s = m ? state(m) : undefined;
      return { kind: 'after-ship', text: `after-ship check on ${main}${m ? ` · for #${m}'s commit (shipped${s === 'closed' ? ', closed' : ''})` : ''}`, ...(m && { minion: m }) };
    }
    return { kind: 'branch', text: `check on ${j.branch ?? 'a branch'}${m ? ` · for #${m}` : ''}`, ...(m && { minion: m }) };
  });
}

/** The section's counts: "4 after-ship checks · 1 duplicate". */
export function whyCounts(whys: readonly { kind: WhyKind }[]): string {
  const words: Record<WhyKind, [string, string]> = {
    'after-ship': ['after-ship check', 'after-ship checks'],
    pr: ['PR check', 'PR checks'],
    duplicate: ['duplicate', 'duplicates'],
    scheduled: ['scheduled check', 'scheduled checks'],
    'by-hand': ['run by hand', 'runs by hand'],
    branch: ['branch check', 'branch checks'],
  };
  return (Object.keys(words) as WhyKind[])
    .map((k) => [k, whys.filter((w) => w.kind === k).length] as const)
    .filter(([, n]) => n)
    .map(([k, n]) => `${n} ${words[k][n === 1 ? 0 : 1]}`)
    .join(' · ');
}

/**
 * A view's running jobs with who they are for, the machine of a runner-pool one and why they run, and the counts line for
 * the section's summary: "4 after-ship checks · 1 duplicate".
 */
export function runningWhy<W>(view: Pick<CiView, 'branch' | 'running'>, who: (j: NonNullable<CiView['running']>[number]) => W, store: Parameters<typeof minionState>[0] & { getMachine(id: number): { name: string } | undefined }, projectId: number) {
  const jobs = (view.running ?? []).map((j) => ({ ...j, who: who(j), machine: poolMachineName(j.runner, (m) => store.getMachine(m)?.name) }));
  const whys = whyOfRunning(jobs, view.branch, minionState(store, projectId));
  return { running: jobs.map((j, i) => ({ ...j, why: whys[i] })), whySummary: whyCounts(whys) };
}

/** The runners with the asleep ones marked (#2239: a PC's agent keeps them asleep on Citadel's plan), each with its on-purpose wait (#2340) since it went offline. */
export const sleepers = <R extends { name: string; status: string; offlineSince: number | null }>(runners: R[], slept: Parameters<typeof asleepRunners>[1], at: number) => {
  const asleep = asleepRunners(runners, slept);
  return runners.map((r) => (asleep.has(r.name) ? { ...r, asleep: true as const, waitsOn: asleepWait(r.offlineSince ?? at) } : r));
};

/** A scheme's minions' state for the page: whether the minion a commit is for has closed (read now, so it is never stale). */
export const minionState =
  (store: { getTicketByNumber(projectId: number, n: number): { status: string } | undefined }, projectId: number): MinionState =>
  (n) => {
    const t = store.getTicketByNumber(projectId, n);
    return t ? (t.status === 'closed' ? 'closed' : 'open') : undefined;
  };
