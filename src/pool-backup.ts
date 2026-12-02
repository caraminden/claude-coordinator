// The runner pool's backup for when GitHub's run lists lie (#2638, the shared folder's specs/runner-pool-github-fallback.md,
// sections 3, 4 and 6). Cara, 2026-12-02: "Make sure we build it so that it only spins up when we notice an issue and is
// not causing problems or using resources when github is fine". So it runs inside ShipWatch's look, with no timer of its
// own, and asks GitHub nothing more while the lists are right:
//   - Known refs: the land/ and early/ refs Citadel's ships wait on CI for (src/ci-wait.ts CiRuns.known). One listed by any
//     list the pool read this look, or whose run CiRuns found, is on time. One no list has after BACKUP.missingMs is asked
//     of GitHub's Checks API (`commits/<ref>/check-runs`, a separate store): a run there that no list has means the lists
//     lie (S2), and the backup goes on, for every repo (an incident is GitHub-wide).
//   - S1: #2629's miss lines (a run the plain list has that a status list leaves out) on BACKUP.missRepos repos for
//     BACKUP.missLooks looks in a row also turn it on.
//   - On: every known ref no list has is read through Checks each look, and its runs not yet ended go to ShipWatch's
//     followed runs, read by id (ShipWatch.dropped), so the pool places their jobs as usual. Off after BACKUP.offMs with no
//     S1 or S2 and a known ref listed on time (or none known and GitHub's status page says Actions is operational).
//   - GitHub's status page (S4) is read only once a known ref has gone missing, or while the backup is on; never alone a
//     trigger. While it says Actions isn't operational, a ref is asked of Checks after BACKUP.missingFastMs.
//   - Queue down (section 6), on any two signs: minted runners stopped having taken nothing in two repos with no runner
//     taking a job; a known ref with no check run after BACKUP.noSuiteMs; GitHub's status page saying major_outage (read
//     only once one of the other two holds). People are told once (`told`), the CI page shows it (view()), and each
//     scheme gets one canary runner start every BACKUP.canaryMs (mayStart, started).
// view().lists is the on/off signal the standby runners (piece 2, handoffs/runner-pool-standby-runners.md) read.

import { RateLimited } from './gh-api.ts';

export const BACKUP = {
  /** A known ref no list has this long is asked of the Checks API. */
  missingMs: 60_000,
  /** The same while GitHub's status page says Actions isn't operational. */
  missingFastMs: 15_000,
  /** How long a status page read holds. */
  statusMs: 60_000,
  /** With no S1 or S2 this long, and a known ref listed on time, the backup goes off. */
  offMs: 10 * 60_000,
  /** S1: looks in a row with a miss line, on this many repos. */
  missLooks: 2,
  missRepos: 2,
  /** Queue down: this many minted runners stopped having taken nothing, in this many repos, within idleMs, and none took a job then. */
  idleRunners: 3,
  idleRepos: 2,
  idleMs: 10 * 60_000,
  /** Queue down: a known ref with no check run of GitHub Actions this long after its wait began. */
  noSuiteMs: 5 * 60_000,
  /** A known ref the Checks API had no run for is asked again this often, and one sign alone reads the status page so often:
   *  a ship whose push starts no workflow costs a call every 2 min, not every look. */
  emptyMs: 2 * 60_000,
  /** While the queue is down: one runner start per scheme this often. */
  canaryMs: 5 * 60_000,
} as const;

/** A ref Citadel pushed and waits on CI for: a ship's land/ or early/ branch. */
export interface KnownRef {
  /** owner/name, lowercase. */
  repo: string;
  ref: string;
  /** When its wait for CI began (ms). */
  since: number;
  /** The minion whose ship it is. */
  minion?: number;
  /** Its runs CiRuns found by its branch (GitHub's plain list, not the pool's status lists). */
  runs?: number[];
  /** Those of them whose jobs CiRuns hasn't seen all end. */
  open?: number[];
}

/** One read of GitHub's API through ShipWatch's cache (ETag'd); throws on a failure. */
export type Read = (path: string) => Promise<unknown>;

