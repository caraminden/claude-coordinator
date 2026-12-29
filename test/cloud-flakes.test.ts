import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, mock, test } from 'node:test';
import { CLOUD_SOURCE, cloudCostUsd, HELPERS_SWITCH, keepNights, nightSightings, ON_GITHUB, readNight, SWEEP, sweepsKey, type SweepNight } from '../src/cloud-flakes.ts';
import { pickPlace } from '../src/cloud-pick.ts';
import { Store } from '../src/db.ts';
import { OUTSIDE_SWITCH } from '../src/sched-outside.ts';
import { turnKey } from '../src/turn-keys.ts';
import { FlakeFixes } from '../src/flake-fixes.ts';
import { printedResult } from '../src/cloud-turn.mjs';
import { cloudHelperRoutes } from '../src/routes/cloud-helpers.ts';
import { projectRoutes } from '../src/routes/projects.ts';
import { flakeBrief } from '../src/flakes.ts';
import { batchStep, collect, fits, flag, helpersOff, io, judge, onGithub, type Plan, proof, type Ran, readBatches, replyBatches, sessionText, sweep } from '../tools/cloud-flake.ts';

// Flake repeat-runs in cloud sessions (#2187): a night's results as a minion posts them, the cloud sightings they make, which
// the Test health tab shows as cloud-only and the fix-minion count never sees, and the VM script's verdicts.
const root = mkdtempSync(join(tmpdir(), 'cloud-flakes-'));
after(() => rmSync(root, { recursive: true, force: true })); // timing-ok: own temp dir
const store = new Store(join(root, 'coordinator.db'));
const row = (file: string, verdict: string, failed = 0) => ({ file, copies: 10, failed, verdict, seconds: 60, detail: verdict === 'clean' ? '' : 'boom' });

test("a night is checked as it comes in, and costed at about $0.50 for each 20 minutes, never under a session's start", () => {
  const n = readNight({ sha: 'a'.repeat(40), sessions: 1, minutes: 40, files: [row('test/a.test.ts', 'flaky', 3), row('test/b.test.ts', 'clean')] }, 7, 123) as SweepNight;
  assert.equal(n.costUsd, 1);
  assert.equal(cloudCostUsd(20), 0.5);
  assert.equal(cloudCostUsd(2), 0.4, 'a short session still costs its start');
  assert.equal(cloudCostUsd(2, 0), 0.05);
  assert.deepEqual([n.at, n.minion, n.sessions, n.files.length], [123, 7, 1, 2]);
  for (const [bad, why] of [
    [{ sessions: 1, minutes: 1, files: [row('../etc/passwd', 'clean')] }, /repo path/],
    [{ sessions: 1, minutes: 1, files: [row('test/a.test.ts', 'great')] }, /verdict/],
    [{ sessions: 1, minutes: 1, files: [{ ...row('test/a.test.ts', 'flaky'), failed: 11 }] }, /failed no more/],
    [{ sessions: -1, minutes: 1, files: [] }, /sessions/],
    [null, /JSON object/],
  ] as const)
    assert.match(readNight(bad, null, 0) as string, why);
});

