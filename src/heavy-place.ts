// Heavy jobs' sizes, and the room asks of Windows test runs on a PC (Build 7 M6c, #2120). The label handout that once
// placed heavy CI jobs on a chosen PC is retired (Build 11 P7, #2426): the runner pool places every CI job by its size
// (src/runner-pool.ts), a heavy one by its `citadel-heavy-<kind>` label.
// Windows test runs aren't CI jobs: the PC's agent asks for them itself (agentAsk, from public/machine-agent.mjs), and
// they start late where they are after HEAVY_WAIT_MS, since a workspace's checkout is on that one PC.

/** Heavy jobs' sizes in threads when they don't say (an APK or desktop build 8, a Windows test run or a GPU job 4). */
export const HEAVY = { apk: 8, desktop: 8, windows: 4, gpu: 4 } as const;
/** A Windows test run that has waited this long starts anyway. */
export const HEAVY_WAIT_MS = 30 * 60_000;

/** The label a heavy job asks for, then its kind. */
export const HEAVY_LABEL = 'citadel-heavy-';
/** Threads each kind holds: the spec's (an APK or desktop build 8), and a full suite as a ship's run (6). An unknown kind counts as a build. */
export const HEAVY_SIZES: Record<string, number> = { apk: HEAVY.apk, desktop: HEAVY.desktop, suite: 6 };
/** A Windows test run's lease: its agent asks again about every minute while it waits or runs. */
export const AGENT_LEASE_MS = 3 * 60_000;

/** The heavy label among a job's labels, and its kind; null for a job that asks for none. */
export function heavyKind(labels: readonly string[]): { label: string; kind: string } | null {
  const label = labels.map((l) => l.toLowerCase()).find((l) => l.startsWith(HEAVY_LABEL) && l.length > HEAVY_LABEL.length);
  return label ? { label, kind: label.slice(HEAVY_LABEL.length) } : null;
}

export interface HeavyDeps {
  /** Whether a job of `size` threads fits on the PC now, as the scheduler counts its room (src/sched-gate.ts); null: no such place, or it hasn't said its threads. `ticket`: the minion whose Windows run asks: its own screen there takes none of it (#3062). */
  fits(machineId: number, size: number, ticket?: number | null): boolean | null;
  /** The minion whose Windows test run this job on a PC is; null: not known. */
  owner(machineId: number, key: string): number | null;
  /** The PCs lending the repo's scheme CI now with no ship's tests on them and no CI job waiting for them. */
  quiet(repo: string): number[];
  now(): number;
  log?: (line: string) => void;
}

/** A Windows test run on a PC, waiting or running. */
export interface AgentJob {
  machine: number;
  /** Its minion, kept from the first ask that knew it: its turn may end before the PC answers its run_task (#3062). */
  ticket: number | null;
  /** What its owner reads: the command's own words, from the agent. */
  label: string;
  since: number;
  /** When it was told to start; null while it waits. */
  startedAt: number | null;
  /** It lets go unless its agent asks again by then. */
  until: number;
}

export class HeavyPlacer {
  private d: HeavyDeps;
  private runs = new Map<string, AgentJob>();

  constructor(d: HeavyDeps) {
    this.d = d;
  }

  /** Whether a quiet PC lending the repo CI has room for a full suite now (citadel-cloud's first place, #2200: "No overload machines that are running time sensitive jobs"). */
  room(repo: string): boolean {
    return this.d.quiet(repo).some((id) => this.d.fits(id, HEAVY_SIZES.suite) === true);
  }

  /** The Windows test runs on a PC, oldest first. */
  on(machineId: number): readonly AgentJob[] {
    return [...this.runs.values()].filter((r) => r.machine === machineId).sort((a, b) => a.since - b.since);
  }

  /**
   * A Windows test run on a PC asks for its size (its agent, with the PC's token): 'start', 'late' (it waited
   * HEAVY_WAIT_MS) or 'wait' (ask again within AGENT_LEASE_MS). Each ask while it runs renews its lease.
   * `running`: the run is already going, so it counts as started even where a restart forgot it (#2884).
   */
  agentAsk(machineId: number, key: string, label: string, running = false): 'start' | 'late' | 'wait' {
    const k = agentKey(machineId, key);
    const now = this.d.now();
    const run = this.runs.get(k) ?? { machine: machineId, ticket: null, label, since: now, startedAt: null, until: 0 };
    run.until = now + AGENT_LEASE_MS;
    run.ticket ??= this.d.owner(machineId, key);
    this.runs.set(k, run);
    if (running) run.startedAt ??= now;
    if (run.startedAt !== null) return 'start';
    // One that asked before it and still waits there goes first, however much is free: it starts on its own next ask.
    const behind = this.on(machineId).some((r) => r !== run && r.startedAt === null && r.since < run.since);
    const fits = !behind && (this.d.fits(machineId, HEAVY.windows, run.ticket) ?? true);
    const late = now - run.since >= HEAVY_WAIT_MS;
    if (!fits && !late) return 'wait';
    run.startedAt = now;
    return fits ? 'start' : 'late';
  }

  agentDone(machineId: number, key: string) {
    this.runs.delete(agentKey(machineId, key));
  }

  /** Runs whose lease ended (their agent stopped asking: it crashed, or went away) give their room back. */
  expire() {
    const now = this.d.now();
    for (const [k, r] of this.runs) {
      if (r.until > now) continue;
      this.runs.delete(k);
      this.d.log?.(`Heavy jobs: a Windows test run on machine ${r.machine} let go of its room: its agent stopped asking for ${AGENT_LEASE_MS / 60_000} min`);
    }
  }
}

const agentKey = (machineId: number, key: string) => `${machineId}:${key}`;