export interface BackupDeps {
  known(): KnownRef[];
  /** GitHub's status page's word on Actions ("operational", "major_outage"…); null when it can't be read. */
  status(): Promise<string | null>;
  /** The queue went down (`down`, with the refs waiting then) or came back (`up`, with the refs told at `down`): one line for people. */
  told(what: 'down' | 'up', refs: KnownRef[], line: string): void;
  log(line: string): void;
}

/** For the CI page's banner and the standby runners: since when (ms) the lists are behind, or the queue is down; null when not. */
export interface BackupView {
  lists: number | null;
  queue: number | null;
  /** GitHub's own word on Actions at the last read, when not "operational". */
  says: string | null;
}

interface CheckRun {
  status?: unknown;
  details_url?: unknown;
  app?: { slug?: unknown } | null;
}

const keyOf = (k: KnownRef) => `${k.repo}\0${k.ref}\0${k.since}`;
const words = (says: string) => says.replace(/_/g, ' ');

/** GitHub's status page's word on Actions; null when it can't be read. */
export async function actionsStatus(): Promise<string | null> {
  const r = await fetch('https://www.githubstatus.com/api/v2/components.json', { signal: AbortSignal.timeout(10_000) });
  const body = (await r.json()) as { components?: { name?: unknown; status?: unknown }[] };
  const s = body.components?.find((c) => c.name === 'Actions')?.status;
  return typeof s === 'string' ? s : null;
}

export class PoolBackup {
  private d: BackupDeps;
  /** Since when the backup is on. */
  private onSince: number | null = null;
  /** The last S1 or S2. */
  private fired = -Infinity;
  /** The last time a known ref was listed on time. */
  private onTime = -Infinity;
  /** Known refs a list has had (or whose run CiRuns found): on time, done. */
  private seen = new Set<string>();
  /** Known refs the Checks API was asked about and had no run for, with when. */
  private empty = new Map<string, number>();
  /** Refs whose open runs (CiRuns') no list has, since when. */
  private hidden = new Map<string, number>();
  /** S1: each repo's looks in a row with a miss line, and the repos with one this look. */
  private misses = new Map<string, number>();
  private missNow = new Set<string>();
  private said: { at: number; says: string | null } | null = null;
  private idles: { repo: string; at: number }[] = [];
  private tookAt = -Infinity;
  private down: { since: number; refs: KnownRef[] } | null = null;
  private canary = new Map<number, number>();

  constructor(d: BackupDeps) {
    this.d = d;
  }

  /** The lists look wrong: the backup is on, so the pool keeps standby runners (src/pool-standby.ts). */
  listsWrong(): boolean {
    return this.onSince !== null;
  }

  view(): BackupView {
    // GitHub's word only while it is this incident's: a read from an earlier one isn't shown.
    const says = this.said?.says && this.said.says !== 'operational' && (this.onSince !== null || this.down) && this.said.at >= Math.min(this.onSince ?? Infinity, this.down?.since ?? Infinity) - BACKUP.statusMs ? this.said.says : null;
    return { lists: this.onSince, queue: this.down?.since ?? null, says };
  }

  /** S1: GitHub's status list left out a run its plain list has, in this look (#2629's miss line). */
  missed(repo: string) {
    this.missNow.add(repo.toLowerCase());
  }

  /** A pool runner's agent stopped it having taken nothing (its reaper's idle limit). */
  idle(repo: string, now: number) {
    this.idles = this.idles.filter((i) => now - i.at < BACKUP.idleMs);
    this.idles.push({ repo: repo.toLowerCase(), at: now });
  }

  /** A pool runner took a job: GitHub's queue hands jobs out. */
  took(now: number) {
    this.tookAt = now;
  }

  /** Why a runner of this scheme doesn't start now (the queue is down and its canary went lately); null: it may. */
  mayStart(scheme: number, now: number): string | null {
    if (!this.down || now - (this.canary.get(scheme) ?? -Infinity) >= BACKUP.canaryMs) return null;
    return `GitHub isn't handing out CI jobs: one test runner per scheme every ${BACKUP.canaryMs / 60_000} min until it does`;
  }

  /** A runner of this scheme started: while the queue is down, that is its canary. */
  started(scheme: number, now: number) {
    if (this.down) this.canary.set(scheme, now);
  }