test('only a flaky file makes a sighting, of source cloud; a red one failed alone there too', () => {
  const n = readNight({ sessions: 1, minutes: 5, files: [row('test/a.test.ts', 'flaky', 2), row('test/r.test.ts', 'red', 10), row('test/s.test.ts', 'skipped'), row('test/c.test.ts', 'clean')] }, null, 0) as SweepNight;
  const s = nightSightings(n);
  assert.deepEqual(
    s.map((x) => [x.file, x.source]),
    [['test/a.test.ts', CLOUD_SOURCE]],
  );
  assert.match(s[0].detail, /2 of 10 copies.*cloud VM/);
  assert.match(nightSightings({ ...n, files: [{ ...n.files[0], file: ON_GITHUB[0] }] })[0].detail, /2 of 10 copies.*GitHub's runners/);
  const kept = Array.from({ length: SWEEP.keep + 3 }).reduce<SweepNight[]>((all, _, i) => keepNights(all, { ...n, at: i }), []);
  assert.deepEqual([kept.length, kept[0].at], [SWEEP.keep, SWEEP.keep + 2]);
});

test('cloud sightings show on Test health, cloud-only where they are all there is, and never start a fix minion', async () => {
  const project = store.createProject('Other scheme', null);
  const now = Date.now();
  const cloudOnly = 'test/cloudy.test.ts';
  const both = 'test/both.test.ts';
  for (const h of [1, 2, 3, 4]) store.addFlakeEvents(project.id, null, 'abc', now - h * 3_600_000, [{ file: cloudOnly, source: CLOUD_SOURCE, detail: '' }]);
  for (const h of [1, 2, 3]) store.addFlakeEvents(project.id, null, 'abc', now - h * 3_600_000, [{ file: both, source: 'in CI', detail: '' }]);
  store.addFlakeEvents(project.id, null, 'abc', now - 1000, [{ file: both, source: CLOUD_SOURCE, detail: '' }]);
  const counts = Object.fromEntries(store.flakeCounts(project.id, 0).map((f) => [f.file, [f.count, f.cloud]]));
  assert.deepEqual(counts, { [cloudOnly]: [4, 4], [both]: [4, 1] });
  assert.deepEqual(
    store.flakeCounts(project.id, 0, 10, true).map((f) => f.file),
    [both],
    "the sweep's picks leave its own sightings out",
  );
  const started: string[] = [];
  const fx = new FlakeFixes({
    store,
    sharedDir: () => null,
    runs: async () => [],
    jobs: async () => [],
    now: () => now,
    changedAt: async () => null,
    start: async (_p, b) => (started.push(b.title), { id: store.createTicket({ project_id: project.id, title: b.title, permission_mode: 'x', created_by: 'T' }).id }),
  });
  await fx.escalate(project, now);
  assert.deepEqual(started, [`Flaky test: ${both}`], 'four cloud sightings start nothing; three in CI start one');
});

test("a cloud sighting never hides a land's, names no land's minion, and is counted apart in a fix brief", () => {
  const project = store.createProject('Nearby scheme', null);
  const now = Date.now();
  const file = 'test/near.test.ts';
  const land = store.createTicket({ project_id: project.id, title: 'a land', permission_mode: 'x', created_by: 'T' });
  const sweep = store.createTicket({ project_id: project.id, title: 'the sweep', permission_mode: 'x', created_by: 'T' });
  store.addFlakeEvents(project.id, sweep.id, 'abc', now, [{ file, source: CLOUD_SOURCE, detail: '' }]);
  assert.equal(store.hasFlakeNear(project.id, file, now + 60_000, 30 * 60_000), false, "a retro-log land line a minute after the sweep's row is still a sighting");
  assert.equal(store.flakeCounts(project.id, 0)[0].ticketId, sweep.id, 'cloud-only: the sweep is all there is to name');
  store.addFlakeEvents(project.id, land.id, 'abc', now - 3_600_000, [{ file, source: 'in CI', detail: '' }]);
  assert.equal(store.hasFlakeNear(project.id, file, now - 3_600_000 + 60_000, 30 * 60_000), true);
  const [row] = store.flakeCounts(project.id, 0);
  assert.equal(row.ticketId, land.id, "the newest land's minion, though the sweep's row is newer");
  const brief = flakeBrief(file, row.count - row.cloud, [], [], row.cloud).message;
  assert.match(brief, /passed alone 1 time in the last 14 days \(the Test health tab on the CI page counts these\), and the nightly cloud sweep saw it fail 1 time among 10 copies/);
  assert.doesNotMatch(flakeBrief(file, 3, []).message, /cloud sweep saw/);
  assert.doesNotMatch(brief, /cloud-flake\.ts/, 'cloud helpers off: the brief reads as it did before them');
  assert.match(flakeBrief(file, 3, [], [], 0, true).message, /tools\/cloud-flake\.ts proof test\/near\.test\.ts/);
});

test("a proof's failure seen in the cloud stands; only a file the cloud proved nothing about runs again at home", () => {
  const b = (file: string, verdict: SweepNight['files'][number]['verdict']) => ({ ...row(file, verdict), verdict });
  assert.deepEqual(judge(['test/a.test.ts'], 1, [b('test/a.test.ts', 'clean')]), { again: [], clean: true });
  assert.deepEqual(judge(['test/a.test.ts'], 1, [b('test/a.test.ts', 'skipped')]), { again: ['test/a.test.ts'], clean: true });
  assert.deepEqual(judge(['test/a.test.ts'], 2, [b('test/a.test.ts', 'clean')]), { again: ['test/a.test.ts'], clean: true }, 'a batch missing');
  assert.deepEqual(judge(['test/a.test.ts'], 2, [b('test/a.test.ts', 'flaky'), b('test/a.test.ts', 'skipped')]), { again: [], clean: false }, 'one flaky batch beside a skipped one');
  assert.deepEqual(judge(['test/a.test.ts'], 2, [b('test/a.test.ts', 'flaky')]), { again: [], clean: false }, 'a flaky batch and a missing one');
  assert.deepEqual(judge(['test/a.test.ts', 'test/b.test.ts'], 1, [b('test/a.test.ts', 'red'), b('test/b.test.ts', 'stopped')]), { again: ['test/b.test.ts'], clean: false });
  assert.equal(flag(['--copies', '3'], '--copies', 10), 3);
  assert.throws(() => flag(['--copies', '0.5'], '--copies', 10), /positive whole number/);
  assert.throws(() => flag(['--files', '0'], '--files', 10), /positive whole number/);
  assert.equal(flag(['--seconds', '2.5'], '--seconds', null, false), 2.5);
});

async function call(method: string, path: string, ctx: Record<string, unknown>) {
  const route = [...projectRoutes, ...cloudHelperRoutes].find((r) => r.method === method && r.path === path)!;
  let body = '';
  let status = 200;
  const res = {
    destroyed: false,
    writeHead: (s: number) => (status = s),
    end: (b: Buffer | string) => (body += b),
    setHeader() {},
    on() {},
  };
  try {
    await route.handler({ res, app: { store, dataDir: root, ciHealth: null, fastMode: null, runner: { emit: (id: number, kind: string, data: unknown) => store.addEvent(id, kind, data) } }, ...ctx } as never);
  } catch (err) {
    return { status: (err as { status?: number }).status ?? 500, body: { error: (err as Error).message } };
  }
  return { status, body: JSON.parse(body) };
}

test('a minion posts its night; the tab shows it beside the flakes, with its cost', async () => {
  const project = store.createProject('Near scheme', null);
  const t = store.createTicket({ project_id: project.id, title: 'Nightly cloud flake sweep', permission_mode: 'x', created_by: 'T' });
  const night = { sha: 'b'.repeat(40), sessions: 1, minutes: 30, files: [row('test/x.test.ts', 'flaky', 1), row('test/y.test.ts', 'clean')] };
  const { PassThrough } = await import('node:stream');
  const body = (b: unknown) => Object.assign(new PassThrough(), { headers: { 'content-type': 'application/json' } }).end(JSON.stringify(b));
  const tab = { project: { ...store.getProject(project.id)!, repo_dir: null, land_mode: 'land' } };
  // The cloud helpers switch off (the default): nothing posts, nothing picks, no sweep on the tab.
  assert.equal((await call('POST', '/api/tickets/:ticket/cloud-sweep', { req: body(night), ticket: store.getTicket(t.id) })).status, 409);
  assert.equal((await call('GET', '/api/tickets/:ticket/cloud-sweep/picks', { url: new URL('http://x/'), ticket: store.getTicket(t.id) })).status, 409);
  assert.equal((await call('GET', '/api/projects/:project/test-health', tab)).body.sweeps, undefined);
  assert.equal((await call('GET', '/api/tickets/:ticket/cloud-helpers/switch', { ticket: store.getTicket(t.id) })).body.on, false);
  assert.deepEqual((await call('GET', '/api/tickets/:ticket/cloud-helpers/place', { ticket: store.getTicket(t.id) })).body, { on: false, machine: false }, "citadel-cloud's place (#2200): no PCs here");
  store.setSetting(HELPERS_SWITCH, true);
  after(() => store.setSetting(HELPERS_SWITCH, null));
  assert.equal((await call('GET', '/api/tickets/:ticket/cloud-helpers/switch', { ticket: store.getTicket(t.id) })).body.on, true);
  // The scheduler's step pick (Plot 13 S6): its switch off, citadel-cloud picks as before; on, the server picks and books the step as it asks.
  const step = { kind: 'run', files: 0, workflow: false, runnerInput: false, slower: null, what: 'npm test' };
  const ask = () => call('POST', '/api/tickets/:ticket/cloud-helpers/ask', { req: body(step), ticket: store.getTicket(t.id) });
  assert.equal((await ask()).status, 409);
  store.setSetting(OUTSIDE_SWITCH, true);
  after(() => store.setSetting(OUTSIDE_SWITCH, null));
  assert.equal((await call('POST', '/api/tickets/:ticket/cloud-helpers/ask', { req: body({ ...step, files: -1 }), ticket: store.getTicket(t.id) })).status, 400);
  // Both steps asked in one millisecond: each still gets its own row in the books.
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const home = await ask();
  assert.deepEqual([home.status, home.body.place, home.body.why], [200, 'home', "this turn runs on no person's own Claude login, so no cloud session may take it"], 'no turn on a Claude login: never a cloud session');
  const user = store.createUser({ name: 'Stepper', login: 'stepper' });
  store.setSetting(turnKey(t.id), { person: user.id, account: 1 });
  const cloud = await ask();
  mock.timers.reset();
  assert.notEqual(cloud.body.key, home.body.key);
  assert.deepEqual([cloud.body.place, cloud.body.why], ['cloud', pickPlace({ on: true, machine: false, workflow: false, public: false, slower: null }, { kind: 'run', files: [] }).why], "pickPlace's answer");
  const news = (key: string, b: unknown) => call('POST', '/api/tickets/:ticket/cloud-helpers/step', { req: body(b), url: new URL(`http://x/?key=${encodeURIComponent(key)}`), ticket: store.getTicket(t.id) });
  assert.equal((await news(`${t.id + 1}:5`, { state: 'started' })).status, 404, "another minion's step");
  assert.equal((await news(cloud.body.key, { state: 'later' })).status, 400);
  assert.equal((await news(cloud.body.key, { state: 'started' })).status, 200);
  const rows = store.schedJobs({ kind: 'cloud-step' });
  const of = (key: string) => rows.find((r) => r.key === key)!;
  assert.deepEqual([of(home.body.key).place, of(home.body.key).outcome, of(home.body.key).ended_at !== null], ['perigee', 'left', true]);
  assert.deepEqual([of(cloud.body.key).place, of(cloud.body.key).person_id, of(cloud.body.key).started_at !== null, of(cloud.body.key).ended_at], ['cloud', user.id, true, null], 'booked as it asked, open while it runs');
  // #2667: every run's record. One the ask ended as `left` says how it went; one the server never booked gets a row with whose it is.
  const ran = (place: string) => ({ place, from: null, seconds: 60, cost: null, what: 'npm test' });
  assert.equal((await news(home.body.key, { state: 'ended', code: 0, ran: ran('home') })).status, 200);
  assert.equal((await news(`${t.id}:42`, { state: 'ended', code: 2, ran: ran('github') })).status, 200);
  assert.equal((await news(`${t.id}:43`, { state: 'ended', code: 0, ran: { ...ran('home'), seconds: -5 } })).status, 400);
  const after2667 = store.schedJobs({ kind: 'cloud-step' });
  const left = after2667.find((r) => r.key === home.body.key)!;
  assert.deepEqual([left.place, left.outcome, left.ended_at! - left.started_at!], ['perigee', 'done', 60_000]);
  const own = after2667.find((r) => r.key === `${t.id}:42`)!;
  assert.deepEqual([own.place, own.outcome, own.project_id, own.ticket_id, own.asker, own.person_id, own.label], ['github', 'exit 2', t.project_id, t.id, `#${t.number}`, user.id, 'npm test']);
  store.setSetting(turnKey(t.id), null);
  const req = body(night);
  const posted = await call('POST', '/api/tickets/:ticket/cloud-sweep', { req, ticket: store.getTicket(t.id) });
  assert.deepEqual([posted.status, posted.body.sightings, posted.body.costUsd], [200, 1, 0.75]);
  assert.equal((await call('POST', '/api/tickets/:ticket/cloud-sweep', { req: body(night), ticket: store.getTicket(t.id) })).status, 409, 'a retried post counts nothing twice');
  assert.equal((await call('POST', '/api/tickets/:ticket/cloud-sweep', { req: body({ ...night, files: [{ ...row('test/y.test.ts', 'clean'), copies: 1.5 }] }), ticket: store.getTicket(t.id) })).status, 400, 'copies are whole');
  const health = await call('GET', '/api/projects/:project/test-health', tab);
  assert.deepEqual(
    health.body.flakes.map((f: { file: string; cloud: number; count: number }) => [f.file, f.count, f.cloud]),
    [['test/x.test.ts', 1, 1]],
  );
  assert.deepEqual([health.body.sweeps.length, health.body.sweeps[0].costUsd, health.body.sweeps[0].minion], [1, 0.75, t.number]);
  assert.equal(store.getSetting<SweepNight[]>(sweepsKey(project.id))!.length, 1);
  const bad = Object.assign(new (await import('node:stream')).PassThrough(), { headers: { 'content-type': 'application/json' } });
  bad.end(JSON.stringify({ ...night, files: [row('test/x.test.ts', 'nope')] }));
  assert.equal((await call('POST', '/api/tickets/:ticket/cloud-sweep', { req: bad, ticket: store.getTicket(t.id) })).status, 400);
});

test('with the cloud helpers switch off, no cloud run starts: a proof runs at home and the sweep runs nothing', async () => {
  const started: string[] = [];
  const homed: string[] = [];
  const saved = { ...io };
  const env = [process.env.COORDINATOR_API, process.env.COORDINATOR_TICKET];
  let on = false;
  Object.assign(io, {
    noCloud: () => null, // everything else ready for the cloud
    helpersOff: () => helpersOff(async () => ({ on })),
    home: (files: string[], _: number, why: string) => (homed.push(`${files.join()}: ${why}`), true),
    push: (src: string) => started.push(`push ${src}`),
    drop: () => {},
    start: async () => (started.push('session'), { batches: [], started: true, minutes: 1, sha: null, error: null }),
  });
  try {
    Object.assign(process.env, { COORDINATOR_API: 'http://x', COORDINATOR_TICKET: '1' });
    assert.equal(await proof(['test/cloud-flakes.test.ts'], 10, 1, null), 0);
    assert.equal(await sweep(10, 10, true), 0);
    assert.deepEqual(started, [], 'a cloud run started with the switch off');
    assert.match(homed.join('\n'), /^test\/cloud-flakes\.test\.ts: Citadel's cloud helpers are off/);
    on = true;
    await proof(['test/cloud-flakes.test.ts'], 10, 1, null);
    assert.equal(started.length, 2, 'switched on, the same proof reaches the cloud (so the check above can fail)');
    Object.assign(io, { helpersOff: () => helpersOff(async () => Promise.reject(new Error('HTTP 502'))) });
    assert.equal(await sweep(10, 10, true), 1, "a switch it couldn't read is no clean night");
    delete process.env.COORDINATOR_API;
    assert.match((await helpersOff(async () => ({ on: true })))?.why ?? '', /outside a minion's turn/, 'by hand, outside a turn: off');
  } finally {
    Object.assign(io, saved);
    for (const [k, v] of [
      ['COORDINATOR_API', env[0]],
      ['COORDINATOR_TICKET', env[1]],
    ] as const)
      v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});

test("the tool's session text runs only checked test paths, one batch a step, and a batch that won't fit a step stays home", () => {
  assert.throws(() => batchStep('test/a.test.ts; rm -rf /', 10), /not a test file/);
  assert.throws(() => batchStep('test/../../x.test.ts', 10), /not a test file/);
  const text = sessionText({ repo: 'o/r', ref: 'cloud/src-t1-x', branch: 'cloud/t1-y', steps: [batchStep('test/a.test.ts', 10)] }, '26');
  assert.match(text, /1\. `.*git fetch -q --depth=1 origin cloud\/src-t1-x/);
  assert.throws(() => sessionText({ repo: 'o/r; rm -rf /', ref: 'main', branch: 'cloud/t1-y', steps: [] }, '26'), /not a GitHub repo/);
  assert.match(text, /3\. `bash tools\/cloud-flake-vm.sh run test\/a.test.ts 10`\n4\. `bash tools\/cloud-flake-vm.sh finish cloud\/t1-y`/);
  assert.equal(fits(null, 10), true, 'no time given: the VM step limit decides');
  assert.equal(fits(200, 10), true);
  assert.equal(fits(400, 10), false, '10 copies of a 400 s file run ~33 minutes');
  assert.throws(() => readBatches(`${JSON.stringify(row('test/a.test.ts', 'odd'))}\n`), /don't read/);
  assert.equal(readBatches(`${JSON.stringify(row('test/a.test.ts', 'clean'))}\nnot json\n`).length, 1);
});

test("a session's clone with no origin remote still fetches the ref and can push: its first step adds the remote", () => {
  // 2026-12-03: the cloud VM's clone had no remote at all, so the fetch and every push failed and two nights checked nothing.
  const dir = mkdtempSync(join(root, 'bare-'));
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();
  const [origin, work] = [join(dir, 'origin.git'), join(dir, 'work')];
  git(dir, 'init', '-q', '--bare', origin);
  git(dir, 'init', '-q', '-b', 'main', work);
  writeFileSync(join(work, 'a'), '1');
  git(work, 'add', '.');
  git(work, 'commit', '-qm', 'base');
  git(work, 'push', '-q', origin, 'HEAD:refs/heads/main');
  assert.equal(git(work, 'remote'), '', 'the clone as the VM had it: no remote');
  // The VM reaches GitHub by its URL; here that URL is the bare repo.
  git(work, 'config', `url.${origin}.insteadOf`, 'https://github.com/o/r.git');
  const first = /^1\. `(.*)`$/m.exec(sessionText({ repo: 'o/r', ref: 'main', branch: 'cloud/t1-y', steps: [] }, '26'))?.[1];
  assert.ok(first);
  const run = () => spawnSync('bash', ['-c', first], { cwd: work, encoding: 'utf8' });
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/cloud/t1-y');
  assert.equal(git(origin, 'rev-parse', 'cloud/t1-y'), git(work, 'rev-parse', 'HEAD'), 'the push the VM script makes now lands');
  assert.equal(run().status, 0, 'a clone that has its origin keeps it');
  assert.equal(git(work, 'remote'), 'origin');
});

test("a session that can't push still sends its night home: the batches are read from the result it printed", () => {
  // 2026-12-03: the VM's pushes got a 403, and its printed result was the only way home.
  const reply = 'Cloud flake run at 39b637bd6d59ffa96b51fad26ea36282fe2cc9e1:\n- test/a.test.ts: clean, 0 of 10 failed, 14 s\n- test/b.test.ts: flaky, 3 of 10 failed, 335 s\n- test/c.test.ts: stopped, 0 of 10 failed, 1440 s';
  assert.deepEqual(replyBatches(reply), [
    { file: 'test/a.test.ts', copies: 10, failed: 0, verdict: 'clean', seconds: 14, detail: '' },
    { file: 'test/b.test.ts', copies: 10, failed: 3, verdict: 'flaky', seconds: 335, detail: '' },
    { file: 'test/c.test.ts', copies: 10, failed: 0, verdict: 'stopped', seconds: 1440, detail: '' },
  ]);
  assert.equal(replyBatches('Cloud flake run at abc:\n- test/a.test.ts: clean, 0 of 10 failed,14s')?.length, 1, 'a space the screen dropped at a wrap is no loss');
  const wrapped = replyBatches('Cloud flake run at 39b637bd6d59ffa96b51 fad26ea36282fe2cc9e1:\n- test/instant-open -browser.test.ts: cle an, 0 of 1 0 failed, 24 4 s');
  assert.deepEqual([wrapped?.[0].file, wrapped?.[0].copies, wrapped?.[0].seconds], ['test/instant-open-browser.test.ts', 10, 244], 'nor is a wrap inside a path or a number: nothing in a line has a space of its own');
  assert.equal(replyBatches('Cloud flake run at abc:\nNo batch ran.'), null, 'no batch is no result');
  assert.equal(replyBatches('No result from the cloud session after 40 minutes\n- test/a.test.ts: clean, 0 of 10 failed, 14 s'), null, "only the VM script's own reply is read");
  assert.equal(replyBatches('Cloud flake run at abc:\n- test/a.test.ts: odd, 0 of 10 failed, 14 s'), null, 'a verdict it never gives is not a batch');
});

test('the VM script gives each batch its verdict, then commits and pushes its results', () => {
  const dir = mkdtempSync(join(root, 'vm-'));
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  git(dir, 'init', '-q', '--bare', origin);
  git(dir, 'init', '-q', '-b', 'main', work);
  mkdirSync(join(work, 'tools'));
  copyFileSync(join(import.meta.dirname, '..', 'tools', 'cloud-flake-vm.sh'), join(work, 'tools', 'cloud-flake-vm.sh'));
  // A stand-in flake proof: its output, by file name, is what the real one prints in each case.
  writeFileSync(
    join(work, 'tools', 'flake-proof.sh'),
    `case $1 in
  *clean*) echo "flake-proof: $1: $2 clean runs at once under load" ;;
  *flaky*) echo "✖ failing tests:"; echo "boom"; echo "burn-in: $1: failed in 3 of $2 copies at once (copies 1 2 3), in 5 s"; exit 1 ;;
  *race*) echo "burn-in: $1: failed in $2 of $2 copies at once"; echo "burn-in: $1: alone: passed, so it fails only beside its copies: a race"; exit 1 ;;
  *red*) echo "burn-in: $1: failed in $2 of $2 copies at once"; echo "burn-in: $1: alone: failed too, so it is no race"; exit 1 ;;
  *skip*) echo "flake-proof: $1 skipped a test on this runner (the lines with ﹣ above), so it proves nothing"; exit 1 ;;
  *slow*) sleep 30 ;;
  *timedout*) echo "burn-in: $1: $2 of $2 copies at once were stopped at 600 s (copies 1 2), none failed"; exit 1 ;;
