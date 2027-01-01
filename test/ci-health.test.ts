// CI health (src/ci-health.ts, #368): the four rules on GitHub answers shaped like Peek Auras' real ones, and the
// poller putting and clearing admins' Mandate alerts.
import { ONE_JOB_RUNNER } from '../src/ci-runner.ts';
import { perigeeRunner } from '../src/runner-fallback.ts';
import { poolName } from '../src/runner-slots.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  CiHealth,
  humanText,
  taskmastersFor,
  HUNG_MS,
  bundleTitle,
  deadGroups,
  deadProblem,
  ghGet,
  itemKey,
  itemText,
  neverStarted,
  servers,
  hungProblems,
  redProblem,
  skippedJobs,
  verdictPair,
  type GhAnswer,
  type Problem,
  type Job,
  type Run,
  firstTickDelay,
  START_DELAY_MS,
  clock,
  CHAT_STEP,
  ORPHAN_MS,
  orphanRuns,
  landProblems,
  landStep,
  newLandState,
  RED_FIX_MS,
  redTold,
  type LandState,
  runMinion,
} from '../src/ci-health.ts';
import { addRunnerWaiter, registerRunnersBack, runnerWaiters } from '../src/runners-back.ts';
import { deliveriesOf, Outbox, type OutboxRunner } from '../src/outbox.ts';
import { fake } from './typed.ts';
import { Contraptions } from '../src/contraptions.ts';
import { quietUntil, type AlertPart } from '../src/alert-wakes.ts';
import { Store } from '../src/db.ts';
import type { GhRunnersMode } from '../src/db-rows.ts';
import { machineRoutes } from '../src/routes/machines.ts';
import { Readable } from 'node:stream';
import { fellBackWhy } from '../src/ci-land-gate.ts';
import { thrown } from '../src/thrown.ts';

const root = mkdtempSync(join(tmpdir(), 'ci-health-'));
after(() => rmSync(root, { recursive: true, force: true }));

const NOW = Date.parse('2026-11-05T20:00:00Z'); // noon PST: outside the 2-9 AM quiet hours that push back a held ring (#1662)
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;
// GitHub's annotation on Peek's 11-05 hosted jobs (run 42005206342).
const BILLING = "The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings";

let ids = 1000;
function job(fields: Partial<Job> = {}): Job {
  return { id: ids++, run_id: 1, name: 'build', status: 'completed', conclusion: 'success', created_at: iso(HOUR), runner_name: 'DESKTOP-G248IJ8', labels: ['peek-auras-ci'], steps: [{}, {}], ...fields };
}
// The billing job exactly as GitHub lists it: failed, 0 steps, no runner.
const dead = (msAgo: number, fields: Partial<Job> = {}) => job({ conclusion: 'failure', runner_name: '', steps: [], labels: ['windows-latest'], created_at: iso(msAgo), ...fields });
function runOf(fields: Partial<Run> = {}): Run {
  return { id: ids++, name: 'desktop', workflow_id: 7, head_branch: 'main', head_sha: `${ids}abcdef0123`, status: 'completed', conclusion: 'success', created_at: iso(HOUR), ...fields };
}

// Peek's runners as GitHub lists them: four Windows runners on one PC, labelled peek-auras-ci.
const peekRunner = (name: string, status: string, label = 'peek-auras-ci') => ({ name, status, labels: [{ name: 'self-hosted' }, { name: 'Windows' }, { name: 'X64' }, { name: label }] });
const queued = (msAgo: number, labels = ['self-hosted', 'peek-auras-ci']) => job({ status: 'queued', conclusion: null, runner_name: null, steps: [], labels, created_at: iso(msAgo) });

test("servers: the repo's runners carrying every label a job asks for, matched case-blind", () => {
  assert.equal(servers([peekRunner('A', 'online', 'PEEK-AURAS-CI')], { labels: ['peek-auras-ci'] }).length, 1, 'labels match case-blind');
  assert.equal(servers([peekRunner('A', 'online')], { labels: ['peek-auras-ci', 'gpu'] }).length, 0, 'every label, not one');
});

test("a runner on one job over 2 h rings as probably hung; under that is the page's (#968)", () => {
  const running = (msAgo: number) => job({ status: 'in_progress', conclusion: null, run_id: 44370680700, name: 'windows', runner_name: 'DESKTOP-G248IJ8-3', started_at: iso(msAgo) });
  assert.deepEqual(hungProblems([running(HUNG_MS - MIN), queued(3 * HOUR)], NOW), []);
  const [p] = hungProblems([running(HUNG_MS)], NOW);
  assert.equal(p.key, 'hung:DESKTOP-G248IJ8-3');
  assert.equal(p.title, `CI: runner DESKTOP-G248IJ8-3 has run windows (run 44370680700) since ${clock(NOW - HUNG_MS)}`);
  assert.match(p.why!, /probably hung/);
  assert.match(p.fix!, /^cancel run 44370680700 on GitHub/);
  // #1662 ("After the wait, if nobody's on it"): its Taskmaster has the first hour, then it rings.
  assert.deepEqual([p.quiet, p.held, p.since], [true, NOW + HOUR, NOW]);
  assert.equal(hungProblems([running(HUNG_MS + HOUR)], NOW)[0].quiet, undefined, 'an hour after it counted as hung: it rings');
});

test('a long job running inside its deadline is not hung; past it, it rings as a long job; any other job over 2 h still rings (#1601)', () => {
  const run = 45038989266;
  const hrs = (n: number) => n * HOUR;
  const running = (msAgo: number, run_id = run) => job({ status: 'in_progress', conclusion: null, run_id, name: 'heavy', runner_name: 'DESKTOP-G248IJ8-linux-3', started_at: iso(msAgo) });
  const long = (command: string, state: 'running' | 'done' = 'running') => [{ run_id: run, state, command, started_at: NOW - hrs(3) }];
  assert.deepEqual(hungProblems([running(hrs(3))], NOW, long('DEADLINE_MIN=330 ./x')), [], 'inside its own deadline');
  assert.deepEqual(hungProblems([running(hrs(5))], NOW, long('make')), [], 'no DEADLINE_MIN: the 6 h cap');
  const [p] = hungProblems([running(hrs(6))], NOW, [{ ...long('DEADLINE_MIN=330 ./x')[0], started_at: NOW - hrs(6) }]);
  assert.match(p.title, /a long job.*past its 330 min deadline/);
  assert.equal(hungProblems([running(hrs(3))], NOW).length, 1, 'not a long job: rings');
  assert.equal(hungProblems([running(hrs(3), 999)], NOW, long('make')).length, 1, 'another run: rings');
  assert.equal(hungProblems([running(hrs(3))], NOW, long('make', 'done')).length, 1, 'an ended record: rings');
});

test('jobs that never started group by labels, apart from red tests, until a job with those labels starts', () => {
  assert.equal(neverStarted(dead(HOUR)), true);
  assert.equal(neverStarted(job({ conclusion: 'failure' })), false, 'a red test ran steps on a runner');
  assert.equal(neverStarted(dead(HOUR, { conclusion: 'cancelled' })), false, 'cancelled before starting is not dead');
  assert.equal(neverStarted(dead(HOUR, { conclusion: 'startup_failure' })), false, "a broken workflow file is the branch's own problem");

  const jobs = [
    dead(5 * HOUR),
    job({ labels: ['windows-latest'], created_at: iso(4 * HOUR) }), // started: what died before it is over
    dead(3 * HOUR),
    dead(2 * HOUR),
    dead(HOUR),
    job({ conclusion: 'failure', created_at: iso(HOUR) }), // a red test on the desktop runner
  ];
  const groups = deadGroups(jobs);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].labels, 'windows-latest');
  assert.equal(groups[0].dead.length, 3);
  const p = deadProblem(groups[0], BILLING);
  assert.equal(p.key, 'nostart:windows-latest');
  assert.match(p.title, /^CI: 3 jobs on windows-latest didn't start since Nov \d\d?, \d\d:\d\d PST, so they aren't test failures$/);
  assert.match(p.why!, /^GitHub says: "The job was not started because recent account payments have failed/);
  assert.match(p.fix!, /spending limit/, 'a billing block says where to fix it');
  const none = deadProblem({ labels: 'x', dead: [dead(HOUR)] }, null);
  assert.match(none.title, /1 job on x didn't start since .*, so it isn't a test failure$/);
  assert.match(none.fix!, /^check that a runner carries x/);

  assert.deepEqual(deadGroups([...jobs, job({ labels: ['windows-latest'], created_at: iso(MIN) })]), [], 'a job that started since clears it');
});

test('skippedJobs: the jobs a green run skipped that ran the time before; verdictPair finds the two runs', () => {
  const before = [job({ name: 'screen' }), job({ name: 'capture', conclusion: 'failure' }), job({ name: 'nightly', conclusion: 'skipped' })];
  const latest = runOf({ head_sha: 'a1b2c3d9999' });
  assert.deepEqual(skippedJobs([job({ name: 'screen', conclusion: 'skipped' }), job({ name: 'capture', conclusion: 'skipped' }), job({ name: 'nightly', conclusion: 'skipped' }), job({ name: 'gate' })], before), ['screen', 'capture']);
  assert.deepEqual(skippedJobs([job({ name: 'screen' }), job({ name: 'nightly', conclusion: 'skipped' })], before), []);

  const red = runOf({ conclusion: 'failure' });
  assert.equal(verdictPair([runOf({ conclusion: 'cancelled' }), red, latest]), null, 'only a green newest verdict is checked');
  assert.deepEqual(
    verdictPair([runOf({ status: 'in_progress', conclusion: null }), latest, runOf({ conclusion: 'cancelled' }), red])?.map((r) => r.id),
    [latest.id, red.id],
  );
});

