// #2909: a CI job whose machine dropped off the network runs again on a machine with room (Cara, 2026-12-23: "When a
// machine falls off the network we should move it's jobs when there is room"). About ten minutes after a self-hosted runner
// goes quiet, GitHub fails its job with one fixed annotation (LOST_SAID); caras-laptop's three on Dec 22 stayed failed for
// good. CI health (src/ci-health.ts) calls pass() each poll, for every scheme.
//
// Only the lost job runs again (GitHub's own re-run: the same run, its next attempt), so a job red on its own tests stays
// red. GitHub queues it as a new job, and the runner pool (src/runner-pool.ts) places it like any other: on a machine with
// room, or it waits for one. GitHub takes a re-run only once the whole run has ended.
//
// Never twice: a record names the attempt its job was lost in, and a re-run is asked for only while the run still stands at
// that attempt. A machine that comes back finds its old job ended (GitHub stops it) and its one-job runner gone.
//
// #2997: a job that failed because its PC couldn't look up an address runs again too, once (Cara, 2026-12-29, picked "Yes,
// once per job", until the cause is fixed). Lookups on the lent PCs fail now and then for a few seconds: 4 jobs died of it
// Dec 22 to 26, 2026. Only the job's log says so (lookupFailed). Each one is a `ci-lost` health event, so they can be counted.
import { groupBusy, groupOf, groupPerRef, SHIP_RUN, workflowYml } from './ci-unstick.ts';
import { type GhBody, type GhNote, type Job, poolMachineName, type Run } from './ci-view.ts';
import type { Project, Store } from './db.ts';
import { HEAVY_WORKFLOW } from './ci-problems.ts';
import { type GhGet, GhError, RateLimited, rateLimited } from './gh-api.ts';
import { PROOF_WORKFLOW } from './machine-proof.ts';
import type { GithubEnv } from './scheme-repo.ts';

/** GitHub's words on a job whose self-hosted runner went quiet. */
export const LOST_SAID = /self-hosted runner lost communication/i;
/** Its words on a job a person cancelled, or a newer run in its group did. */
const STOPPED_SAID = /run was cancell?ed by|higher priority waiting request/i;
/** Times one job of a run is moved; lost once more, it stays failed, so a job that takes its machine down can't go round them all. */
export const MOST = 2;
/** A failed name lookup, as curl and git, apt, Go, .NET and PowerShell, Node, Python, glibc and Rust say it. */
const NO_LOOKUP = /could not resolve (?:host|')|no such host|remote name could not be resolved|getaddrinfo (?:ENOTFOUND|EAI_AGAIN|failed)|name or service not known|temporary failure (?:in name resolution|resolving)|failed to lookup address information/i;
/** The failed lookup is within this many lines of the error that ended the step (2 at most in the 4 seen); further up, the step got past it. */
const LAST_LINES = 5;
/**
 * What is printed under a failed lookup as part of the same message: Node's stack, the error's fields and its version, npm's
 * advice, Windows PowerShell's error block (its long lines wrap to three spaces, .NET's stack has the same indent).
 */
const SAME_MESSAGE = /^\s*(?:at |(?:errno|code|syscall|hostname): |[{}\]]*,?$|Node\.js v\d|Emitted 'error' event|npm (?:error|ERR!)|At .+ char:\d+$|\+ )|^ {3}\S/;
/** How long GitHub may go on not taking the ask, or not listing the job, before the job is left failed. */
export const WAIT_MS = 2 * 3600_000;
/** How long a lost job waits for its run's concurrency group to free: the run ahead may itself wait for room, as long as GitHub keeps a job queued. */
export const GROUP_MS = 24 * 3600_000;
/** A run that ended longer ago than this when first looked at is history (the deploy that brings this, a long outage). */
export const FRESH_MS = 3600_000;
/** The steps that mean a lost job is still coming back. */
const COMING = new Set(['waiting', 'asking', 'moved']);
const KEEP_MS = 2 * 24 * 3600_000;
/** An annotation may trail its job's end; a job without one is looked at again until this long after. */
const NOTE_MS = 2 * 60_000;
/** A log GitHub hasn't shown this long after its job's end isn't asked for again. */
const LOG_MS = 10 * 60_000;

