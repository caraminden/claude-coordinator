// GitHub's runners and cloud sessions as the scheduler's places (Plot 13 S6): the server's step pick against
// citadel-cloud's own, GitHub's count, the cloud places' login rule and a step's books rows.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { BookRow, SchedJob } from '../src/books.ts';
import { type Facts, pickPlace, type StepJob } from '../src/cloud-pick.ts';
import { place } from '../src/scheduler.ts';
import { cloudPlaces, cloudRefusal, GITHUB, GithubTally, githubBusy, githubPlace, type HostedJob, readStepAsk, stepNews, stepPick, stepRow } from '../src/sched-outside.ts';

const bools = [false, true];
const facts: Facts[] = bools.flatMap((on) => bools.flatMap((machine) => bools.flatMap((workflow) => bools.flatMap((pub) => [null, 1, 2.9, 3, 8].map((slower) => ({ on, machine, workflow, public: pub, slower }))))));
const jobs: StepJob[] = [
  { kind: 'run', files: [] },
  { kind: 'run', files: ['out.txt'] },
  { kind: 'brief', files: [] },
  { kind: 'brief', files: ['a.md'] },
];

test("with room on GitHub and the cloud this asker's, the server picks what citadel-cloud's pickPlace picks, for every fact", () => {
  let n = 0;
  for (const f of facts)
    for (const j of jobs) {
      assert.deepEqual(stepPick(f, j, { github: null, cloud: null }), pickPlace(f, j), JSON.stringify([f, j]));
      n++;
    }
  assert.equal(n, 320);
});

test("GitHub with no room: the pick goes on down the order, saying why; a cloud not on the asker's login: home", () => {
  const busy = "a ship's tests wait for a slot on GitHub's runners (12 of 20 jobs in use)";
  const gh: Facts = { on: true, machine: false, workflow: true, public: true, slower: null };
  const run: StepJob = { kind: 'run', files: [] };
  assert.equal(pickPlace(gh, run).place, 'github');
  assert.deepEqual(stepPick(gh, run, { github: busy, cloud: null }), { place: 'cloud', why: `${busy}; no machine has room and GitHub can't take it` });
  assert.equal(stepPick({ ...gh, slower: 4 }, run, { github: busy, cloud: null }).place, 'home', 'WAY slower in the cloud: home');
  const noLogin = cloudRefusal({ person: 3 });
  assert.ok(noLogin);
  assert.deepEqual(stepPick(gh, run, { github: busy, cloud: noLogin }), { place: 'home', why: `${busy}; ${noLogin}` });
  assert.deepEqual(stepPick(gh, { kind: 'brief', files: [] }, { github: null, cloud: noLogin }), { place: 'home', why: noLogin });
  // A machine or perigee pick never reads GitHub's room or the login.
  assert.deepEqual(stepPick({ ...gh, machine: true }, run, { github: busy, cloud: noLogin }), pickPlace({ ...gh, machine: true }, run));
});

