// A flake fix has to prove it held (#1120, idea S5). Three jobs, run every few minutes by server.ts:
//  1. Count every flake line the retro log holds (shared/retro-log/<day>/land.md), not only the ones a land's own output named:
//     the table held 4 rows against about 98 log lines in 9 days, because a minion's own test runs and a deploy's never reach it.
//  2. The third sighting of one test file inside 7 days starts one bug minion for it. A file whose fix was held and then flaked
//     again is reopened (a new minion at once: it was fixed once already).
//  3. A fix is held only once the flake-proof workflow (50 runs of the file, 5 batches of 10 copies at once, on the desktop runner) is green on the fix
//     minion's branch; the Test health tab shows the clean runs so far.
// No test is skipped or quarantined (Cara, 2026-11-10: "Keep failing, log it").
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TIERS, pickFor } from '../public/model-table.js';
import { pacificStamp } from './pacific.ts';
import type { Job, Run } from './ci-health.ts';
import type { FlakeFix, Project, Store, Ticket } from './db.ts';
import { classifyFlake } from './flake-evidence.ts';
import { thrown } from './thrown.ts';
import { ALARM_QUIET_MS, ALARM_WINDOW_MS, afterFix, branchShippedAt, FLAKE_REPEAT, type FixCut, sameFlake, suspectCommits, fileChangedAt, FLAKE_REPEAT_MS, FLAKE_WINDOW_MS, cleanRuns, flakeBrief, type parseFlakes, smokeError, holdsFix, latestFix, mainTip, parseRetroFlakes } from './flakes.ts';

/** A log line within this of a counted sighting of the same file is that sighting: a land counts at its end, the log at the flake. */
/** Minions one scheme's pass starts at most. */
const MAX_STARTS_PER_PASS = 2;
/** Evidence is read from CI for at most this many sightings per pass, none older than this (their runs have rolled off the branch's list). */
const MAX_EVIDENCE_PER_PASS = 10;
const EVIDENCE_MAX_AGE_MS = 6 * 3_600_000;
const SAME_SIGHTING_MS = 30 * 60_000;
/** A broken-test line (tools/known-flakes.ts, #1487) moves its file's fix to the front of the line once it waits there, for a day. */
const BROKEN_FRONT_MS = 24 * 3_600_000;

/** The model and effort of the model table's row for an intermittent bug (#1719); the bug tier if that row is ever taken out. */
export function intermittentTier(): { model: string; effort: string } {
  const row = TIERS.find((t) => /\bintermittent\b/.test(t.work)) ?? pickFor('bug');
  return { model: row.model, effort: row.effort };
}

/** A file's latest fix from the scheme's repo (src/flakes.ts latestFix), its flake-fix minion's branch included; null with no repo. `main`: its tip, when the caller has it. */
export function repoFix(store: Store, main?: string | null): (project: Project, file: string, fix: FlakeFix | undefined) => Promise<FixCut | null> {
  return (p, file, fix) => (p.repo_dir ? latestFix(p.repo_dir, file, fix?.ticket_id == null ? null : store.getTicket(fix.ticket_id)?.branch, main) : Promise.resolve(null));
}

/**
 * The sightings of `file` since `since` that count against it (#2640): only those on code holding its latest fix. The Test
 * health tab's counts and the auto-start and reopen below all read this; the older rows are kept, as `before`.
 */
export async function countedSightings(store: Store, project: Project, file: string, since: number, land = false, fixOf = repoFix(store)) {
  const rows = store.flakeSightings(project.id, file, since, land);
  const cut = rows.length ? await fixOf(project, file, store.flakeFix(project.id, file)) : null;
  const kept = await afterFix(rows, cut, (fix, commit) => (project.repo_dir ? holdsFix(project.repo_dir, fix, commit) : Promise.resolve(null)));
  return { kept, before: rows.length - kept.length, fixAt: cut?.at ?? null };
}