  /**
   * One repo in ShipWatch's look, after its lists were read: `listed` says whether a list this look has a run of the
   * ref. Returns the runs to read by id (the ref's runs the Checks API has, not ended), with their branch.
   */
  async repo(repo: string, listed: (ref: string) => boolean, read: Read, now: number): Promise<{ id: number; head: string }[]> {
    const out: { id: number; head: string }[] = [];
    for (const k of this.d.known()) {
      if (k.repo !== repo) continue;
      const key = keyOf(k);
      if (listed(k.ref)) {
        if (!this.seen.has(key)) this.onTime = now;
        this.seen.add(key);
        this.empty.delete(key);
        this.hidden.delete(key);
        continue;
      }
      if (k.runs?.length) {
        // CiRuns found its runs by branch, so no Checks read: an open one the lists leave out 60 s running is followed by id.
        this.empty.delete(key);
        const open = k.open ?? [];
        if (!open.length) {
          this.hidden.delete(key);
          continue;
        }
        const at = this.hidden.get(key) ?? now;
        this.hidden.set(key, at);
        if (this.onSince === null && now - at < BACKUP.missingMs) continue;
        this.fire(now, `GitHub's run lists leave out run ${open.join(', ')} of ${k.ref} in ${repo}, which Citadel found by its branch`);
        for (const id of open) out.push({ id, head: k.ref });
        continue;
      }
      // While on, a ref no list has is read through Checks each look, so its runs keep being read by id until they end.
      if (this.onSince === null && this.seen.has(key)) continue;
      if (now - (this.empty.get(key) ?? -Infinity) < BACKUP.emptyMs) continue;
      if (this.onSince === null) {
        const age = now - k.since;
        // The status page shortens the wait only once read for an earlier ref: it is never read for a ref missing < missingMs.
        const fast = !!this.said && now - this.said.at < BACKUP.offMs && this.said.says !== null && this.said.says !== 'operational';
        if (age < (fast ? BACKUP.missingFastMs : BACKUP.missingMs)) continue;
        await this.says(now);
      }
      const runs = await this.checks(k, read);
      if (runs === null) continue;
      if (runs.all.length) this.empty.delete(key);
      else this.empty.set(key, now);
      if (!runs.open.length) {
        // Every run of it ended between looks: done, though only a list's word counts toward the off rule.
        if (runs.all.length) this.seen.add(key);
        continue;
      }
      this.fire(now, `GitHub's run lists leave out run ${runs.open.join(', ')} of ${k.ref} in ${repo}, which its Checks API has`);
      for (const id of runs.open) out.push({ id, head: k.ref });
    }
    return out;
  }

  /** After every repo of a look: S1's tally, the off rule and the queue-down signs. */
  async endLook(now: number) {
    for (const repo of new Set([...this.misses.keys(), ...this.missNow])) {
      if (this.missNow.has(repo)) this.misses.set(repo, (this.misses.get(repo) ?? 0) + 1);
      else this.misses.delete(repo);
    }
    this.missNow.clear();
    const s1 = [...this.misses.entries()].filter(([, n]) => n >= BACKUP.missLooks).map(([r]) => r);
    if (s1.length >= BACKUP.missRepos) this.fire(now, `GitHub's status lists leave out runs its plain list has in ${s1.join(', ')}`);
    const known = this.d.known();
    const live = new Set(known.map(keyOf));
    for (const k of this.seen) if (!live.has(k)) this.seen.delete(k);
    for (const k of this.empty.keys()) if (!live.has(k)) this.empty.delete(k);
    for (const k of this.hidden.keys()) if (!live.has(k)) this.hidden.delete(k);
    if (this.onSince !== null && now - this.fired >= BACKUP.offMs) {
      const right = this.onTime > this.fired || (!known.length && (await this.says(now)) === 'operational');
      if (right) {
        this.d.log(`Runner pool backup: off; GitHub's run lists have been right for ${BACKUP.offMs / 60_000} min (on since ${new Date(this.onSince).toISOString()}).`);
        this.onSince = null;
      }
    }
    await this.queue(now, known);
  }