test('a red on main is a quiet item while its fix is on the way, and rings when none starts in an hour or the fix does not hold (#968)', () => {
  const mark = { run: 44370680700, at: iso(2 * HOUR), told: NOW - 30 * MIN, where: 'windows › Test' };
  const red = runOf({ id: 44370680700, workflow_id: 9, conclusion: 'failure', created_at: iso(2 * HOUR) });
  const waiting = redProblem('desktop.yml', 'main', mark, red, null, NOW)!;
  assert.equal(waiting.key, 'red:9');
  assert.equal(waiting.quiet, true);
  assert.equal(waiting.title, 'CI: desktop.yml failed on main (run 44370680700, at windows › Test)');
  assert.match(waiting.fix!, new RegExp(`rings at ${clock(NOW + 30 * MIN)}`));

  const late = redProblem('desktop.yml', 'main', mark, red, null, NOW + 30 * MIN)!;
  assert.equal(late.quiet, false, 'an hour with no fix minion rings');
  assert.match(late.title, /: no fix minion started$/);

  assert.deepEqual(waiting.noFix, { ringsAt: NOW + 30 * MIN, late: false }, 'no fix minion yet says when it rings (#1078)');
  assert.equal(late.noFix?.late, true);
  const rerunning = redProblem('desktop.yml', 'main', { ...mark, rerun: { ticket: 971, sha: 'a1b2c3d9999', tip: 'x', at: NOW, run: 77, dispatched: true } }, red, { number: 971, closedAt: null }, NOW, 'o/r')!;
  assert.deepEqual(rerunning.rerun, { sha: 'a1b2c3d', url: 'https://github.com/o/r/actions/runs/77', state: 'running' });
  assert.equal(rerunning.noFix, undefined);

  const started = redProblem('desktop.yml', 'main', mark, red, { number: 971, closedAt: null }, NOW + 2 * HOUR)!;
  assert.equal(started.quiet, true);
  assert.equal(started.title, 'CI: desktop.yml failed on main (run 44370680700, at windows › Test): fix minion #971 started');

  const closed = { number: 971, closedAt: NOW + HOUR };
  assert.equal(redProblem('desktop.yml', 'main', mark, red, closed, NOW + HOUR + 30 * MIN)!.quiet, true, 'closed, and no verdict since: waiting on the next run');
  const stale = redProblem('desktop.yml', 'main', mark, red, closed, NOW + 2 * HOUR)!;
  assert.equal(stale.quiet, undefined, 'an hour after it closed with no newer run, it rings');
  assert.match(stale.title, /still red an hour after fix minion #971 closed$/);
  const after = runOf({ id: 44370699999, workflow_id: 9, conclusion: 'failure', head_sha: '323bf97aaaa', created_at: new Date(NOW + 90 * MIN).toISOString() });
  // #1662 ("Keep 1 h"): a fix that didn't hold wakes the Taskmaster at once and rings an hour after the run that showed it.
  const held = redProblem('desktop.yml', 'main', mark, after, closed, NOW + 2 * HOUR)!;
  assert.deepEqual([held.quiet, held.held], [true, NOW + 150 * MIN], 'still red after the fix closed: quiet for an hour from that run');
  assert.match(held.title, /still red after fix minion #971 closed$/);
  assert.match(held.why!, /run 44370699999 on 323bf97/);
  assert.match(held.plain!.next, new RegExp(`if it's still broken at ${clock(NOW + 150 * MIN)}, people's phones ring$`));
  assert.equal(redProblem('desktop.yml', 'main', mark, after, closed, NOW + 150 * MIN)!.quiet, undefined, 'still red after the fix closed rings an hour on');

  assert.equal(redProblem('desktop.yml', 'main', mark, runOf({ workflow_id: 9 }), null, NOW + 2 * HOUR), null, 'green says nothing');
});

test("an item reads what, why and fix, within Mandate's 500 characters", () => {
  assert.equal(itemText({ key: 'k', title: 'CI: a.', why: 'b', fix: 'c.' }), 'CI: a. Why: b. Fix: c.');
  assert.equal(itemText({ key: 'k', title: 'CI: a' }), 'CI: a.');
  assert.equal(itemText({ key: 'k', title: 'x'.repeat(600) }).length, 500);
});

test('Mandate item keys keep to its characters and length', () => {
  assert.equal(itemKey('queued:self-hosted, peek-auras-desktop'), 'ci.queued:self-hosted_peek-auras-desktop');
  assert.equal(itemKey(`runner:${'x'.repeat(200)}`).length, 128);
});

test('gh api answers parse, a 304 included (gh exits 1 on it)', async () => {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
case "$*" in
  *If-None-Match*) printf 'HTTP/2.0 304 Not Modified\\r\\nEtag: W/"e1"\\r\\n\\r\\n'; echo 'gh: HTTP 304' >&2; exit 1 ;;
  *) printf 'HTTP/2.0 200 OK\\r\\nEtag: W/"e1"\\r\\nX-Ratelimit-Remaining: 4989\\r\\n\\r\\n{"total_count":1,"runners":[{"name":"r","status":"online"}]}' ;;
esac
`,
  );
  chmodSync(join(bin, 'gh'), 0o755);
  const as = { PATH: `${bin}:${process.env.PATH}` };
  assert.deepEqual(await ghGet('repos/o/r/actions/runners', null, as), { status: 200, etag: 'W/"e1"', body: { total_count: 1, runners: [{ name: 'r', status: 'online' }] } });
  // fresh: through gh, so its exit-1 304 is parsed, not the shared answer of a moment ago.
  assert.deepEqual(await ghGet('repos/o/r/actions/runners', 'W/"e1"', as, true), { status: 304, etag: 'W/"e1"', body: null });
});

// ---------- the poller ----------

function world({ delve = false } = {}) {
  const dir = mkdtempSync(join(root, 'w-'));
  const store = new Store(join(dir, 'coordinator.db'));
  const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true });
  const josh = store.createUser({ name: 'Josh', login: 'josh' });
  const rachel = store.createUser({ name: 'Rachel', login: 'rachel', admin: true });
  const peek = store.createProject('Peek Auras', 'https://github.com/caraminden/peek-auras', cara.id);
  store.createProject('Notes', 'https://github.com/caraminden/notes', cara.id);
  store.createProject('Local', null, cara.id);
  // A second scheme with CI, sharing the desktop, when a test asks for it.
  if (delve) store.createProject('Delve', 'https://github.com/caraminden/delve', cara.id);
  const c = new Contraptions(store, 's'.repeat(40), join(dir, 'keys'));
  const mandate = c.register({ name: 'mandate', title: 'Mandate', port: 9101, icon: '/icon.svg', home_scheme: null, open_paths: '[]', default_model: 'haiku', turn_cap: 200 });
  // Cara and Josh have Mandate; Rachel, an admin, doesn't.
  store.setContraptionUser(mandate.id, cara.id, true, cara.id);
  store.setContraptionUser(mandate.id, josh.id, true, cara.id);

  const gh = {
    runners: [{ name: 'DESKTOP-G248IJ8-desktop', status: 'online' }] as { name: string; status: string; busy?: boolean; labels?: { name: string }[] }[],
    delveRunners: [] as { name: string; status: string; busy?: boolean; labels?: { name: string }[] }[],
    runnersDenied: false,
    runs: [] as Run[],
    jobs: new Map<number, Job[]>(),
    mainRuns: [] as Run[],
    // Workflow 7's green runs on any branch, and by red sha what main holds past it (compare/<sha>...main) (#2550).
    greens: [] as Run[],
    pipeline: '' as string | null,
    compare: new Map<string, { status: string; commits: { sha: string }[] }>(),
    // Workflows listed after desktop's two (#1254: citadel-heavy's).
    workflows: [] as { id: number; name: string; path: string; state: string }[],
    // GitHub's main tip, for the re-run after a red's fix ships (#1074).
    mainHead: 'aaaa000fff',
    // Whether the workflow list is whole: GitHub's own count, when a test sets one; and workflow 7 deleted.
    workflowCount: null as number | null,
    gone: false,
    // Workflow files' text by name (contents API), for the run name.
    files: new Map<string, string>(),
    // The repo's CI_RUNNER variable (the kit's switch onto GitHub's runners); null: unset (404).
    ciRunner: null as string | null,
    // Whether GitHub says the repo is private; null and it doesn't say.
    private: null as boolean | null,
    scheduled: [] as Run[],
    dispatched: [] as Run[],
    // A check run's annotations by job id; Peek's billing one for the rest.
    notes: new Map<number, { message: string; annotation_level: string }[]>(),
    calls: [] as string[],
    rateLimited: false,
    down: null as RegExp | null,
    // Paths GitHub answers 404 for: a private repo the reading login can't see (#607).
    hidden: null as RegExp | null,
  };
  const etagOf = (body: unknown) =>
    `W/"${JSON.stringify(body).length}-${JSON.stringify(body)
      .split('')
      .reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) | 0, 7)}"`;
  const get = async (path: string, etag: string | null): Promise<GhAnswer> => {
    gh.calls.push(path);
    if (gh.down?.test(path)) return { status: 502, etag: null, body: { message: 'Server Error' } };
    if (gh.hidden?.test(path)) return { status: 404, etag: null, body: { message: 'Not Found' } };
    if (gh.rateLimited) return { status: 403, etag: null, body: { message: 'API rate limit exceeded for user ID 1.' } };
    let body: unknown;
    if (path.startsWith('repos/caraminden/notes/')) body = { total_count: 0, workflows: [] };
    else if (path.endsWith('/actions/workflows?per_page=100'))
      body = { ...(gh.workflowCount != null && { total_count: gh.workflowCount }), workflows: [...(gh.gone ? [] : [{ id: 7, name: 'desktop', path: '.github/workflows/desktop.yml', state: 'active' }]), { id: 8, name: 'old', state: 'disabled_manually' }, ...gh.workflows] };
    else if (path.endsWith('/actions/runners?per_page=100') && gh.runnersDenied) return { status: 403, etag: null, body: { message: 'Resource not accessible by integration' } };
    else if (path === 'repos/caraminden/delve/actions/runners?per_page=100') body = { runners: gh.delveRunners };
    else if (path.endsWith('/actions/runners?per_page=100')) body = { runners: gh.runners };
    else if (path.includes('/actions/workflows/7/runs?branch=main')) body = { workflow_runs: gh.mainRuns };
    else if (/\/actions\/workflows\/\d+\/runs\?branch=main/.test(path)) body = { workflow_runs: [] };
    else if (path.includes('/contents/tools/pipeline-files.txt') && gh.pipeline != null) body = { content: Buffer.from(gh.pipeline).toString('base64') };
    else if (path.endsWith('/actions/workflows/7/runs?status=success&per_page=50')) body = { workflow_runs: gh.greens };
    else if (gh.compare.has(/\/compare\/(\w+)\.\.\.main/.exec(path)?.[1] ?? '')) body = gh.compare.get(/compare\/(\w+)\./.exec(path)![1]);
    else if (path.endsWith('/branches/main')) body = { name: 'main', commit: { sha: gh.mainHead } };
    else if (path.endsWith('/actions/variables/CI_RUNNER') && gh.ciRunner != null) body = { name: 'CI_RUNNER', value: gh.ciRunner };
    // Peek's own; any other repo has none.
    else if (path.endsWith('/actions/runs?event=schedule&branch=main&per_page=20')) body = { workflow_runs: path.startsWith('repos/caraminden/peek-auras/') ? gh.scheduled : [] };
    else if (path.endsWith('/actions/runs?event=workflow_dispatch&per_page=50')) body = { workflow_runs: path.startsWith('repos/caraminden/peek-auras/') ? gh.dispatched : [] };
    else if (path.endsWith('/actions/runs?per_page=50')) body = { workflow_runs: gh.runs };
    else if (gh.files.has(/\/contents\/\.github\/workflows\/([^?]+)/.exec(path)?.[1] ?? '')) body = { content: Buffer.from(gh.files.get(/workflows\/([^?]+)/.exec(path)![1])!).toString('base64') };
    else if (/^repos\/caraminden\/[^/]+$/.test(path)) body = { default_branch: 'main', ...(gh.private != null && { private: gh.private }) };
    else if (/\/runs\/\d+\/jobs/.test(path)) body = { jobs: gh.jobs.get(Number(/runs\/(\d+)\//.exec(path)![1])) ?? [] };
    // One run read on its own, and a workflow's runs by status (#2582: is a pending run's concurrency group free?).
    else if (/\/actions\/runs\/\d+$/.test(path)) {
      const r = gh.runs.find((x) => x.id === Number(/runs\/(\d+)$/.exec(path)![1]));
      if (!r) return { status: 404, etag: null, body: { message: 'Not Found' } };
      body = r;
    } else if (/\/actions\/workflows\/\d+\/runs\?status=\w+&per_page=100$/.test(path)) {
      const [, wf, st] = /workflows\/(\d+)\/runs\?status=(\w+)&/.exec(path)!;
      body = { workflow_runs: gh.runs.filter((r) => r.workflow_id === Number(wf) && r.status === st) };
    } else if (/check-runs\/\d+\/annotations/.test(path)) body = gh.notes.get(Number(/check-runs\/(\d+)\//.exec(path)![1])) ?? [{ message: BILLING, annotation_level: 'failure' }];
    else return { status: 404, etag: null, body: { message: 'Not Found' } };
    const tag = etagOf(body);
    return etag === tag ? { status: 304, etag: tag, body: null } : { status: 200, etag: tag, body };
  };
  const puts: [string, string, string | null][] = [];
  const parts: (AlertPart[] | undefined)[] = [];
  const from: string[] = [];
  const quiet: string[] = [];
  const links: (string | undefined)[] = [];
  const mandateUp = { ok: true };
  // By scheme name: the runner pool's machines that can take its jobs now, and those refusing every start (#2320, a problem that rings at once).
  const able = new Map<string, string[]>();
  const refused = new Map<string, string[]>();
  const deps = {
    as: () => undefined,
    get,
    mandate: async (p: { name: string }, u: { name: string }, key: string, title: string | null, q?: boolean, link?: string, about?: AlertPart[]) => {
      puts.push([u.name, key, title]);
      links.push(link);
      parts.push(about);
      from.push(p.name);
      if (q) quiet.push(key);
      return mandateUp.ok;
    },
    pool: ((p: { id: number }) => able.get(store.getProject(p.id)?.name ?? '') ?? null) as ((p: { id: number }) => string[] | null) | undefined,
    poolRefusals: ((p: { id: number }) => (refused.get(store.getProject(p.id)?.name ?? '') ?? []).map((machine) => ({ machine, why: 'this agent only adds, lists and removes runners' }))) as ((p: { id: number }) => { machine: string; why: string }[]) | undefined,
    poolStuck: undefined as ((p: { id: number }) => { repo: string; scheme: number; job: string; run: number; queuedAt: number; why: string; whyAt: number }[] | null) | undefined,
    poolStranded: undefined as ((p: { id: number }) => { job: string; labels: string[] }[]) | undefined,
    poolOversize: undefined as ((p: { id: number }) => { job: string; size: number; line: number; machine: string; threads: number }[]) | undefined,
  };
  return { store, peek, gh, puts, parts, from, quiet, links, mandateUp, deps, able, refused, health: new CiHealth(store, deps) as CiHealth };
}

// Peek's desktop runner as GitHub lists it, and a job on its label waiting.
const desk = (status: string, name = 'DESKTOP-G248IJ8-desktop') => ({ name, status, labels: [{ name: 'self-hosted' }, { name: 'peek-auras-ci' }] });
const waitingRun = (w: ReturnType<typeof world>, t: number, id = 3001) => {
  const r = runOf({ id, status: 'queued', conclusion: null, created_at: new Date(t).toISOString() });
  w.gh.runs = [r, ...w.gh.runs];
  w.gh.jobs.set(id, [job({ run_id: id, status: 'queued', conclusion: null, runner_name: null, steps: [], labels: ['self-hosted', 'peek-auras-ci'], created_at: r.created_at })]);
};

test('the CI page reads each scheme it may see: runners with their job, the queue, verdicts on main with skipped jobs, runs and open problems; items link it (#968)', async () => {
  const w = world();
  w.gh.runners = [{ ...desk('online'), busy: true }, desk('offline', 'DESKTOP-G248IJ8-2')];
  const running = runOf({ id: 4001, status: 'in_progress', conclusion: null, created_at: iso(5 * MIN) });
  w.gh.runs = [running];
  w.gh.jobs.set(4001, [
    job({ run_id: 4001, name: 'tests', status: 'in_progress', conclusion: null, runner_name: 'DESKTOP-G248IJ8-desktop', created_at: iso(5 * MIN) }),
    job({ run_id: 4001, name: 'lint', status: 'queued', conclusion: null, runner_name: null, steps: [], labels: ['self-hosted', 'peek-auras-ci'], created_at: iso(4 * MIN) }),
  ]);
  // Green that skipped the Windows job the red before it ran.
  w.gh.mainRuns = [runOf({ id: 5002, conclusion: 'success', created_at: iso(HOUR) }), runOf({ id: 5001, conclusion: 'failure', created_at: iso(2 * HOUR) })];
  w.gh.jobs.set(5002, [job({ run_id: 5002, name: 'windows', conclusion: 'skipped' })]);
  w.gh.jobs.set(5001, [job({ run_id: 5001, name: 'windows', conclusion: 'failure' })]);
  await w.health.tick(NOW);
  waitingRun(w, NOW);
  w.refused.set('Peek Auras', ['cara-desktop']);
  await w.health.tick(NOW + 10 * MIN);

  const [peek, ...rest] = w.health.snapshot(() => true);
  assert.deepEqual(rest, [], 'only schemes whose repo has CI are listed: Notes has no workflows');
  assert.equal(peek.name, 'Peek Auras');
  const v = peek.view!;
  assert.equal(v.branch, 'main');
  assert.deepEqual(
    v.runners!.map((r) => [r.name, r.status]),
    [
      ['DESKTOP-G248IJ8-desktop', 'online'],
      ['DESKTOP-G248IJ8-2', 'offline'],
    ],
  );
  assert.ok(
    v.waiting.some((j) => j.name === 'lint'),
    'the queue lists the waiting job',
  );
  assert.deepEqual(
    v.workflows.map((x) => [x.name, x.verdict?.conclusion, x.skipped]),
    [['desktop', 'success', ['windows']]],
  );
  assert.ok(v.runs.some((r) => r.id === 3001 && r.url.endsWith('/runs/3001')));
  assert.ok(
    peek.problems.some((x) => x.key.startsWith('pool-refused:')),
    'the ringing problem is on the page with its why and fix',
  );
  assert.ok(peek.problems.every((x) => x.why && x.fix));
  assert.equal(w.links.at(-1), '/c/#/home/broken', "the alarm opens Home's Broken now list (#1662: Cara's pick, the ring links to the list)");
  assert.deepEqual(
    w.health.snapshot((id) => id !== w.peek.id),
    [],
    "a scheme they can't see isn't listed",
  );
});

test('#2320: a pool scheme whose machines refuse every start gets a runners-down problem with the refusal as the reason; runners-back waits', async () => {
  const w = world();
  w.deps.pool = (p) => (p.id === w.peek.id ? [] : null);
  w.deps.poolRefusals = (p) => (p.id === w.peek.id ? [{ machine: 'cara-desktop', why: 'this agent only adds, lists and removes runners' }] : []);
  w.gh.runners = [desk('online')];
  await w.health.tick(NOW);
  const [peek] = w.health.snapshot(() => true);
  const item = peek.problems.find((x) => x.key.startsWith('pool-refused:'));
  assert.ok(item, 'a problem names it');
  assert.match(item!.why!, /cara-desktop.*this agent only adds, lists and removes runners/);
  assert.match(item!.fix!, /update the runner agent on cara-desktop/);
});

test('#2385: a queued pool job whose labels no runner serves is a problem naming the job and its label, one per job name', async () => {
  const w = world();
  w.deps.pool = (p) => (p.id === w.peek.id ? ['cara-desktop'] : null);
  w.deps.poolStranded = (p) =>
    p.id === w.peek.id
      ? [
          { job: 'heavy', labels: ['self-hosted', 'peek-auras-heavy'] },
          { job: 'heavy', labels: ['self-hosted', 'peek-auras-heavy'] },
        ]
      : [];
  w.gh.runners = [desk('online')];
  await w.health.tick(NOW);
  const [peek] = w.health.snapshot(() => true);
  const items = peek.problems.filter((x) => x.key.startsWith('pool-stranded:'));
  assert.equal(items.length, 1, 'one per job name');
  assert.match(items[0].title, /heavy asks for peek-auras-heavy, which no runner serves/);
  assert.match(items[0].fix!, /peek-auras-ci/);
});

test("#2554: a job kind over its line is a quiet problem that wakes its scheme's Taskmaster once, never people's phones", async () => {
  const w = world();
  const told: [string, string][] = [];
  w.deps.pool = (p) => (p.id === w.peek.id ? ['cara-desktop', 'caras-laptop'] : null);
  w.deps.poolOversize = (p) => (p.id === w.peek.id ? [{ job: 'build', size: 20, line: 6, machine: 'caras-laptop', threads: 16 }] : []);
  w.health = new CiHealth(w.store, { ...w.deps, tell: (p, text) => (told.push([p.name, text]), true) });
  w.gh.runners = [desk('online')];
  const t = NOW + 10 * HOUR; // daytime: no overnight hold
  await w.health.tick(t);
  await w.health.tick(t + 10 * MIN);
  const [peek] = w.health.snapshot(() => true);
  const item = peek.problems.find((x) => x.key.startsWith('pool-oversize:'));
  assert.ok(item, 'a problem names it');
  assert.match(item!.title, /Peek Auras's build books 20 threads, over its line of 6/);
  assert.match(item!.why!, /half the CI room of the smallest machine lending it that kind of job \(caras-laptop, 16 threads\)/);
  assert.match(item!.fix!, /6 threads or fewer.*citadel:ci-store/);
  assert.equal(item!.quiet, true, "people's phones don't ring");
  assert.deepEqual(
    told.map(([p, text]) => [p, /build books 20 threads/.test(text), /Nobody's phone rings/.test(text)]),
    [['Peek Auras', true, true]],
    'its Taskmaster, once over two polls',
  );
  assert.deepEqual(
    w.puts.filter(([, , text]) => text),
    [],
    'no phone item opens for it',
  );
});

test('#2602: a job accepted over its line raises no problem or tell; an unmarked one still does; one grown past 1.5 times what was accepted comes back; Undo too', async () => {
  const w = world();
  const told: string[] = [];
  let size = 14;
  w.deps.pool = (p) => (p.id === w.peek.id ? ['cara-desktop', 'caras-laptop'] : null);
  w.deps.poolOversize = (p) =>
    p.id === w.peek.id
      ? [
          { job: 'test', size, line: 6, machine: 'caras-laptop', threads: 16 },
          { job: 'lint', size: 12, line: 6, machine: 'caras-laptop', threads: 16 },
        ]
      : [];
  w.health = new CiHealth(w.store, { ...w.deps, tell: (_p, text) => (told.push(text), true) });
  w.gh.runners = [desk('online')];
  const t = NOW + 10 * HOUR;
  const keys = () =>
    w.health
      .snapshot(() => true)
      .find((s) => s.id === w.peek.id)!
      .problems.filter((x) => x.key.startsWith('pool-oversize:'))
      .map((x) => x.key.split(':')[2])
      .sort();
  await w.health.tick(t);
  assert.deepEqual(keys(), ['lint', 'test'], 'both unmarked: both are problems');
  const a = w.health.acceptOversize(w.store.getProject(w.peek.id)!, 'test', 'Cara', 'one job again');
  assert.deepEqual([a.size, a.by, a.why], [14, 'Cara', 'one job again']);
  assert.deepEqual(keys(), ['lint'], 'the mark takes effect at once, before the next poll');
  const told0 = told.length;
  await w.health.tick(t + 10 * MIN);
  assert.deepEqual(keys(), ['lint'], 'and stays after it');
  assert.ok(
    told.slice(told0).every((x) => !/test books/.test(x)),
    'no tell for the marked job',
  );
  assert.deepEqual(
    w.health
      .snapshot(() => true)
      .find((s) => s.id === w.peek.id)!
      .accepted?.map((x) => [x.job, x.size, x.by]),
    [['test', 14, 'Cara']],
    'listed as accepted',
  );
  size = 21;
  await w.health.tick(t + 20 * MIN);
  assert.deepEqual(keys(), ['lint'], '1.5 times what was accepted is still inside it');
  size = 22;
  await w.health.tick(t + 30 * MIN);
  assert.deepEqual(keys(), ['lint', 'test'], 'clearly past it: a problem again');
  size = 14;
  await w.health.tick(t + 40 * MIN);
  w.health.undoOversize(w.store.getProject(w.peek.id)!, 'test');
  await w.health.tick(t + 50 * MIN);
  assert.deepEqual(keys(), ['lint', 'test'], 'Undo brings it back at the next poll');
  assert.throws(() => w.health.acceptOversize(w.store.getProject(w.peek.id)!, 'nope', 'Cara', undefined), /not over its line/);
});

test('a quieted workflow whose last run on main failed keeps its verdict on the page, marked quiet, and makes no problem (TWIReader #990)', async () => {
  const w = world();
  w.store.setProjectSettings(w.peek.id, { ci_quiet: 'desktop.yml' });
  w.gh.mainRuns = [runOf({ id: 5101, conclusion: 'failure', created_at: iso(HOUR) })];
  await w.health.tick(NOW);
  const peek = w.health.snapshot(() => true).find((s) => s.id === w.peek.id)!;
  assert.deepEqual(
    peek.view.workflows.map((x) => [x.file, x.verdict?.conclusion, x.quiet]),
    [['desktop.yml', 'failure', true]],
    'the red verdict stays, marked quiet',
  );
  assert.deepEqual(peek.problems, [], "a quiet workflow never counts toward the scheme's red");
  // ci_watch beats ci_quiet, as it does for the wakes, and the mark follows the settings without a new poll.
  w.store.setProjectSettings(w.peek.id, { ci_watch: 'desktop.yml' });
  assert.equal(w.health.snapshot(() => true).find((s) => s.id === w.peek.id)!.view.workflows[0].quiet, false);
});

test('a problem is one Mandate alert per admin with Mandate, cleared when fixed, and kept across a restart', async () => {
  const w = world();
  const t0 = NOW;
  await w.health.tick(t0);
  assert.deepEqual<typeof w.puts>(w.puts, [], 'all clear: nothing sent');
  assert.ok(!w.gh.calls.some((c) => c.startsWith('repos/caraminden/notes/') && !c.includes('/workflows?')), 'a repo with no workflows costs one call');

  // The desktop runner goes offline with a job waiting on it: no ring, the runner pool's line says why each job waits.
  w.gh.runners = [desk('offline')];
  waitingRun(w, t0);
  await w.health.tick(t0 + 5 * MIN);
  await w.health.tick(t0 + HOUR);
  assert.deepEqual<typeof w.puts>(w.puts, []);
  // Its pool machine refuses every start: Cara hears, once. Josh isn't an admin; Rachel has no Mandate.
  w.refused.set('Peek Auras', ['cara-desktop']);
  await w.health.tick(t0 + HOUR + 5 * MIN);
  assert.equal(w.puts.length, 1);
  assert.deepEqual(w.puts[0].slice(0, 2), ['Cara', 'ci.open']);
  assert.match(w.puts[0][2]!, /^Peek Auras: Peek Auras's CI can't start: cara-desktop refuses to start runners\. .*Update the runner agent on cara-desktop/);
  assert.equal(w.from[0], 'CI health', 'from CI health, not the scheme');
  await w.health.tick(t0 + HOUR + 10 * MIN);
  assert.equal(w.puts.length, 1, 'unchanged: not put again');

  // A restart remembers what Cara already has.
  const again = new CiHealth(w.store, w.deps);
  await again.tick(t0 + HOUR + 15 * MIN);
  assert.equal(w.puts.length, 1, 'a restart does not re-send');

  // Its agent updated: her item is cleared.
  w.refused.clear();
  await again.tick(t0 + 2 * HOUR);
  assert.deepEqual(w.puts.at(-1), ['Cara', 'ci.open', null]);
  await again.tick(t0 + 2 * HOUR + 5 * MIN);
  assert.equal(w.puts.length, 2, 'cleared once');
});

test('an alert raised before midnight is not sent again after it (#509)', async () => {
  const w = world();
  const t0 = Date.parse('2026-11-11T07:40:00Z'); // 23:40 PST
  const r = runOf({ id: 3101, name: 'windows', created_at: new Date(t0).toISOString() });
  w.gh.runs = [r];
  w.gh.jobs.set(3101, [dead(0, { run_id: 3101, created_at: r.created_at })]);
  await w.health.tick(t0);
  assert.equal(w.puts.length, 1);
  await w.health.tick(t0 + 25 * MIN);
  await w.health.tick(t0 + 9 * HOUR);
  assert.equal(w.puts.length, 1, 'the next day: not put again');
  assert.match(w.puts[0][2]!, /\(since Nov 10, 23:40 PST\)/);
});

test('billing-blocked jobs make one alert that counts up, quoting GitHub, and Mandate being down is retried', async () => {
  const w = world();
  const t = NOW;
  const at = (ago: number) => new Date(t - ago).toISOString();
  const runs = [1, 2].map((i) => runOf({ id: 500 + i, name: 'windows', created_at: at(i * 10 * MIN) }));
  w.gh.runs = runs;
  for (const r of runs) w.gh.jobs.set(r.id, [dead(0, { run_id: r.id, created_at: r.created_at })]);
  w.mandateUp.ok = false;
  await w.health.tick(t);
  assert.equal(w.puts.length, 1);
  assert.match(w.puts[0][2]!, /^Peek Auras: 2 CI jobs never started: the GitHub Actions bill or spending limit is blocking them/);
  // The jobs read are kept for the CI desktop's view (#534), across a restart too.
  assert.equal(w.health.recent.get(w.peek.id)!.length, 2);
  assert.deepEqual(
    new CiHealth(w.store, w.deps).recent.get(w.peek.id)!.map((j) => j.run_id),
    [501, 502],
  );
  await w.health.tick(t + MIN);
  assert.equal(w.puts.length, 2, 'Mandate was down: tried again');
  w.mandateUp.ok = true;
  await w.health.tick(t + 2 * MIN);
  await w.health.tick(t + 3 * MIN);
  assert.equal(w.puts.length, 3, 'settled once Mandate answers');

  // A third dies: the same item, new words.
  const third = runOf({ id: 600, name: 'windows', created_at: at(MIN) });
  w.gh.runs = [third, ...runs];
  w.gh.jobs.set(600, [dead(0, { run_id: 600, created_at: third.created_at })]);
  await w.health.tick(t + 4 * MIN);
  assert.equal(w.puts.at(-1)![1], 'ci.open');
  assert.match(w.puts.at(-1)![2]!, /^Peek Auras: 3 CI jobs never started/);
  assert.equal(w.gh.calls.filter((c) => c.includes('/runs/501/jobs')).length, 1, "a finished run's jobs are read once");
  assert.equal(w.gh.calls.filter((c) => c.includes('/annotations')).length, 2, 'one annotation read per newest dead job');

  // Paid: a windows job runs, and the item clears.
  const ok = runOf({ id: 700, name: 'windows', created_at: at(0) });
  w.gh.runs = [ok, third, ...runs];
  w.gh.jobs.set(700, [job({ run_id: 700, labels: ['windows-latest'], created_at: ok.created_at })]);
  await w.health.tick(t + 5 * MIN);
  assert.deepEqual(w.puts.at(-1), ['Cara', 'ci.open', null]);
});

test('a rate limit pauses the checks', async () => {
  const w = world();
  w.gh.rateLimited = true;
  const t = NOW;
  await w.health.tick(t);
  const n = w.gh.calls.length;
  assert.equal(n, 1, 'stops at the first refusal');
  w.gh.rateLimited = false;
  await w.health.tick(t + 5 * MIN);
  assert.equal(w.gh.calls.length, n, 'paused');
  await w.health.tick(t + 16 * MIN);
  assert.ok(w.gh.calls.length > n, 'resumes after 15 minutes');
});

test('a GitHub error skips the round: open alerts stay, and a failed jobs read is not kept', async () => {
  const w = world();
  const t = NOW;
  const r = runOf({ id: 801, name: 'windows', created_at: new Date(t - 10 * MIN).toISOString() });
  w.gh.runs = [r];
  w.gh.jobs.set(801, [dead(0, { run_id: 801, created_at: r.created_at })]);
  w.gh.down = /\/runs\/801\/jobs/;
  await w.health.tick(t);
  assert.deepEqual(w.puts, [], 'nothing known, nothing said');
  w.gh.down = null;
  await w.health.tick(t + MIN);
  assert.equal(w.puts.length, 1, 'the jobs are read again once GitHub answers');
  assert.equal(w.puts[0][1], 'ci.open');
  for (const down of [/\/actions\/workflows\?/, /\/actions\/runs\?per_page/, /\/workflows\/7\/runs/]) {
    w.gh.down = down;
    await w.health.tick(t + 2 * MIN);
    assert.equal(w.puts.length, 1, `a 502 on ${down} clears nothing`);
  }
});

test("a repo the scheme's GitHub login can't see says so, naming whose login it is, not a bare 404 (#607)", async () => {
  const w = world();
  // FuckSpamTexts after its move: a private repo whose owner's login has an invite it hasn't accepted.
  const josh = w.store.listUsers().find((u) => u.name === 'Josh')!;
  w.store.createProject('FuckSpamTexts', 'https://github.com/caraminden/fuckspamtexts.git', josh.id);
  w.gh.hidden = /^repos\/caraminden\/fuckspamtexts\//;
  const said: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => void said.push(a.join(' '));
  try {
    await new CiHealth(w.store, { ...w.deps, as: (p) => (p.name === 'FuckSpamTexts' ? { GH_TOKEN: 'josh' } : undefined) }).tick(NOW);
    await new CiHealth(w.store, w.deps).tick(NOW);
  } finally {
    console.warn = warn;
  }
  const lines = said.filter((l) => l.includes('FuckSpamTexts'));
  assert.equal(lines.length, 2, said.join('\n'));
  assert.match(
    lines[0],
    /^CI health check of FuckSpamTexts failed \(said once until a restart\): Josh's linked GitHub can't see caraminden\/fuckspamtexts \(GitHub answers 404\): it has no access to the repo or its invite is still waiting to be accepted, or the repo isn't at that address \(deleted, or repo_url is wrong\)\.$/,
  );
  assert.match(lines[1], /: the box's GitHub login can't see caraminden\/fuckspamtexts \(GitHub answers 404\)/, 'a scheme read as the box says so');
  assert.equal(w.puts.length, 0, 'an unreadable repo clears and raises nothing');
});

test("green with skipped jobs is the page's now: the items an older build sent for it are cleared (#532, #968)", async () => {
  const w = world();
  const t = NOW;
  const at = (ago: number) => new Date(t - ago).toISOString();
  w.store.setSetting(`ci-health:${w.peek.id}`, { offline: {}, sent: { 'skipped:7': { 1: 'CI: desktop on main went green with 1 job skipped' }, 'green-skipped:7': { 1: 'CI: desktop on main went green with 1 job skipped' } } });
  const [green, before] = [runOf({ id: 901, created_at: at(10 * MIN), head_sha: 'a1b2c3d4' }), runOf({ id: 900, created_at: at(HOUR), conclusion: 'failure' })];
  w.gh.mainRuns = [green, before];
  w.gh.jobs.set(901, [job({ run_id: 901, name: 'screen', conclusion: 'skipped' })]);
  w.gh.jobs.set(900, [job({ run_id: 900, name: 'screen', conclusion: 'failure' })]);
  await w.health.tick(t);
  assert.deepEqual(w.puts, [
    ['Cara', 'ci.skipped:7', null],
    ['Cara', 'ci.green-skipped:7', null],
  ]);
  assert.deepEqual(w.quiet, []);
});

test('the one alert: one problem in full, several counted with each in full, within 500 characters', () => {
  const stuck = { scheme: 'Delve', problem: { key: 'stuck:delve-ci', title: 'CI: 2 jobs on delve-ci have waited for a runner since Nov 11, 13:40 PST', why: 'every runner that serves delve-ci (DESKTOP-G248IJ8-linux) is offline', fix: 'turn on DESKTOP-G248IJ8' } };
  assert.equal(bundleTitle([stuck]), 'Delve: 2 jobs on delve-ci have waited for a runner since Nov 11, 13:40 PST. Why: every runner that serves delve-ci (DESKTOP-G248IJ8-linux) is offline. Fix: turn on DESKTOP-G248IJ8.');
  const hung = { scheme: 'Peek Auras', problem: { key: 'hung:X', title: 'CI: runner X has run windows (run 1) since Nov 11, 10:00 PST', why: 'probably hung', fix: 'cancel run 1' } };
  assert.equal(
    bundleTitle([stuck, hung]),
    'CI: 2 problems in Delve and Peek Auras. Delve: 2 jobs on delve-ci have waited for a runner since Nov 11, 13:40 PST. Why: every runner that serves delve-ci (DESKTOP-G248IJ8-linux) is offline. Fix: turn on DESKTOP-G248IJ8; Peek Auras: runner X has run windows (run 1) since Nov 11, 10:00 PST. Why: probably hung. Fix: cancel run 1.',
  );
  assert.equal(bundleTitle(Array.from({ length: 30 }, (_, i) => ({ ...stuck, problem: { ...stuck.problem, key: `q${i}` } }))).length, 500, "kept to Mandate's 500");
});

test('an outage across schemes is one alert that rings once, takes new words quietly, clears when all is well, and rings again on the next (#540)', async () => {
  const w = world({ delve: true });
  const t0 = NOW;
  // Both schemes' pool machine refuses every start.
  w.refused.set('Peek Auras', ['cara-desktop']);
  w.refused.set('Delve', ['cara-desktop']);
  await w.health.tick(t0);
  await w.health.tick(t0 + 5 * MIN);
  assert.equal(w.puts.length, 1, 'one item, not two');
  assert.match(w.puts[0][2]!, /^CI: 2 problems in Delve and Peek Auras\. Delve: Delve's CI can't start: .*; Peek Auras: Peek Auras's CI can't start: /);
  assert.deepEqual(w.quiet, [], 'an alert');

  // A second machine refuses Delve's: the same item takes the new words (Mandate pushes only a new item, so this one doesn't ring).
  w.refused.set('Delve', ['cara-desktop', 'cara-laptop']);
  await w.health.tick(t0 + 10 * MIN);
  await w.health.tick(t0 + 15 * MIN);
  assert.equal(w.puts.length, 2);
  assert.deepEqual(w.puts[1].slice(0, 2), ['Cara', 'ci.open']);
  assert.match(w.puts[1][2]!, /Delve: Delve's CI can't start: cara-desktop, cara-laptop /);

  // Peek's comes back first: still open, fewer words; then Delve's, and it clears once.
  w.refused.delete('Peek Auras');
  await w.health.tick(t0 + 20 * MIN);
  assert.match(w.puts.at(-1)![2]!, /^Delve: Delve's CI can't start: cara-desktop, cara-laptop /);
  w.refused.delete('Delve');
  await w.health.tick(t0 + 25 * MIN);
  await w.health.tick(t0 + 30 * MIN);
  assert.deepEqual(w.puts.slice(3), [['Cara', 'ci.open', null]]);

  // The next outage is a new item, so it rings.
  w.refused.set('Peek Auras', ['cara-desktop']);
  await w.health.tick(t0 + 35 * MIN);
  await w.health.tick(t0 + 40 * MIN);
  assert.equal(w.puts.length, 5);
  assert.deepEqual(w.puts.at(-1)!.slice(0, 2), ['Cara', 'ci.open']);
});

test("an older build's per-scheme alarm items are cleared from their scheme, and its runner-offline and stuck rings and offline times aren't kept (#540, #968, #2426)", async () => {
  const w = world();
  w.store.setSetting(`ci-health:${w.peek.id}`, {
    offline: { 'DESKTOP-G248IJ8': NOW - HOUR },
    problems: [
      { key: 'runner:DESKTOP-G248IJ8', title: 'CI: runner DESKTOP-G248IJ8 has been offline since Nov 5 03:45' },
      { key: 'stuck:self-hosted, peek-auras-ci', title: 'CI: 1 job on self-hosted, peek-auras-ci has waited for a runner since Nov 5, 03:50 PST', why: 'every runner that serves self-hosted, peek-auras-ci (DESKTOP-G248IJ8) is offline' },
    ],
    sent: { 'runner:DESKTOP-G248IJ8': { 1: 'CI: runner DESKTOP-G248IJ8 has been offline since Nov 5 03:45' } },
  });
  w.store.setSetting('ci-health:alert', { 1: 'CI, Peek Auras: runner DESKTOP-G248IJ8 has been offline since Nov 5 03:45' });
  w.gh.runners = [desk('offline', 'DESKTOP-G248IJ8')];
  await w.health.tick(NOW);
  assert.deepEqual(w.puts, [
    ['Cara', 'ci.runner:DESKTOP-G248IJ8', null],
    ['Cara', 'ci.open', null],
  ]);
  const kept = w.store.getSetting<Record<string, unknown>>(`ci-health:${w.peek.id}`)!;
  assert.equal('offline' in kept, false, 'when each runner went offline is no longer kept');
  assert.deepEqual(kept.problems, [], 'the stuck problem drops on the first poll, a runner offline or not');
  assert.deepEqual(w.health.snapshot(() => true).find((x) => x.id === w.peek.id)!.problems, []);
});

test("wake_when_runners_back (#541): a minion sealed on CI hears once, naming them, when a machine of the pool can take its scheme's jobs; none, and it stays sealed", async () => {
  const w = world({ delve: true });
  const sent: [number, string][] = [];
  const health = new CiHealth(w.store, { ...w.deps, wake: (id, text) => sent.push([id, text]) });
  const mk = (project_id: number, title: string) => w.store.createTicket({ project_id, title, permission_mode: 'default', created_by: 1 } as any).id;
  const delve = w.store.listProjects().find((p) => p.name === 'Delve')!;
  const parked = mk(w.peek.id, 'parked');
  const other = mk(delve.id, 'delve');
  const gone = mk(w.peek.id, 'dismissed');
  for (const t of [parked, other, gone]) addRunnerWaiter(w.store, t, 'run tools/land.sh again.');
  w.store.updateTicket(gone, { status: 'closed' });

  // GitHub lists a runner with Peek's label online, but no machine can take its jobs: no wake. The dismissed minion's waiter is dropped.
  w.gh.runners = [{ name: 'DESKTOP-G248IJ8', status: 'online', labels: [{ name: 'peek-auras-ci' }] }];
  w.able.set('Peek Auras', []);
  await health.tick(NOW);
  assert.deepEqual<typeof sent>(sent, []);
  assert.deepEqual(
    runnerWaiters(w.store).map((x) => x.ticket),
    [parked, other],
  );

  // Two machines can take Peek's jobs: its minion is woken once, naming them; Delve's (none for it) stays sealed.
  w.gh.runners = [];
  w.able.set('Peek Auras', ['cara-desktop', 'cara-laptop']);
  await health.tick(NOW + 5 * MIN);
  await health.tick(NOW + 10 * MIN);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], parked);
  assert.match(sent[0][1], /^Peek Auras's CI can run again: cara-desktop, cara-laptop can take its jobs now: run tools\/land\.sh again\. If land seals/);
  assert.doesNotMatch(sent[0][1], /runners are back|online/);
  assert.deepEqual(
    runnerWaiters(w.store).map((x) => x.ticket),
    [other],
  );

  // Without a way to send, nobody is dropped.
  w.able.set('Delve', ['cara-desktop']);
  await w.health.tick(NOW + 15 * MIN);
  assert.deepEqual(
    runnerWaiters(w.store).map((x) => x.ticket),
    [other],
  );
  await health.tick(NOW + 20 * MIN);
  assert.deepEqual(
    sent.map(([id]) => id),
    [parked, other],
  );
  assert.deepEqual(runnerWaiters(w.store), []);
});

// ---------- the land gate's alarm (#561) ----------
// Waits.poll feeds every landing in the line each 2 s: its phase (landPhase's key, or 'line' while it waits) and
// its CI gate run's stage as ci-wait last read it.
const land = (seq: number, name: string, phase: string, ci: string | null = null, run: number | null = null) => ({ seq, name, phase, ci, run });

/** One landing's whole way through the line, a poll per phase, from `t`; returns the time it left. */
function through(state: LandState, seq: number, name: string, phases: [string, string | null, number][], t: number, run: number | null = null): number {
  for (const [phase, ci, ms] of phases) {
    landStep(state, [land(seq, name, phase, ci, ci ? run : null)], t);
    t += ms;
  }
  landStep(state, [], t);
  return t;
}
const capHit: [string, string | null, number][] = [
  ['rebase', null, 5_000],
  ['ci', null, 20_000],
  ['ci', 'jobs', 9 * MIN],
  ['tests', null, 4 * MIN],
  ['deploy', null, MIN],
];
const noJob: [string, string | null, number][] = [
  ['rebase', null, 5_000],
  ['ci', null, 95_000],
  ['tests', null, 4 * MIN],
  ['deploy', null, MIN],
];
const green: [string, string | null, number][] = [
  ['rebase', null, 5_000],
  ['ci', 'jobs', 2 * MIN],
  ['deploy', null, MIN],
];
const desktopOff: [string, string | null, number][] = [
  ['rebase', null, 5_000],
  ['tests', null, 4 * MIN],
  ['deploy', null, MIN],
];

test('the land gate falling back to perigee is a quiet item from 2 lands in a row and rings an hour after the second if still open, naming each and why; the next green land clears it (#561, #968, #1662)', () => {
  const s = newLandState();
  let t = NOW;
  t = through(s, 1, '#544', capHit, t, 43082450082);
  assert.deepEqual(landProblems(s, t), [], 'one fallback is nothing');
  t = through(s, 2, '#555', noJob, t);
  const second = s.fellBack[1].at!;
  assert.deepEqual(
    landProblems(s, t).map(({ plain, ...x }) => x),
    [
      {
        held: second + HOUR,
        since: second,
        key: 'land:fallback',
        quiet: true,
        title: 'CI: the ship gate fell back to perigee on 2 ships in a row: #544 (the desktop suite hit the 9-min cap, run 43082450082), #555 (GitHub never started its run)',
        why: 'the desktop suite hit the 9-min cap; GitHub never started its run, so each ship ran the full suite on perigee instead of waiting on CI',
        fix: 'open the fallen-back runs on the CI page and fix what stopped them; the next ship with a green gate clears this',
      },
    ],
  );
  t = through(s, 3, '#556', capHit, t, 7);
  assert.match(landProblems(s, t)[0].title, /^CI: the ship gate fell back to perigee on 3 ships in a row: #544 .*, #555 .*, #556 \(the desktop suite hit the 9-min cap, run 7\)$/);
  // #1606: land.sh's cap is 540 s from pickup, so a run 7 min into the CI wait wasn't cut off by it.
  assert.equal(fellBackWhy({ name: '#558', joined: 0, ci: 'jobs', ciSince: 0 }, 7 * MIN), 'CI gave no verdict');
  assert.equal(landProblems(s, t)[0].quiet, true);
  t = through(s, 4, '#557', capHit, t);
  assert.equal(landProblems(s, t)[0].quiet, true, "4 in a row inside the hour: still its Taskmaster's (#1662: no streak rings at once)");
  assert.match(landProblems(s, t)[0].title, /4 ships in a row: 1 more, then #555 /);
  assert.equal(landProblems(s, second + HOUR)[0].quiet, undefined, 'an hour after the second fallback, still open: it rings');
  t = through(s, 5, '#558', green, t);
  assert.deepEqual(landProblems(s, t), [], 'a green gate clears it');
  t = through(s, 6, '#559', capHit, t);
  assert.deepEqual(landProblems(s, t), [], 'and starts the count again');
});

test("the land gate's alarm: a job no runner took is named as that, not as a cap hit; a land that never reached CI (desktop off, LAND_CI=0) neither counts nor clears (#561)", () => {
  const s = newLandState();
  let t = NOW;
  t = through(
    s,
    1,
    '#1',
    [
      ['rebase', null, 5_000],
      ['ci', 'queued', 95_000],
      ['tests', null, 4 * MIN],
      ['deploy', null, MIN],
    ],
    t,
    9,
  );
  t = through(s, 2, '#2', desktopOff, t);
  assert.deepEqual(landProblems(s, t), [], "the desktop off isn't the gate failing: the runner pool's line says why its jobs wait");
  // Only what CI said while the land waited on it counts: ci-wait drops the run once the land moves on.
  t = through(
    s,
    3,
    '#3',
    [
      ['rebase', null, 5_000],
      ['ci', 'jobs', 30_000],
      ['ci', 'failed', 2_000],
      ['tests', null, 4 * MIN],
      ['deploy', null, MIN],
    ],
    t,
    10,
  );
  assert.equal(landProblems(s, t)[0]?.title, 'CI: the ship gate fell back to perigee on 2 ships in a row: #1 (no runner started its job, run 9), #3 (its run failed before the tests ran, run 10)');
  assert.match(landProblems(s, t)[0].fix!, /^check the desktop's Linux runners are online/, 'a runner cause says where to look');
  t = through(s, 4, '#4', desktopOff, t);
  assert.equal(landProblems(s, t).length, 1, 'still open: only a green gate clears it');
  // A land refused in CI (red tests) leaves from the CI phase: no fallback, no green.
  t = through(
    s,
    5,
    '#5',
    [
      ['rebase', null, 5_000],
      ['ci', 'failed', 3 * MIN],
    ],
    t,
  );
  assert.equal(landProblems(s, t).length, 1);
  // tools/deploy.sh on its own goes straight to deploying: not a land, so not green either.
  assert.equal(landProblems(s, through(s, 6, 'tools/deploy.sh', [['deploy', null, MIN]], t)).length, 1);
});

test("the land gate's alarm: a light-lane ship (rebase then deploy, neither CI nor the suite) doesn't clear the fallback streak; only a ship that waited on CI does (#1521, CA3)", () => {
  const s = newLandState();
  let t = NOW;
  const light: [string, string | null, number][] = [
    ['rebase', null, 5_000],
    ['deploy', null, MIN],
  ];
  t = through(s, 1, '#1', capHit, t, 9);
  t = through(s, 2, '#2', light, t);
  t = through(s, 3, '#3', noJob, t);
  assert.match(landProblems(s, t)[0]?.title ?? '', /fell back to perigee on 2 ships in a row: #1 .*, #3 /, 'the light-lane ship between two fallbacks is neither');
  t = through(s, 4, '#4', light, t);
  assert.equal(landProblems(s, t).length, 1, 'still open after another light-lane ship');
  t = through(s, 5, '#5', green, t);
  assert.deepEqual(landProblems(s, t), [], 'a ship that waited on a green gate clears it');
});

test('the ship line is a quiet item once it has been still 20 min and rings an hour after that; a deep line whose head keeps moving never does (#561, #968, #1342, #1662)', () => {
  const s = newLandState();
  const t = NOW;
  const line = (n: number, headPhase: string, ci: string | null = null) => Array.from({ length: n }, (_, i) => (i === 0 ? land(1, '#1', headPhase, ci, ci ? 5 : null) : land(i + 1, `#${i + 1}`, 'line')));
  landStep(s, line(3, 'tests'), t);
  landStep(s, line(3, 'tests'), t + 19 * MIN);
  assert.deepEqual(landProblems(s, t + 19 * MIN), []);
  const slow = landProblems(s, t + 21 * MIN);
  assert.deepEqual(
    slow.map((x) => [x.key, x.quiet, x.title]),
    [['land:slow', true, `CI: the ship line has been still since ${clock(t)} (over 20 min): #1 is first of 3, 2 waiting behind`]],
  );
  assert.match(slow[0].why!, /have not changed/);
  assert.deepEqual(landProblems(s, t + 30 * MIN), slow, 'the words stay put as the minutes pass, so it is not re-sent');
  assert.equal(slow[0].held, t + 80 * MIN);
  assert.equal(landProblems(s, t + 79 * MIN)[0].quiet, true);
  assert.deepEqual(
    landProblems(s, t + 80 * MIN).map((x) => [x.quiet, x.title]),
    [[undefined, slow[0].title]],
    'still an hour after it opened: it rings, same words',
  );
  // The head moving on (a new phase) is progress.
  landStep(s, line(3, 'deploy'), t + 81 * MIN);
  assert.deepEqual(landProblems(s, t + 81 * MIN), []);
  // A land leaving is progress too, and an empty line is never "still".
  landStep(s, line(3, 'deploy').slice(0, 2), t + 95 * MIN);
  assert.deepEqual(landProblems(s, t + 110 * MIN), []);
  landStep(s, [], t + 100 * MIN);
  assert.deepEqual(landProblems(s, t + 200 * MIN), []);
});

test('a line 15 deep for over an hour whose head keeps changing raises nothing (#1342)', () => {
  const s = newLandState();
  let t = NOW;
  for (let head = 1; head <= 15; head++) {
    const behind = Array.from({ length: 15 - head }, (_, i) => land(head + 1 + i, `#${head + 1 + i}`, 'line'));
    for (const [phase, ci, ms] of green) {
      landStep(s, [land(head, `#${head}`, phase, ci, ci ? head : null), ...behind], t);
      assert.deepEqual(landProblems(s, t), [], `ship ${head} in ${phase}`);
      t += ms;
    }
  }
  assert.ok(t - NOW > 45 * MIN, 'the walk took a good while');
  landStep(
    s,
    Array.from({ length: 3 }, (_, i) => land(16 + i, `#${16 + i}`, i ? 'line' : 'tests')),
    t,
  );
  assert.deepEqual(landProblems(s, t + 19 * MIN), []);
  assert.equal(landProblems(s, t + 21 * MIN).length, 1, 'but still for 20 min it is quiet');
});

test("the land gate's items: its Taskmaster's alone first (no Mandate item), then CI health's one alert if still open an hour on, clearing itself (#561, #968, #1662)", async () => {
  const w = world();
  let t = NOW;
  const seen = (seq: number, name: string, phase: string, ci: string | null = null) => w.health.land(w.peek.id, [land(seq, name, phase, ci)], t);
  const lands = async (from: number, names: string[], phases = capHit) => {
    for (const [i, name] of names.entries()) {
      for (const [phase, ci, ms] of phases) {
        await seen(from + i, name, phase, ci);
        t += ms;
      }
      await w.health.land(w.peek.id, [], t);
    }
  };
  await lands(1, ['#544', '#555']);
  const opened = t;
  assert.deepEqual<typeof w.puts>(w.puts, [], 'quiet: no phone hears, its Taskmaster does');
  await lands(3, ['#556', '#557']);
  assert.deepEqual<typeof w.puts>(w.puts, [], 'more in a row inside the hour: still quiet');
  t = opened + HOUR;
  await w.health.land(w.peek.id, [], t);
  assert.deepEqual(
    w.puts.map(([who, k, x]) => [who, k, x?.slice(0, 84) ?? null]),
    [['Cara', 'ci.open', 'Peek Auras: the last 4 ships skipped CI and ran the whole test suite on perigee inst']],
    'still open an hour on: the one alert rings',
  );
  assert.deepEqual(w.links, ['/c/#/home/broken']);
  // The 5-min poll keeps it, with GitHub's own problems beside it.
  const before = w.puts.length;
  await w.health.tick(t);
  assert.equal(w.puts.length, before, 'not re-sent');
  const sent = w.puts.length;
  await lands(5, ['#558'], green);
  assert.deepEqual(w.puts.slice(sent), [['Cara', 'ci.open', null]]);
  // A restart remembers the line and the count, and when the streak opened.
  await lands(6, ['#559']);
  const again = new CiHealth(w.store, w.deps);
  for (const [phase, ci, ms] of capHit) {
    await again.land(w.peek.id, [land(7, '#560', phase, ci)], t);
    t += ms;
  }
  await again.land(w.peek.id, [], t);
  const quietUntil = w.puts.length;
  await again.land(w.peek.id, [], t + HOUR);
  assert.equal(quietUntil, sent + 1, 'quiet again for the new streak');
  assert.match(w.puts.at(-1)![2]!, /the last 2 ships skipped CI/);
});

test("the land alarm wakes its Taskmaster once, as it opens, with each run's link, failed step and runner (#869, #983, #1662)", async () => {
  const w = world();
  const told: [string, string, boolean][] = [];
  w.health = new CiHealth(w.store, { ...w.deps, tell: (p, text, wake) => (told.push([p.name, text, !!wake]), true) });
  let t = NOW + 10 * HOUR; // daytime: the overnight hold is below
  const failed: [string, string | null, number][] = [
    ['rebase', null, 5_000],
    ['ci', 'failed', 20_000],
    ['tests', null, 4 * MIN],
    ['deploy', null, MIN],
  ];
  for (const [seq, name, run] of [
    [1, '#866', 7001],
    [2, '#867', 7002],
    [3, '#868', 7003],
    [4, '#869', 7004],
  ] as const) {
    w.gh.jobs.set(run, [
      job({
        run_id: run,
        name: 'tests',
        conclusion: 'failure',
        runner_name: 'DESKTOP-G248IJ8-desktop',
        steps: [
          { name: 'Set up job', conclusion: 'success' },
          { name: "the runner's clock", conclusion: 'failure' },
        ],
      }),
    ]);
    for (const [phase, ci, ms] of failed) {
      await w.health.land(w.peek.id, [land(seq, name, phase, ci, ci ? run : null)], t);
      t += ms;
    }
    await w.health.land(w.peek.id, [], t);
  }
  assert.equal(told.length, 1, 'once, though two more fell back after it opened');
  assert.deepEqual([told[0][0], told[0][2]], ['Peek Auras', true]);
  assert.match(told[0][1], /^Peek Auras: CI: the ship gate fell back to perigee on 2 ships in a row.*\. Why: .*\. Fix: /);
  assert.match(told[0][1], /https:\/\/github\.com\/caraminden\/peek-auras\/actions\/runs\/7002: tests › the runner's clock failed on DESKTOP-G248IJ8-desktop/);
  assert.match(told[0][1], /People's phones ring for this at .* if it's still open\. Start a fix minion now/, 'it says when phones ring');
});

/** A world whose minions and Taskmaster hear of runs no PR started (#678), with what each was sent. */
function outsideWorld() {
  const w = world({ delve: true });
  const woken: [number, string, boolean][] = [];
  const told: [string, string][] = [];
  const deps = { ...w.deps, wake: (id: number, text: string, fyi?: boolean) => void woken.push([id, text, !!fyi]), tell: (p: { name: string }, text: string) => (told.push([p.name, text]), true) };
  const minion = (project: number, branch: string) => {
    const t = w.store.createTicket({ project_id: project, title: branch, permission_mode: 'default', created_by: 1 } as any);
    w.store.setTicketDir(t.id, '/tmp/x', branch);
    return t;
  };
  // The fake answers every repo's main runs alike: a test about Peek's reds quiets Delve's copy.
  const quietDelve = () => w.store.setProjectSettings(w.store.listProjects().find((p) => p.name === 'Delve')!.id, { ci_quiet: 'desktop.yml' });
  return { ...w, woken, told, outside: deps, minion, quietDelve };
}
/**
 * What an open red says while its Taskmaster has it (#1662: a quiet problem is no Mandate item any more, only the CI page and
 * Home's Broken now): its words while quiet, null once gone or ringing. 'ci.open' is the one alert's last put, as before.
 */
function said(w: ReturnType<typeof world>, health: CiHealth, k = 'ci.red:7') {
  if (k === 'ci.open') return w.puts.filter(([, key]) => key === k || key.startsWith('ci.open.')).at(-1)?.[2]; // a new ring re-keys it (ci.open.<n>)
  const x = health
    .snapshot(() => true)
    .find((s) => s.id === w.peek.id)
    ?.problems.find((p) => `ci.${p.key}` === k);
  return x?.quiet ? humanText('Peek Auras', { ...x, onIt: (health as any).onIt(w.peek, x) }) : null;
}
const dispatched = (fields: Partial<Run>) => runOf({ event: 'workflow_dispatch', name: 'stress', workflow_id: 11, path: '.github/workflows/stress.yml', created_at: iso(10 * MIN), updated_at: iso(5 * MIN), ...fields });

test('a run a minion dispatched on its branch wakes it once with its result, red or green, across a restart; others say nothing (#678)', async () => {
  const w = outsideWorld();
  const mine = w.minion(w.peek.id, 'ticket/12-stress');
  const closed = w.minion(w.peek.id, 'ticket/13-done');
  w.store.updateTicket(closed.id, { status: 'closed' });
  // Delve's own minion on the same branch name never hears Peek's run.
  w.minion(w.store.listProjects().find((p) => p.name === 'Delve')!.id, 'ticket/12-stress');
  // Ended before the first poll that read dispatched runs: history from before the deploy, not news.
  w.gh.dispatched = [dispatched({ id: 5000, head_branch: 'ticket/12-stress', conclusion: 'failure', updated_at: iso(2 * HOUR) })];
  const health = new CiHealth(w.store, w.outside);
  await health.tick(NOW - HOUR);
  assert.deepEqual(w.woken, []);

  const failed = job({
    run_id: 5001,
    name: 'stress',
    conclusion: 'failure',
    steps: [
      { name: 'Set up job', conclusion: 'success' },
      { name: 'Run it', conclusion: 'failure' },
    ],
  });
  w.gh.jobs.set(5001, [failed]);
  w.gh.notes.set(failed.id, [
    { message: 'Process completed with exit code 1.', annotation_level: 'failure' },
    { message: 'bar_fill:\n 3 of 100 runs failed', annotation_level: 'failure' },
    { message: 'Node 20 is deprecated', annotation_level: 'warning' },
  ]);
  w.store.putCiFile({ project_id: w.peek.id, workflow: 'stress.yml', run_id: 5001, run_attempt: 1, sha: 'a'.repeat(40), ref: 'refs/heads/ticket/12-stress', name: 'stress-5001.txt', kind: 'report', target: '', size: 10, sha256: 'b'.repeat(64), created_at: NOW });
  w.gh.dispatched = [
    dispatched({ id: 5004, head_branch: 'ticket/99-gone', conclusion: 'failure' }), // nobody's branch
    dispatched({ id: 5003, head_branch: 'ticket/13-done', conclusion: 'failure' }), // a dismissed minion's
    dispatched({ id: 5002, head_branch: 'ticket/12-stress', conclusion: 'success', created_at: iso(8 * MIN), head_sha: 'feedface00' }),
    dispatched({ id: 5001, head_branch: 'ticket/12-stress', conclusion: 'failure', head_sha: 'abc1234fff' }),
    ...w.gh.dispatched,
  ];
  await health.tick(NOW);
  assert.equal(w.woken.length, 2);
  const [red, green] = w.woken;
  assert.equal(red[0], mine.id);
  assert.equal(red[2], false, 'a red run is work to do');
  assert.equal(
    red[1],
    [
      'Your dispatched stress run on ticket/12-stress failed, at stress › Run it (abc1234, finished Nov 5, 11:55 PST): https://github.com/caraminden/peek-auras/actions/runs/5001',
      "GitHub's error lines:",
      '- bar_fill: 3 of 100 runs failed',
      "Its files in Citadel's CI store (ci_files with run: 5001): stress-5001.txt (report).",
      '`ci-failures 5001 -R caraminden/peek-auras` prints its failing tests.',
    ].join('\n'),
  );
  assert.deepEqual(green, [mine.id, 'Your dispatched stress run on ticket/12-stress passed (feedfac, finished Nov 5, 11:55 PST): https://github.com/caraminden/peek-auras/actions/runs/5002', true]);
  assert.deepEqual(w.told, [], "none of these is the Taskmaster's");

  await health.tick(NOW + 5 * MIN);
  await new CiHealth(w.store, w.outside).tick(NOW + 10 * MIN);
  assert.equal(w.woken.length, 2, 'not again, nor after a restart');
});

test('a red on main whose break the kit check already told the Taskmaster of is marked red with no second wake; any other wakes it (#2830)', async () => {
  for (const heard of [true, false]) {
    const w = outsideWorld();
    w.quietDelve();
    const asked: [string, number][] = [];
    const health = new CiHealth(w.store, { ...w.outside, kitHeard: async (_p, file, run) => (asked.push([file, run]), heard) });
    w.gh.mainRuns = [runOf({ id: 8001, event: 'push', name: 'Desktop', workflow_id: 7, path: '.github/workflows/desktop.yml', conclusion: 'failure', created_at: iso(40 * MIN), updated_at: iso(30 * MIN) })];
    await health.tick(NOW);
    await health.tick(NOW + MIN);
    assert.equal(w.told.length, heard ? 0 : 1);
    assert.deepEqual(asked, [['desktop.yml', 8001]], 'asked once a streak');
    assert.equal(redTold(w.store, w.peek.id, '.github/workflows/desktop.yml', NOW), 8001, 'the kit check reads the mark too');
    assert.equal(redTold(w.store, w.peek.id, '.github/workflows/desktop.yml', NOW + 1), null);
    assert.equal(redTold(w.store, w.peek.id, '.github/workflows/other.yml', NOW), null);
  }
});

test('every workflow but a quiet one is watched: a red on main from any trigger wakes the Taskmaster once per streak and says back to green as held mail; ci_quiet silences, ci_watch overrides it (#774, #968)', async () => {
  const w = outsideWorld();
  w.quietDelve();
  const told: [string, boolean][] = [];
  let taskmaster = true;
  const deps = { ...w.outside, tell: (_p: { name: string }, text: string, wake?: boolean) => (taskmaster && told.push([text, !!wake]), taskmaster) };
  const health = new CiHealth(w.store, deps);
  const push = (fields: Partial<Run>) => runOf({ event: 'push', name: 'Desktop', workflow_id: 7, path: '.github/workflows/desktop.yml', triggering_actor: { login: 'caraminden' }, ...fields });
  w.gh.jobs.set(8001, [
    job({
      run_id: 8001,
      name: 'build',
      conclusion: 'failure',
      steps: [
        { name: 'Set up job', conclusion: 'success' },
        { name: 'Run tests', conclusion: 'failure' },
      ],
    }),
    job({ run_id: 8001, name: 'package', conclusion: 'failure', steps: [] }),
    job({ run_id: 8001, name: 'lint', conclusion: 'success' }),
  ]);
  w.store.setProjectSettings(w.peek.id, { ci_quiet: 'desktop.yml' });
  w.gh.mainRuns = [push({ id: 8001, head_sha: 'bad0001fff', conclusion: 'failure', created_at: iso(40 * MIN), updated_at: iso(30 * MIN) })];
  await health.tick(NOW);
  assert.deepEqual(told, [], 'quiet: a red says nothing');

  // ci_watch beats ci_quiet; with neither it's watched all the same.
  w.store.setProjectSettings(w.peek.id, { ci_watch: 'desktop.yml' });
  await health.tick(NOW + 5 * MIN);
  w.store.setProjectSettings(w.peek.id, { ci_quiet: '', ci_watch: '' });
  await health.tick(NOW + 10 * MIN);
  assert.equal(told.length, 1);
  assert.equal(told[0][1], true, 'it wakes the Taskmaster');
  assert.match(told[0][0], /^Peek Auras's main went red: desktop\.yml \(Desktop\) run 8001 failed on bad0001 \(push by caraminden, finished Nov 5, 11:30 PST\): https:\/\/github\.com\/caraminden\/peek-auras\/actions\/runs\/8001\nFailing jobs: build › Run tests; package\n/);
  assert.match(told[0][0], /Start a fix minion now and put run 8001 in its brief/);

  // Later red runs in the streak, and one still running, say nothing, across a restart too.
  w.gh.mainRuns = [push({ id: 8003, status: 'in_progress', conclusion: null, created_at: iso(MIN) }), push({ id: 8002, conclusion: 'failure', created_at: iso(20 * MIN) }), ...w.gh.mainRuns];
  await health.tick(NOW + 15 * MIN);
  await new CiHealth(w.store, deps).tick(NOW + 20 * MIN);
  assert.equal(told.length, 1, 'once per streak');

  // The streak ends green: held mail, once; a scheduled or dispatched green on main ends it as well as a push.
  w.gh.mainRuns = [push({ id: 8004, event: 'schedule', head_sha: 'a00d000fff', created_at: iso(-MIN), updated_at: iso(-10 * MIN) }), ...w.gh.mainRuns.slice(1)];
  await health.tick(NOW + 25 * MIN);
  await health.tick(NOW + 30 * MIN);
  assert.deepEqual(told.slice(1), [["Peek Auras's Desktop is back to green on main: https://github.com/caraminden/peek-auras/actions/runs/8004 (a00d000, Nov 5, 12:10 PST), after run 8001 failed.", false]]);

  // The next red waits, untold, while there's no Taskmaster; a re-run of it going green ends it.
  taskmaster = false;
  w.gh.mainRuns = [push({ id: 8005, event: 'workflow_dispatch', head_sha: 'bad0005fff', conclusion: 'failure', created_at: iso(-20 * MIN), updated_at: iso(-25 * MIN) }), ...w.gh.mainRuns];
  await health.tick(NOW + 35 * MIN);
  assert.equal(told.length, 2);
  taskmaster = true;
  await health.tick(NOW + 40 * MIN);
  assert.equal(told.length, 3);
  assert.match(told[2][0], /^Peek Auras's main went red: desktop\.yml \(Desktop\) run 8005 failed on bad0005 \(workflow_dispatch by caraminden, /);
  w.gh.mainRuns = [{ ...w.gh.mainRuns[0], conclusion: 'success', run_attempt: 2, updated_at: iso(-40 * MIN) }, ...w.gh.mainRuns.slice(1)];
  await health.tick(NOW + 45 * MIN);
  assert.equal(told.length, 4);
  assert.match(told[3][0], /back to green on main: .*runs\/8005 .*after run 8005 failed\.$/);
});

test("a green run on another branch clears main's red only when it ran main's code at or after the red's commit, every job passing (#2550)", async () => {
  const run = (fields: Partial<Run>) => runOf({ event: 'push', name: 'Desktop', workflow_id: 7, path: '.github/workflows/desktop.yml', ...fields });
  const ship = (fields: Partial<Run>) => run({ id: 8102, head_branch: 'land/ticket/12-fix', head_sha: 'f00d002fff', created_at: iso(10 * MIN), updated_at: iso(5 * MIN), ...fields });
  const passed = () => [job({ run_id: 8102, name: 'shard', conclusion: 'success' }), job({ run_id: 8102, name: 'desktop', conclusion: 'skipped' })];
  /** A red on main at bad0001, main since moved on to f00d002, and one green run on another branch; polled twice. */
  const after = async (green: Run, jobs: Job[] = passed(), failures = [{ file: 'test/a.test.ts', name: '', message: '' }], tier = 'run-tests: tier product (the 48 left out)', list = '# the pipeline\ntools/land.sh\ntest/land.test.ts # x\n') => {
    const w = outsideWorld();
    w.quietDelve();
    const told: [string, boolean][] = [];
    const health = new CiHealth(w.store, { ...w.outside, log: async () => (tier === 'unread' ? null : tier), tell: (_p: { name: string }, text: string, wake?: boolean) => (told.push([text, !!wake]), true) });
    w.gh.mainRuns = [run({ id: 8101, event: 'schedule', head_sha: 'bad0001fff', conclusion: 'failure', created_at: iso(40 * MIN), updated_at: iso(30 * MIN) })];
    await health.tick(NOW);
    assert.equal(told.length, 1);
    const key = `ci-health:red:${w.peek.id}`;
    w.store.setSetting(key, Object.fromEntries(Object.entries(w.store.getSetting<Record<string, object>>(key)!).map(([k, m]) => [k, { ...m, failures }])));
    w.gh.pipeline = list;
    w.gh.compare.set('bad0001fff', { status: 'ahead', commits: [{ sha: 'f00d001fff' }, { sha: 'f00d002fff' }] });
    w.gh.greens = [green];
    w.gh.jobs.set(green.id, jobs);
    await health.tick(NOW + 5 * MIN);
    await health.tick(NOW + 10 * MIN);
    return { told: told.slice(1), marked: !!w.store.getSetting<Record<string, unknown>>(`ci-health:red:${w.peek.id}`)?.['7'] };
  };

  // Main's own commit, or one after the red's: back to green, once, and the old red starts no new streak.
  assert.deepEqual(await after(ship({})), {
    told: [["Peek Auras's Desktop is back to green on main: https://github.com/caraminden/peek-auras/actions/runs/8102 (f00d002, Nov 5, 11:55 PST, a run on land/ticket/12-fix of main's commit), after run 8101 failed.", false]],
    marked: false,
  });
  // The red's own commit, run again from another branch.
  assert.equal((await after(ship({ head_sha: 'bad0001fff' }))).marked, false);

  const stays = { told: [], marked: true };
  // Another branch's own code went green (Cara, 2026-11-18, after #981 on TWIReader).
  assert.deepEqual(await after(ship({ head_sha: 'd1ff000fff' })), stays);
  // A commit from before the red's.
  assert.deepEqual(await after(ship({ head_sha: '01d0000fff' })), stays);
  // A pull request's run tests a merge, not its head commit.
  assert.deepEqual(await after(ship({ event: 'pull_request' })), stays);
  // Not the whole run: a job cancelled, or no job to read.
  assert.deepEqual(await after(ship({}), [...passed(), job({ run_id: 8102, conclusion: 'cancelled' })]), stays);
  assert.deepEqual(await after(ship({}), []), stays);
  // A run that may have left out the pipeline's tests counts only when the red's file wasn't one of them, and is known.
  assert.deepEqual(await after(ship({}), passed(), [{ file: 'test/land.test.ts', name: '', message: '' }]), stays);
  assert.deepEqual(await after(ship({}), passed(), []), stays);
  // The kit lane ran a few files; all tests ran them all; a log with no such line is another workflow's.
  assert.deepEqual(await after(ship({}), passed(), undefined, 'run-tests: kit lane: only the 2 test file(s)'), stays);
  assert.equal((await after(ship({}), passed(), [{ file: 'test/land.test.ts', name: '', message: '' }], 'run-tests: tier all (pipeline test files included)')).marked, false);
  assert.equal((await after(ship({}), passed(), [], 'ok')).marked, false);
  // A log GitHub didn't give proves nothing.
  assert.deepEqual(await after(ship({}), passed(), undefined, 'unread'), stays);
  // An earlier run than the red's.
  assert.deepEqual(await after(ship({ created_at: iso(50 * MIN) })), stays);
});

test("fast mode: a land's push going red on main wakes no one and makes no item; a scheduled red still does (#1017)", async () => {
  const w = outsideWorld();
  w.quietDelve();
  const told: string[] = [];
  const health = new CiHealth(w.store, { ...w.outside, tell: (_p: unknown, text: string) => (told.push(text), true) });
  w.store.setProjectSettings(w.peek.id, { land_mode: 'fast' });
  const run = (fields: Partial<Run>) => runOf({ workflow_id: 7, path: '.github/workflows/desktop.yml', conclusion: 'failure', ...fields });
  w.gh.mainRuns = [run({ id: 9101, event: 'push', head_sha: 'bad0101fff', created_at: iso(20 * MIN), updated_at: iso(19 * MIN) })];
  await health.tick(NOW);
  await health.tick(NOW + RED_FIX_MS);
  assert.deepEqual(told, [], 'fast mode handles it');
  assert.ok(!w.puts.some(([, key]) => /^ci\.(red|open)/.test(key)), 'no Mandate item');
  w.gh.mainRuns = [run({ id: 9102, event: 'schedule', head_sha: 'bad0102fff', created_at: iso(-MIN), updated_at: iso(-2 * MIN) }), ...w.gh.mainRuns];
  await health.tick(NOW + RED_FIX_MS + MIN);
  assert.equal(told.length, 1);
  assert.match(told[0], /run 9102 failed on bad0102 \(schedule/);
  // A workflow the scheme watches alerts on a land's push red too.
  w.store.setProjectSettings(w.peek.id, { ci_watch: 'release.yml' });
  w.gh.mainRuns = [runOf({ id: 9103, workflow_id: 8, path: '.github/workflows/release.yml', conclusion: 'failure', event: 'push', head_sha: 'bad0103fff', created_at: iso(-3 * MIN), updated_at: iso(-4 * MIN) }), ...w.gh.mainRuns];
  await health.tick(NOW + RED_FIX_MS + 2 * MIN);
  assert.equal(told.length, 2, told.join('\n'));
  assert.match(told[1], /run 9103 failed on bad0103/);
});

test("fast mode: a land's push run after a scheduled red keeps its mark; the push going green says back to green and clears it (#1521, CA2)", async () => {
  const w = outsideWorld();
  w.quietDelve();
  const told: string[] = [];
  const health = new CiHealth(w.store, { ...w.outside, tell: (_p: unknown, text: string) => (told.push(text), true) });
  w.store.setProjectSettings(w.peek.id, { land_mode: 'fast' });
  const run = (fields: Partial<Run>) => runOf({ workflow_id: 7, path: '.github/workflows/desktop.yml', conclusion: 'failure', ...fields });
  const marks = () => Object.keys(w.store.getSetting<Record<string, unknown>>(`ci-health:red:${w.peek.id}`) ?? {});
  w.gh.mainRuns = [run({ id: 9201, event: 'schedule', head_sha: 'bad0201fff', created_at: iso(20 * MIN), updated_at: iso(19 * MIN) })];
  await health.tick(NOW);
  assert.equal(told.length, 1, 'the scheduled red is told');
  assert.deepEqual(marks(), ['7']);
  w.gh.mainRuns = [run({ id: 9202, event: 'push', head_sha: 'bad0202fff', created_at: iso(10 * MIN), updated_at: iso(9 * MIN) }), ...w.gh.mainRuns];
  await health.tick(NOW + MIN);
  assert.deepEqual(marks(), ['7'], "a land's push red doesn't make the workflow quieted: the scheduled red's mark stays");
  assert.equal(told.length, 1, 'and the push red tells no one');
  w.gh.mainRuns = [run({ id: 9203, event: 'push', conclusion: 'success', head_sha: 'good203fff', created_at: iso(5 * MIN), updated_at: iso(4 * MIN) }), ...w.gh.mainRuns];
  await health.tick(NOW + 2 * MIN);
  assert.deepEqual(marks(), [], 'a green run clears it');
  assert.equal(told.length, 2, told.join('\n'));
  assert.match(told[1], /back to green on main: .*runs\/9203 .*after run 9201 failed\.$/);
});

test("a citadel-heavy job's red is the minion's own command, not main's: it wakes no one and makes no item, even watched (#1254)", async () => {
  const w = outsideWorld();
  w.quietDelve();
  const told: string[] = [];
  const greens: string[][] = [];
  const health = new CiHealth(w.store, { ...w.outside, tell: (_p: unknown, text: string) => (told.push(text), true), green: (_p: unknown, runs: { file: string }[]) => greens.push(runs.map((r) => r.file)) });
  w.gh.workflows = [{ id: 9, name: 'citadel-heavy', path: '.github/workflows/citadel-heavy.yml', state: 'active' }];
  // Dispatched on the default branch, with the minion's snapshot as an input: GitHub files it under main.
  const heavy = (fields: Partial<Run>) => runOf({ workflow_id: 9, name: 'citadel-heavy', path: '.github/workflows/citadel-heavy.yml', event: 'workflow_dispatch', conclusion: 'failure', ...fields });
  w.gh.mainRuns = [heavy({ id: 9201, head_sha: 'aaa0201fff', created_at: iso(20 * MIN), updated_at: iso(19 * MIN) })];
  await health.tick(NOW);
  w.store.setProjectSettings(w.peek.id, { ci_watch: 'citadel-heavy.yml' });
  await health.tick(NOW + RED_FIX_MS + MIN);
  assert.deepEqual(told, []);
  assert.ok(!w.puts.some(([, key]) => /^ci\.(red|open)/.test(key)), 'no Mandate item');
  // Nor a green: a heavy job passing on main's tip doesn't make that commit's CI green, and the page lists no verdict for it.
  w.gh.runs = [heavy({ id: 9202, conclusion: 'success' }), runOf({ id: 9203, workflow_id: 7, path: '.github/workflows/desktop.yml', conclusion: 'success' })];
  await health.tick(NOW + RED_FIX_MS + 2 * MIN);
  assert.deepEqual(greens.at(-1), ['desktop.yml']);
  const view = health.snapshot(() => true).find((x) => x.id === w.peek.id)!.view!;
  assert.deepEqual(
    view.workflows.map((x) => x.file),
    ['desktop.yml'],
  );
});

test('a red on main the Taskmaster heard of is a quiet item, ringing an hour on with no fix minion naming the run, or once it is still red after the fix closed (#968)', async () => {
  const w = outsideWorld();
  w.quietDelve();
  const deps = { ...w.outside, tell: () => true };
  const health = new CiHealth(w.store, deps);
  const red = (id: number, msAgo: number) => runOf({ id, event: 'push', workflow_id: 7, path: '.github/workflows/desktop.yml', head_sha: `${id}abcdef`, conclusion: 'failure', created_at: iso(msAgo), updated_at: iso(msAgo - MIN) });
  w.gh.jobs.set(9001, [job({ run_id: 9001, name: 'windows', conclusion: 'failure', steps: [{ name: 'Test', conclusion: 'failure' }] })]);
  w.gh.mainRuns = [red(9001, 20 * MIN)];
  await health.tick(NOW);
  const item = (k = 'ci.red:7') => said(w, health, k);
  assert.match(item()!, /^Peek Auras: CI "desktop" is failing on main \(windows › Test\)\. .*If no fix minion has started by Nov 5, 13:00 PST, this rings\.$/);
  assert.ok(!w.puts.length, 'no phone hears while the Taskmaster has an hour');
  assert.equal(item('ci.open'), undefined);

  await health.tick(NOW + RED_FIX_MS);
  assert.match(item('ci.open')!, /^Peek Auras: CI "desktop" is failing on main \(windows › Test\), and no fix has been started\./, 'an hour with no fix rings');
  assert.equal(item(), null, 'and the quiet one goes');

  // A minion whose brief names the run: quiet again, with its number.
  const fix = w.minion(w.peek.id, 'ticket/1-fix');
  w.store.addEvent(fix.id, 'user_message', { text: 'Fix the red desktop run 9001 on main' });
  await health.tick(NOW + RED_FIX_MS + 5 * MIN);
  assert.match(item('ci.open')!, new RegExp(`#${fix.number} is fixing it`), 'a fix on the way: the alert already out stays, reworded without a ring (#1662)');
  assert.equal(w.quiet.at(-1), 'ci.open');
  assert.match(item()!, new RegExp(`#${fix.number} is fixing it`));

  // It closes; main is still red on a run made after: that rings.
  w.store.updateTicket(fix.id, { status: 'closed' });
  const closedAt = w.store.getTicket(fix.id)!.updated_at;
  await health.tick(NOW + 2 * HOUR);
  assert.match(item()!, /closed and main is waiting on its next run/);
  w.gh.mainRuns = [{ ...red(9002, 0), created_at: new Date(closedAt + MIN).toISOString() }, ...w.gh.mainRuns];
  await health.tick(NOW + 2 * HOUR + 5 * MIN);
  assert.match(item('ci.open')!, new RegExp(`still is after #${fix.number} closed`));
  assert.equal(w.puts.at(-1)![1], 'ci.open.1', 'new trouble rings under a new key, so Mandate pushes it');
  assert.ok(!w.quiet.includes('ci.open.1'));

  // Green clears both.
  w.gh.mainRuns = [{ ...red(9003, 0), conclusion: 'success', created_at: new Date(closedAt + 2 * MIN).toISOString() }, ...w.gh.mainRuns];
  await health.tick(NOW + 2 * HOUR + 10 * MIN);
  assert.equal(item('ci.open'), null);
});

test('Broken now lists each open problem with its scheme, since when, and who is on it: the Taskmaster, you, or a fix minion (#1662)', async () => {
  const w = outsideWorld();
  w.quietDelve();
  const health = new CiHealth(w.store, { ...w.outside, tell: () => true });
  w.gh.mainRuns = [runOf({ id: 9001, event: 'push', workflow_id: 7, path: '.github/workflows/desktop.yml', head_sha: '9001abcdef', conclusion: 'failure', created_at: iso(20 * MIN), updated_at: iso(19 * MIN) })];
  await health.tick(NOW);
  let [row, ...rest] = health.broken(() => true);
  assert.deepEqual(rest, []);
  assert.deepEqual([row.scheme, row.schemeId, row.key, row.ringing, row.ringsAt, row.since, row.who.kind, row.who.label], ['Peek Auras', w.peek.id, 'red:7', false, NOW + RED_FIX_MS, NOW - 20 * MIN, 'taskmaster', 'Taskmaster looking'], 'an hour from when its Taskmaster heard');
  assert.match(row.what, /desktop/);
  assert.match(row.next!, /\w/, 'what is being done, in words');
  await health.tick(NOW + RED_FIX_MS);
  [row] = health.broken(() => true);
  assert.deepEqual([row.ringing, row.ringsAt, row.who.kind, row.who.label], [true, undefined, 'person', 'Needs you']);
  const fix = w.minion(w.peek.id, 'ticket/1-fix');
  w.store.addEvent(fix.id, 'user_message', { text: 'Fix the red desktop run 9001 on main' });
  await health.tick(NOW + RED_FIX_MS + 5 * MIN);
  [row] = health.broken(() => true);
  assert.deepEqual([row.ringing, row.who.kind, row.who.label], [false, 'minion', `#${fix.number} fixing`]);
  assert.ok(row.who.href.includes(String(fix.number)), 'it opens the fix minion');
  assert.deepEqual(
    health.broken((id) => id !== w.peek.id),
    [],
    "a scheme you can't see isn't listed",
  );
});

test('a red whose first fix minion closed names the open one fixing it now (the first open), else the newest (#1074, Josh 2026-11-19)', async () => {
  const w = outsideWorld();
  w.quietDelve();
  const health = new CiHealth(w.store, { ...w.outside, tell: () => true });
  w.gh.mainRuns = [runOf({ id: 9601, event: 'schedule', name: 'tests', workflow_id: 7, path: '.github/workflows/desktop.yml', head_sha: 'bad0601fff', conclusion: 'failure', created_at: iso(30 * MIN), updated_at: iso(20 * MIN) })];
  await health.tick(NOW);
  const item = (k = 'ci.red:7') => said(w, health, k);
  const first = w.minion(w.peek.id, 'ticket/7-fix');
  w.store.addEvent(first.id, 'user_message', { text: 'Fix the red tests run 9601 on main' });
  w.store.updateTicket(first.id, { status: 'closed' });
  // Its fix didn't hold: a later run is red too, and a second minion is on it.
  const closedAt = w.store.getTicket(first.id)!.updated_at;
  w.gh.mainRuns = [runOf({ id: 9602, event: 'schedule', name: 'tests', workflow_id: 7, path: '.github/workflows/desktop.yml', head_sha: 'bad0602fff', conclusion: 'failure', created_at: new Date(closedAt + MIN).toISOString() }), ...w.gh.mainRuns];
  const now = w.minion(w.peek.id, 'ticket/8-fix-again');
  w.store.addEvent(now.id, 'user_message', { text: 'Run 9601 is still red after the first fix: fix it' });
  await health.tick(NOW + 2 * HOUR);
  assert.match(item()!, new RegExp(`#${now.number} is fixing it`), 'the open fix minion, not the closed first one');
  assert.equal(item('ci.open') ?? null, null, 'an open fix minion keeps it from ringing');
  assert.match(health.hold(now.id)!, /run 9601/);
  assert.equal(health.hold(first.id), null);
  // A later minion that only quotes the run doesn't take the hold from the open fix minion.
  const review = w.minion(w.peek.id, 'ticket/9-review');
  w.store.addEvent(review.id, 'user_message', { text: 'Review what went wrong in run 9601' });
  assert.match(health.hold(now.id)!, /run 9601/);
  assert.equal(health.hold(review.id), null);
  w.store.updateTicket(review.id, { status: 'closed' });
  w.store.updateTicket(now.id, { status: 'closed' });
  await health.tick(NOW + 2 * HOUR + 5 * MIN);
  // All closed: the newest (9602 came after they closed): its Taskmaster's for an hour from that run, then it rings, naming it (#1662).
  assert.match(item()!, new RegExp(`still is after #${review.number} closed`));
  // closedAt is the real clock: a run made in 2-9 AM Pacific counts its hour from 9 (#1662), so CI at 2 AM was red.
  await health.tick((quietUntil(closedAt + MIN) ?? closedAt + MIN) + RED_FIX_MS);
  assert.match(item('ci.open')!, new RegExp(`still is after #${review.number} closed`));
});

// #1336's case (Cara, 2026-11-21, "Credit the real fixer"): flake-proof run 44907507834 went red on machine-jobs.test.ts;
// #1336, started earlier for a tests.yml red (run 44841937686), shipped 768d6ce0 fixing that test, and the alert still rang.
const FLAKE_LOG = [
  '2026-11-21T14:50:52.5397287Z burn-in: test/machine-jobs.test.ts, copy 8 of 10 (its output from the failing tests on):',
  '2026-11-21T14:50:52.5421000Z ✖ failing tests:',
  '2026-11-21T14:50:52.5421500Z ',
  '2026-11-21T14:50:52.5422164Z test at test/machine-jobs.test.ts:272:1',
  "2026-11-21T14:50:52.5422671Z ✖ only the owner (or an admin) pauses, resumes and stops; paused time is the owner's (711.147143ms)",
  '2026-11-21T14:50:52.5422900Z   AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:',
  "2026-11-21T14:50:52.5423100Z   -   'ended'",
  '2026-11-21T14:50:52.5423300Z       at TestContext.<anonymous> (test/machine-jobs.test.ts:285:10)',
].join('\n');

test("a red credits the minion whose shipped fix touched its failing test file, though its brief named another run (#1491, #1336's case)", async () => {
  const w = outsideWorld();
  w.quietDelve();
  const logs: number[] = [];
  const asked: [string[], number][] = [];
  let commits: { sha: string; subject: string; files: string[] }[] = [];
  const deps = {
    ...w.outside,
    tell: () => true,
    log: async (_slug: string, jobId: number) => (logs.push(jobId), FLAKE_LOG),
    touched: async (_p: unknown, _branch: string, files: string[], since: number) => (asked.push([files, since]), commits),
  };
  const health = new CiHealth(w.store, deps);
  const fixer = w.minion(w.peek.id, 'ticket/1336-main-red');
  w.store.addEvent(fixer.id, 'user_message', { text: 'Main went red: tests.yml run 44841937686 failed; get main back to green' });
  w.store.updateTicket(fixer.id, { status: 'closed' });
  const failed = job({ run_id: 44907507834, name: 'proof', conclusion: 'failure', steps: [{ name: '10 clean runs (1 of 5)', conclusion: 'failure' }] });
  w.gh.jobs.set(44907507834, [failed]);
  w.gh.mainRuns = [runOf({ id: 44907507834, event: 'workflow_dispatch', name: 'flake-proof', display_title: 'flake-proof test/machine-jobs.test.ts', workflow_id: 7, path: '.github/workflows/desktop.yml', head_sha: '43e5e17423', conclusion: 'failure', created_at: iso(30 * MIN), updated_at: iso(20 * MIN) })];
  await health.tick(NOW);
  const item = (k = 'ci.red:7') => said(w, health, k);
  assert.deepEqual(logs, [failed.id], "the failed job's log is read once, for its failing tests");
  assert.deepEqual(asked.at(-1), [['test/machine-jobs.test.ts'], Date.parse(iso(30 * MIN))], 'commits since the red touching its failing test file');

  // Nobody yet: an hour on it rings, as before.
  await health.tick(NOW + RED_FIX_MS);
  assert.match(item('ci.open')!, /no fix has been started/);

  // #1336's fix ships (and a later sweep touches the file too): the first one after the red is credited, and the ring stops.
  commits = [
    { sha: '4357c1e5f2', subject: '#1474 batch 1: absence sleeps onto until in 31 test files', files: ['test/machine-jobs.test.ts'] },
    { sha: '768d6ce0ff', subject: `#${fixer.number}: machine-jobs test waits for the job's ended card`, files: ['test/machine-jobs.test.ts'] },
  ];
  await health.tick(NOW + RED_FIX_MS + 5 * MIN);
  assert.equal(w.quiet.at(-1), 'ci.open', 'a credited fixer stops the ring: the alert already out stays, reworded without one (#1662)');
  assert.match(item('ci.open')!, new RegExp(`#${fixer.number} closed and main is waiting on its next run`));
  assert.match(item()!, new RegExp(`#${fixer.number} closed and main is waiting on its next run`));
  assert.equal(health.hold(fixer.id), null, 'a credited fixer is not held open: it only touched the file');
  assert.deepEqual(logs, [failed.id], 'not read again');

  // The clearing rule is unchanged: only a newer green clears it.
  w.gh.mainRuns = [{ ...w.gh.mainRuns[0], id: 44907507999, conclusion: 'success', created_at: iso(-HOUR) }, ...w.gh.mainRuns];
  await health.tick(NOW + 2 * HOUR);
  assert.equal(item(), null);
});

test('a red credits a minion that names a later run of the same red streak, not only its first (#1491)', async () => {
  const w = outsideWorld();
  w.quietDelve();
  const health = new CiHealth(w.store, { ...w.outside, tell: () => true });
  const red = (id: number, msAgo: number) => runOf({ id, event: 'schedule', workflow_id: 7, path: '.github/workflows/desktop.yml', head_sha: `${id}abcdef`, conclusion: 'failure', created_at: iso(msAgo), updated_at: iso(msAgo - MIN) });
  w.gh.mainRuns = [red(9701, 30 * MIN)];
  await health.tick(NOW);
  w.gh.mainRuns = [red(9702, 10 * MIN), ...w.gh.mainRuns];
  await health.tick(NOW + 5 * MIN);
  const fix = w.minion(w.peek.id, 'ticket/3-fix');
  w.store.addEvent(fix.id, 'user_message', { text: 'Fix the red desktop run 9702 on main' });
  await health.tick(NOW + RED_FIX_MS);
  const item = (k = 'ci.red:7') => said(w, health, k);
  assert.equal(item('ci.open') ?? null, null, 'no ring: a fix minion names a run of the streak');
  assert.match(item()!, new RegExp(`#${fix.number} is fixing it`));
  assert.match(health.hold(fix.id)!, /run 9701/, 'a named fix minion is held as before');
  // A red run of the workflow from before the streak began isn't this red's.
  const other = w.minion(w.peek.id, 'ticket/4-old');
  w.store.addEvent(other.id, 'user_message', { text: 'Look at run 9600' });
  assert.equal(health.hold(other.id), null);
});

// Her pick's own words (Cara, 2026-11-21 11:17 PST, "Credit the real fixer"): "counts a minion that names the run anywhere in
// its chat, not just its brief, and clears once that minion's fix is live and its proof run is green". #1336 started the
// flake-proof run itself, so it is older than the red; its brief named an earlier tests.yml run, its own words named this one.
test("a red credits a minion that names its run anywhere in its chat, however old, and holds it for the re-run; tool output and Taskmasters don't count (#1491, #1336's case)", async () => {
  const w = outsideWorld();
  w.quietDelve();
  const health = new CiHealth(w.store, { ...w.outside, tell: () => true });
  const say = (id: number, text: string, type = 'assistant') => w.store.addEvent(id, 'claude', type === 'assistant' ? { type, message: { content: [{ type: 'text', text }] } } : { type, message: { content: [{ type: 'tool_result', content: text }] } });
  const fixer = w.minion(w.peek.id, 'ticket/1336-main-red');
  w.store.addEvent(fixer.id, 'user_message', { text: 'Main went red: tests.yml run 44841937686 failed; get main back to green' });
  w.store.db.prepare('UPDATE tickets SET created_at = ? WHERE id = ?').run(NOW - 2 * HOUR, fixer.id);
  const tm = w.store.createTicket({ project_id: w.peek.id, kind: 'coordinator', title: 'Taskmaster', permission_mode: 'default', created_by: 1 } as any);
  w.gh.mainRuns = [runOf({ id: 44907507834, event: 'workflow_dispatch', name: 'flake-proof', workflow_id: 7, path: '.github/workflows/desktop.yml', head_sha: '43e5e17423', conclusion: 'failure', created_at: iso(30 * MIN), updated_at: iso(20 * MIN) })];
  await health.tick(NOW);
  const item = (k = 'ci.red:7') => said(w, health, k);

  // The Taskmaster hears of it and another minion's tool output lists it: neither is a fixer.
  w.store.addEvent(tm.id, 'user_message', { text: 'Peek Auras: CI: desktop.yml failed on main (run 44907507834)' });
  say(tm.id, 'Starting a fix minion for run 44907507834');
  const lister = w.minion(w.peek.id, 'ticket/1400-other');
  say(lister.id, '44907507834  failure  flake-proof  main', 'user');
  await health.tick(NOW + 5 * MIN);
  assert.doesNotMatch(item()!, /fix minion #/, 'no fixer from a Taskmaster or tool output');

  // #1336's own words name the run: it is the red's fix minion, held open until the re-run is green, as a named one is (#1074).
  say(fixer.id, 'flake-proof run 44907507834 went red on copy 8 of 10: the ended card races the stop');
  await health.tick(NOW + RED_FIX_MS);
  assert.equal(item('ci.open') ?? null, null, 'no ring');
  assert.match(item()!, new RegExp(`#${fixer.number} is fixing it`));
  assert.match(health.hold(fixer.id)!, /run 44907507834/);
  assert.equal(health.hold(lister.id), null);
});

// #1849: a hold that landed on a chat-only minion stuck there (#1763 held #1833's red). A brief naming the run beats a chat mention,
// and a hold on a closed minion moves to an open named one.
test('a minion whose brief names the run takes the hold from one that only mentioned it in chat, and a closed holder passes it on (#1849)', async () => {
  const w = outsideWorld();
  w.quietDelve();
  const health = new CiHealth(w.store, { ...w.outside, tell: () => true });
  const older = w.minion(w.peek.id, 'ticket/1763-other');
  w.store.addEvent(older.id, 'user_message', { text: 'unrelated work' });
  w.store.db.prepare('UPDATE tickets SET created_at = ? WHERE id = ?').run(NOW - 2 * HOUR, older.id);
  w.gh.mainRuns = [runOf({ id: 55501, event: 'push', workflow_id: 7, path: '.github/workflows/desktop.yml', head_sha: 'abc1234', conclusion: 'failure', created_at: iso(30 * MIN), updated_at: iso(20 * MIN) })];
  await health.tick(NOW);
  w.store.addEvent(older.id, 'claude', { type: 'assistant', message: { content: [{ type: 'text', text: 'looking at run 55501' }] } });
  const named = w.minion(w.peek.id, 'ticket/1833-main-red');
  w.store.addEvent(named.id, 'user_message', { text: 'Main went red: run 55501 failed' });
  await health.tick(NOW + RED_FIX_MS);
  const key = `ci-health:red:${w.peek.id}`;
  const mark = () => Object.values(w.store.getSetting<Record<string, { chat: { ids: number[] }; rerun?: unknown }>>(key)!)[0];
  // The wrong holder already holds it, as #1763 did.
  const marks = w.store.getSetting<Record<string, { chat: { ids: number[] }; rerun?: unknown }>>(key)!;
  Object.values(marks)[0].rerun = { ticket: older.id, sha: 'a', tip: 'b', at: NOW };
  w.store.setSetting(key, marks);
  assert.ok(mark().chat.ids.includes(older.id));
  assert.equal(health.hold(older.id), null, 'a chat mention does not hold against a named brief');
  assert.match(health.hold(named.id)!, /run 55501/);
  // A holder that closed without green hands it on to the next open minion whose brief names the run.
  const marks2 = w.store.getSetting<Record<string, { chat: { ids: number[] }; rerun?: unknown }>>(key)!;
  Object.values(marks2)[0].rerun = { ticket: named.id, sha: 'a', tip: 'b', at: NOW };
  w.store.setSetting(key, marks2);
  w.store.updateTicket(named.id, { status: 'closed' });
  const next = w.minion(w.peek.id, 'ticket/1900-main-red');
  w.store.addEvent(next.id, 'user_message', { text: 'Main still red: run 55501' });
  assert.match(health.hold(next.id)!, /run 55501/);
});

// #1491 (Cara, 2026-11-21, "Investigate button"): one press on a red in Open problems starts a fix minion in the red's own scheme,
// briefed from the red, and the red names it at once; Peek Auras, a scheme other than Citadel.
test('Investigate on a red starts one Sonnet-medium bug minion in its scheme, briefed with the run and its failing tests, and the red names it at once (#1491)', async () => {
  const w = outsideWorld();
  w.quietDelve();
  const health = new CiHealth(w.store, { ...w.outside, tell: () => true, log: async () => FLAKE_LOG });
  const failed = job({ run_id: 9801, name: 'proof', conclusion: 'failure' });
  w.gh.jobs.set(9801, [failed]);
  w.gh.mainRuns = [runOf({ id: 9801, event: 'schedule', workflow_id: 7, path: '.github/workflows/desktop.yml', head_sha: '9801abcdef', conclusion: 'failure', created_at: iso(30 * MIN), updated_at: iso(20 * MIN) })];
  await health.tick(NOW);
  const peek = w.store.getProject(w.peek.id)!;
  const josh = w.store.listUsers().find((u) => u.name === 'Josh')!;
  assert.equal(health.redBrief(peek, 8, 'Josh'), null, 'a workflow that is not red has no brief');

  // The route, as the CI page's button calls it.
  const route = machineRoutes.find((r) => r.path === '/api/projects/:project/ci/investigate')!;
  const sent: [number, string, string][] = [];
  const made: { title: string; props: Record<string, unknown>; model?: string | null; effort?: string | null }[] = [];
  const app = {
    ciHealth: health,
    store: w.store,
    runner: { send: (id: number, from: string, text: string) => void sent.push([id, from, text]) },
    newMinion: async (p: { id: number }, m: (typeof made)[number]) => {
      made.push(m);
      const t = w.store.createTicket({ project_id: p.id, title: m.title, permission_mode: 'bypassPermissions', created_by: josh.id } as any);
      return { id: t.id, number: t.number!, notes: [] };
    },
  };
  const press = async (body: unknown) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: { 'content-type': 'application/json' } });
    const res = {
      status: 0,
      body: '',
      headersSent: false,
      setHeader() {},
      writeHead(s: number) {
        this.status = s;
        return this;
      },
      end(b?: string) {
        this.body = b ?? '';
      },
    };
    try {
      await route.handler({ req, res, app, project: peek, session: { name: 'Josh', uid: josh.id } } as any);
      return { status: res.status, body: JSON.parse(res.body) };
    } catch (err) {
      return { status: thrown(err).status, body: thrown(err).message };
    }
  };
  assert.equal((await press({ workflow: 'x' })).status, 400);
  assert.equal((await press({ workflow: 8 })).status, 404, 'not red, so nothing starts');
  const first = await press({ workflow: 7 });
  assert.equal(first.status, 201);
  assert.equal(made.length, 1);
  assert.deepEqual([made[0].props, made[0].model, made[0].effort], [{ type: 'bug' }, 'claude-sonnet-5-6', 'medium'], "a bug, on the model table's tier for one");
  const t = w.store.getTicketByNumber(peek.id, first.body.number)!;
  assert.equal(t.project_id, peek.id, "in the red's own scheme");
  assert.equal(t.person_id, josh.id, "its turns run on the presser's login");
  assert.match(t.title, /desktop\.yml.*\(run 9801\)/);
  const [[to, from, brief]] = sent;
  assert.deepEqual([to, from], [t.id, 'Josh']);
  assert.match(brief, /desktop\.yml is red on main: run 9801 \(https:\/\/github\.com\/[^)]+\/actions\/runs\/9801\)/, 'the workflow and the run link');
  assert.match(brief, /test\/machine-jobs\.test\.ts › only the owner \(or an admin\) pauses/, 'the failing test');
  assert.match(brief, /AssertionError \[ERR_ASSERTION\]: Expected values to be strictly deep-equal/, 'its error lines');
  assert.match(brief, /ci-failures 9801 -R /);

  // Named at once, before any poll: quiet, its minion, no "no fix minion" box.
  const shown = health
    .snapshot(() => true)
    .find((s) => s.id === peek.id)!
    .problems.find((x) => x.key === 'red:7')!;
  assert.equal(shown.quiet, true);
  assert.deepEqual(shown.fixMinion, { number: t.number, closed: false });
  assert.equal(shown.noFix, undefined);
  assert.match(shown.title, new RegExp(`\\(run 9801, at proof\\): fix minion #${t.number} started$`));

  // A second press starts none: the open one already names the run.
  const again = await press({ workflow: 7 });
  assert.deepEqual([again.status, again.body.number, made.length], [200, t.number, 1]);

  // The polls find it by its title: no ring an hour on, and it is the red's held fix minion.
  await health.tick(NOW + RED_FIX_MS);
  const item = (k = 'ci.red:7') => said(w, health, k);
  assert.equal(item('ci.open') ?? null, null);
  assert.match(item()!, new RegExp(`#${t.number} is fixing it`));
  assert.match(health.hold(t.id)!, /run 9801/);
});

test("a red's fix minion is held open; once its fix is on main the workflow is dispatched once per fix, and green dismisses it (#1074)", async () => {
  const w = outsideWorld();
  w.quietDelve();
  const posts: [string, Record<string, string> | undefined][] = [];
  const dismissed: [number, string][] = [];
  const held: [number, string | null][] = [];
  // Which of the fix minion's tips each main commit holds: fix0001 has its first fix, oth0001 another land on top, fix0002 its second.
  const has: Record<string, string> = { fix0001fff: 'tip1', oth0001fff: 'tip1', fix0002fff: 'tip2' };
  const deps = {
    ...w.outside,
    tell: () => true,
    post: async (path: string, _as: unknown, fields?: Record<string, string>) => (posts.push([path, fields]), { status: 204 }),
    shipped: async (_p: unknown, _t: unknown, sha: string) => has[sha] ?? null,
    held: (id: number, note: string | null) => void held.push([id, note]),
    dismiss: (id: number, text: string) => void dismissed.push([id, text]),
  };
  const health = new CiHealth(w.store, deps);
  const run = (id: number, fields: Partial<Run>) => runOf({ id, event: 'schedule', name: 'tests', workflow_id: 7, path: '.github/workflows/desktop.yml', ...fields });
  w.gh.jobs.set(9201, [job({ run_id: 9201, name: 'test', conclusion: 'failure', labels: ['self-hosted', 'citadel-ci-linux'], steps: [{ name: 'Test', conclusion: 'failure' }] })]);
  w.gh.mainHead = 'bad0001fff';
  w.gh.mainRuns = [run(9201, { head_sha: 'bad0001fff', conclusion: 'failure', created_at: iso(30 * MIN), updated_at: iso(20 * MIN) })];
  await health.tick(NOW);
  const fix = w.minion(w.peek.id, 'ticket/2-fix');
  w.store.addEvent(fix.id, 'user_message', { text: 'Fix the red tests run 9201 on main' });
  const other = w.minion(w.peek.id, 'ticket/3-other');
  const item = () => said(w, health);
  const dispatches = () => posts.filter(([path]) => path === 'repos/caraminden/peek-auras/actions/workflows/7/dispatches');

  // Held from the start: neither the deploy nor close_self dismisses it while main is red. Others aren't.
  assert.match(health.hold(fix.id)!, /run 9201/);
  assert.equal(health.hold(other.id), null);

  // Its fix isn't on GitHub's main yet: nothing is dispatched.
  await health.tick(NOW + 5 * MIN);
  assert.deepEqual(dispatches(), []);

  // It is: one dispatch of the red workflow on main, and the minion shows it waits on it.
  w.gh.mainHead = 'fix0001fff';
  await health.tick(NOW + 10 * MIN);
  assert.deepEqual(dispatches(), [['repos/caraminden/peek-auras/actions/workflows/7/dispatches', { ref: 'main' }]]);
  assert.deepEqual(held.at(-1), [fix.id, 'waiting on the desktop.yml re-run on main (fix0001)']);
  assert.match(item()!, new RegExp(`#${fix.number}'s fix shipped and is being re-tested`));

  // Not again for that commit: not while it's unseen, queued or running, nor after a restart.
  await health.tick(NOW + 15 * MIN);
  w.gh.mainRuns = [run(9202, { event: 'workflow_dispatch', head_sha: 'fix0001fff', status: 'in_progress', conclusion: null, created_at: iso(-11 * MIN) }), ...w.gh.mainRuns];
  await health.tick(NOW + 20 * MIN);
  await new CiHealth(w.store, deps).tick(NOW + 25 * MIN);
  assert.equal(dispatches().length, 1);
  assert.match(item()!, /being re-tested/, 'the item says the re-run is under way (the run itself is on the CI page)');
  assert.deepEqual<typeof dismissed>(dismissed, []);

  // Red again: the fix minion is woken with the new run, the item points at it, and it stays held.
  w.gh.jobs.set(9202, [job({ run_id: 9202, name: 'test', conclusion: 'failure', labels: ['self-hosted', 'citadel-ci-linux'], steps: [{ name: 'Test', conclusion: 'failure' }] })]);
  w.gh.mainRuns = [{ ...w.gh.mainRuns[0], status: 'completed', conclusion: 'failure', updated_at: iso(-20 * MIN) }, ...w.gh.mainRuns.slice(1)];
  await health.tick(NOW + 30 * MIN);
  const wakes = w.woken.filter(([id]) => id === fix.id);
  assert.equal(wakes.length, 1);
  assert.match(wakes[0][1], /re-run .*failed.*actions\/runs\/9202/s);
  assert.equal(wakes[0][2], false, 'work to do, not news');
  assert.deepEqual(held.at(-1), [fix.id, null]);
  assert.match(item()!, /the re-run with #\d+.s fix failed too/);
  assert.match(health.hold(fix.id)!, /run 9201/);
  await health.tick(NOW + 35 * MIN);
  assert.equal(w.woken.filter(([id]) => id === fix.id).length, 1, 'woken once');

  // Someone else's land moves main with no new fix from it: nothing is dispatched.
  w.gh.mainHead = 'oth0001fff';
  await health.tick(NOW + 40 * MIN);
  assert.equal(dispatches().length, 1);

  // Its second fix ships: one more dispatch, then green dismisses it and clears the red.
  w.gh.mainHead = 'fix0002fff';
  await health.tick(NOW + 45 * MIN);
  assert.equal(dispatches().length, 2);
  w.gh.mainRuns = [run(9203, { event: 'workflow_dispatch', head_sha: 'fix0002fff', conclusion: 'success', created_at: iso(-46 * MIN), updated_at: iso(-55 * MIN) }), ...w.gh.mainRuns];
  await health.tick(NOW + 60 * MIN);
  assert.deepEqual(
    dismissed.map(([id]) => id),
    [fix.id],
  );
  assert.match(dismissed[0][1], /green on main/);
  assert.equal(health.hold(fix.id), null);
  assert.equal(item(), null);
});

test("a re-run that's cancelled wakes the fix minion; with CI_RUNNER=github none is dispatched; a green before any re-run still lets a held minion go (#1074)", async () => {
  const w = outsideWorld();
  w.quietDelve();
  const posts: string[] = [];
  const dismissed: number[] = [];
  let shipped: string | null = 'tip1';
  const health = new CiHealth(w.store, {
    ...w.outside,
    tell: () => true,
    held: () => {},
    post: async (path: string) => (posts.push(path), { status: 204 }),
    shipped: async () => shipped,
    dismiss: (id: number) => void dismissed.push(id),
  });
  const run = (id: number, fields: Partial<Run>) => runOf({ id, event: 'schedule', name: 'tests', workflow_id: 7, path: '.github/workflows/desktop.yml', ...fields });
  w.gh.jobs.set(9401, [job({ run_id: 9401, name: 'test', conclusion: 'failure', labels: ['self-hosted'] })]);
  w.gh.mainRuns = [run(9401, { head_sha: 'bad0401fff', conclusion: 'failure', created_at: iso(30 * MIN), updated_at: iso(20 * MIN) })];
  await health.tick(NOW);
  const fix = w.minion(w.peek.id, 'ticket/4-fix');
  w.store.addEvent(fix.id, 'user_message', { text: 'Fix the red tests run 9401 on main' });
  const item = () => said(w, health);

  // Dispatched; GitHub cancels the run, on a newer tip than the one read: the minion still hears.
  w.gh.mainHead = 'fix0401fff';
  await health.tick(NOW + 5 * MIN);
  assert.equal(posts.length, 1);
  w.gh.mainRuns = [run(9402, { event: 'workflow_dispatch', head_sha: 'fix0402fff', conclusion: 'cancelled', created_at: iso(-6 * MIN), updated_at: iso(-7 * MIN) }), ...w.gh.mainRuns];
  await health.tick(NOW + 10 * MIN);
  const wakes = w.woken.filter(([id]) => id === fix.id);
  assert.equal(wakes.length, 1);
  assert.match(wakes[0][1], /ended cancelled/);
  assert.match(item()!, /the re-run with #\d+'s fix failed too/);

  // A second fix, with the scheme switched onto GitHub's runners: left for a person.
  w.gh.ciRunner = 'github';
  shipped = 'tip2';
  w.gh.mainHead = 'fix0403fff';
  await health.tick(NOW + 15 * MIN);
  assert.equal(posts.length, 1);
  assert.match(said(w, health, 'ci.open')!, /need re-running by hand/, 'it costs Actions minutes, so a person hears at once (#1662)');

  // A minion its deploy held before any re-run was recorded is let go by the green too.
  const w2 = outsideWorld();
  w2.quietDelve();
  const gone: number[] = [];
  const h2 = new CiHealth(w2.store, { ...w2.outside, tell: () => true, shipped: async () => null, dismiss: (id: number) => void gone.push(id) });
  w2.gh.mainRuns = [run(9501, { head_sha: 'bad0501fff', conclusion: 'failure', created_at: iso(30 * MIN), updated_at: iso(20 * MIN) })];
  await h2.tick(NOW);
  const held = w2.minion(w2.peek.id, 'ticket/5-fix');
  w2.store.addEvent(held.id, 'user_message', { text: 'Fix the red tests run 9501 on main' });
  const busy = w2.minion(w2.peek.id, 'ticket/6-also-9501');
  w2.store.addEvent(busy.id, 'user_message', { text: 'Look into run 9501' });
  w2.store.updateTicket(held.id, { state: 'outside', note: 'live; waiting on the CI re-run on main' });
  w2.gh.mainRuns = [run(9502, { event: 'push', head_sha: 'fix0501fff', conclusion: 'success', created_at: iso(-1 * MIN), updated_at: iso(-5 * MIN) }), ...w2.gh.mainRuns];
  await h2.tick(NOW + 10 * MIN);
  assert.deepEqual(gone, [held.id]);
});

test("a red whose jobs ran on GitHub's own runners isn't re-run by Citadel when the repo isn't known to be public: the alarm says to re-run it by hand, at once (#1074, #1662)", async () => {
  const w = outsideWorld();
  w.quietDelve();
  const posts: string[] = [];
  const health = new CiHealth(w.store, { ...w.outside, tell: () => true, post: async (path: string) => (posts.push(path), { status: 204 }), shipped: async () => 'tip1' });
  w.gh.jobs.set(9301, [job({ run_id: 9301, name: 'test', conclusion: 'failure', labels: ['ubuntu-latest'] })]);
  w.gh.mainRuns = [runOf({ id: 9301, event: 'schedule', workflow_id: 7, path: '.github/workflows/desktop.yml', head_sha: 'bad0301fff', conclusion: 'failure', created_at: iso(30 * MIN), updated_at: iso(20 * MIN) })];
  await health.tick(NOW);
  const fix = w.minion(w.peek.id, 'ticket/4-fix');
  w.store.addEvent(fix.id, 'user_message', { text: 'Fix run 9301' });
  w.gh.mainHead = 'fix0301fff';
  await health.tick(NOW + 5 * MIN);
  assert.ok(!posts.some((p) => p.endsWith('/dispatches')), 'no Actions minutes spent');
  assert.match(said(w, health, 'ci.open')!, /need re-running by hand/);
  assert.ok(!w.quiet.includes('ci.open'), 'an alarm: a re-run on GitHub costs Actions minutes, so only a person can start it');
});

// #3250: GitHub's standard runners are free on a public repo, so Citadel starts the re-run there itself.
const HOSTED: [string, { private?: boolean; labels?: string[][]; gh?: GhRunnersMode; ciRunner?: string; skipped?: boolean }, boolean][] = [
  ['a public repo on standard runners', { private: false, labels: [['ubuntu-latest'], ['ubuntu-24.04-arm'], ['windows-2025'], ['macos-15-intel'], ['self-hosted', 'x']] }, true],
  ['a public repo switched onto GitHub, its own job skipped', { private: false, labels: [['ubuntu-latest'], ['self-hosted', 'x']], skipped: true, ciRunner: 'github' }, true],
  ['a private repo', { private: true }, false],
  ["a repo whose visibility GitHub doesn't say", {}, false],
  ['larger runners on a public repo', { private: false, labels: [['ubuntu-latest'], ['ubuntu-latest-8-cores']] }, false],
  ['a larger macOS runner on a public repo', { private: false, labels: [['macos-latest-xlarge']] }, false],
  ['a job that names no runner', { private: false, labels: [[]] }, false],
  ['a red with no jobs to read', { private: false, labels: [] }, false],
  ["a job moved onto GitHub's runners since, which could be larger ones", { private: false, labels: [['self-hosted']], ciRunner: 'github' }, false],
  ['gh_runners ok, on a private repo', { private: true, gh: 'ok' }, true],
  ['gh_runners never, on a public repo', { private: false, gh: 'never' }, false],
  ['gh_runners never, on its own runners', { private: false, labels: [['self-hosted']], gh: 'never' }, true],
];
for (const [what, o, starts] of HOSTED)
  test(`a shipped fix's re-run on GitHub's runners: ${what} ${starts ? 'is started by Citadel' : 'waits for a person'} (#3250)`, async () => {
    const w = redWorld();
    if (o.gh) w.store.db.prepare('UPDATE projects SET gh_runners = ? WHERE id = ?').run(o.gh, w.peek.id);
    w.gh.private = o.private ?? null;
    w.gh.ciRunner = o.ciRunner ?? null;
    const jobs = (o.labels ?? [['ubuntu-latest']]).map((labels, i) => job({ id: 91010 + i, run_id: 9101, name: `test ${i}`, conclusion: i && o.skipped ? 'skipped' : 'failure', labels }));
    w.gh.jobs.set(9101, jobs);
    w.gh.mainRuns = [w.run(9101, 30 * MIN, 'failure', { head_sha: 'bad0101fff' })];
    await w.red.tick(NOW);
    const fix = w.fixer();
    w.tips.ship = 'tip1';
    w.gh.mainHead = 'fix0101fff';
    await w.red.tick(NOW + 5 * MIN);
    assert.equal(w.posts.filter((p) => p.endsWith('/workflows/7/dispatches')).length, starts ? 1 : 0);
    assert.deepEqual(w.held.at(-1), [fix.id, starts ? 'waiting on the desktop.yml re-run on main (fix0101)' : 'waiting on a person to re-run desktop.yml on main']);
    const red = w.problem(w.red)!;
    assert.equal(!!red.quiet, starts, 'it rings only when a person has to start it');
    if (starts) assert.doesNotMatch(JSON.stringify(red), /by hand|Actions minutes/);
    else if (o.gh === 'never') assert.match(red.why ?? '', /set to stay off GitHub's own runners/);
    else assert.match(red.why ?? '', /may cost Actions minutes/);
  });

/** #1954: a world whose red (run 9101 of workflow 7) re-runs, dismisses and dispatches into lists the test reads. */
function redWorld() {
  const w = outsideWorld();
  w.quietDelve();
  const posts: string[] = [];
  const dismissed: number[] = [];
  const held: [number, string | null][] = [];
  const tips = { ship: null as string | null };
  const deps = {
    ...w.outside,
    post: async (path: string) => (posts.push(path), { status: 204 }),
    shipped: async () => tips.ship,
    held: (id: number, note: string | null) => void held.push([id, note]),
    dismiss: (id: number) => void dismissed.push(id),
  };
  const run = (id: number, msAgo: number, conclusion: string | null, fields: Partial<Run> = {}) => runOf({ id, event: 'schedule', name: 'tests', workflow_id: 7, path: '.github/workflows/desktop.yml', conclusion, created_at: iso(msAgo), updated_at: iso(msAgo - MIN), ...fields });
  w.gh.jobs.set(9101, [job({ run_id: 9101, name: 'test', conclusion: 'failure', labels: ['self-hosted'] })]);
  const fixer = (text = 'Fix the red tests run 9101 on main') => {
    const t = w.minion(w.peek.id, `ticket/fix-${ids++}`);
    w.store.addEvent(t.id, 'user_message', { text });
    return t;
  };
  type Mark = { run: number; rerun?: { ticket: number; run?: number; error?: string } };
  const marks = () => w.store.getSetting<Record<string, Mark>>(`ci-health:red:${w.peek.id}`) ?? {};
  const mainSaid = () => w.told.filter(([, t]) => /back to green|went red/.test(t)).map(([, t]) => t);
  const problem = (h: CiHealth) =>
    h
      .snapshot(() => true)
      .find((s) => s.id === w.peek.id)
      ?.problems.find((x) => x.key === 'red:7');
  return { ...w, posts, dismissed, held, tips, deps2: deps, red: new CiHealth(w.store, deps), run, fixer, marks, mainSaid, problem };
}

test("a closed fix minion's re-run is let go: the open one isn't said to have shipped, and green frees the open one (#1954, 2CA2)", async () => {
  const w = redWorld();
  w.gh.mainRuns = [w.run(9101, 30 * MIN, 'failure')];
  await w.red.tick(NOW);
  const a = w.fixer();
  w.tips.ship = 'tip-a';
  await w.red.tick(NOW + 5 * MIN);
  assert.equal(w.marks()['7'].rerun?.ticket, a.id, 'its re-run started');
  w.store.updateTicket(a.id, { status: 'closed' });
  const b = w.fixer();
  w.tips.ship = null;
  await w.red.tick(NOW + 10 * MIN);
  assert.equal(w.marks()['7'].rerun, undefined, 'a mark naming a closed minion is cleared on the next read');
  assert.deepEqual(w.problem(w.red)!.fixMinion, { number: b.number, closed: false });
  assert.doesNotMatch(w.problem(w.red)!.title, /shipped/);
  // Its live deploy holds it; the green is its own, not the closed one's.
  w.store.updateTicket(b.id, { state: 'outside', note: 'waiting on the CI re-run' });
  w.gh.mainRuns = [w.run(9102, -11 * MIN, 'success'), ...w.gh.mainRuns];
  await w.red.tick(NOW + 15 * MIN);
  assert.deepEqual(w.dismissed, [b.id]);
});

test("a named fix minion that took the hold isn't said to have shipped by another's re-run; green frees both (#1954, 2CA2's sibling)", async () => {
  const w = redWorld();
  w.gh.mainRuns = [w.run(9101, 30 * MIN, 'failure')];
  await w.red.tick(NOW);
  const chat = w.minion(w.peek.id, 'ticket/900-chat');
  w.store.addEvent(chat.id, 'user_message', { text: 'unrelated' });
  w.store.addEvent(chat.id, 'claude', { type: 'assistant', message: { content: [{ type: 'text', text: 'this is run 9101' }] } });
  w.tips.ship = 'tip-c';
  await w.red.tick(NOW + 5 * MIN);
  assert.equal(w.marks()['7'].rerun?.ticket, chat.id);
  const named = w.fixer();
  w.tips.ship = null;
  await w.red.tick(NOW + 10 * MIN);
  assert.deepEqual(w.problem(w.red)!.fixMinion, { number: named.number, closed: false });
  assert.doesNotMatch(w.problem(w.red)!.title, /shipped/);
  w.store.updateTicket(named.id, { state: 'outside', note: 'waiting on the CI re-run' });
  w.gh.mainRuns = [w.run(9102, -11 * MIN, 'success'), ...w.gh.mainRuns];
  await w.red.tick(NOW + 15 * MIN);
  assert.deepEqual(w.dismissed, [chat.id, named.id]);
});

test('a named fix minion that ships while the first holder still waits: green frees both, and a closed or moved-on one is left alone (#1954, 2CA2)', async () => {
  const at = async (after: (w: ReturnType<typeof redWorld>, first: number) => void) => {
    const w = redWorld();
    w.gh.mainRuns = [w.run(9101, 30 * MIN, 'failure')];
    await w.red.tick(NOW);
    const chat = w.minion(w.peek.id, 'ticket/900-chat');
    w.store.addEvent(chat.id, 'claude', { type: 'assistant', message: { content: [{ type: 'text', text: 'this is run 9101' }] } });
    w.tips.ship = 'tip-c';
    await w.red.tick(NOW + 5 * MIN);
    assert.equal(w.marks()['7'].rerun?.ticket, chat.id);
    w.store.updateTicket(chat.id, { state: 'outside', note: 'waiting on the desktop.yml re-run on main (aaaaaaa)' });
    const named = w.fixer();
    w.gh.mainHead = 'sha-named';
    w.tips.ship = 'tip-n';
    await w.red.tick(NOW + 10 * MIN);
    assert.equal(w.marks()['7'].rerun?.ticket, named.id);
    after(w, chat.id);
    w.gh.mainRuns = [w.run(9102, -11 * MIN, 'success', { event: 'workflow_dispatch', head_sha: 'sha-named' }), ...w.gh.mainRuns];
    await w.red.tick(NOW + 15 * MIN);
    return w.dismissed.map((id) => (id === chat.id ? 'first' : id === named.id ? 'named' : id)).sort();
  };
  assert.deepEqual(await at(() => {}), ['first', 'named']);
  assert.deepEqual(await at((w, first) => w.store.updateTicket(first, { status: 'closed' })), ['named']);
  assert.deepEqual(await at((w, first) => w.store.updateTicket(first, { state: 'ready', note: 'a card to answer' })), ['named']);
});

test("a fix that didn't hold rings an hour after the first red since its minion closed, however often reds follow (#1954, 2CA3)", async () => {
  const w = redWorld();
  w.gh.mainRuns = [w.run(9101, 30 * MIN, 'failure')];
  await w.red.tick(NOW);
  const a = w.fixer();
  w.store.updateTicket(a.id, { status: 'closed' });
  w.store.db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(NOW, a.id);
  // A red every 30 min, the first ending 11 min after it closed.
  for (const [i, min] of [10, 40, 70].entries()) {
    w.gh.mainRuns = [w.run(9110 + i, -min * MIN, 'failure'), ...w.gh.mainRuns];
    await w.red.tick(NOW + (min + 2) * MIN);
  }
  assert.equal(w.problem(w.red)!.quiet, undefined, 'an hour after the first, it rings');
  assert.match(w.problem(w.red)!.title, new RegExp(`still red after fix minion #${a.number} closed`));
  const early = redWorld();
  early.gh.mainRuns = [early.run(9101, 30 * MIN, 'failure')];
  await early.red.tick(NOW);
  const e = early.fixer();
  early.store.updateTicket(e.id, { status: 'closed' });
  early.store.db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(NOW, e.id);
  early.gh.mainRuns = [early.run(9110, -10 * MIN, 'failure'), ...early.gh.mainRuns];
  await early.red.tick(NOW + 70 * MIN);
  assert.equal(early.problem(early.red)!.held, NOW + 71 * MIN, 'not before');
  // Reopened and closed again: its hour starts over.
  early.store.updateTicket(e.id, { status: 'idle' });
  await early.red.tick(NOW + 72 * MIN);
  early.store.updateTicket(e.id, { status: 'closed' });
  early.store.db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(NOW + 80 * MIN, e.id);
  early.gh.mainRuns = [early.run(9111, -90 * MIN, 'failure'), ...early.gh.mainRuns];
  await early.red.tick(NOW + 92 * MIN);
  assert.equal(early.problem(early.red)!.held, NOW + 151 * MIN);
  // And when both fell between two polls.
  early.store.db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(NOW + 160 * MIN, e.id);
  early.gh.mainRuns = [early.run(9112, -170 * MIN, 'failure'), ...early.gh.mainRuns];
  await early.red.tick(NOW + 172 * MIN);
  assert.equal(early.problem(early.red)!.held, NOW + 231 * MIN);
});

test('the still ship line names the ship that holds the lock, not the lowest ticket; its steps are progress (#1954, 2CA4)', () => {
  const s = newLandState();
  const line = (phase: string) => [land(0, 'tools/deploy.sh', 'line'), land(512, '#512', phase), land(507, '#507', 'line')];
  landStep(s, line('rebase'), NOW);
  landStep(s, line('tests'), NOW + 15 * MIN);
  assert.deepEqual(landProblems(s, NOW + 30 * MIN), [], 'its next step is progress, though a lower ticket waits');
  const [slow] = landProblems(s, NOW + 36 * MIN);
  assert.match(slow.title, /: #512 is first of 2, 1 waiting behind$/);
  assert.match(slow.plain!.what, /with #512 first of 2/);
});

test('a dispatched re-run GitHub never lists is sent once more, then said; a late run clears that (#1954, 2CA5)', async () => {
  const w = redWorld();
  w.gh.mainRuns = [w.run(9101, 30 * MIN, 'failure')];
  await w.red.tick(NOW);
  const a = w.fixer();
  w.tips.ship = 'tip-a';
  await w.red.tick(NOW + 5 * MIN);
  await w.red.tick(NOW + 15 * MIN);
  assert.equal(w.posts.length, 1, 'GitHub may take a while to list it');
  await w.red.tick(NOW + 20 * MIN);
  assert.equal(w.posts.length, 2, 'lost: sent again, once');
  assert.equal(w.problem(w.red)!.quiet, true);
  await new CiHealth(w.store, w.deps2).tick(NOW + 25 * MIN);
  assert.equal(w.posts.length, 2, 'not again after a restart');
  await w.red.tick(NOW + 35 * MIN);
  assert.equal(w.posts.length, 2);
  const x = w.problem(w.red)!;
  assert.equal(x.quiet, undefined, 'lost twice: it rings a person');
  assert.match(x.why!, /never listed a run/);
  assert.deepEqual(w.held.at(-1), [a.id, 'waiting on a person to re-run desktop.yml on main']);
  w.gh.mainHead = 'sha-someone-else';
  await w.red.tick(NOW + 37 * MIN);
  assert.equal(w.posts.length, 2, "another ship on top isn't a new fix to re-run");
  assert.equal(w.problem(w.red)!.quiet, undefined, 'so it still rings');
  w.gh.mainRuns = [w.run(9102, -36 * MIN, null, { event: 'workflow_dispatch', status: 'in_progress' }), ...w.gh.mainRuns];
  await w.red.tick(NOW + 40 * MIN);
  assert.equal(w.marks()['7'].rerun?.error, undefined);
  assert.equal(w.problem(w.red)!.quiet, true, 'it runs after all');
  assert.equal(w.posts.length, 2);
});

test("a workflow whose run name shows its input: another input's green neither clears a red nor hides it, and Citadel doesn't start it (#1954, 2CA6)", async () => {
  const w = redWorld();
  w.gh.files.set('desktop.yml', 'name: flake-proof\nrun-name: flake-proof ${{ inputs.file }}\non:\n  workflow_dispatch:\n');
  const proof = (id: number, msAgo: number, conclusion: string, file: string) => w.run(id, msAgo, conclusion, { event: 'workflow_dispatch', name: 'flake-proof', display_title: `flake-proof ${file}` });
  w.gh.mainRuns = [proof(9101, 30 * MIN, 'failure', 'test/x.test.ts')];
  await w.red.tick(NOW);
  const a = w.fixer();
  w.gh.mainRuns = [proof(9102, 10 * MIN, 'success', 'test/y.test.ts'), ...w.gh.mainRuns];
  w.gh.dispatched = w.gh.mainRuns;
  await w.red.tick(NOW + 5 * MIN);
  assert.equal(w.marks()['7']?.run, 9101, "y's green says nothing of x");
  assert.equal(w.mainSaid().filter((t) => /is back to green on/.test(t)).length, 0);
  assert.equal(w.problem(w.red)!.fixMinion!.number, a.number, 'and the red still shows');
  // Its fix ships: a dispatch without the input would be refused, so a person starts it.
  w.tips.ship = 'tip-a';
  await w.red.tick(NOW + 10 * MIN);
  assert.deepEqual(w.posts, []);
  assert.equal(w.problem(w.red)!.quiet, undefined);
  assert.match(w.problem(w.red)!.why!, /takes an input/);
  // x's own green clears it and frees the minion.
  w.gh.mainRuns = [proof(9103, -12 * MIN, 'success', 'test/x.test.ts'), ...w.gh.mainRuns];
  w.gh.dispatched = w.gh.mainRuns;
  await w.red.tick(NOW + 15 * MIN);
  assert.deepEqual([w.marks()['7'], w.dismissed], [undefined, [a.id]]);
  // A red of one input under a newer green of another still starts a streak.
  w.gh.mainRuns = [proof(9105, -18 * MIN, 'success', 'test/y.test.ts'), proof(9104, -17 * MIN, 'failure', 'test/z.test.ts'), ...w.gh.mainRuns];
  w.gh.dispatched = w.gh.mainRuns;
  await w.red.tick(NOW + 20 * MIN);
  assert.equal(w.marks()['7']?.run, 9104);
});

test('a run name of its own that shows no input (a sha, an actor) is still one verdict: any green clears the red (#1954, 2CA6)', async () => {
  const w = redWorld();
  w.gh.files.set('desktop.yml', 'run-name: tests ${{ github.sha }}\non:\n  workflow_dispatch:\n    inputs:\n      x:\n');
  w.gh.mainRuns = [w.run(9101, 30 * MIN, 'failure', { event: 'workflow_dispatch', display_title: 'tests abc' })];
  await w.red.tick(NOW);
  w.gh.mainRuns = [w.run(9102, 10 * MIN, 'success', { event: 'workflow_dispatch', display_title: 'tests def' }), ...w.gh.mainRuns];
  await w.red.tick(NOW + 5 * MIN);
  assert.equal(w.marks()['7'], undefined);
});

test("a deleted or disabled workflow's red goes and frees its fix minion; a list that isn't whole drops nothing (#1954, 2CA9)", async () => {
  const w = redWorld();
  w.gh.mainRuns = [w.run(9101, 30 * MIN, 'failure')];
  await w.red.tick(NOW);
  const a = w.fixer();
  w.store.updateTicket(a.id, { state: 'outside', note: 'waiting on the CI re-run' });
  w.gh.gone = true;
  w.gh.workflowCount = 101;
  await w.red.tick(NOW + 5 * MIN);
  assert.equal(w.marks()['7']?.run, 9101, 'a first page of more is not the whole list');
  w.gh.workflowCount = null;
  w.gh.hidden = /actions\/workflows\?per_page=100$/;
  await w.red.tick(NOW + 10 * MIN);
  assert.equal(w.marks()['7']?.run, 9101, "nor is a list GitHub wouldn't give");
  w.gh.hidden = null;
  assert.match(w.red.hold(a.id)!, /run 9101/);
  await w.red.tick(NOW + 15 * MIN);
  assert.deepEqual([w.marks()['7'], w.dismissed, w.red.hold(a.id)], [undefined, [a.id], null]);
  assert.match(w.told.at(-1)![1], /deleted or disabled on GitHub/);
});

test('red, green, red in one read: no "back to green"; the fix minion is freed and the new red starts its own streak at once (#1954, 2CA10)', async () => {
  const w = redWorld();
  w.gh.mainRuns = [w.run(9101, 30 * MIN, 'failure')];
  await w.red.tick(NOW);
  const a = w.fixer();
  w.store.updateTicket(a.id, { state: 'outside', note: 'waiting on the CI re-run' });
  w.gh.mainRuns = [w.run(9103, -3 * MIN, 'failure'), w.run(9102, -2 * MIN, 'success'), ...w.gh.mainRuns];
  await w.red.tick(NOW + 5 * MIN);
  const heard = w.mainSaid();
  assert.equal(heard.length, 2, 'the first red and the new one');
  assert.match(heard[1], /run 9103 failed on/);
  assert.match(heard[1], /It was green in between: .*runs\/9102 .*after run 9101 failed/);
  assert.deepEqual(w.dismissed, [a.id]);
  assert.equal(w.marks()['7'].run, 9103);
});

test("a run that couldn't start is red: it wakes the Taskmaster, shows red on the CI page, and its fix is re-run on the runners older runs used (#1954, 2CA11)", async () => {
  const w = redWorld();
  w.gh.jobs.set(9100, [job({ run_id: 9100, name: 'test', labels: ['self-hosted'] })]);
  w.gh.mainRuns = [w.run(9101, 30 * MIN, 'startup_failure'), w.run(9100, 60 * MIN, 'success')];
  w.gh.jobs.delete(9101);
  await w.red.tick(NOW);
  assert.match(w.mainSaid()[0], /went red: desktop\.yml .* run 9101 failed on .*never started/);
  const shown = w.red.snapshot(() => true).find((s) => s.id === w.peek.id)!;
  assert.equal(shown.view.workflows[0].verdict!.conclusion, 'failure');
  assert.equal(w.problem(w.red)!.quiet, true);
  w.fixer();
  w.tips.ship = 'tip-a';
  await w.red.tick(NOW + 5 * MIN);
  assert.equal(w.posts.length, 1, 'dispatched, not left for a person as hosted');
  // A later one of the streak counts as its red run too.
  w.gh.mainRuns = [w.run(9102, -6 * MIN, 'startup_failure'), ...w.gh.mainRuns];
  await w.red.tick(NOW + 10 * MIN);
  assert.deepEqual((w.marks()['7'] as { runs?: number[] }).runs, [9102]);
});

test('quieting a workflow after it went red clears its open red on the next poll, with no back-to-green message', async () => {
  const w = outsideWorld();
  w.quietDelve();
  const told: string[] = [];
  const health = new CiHealth(w.store, { ...w.outside, tell: (_p: { name: string }, text: string) => (told.push(text), true) });
  w.store.setProjectSettings(w.peek.id, { ci_quiet: '' });
  w.gh.mainRuns = [runOf({ id: 9101, event: 'workflow_dispatch', workflow_id: 7, name: 'Desktop', path: '.github/workflows/desktop.yml', head_sha: '9101abcdef', conclusion: 'failure', created_at: iso(20 * MIN), updated_at: iso(19 * MIN) })];
  await health.tick(NOW);
  assert.ok(said(w, health), 'open red');
  assert.equal(told.length, 1);

  w.store.setProjectSettings(w.peek.id, { ci_quiet: 'desktop.yml' });
  await health.tick(NOW + 5 * MIN);
  assert.equal(said(w, health), null, 'quieted: the red clears');
  assert.equal(told.length, 1, 'and says nothing');
  await health.tick(NOW + 10 * MIN);
  assert.equal(told.length, 1);
});

test('orphanRuns: queued land/** runs over an hour old that no landing holds', () => {
  const old = (f: Partial<Run>) => runOf({ status: 'queued', conclusion: null, head_branch: 'land/ticket/550-x', created_at: iso(ORPHAN_MS + MIN), ...f });
  const orphan = old({ id: 1 });
  const line = { 7: { name: '#551', run: 99 }, 8: { name: 'deploy', run: null } };
  const runs = [
    orphan,
    old({ id: 2, created_at: iso(ORPHAN_MS - MIN) }), // young
    old({ id: 3, head_branch: 'main' }), // not a land branch
    old({ id: 4, status: 'in_progress' }),
    old({ id: 99 }), // a landing's run
    old({ id: 5, head_branch: 'land/ticket/551-y' }), // a landing's ticket, run not read yet
    old({ id: 6, head_branch: 'land/ticket/5510-z' }), // #5510 is not #551
  ];
  assert.deepEqual(
    orphanRuns(runs, line, NOW).map((r) => r.id),
    [1, 6],
  );
  const waiting = { ...line, 9: { name: '#552', run: null, ciSince: NOW - MIN } };
  assert.deepEqual(orphanRuns(runs, waiting, NOW), [], 'a landing in its CI wait with no run read yet may take any run of its commit');
});

test("the poll cancels an orphan land run once and logs it, and leaves a landing's run alone", async () => {
  const w = world();
  const posts: string[] = [];
  const line2 = { project: w.peek.id, problems: [], state: { fellBack: [], lands: { 1: { name: '#551', joined: NOW - HOUR }, 2: { name: '#552', joined: NOW, ciSince: NOW, run: 4003 } } } };
  // A landing takes the second orphan while the first is being cancelled.
  const health = new CiHealth(w.store, { ...w.deps, post: async (path) => (posts.push(path), w.store.setSetting('ci-health:land', line2), { status: 202 }) });
  const old = (id: number, fields: Partial<Run> = {}) => runOf({ id, status: 'queued', conclusion: null, head_branch: 'land/ticket/550-x', created_at: iso(2 * HOUR), ...fields });
  w.gh.runs = [old(4001), old(4002, { head_branch: 'land/ticket/551-y' }), old(4003)];
  const line = { project: w.peek.id, problems: [], state: { fellBack: [], lands: { 1: { name: '#551', joined: NOW - HOUR } } } };
  await health.tick(NOW);
  assert.deepEqual(posts, [], 'no land line kept for this scheme: nothing is cancelled');
  w.store.setSetting('ci-health:land', line);
  await health.tick(NOW + 10 * MIN);
  await health.tick(NOW + 20 * MIN);
  assert.deepEqual(posts, ['repos/caraminden/peek-auras/actions/runs/4001/cancel']);
});

test("a ringing problem wakes its scheme's Taskmaster once, at once, and again only after it clears (#983)", async () => {
  const w = world();
  const told: [string, string, boolean][] = [];
  const deps = { ...w.deps, tell: (p: { name: string }, text: string, wake?: boolean) => (told.push([p.name, text, !!wake]), true) };
  const health = new CiHealth(w.store, deps);
  const t0 = Date.parse('2026-11-11T20:00:00Z');
  await health.tick(t0);
  assert.deepEqual(told, [], 'all well: it says nothing');
  w.refused.set('Peek Auras', ['cara-desktop']);
  await health.tick(t0 + 5 * MIN);
  assert.equal(told.length, 1);
  assert.equal(told[0][0], 'Peek Auras', "the scheme's own Taskmaster");
  assert.equal(told[0][2], true, 'a wake, not held mail, so a cold Taskmaster runs');
  assert.match(told[0][1], /runners are down.*Why: .*Fix: /s, 'what, why and the fix');
  assert.match(told[0][1], /start a fix minion/i);
  // The same outage on the next polls, and after a restart, is not news.
  await health.tick(t0 + 10 * MIN);
  await new CiHealth(w.store, deps).tick(t0 + 15 * MIN);
  assert.equal(told.length, 1, 'once per outage');
  // Fixed, then refusing again: that's a new problem.
  w.refused.clear();
  await health.tick(t0 + HOUR);
  w.refused.set('Peek Auras', ['cara-desktop']);
  await health.tick(t0 + HOUR + 5 * MIN);
  assert.equal(told.length, 2, 'it came back');
});

test('with no Taskmaster to tell, a ringing problem is tried again next poll (#983)', async () => {
  const w = world();
  let has = false;
  const told: string[] = [];
  const health = new CiHealth(w.store, { ...w.deps, tell: (_p, text) => (has && told.push(text), has) });
  const t0 = Date.parse('2026-11-11T20:00:00Z');
  w.refused.set('Peek Auras', ['cara-desktop']);
  await health.tick(t0);
  has = true;
  await health.tick(t0 + 5 * MIN);
  assert.equal(told.length, 1);
});

test("shared problems wake Citadel's Taskmaster once for all schemes, not each scheme (#983)", async () => {
  const w = world({ delve: true });
  const told: [string, string][] = [];
  const citadel = w.store.listProjects().find((p) => p.name === 'Notes')!;
  const health = new CiHealth(w.store, { ...w.deps, home: () => citadel, tell: (p, text) => (told.push([p.name, text]), true) });
  const t0 = Date.parse('2026-11-11T20:00:00Z');
  // Billing: every scheme's jobs fail to start with the same account reason.
  w.gh.runners = [desk('online')];
  const reason = 'The job was not started because recent account payments have failed or your spending limit needs to be increased.';
  for (const [i, id] of [5101, 5102].entries()) {
    w.gh.runs = [runOf({ id, created_at: new Date(t0 - (i + 3) * HOUR).toISOString() }), ...w.gh.runs];
    w.gh.jobs.set(id, [dead(3 * HOUR, { run_id: id })]);
    w.gh.notes.set(id * 10, [{ message: reason, annotation_level: 'failure' }]);
  }
  await health.tick(t0);
  assert.ok(told.length >= 1, 'something woke');
  const billing = told.filter(([, t]) => /spending limit/.test(t));
  assert.ok(
    billing.every(([name]) => name === 'Notes'),
    "Citadel's, not each scheme's",
  );
  assert.equal(billing.length, 1, 'once');
  await health.tick(t0 + 5 * MIN);
  assert.equal(told.filter(([, t]) => /spending limit/.test(t)).length, billing.length, 'not again next poll');
});

test('a red on main wakes at red and once more when it rings, naming the run; nothing overnight is sent until 9 AM (#983)', async () => {
  const w = outsideWorld();
  w.quietDelve();
  const told: [string, boolean][] = [];
  const health = new CiHealth(w.store, { ...w.outside, tell: (_p, text, wake) => (told.push([text, !!wake]), true) });
  w.gh.jobs.set(9101, [job({ run_id: 9101, name: 'windows', conclusion: 'failure', steps: [{ name: 'Test', conclusion: 'failure' }] })]);
  w.gh.mainRuns = [runOf({ id: 9101, event: 'push', workflow_id: 7, path: '.github/workflows/desktop.yml', conclusion: 'failure', created_at: iso(20 * MIN), updated_at: iso(19 * MIN) })];
  const day = Date.parse('2026-11-05T20:00:00Z'); // noon PST
  await health.tick(day);
  assert.equal(told.length, 1, 'the red wakes');
  await health.tick(day + 5 * MIN);
  assert.equal(told.length, 1, 'not again while a fix has its hour');
  await health.tick(day + RED_FIX_MS);
  assert.equal(told.length, 2, 'it rings: the Taskmaster hears again');
  assert.deepEqual(told[1][1], true);
  assert.match(told[1][0], /desktop\.yml failed on main \(run 9101.*no fix minion started.*put run 9101 in its brief/s);
  await health.tick(day + RED_FIX_MS + 5 * MIN);
  assert.equal(told.length, 2, 'once');

  // A runner problem opening at 3 AM PST is held to the first poll after 9.
  const w2 = world();
  const held: string[] = [];
  const h2 = new CiHealth(w2.store, { ...w2.deps, tell: (_p, text) => (held.push(text), true) });
  const night = Date.parse('2026-11-11T11:00:00Z'); // 3 AM PST
  w2.refused.set('Peek Auras', ['cara-desktop']);
  await h2.tick(night);
  assert.deepEqual(held, [], 'overnight: held');
  await h2.tick(night + 6 * HOUR + MIN);
  assert.equal(held.length, 1, 'after 9');
});

test('every open problem links to its fix minion, else to the Taskmaster entry that heard of it (#992)', async () => {
  const w = outsideWorld();
  w.quietDelve();
  // tell hands back the chat entry the wake became; false-ish means nobody heard.
  let entry: number | boolean = 777;
  const health = new CiHealth(w.store, { ...w.outside, tell: () => entry });
  const red = (id: number, msAgo: number) => runOf({ id, event: 'push', workflow_id: 7, path: '.github/workflows/desktop.yml', head_sha: `${id}abcdef`, conclusion: 'failure', created_at: iso(msAgo), updated_at: iso(msAgo - MIN) });
  w.gh.jobs.set(9001, [job({ run_id: 9001, name: 'windows', conclusion: 'failure', steps: [{ name: 'Test', conclusion: 'failure' }] })]);
  w.gh.mainRuns = [red(9001, 20 * MIN)];
  const link = () =>
    health
      .snapshot(() => true)
      .find((s) => s.id === w.peek.id)!
      .problems.find((x) => x.key === 'red:7')?.link;
  await health.tick(NOW);
  assert.deepEqual(link(), { kind: 'taskmaster', href: `#/p/${w.peek.id}?e=777`, label: "the Taskmaster's wake" }, 'no fix yet: the entry its Taskmaster was woken at');

  const fix = w.minion(w.peek.id, 'ticket/1-fix');
  w.store.updateTicket(fix.id, { title: 'Fix the red desktop run' });
  w.store.addEvent(fix.id, 'user_message', { text: 'Fix the red desktop run 9001 on main' });
  await health.tick(NOW + 5 * MIN);
  const n = w.store.getTicket(fix.id)!.number;
  assert.deepEqual(link(), { kind: 'minion', href: `#/p/${w.peek.id}/t/${n}`, label: `#${n} Fix the red desktop run`, closed: false }, 'a fix minion wins over the Taskmaster');

  w.store.updateTicket(fix.id, { status: 'closed' });
  await health.tick(NOW + 10 * MIN);
  assert.deepEqual(link(), { kind: 'minion', href: `#/p/${w.peek.id}/t/${n}`, label: `#${n} Fix the red desktop run`, closed: true }, 'closed, the red still open: linked, and says so');
});

test('with no wake entry recorded, a problem falls back to the Taskmaster chat without an anchor (#992)', async () => {
  const w = world();
  const health = new CiHealth(w.store, { ...w.deps, tell: () => true });
  const t0 = Date.parse('2026-11-11T20:00:00Z');
  w.refused.set('Peek Auras', ['cara-desktop']);
  await health.tick(t0);
  const x = health.snapshot(() => true).find((s) => s.id === w.peek.id)!.problems[0];
  assert.deepEqual(x.link, { kind: 'taskmaster', href: `#/p/${w.peek.id}`, label: 'the Taskmaster' });
});

test('#1005: back-to-back restarts still read at least every poll, and keep a rate-limit pause', async () => {
  const w = world();
  await w.health.tick(NOW);
  const last = w.store.getSetting<number>('ci-health:lastTick');
  assert.equal(last, NOW, 'a finished read is remembered across restarts');
  // Restarts every 3 min: the read still comes by lastRead + one poll, never a full poll after each restart.
  assert.equal(firstTickDelay(last, 0, NOW + 3 * MIN), 2 * MIN);
  assert.equal(firstTickDelay(last, 0, NOW + 4.9 * MIN), START_DELAY_MS, 'a fresh start never reads at once');
  assert.equal(firstTickDelay(last, 0, NOW + 20 * MIN), START_DELAY_MS, 'an overdue read comes after the short delay');
  assert.equal(firstTickDelay(undefined, 0, NOW), START_DELAY_MS, 'a first ever start waits the short delay');
  assert.equal(firstTickDelay(last, NOW + 15 * MIN, NOW + 3 * MIN), 12 * MIN, 'the rate-limit pause holds across a restart');
  w.gh.rateLimited = true;
  await w.health.tick(NOW + 6 * MIN);
  assert.ok((w.store.getSetting<number>('ci-health:pausedUntil') ?? 0) > NOW + 6 * MIN, 'the pause is saved');
});

test('each run and queued job on the CI page names the minion whose change it tests: its branch, its land copy, or its land on main; else what it is (#1019)', async () => {
  const w = world();
  const repo = mkdtempSync(join(root, 'repo-'));
  const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'landed #584');
  git('branch', 'ticket/584-sound-tab');
  const landed = git('rev-parse', 'HEAD');
  w.store.setProjectRepoDir(w.peek.id, repo);
  const sound = w.store.createTicket({ project_id: w.peek.id, title: 'Sound tab', permission_mode: 'default', created_by: 'cara' });
  const drag = w.store.createTicket({ project_id: w.peek.id, title: 'Panel drag', permission_mode: 'default', created_by: 'cara' });
  w.store.updateTicket(sound.id, { branch: 'ticket/584-sound-tab' } as any);
  w.store.updateTicket(drag.id, { branch: 'ticket/587-panel-drag' } as any);
  const n = (id: number) => w.store.getTicket(id)!.number!;
  const onMain = runOf({ id: 6001, status: 'queued', conclusion: null, head_sha: landed, created_at: iso(22 * MIN) });
  const onLand = runOf({ id: 6002, head_branch: 'land/ticket/587-panel-drag', created_at: iso(30 * MIN) });
  const onTicket = runOf({ id: 6003, head_branch: 'ticket/587-panel-drag', event: 'workflow_dispatch', created_at: iso(40 * MIN) });
  const scheduled = runOf({ id: 6004, event: 'schedule', created_at: iso(50 * MIN) });
  const plain = runOf({ id: 6005, event: 'push', created_at: iso(55 * MIN) });
  w.gh.runs = [onMain, onLand, onTicket, scheduled, plain];
  w.gh.mainRuns = [runOf({ id: 6006, head_sha: landed, created_at: iso(HOUR) })];
  w.gh.jobs.set(6001, [job({ run_id: 6001, name: 'screen', status: 'queued', conclusion: null, runner_name: null, steps: [], labels: ['peek-auras-desktop'], created_at: iso(22 * MIN) })]);
  await w.health.tick(NOW);

  const v = w.health.snapshot(() => true)[0].view;
  const who = (id: number) => v.runs.find((r) => r.id === id)!.who;
  assert.deepEqual(who(6001), { href: `#/p/${w.peek.id}/t/${n(sound.id)}`, label: `#${n(sound.id)} Sound tab` }, "a land's push to main: the minion whose branch tops the commit");
  assert.deepEqual(who(6002), { href: `#/p/${w.peek.id}/t/${n(drag.id)}`, label: `#${n(drag.id)} Panel drag` }, "a land's CI copy on land/<branch>");
  assert.equal(who(6003).href, `#/p/${w.peek.id}/t/${n(drag.id)}`, "a run by hand on the minion branch is the minion's");
  assert.deepEqual(who(6004), { label: 'scheduled run' });
  assert.deepEqual(who(6005), { label: 'main itself' }, 'a push to main no land tops');
  assert.deepEqual(
    v.waiting.map((j) => [j.name, j.who.label]),
    [['screen', `#${n(sound.id)} Sound tab`]],
    "the queued job links its run's minion",
  );
  assert.equal(v.workflows[0].verdict!.who.label, `#${n(sound.id)} Sound tab`, 'the verdict on main names the land it tested');
});

test("the CI page's Running now: each running job with its runner, start and minion, and the queue per set of labels with the online runners that serve it (#1019)", async () => {
  const w = world();
  const drag = w.store.createTicket({ project_id: w.peek.id, title: 'Panel drag', permission_mode: 'default', created_by: 'cara' });
  w.store.updateTicket(drag.id, { branch: 'ticket/588-panel-drag' } as any);
  const n = w.store.getTicket(drag.id)!.number!;
  w.gh.runners = [{ ...desk('online'), busy: true }, desk('offline', 'DESKTOP-G248IJ8-2')];
  const mine = runOf({ id: 7001, status: 'in_progress', conclusion: null, head_branch: 'land/ticket/588-panel-drag', created_at: iso(20 * MIN) });
  const queued = runOf({ id: 7002, status: 'queued', conclusion: null, event: 'schedule', created_at: iso(15 * MIN) });
  w.gh.runs = [mine, queued];
  const desktopJob = { labels: ['self-hosted', 'peek-auras-ci'], status: 'queued', conclusion: null, runner_name: null, steps: [] };
  w.gh.jobs.set(7001, [
    job({ run_id: 7001, name: 'e2e', status: 'in_progress', conclusion: null, runner_name: 'DESKTOP-G248IJ8-desktop', labels: ['self-hosted', 'peek-auras-ci'], created_at: iso(20 * MIN), started_at: iso(12 * MIN) }),
    job({ run_id: 7001, name: 'lint', status: 'in_progress', conclusion: null, runner_name: 'GitHub Actions 3', labels: ['ubuntu-latest'], created_at: iso(20 * MIN), started_at: iso(19 * MIN) }),
    job({ run_id: 7001, name: 'screens', ...desktopJob, created_at: iso(20 * MIN) }),
  ]);
  w.gh.jobs.set(7002, [
    job({ run_id: 7002, name: 'drift', ...desktopJob, created_at: iso(15 * MIN) }),
    job({ run_id: 7002, name: 'build', ...desktopJob, labels: ['peek-auras-ci', 'self-hosted'], created_at: iso(15 * MIN) }),
    job({ run_id: 7002, name: 'docs', ...desktopJob, labels: ['ubuntu-latest'], created_at: iso(15 * MIN) }),
  ]);
  await w.health.tick(NOW);

  const v = w.health.snapshot(() => true)[0].view;
  assert.deepEqual(
    v.running.map((j) => [j.name, j.runner, j.since, j.who.label]),
    [
      ['e2e', 'DESKTOP-G248IJ8-desktop', iso(12 * MIN), `#${n} Panel drag`],
      ['lint', 'GitHub Actions 3', iso(19 * MIN), `#${n} Panel drag`],
    ],
    'self-hosted and GitHub-hosted jobs alike, each with when it started, not when it queued',
  );
  assert.deepEqual(
    v.queues,
    [
      { labels: ['peek-auras-ci', 'self-hosted'], jobs: 3, runners: 1 },
      { labels: ['ubuntu-latest'], jobs: 1, runners: 0 },
    ],
    "labels in any order are one queue; the offline runner is not counted; GitHub's own runners are none of the repo's",
  );
});

test("runMinion: a land's run and a ship's own check (#1567) count for the minion whose branch they test", () => {
  const tickets = [{ number: 1567, branch: 'ticket/1567-x', kind: 'ticket' }] as Parameters<typeof runMinion>[2];
  for (const b of ['land/ticket/1567-x', 'check/ticket/1567-x', 'early/ticket/1567-x', 'ticket/1567-x']) assert.equal(runMinion(b, 'abc', tickets, new Map()), 1567, b);
  assert.equal(runMinion('other/ticket/1567-x', 'abc', tickets, new Map()), null);
});

test('a red wakes the own Taskmaster of each person its alert rings, else the Overlord; the ring says so only once a wake went out (#1659)', async () => {
  const w = outsideWorld();
  w.quietDelve();
  const user = (login: string) => w.store.listUsers().find((u) => u.login === login)!;
  // Nov 22: Peek had split, and the wake reached only its Overlord while Cara's own Taskmaster, the chat she opened, never heard.
  w.store.createTicket({ project_id: w.peek.id, kind: 'coordinator', title: 'Taskmaster', permission_mode: 'default', created_by: 1 } as any);
  assert.equal(w.store.isSplit(w.peek.id), false);
  const one = w.store.getOverlord(w.peek.id)!;
  assert.deepEqual(
    taskmastersFor(w.store, w.peek.id, [user('cara').id]).map((t) => t.id),
    [one.id],
    'one Taskmaster hears it',
  );
  w.store.splitScheme(w.peek.id, user('josh').id);
  const caras = w.store.coordinatorFor(w.peek.id, user('cara').id)!;
  assert.notEqual(caras.id, w.store.getOverlord(w.peek.id)!.id);
  assert.deepEqual(
    taskmastersFor(w.store, w.peek.id, [user('cara').id, user('josh').id]).map((t) => t.id),
    [caras.id, w.store.coordinatorFor(w.peek.id, user('josh').id)!.id],
  );
  assert.deepEqual(
    taskmastersFor(w.store, w.peek.id, [user('rachel').id]).map((t) => t.id),
    [w.store.getOverlord(w.peek.id)!.id],
    'no own one: the Overlord, once',
  );
  assert.deepEqual(
    taskmastersFor(w.store, w.peek.id).map((t) => t.id),
    [w.store.getOverlord(w.peek.id)!.id],
  );

  // CI health hands the people its alert rings to the tell.
  const people: (number[] | undefined)[] = [];
  let ok = true;
  const health = new CiHealth(w.store, { ...w.outside, tell: (_p: unknown, _text: string, _wake?: boolean, who?: number[]) => (people.push(who), ok) });
  w.gh.jobs.set(9001, [job({ run_id: 9001, name: 'windows', conclusion: 'failure', steps: [{ name: 'Test', conclusion: 'failure' }] })]);
  w.gh.mainRuns = [runOf({ id: 9001, event: 'push', workflow_id: 7, path: '.github/workflows/desktop.yml', conclusion: 'failure', created_at: iso(20 * MIN), updated_at: iso(19 * MIN) })];
  await health.tick(NOW);
  assert.deepEqual(people.at(-1), [user('cara').id], 'the admins with Mandate');
  const ring = () => w.puts.filter(([, key]) => key === 'ci.open').at(-1)?.[2] ?? '';

  // An hour on it rings with nobody named: 5 AM is inside the overnight hold, so the Taskmaster isn't woken again yet.
  await health.tick(NOW + RED_FIX_MS);
  assert.match(ring(), /no fix has been started/);
  assert.doesNotMatch(ring(), /On it/);
  // 10 AM, but no Taskmaster took the wake: still nobody on it.
  ok = false;
  await health.tick(NOW + 6 * HOUR);
  assert.doesNotMatch(ring(), /On it/);
  // The wake goes out, and the same alert says so.
  ok = true;
  await health.tick(NOW + 6 * HOUR + 5 * MIN);
  assert.match(ring(), /no fix has been started\. Peek Auras' Taskmaster has been woken\. Ask the Taskmaster/);
});

// #1659 (Cara 2026-11-22: "which thing is broken and what is being done"): every kind of alert reads in plain words, with no run number or workflow file in it.
test('every kind of CI alert reads as plain words: the scheme and what is broken, who is on it, what happens next; no run numbers or file names', () => {
  const mark = { run: 44370680700, at: iso(2 * HOUR), told: NOW - 30 * MIN, where: 'windows › Test' };
  const red = runOf({ id: 44370680700, workflow_id: 9, conclusion: 'failure', created_at: iso(2 * HOUR) });
  const all: [string, Problem][] = [
    ['red, waiting', redProblem('desktop.yml', 'main', mark, red, null, NOW)!],
    ['red, no fix', redProblem('desktop.yml', 'main', mark, red, null, NOW + 40 * MIN)!],
    ['red, fix open', redProblem('desktop.yml', 'main', mark, red, { number: 971, closedAt: null }, NOW)!],
    ['red, fix closed', redProblem('desktop.yml', 'main', mark, red, { number: 971, closedAt: NOW - HOUR - MIN }, NOW)!],
    ['hung', hungProblems([job({ status: 'in_progress', conclusion: null, started_at: iso(3 * HOUR), name: 'windows', run_id: 5 })], NOW)[0]],
    ['billing', deadProblem({ labels: 'windows-latest', dead: [dead(30 * MIN)] }, BILLING)],
    ['never started', deadProblem({ labels: 'self-hosted, peek-auras-ci', dead: [dead(30 * MIN)] }, null)],
  ];
  for (const [name, x] of all) {
    const text = humanText('Peek Auras', { ...x, onIt: '#971 is fixing it' });
    if (process.env.SHOW_ALERTS) console.log(`${name}\n  before: ${itemText(x, `CI, Peek Auras: ${x.title.replace(/^CI: /, '')}`)}\n  after:  ${text}`);
    assert.ok(x.plain, `${name} has plain words`);
    assert.match(text, /^Peek Auras: /, name);
    assert.doesNotMatch(text, /\d{8,}|\.yml/, `${name}: no run number or file name`);
    assert.match(text, /#971 is fixing it/, name);
    assert.ok(text.length <= 500, name);
  }
});

test('a problem that opens 2-9 AM Pacific counts its hour from 9, when its Taskmaster hears, before it rings (#1662)', async () => {
  const { held } = await import('../src/ci-problems.ts');
  const four = Date.parse('2026-11-05T12:00:00Z'); // 4 AM PST
  const ten = Date.parse('2026-11-05T18:00:00Z');
  const x = held({ key: 'k', title: 'CI: t', plain: { what: 'w', next: 'n.' } }, four, four);
  assert.deepEqual([x.quiet, x.held, x.since], [true, ten, four]);
  assert.equal(x.plain!.next, "n; if it's still broken at Nov 5, 10:00 PST, people's phones ring");
  assert.equal(held({ key: 'k', title: 'CI: t' }, four, ten - 1).quiet, true, 'still held just before 10');
  assert.equal(held({ key: 'k', title: 'CI: t' }, four, ten).quiet, undefined, 'rings at 10');
  const noon = Date.parse('2026-11-05T20:00:00Z');
  assert.equal(held({ key: 'k', title: 'CI: t' }, noon, noon).held, noon + RED_FIX_MS, 'by day the hour starts at once');
});

// #1974: the poll held the server reading every message of every candidate minion off disk, every few minutes.
test("a poll with an open red reads each candidate's first message once, not every message, and a later poll reads none again (#1974)", async () => {
  const w = outsideWorld();
  w.quietDelve();
  const health = new CiHealth(w.store, { ...w.outside, tell: () => true });
  w.gh.jobs.set(9001, [job({ run_id: 9001, name: 'windows', conclusion: 'failure', steps: [{ name: 'Test', conclusion: 'failure' }] })]);
  w.gh.mainRuns = [runOf({ id: 9001, event: 'push', workflow_id: 7, path: '.github/workflows/desktop.yml', conclusion: 'failure', created_at: iso(20 * MIN), updated_at: iso(19 * MIN) })];
  await health.tick(NOW);
  const minions = Array.from({ length: 12 }, (_, i) => {
    const t = w.minion(w.peek.id, `ticket/${i + 1}-long`);
    w.store.addEvent(t.id, 'user_message', { text: i === 7 ? 'Fix the red desktop run 9001 on main' : 'unrelated work' });
    for (let n = 0; n < 30; n++) w.store.addEvent(t.id, 'user_message', { text: `follow-up ${n}` });
    return t;
  });
  let rows = 0;
  const all = w.store.eventsOfKinds.bind(w.store);
  w.store.eventsOfKinds = (id, kinds, after) => {
    const out = all(id, kinds, after);
    if (kinds.includes('user_message')) rows += out.length;
    return out;
  };
  const first = w.store.firstMessage?.bind(w.store);
  w.store.firstMessage = (id) => {
    rows++;
    return first(id);
  };
  await health.tick(NOW + 5 * MIN);
  assert.ok(rows <= minions.length, `read ${rows} messages for ${minions.length} minions`);
  assert.equal(health.hold(minions[7].id) != null, true, 'the brief that names the run in its first message still holds it');
  assert.equal(health.hold(minions[6].id), null);
  rows = 0;
  await health.tick(NOW + 10 * MIN);
  assert.equal(rows, 0, 'a first message is not read again');
});

test('the chat search for a red reads events by id, not minion by minion, and in steps still finds a mention far back (#1974)', async () => {
  const w = outsideWorld();
  const t = w.minion(w.peek.id, 'ticket/1-fix');
  const other = w.minion(w.peek.id, 'ticket/2-other');
  w.store.addEvent(t.id, 'user_message', { text: 'unrelated' });
  w.store.addEvent(t.id, 'claude', { type: 'assistant', message: { content: [{ type: 'text', text: 'I see run 9001' }] } });
  const sql: string[] = [];
  const prepare = w.store.db.prepare.bind(w.store.db);
  w.store.db.prepare = (q: string) => (sql.push(q), prepare(q));
  assert.deepEqual(w.store.minionsNaming(w.peek.id, ['9001'], 0).ids, [t.id]);
  w.store.db.prepare = prepare;
  const search = sql.find((q) => q.includes('SELECT DISTINCT'))!;
  const plan = prepare(`EXPLAIN QUERY PLAN ${search}`).all(0, 100, w.peek.id, '%9001%') as { detail: string }[];
  assert.match(plan[0].detail, /^SEARCH e USING INTEGER PRIMARY KEY/);

  for (let n = 0; n < CHAT_STEP * 2; n++) w.store.addEvent(other.id, 'note', { text: 'filler' });
  const health = new CiHealth(w.store, { ...w.outside, tell: () => true });
  w.quietDelve();
  w.gh.jobs.set(9001, [job({ run_id: 9001, name: 'windows', conclusion: 'failure', steps: [{ name: 'Test', conclusion: 'failure' }] })]);
  w.gh.mainRuns = [runOf({ id: 9001, event: 'push', workflow_id: 7, path: '.github/workflows/desktop.yml', conclusion: 'failure', created_at: iso(20 * MIN), updated_at: iso(19 * MIN) })];
  const naming = w.store.minionsNaming.bind(w.store);
  const spans: number[] = [];
  w.store.minionsNaming = (pid, needles, after, atMost = Infinity) => {
    spans.push(atMost - after);
    return naming(pid, needles, after, atMost);
  };
  await health.tick(NOW);
  assert.ok(spans.length >= 3 && spans.every((n) => n === CHAT_STEP), `searched in steps: ${spans}`);
  const mark = w.store.getSetting<Record<string, { chat: { ids: number[]; upTo: number } }>>(`ci-health:red:${w.peek.id}`)!['7'];
  assert.deepEqual(mark.chat.ids, [t.id]);
  assert.equal(mark.chat.upTo, (prepare('SELECT max(id) AS id FROM events').get() as { id: number }).id);
});

test("ONE_JOB_RUNNER matches the names the pool and perigee's fallback really give their runners (a rename on either side turns this red)", async () => {
  let named = '';
  const perigee = perigeeRunner({
    pressure: () => 0,
    jit: async (_repo, name) => ((named = name), { id: 1, config: '' }),
    run: () => ({ done: Promise.resolve(), stop() {} }),
    runner: async () => null,
    remove: async () => {},
    wait: async () => {},
    log() {},
  });
  const job = { repo: 'caraminden/peek-auras', id: 77, run: 1, name: 'build', scheme: 5, ship: true, first: false, since: NOW, needs: { os: 'linux' as const, session: false, size: 4 } };
  await (await perigee.start(job, ['self-hosted'])).done;
  assert.equal(named, 'perigee-77');
  for (const n of [named, poolName(3, 'linux', 2, 77), poolName(3, 'windows', 1)]) assert.match(n, ONE_JOB_RUNNER);
  for (const n of ['DESKTOP-G248IJ8-desktop', 'DESKTOP-G248IJ8-linux-2', 'peek-auras-ci']) assert.doesNotMatch(n, ONE_JOB_RUNNER);
});

// #2350: Peek's ships sealed on runners that took the jobs and ran nothing; a person heard nothing for a day.
test('ships sealed on starved runners make one problem: their Taskmaster hears it once a day, and it clears when a job finishes there', async () => {
  const w = world();
  let t = NOW;
  const told: string[] = [];
  const quiet = { send: () => ({ event: { id: 1 } }), holds: () => false, onLane: (_i: number, _w: string, step: () => unknown) => Promise.resolve().then(step), leaveMail: () => {} };
  const outbox = new Outbox(w.store, fake<OutboxRunner>(quiet), { author: 'Citadel', now: () => t });
  registerRunnersBack(w.store, outbox);
  await outbox.boot();
  try {
    w.health = new CiHealth(w.store, { ...w.deps, outbox, tell: (_p, text) => (told.push(text), true) });
    w.gh.runners = [desk('online')];
    w.able.set('Peek Auras', ['cara-desktop']);
    const seal = () => {
      const id = w.store.createTicket({ project_id: w.peek.id, title: 'T', permission_mode: 'default', created_by: 'Cara' }).id;
      w.store.updateTicket(id, { status: 'idle' });
      addRunnerWaiter(w.store, id, 'hand it off again.', outbox, t);
      return id;
    };
    const starved = () => told.filter((x) => /took the jobs but ran no step/.test(x));
    // A job of theirs finishing since the seal meets it: the run's id is new each time, as GitHub's are.
    const finish = () => {
      const run = runOf({ created_at: new Date(t - MIN).toISOString() });
      w.gh.runs = [run];
      w.gh.jobs.set(run.id, [job({ run_id: run.id, completed_at: new Date(t).toISOString(), created_at: new Date(t - MIN).toISOString() })]);
    };
    const a = seal();
    t += 5 * MIN;
    await w.health.tick(t);
    assert.equal(starved().length, 1, 'its Taskmaster is woken as it opens');
    assert.match(starved()[0], new RegExp(`Peek Auras: CI: 1 ship sealed since .* on runners that took the jobs but ran no step \\(#${a}\\)`));
    assert.match(starved()[0], /People's phones ring for this at .* if it's still open/);
    t += 5 * MIN;
    await w.health.tick(t);
    assert.equal(starved().length, 1, 'once while it stays open');
    assert.equal(deliveriesOf(w.store, 'runners_back', { states: ['waiting'] })[0]?.met_at, null, 'a machine able alone meets no seal: it waits for a job to finish');
    finish();
    t += 5 * MIN;
    await w.health.tick(t);
    assert.notEqual(deliveriesOf(w.store, 'runners_back', {})[0]?.met_at, null, 'a job finished there meets it');
    // Starved again the same day: the problem opens quiet, with no second wake.
    seal();
    t += 5 * MIN;
    await w.health.tick(t);
    assert.equal(starved().length, 1, 'one a day');
    finish();
    t += 5 * MIN;
    await w.health.tick(t); // meets the seal; the problem goes the check after, as the seals are counted first
    t += 5 * MIN;
    await w.health.tick(t);
    // The next day it is news again, even when a job finishes there before the check that meets the seal.
    t += 24 * HOUR;
    seal();
    t += MIN;
    finish();
    await w.health.tick(t);
    assert.equal(starved().length, 2, 'the next day it wakes again');
    assert.equal(deliveriesOf(w.store, 'runners_back', { states: ['waiting'] }).filter((r) => r.met_at == null).length, 0, 'and the seal is met');
  } finally {
    outbox.stop();
  }
});

test("a ship's push-to-verdict is handed over with its tier from a shard's log, only for runs not kept yet, and a run whose log didn't come waits (#2578)", async () => {
  const w = world();
  const ghJob = (run_id: number, name: string) => job({ run_id, name, runner_name: 'GitHub Actions 5', labels: ['ubuntu-latest'], created_at: iso(30 * MIN), completed_at: iso(27 * MIN) });
  const land = (id: number, n: number) => runOf({ id, name: 'tests', workflow_id: 9, head_branch: `land/ticket/${n}-x`, head_sha: `${n}`.repeat(10), created_at: iso(30 * MIN), updated_at: iso(27 * MIN) });
  const runs = [land(101, 1), land(102, 2), land(103, 3), land(104, 4), land(105, 5)];
  w.gh.runs = runs;
  const logs = new Map<number, string | null>();
  for (const r of runs) {
    const j = ghJob(r.id, 'shard (0)');
    w.gh.jobs.set(r.id, [ghJob(r.id, 'times'), j]);
    logs.set(j.id, r.id === 101 ? 'x\nrun-tests: tier all (pipeline test files included): tools/land.sh is a pipeline file\n' : r.id === 103 ? null : r.id === 104 ? 'a log with no tier line' : 'run-tests: tier product (the 48 pipeline test files left out): this change touches nothing in tools/pipeline-files.txt\n');
  }
  const read: number[] = [];
  const got = new Map<number, boolean | undefined>();
  const health = new CiHealth(w.store, {
    ...w.deps,
    log: async (_s: string, id: number) => (read.push(id), logs.get(id) ?? null),
    shipKept: () => [105],
    shipTimes: (_p: unknown, times: { runId: number; pipeline?: boolean }[]) => void times.forEach((t) => got.set(t.runId, t.pipeline)),
  });
  await health.tick(NOW);
  // 101 pipeline, 102 product, 103 (log never came) held back for the next poll, 104 no tier line (plain), 105 kept already (no log read).
  assert.deepEqual(Object.fromEntries(got), { 101: true, 102: undefined, 104: undefined, 105: undefined });
  assert.equal(read.length, 4);
  // 103 is still unread past the hold: filed plain. A GitHub run with no shard job (another scheme's workflow) is filed plain at once.
  w.gh.runs = [land(103, 3), land(106, 6)].map((r) => ({ ...r, created_at: iso(3 * HOUR), updated_at: iso(3 * HOUR - 3 * MIN) }));
  w.gh.jobs.set(106, [{ ...ghJob(106, 'build'), created_at: iso(3 * HOUR), completed_at: iso(3 * HOUR - 3 * MIN) }]);
  w.gh.jobs.set(
    103,
    w.gh.jobs.get(103)!.map((j) => ({ ...j, created_at: iso(3 * HOUR), completed_at: iso(3 * HOUR - 3 * MIN) })),
  );
  got.clear();
  await health.tick(NOW + 5 * HOUR);
  assert.deepEqual(Object.fromEntries(got), { 103: undefined, 106: undefined });
});

test('a run GitHub leaves pending past STUCK_MS, its job handed to none of the runners started for it, is cancelled and re-run once (#2582, #3117)', async () => {
  const w = world();
  const posts: string[] = [];
  // Peek's main desktop run 46726867362 on Dec 1: pending 12 min, its only job queued; the run before it was cancelled 11 min ago.
  const stuck = runOf({ id: 46726867362, status: 'pending', conclusion: null, path: '.github/workflows/desktop.yml', created_at: iso(12 * MIN), updated_at: iso(12 * MIN) });
  const before = runOf({ id: 46726852322, status: 'completed', conclusion: 'cancelled', created_at: iso(13 * MIN), updated_at: iso(11 * MIN) });
  w.gh.runs = [stuck, before];
  w.gh.jobs.set(stuck.id, [job({ run_id: stuck.id, name: 'plan', status: 'queued', conclusion: null, runner_name: '', created_at: iso(12 * MIN), labels: ['self-hosted', 'peek-auras-ci'] })]);
  w.gh.files.set('desktop.yml', 'name: desktop\non: [push, workflow_dispatch]\nconcurrency:\n  group: desktop-${{ github.ref }}\n  cancel-in-progress: true\njobs: {}\n');
  const post = async (path: string) => {
    posts.push(path);
    if (path.endsWith('/cancel')) (stuck.status = 'completed'), (stuck.conclusion = 'cancelled');
    if (path.endsWith('/rerun')) (stuck.status = 'queued'), (stuck.conclusion = null);
    return { status: path.endsWith('/cancel') ? 202 : 201 };
  };
  let untaken: number[] = [];
  const health = new CiHealth(w.store, { ...w.deps, post, poolUntaken: (slug) => (slug === 'caraminden/peek-auras' ? untaken : []) });
  await health.tick(NOW - MIN);
  assert.deepEqual(posts, [], 'its job waits for a machine: the runner pool gives it one');
  untaken = [stuck.id];
  await health.tick(NOW);
  assert.deepEqual(posts, ['repos/caraminden/peek-auras/actions/runs/46726867362/cancel', 'repos/caraminden/peek-auras/actions/runs/46726867362/rerun']);
  // Its rerun sits pending again: no second cancel, ever, for this run.
  stuck.status = 'pending';
  await health.tick(NOW + 5 * MIN);
  await health.tick(NOW + 15 * MIN);
  assert.equal(posts.length, 2, 'never twice for one run');
  // Each step is a health event; the stuck re-run is told: an alert for its people, once.
  const logged = w.store.healthEventsSince(['ci-unstick'], 0).map((e) => e.detail);
  assert.deepEqual(
    logged.map((d) => /^Peek Auras: (cancelled|re-ran|run \d+ .*couldn't start it again: its re-run sat pending again)/.test(d)),
    [true, true, true],
  );
  assert.ok(logged.every((d) => d.includes('46726867362')));
  const open = w.store.getSetting<{ problems?: Problem[] }>(`ci-health:${w.peek.id}`)?.problems ?? [];
  assert.deepEqual(
    open.filter((x) => x.key.startsWith('unstick:')).map((x) => x.key),
    ['unstick:46726867362'],
  );
});

test("a rate limit on one scheme's login pauses that login only (#2837)", async () => {
  const w = world({ delve: true });
  const get = w.deps.get;
  let limited = true;
  const health = new CiHealth(w.store, {
    ...w.deps,
    as: (p) => ({ GH_TOKEN: p.name }),
    get: async (path: string, etag: string | null) => (limited && path.startsWith('repos/caraminden/peek-auras') ? { status: 429, etag: null, body: {} } : get(path, etag)),
  });
  await health.tick(NOW);
  assert.ok(
    w.gh.calls.some((p) => p.startsWith('repos/caraminden/delve')),
    'Delve is still read',
  );
  limited = false;
  w.gh.calls.length = 0;
  await health.tick(NOW + 5 * MIN);
  assert.ok(w.gh.calls.some((p) => p.startsWith('repos/caraminden/delve')));
  assert.ok(!w.gh.calls.some((p) => p.startsWith('repos/caraminden/peek-auras')), 'Peek stays paused');
});

test('a dispatched run re-run after it was told wakes its minion again with how the second try went (#2837)', async () => {
  const w = outsideWorld();
  const mine = w.minion(w.peek.id, 'ticket/12-stress');
  const health = new CiHealth(w.store, w.outside);
  await health.tick(NOW - HOUR);
  const first = { id: 5001, head_branch: 'ticket/12-stress', conclusion: 'failure' as const };
  w.gh.dispatched = [dispatched(first)];
  await health.tick(NOW);
  w.gh.dispatched = [dispatched({ ...first, run_attempt: 2, status: 'in_progress', conclusion: null })];
  await health.tick(NOW + 5 * MIN);
  w.gh.dispatched = [dispatched({ ...first, run_attempt: 2, conclusion: 'success' })];
  await health.tick(NOW + 10 * MIN);
  await health.tick(NOW + 15 * MIN);
  assert.deepEqual(
    w.woken.map(([id, , fyi]) => [id, fyi]),
    [
      [mine.id, false],
      [mine.id, true],
    ],
  );
  // A bare id from before attempts were kept is told for the attempt now listed, and only a later one is news.
  w.store.setSetting(`ci-health:scheduled:${w.peek.id}`, [5001]);
  await health.tick(NOW + 20 * MIN);
  assert.equal(w.woken.length, 2);
  w.gh.dispatched = [dispatched({ ...first, run_attempt: 3, conclusion: 'success' })];
  await health.tick(NOW + 25 * MIN);
  assert.equal(w.woken.length, 3);
});

test("a red run someone deleted clears its mark, and the scheme's CI health goes on (#2837)", async () => {
  const w = outsideWorld();
  w.quietDelve();
  const held: [number, string | null][] = [];
  const deps = { ...w.outside, tell: () => true, post: async () => ({ status: 204 }), shipped: async () => 'tip1', held: (id: number, note: string | null) => void held.push([id, note]), dismiss: () => {} };
  const run = runOf({ id: 9201, event: 'schedule', name: 'tests', workflow_id: 7, path: '.github/workflows/desktop.yml', head_sha: 'bad0001fff', conclusion: 'failure', created_at: iso(30 * MIN), updated_at: iso(20 * MIN) });
  w.gh.mainHead = 'bad0001fff';
  w.gh.mainRuns = [run];
  await new CiHealth(w.store, deps).tick(NOW);
  const fix = w.minion(w.peek.id, 'ticket/2-fix');
  w.store.addEvent(fix.id, 'user_message', { text: 'Fix the red tests run 9201 on main' });
  w.gh.mainRuns = [];
  w.gh.mainHead = 'fix0001fff';
  w.gh.hidden = /runs\/9201\b/;
  // A new instance, as after a restart: the run's jobs aren't remembered.
  await new CiHealth(w.store, deps).tick(NOW + 5 * MIN);
  assert.deepEqual(w.store.getSetting(`ci-health:red:${w.peek.id}`), {});
  assert.deepEqual(held, [[fix.id, null]], 'its fix minion no longer waits');
  assert.match(w.woken.at(-1)![1], /9201.*deleted on GitHub/);
});

test("main's run whose job was lost with its machine runs again, reads as queued with its line, and rings nobody (#2909)", async () => {
  const w = world();
  const posts: string[] = [];
  const lost = runOf({ id: 51216736645, status: 'completed', conclusion: 'failure', run_attempt: 1, path: '.github/workflows/desktop.yml', event: 'push', created_at: iso(40 * MIN), run_started_at: iso(40 * MIN), updated_at: iso(MIN) });
  w.gh.runs = [lost];
  const build = job({ run_id: lost.id, name: 'build-windows', conclusion: 'failure', runner_name: 'pool-m2-w1-9', started_at: iso(30 * MIN), completed_at: iso(MIN) });
  w.gh.jobs.set(lost.id, [build]);
  const get: typeof w.deps.get = async (path, ...rest) => {
    if (path.endsWith(`/check-runs/${build.id}/annotations`)) return { status: 200, etag: null, body: [{ message: 'The self-hosted runner lost communication with the server.' }] };
    if (path.endsWith(`/actions/runs/${lost.id}`)) return { status: 200, etag: null, body: lost };
    return w.deps.get!(path, ...rest);
  };
  const deps = { ...w.deps, get, post: async (path: string) => (posts.push(path), { status: 201 }) };
  const health = new CiHealth(w.store, deps);
  await health.tick(NOW);
  assert.deepEqual(posts, [`repos/caraminden/peek-auras/actions/runs/${lost.id}/rerun-failed-jobs`]);
  const saved = w.store.getSetting<{ problems?: Problem[]; view?: { runs: { status: string; lost?: string }[] } }>(`ci-health:${w.peek.id}`);
  assert.deepEqual(saved?.problems ?? [], []);
  const shown = health.snapshot(() => true).find((x) => x.id === w.peek.id)!.view!.runs[0];
  assert.equal(shown.status, 'queued');
  assert.match(shown.lost!, /^build-windows: machine 2 dropped off the network; queued again for a machine with room$/);
  // One that waited more than a day for room before its machine was lost too.
  lost.created_at = iso(25 * HOUR);
  w.store.setSetting(`ci-lost:${w.peek.id}`, []);
  await new CiHealth(w.store, deps).tick(NOW);
  assert.equal(posts.length, 2);
});

test("#2956: a stuck pool job rings with the pool's reason, stays while the pool hasn't looked, and clears when it starts", async () => {
  const w = world();
  let stuck: { repo: string; scheme: number; job: string; run: number; queuedAt: number; why: string; whyAt: number }[] | null = [1, 2].map((run) => ({ repo: 'o/peek', scheme: w.peek.id, job: 'capture', run, queuedAt: NOW - 3 * HOUR, why: 'cara-desktop has no memory for this job (10.8 GB short)', whyAt: NOW }));
  w.deps.poolStuck = (p) => (p.id === w.peek.id ? stuck : []);
  const open = async () => {
    await w.health.tick(NOW);
    return w.health.snapshot(() => true)[0].problems.filter((x) => x.key.startsWith('pool-waiting:'));
  };
  const [x, ...more] = await open();
  assert.equal(more.length, 0, 'one per job name');
  assert.ok(!x.quiet);
  assert.match(x.title, /capture has waited over 2 h/);
  assert.match(x.plain!.what, /\(2 runs\).*10\.8 GB short/);
  assert.match(x.fix!, /GitHub cancels/);
  stuck = null;
  assert.equal((await open()).length, 1);
  stuck = [];
  assert.equal((await open()).length, 0);
});

test('a flake proof waiting for a machine rings nobody, beside an ordinary job that still does (#2961)', async () => {
  const w = world();
  const names = ['proof', 'proof test/boot-check.test.ts', 'proof test/list-reads.test.ts', 'e2e', 'proof of purchase'];
  w.deps.poolStuck = (p) => (p.id === w.peek.id ? names.map((job, run) => ({ repo: 'o/peek', scheme: w.peek.id, job, run, queuedAt: NOW - 20 * HOUR, why: 'no room', whyAt: NOW })) : []);
  await w.health.tick(NOW);
  const keys = w.health
    .snapshot(() => true)[0]
    .problems.map((x) => x.key)
    .filter((k) => k.startsWith('pool-waiting:'));
  assert.deepEqual(keys, [`pool-waiting:${w.peek.id}:e2e`, `pool-waiting:${w.peek.id}:proof of purchase`]);
});