/** The Test health tab's flaky files since `since` (#2640): `counted`, ranked by their sightings after each file's latest fix (`before` the older ones), and `beforeFix`, the files with none after it, kept and shown behind a toggle. */
export async function flakeTable(store: Store, project: Project, since: number) {
  const all = store.flakeCounts(project.id, since, 1000);
  // One read of main for every file: a git each took 17 s when every start waited 0.4 s (#3248).
  const fixOf = repoFix(store, project.repo_dir ? await mainTip(project.repo_dir) : null);
  const split: ({ f: (typeof all)[number] } & Awaited<ReturnType<typeof countedSightings>>)[] = [];
  for (let i = 0; i < all.length; i += 10) split.push(...(await Promise.all(all.slice(i, i + 10).map(async (f) => ({ f, ...(await countedSightings(store, project, f.file, since, false, fixOf)) }))))); // a git log each: 10 at a time
  const counted = split
    .filter((x) => x.kept.length)
    .map(({ f, kept, before, fixAt }) => ({ ...f, count: kept.length, cloud: kept.filter((r) => r.cloud).length, last: kept[kept.length - 1].at, before, fixAt }))
    .sort((a, b) => b.count - a.count || b.last - a.last)
    .slice(0, 10);
  const beforeFix = split
    .filter((x) => !x.kept.length)
    .map(({ f, before, fixAt }) => ({ file: f.file, before, fixAt, last: f.last }))
    .sort((a, b) => b.before - a.before || b.last - a.last)
    .slice(0, 20);
  return { counted, beforeFix };
}

/** A ship's flakes (its whole output, read at its end) without the smoke ones ingest counted from the retro log while it was in line: each is one sighting (#3055). */
export const unseenFlakes = (store: Store, projectId: number, ticketId: number | null, at: number, found: ReturnType<typeof parseFlakes>) => found.filter((f) => f.source !== 'smoke' || ticketId == null || !store.hasSmokeFlake(projectId, ticketId, f.file, at - EVIDENCE_MAX_AGE_MS));

export interface FlakeFixDeps {
  store: Store;
  /** The scheme's shared folder, where retro-log/ is; null for a scheme with none. */
  sharedDir: (projectId: number) => string | null;
  /** Start the fix minion (server.ts's newMinion and its first message); its id. */
  start: (project: Project, brief: { title: string; message: string; model: string; effort: string }) => Promise<{ id: number }>;
  /** The flake-proof workflow's runs on a branch, and a run's jobs (CiHealth.workflowRuns and runJobs); null when GitHub won't say. */
  runs: (project: Project, branch: string) => Promise<Run[] | null>;
  jobs: (project: Project, run: Run) => Promise<Job[] | null>;
  /** When the test file last changed on main (ms; default: git log in the scheme's repo): the same-flake alarm counts only sightings after it (#1219). */
  changedAt?: (project: Project, file: string) => Promise<number | null>;
  /** The file's latest fix (default: repoFix): the auto-start and the reopen count only sightings on code holding it (#2640). */
  fixOf?: (project: Project, file: string, fix: FlakeFix | undefined) => Promise<FixCut | null>;
  /** Wake the scheme's Taskmaster with the same-flake alarm (#1245); true once the send went through. */
  wake?: (project: Project, text: string) => boolean;
  /** When main first held a fix minion's branch tip (ms); null when it isn't on main, undefined when it can't tell (default: git in the scheme's repo, #1521). */
  shippedAt?: (project: Project, branch: string) => Promise<number | null | undefined>;
  /** The commits most likely to have brought the flake (default: git in the scheme's repo). */
  suspect?: (project: Project, file: string, firstAt: number) => Promise<string | null>;
  /** Move minion `ticketId`'s waiting ship to the front of the line (#1487; src/ship-line.ts shipFirst); null when it isn't waiting there. */
  front?: (project: Project, ticketId: number, reason: string) => 'moved' | 'first' | 'refused' | null | Promise<'moved' | 'first' | 'refused' | null>;
  /** The failing test's name and error from the CI run behind a flake line (#1438); null when the log can't say. server.ts reads the scheme's GitHub repo with gh; without it no row keeps one. */
  evidence?: (project: Project, branch: string, file: string, at: number) => Promise<{ name: string; message: string } | null>;
  /** What the newest ship of `branch` has printed so far (its log on this server), for a smoke flake's error while it is still in line (#3055); null with none. */
  shipOutput?: (project: Project, branch: string) => Promise<{ ticketId: number; output: string } | null>;
  now?: () => number;
}