/** Why a job is run again: its machine dropped off, or an address lookup failed there. */
type Why = 'machine' | 'lookup';

/** One run with jobs lost with their machines, kept per scheme. */
export interface Lost {
  run: number;
  name: string;
  branch: string;
  /** The attempt the jobs were lost in. */
  attempt: number;
  jobs: { id: number; name: string; machine?: string; lookup?: true }[];
  /** Lost jobs still to run again after this one (GitHub re-runs single jobs one at a time). */
  left: string[];
  /** The jobs of the re-run being asked for, or taken. */
  asked?: string[];
  /** Job name → times moved, over the run's whole life. */
  moves: Record<string, number>;
  /** Jobs run again for a failed lookup, over the run's whole life: once each. */
  looked?: string[];
  at: number;
  /** waiting: for its run to end or its group to free; asking: the re-run is being asked for; moved: GitHub took it; told: given up, so its red shows; left: not ours to move. */
  step: 'waiting' | 'asking' | 'moved' | 'told' | 'left';
  why?: string;
}

export interface LostDeps {
  store: Pick<Store, 'getSetting' | 'setSetting' | 'addHealthEvent' | 'getMachine'>;
  get: GhGet;
  post: (path: string, as: GithubEnv) => Promise<{ status: number }>;
  as: (p: Project) => GithubEnv;
  /** A job's log; null when GitHub wouldn't show it. */
  log: (slug: string, job: number, as: GithubEnv) => Promise<string | null>;
}

const at = (iso: string | null | undefined) => Date.parse(iso ?? '') || 0;
const attemptOf = (r: Run) => r.run_attempt ?? 1;
const fileOf = (r: Run) => (r.path ?? '').split('@')[0].split('/').pop();
/** A ship's runs are its script's to run again (tools/land/ci.sh, the kit's land.sh; its light check is named `heavy ship…`); a machine's proof run is about that machine. */
const mine = (r: Run) => !SHIP_RUN.test(r.head_branch ?? '') && !/^heavy ship/.test(r.display_title ?? '') && fileOf(r) !== PROOF_WORKFLOW;
/** A re-run copies the jobs it didn't run under new ids with their old start times. */
const ranIn = (r: Run, j: Job) => attemptOf(r) === 1 || at(j.started_at) >= at(r.run_started_at) - 5000;
/** How a run ends without having tested its code. */
const TESTED_NOTHING = new Set(['skipped', 'cancelled', 'startup_failure']);
const failed = (j: Job) => j.conclusion === 'failure' || j.conclusion === 'timed_out';
const names = (xs: { name: string }[]) => xs.map((x) => x.name).join(', ');
/** A PC lent to the pool ran it, and nobody waits on its output: a citadel-cloud run's caller reads the failure itself, and so does a ship's own check (tools/own-check.sh, check/<branch>). */
const looksUp = (r: Run, j: Job) => j.conclusion === 'failure' && !!j.labels?.includes('self-hosted') && fileOf(r) !== HEAVY_WORKFLOW && !/^check\//.test(r.head_branch ?? '');

