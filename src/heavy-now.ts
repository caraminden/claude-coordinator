// What heavy jobs each place holds or has waiting now, for the Workers tile (#2109): perigee's from citadel-heavy's slot
// and wait files, a machine's from its Builds and GPU jobs and its Windows test runs.
import { schemeOfWho, type AppOwners } from './host-load.ts';
import { type AgentJob, HEAVY } from './heavy-place.ts';
import type { MachineJob } from './db.ts';
import type { HeavyJobs } from './waits.ts';

export interface HeavyNowJob {
  /** '' for a Windows test run, which names itself. */
  scheme: string;
  what: string;
  /** Its size on the machine; perigee's slot jobs carry none. */
  threads: number | null;
  /** What it waits on; null while it runs. */
  waiting: string | null;
}

export interface HeavyNow {
  /** perigee's heavy slots and their line. */
  home: HeavyNowJob[];
  machines: { id: number; name: string; jobs: HeavyNowJob[] }[];
}

/** citadel-heavy's wait reasons, said on a row. */
const LINE: Record<string, string> = { line: 'in line', slots: 'all slots busy', load: 'perigee is busy', memory: 'short on memory', first: 'a deploy goes first', sched: 'waiting for room on perigee' };

export interface HeavyNowInput {
  perigee: HeavyJobs;
  owners?: AppOwners;
  machines: { id: number; name: string }[];
  /** Builds and GPU jobs queued or started (a paused one too). */
  jobs: MachineJob[];
  /** Its Windows test runs, waiting or running (HeavyPlacer.on). */
  windows: (machineId: number) => readonly AgentJob[];
  /** Why a queued job waits (MachineJobs.waits). */
  waits: (job: MachineJob) => string | null;
  scheme: (projectId: number) => string;
  /** A hidden scheme's machine job says nothing of it: its command is its people's (/api/machines/:id/jobs). */
  canSee: (projectId: number) => boolean;
  /** The machine is the viewer's, or they are an admin: only then are its other jobs' own labels theirs to read. */
  owns: (machineId: number) => boolean;
}

export function heavyNow(i: HeavyNowInput): HeavyNow {
  const slot = (who: string, what: string, waiting: string | null): HeavyNowJob => ({ scheme: schemeOfWho(who, i.owners), what, threads: null, waiting });
  const home = [
    ...i.perigee.holders.map((j) => slot(j.who, j.what, null)),
    // 'ease' is a nested session claude-pace holds, no heavy job.
    ...i.perigee.waiters.filter((j) => j.reason !== 'ease').map((j) => slot(j.who, j.what, LINE[j.reason ?? ''] ?? 'in line')),
  ];
  const threads = (j: MachineJob) => Number((JSON.parse(j.kind) as { threads?: number }).threads) || null;
  const named = (j: MachineJob, what: string) => (i.canSee(j.project_id) ? { scheme: i.scheme(j.project_id), what } : { scheme: '', what: "Another scheme's job" });
  const machines = i.machines.flatMap(({ id, name }) => {
    const builds = i.jobs.filter((j) => j.machine_id === id && j.go === 'builds').map((j): HeavyNowJob => ({ ...named(j, j.reason), threads: threads(j), waiting: j.state === 'queued' ? ((w) => (w?.startsWith('machine ') ? w : 'no room yet'))(i.waits(j)) : null }));
    // A GPU job with its go: running, or waiting only for its size (one held by job hours or its place in the queue isn't waiting for room).
    const gpus = i.jobs
      .filter((j) => j.machine_id === id && j.go !== null && j.go !== 'builds' && (j.state !== 'queued' || i.waits(j) === null))
      .map((j): HeavyNowJob => ({ ...named(j, `${j.kind_name} (GPU job)`), threads: HEAVY.gpu, waiting: j.state === 'queued' ? 'no room yet' : j.state === 'paused' ? 'paused' : null }));
    const tests = i.windows(id).map((r): HeavyNowJob => ({ scheme: '', what: i.owns(id) ? r.label : 'Another machine job', threads: HEAVY.windows, waiting: r.startedAt === null ? 'no room yet' : null }));
    const jobs = [...builds, ...gpus, ...tests].sort((a, b) => Number(a.waiting !== null) - Number(b.waiting !== null));
    return jobs.length ? [{ id, name, jobs }] : [];
  });
  return { home, machines };
}
