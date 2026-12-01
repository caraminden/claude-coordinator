// The CI tools a Windows CI PC's runner agent installs (#2529, #2576). Citadel asks by itself when the PC lends CI to a
// scheme whose picked tools it said it lacks (Cara, 2026-12-01, on "machines install their schemes' tools": "Yes, every
// machine, by itself"; `auto`), and when the PC's owner presses Install C++ Build Tools on its CI card (#2529; Cara,
// 2026-11-30: "Why cant this be done automatically like the rest of the setup is supposed to be??"; `ask`). The ask goes to
// the PC's Windows runner agent, which runs each tool's installer as SYSTEM (so no UAC prompt) and tells Citadel how it goes
// (public/tool-install.mjs ToolInstall): every minute while it runs, then done or failed. Kept in memory only: an agent says
// it again as it reconnects to a restarted Citadel.
import { cleanFound, type ToolId, type ToolsFound } from './ci-tools.ts';

/** An install ask its agent never took reads failed after this; a running one whose agent went quiet (it says so every minute), after QUIET_MS. */
const ASK_MS = 2 * 60_000;
const QUIET_MS = 5 * 60_000;
/** Citadel's own ask isn't made again for the same tools this long after one failed: long enough for a person to read why on the CI page, short enough that a passing outage doesn't leave a PC bare for long. */
export const RETRY_MS = 3_600_000;
const AGAIN_MS = 10 * 60_000;
const INSTALLABLE = new Set<ToolId>(['msvc', 'dotnet-8', 'godot-4.7.2-mono']);

/** A Windows PC's CI tools install, as the CI card and the scheme's CI page show it. */
export type ToolInstallState = { state: 'asked' | 'running' | 'done' | 'failed'; since: number; tools: ToolId[]; at?: number; why?: string };

/**
 * What Citadel asks a PC to install by itself: the tools its lent schemes need on Windows that its agent said it lacks.
 * A scheme's picks (the GPU aside: no installer gives one) and MSVC for a Rust scheme (its Windows builds link with it, #2390).
 * A tool the agent hasn't said either way isn't asked for: an agent from before the look says nothing.
 */
export function toInstall(found: ToolsFound | null, schemes: readonly { rust: boolean; tools: readonly ToolId[] }[]): ToolId[] {
  const want = new Set(schemes.flatMap((s) => [...s.tools, ...(s.rust ? (['msvc'] as const) : [])]));
  return [...INSTALLABLE].filter((t) => want.has(t) && found?.[t] === false);
}

export class ToolInstalls {
  private installs = new Map<number, ToolInstallState & { heard: number }>();
  private readonly agents: ReadonlyMap<string, { res: { write: (chunk: string) => unknown } }>;
  private readonly words: Map<number, boolean>;
  private readonly changed: () => void;
  /**
   * `agents` are the connected runner agents by `<machine id>:<os>` (MachineRelay runnerAgents); `words` each agent's MSVC word
   * (MachineRelay runnerMsvc, from its load samples), which an install's end updates at once; `changed` redraws the pages.
   */
  constructor(agents: ToolInstalls['agents'], words: Map<number, boolean>, changed: () => void) {
    this.agents = agents;
    this.words = words;
    this.changed = changed;
  }

  /** A Windows runner agent's row on the Machines page: its MSVC word (#2390) and this install. */
  row(machineId: number) {
    return { msvc: this.words.get(machineId) ?? null, tools_install: this.view(machineId) };
  }

  /** An ask, the owner's click's or Citadel's own. A string says why not; one already asked or running is the same ask. */
  ask(machineId: number, tools: readonly ToolId[], now = Date.now()): ToolInstallState | string {
    const was = this.view(machineId, now);
    if (was && (was.state === 'asked' || was.state === 'running')) return was;
    const want = tools.filter((t) => INSTALLABLE.has(t) && !(t === 'msvc' && this.words.get(machineId) === true));
    if (!want.length) return tools.includes('msvc') ? 'That PC already has the C++ Build Tools' : 'Nothing there to install';
    const agent = this.agents.get(`${machineId}:windows`)?.res;
    if (!agent) return 'No Windows CI runner agent is connected on that PC';
    agent.write(`data: ${JSON.stringify({ tools_install: want })}\n\n`);
    this.installs.set(machineId, { state: 'asked', since: now, tools: want, heard: now });
    this.changed();
    return { state: 'asked', since: now, tools: want };
  }

  /**
   * Citadel's own ask, each look at the pool: the tools `toInstall` says the PC lacks, unless an install is under way or
   * ended for the same tools lately. Null when it asked nothing.
   */
  auto(machineId: number, missing: readonly ToolId[], now = Date.now()): ToolInstallState | null {
    if (!missing.length || !this.agents.has(`${machineId}:windows`)) return null;
    const was = this.view(machineId, now);
    if (was?.state === 'asked' || was?.state === 'running') return null;
    // After one ended for the same tools: a failure the agent told waits RETRY_MS; one it never told (not taken, gone quiet), or
    // a done whose found word the next sample brings, waits AGAIN_MS.
    const wait = was?.state === 'failed' && was.at !== undefined ? RETRY_MS : AGAIN_MS;
    if (was && missing.every((t) => was.tools.includes(t)) && now - (was.at ?? was.since) < wait) return null;
    const r = this.ask(machineId, missing, now);
    return typeof r === 'string' ? null : r;
  }

  /** The agent's word on it; false when the body doesn't read. */
  note(machineId: number, body: Record<string, unknown>, now = Date.now()): boolean {
    const { state, since, at, why, tools, found } = body ?? {};
    if (state !== 'running' && state !== 'done' && state !== 'failed') return false;
    if (typeof since !== 'number' || !Number.isFinite(since)) return false;
    this.installs.set(machineId, {
      state,
      since,
      heard: now,
      tools: Array.isArray(tools) ? tools.filter((t): t is ToolId => INSTALLABLE.has(t)) : [],
      ...(typeof at === 'number' && Number.isFinite(at) ? { at } : {}),
      ...(typeof why === 'string' && why ? { why: why.slice(0, 300) } : {}),
    });
    // MSVC's word at once, so the pool sends Rust builds without waiting for the next probe; the rest come with the next sample.
    const msvc = cleanFound(found)?.msvc;
    if (msvc !== undefined) this.words.set(machineId, msvc);
    this.changed();
    return true;
  }

  /** Where it stands: an ask the agent never took, or a run it stopped telling of, reads failed with what to do. */
  view(machineId: number, now = Date.now()): ToolInstallState | null {
    const s = this.installs.get(machineId);
    if (!s) return null;
    const { heard, ...shown } = s;
    if (s.state === 'asked' && now - heard > ASK_MS) return { state: 'failed', since: s.since, tools: s.tools, why: "the PC's runner agent didn't take the ask (it may have been updating itself); Citadel asks again later" };
    if (s.state === 'running' && now - heard > QUIET_MS) return { state: 'failed', since: s.since, tools: s.tools, why: 'the runner agent stopped telling Citadel how it goes (it restarted or went offline); if the install finished, Citadel sees the tools within 10 minutes' };
    return shown;
  }
}