/** Whether a failed step ended on a failed address lookup: one just above the error that ended it, not one it got past or another step's. */
export function lookupFailed(log: string, step: NonNullable<Job['steps']>[number]): boolean {
  if (!NO_LOOKUP.test(log)) return false;
  const [from, to] = [at(step.started_at), at(step.completed_at) + 1000]; // GitHub cuts a step's times to the second
  const lines = log.split('\n').flatMap((l) => {
    const [, t, said] = /^\uFEFF?(\S+Z) (.*)/.exec(l) ?? [];
    return t && at(t) >= from && at(t) < to && !said.startsWith('\x1b[36;1m') ? [said] : []; // the cyan lines are the step's own script
  });
  let end = lines.findIndex((l) => /^##\[error\].*\bexit code \d+/.test(l));
  if (end < 0) end = lines.findLastIndex((l) => l.startsWith('##[error]'));
  return lines.slice(0, end + 1).some((l, i) => {
    if (!NO_LOOKUP.test(l)) return false;
    let last = i;
    while (last < end && SAME_MESSAGE.test(lines[last + 1])) last++;
    return end - last <= LAST_LINES;
  });
}

export class LostJobs {
  private d: LostDeps;
  private kept = new Map<number, Lost[]>();
  /** Failed job id → why it runs again, or null: an ended job's annotations and log don't change. */
  private known = new Map<number, Why | null>();

  constructor(d: LostDeps) {
    this.d = d;
  }

  private records(project: number): Lost[] {
    let recs = this.kept.get(project);
    if (!recs) this.kept.set(project, (recs = this.d.store.getSetting<Lost[]>(`ci-lost:${project}`) ?? []));
    return recs;
  }

  private save(p: Project) {
    this.d.store.setSetting(`ci-lost:${p.id}`, this.records(p.id));
  }

  private async read<T>(p: Project, path: string): Promise<T | null> {
    const a = await this.d.get(path, null, this.d.as(p), true);
    if (rateLimited(a)) throw new RateLimited();
    if (a.status === 403 || a.status === 404) return null;
    if (a.status !== 200) throw new GhError(a.status, path);
    return a.body as T;
  }

  /** A job's annotations; null when GitHub wouldn't show them. */
  private notes = async (p: Project, slug: string, id: number) => (await this.read<GhNote[]>(p, `repos/${slug}/check-runs/${id}/annotations`))?.map((n) => String(n?.message ?? '')) ?? null;

  private async whyOf(p: Project, slug: string, r: Run, j: Job, now: number): Promise<Why | null> {
    if (!failed(j) || !j.runner_name) return null;
    const had = this.known.get(j.id);
    if (had !== undefined) return had;
    const notes = await this.notes(p, slug, j.id);
    if (!notes) return null; // unread: asked again next time
    const age = now - at(j.completed_at);
    let why: Why | null = notes.some((m) => LOST_SAID.test(m)) ? 'machine' : null;
    let unread = false;
    const step = j.steps?.find((x) => x.conclusion === 'failure');
    if (!why && step && looksUp(r, j)) {
      const log = await this.d.log(slug, j.id, this.d.as(p));
      unread = log === null && age <= LOG_MS;
      if (log && lookupFailed(log, step)) why = 'lookup';
    }
    if (why || (age > NOTE_MS && !unread)) this.know(j.id, why);
    return why;
  }

  private know(job: number, why: Why | null) {
    this.known.set(job, why);
    if (this.known.size > 2000) this.known.delete(this.known.keys().next().value!);
  }

  /** A run's jobs to run again that weren't since: this attempt's, and an earlier one's still left on its record. */
  private async lostIn(p: Project, slug: string, r: Run, jobs: Job[], rec: Lost | undefined, now: number): Promise<{ job: Job; why: Why }[]> {
    const out: { job: Job; why: Why }[] = [];
    for (const job of jobs) {
      const left = rec?.left.includes(job.name) && (rec.jobs.find((x) => x.name === job.name)?.lookup ? 'lookup' : 'machine');
      const why = failed(job) && (ranIn(r, job) ? await this.whyOf(p, slug, r, job, now) : left);
      if (why) out.push({ job, why });
    }
    return out;
  }

  /** Whether a job was run again as often as its cause allows. */
  private spent = (rec: Lost | undefined, name: string, why: Why) => (why === 'lookup' ? !!rec?.looked?.includes(name) : (rec?.moves[name] ?? 0) >= MOST);

  /** Looks at a run, and keeps a record when a job of it is to run again. */
  private async note(p: Project, slug: string, r: Run, jobs: Job[], now: number): Promise<Lost | null> {
    const had = () => this.records(p.id).find((x) => x.run === r.id);
    if (!mine(r) || (had()?.attempt ?? 0) >= attemptOf(r)) return null;
    if (r.status === 'completed' && r.conclusion !== 'failure') return null;
    if (r.status === 'completed' && now - at(r.updated_at ?? r.created_at) > FRESH_MS) {
      // History, or one given up on whose record is gone. Remembered, so a pull request left red isn't read again every poll.
      for (const j of jobs) if (failed(j)) this.know(j.id, null);
      return null;
    }
    const lost = await this.lostIn(p, slug, r, jobs, had(), now);
    const was = had(); // the other caller (moving, pass) may have kept it meanwhile
    if (!lost.length || (was?.attempt ?? 0) >= attemptOf(r)) return null;
    if (was?.step === 'asking') this.end(p, was, 'moved'); // a restart cut the ask off, GitHub took it, and it was lost again since
    const rec: Lost = {
      run: r.id,
      name: r.name,
      branch: r.head_branch,
      attempt: attemptOf(r),
      jobs: lost.map(({ job: j, why }) => ({
        id: j.id,
        name: j.name,
        machine: poolMachineName(j.runner_name ?? '', (m) => this.d.store.getMachine(m)?.name) ?? j.runner_name ?? undefined,
        ...(why === 'lookup' && { lookup: true }),
      })),
      left: lost.map((x) => x.job.name),
      moves: was?.moves ?? {},
      ...(was?.looked && { looked: was.looked }),
      at: now,
      step: 'waiting',
    };
    if (was) Object.assign(was, { why: undefined }, rec);
    else this.records(p.id).push(rec);
    this.save(p);
    return was ?? rec;
  }

  /** Each poll: finds the runs with a lost job, and runs those jobs again. `jobs`: the listed runs' jobs. */
  async pass(p: Project, slug: string, runs: Run[], jobs: Job[], now: number): Promise<void> {
    this.kept.set(
      p.id,
      this.records(p.id).filter((r) => now - r.at < KEEP_MS),
    );
    for (const r of runs) {
      const its = jobs.filter((j) => j.run_id === r.id);
      if (its.some(failed)) await this.note(p, slug, r, its, now);
    }
    for (const rec of this.records(p.id)) if (rec.step === 'waiting' || rec.step === 'asking') await this.move(p, slug, rec, now);
  }

  private end(p: Project, rec: Lost, step: 'moved' | 'told' | 'left', why?: string) {
    rec.step = step;
    if (why) rec.why = why;
    if (step === 'moved') {
      for (const n of rec.asked ?? [])
        if (rec.jobs.find((j) => j.name === n)?.lookup) rec.looked = [...(rec.looked ?? []), n];
        else rec.moves[n] = (rec.moves[n] ?? 0) + 1;
      rec.left = rec.left.filter((n) => !rec.asked?.includes(n));
    }
    this.save(p);
    const what = `${this.jobsOf(rec)} of run ${rec.run} (${rec.name} on ${rec.branch}), ${this.cause(
      rec,
      (m) => `lost with ${m}`,
      (m) => `whose address lookup failed on ${m}`,
    )}`;
    this.log(p, step === 'moved' ? `${what}: runs again (attempt ${rec.attempt + 1}) on a machine with room` : `${what}: not run again: ${why}`);
  }

  private log(p: Project, line: string) {
    console.log(`CI lost job: ${p.name}: ${line}`);
    this.d.store.addHealthEvent('ci-lost', Date.now(), null, `${p.name}: ${line}`);
  }

  /** The jobs a record's line is about: once moved, those the re-run took. */
  private jobsOf = (rec: Lost) => (rec.step === 'moved' && rec.asked?.length ? rec.asked.join(', ') : names(rec.jobs));
  /** What became of those jobs, on which machines. */
  private cause(rec: Lost, lost: (machines: string) => string, lookup: (machines: string) => string): string {
    const its = rec.step === 'moved' && rec.asked?.length ? rec.jobs.filter((j) => rec.asked!.includes(j.name)) : rec.jobs;
    const on = (is: boolean) => [...new Set(its.filter((j) => !!j.lookup === is).map((j) => j.machine ?? 'its machine'))].join(' and ');
    return [on(false) && lost(on(false)), on(true) && lookup(on(true))].filter(Boolean).join(', ');
  }

  private async move(p: Project, slug: string, rec: Lost, now: number): Promise<void> {
    const path = `repos/${slug}/actions/runs/${rec.run}`;
    const r = await this.read<Run>(p, path);
    if (!r) return;
    // Past its attempt: our own ask that a restart cut off, else someone's re-run.
    if (attemptOf(r) > rec.attempt) return this.end(p, rec, rec.step === 'asking' ? 'moved' : 'left', rec.step === 'asking' ? undefined : 'someone re-ran it');
    if (r.status !== 'completed') return;
    if (r.conclusion === 'cancelled') return this.end(p, rec, 'left', 'the run was cancelled');
    const jobs = (await this.read<GhBody>(p, `${path}/jobs?per_page=100`))?.jobs ?? [];
    const lost = await this.lostIn(p, slug, r, jobs, rec, now);
    if (!lost.length) {
      // GitHub's jobs trail its run for a moment; past that its red shows.
      if (now - at(r.updated_at) > WAIT_MS) this.end(p, rec, 'told', 'GitHub no longer lists the job');
      return;
    }
    for (const j of jobs.filter((x) => x.conclusion === 'cancelled')) if ((await this.notes(p, slug, j.id))?.some((m) => STOPPED_SAID.test(m))) return this.end(p, rec, 'left', 'the run was cancelled');
    // A newer run of its kind (the next push, the next night) tests newer code; one by hand has inputs of its own, so none replaces it.
    if (!/_dispatch$/.test(r.event ?? '')) {
      const kin = (await this.read<GhBody>(p, `repos/${slug}/actions/workflows/${r.workflow_id}/runs?branch=${encodeURIComponent(r.head_branch)}&per_page=20`))?.workflow_runs ?? [];
      if (kin.some((x) => x.id > r.id && x.event === r.event && !TESTED_NOTHING.has(x.conclusion ?? ''))) return this.end(p, rec, 'left', `a newer run on ${r.head_branch} took its place`);
    }
    const can = lost.filter((x) => !this.spent(rec, x.job.name, x.why)).map((x) => x.job);
    if (!can.length) return this.end(p, rec, 'told', lost.some((x) => x.why === 'machine') ? `it lost its machine ${MOST + 1} times` : 'its address lookup failed again');
    // A run started in a busy concurrency group can cancel the run going or waiting there, so this one waits for it to free.
    const yml = await workflowYml(slug, r, (x) => this.read(p, x));
    if ((yml === null || groupOf(yml) !== null) && (await groupBusy(slug, r, groupPerRef(yml), (x) => this.read(p, x)))) {
      if (now - at(r.updated_at) > GROUP_MS) this.end(p, rec, 'told', `other runs of ${rec.name} kept its concurrency group busy for ${GROUP_MS / 3600_000} hours`);
      return;
    }
    // Every failure lost: all at once. Else one job at a time (what needs it runs too), and the others' own reds stay.
    const all = can.length === jobs.filter(failed).length;
    const now1 = all ? can : can.slice(0, 1);
    rec.jobs = lost.map(({ job: j, why }) => rec.jobs.find((x) => x.name === j.name) ?? { id: j.id, name: j.name, ...(why === 'lookup' && { lookup: true }) });
    rec.left = can.map((j) => j.name);
    rec.asked = now1.map((j) => j.name);
    rec.step = 'asking';
    this.save(p); // before the ask: a restart then finds the next attempt, or asks for it
    const { status } = await this.d.post(all ? `${path}/rerun-failed-jobs` : `repos/${slug}/actions/jobs/${now1[0].id}/rerun`, this.d.as(p)).catch(() => ({ status: 0 }));
    if (status >= 200 && status < 300) return this.end(p, rec, 'moved');
    const after = await this.read<Run>(p, path).catch(() => null);
    // Taken after all (its answer lost), or someone's re-run came first: either way it runs once.
    if (after && attemptOf(after) > rec.attempt) return this.end(p, rec, 'moved');
    rec.step = 'waiting';
    // GitHub down or busy (no answer, a 5xx, a 429) is asked again next poll.
    if ((status === 0 || status === 429 || status >= 500) && now - at(r.updated_at) < WAIT_MS) return this.save(p);
    this.end(p, rec, 'told', `GitHub refused the re-run (HTTP ${status})`);
  }

  /** The runs as people should see them: one whose lost jobs are being moved isn't red, it waits. */
  hide(project: number, runs: Run[]): Run[] {
    const recs = this.records(project);
    return runs.map((r) => {
      const rec = r.status === 'completed' ? recs.find((x) => x.run === r.id) : undefined;
      return rec && attemptOf(r) <= rec.attempt && COMING.has(rec.step) ? { ...r, status: 'queued', conclusion: null } : r;
    });
  }

  /**
   * Whether a run that reads failed has its lost jobs coming back, so nobody is told it failed yet. `job`: the failed job
   * asked about, for a reader whose answer still shows the attempt before.
   */
  async moving(p: Project, slug: string, run: number, job?: number, now = Date.now()): Promise<boolean> {
    const rec = () => this.records(p.id).find((x) => x.run === run);
    const known = rec();
    try {
      if (job && this.known.get(job) === null) return false; // read before: red on its own
      if (job && rec()?.step === 'moved' && rec()!.jobs.some((j) => j.id === job)) return true;
      const r = await this.read<Run>(p, `repos/${slug}/actions/runs/${run}`);
      if (!r || !mine(r)) return false;
      if ((rec()?.attempt ?? 0) < attemptOf(r)) await this.note(p, slug, r, (await this.read<GhBody>(p, `repos/${slug}/actions/runs/${run}/jobs?per_page=100`))?.jobs ?? [], now);
      const is = rec();
      if (!is || attemptOf(r) !== is.attempt || !COMING.has(is.step)) return false;
      if (!job || is.jobs.some((j) => j.id === job)) return true;
      const j = await this.read<Job>(p, `repos/${slug}/actions/jobs/${job}`);
      const why = j && (await this.whyOf(p, slug, r, j, now)); // lost after the record was made; one red on its own tests is told
      return !!why && !this.spent(is, j.name, why);
    } catch {
      return !!known && COMING.has(known.step); // GitHub didn't say: what was known before stands
    }
  }

  /** A run's line on the CI page. */
  said(project: number, r: Run): { lost: string } | undefined {
    const rec = this.records(project).find((x) => x.run === r.id);
    if (!rec || rec.step === 'left') return undefined;
    const what = `${this.jobsOf(rec)}: ${this.cause(
      rec,
      (m) => `${m} dropped off the network`,
      (m) => `${m} couldn't look up a network address`,
    )}`;
    const ended = r.status === 'completed' && attemptOf(r) > rec.attempt;
    const moved = ended ? `${what}, so it was run again` : `${what}; queued again for a machine with room`;
    return { lost: rec.step === 'moved' ? `${moved}${rec.left.length ? `; ${rec.left.join(', ')} after it` : ''}` : rec.step === 'told' ? `${what}. Not run again: ${rec.why}` : `${what}; it runs again once the rest of the run ends` };
  }
}