export class FlakeFixes {
  private busy = false;
  private d: FlakeFixDeps;
  constructor(d: FlakeFixDeps) {
    this.d = d;
  }

  private evidence(p: Project, branch: string, file: string, at: number) {
    return this.d.evidence ? this.d.evidence(p, branch, file, at) : Promise.resolve(null);
  }

  /** Retro-log flake lines of the last 14 days that no counted sighting covers become flake_events rows; how many. */
  async ingest(project: Project, now: number): Promise<number> {
    const dir = this.d.sharedDir(project.id);
    if (!dir) return 0;
    const root = join(dir, 'retro-log');
    let days: string[];
    try {
      days = (await readdir(root)).filter((n) => /^\d{4}-\d\d-\d\d$/.test(n)).sort();
    } catch {
      return 0;
    }
    const since = now - FLAKE_WINDOW_MS;
    const fresh: { file: string; at: number; source: string; branch?: string; ship?: string }[] = [];
    for (const day of days) {
      if (Date.parse(`${day}T23:59:59Z`) < since) continue;
      let md: string;
      try {
        md = await readFile(join(root, day, 'land.md'), 'utf8');
      } catch {
        continue;
      }
      for (const s of parseRetroFlakes(md, day)) {
        if (s.at >= since && s.at <= now + 60_000 && !this.d.store.hasFlakeNear(project.id, s.file, s.at, SAME_SIGHTING_MS)) fresh.push(s);
      }
    }
    // After the check, so two log lines of one file close together both count the first time.
    // The first pass after a deploy reads 14 days of lines: only a few hours' newest ones are looked up, a few per pass, so the alarm behind this isn't held. The rest keep no message.
    let looked = 0;
    for (const s of fresh) {
      // A CI run's log is read from GitHub, a smoke line's error from its ship's own; perigee's other runs keep no message. A failed read never holds the row back.
      const branch = s.source === 'in CI' && s.branch && now - s.at < EVIDENCE_MAX_AGE_MS && looked++ < MAX_EVIDENCE_PER_PASS ? s.branch : null;
      const found = branch ? await this.evidence(project, branch, s.file, s.at).catch(() => null) : null;
      const ship = s.ship && now - s.at < EVIDENCE_MAX_AGE_MS ? await this.d.shipOutput?.(project, s.ship).catch(() => null) : null;
      const smoke = ship ? smokeError(ship.output, s.file) : null;
      this.d.store.addFlakeEvents(project.id, ship?.ticketId ?? null, null, s.at, [{ file: s.file, source: s.source, detail: '', ...(smoke ?? {}), ...(found ? { testName: found.name, message: found.message, cls: classifyFlake(found.message) } : {}) }]);
    }
    return fresh.length;
  }