  private fire(now: number, why: string) {
    this.fired = now;
    if (this.onSince !== null) return;
    this.onSince = now;
    this.d.log(`Runner pool backup: on; ${why}. Known runs are read by id until the lists are right for ${BACKUP.offMs / 60_000} min.`);
  }

  private async queue(now: number, known: KnownRef[]) {
    this.idles = this.idles.filter((i) => now - i.at < BACKUP.idleMs);
    const idle = this.idles.length >= BACKUP.idleRunners && new Set(this.idles.map((i) => i.repo)).size >= BACKUP.idleRepos && now - this.tookAt >= BACKUP.idleMs;
    // Checks' empty answer itself came noSuiteMs or more after the push.
    const noSuite = known.filter((k) => (this.empty.get(keyOf(k)) ?? -Infinity) - k.since >= BACKUP.noSuiteMs && !this.seen.has(keyOf(k)));
    // Any two signs (spec section 6), GitHub's own word one of them: one of ours alone never holds every scheme's starts.
    // The status page is read only once one of ours holds.
    const ours = Number(idle) + Number(noSuite.length > 0);
    const isDown = ours >= 2 || (ours === 1 && (await this.says(now, BACKUP.emptyMs)) === 'major_outage');
    if (isDown && !this.down) {
      const says = await this.says(now);
      // Every ship waiting on CI now: each gets a line, and its scheme's Taskmaster a wake.
      const refs = known;
      this.down = { since: now, refs };
      const why = idle ? `${this.idles.length} runners started for its jobs took none` : `${noSuite.map((k) => k.ref).join(', ')} has no CI run ${BACKUP.noSuiteMs / 60_000} min after its push`;
      const line = `GitHub isn't handing out CI jobs (${why}).${says && says !== 'operational' ? ` GitHub says: Actions, ${words(says)}.` : ''} Jobs wait; nothing is lost.`;
      this.d.log(`Runner pool backup: queue down; ${line}`);
      this.d.told('down', refs, line);
    } else if (this.down && (this.tookAt > this.down.since || !known.length || (!isDown && this.onTime > this.down.since))) {
      // Up only on GitHub's word in deed (a runner took a job, a list showed a new ship's run) or nothing left waiting:
      // the signs alone fade as the canaries mint fewer runners, and that isn't the queue coming back.
      const line = `GitHub is handing out CI jobs again (down for ${Math.round((now - this.down.since) / 60_000)} min).`;
      this.d.log(`Runner pool backup: queue up; ${line}`);
      this.d.told('up', this.down.refs, line);
      this.down = null;
      this.canary.clear();
    }
  }

  /** GitHub's status page's word on Actions, read at most every maxAge. */
  private async says(now: number, maxAge: number = BACKUP.statusMs): Promise<string | null> {
    if (this.said && now - this.said.at < maxAge) return this.said.says;
    let says: string | null = null;
    try {
      says = await this.d.status();
    } catch (err) {
      this.d.log(`Runner pool backup: GitHub's status page: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.said = { at: now, says };
    return says;
  }

  /** The ref's check runs of GitHub Actions: their runs (`all`) and those not ended (`open`); null when the read failed. */
  private async checks(k: KnownRef, read: Read): Promise<{ all: number[]; open: number[] } | null> {
    let body: unknown;
    try {
      body = await read(`repos/${k.repo}/commits/${encodeURIComponent(k.ref)}/check-runs?filter=latest&per_page=100`);
    } catch (err) {
      if (err instanceof RateLimited) throw err;
      this.d.log(`Runner pool backup: ${k.repo} ${k.ref}'s check runs: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    const all = new Set<number>();
    const open = new Set<number>();
    for (const c of ((body as { check_runs?: CheckRun[] } | null)?.check_runs ?? []) as CheckRun[]) {
      if (c?.app?.slug !== 'github-actions') continue;
      const run = /\/actions\/runs\/(\d+)/.exec(String(c.details_url ?? ''));
      if (!run) continue;
      const id = Number(run[1]);
      all.add(id);
      if (c.status !== 'completed') open.add(id);
    }
    return { all: [...all], open: [...open] };
  }
}
