// Heavy jobs' sizes, and the room asks of Windows test runs on a PC (Build 7 M6c, #2120). The label handout that once
// placed heavy CI jobs on a chosen PC is retired (Build 11 P7, #2426): the runner pool places every CI job by its size
// (src/runner-pool.ts), a heavy one by its `citadel-heavy-<kind>` label.
// Windows test runs aren't CI jobs: the PC's agent asks for them itself (agentAsk, from public/machine-agent.mjs), and
// they start late where they are after HEAVY_WAIT_MS, since a workspace's checkout is on that one PC.
import { HEAVY, type MachineBalancer } from './machine-balancer.ts';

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
  balancer: Pick<MachineBalancer, 'ask' | 'release' | 'room'>;
  /** The PCs that lend the repo's scheme CI now, with a balancer plan there. */
  machines(repo: string): { id: number }[];
  now(): number;
  log?: (line: string) => void;
}

interface AgentJob {
  machine: number;
  until: number;
}

export class HeavyPlacer {
  private d: HeavyDeps;
  private agentJobs = new Map<string, AgentJob>();

  constructor(d: HeavyDeps) {
    this.d = d;
  }

  private say(line: string) {
    this.d.log?.(`Heavy jobs: ${line}`);
  }

  /** Whether a PC lending the repo CI has room for a full suite now, with no ship or CI waiting there (citadel-cloud's first place, #2200). */
  room(repo: string): boolean {
    return this.d.machines(repo).some((m) => this.d.balancer.room(m.id, HEAVY_SIZES.suite));
  }

  /**
   * A Windows test run on a PC asks for its size (its agent, with the PC's token): 'start', 'late' (it waited
   * HEAVY_WAIT_MS) or 'wait' (ask again within AGENT_LEASE_MS; meanwhile no new turn starts there). Each ask while it runs
   * renews its lease.
   */
  agentAsk(machineId: number, key: string, label: string): 'start' | 'late' | 'wait' {
    const k = agentKey(machineId, key);
    this.agentJobs.set(k, { machine: machineId, until: this.d.now() + AGENT_LEASE_MS });
    return this.d.balancer.ask(machineId, { key: k, label, size: HEAVY.windows });
  }

  agentDone(machineId: number, key: string) {
    const k = agentKey(machineId, key);
    this.agentJobs.delete(k);
    this.d.balancer.release(machineId, k, null);
  }

  /** Agent jobs whose lease ended (their agent stopped asking: it crashed, or went away) give their room back. */
  expire() {
    const now = this.d.now();
    for (const [k, j] of this.agentJobs) {
      if (j.until > now) continue;
      this.agentJobs.delete(k);
      this.d.balancer.release(j.machine, k, null);
      this.say(`a Windows test run on machine ${j.machine} let go of its room: its agent stopped asking for ${AGENT_LEASE_MS / 60_000} min`);
    }
  }
}

// A trailing ';' so one key never starts another (MachineBalancer.release matches by prefix).
const agentKey = (machineId: number, key: string) => `win:${machineId}:${key};`;