  /**
   * The same-flake alarm (#1245): a test file that passed alone on 3 different branches inside 30 minutes wakes the Taskmaster
   * once, naming the file, the branches and the commit that likely brought it, so a fix starts in minutes: Nov 19's review-set-api
   * went red 23 times in 2.5 hours. It reads the retro log's own lines (the branch is there; flake_events rows keep none), and
   * counts only sightings after the file's newest commit on main (#1219). One alarm per file until a day passes or the file changes on main.
   */
  async alarm(project: Project, now: number): Promise<number> {
    const dir = this.d.sharedDir(project.id);
    if (!dir || !this.d.wake) return 0;
    const root = join(dir, 'retro-log');
    let days: string[];
    try {
      days = (await readdir(root)).filter((n) => /^\d{4}-\d\d-\d\d$/.test(n)).sort();
    } catch {
      return 0;
    }
    const since = now - 2 * ALARM_QUIET_MS;
    const byFile = new Map<string, { at: number; branch?: string }[]>();
    for (const day of days) {
      if (Date.parse(`${day}T23:59:59Z`) < since) continue;
      let md: string;
      try {
        md = await readFile(join(root, day, 'land.md'), 'utf8');
      } catch {
        continue;
      }
      for (const s of parseRetroFlakes(md, day)) if (s.at >= since && s.at <= now) byFile.set(s.file, [...(byFile.get(s.file) ?? []), s]);
    }
    let woke = 0;
    for (const [file, all] of byFile) {
      const key = `flake-alarm:${project.id}:${file}`;
      const last = this.d.store.getSetting<number>(key) ?? 0;
      const changed = await (this.d.changedAt ?? ((p, f) => (p.repo_dir ? fileChangedAt(p.repo_dir, f) : Promise.resolve(null))))(project, file);
      if (last && now - last < ALARM_QUIET_MS && !(changed != null && changed > last)) continue;
      const sights = all.filter((s) => s.at > last && (changed == null || s.at > changed)).sort((a, b) => a.at - b.at);
      const hit = sameFlake(sights);
      if (!hit) continue;
      const commits = await (this.d.suspect ?? ((p, f, t) => (p.repo_dir ? suspectCommits(p.repo_dir, f, t) : Promise.resolve(null))))(project, file, hit.first);
      const text =
        `Same-flake alarm: ${file} failed in the full run and passed alone on ${hit.branches.length} different branches inside ${ALARM_WINDOW_MS / 60_000} minutes (${hit.branches.join(', ')}), the first at ${pacificStamp(hit.first)}. ` +
        `That is a bug in the test or the code it tests, not load: every ship meanwhile pays a red run. ${commits ? `Likely cause: ${commits}. ` : ''}` +
        `Start a minion to fix it now (the Test health tab on the CI page has the button). It rings once for this file until a day passes or the file changes on main.`;
      if (this.d.wake(project, text)) {
        this.d.store.setSetting(key, now);
        woke++;
      }
    }
    return woke;
  }

  /**
   * A live minion already on the file owns it, whatever its title or the fix row's state (#1373 started beside #1349 through the held branch).
   * `minions`: the open ones a pass read once for all its files, since a read a file held the server up to 0.9 s (#3266); left out, as they are now.
   */
  private owner(project: Project, file: string, fix: FlakeFix | undefined, minions = this.d.store.listTickets(project.id, true)) {
    const { store } = this.d;
    const base = file.split('/').pop()!;
    const open = (t: Ticket) => t.kind !== 'coordinator' && t.status !== 'closed';
    const own = fix?.ticket_id == null ? undefined : store.getTicket(fix.ticket_id);
    const on = (t: Ticket | undefined) => !!t && open(t) && [' ', '/', ':'].some((c) => t.title.includes(c + base));
    // Looked at again as it is now: since the list was read it may have closed, or gone and left its id to another.
    return own && open(own) ? own : minions.find((t) => on(t) && on(store.getTicket(t.id)));
  }

