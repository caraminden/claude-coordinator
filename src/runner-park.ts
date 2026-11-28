// One-click undo for a scheme's move to the runner pool (Plot 11 P6; Cara, 2026-11-28, approved "One-click undo for a
// scheme's move to the runner pool: its old runners stay installed but parked until the move passes"). Switching a scheme
// onto the pool parks its standing runners instead of taking them off: their custom labels on GitHub become
// `citadel-parked` alone, so no job of the scheme's matches them, and the labels they had are written down here first.
// Switching it off puts the labels back, and the runners take the scheme's jobs again at once. "Remove them for good"
// (keep) after the move passes lets src/ci-auto.ts remove() take them off the way it always did.
//  - Written down before GitHub is asked, read fresh each time (a handover's two servers), so a restart picks up where it was.
//  - A label something else puts back on a parked runner (src/runner-cap.ts) is written down too and taken off again.
//  - Only runners this parked count as gone for the pool: one it couldn't park yet still holds the scheme's jobs.
// It asks with the scheme owner's login, as Citadel's other runner work does (src/ci-runner.ts).
import { ONE_JOB_RUNNER, roleLabels, type Listed, type RunnerTokens } from './ci-runner.ts';
import type { Project, Store } from './db.ts';
import { every, type Job } from './every.ts';
import { thrown } from './thrown.ts';

/** A parked runner's one custom label: no workflow asks for it. */
export const PARK_LABEL = 'citadel-parked';
export const RUNNER_PARK_POLL_MS = 60_000;
/** GitHub's own labels (read-only): they stay on a runner whatever its custom labels are. */
const DEFAULT_LABELS = new Set(['self-hosted', 'windows', 'linux', 'macos', 'x64', 'x86', 'arm', 'arm64']);

interface Parked {
  id: number;
  name: string;
  /** The custom labels it had, to put back. */
  labels: string[];
  /** GitHub took `citadel-parked` as its only custom label. */
  done: boolean;
}
export interface ParkState {
  runners: Parked[];
  /** The move passed: the runners stay parked until remove() has them off, then this is forgotten. */
  kept?: boolean;
  /** A whole pass parked every runner GitHub listed: until then the pool holds the scheme's jobs, and it can't be kept. */
  passed?: boolean;
  /** Switched off: when a pass last put labels back. A pass a poll later that finds nothing to put back ends it (a handover's late park is caught). */
  back?: number | false;
  /** The last thing GitHub refused, for the CI page; cleared by a pass that went through. */
  error?: string | null;
}

export const parkKey = (scheme: number) => `ci_park:${scheme}`;
const custom = (x: Listed) => x.labels.filter((l) => !DEFAULT_LABELS.has(l.toLowerCase()));

export interface ParkDeps {
  store: Pick<Store, 'getSetting' | 'setSetting' | 'deleteSetting' | 'listProjects'>;
  tokens: Pick<RunnerTokens, 'listed' | 'setLabels'>;
  /** The scheme is on the runner pool now (src/runner-pool.ts poolOn). */
  pooled: (scheme: number) => boolean;
  log?: (line: string) => void;
  now?: () => number;
}

export class RunnerPark {
  private d: ParkDeps;
  private busy = false;
  private job: Job | null = null;
  private now: () => number;

  constructor(d: ParkDeps) {
    this.d = d;
    this.now = d.now ?? Date.now;
  }

  start() {
    this.job ??= every('runner park', RUNNER_PARK_POLL_MS, () => this.tick(), 20_000);
  }

  stop() {
    this.job?.stop();
    this.job = null;
  }

  state(scheme: number): ParkState | null {
    return this.d.store.getSetting<ParkState>(parkKey(scheme));
  }

  /** The switch went on: its standing runners are parked from the next pass, not taken off. */
  begin(scheme: number) {
    if (!this.state(scheme)) this.d.store.setSetting(parkKey(scheme), { runners: [] } satisfies ParkState);
  }

  /** The move passed: remove() takes the parked runners off from now on. False with nothing parked, or before a whole pass parked them all. */
  keep(scheme: number): boolean {
    const s = this.state(scheme);
    if (!s?.passed || s.runners.some((r) => !r.done)) return false;
    this.d.store.setSetting(parkKey(scheme), { ...s, kept: true });
    return true;
  }

  /** On trial: its old runners stay installed (remove() leaves them), and switching off puts them back. */
  trial(scheme: number): boolean {
    const s = this.state(scheme);
    return !!s && !s.kept;
  }

  /** Whether this holds the scheme's runners at all (on trial, kept and not yet off, or being put back): the label caps leave it alone. */
  holds(scheme: number): boolean {
    return !!this.state(scheme);
  }

  /** The names of its runners GitHub has parked: the pool counts them as gone. */
  parked(scheme: number): Set<string> {
    return new Set((this.state(scheme)?.runners ?? []).filter((r) => r.done).map((r) => r.name));
  }

  /** What the pool still waits on before it starts the scheme's jobs: runners not parked yet, or no whole pass since the switch. */
  unparked(scheme: number): string[] {
    const s = this.state(scheme);
    if (!s) return [];
    return [...s.runners.filter((r) => !r.done).map((r) => `${r.name} on GitHub, not parked yet`), ...(s.passed ? [] : ['its old runners, being parked'])];
  }

