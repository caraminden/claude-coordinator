// A scheme's open PRs on their way to main (#655), as release changes: their checks, then a go given (one only waiting for its go is left out). Split from
// src/release-readers.ts (#2339), which reads every other kind of target.
import { chatHref } from './card-links.ts';
import type { Store, Ticket } from './db.ts';
import { verdict, type PrSnapshot } from './github.ts';
import { MAIN_TRACK, nextOf, TRACKS } from './release-readers.ts';
import { CITADEL_TARGET, type Change, type Progress, type TargetView } from './releases.ts';
import { ciHold, ciPage, preparing, shipPrepKey, waiting, type ShipPrep } from './waits-on.ts';

/** The stages a change goes through before it is on main: an open PR's checks, then its ship once a person's go is given (the stage key stays merge; the page says Ship). */
const PR_STAGES = ['checks', 'merge'];

export interface PrDeps {
  store: Store;
  /** A minion's PR as the PR watcher last saw it (src/github.ts), or null. */
  pr: (ticketId: number) => PrSnapshot | null;
  /** Its PR's CI in flight (src/ci-wait.ts CiRuns.view): since when, and the usual length. */
  ci?: (ticketId: number) => { since: number; usual: number | null; text: string } | null;
  /** Whether a minion's ship (its hand-off, land.sh) is running: its go was given, so its PR still shows. */
  shipping?: (ticketId: number) => boolean;
  now?: () => number;
}

/**
 * A scheme's changes on their way to main: its minions' open PRs, their checks running or failed, then their ship once
 * a person's go is given (one only waiting for its go is left out). Main shows them as its next release; any other scheme's first target takes them in ahead of its own
 * stages (attach), since what merges is what it ships next (#655).
 */
export class PrsInFlight {
  private d: PrDeps;
  /** When each change was first seen at its stage ("<ticket>:<stage>" → ms), so a poll doesn't move it. */
  private seen = new Map<string, number>();
  /** Each scheme's open minions at its last poll. */
  private open = new Map<number, Set<number>>();
  constructor(d: PrDeps) {
    this.d = d;
  }

  private since(id: number, stage: string, now: number): number {
    const key = `${id}:${stage}`;
    // A PR back at its checks (a new push) starts them again.
    for (const s of ['checks', 'failed', 'merge']) if (s !== stage) this.seen.delete(`${id}:${s}`);
    if (!this.seen.has(key)) this.seen.set(key, now);
    return this.seen.get(key)!;
  }

  private forget(id: number) {
    for (const s of ['checks', 'failed', 'merge']) this.seen.delete(`${id}:${s}`);
  }

  /**
   * Where one open PR is: its checks running or failed, or its go given. One that only waits for a person's go is no
   * release row (Cara, 2026-11-28: "I think things waiting for "ship it" shouldnt show up in releases"): null, and its go
   * is asked on its Ship It card and in Needs you.
   */
  private progress(x: Ticket, pr: PrSnapshot, now: number): Progress | null {
    const id = x.id;
    const v = verdict(pr.checks);
    const minion = x.number != null ? `#${x.number}` : 'Its minion';
    // A go that reached the minion (#2339): it prepares the ship, re-running the checks a rebase sets off too, which the
    // readout says in place of the go it no longer waits on. Failed checks still say it is fixing them.
    const prep = this.d.store.getSetting<ShipPrep>(shipPrepKey(id));
    if (prep && v !== 'failed') return { stage: v === 'pending' ? 'checks' : 'merge', since: prep.at, usual: null, ...waiting(preparing(minion, prep, chatHref(x))), text: `${minion} is preparing the ship` };
    // Its hand-off clears that fact; the ship running still means its go was given.
    if (this.d.shipping?.(id) && v !== 'failed') {
      const since = this.since(id, 'merge', now);
      const why = `its go was given and ${minion}'s ship is running`;
      return { stage: v === 'pending' ? 'checks' : 'merge', since, usual: null, ...waiting({ on: 'self', who: minion, since, chip: `${minion} is shipping`, why, next: 'Nothing to do: it ships by itself', page: { label: `watch ${minion}`, href: chatHref(x) } }), text: `${minion} is shipping` };
    }
    if (v === 'pending') {
      const ci = this.d.ci?.(id);
      const queued = pr.checks.some((c) => c.status === 'pending' && c.queued);
      const text = queued ? 'its checks wait for a CI runner' : (ci?.text ?? 'checks running');
      const since = ci?.since ?? this.since(id, 'checks', now);
      return { stage: 'checks', since, usual: queued ? null : (ci?.usual ?? null), ...(queued ? waiting(ciHold(text, 'queued', since, x.project_id, 'its checks', true)) : { waitingOn: null }), text };
    }
    if (v === 'failed') {
      const text = 'its checks failed: the minion fixes them';
      const since = this.since(id, 'failed', now);
      return { stage: 'checks', since, usual: null, ...waiting({ on: 'minion', who: minion, since, chip: `${minion} is fixing its checks`, why: text, next: `Nothing to do: ${minion} fixes them and pushes again`, page: ciPage(x.project_id) }), text };
    }
    this.forget(id);
    return null;
  }

