// The C++ Build Tools install a Windows CI PC's owner asks for on its CI card (#2529; Cara, 2026-11-30: "Why cant this be
// done automatically like the rest of the setup is supposed to be??"). The click is sent to the PC's Windows runner agent,
// which runs tools/ci-runner/install-msvc.ps1 as SYSTEM (so no UAC prompt) and tells Citadel how it goes
// (public/runner-agent.mjs MsvcInstall): every minute while it runs, then done or failed. Kept in memory only: an agent says
// it again as it reconnects to a restarted Citadel.

/** An install ask its agent never took reads failed after this; a running one whose agent went quiet (it says so every minute), after QUIET_MS. */
const ASK_MS = 2 * 60_000;
const QUIET_MS = 5 * 60_000;

/** A Windows PC's C++ Build Tools install, as the CI card shows it. */
export type MsvcInstallState = { state: 'asked' | 'running' | 'done' | 'failed'; since: number; at?: number; why?: string };

export class MsvcInstalls {
  private installs = new Map<number, MsvcInstallState & { heard: number }>();
  private readonly agents: ReadonlyMap<string, { res: { write: (chunk: string) => unknown } }>;
  private readonly words: Map<number, boolean>;
  private readonly changed: () => void;
  /**
   * `agents` are the connected runner agents by `<machine id>:<os>` (MachineRelay runnerAgents); `words` each agent's MSVC word
   * (MachineRelay runnerMsvc, from its load samples), which an install's end updates at once; `changed` redraws the pages.
   */
  constructor(agents: MsvcInstalls['agents'], words: Map<number, boolean>, changed: () => void) {
    this.agents = agents;
    this.words = words;
    this.changed = changed;
  }

  /** A Windows runner agent's row on the Machines page: its MSVC word (#2390) and this install. */
  row(machineId: number) {
    return { msvc: this.words.get(machineId) ?? null, msvc_install: this.view(machineId) };
  }

  /** The owner's click. A string says why not; one already asked or running is the same ask. */
  ask(machineId: number, now = Date.now()): MsvcInstallState | string {
    const was = this.view(machineId, now);
    if (was && (was.state === 'asked' || was.state === 'running')) return was;
    if (this.words.get(machineId) === true) return 'That PC already has the C++ Build Tools';
    const agent = this.agents.get(`${machineId}:windows`)?.res;
    if (!agent) return 'No Windows CI runner agent is connected on that PC';
    agent.write(`data: ${JSON.stringify({ msvc_install: true })}\n\n`);
    this.installs.set(machineId, { state: 'asked', since: now, heard: now });
    this.changed();
    return { state: 'asked', since: now };
  }

  /** The agent's word on it; false when the body doesn't read. */
  note(machineId: number, body: Record<string, unknown>, now = Date.now()): boolean {
    const { state, since, at, why, msvc } = body ?? {};
    if (state !== 'running' && state !== 'done' && state !== 'failed') return false;
    if (typeof since !== 'number' || !Number.isFinite(since)) return false;
    this.installs.set(machineId, {
      state,
      since,
      heard: now,
      ...(typeof at === 'number' && Number.isFinite(at) ? { at } : {}),
      ...(typeof why === 'string' && why ? { why: why.slice(0, 300) } : {}),
    });
    if (typeof msvc === 'boolean') this.words.set(machineId, msvc);
    this.changed();
    return true;
  }

  /** Where it stands: an ask the agent never took, or a run it stopped telling of, reads failed with what to do. */
  view(machineId: number, now = Date.now()): MsvcInstallState | null {
    const s = this.installs.get(machineId);
    if (!s) return null;
    const { heard, ...shown } = s;
    if (s.state === 'asked' && now - heard > ASK_MS) return { state: 'failed', since: s.since, why: "the PC's runner agent didn't take the ask (it may have been updating itself); press Install again" };
    if (s.state === 'running' && now - heard > QUIET_MS) return { state: 'failed', since: s.since, why: 'the runner agent stopped telling Citadel how it goes (it restarted or went offline); if the install finished, Citadel sees the C++ tools within 10 minutes, or press Install again' };
    return shown;
  }
}