  /**
   * A broken test (#1487: tools/known-flakes.ts's verdict, a `broken test` line in the retro log) reddens a big share of every
   * ship's runs, so its fix minion's ship goes to the front of the line once it waits there, for BROKEN_FRONT_MS after the line:
   * once per line (kept across restarts), so a later move by a Taskmaster stands, and two broken files' fixes don't swap places every pass. How many it moved.
   */
  async broken(project: Project, now: number): Promise<number> {
    const dir = this.d.sharedDir(project.id);
    if (!dir || !this.d.front) return 0;
    const root = join(dir, 'retro-log');
    let days: string[];
    try {
      days = (await readdir(root)).filter((n) => /^\d{4}-\d\d-\d\d$/.test(n)).sort();
    } catch {
      return 0;
    }
    const why = new Map<string, [number, string]>(); // file -> its newest line's time and "red in N of M runs in the last 6 h"
    for (const day of days) {
      if (Date.parse(`${day}T23:59:59Z`) < now - BROKEN_FRONT_MS) continue;
      let md: string;
      try {
        md = await readFile(join(root, day, 'land.md'), 'utf8');
      } catch {
        continue;
      }
      for (const m of md.matchAll(/^- (\d\d:\d\d:\d\d)Z · broken test · (\S+) · (.+?) · \S+$/gm)) {
        const at = Date.parse(`${day}T${m[1]}Z`);
        if (at >= now - BROKEN_FRONT_MS && at <= now + 60_000) why.set(m[2], [at, m[3]]);
      }
    }
    let moved = 0;
    // "<minion> <file> <line time>" already moved, or tried, and the line's time.
    const settingKey = `flake-fronted:${project.id}`;
    const kept = this.d.store.getSetting<Record<string, number>>(settingKey) ?? {};
    const fronted = Object.fromEntries(Object.entries(kept).filter(([, at]) => at >= now - BROKEN_FRONT_MS));
    let dirty = Object.keys(fronted).length !== Object.keys(kept).length;
    const minions = why.size ? this.d.store.listTickets(project.id, true) : [];
    for (const [file, [at, red]] of why) {
      const owner = this.owner(project, file, this.d.store.flakeFix(project.id, file), minions);
      const key = `${owner?.id} ${file} ${at}`;
      if (!owner || key in fronted) continue;
      const did = await this.d.front(project, owner.id, `it fixes ${file}, a broken test, not a flake: ${red}`);
      if (did === 'moved') moved++;
      if (!did) continue; // not in the line yet, so the next pass tries again
      fronted[key] = at;
      dirty = true;
    }
    if (dirty) this.d.store.setSetting(settingKey, fronted);
    return moved;
  }

  /** When the fix minion's work reached main; 0 when it isn't there or can't be told. */
  private async shipped(project: Project, fix: FlakeFix): Promise<number> {
    const branch = fix.ticket_id == null ? undefined : this.d.store.getTicket(fix.ticket_id)?.branch;
    return (branch && (await (this.d.shippedAt ?? ((p, b) => (p.repo_dir ? branchShippedAt(p.repo_dir, b) : Promise.resolve(undefined))))(project, branch))) || 0;
  }