test("cloudRefusal: only a turn on a person's own Claude login may use a cloud session", () => {
  assert.equal(cloudRefusal({ person: 3, account: 9 }), null);
  for (const t of [null, {}, { person: 3 }, { person: null, account: 9 }, { account: 9 }]) assert.match(cloudRefusal(t) ?? '', /no person's own Claude login/, JSON.stringify(t));
});

test("githubBusy: a ship's queued job holds overflow back, a full account does too, and a ship's own job never waits", () => {
  assert.equal(githubBusy(undefined), null);
  assert.equal(githubBusy({ running: 19, queued: 3, shipQueued: 0 }), null);
  assert.equal(githubBusy({ running: 4, queued: 2, shipQueued: 2 }), "a ship's tests wait for 2 slots on GitHub's runners (4 of 20 jobs in use)");
  assert.equal(githubBusy({ running: 4, queued: 1, shipQueued: 1 }), "a ship's tests wait for a slot on GitHub's runners (4 of 20 jobs in use)");
  assert.equal(githubBusy({ running: GITHUB.jobs, queued: 0, shipQueued: 0 }), "GitHub's runners are full (20 of 20 jobs in use)");
  assert.equal(githubBusy({ running: GITHUB.jobs, queued: 5, shipQueued: 5 }, true), null);
});

const hosted = (repo: string, id: number, status: HostedJob['status'], ship = false): HostedJob => ({ repo, id, run: 1, name: `job ${id}`, ship, created: 1000, status });

test("GithubTally: each job is booked once as it's seen, started once it runs, ended when its repo's read no longer has it", () => {
  let now = 5000;
  const booked: BookRow[][] = [];
  const t = new GithubTally({ scheme: (r) => (r === 'cara/a' ? 2 : null), open: () => [], book: (rows) => booked.push(rows), now: () => now });
  t.pass([hosted('cara/a', 1, 'queued', true), hosted('cara/a', 2, 'in_progress'), hosted('josh/b', 3, 'in_progress')], new Set(['cara/a', 'josh/b']));
  assert.deepEqual(booked[0], [
    { kind: 'ci', key: 'cara/a#1', project_id: 2, label: 'job 1', asker: 'ship', place: 'github', machine_id: null, asked_at: 1000, wait_why: "waiting for a slot on GitHub's runners" },
    { kind: 'ci', key: 'cara/a#2', project_id: 2, label: 'job 2', asker: null, place: 'github', machine_id: null, asked_at: 1000 },
    { kind: 'ci', key: 'cara/a#2', started_at: 5000 },
    { kind: 'ci', key: 'josh/b#3', project_id: null, label: 'job 3', asker: null, place: 'github', machine_id: null, asked_at: 1000 },
    { kind: 'ci', key: 'josh/b#3', started_at: 5000 },
  ]);
  assert.deepEqual(Object.fromEntries(t.counts()), { cara: { running: 1, queued: 1, shipQueued: 1 }, josh: { running: 1, queued: 0, shipQueued: 0 } });
  assert.match(t.busy('cara/other') ?? '', /a ship's tests wait for a slot/, "the account's count, not the repo's");
  assert.equal(t.busy('cara/a', true), null);
  assert.equal(t.busy('josh/b'), null);
  now = 6000;
  // Job 1 starts, job 2 is gone; josh/b wasn't read this pass, so job 3 stays.
  t.pass([hosted('cara/a', 1, 'in_progress', true)], new Set(['cara/a']));
  assert.deepEqual(booked[1], [
    { kind: 'ci', key: 'cara/a#1', started_at: 6000 },
    { kind: 'ci', key: 'cara/a#2', ended_at: 6000 },
  ]);
  t.pass([hosted('cara/a', 1, 'in_progress', true)], new Set(['cara/a']));
  assert.equal(booked.length, 2, 'nothing new: nothing booked');
  t.pass([hosted('cara/a', 4, 'queued')], new Set(['cara/a', 'josh/b']));
  assert.deepEqual(booked[2].slice(1), [
    { kind: 'ci', key: 'cara/a#1', ended_at: 6000 },
    { kind: 'ci', key: 'josh/b#3', ended_at: 6000 },
  ]);
  now = 7000;
  t.pass([], new Set(['cara/a']));
  assert.deepEqual(booked[3], [{ kind: 'ci', key: 'cara/a#4', ended_at: 7000, outcome: 'left' }], 'gone before it ran: left');
});

test('GithubTally after a restart: the open rows are its jobs, so none is booked twice and the gone ones end', () => {
  const booked: BookRow[][] = [];
  const open = [{ kind: 'ci', key: 'cara/a#1', asker: 'ship', started_at: 10 } as SchedJob, { kind: 'ci', key: 'cara/a#2', asker: null, started_at: null } as SchedJob];
  const t = new GithubTally({ scheme: () => 2, open: () => open, book: (rows) => booked.push(rows), now: () => 50 });
  t.pass([hosted('cara/a', 1, 'in_progress', true)], new Set(['cara/a']));
  assert.deepEqual(booked, [[{ kind: 'ci', key: 'cara/a#2', ended_at: 50, outcome: 'left' }]]);
  // Switched off: what it had open ends, and a second drop books nothing.
  t.drop();
  t.drop();
  assert.deepEqual(booked.slice(1), [[{ kind: 'ci', key: 'cara/a#1', ended_at: 50 }]]);
  assert.equal(t.counts().size, 0);
  const cold = new GithubTally({ scheme: () => 2, open: () => open, book: (rows) => booked.push(rows), now: () => 60 });
  cold.drop();
  assert.equal(booked.at(-1)!.length, 2, 'off from boot: the rows a restart left open end too');
});

test('cloud places: one per person with a Claude login, taking only what the switches allow, and the scheduler lends each only to its owner', () => {
  const people = [
    { id: 1, name: 'Cara', login: true },
    { id: 2, name: 'Josh', login: false },
  ];
  assert.deepEqual(cloudPlaces(people, { helpers: false, sessions: false }), []);
  const steps = cloudPlaces(people, { helpers: true, sessions: false });
  assert.deepEqual(steps, [{ id: 'cloud:1', type: 'cloud', name: "Cara's cloud sessions", owner: 1, threads: null, takes: { 'cloud-step': { schemes: 'all' } } }]);
  assert.deepEqual(Object.keys(cloudPlaces(people, { helpers: false, sessions: true })[0]!.takes), ['turn']);
  const ask = (person: number) => ({ kind: 'cloud-step' as const, key: `s${person}`, scheme: 2, asker: { person }, since: 0 });
  const perigee = { id: 'perigee', type: 'perigee' as const, name: 'perigee', threads: 0, takes: { 'cloud-step': { schemes: 'all' as const } } };
  const [mine, theirs] = place({ now: 0, asks: [ask(1), ask(2)], places: [perigee, ...steps].map((p) => ({ ...p, jobs: [] })) });
  assert.equal(mine?.place, 'cloud:1');
  assert.notEqual(theirs?.place, 'cloud:1', "Josh's step never runs on Cara's login");
  // GitHub's runners come before the cloud in a step's order (spec section 6), with room for every scheme.
  assert.equal(place({ now: 0, asks: [ask(1)], places: [perigee, ...steps, githubPlace()].map((p) => ({ ...p, jobs: [] })) })[0]?.place, 'github');
});

test('readStepAsk: what citadel-cloud says of a step, checked', () => {
  const ok = { kind: 'run', files: 2, workflow: true, runnerInput: false, slower: 1.5, what: 'npm test' };
  assert.deepEqual(readStepAsk(ok), ok);
  assert.deepEqual(readStepAsk({ ...ok, slower: null }), { ...ok, slower: null });
  for (const bad of [null, { ...ok, kind: 'shell' }, { ...ok, files: -1 }, { ...ok, files: 1.5 }, { ...ok, workflow: 'yes' }, { ...ok, slower: Number.NaN }, { ...ok, slower: -1 }, { ...ok, what: '' }, { ...ok, what: 'x'.repeat(201) }]) assert.equal(typeof readStepAsk(bad), 'string', JSON.stringify(bad));
});

test("a step's books rows: a cloud step stays open until its news, any other place ends at once, left", () => {
  const a = { key: '7:100', scheme: 2, ticket: 7, number: 12, person: 1, what: 'npm test', at: 100 };
  const base = { kind: 'cloud-step', key: '7:100', project_id: 2, ticket_id: 7, person_id: 1, asker: '#12', label: 'npm test', machine_id: null, asked_at: 100, size: 1 };
  assert.deepEqual(stepRow(a, 'cloud', null), { ...base, place: 'cloud', wait_why: 'starting a cloud session' });
  assert.deepEqual(stepRow(a, 'home', 'perigee is busy'), { ...base, place: 'perigee', wait_why: 'perigee is busy', ended_at: 100, outcome: 'left' });
  assert.equal(stepRow(a, 'github', null).place, 'github');
  assert.deepEqual(stepNews('7:100', { state: 'started' }, 200), { kind: 'cloud-step', key: '7:100', started_at: 200 });
  assert.deepEqual(stepNews('7:100', { state: 'ended', code: 0 }, 300), { kind: 'cloud-step', key: '7:100', ended_at: 300, outcome: 'done' });
  assert.deepEqual(stepNews('7:100', { state: 'ended', code: 3 }, 300), { kind: 'cloud-step', key: '7:100', ended_at: 300, outcome: 'exit 3' });
  for (const bad of [null, { state: 'gone' }, { state: 'ended' }, { state: 'ended', code: 256 }, { state: 'ended', code: '0' }]) assert.equal(typeof stepNews('k', bad, 0), 'string', JSON.stringify(bad));
});

test("a run's record (#2667) reopens its row and fills where it ran, how long, and its fallback and estimate in the label", () => {
  const ran = { place: 'home', from: 'cloud', seconds: 120, cost: 0.4, what: 'npm test' };
  assert.deepEqual(stepNews('7:100', { state: 'ended', code: 1, ran }, 300_000), {
    kind: 'cloud-step',
    key: '7:100',
    ended_at: 300_000,
    outcome: 'exit 1',
    reopen: true,
    place: 'perigee',
    started_at: 180_000,
    label: 'npm test · fell back from a cloud session · about $0.40 of plan usage',
  });
  const github = stepNews('7:100', { state: 'ended', code: 0, ran: { place: 'github', from: null, seconds: 300, cost: null, what: 'npm test' } }, 400_000);
  assert.ok(typeof github !== 'string');
  assert.deepEqual([github.place, github.outcome, github.label], ['github', 'done', 'npm test']);
  const brief = stepNews('7:100', { state: 'ended', code: 69, ran: { place: null, from: null, seconds: 1, cost: null, what: 'a brief' } }, 1000);
  assert.ok(typeof brief !== 'string');
  assert.deepEqual([brief.place, brief.label], ['other', 'a brief · not run: a Grunt takes it'], 'not where it was booked to run');
  const minionJob = stepNews('7:100', { state: 'ended', code: 75, ran: { place: 'machine', from: null, seconds: 1, cost: null, what: 'cargo test' } }, 1000);
  assert.ok(typeof minionJob !== 'string');
  assert.equal(minionJob.label, 'cargo test · finished as a minion job');
  const label = (more: object) => {
    const r = stepNews('7:100', { state: 'ended', code: 0, ran: { ...ran, cost: null, ...more } }, 1000);
    return typeof r === 'string' ? r : r.label;
  };
  assert.equal(label({ why: "couldn't push your commit" }), "npm test · fell back from a cloud session: couldn't push your commit", 'why it fell back (#3257)');
  assert.equal(label({ from: null, why: 'its cloud runs took 10.0× its runs here' }), 'npm test · not sent to the cloud: its cloud runs took 10.0× its runs here');
  assert.equal(label({ place: null, from: null, why: 'cloud helpers are off' }), 'npm test · not sent to the cloud: cloud helpers are off · not run: a Grunt takes it');
  assert.equal(label({ why: 'x'.repeat(900) })?.length, 'npm test · fell back from a cloud session: '.length + 300, 'cut, never refused');
  assert.equal(label({ why: 5 }), 'ran.why is words or null');
  for (const bad of [{ ...ran, place: 'moon' }, { ...ran, from: 'x' }, { ...ran, seconds: -1 }, { ...ran, seconds: 1.5 }, { ...ran, cost: 'free' }, { ...ran, what: '' }, { ...ran, what: 'x'.repeat(201) }, null]) assert.equal(typeof stepNews('k', { state: 'ended', code: 0, ran: bad }, 0), 'string', JSON.stringify(bad));
});