  /** What holds a parked scheme's jobs off the pool (src/runner-pool.ts standing): the runners not parked yet, and any GitHub lists that this didn't park. */
  waitsOn(scheme: number, registered: Iterable<string>): string[] {
    const parked = this.parked(scheme);
    return [...this.unparked(scheme), ...[...registered].filter((n) => !parked.has(n)).map((n) => `${n} on GitHub`)];
  }

  /** Whether that runner is one this holds parked, with `label` (or one of its role labels) among those it took off: remove-runner may take it off (src/ci-runner.ts unregister). */
  owes(id: number, label: string): boolean {
    // The same rule as unregister's own label check: the label, or its check runner's.
    const ok = [label, roleLabels('check', label)[0]];
    return this.d.store.listProjects().some((p) => this.state(p.id)?.runners.some((r) => r.id === id && r.labels.some((l) => ok.includes(l))));
  }

  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const p of this.d.store.listProjects()) {
        if (!this.state(p.id)) continue;
        // Read once: a switch flipped mid-pass is the next pass's to act on.
        const on = this.d.pooled(p.id);
        try {
          await (on ? this.park(p) : this.putBack(p));
          this.save(p.id, on ? { error: null, passed: true, back: false } : { error: null });
        } catch (err) {
          const error = thrown(err).message;
          this.save(p.id, { error });
          (this.d.log ?? console.error)(`Runner park: ${p.name}: ${error}`);
        }
      }
    } finally {
      this.busy = false;
    }
  }

  private save(scheme: number, change: Partial<ParkState>) {
    const s = this.state(scheme);
    if (s) this.d.store.setSetting(parkKey(scheme), { ...s, ...change });
  }

  private put(scheme: number, r: Parked) {
    const s = this.state(scheme);
    if (s) this.save(scheme, { runners: [...s.runners.filter((x) => x.id !== r.id), r] });
  }

  private async park(p: Project) {
    // shortcut: listed() reads GitHub's first page (100 runners); page it when a scheme nears that many.
    const listed = (await this.d.tokens.listed(p)).filter((x) => !ONE_JOB_RUNNER.test(x.name));
    // One GitHub no longer lists is gone (removed, or deleted while being parked): nothing to put back, nothing to wait on.
    const left = (this.state(p.id)?.runners ?? []).filter((r) => listed.some((x) => x.id === r.id));
    // Kept: once none is left there is nothing to hold.
    if (this.state(p.id)?.kept && !left.length && !listed.length) return this.d.store.deleteSetting(parkKey(p.id));
    this.save(p.id, { runners: left });
    let failed: string | undefined;
    for (const x of listed) {
      const had = custom(x);
      const was = this.state(p.id)?.runners.find((r) => r.id === x.id);
      if (had.length === 1 && had[0] === PARK_LABEL) {
        if (!was?.done) this.put(p.id, { id: x.id, name: x.name, labels: was?.labels ?? [], done: true });
        continue;
      }
      const labels = [...new Set([...(was?.labels ?? []), ...had.filter((l) => l !== PARK_LABEL)])];
      // Written down first: a label taken off and not written down would never come back.
      this.put(p.id, { id: x.id, name: x.name, labels, done: false });
      try {
        await this.d.tokens.setLabels(p, x.id, [PARK_LABEL]);
        this.put(p.id, { id: x.id, name: x.name, labels, done: true });
      } catch (err) {
        failed = `couldn't park ${x.name}: ${thrown(err).message}`;
      }
    }
    if (failed) throw new Error(failed);
    // Nothing was standing: nothing to put back on an undo, so there is no trial to hold.
    if (!this.state(p.id)?.runners.length) this.d.store.deleteSetting(parkKey(p.id));
  }

  /**
   * Put the written-down labels back on each runner still carrying the park label. The record stays until a later pass finds
   * nothing to put back: a park another server sent before a handover may land after this one, and is undone then.
   */
  private async putBack(p: Project) {
    const listed = await this.d.tokens.listed(p);
    // From here on they may take jobs again: the pool waits on a whole pass if it is switched back on.
    this.save(p.id, { passed: false });
    let failed: string | undefined;
    let changed = false;
    for (const r of this.state(p.id)?.runners ?? []) {
      const at = listed.find((x) => x.id === r.id);
      if (!at || !custom(at).includes(PARK_LABEL)) continue;
      try {
        // Not parked from the moment GitHub may take this: the pool doesn't count it as gone.
        this.put(p.id, { ...r, done: false });
        const now = custom(at).filter((l) => l !== PARK_LABEL);
        await this.d.tokens.setLabels(p, r.id, [...new Set([...r.labels, ...now])]);
        changed = true;
      } catch (err) {
        failed = `couldn't put ${r.name}'s labels back: ${thrown(err).message}`;
      }
    }
    if (failed) throw new Error(failed);
    // Switched on again meanwhile: the record stays, and the next pass parks them again.
    if (this.d.pooled(p.id)) return;
    // A pass that put labels back starts the wait again: a park another server sent may land within it.
    const back = this.state(p.id)?.back;
    if (changed || typeof back !== 'number') return this.save(p.id, { back: this.now() });
    if (this.now() - back < RUNNER_PARK_POLL_MS) return;
    this.d.store.deleteSetting(parkKey(p.id));
    (this.d.log ?? console.log)(`Runner park: ${p.name}'s old runners have their labels back`);
  }
}