  /** The Test health tab's and the escalation's rules; the minions it starts. */
  async escalate(project: Project, now: number): Promise<number> {
    const { store } = this.d;
    let started = 0;
    // Cloud sightings (#2187) start and reopen nothing: only sightings off the cloud count here.
    const files = store.flakeFiles(project.id, now - FLAKE_REPEAT_MS, true);
    const minions = files.length ? store.listTickets(project.id, true) : [];
    for (const file of files) {
      if (started >= MAX_STARTS_PER_PASS) break; // the first pass after a deploy reads 14 days of log: the rest start on the next passes
      const fix = store.flakeFix(project.id, file);
      let id: number | null = null;
      if (fix && this.owner(project, file, fix, minions)) continue;
      if (!fix && store.flakeSightings(project.id, file, now - FLAKE_REPEAT_MS, true).length < FLAKE_REPEAT) continue; // no git for a file that can't start one
      // Only sightings on code holding the file's latest fix count (#2640, #1189): older ones were of the file as it was.
      const { kept, fixAt } = await countedSightings(store, project, file, now - FLAKE_WINDOW_MS, true, this.d.fixOf ?? repoFix(store));
      const sights = kept.filter((r) => r.at >= now - FLAKE_REPEAT_MS).map((r) => r.at);
      if (!fix) {
        if (sights.length < FLAKE_REPEAT) continue;
        const owner = this.owner(project, file, fix); // read again before acting, here and below: one may have started since the pass began
        // A minion a person already started from the tab's button owns it: record the fix on that one, start no second.
        if (owner) {
          store.addFlakeFix(project.id, file, owner.id, now);
          continue;
        }
        id = store.addFlakeFix(project.id, file, null, now);
      } else if (fix.state === 'held') {
        // #1521 (CA1): only its own closed minion lets a held fix get here (an open one owns it, above), and a minion closes once
        // seen, so a sighting between its proof going green and its commit reaching main was of main without the fix. Off main
        // (it never shipped) or unknown: from its proof, as before.
        const since = Math.max(fix.held_at ?? 0, await this.shipped(project, fix));
        if (!sights.some((t) => t > since) || this.owner(project, file, fix)) continue;
        store.updateFlakeFix(fix.id, { state: 'open', reopened: fix.reopened + 1, clean_runs: 0, held_at: null, proof_run: null, started_at: now, ticket_id: null });
        id = fix.id;
      } else {
        const t = fix.ticket_id == null ? undefined : store.getTicket(fix.ticket_id);
        const gone = !t || t.status === 'closed';
        // An open fix with no live minion starts another only on 3 new sightings since it began, or since it shipped (one that
        // closed unproven: main had no fix before that), or at once if its minion never started.
        if (!gone) continue;
        const since = Math.max(fix.started_at, await this.shipped(project, fix));
        if (fix.ticket_id != null && sights.filter((x) => x > since).length < FLAKE_REPEAT) continue;
        if (this.owner(project, file, fix)) continue;
        store.updateFlakeFix(fix.id, { started_at: now, ticket_id: null, clean_runs: 0, proof_run: null });
        id = fix.id;
      }
      try {
        const m = await this.d.start(project, { ...flakeBrief(file, kept.length, store.flakeDetails(project.id, file, 3, fixAt ?? 0), store.flakeMessages(project.id, file, Math.max(now - FLAKE_WINDOW_MS, (fixAt ?? 0) + 1)).messages), ...intermittentTier() });
        store.updateFlakeFix(id, { ticket_id: m.id });
        started++;
      } catch (err) {
        console.error(`Starting the fix of flaky ${file} failed; the next pass retries: ${thrown(err).message ?? err}`);
      }
    }
    return started;
  }

  /** Each open fix's newest flake-proof run on its minion's branch: the clean runs so far, and held once the run is green. */
  async prove(project: Project, now: number): Promise<void> {
    const { store } = this.d;
    for (const fix of store.flakeFixes(project.id)) {
      if (fix.state !== 'open' || fix.ticket_id == null) continue;
      const branch = store.getTicket(fix.ticket_id)?.branch;
      if (!branch) continue;
      const runs = await this.d.runs(project, branch);
      const run = (runs ?? []).filter((r) => r.display_title === `flake-proof ${fix.file}` && Date.parse(r.created_at) >= fix.started_at).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
      if (!run) continue;
      const jobs = await this.d.jobs(project, run);
      const steps = ((jobs ?? [])[0]?.steps ?? []) as { name?: string; conclusion?: string | null }[];
      const done = run.status === 'completed';
      const clean = cleanRuns(steps, done ? run.conclusion : null);
      if (done && run.conclusion === 'success') store.updateFlakeFix(fix.id, { state: 'held', clean_runs: clean, held_at: now, proof_run: run.id });
      else if (clean !== fix.clean_runs || fix.proof_run !== run.id) store.updateFlakeFix(fix.id, { clean_runs: clean, proof_run: run.id });
    }
  }

  async tick(projects: Project[]): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const now = (this.d.now ?? Date.now)();
      for (const p of projects) {
        try {
          await this.ingest(p, now);
          await this.alarm(p, now);
          await this.escalate(p, now);
          await this.broken(p, now);
          await this.prove(p, now);
        } catch (err) {
          console.error(`Flake fixes of ${p.name} failed: ${thrown(err).message ?? err}`);
        }
      }
    } finally {
      this.busy = false;
    }
  }
}