esac
`,
  );
  git(work, 'add', '.');
  git(work, 'commit', '-qm', 'base');
  git(work, 'remote', 'add', 'origin', origin);
  const env = { ...process.env, CLOUD_FLAKE_STEP: '1', HOME: dir, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const head = git(work, 'rev-parse', 'HEAD');
  const soon = String(Math.floor(Date.now() / 1000) + 3600);
  for (const f of ['clean', 'flaky', 'race', 'red', 'skip', 'slow', 'timedout']) {
    // A sweep's first two batches push their results so far to its progress branch (#2560).
    const beat = f === 'clean' || f === 'flaky' ? ['cloud/t1-z-beat', soon] : [];
    const r = spawnSync('bash', ['tools/cloud-flake-vm.sh', 'run', `test/${f}.test.ts`, '10', ...beat], { cwd: work, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  const late = spawnSync('bash', ['tools/cloud-flake-vm.sh', 'run', 'test/clean2.test.ts', '10', 'cloud/t1-z-beat', String(Math.floor(Date.now() / 1000) + 10)], { cwd: work, env, encoding: 'utf8' });
  assert.match(late.stdout, /not run, the sweep's deadline is near/, 'no batch starts past the deadline');
  const sofar = readBatches(git(origin, 'show', 'cloud/t1-z-beat:.citadel/out/flake.jsonl'));
  assert.deepEqual(
    sofar.map((b) => [b.file, b.verdict]),
    [
      ['test/clean.test.ts', 'clean'],
      ['test/flaky.test.ts', 'flaky'],
    ],
    'the progress branch holds the batches so far',
  );
  assert.equal(git(origin, 'rev-parse', 'cloud/t1-z-beat^'), head, 'its parent is the tested commit, which the tool reads the sha from');
  assert.match(git(origin, 'log', '-1', '--format=%s', 'cloud/t1-z-beat'), /^cloud-flake-vm: test\/flaky\.test\.ts: flaky \(3 of 10 copies failed\)/);
  assert.equal(git(work, 'rev-parse', 'HEAD'), head, "a progress push leaves HEAD alone, so finish's sha is still the tested one");
  const got = collect('cloud/t1-z-beat', work);
  assert.equal(got?.sha, head, 'the tool reads the sha the batches ran at');
  assert.equal(readBatches(got?.text ?? '').length, 2);
  assert.equal(git(origin, 'branch', '--list', 'cloud/t1-z-beat'), '', 'and deletes the progress branch');
  assert.equal(collect('cloud/t1-z-beat', work), null, 'no progress branch: nothing came back');
  const past = spawnSync('bash', ['tools/cloud-flake-vm.sh', 'finish', 'cloud/t1-late', String(Math.floor(Date.now() / 1000) - 1)], { cwd: work, env, encoding: 'utf8' });
  assert.equal(past.status, 0, past.stderr);
  assert.equal(git(origin, 'branch', '--list', 'cloud/t1-late'), '', 'past the deadline the tool has gone: no result branch left behind');
  assert.equal(replyBatches(JSON.parse(printedResult(past.stdout) ?? '{}').reply ?? '')?.length, 7, 'but its result is printed: with its pushes failing, that is the only way home');
  const r = spawnSync('bash', ['tools/cloud-flake-vm.sh', 'finish', 'cloud/t1-z'], { cwd: work, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const pushed = readBatches(git(origin, 'show', 'cloud/t1-z:.citadel/out/flake.jsonl'));
  assert.deepEqual(
    pushed.map((b) => [b.file, b.verdict, b.failed]),
    [
      ['test/clean.test.ts', 'clean', 0],
      ['test/flaky.test.ts', 'flaky', 3],
      ['test/race.test.ts', 'flaky', 10],
      ['test/red.test.ts', 'red', 10],
      ['test/skip.test.ts', 'skipped', 0],
      ['test/slow.test.ts', 'stopped', 0],
      ['test/timedout.test.ts', 'stopped', 0],
    ],
  );
  assert.match(pushed[1].detail, /failing tests:\nboom/);
  const result = JSON.parse(git(origin, 'show', 'cloud/t1-z:.citadel/result.json'));
  assert.deepEqual(result.files, ['.citadel/out/flake.jsonl']);
  assert.match(result.reply, new RegExp(`Cloud flake run at ${head}:\\n- test/clean.test.ts: clean`));
});

test('a sweep ends by its deadline: the batches back by then are posted as its night, cut short, with the rest named', async () => {
  const saved = { ...io };
  const env = process.env.COORDINATOR_TOKEN;
  const plans: Plan[] = [];
  const posted: unknown[] = [];
  const now = 1_800_000_000_000;
  Object.assign(io, {
    helpersOff: async () => null,
    noCloud: () => null,
    now: () => now,
    picks: async () => ['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts'],
    start: async (p: Plan): Promise<Ran> => (plans.push(p), { batches: readBatches(`${JSON.stringify(row('test/a.test.ts', 'clean'))}\n${JSON.stringify(row('test/b.test.ts', 'flaky', 2))}`), cut: true, started: true, minutes: 25, sha: 'a'.repeat(40), error: null }),
    post: async (night: unknown) => (posted.push(night), { sightings: 1 }),
  });
  try {
    process.env.COORDINATOR_TOKEN = 'x';
    assert.equal(await sweep(10, 10, true), 1, 'a cut-short night is no clean one');
    const [p] = plans;
    assert.equal(p.deadline, now + 25 * 60_000, 'the whole sweep fits under the 30-minute background limit');
    assert.equal(p.beat, `${p.branch}-beat`);
    assert.equal(p.steps[0], `bash tools/cloud-flake-vm.sh run test/a.test.ts 10 ${p.beat} ${Math.floor((now + 25 * 60_000 - 150_000) / 1000)}`, 'the VM starts no batch past the deadline, less a margin');
    assert.equal(posted.length, 1, 'the night is posted, not lost');
    const night = posted[0] as { files: unknown[]; error: string; sha: string; sessions: number };
    assert.equal(night.files.length, 2);
    assert.equal(night.sha, 'a'.repeat(40));
    assert.equal(night.sessions, 1);
    assert.match(night.error, /^cut short at the sweep's 25-minute deadline: 1 of 3 files came back with no result: test\/c\.test\.ts$/);
    Object.assign(io, { start: async (): Promise<Ran> => ({ batches: null, cut: true, started: true, minutes: 25, sha: null, error: 'no batch came back before the deadline' }) });
    const said = mock.method(console, 'log', () => {});
    assert.equal(await sweep(10, 10, true), 1);
    const lines = said.mock.calls.map((c) => String(c.arguments[0]));
    said.mock.restore();
    assert.match((posted[1] as { error: string }).error, /^cut short .*: no batch came back before the deadline$/, 'nothing back: still a night, saying so');
    // 2026-12-02: a night with no batch back was filed as "nothing to report". It is the sweep failing, and its last line says so.
    assert.match(lines.at(-1) ?? '', /^cloud-flake: SWEEP FAILED: none of the 3 files was checked tonight \(cut short .*no batch came back before the deadline\)\. That is the sweep failing, not a quiet night/);
    assert.ok(!lines.some((l) => /0 cloud sighting/.test(l)), 'no line that reads as a quiet night');
    Object.assign(io, { start: async (): Promise<Ran> => ({ batches: [], started: true, minutes: 9, sha: null, error: null }) });
    const empty = mock.method(console, 'log', () => {});
    assert.equal(await sweep(10, 10, true), 1);
    const last = String(empty.mock.calls.at(-1)?.arguments[0]);
    empty.mock.restore();
    assert.match(last, /^cloud-flake: SWEEP FAILED: none of the 3 files was checked tonight/, 'a result that came home with no batch in it is the same failure');
    // The VM stopped starting batches and its result came home whole, just before the deadline: still cut short, by the clock.
    let clock = now;
    Object.assign(io, {
      now: () => clock,
      start: async (): Promise<Ran> => ((clock = now + 23 * 60_000), { batches: readBatches(`${JSON.stringify(row('test/a.test.ts', 'clean'))}\n`), started: true, minutes: 23, sha: null, error: null }),
    });
    await sweep(10, 10, true);
    assert.match((posted.at(-1) as { error: string }).error, /^cut short at the sweep's 25-minute deadline: 2 of 3 files/);
  } finally {
    Object.assign(io, saved);
    env === undefined ? delete process.env.COORDINATOR_TOKEN : (process.env.COORDINATOR_TOKEN = env);
  }
});

test("a file the cloud VM can't run gets its batch on GitHub's runners, and both halves are one night", async () => {
  const saved = { ...io };
  const env = process.env.COORDINATOR_TOKEN;
  const [file] = ON_GITHUB;
  const plans: Plan[] = [];
  const posted: { files: { file: string }[]; error: string | null; sessions: number }[] = [];
  const now = 1_800_000_000_000;
  let github = [row(file, 'clean')];
  Object.assign(io, {
    helpersOff: async () => null,
    noCloud: () => null,
    now: () => now,
    picks: async () => ['test/a.test.ts', file],
    github: async (...a: unknown[]) => (assert.deepEqual(a, [file, 10, now + 25 * 60_000, 'main']), readBatches(github.map((r) => JSON.stringify(r)).join('\n'))),
    start: async (p: Plan): Promise<Ran> => (plans.push(p), { batches: readBatches(JSON.stringify(row('test/a.test.ts', 'clean'))), started: true, minutes: 9, sha: null, error: null }),
    post: async (night: (typeof posted)[0]) => (posted.push(night), { sightings: 0 }),
  });
  try {
    process.env.COORDINATOR_TOKEN = 'x';
    assert.equal(await sweep(10, 10, true), 0);
    assert.equal(plans[0].steps.length, 1, 'the session gets only the other file');
    assert.doesNotMatch(plans[0].steps[0], new RegExp(file));
    assert.deepEqual([posted[0].files.map((f) => f.file), posted[0].error], [['test/a.test.ts', file], null]);
    // GitHub gave nothing back: the night says so, as for any file.
    github = [];
    assert.equal(await sweep(10, 10, true), 1);
    assert.equal(posted[1].error, `1 of 2 files came back with no result: ${file}`);
    // Only such files picked: no session is started, or counted.
    github = [row(file, 'red', 10)];
    Object.assign(io, { picks: async () => [file] });
    assert.equal(await sweep(10, 10, true), 0);
    assert.deepEqual([plans.length, posted[2].sessions, posted[2].files.length], [2, 0, 1]);
    // The session failed beside a GitHub result: still a failed sweep, naming what went unchecked.
    Object.assign(io, { picks: async () => ['test/a.test.ts', file], start: async (): Promise<Ran> => ({ batches: null, started: true, minutes: 1, sha: null, error: 'it would not start' }) });
    const said = mock.method(console, 'log', () => {});
    assert.equal(await sweep(10, 10, true), 1);
    const last = String(said.mock.calls.at(-1)?.arguments[0]);
    said.mock.restore();
    assert.equal(posted[3].error, 'it would not start; 1 of 2 files came back with no result: test/a.test.ts');
    assert.match(last, /^cloud-flake: SWEEP FAILED: none of the files sent to the cloud session \(1\) was checked/);
    // A fix's proof goes the same way, on the branch it pushed.
    const pushed: string[] = [];
    const refs: unknown[] = [];
    Object.assign(io, {
      push: (src: string) => pushed.push(src),
      drop: () => {},
      home: () => assert.fail('it ran at home'),
      start: async () => assert.fail('it started a session'),
      github: async (f: string, _copies: number, _deadline: number, ref: string) => (refs.push(ref), readBatches(JSON.stringify(row(f, 'clean')))),
    });
    assert.equal(await proof([file], 10, 2, null), 0);
    assert.deepEqual(refs, [pushed[0], pushed[0]], 'both batches');
    // Stopped partway, it ends there: nothing starts at home.
    Object.assign(io, { github: async () => (process.emit('SIGTERM'), []) });
    assert.equal(await proof([file], 10, 1, null), 1);
  } finally {
    Object.assign(io, saved);
    env === undefined ? delete process.env.COORDINATOR_TOKEN : (process.env.COORDINATOR_TOKEN = env);
  }
});

/** A stand-in program at `path`. */
const script = (path: string, body: string) => {
  writeFileSync(path, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  return path;
};

test("a batch on GitHub's runners comes back by its own line, is stopped at the deadline, and never runs on perigee", async () => {
  const [file] = ON_GITHUB;
  const dir = mkdtempSync(join(root, 'heavy-'));
  const heavy = (name: string, body: string) => script(join(dir, name), body);
  const later = Date.now() + 3_600_000;
  const asked = join(dir, 'asked');
  const ran = heavy('ran', `printf '%s\\n' "$CITADEL_HEAVY_GITHUB$CITADEL_HEAVY_JUDGE" "$3" > '${asked}'\necho '{"other":1}'\necho '${JSON.stringify(row(file, 'flaky', 3))}'`);
  assert.deepEqual(
    (await onGithub(file, 10, later, 'main', ran)).map((b) => [b.file, b.verdict, b.failed]),
    [[file, 'flaky', 3]],
  );
  assert.match(readFileSync(asked, 'utf8'), new RegExp(`^10\\n.*; git fetch -q --depth=1 origin main && git checkout -q --detach FETCH_HEAD && bash tools/cloud-flake-vm\\.sh run ${file} 10 '' \\d+ && tail -n 1 `));
  // No runner took it, so citadel-heavy runs the command here: it stops at once.
  assert.deepEqual(await onGithub(file, 10, later, 'main', heavy('here', 'unset GITHUB_ACTIONS; "$@"')), []);
  assert.deepEqual(await onGithub(file, 10, Date.now(), 'main', heavy('stuck', 'exec sleep 600')), []);
  // The sweep itself stopped: so is its GitHub job.
  const before = process.listenerCount('SIGTERM');
  const stopped = onGithub(file, 10, later, 'main', heavy('waiting', 'exec sleep 600'));
  process.emit('SIGTERM');
  assert.deepEqual(await stopped, []);
  assert.equal(process.listenerCount('SIGTERM'), before);
  assert.deepEqual(await onGithub(file, 10, later, 'main', join(dir, 'missing')), []);
});

test("citadel-cloud's live line: one note per step, rewritten in place, and only this minion's own", async () => {
  const { PassThrough } = await import('node:stream');
  const body = (b: unknown) => Object.assign(new PassThrough(), { headers: { 'content-type': 'application/json' } }).end(JSON.stringify(b));
  const project = store.createProject('Line scheme', null);
  const t = store.createTicket({ project_id: project.id, title: 'Uses a helper', permission_mode: 'x', created_by: 'T' });
  const other = store.createTicket({ project_id: project.id, title: 'Another', permission_mode: 'x', created_by: 'T' });
  const post = (b: unknown, ticket = t.id) => call('POST', '/api/tickets/:ticket/cloud-helpers/line', { req: body(b), ticket: store.getTicket(ticket) });
  const first = await post({ text: 'citadel-cloud: `npm test` in a cloud session · starting', detail: 'Why here: …' });
  assert.equal(first.status, 200);
  const id = first.body.event;
  assert.equal((await post({ text: 'citadel-cloud: `npm test` in a cloud session · 4 min: tests 40/120', detail: 'out', event: id })).body.event, id);
  const note = store.getEvent(id)!;
  assert.deepEqual([note.kind, JSON.parse(note.data)], ['note', { text: 'citadel-cloud: `npm test` in a cloud session · 4 min: tests 40/120', detail: 'out', helper: true }]);
  const edit = store.listEvents(t.id, id);
  assert.deepEqual(
    edit.map((e) => [e.kind, JSON.parse(e.data)]),
    [['note_edit', { event: id, text: 'citadel-cloud: `npm test` in a cloud session · 4 min: tests 40/120', detail: 'out' }]],
    'the open chats rewrite it',
  );
  assert.equal((await post({ text: 'x', event: id }, other.id)).status, 404, "another minion's line");
  const plain = store.addEvent(t.id, 'note', { text: 'a note of its own' });
  assert.equal((await post({ text: 'x', event: plain.id })).status, 404, 'a note the helper did not write');
  assert.equal((await post({ text: '' })).status, 400);
  assert.equal((await post({ text: 'x'.repeat(401) })).status, 400);
});

// #2972: the VM is root, and Chromium won't start so with its sandbox on, which tools/boot-check.ts leaves on.
test("the VM's setup lets its Chromium start as root", () => {
  const home = mkdtempSync(join(root, 'vm-setup-'));
  const repo = join(import.meta.dirname, '..');
  const action = readFileSync(join(repo, '.github', 'actions', 'ci-tools', 'action.yml'), 'utf8');
  const version = /dir=\$HOME\/\.cache\/ms-playwright\/(chromium_headless_shell-\d+)$/m.exec(action)?.[1];
  assert.ok(version, 'CI names the Chromium build');
  const cache = join(home, 'browsers');
  const chrome = join(cache, version, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
  const stubs = join(home, 'stubs');
  mkdirSync(join(chrome, '..'), { recursive: true });
  mkdirSync(stubs);
  for (const [bin, body] of [
    [chrome, 'echo "args: $*"'],
    [join(stubs, 'id'), 'echo 0'],
    [join(stubs, 'npm'), ':'],
    [join(stubs, 'sqlite3'), ':'],
  ] as const)
    script(bin, body);
  const env = { ...process.env, HOME: home, PATH: `${stubs}:${process.env.PATH}`, PLAYWRIGHT_BROWSERS_PATH: cache, CLOUD_FLAKE_NODEDIR: join(home, 'no-node') };
  const setup = () => spawnSync('bash', ['tools/cloud-flake-vm.sh', 'setup', process.versions.node.split('.')[0] as string], { cwd: repo, env, encoding: 'utf8' });
  // Twice: a second setup must not wrap the wrapper.
  for (const r of [setup(), setup()]) {
    assert.equal(r.status, 0, r.stdout + r.stderr);
    // Its report runs the build CI names, so a version it can't read shows here.
    assert.match(r.stdout, /args: --no-sandbox --version/);
  }
  assert.equal(execFileSync(chrome, ['--headless'], { encoding: 'utf8' }), 'args: --no-sandbox --headless\n');
});