  /** A scheme's open PRs (not drafts) of minions still open, the furthest along first. */
  changes(projectId: number): Change[] {
    const now = (this.d.now ?? Date.now)();
    const changes: Change[] = [];
    // A dismissed minion isn't in the list below: forget when its PR reached each stage.
    const open = this.d.store.listTickets(projectId, true);
    const ids = new Set(open.map((x) => x.id));
    for (const id of this.open.get(projectId) ?? []) if (!ids.has(id)) this.forget(id);
    this.open.set(projectId, ids);
    for (const x of open) {
      const pr = x.kind === 'ticket' && x.branch ? this.d.pr(x.id) : null;
      if (pr?.state !== 'OPEN' || pr.draft) {
        this.forget(x.id);
        continue;
      }
      const at = this.progress(x, pr, now);
      if (at) changes.push({ ticketId: x.id, number: x.number, title: x.title, ...at });
    }
    return changes.sort((a, b) => MAIN_TRACK.indexOf(b.stage) - MAIN_TRACK.indexOf(a.stage) || a.since - b.since);
  }

  /**
   * Each scheme's open PRs, on the first of its targets as the readers list them (its contraption, else its CI
   * package, else its APK; a file target only when it has nothing else), so All shows each PR once (#655). Main reads
   * its own, and Citadel's server its land line.
   */
  attach(views: Omit<TargetView, 'testCopies'>[]) {
    const schemes = new Map<number, Omit<TargetView, 'testCopies'>[]>();
    for (const v of views) (schemes.get(v.target.projectId) ?? schemes.set(v.target.projectId, []).get(v.target.projectId)!).push(v);
    for (const [projectId, list] of schemes) {
      if (list.some((v) => v.target.kind === 'main' || v.target.id === CITADEL_TARGET)) continue;
      const tv = list.find((v) => v.target.kind !== 'file') ?? list[0];
      const has = new Set(tv.next?.changes.map((c) => c.ticketId));
      const prs = this.changes(projectId).filter((c) => !has.has(c.ticketId));
      if (!prs.length) continue;
      const checks = { name: 'checks', usual: prs.find((c) => c.stage === 'checks')?.usual ?? null };
      if (tv.next) {
        // Its own release leads: it is further along than anything not yet on main.
        // A ship already on its stages is the same step as a PR's go: one Ship (#2332).
        const ship = tv.next.stages.some((s) => s.name === 'land') ? [] : [{ name: 'merge', usual: null }];
        tv.next = { ...tv.next, stages: [checks, ...ship, ...tv.next.stages], changes: [...tv.next.changes, ...prs] };
        continue;
      }
      const { ticketId: _i, number: _n, title: _t, ...lead } = prs[0];
      // An APK's is its versionCode, not known before the bump; a run-numbered target's, not before its run.
      const number = tv.target.kind === 'apk' || tv.target.numbering?.number === 'run' || tv.current?.number == null ? null : tv.current.number + 1;
      tv.next = nextOf([...PR_STAGES, ...(TRACKS[tv.target.kind] ?? ['live'])], (s) => (s === 'checks' ? checks.usual : null), lead, prs, number);
    }
  }
}
