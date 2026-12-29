// A CI job lost with its machine runs again on one with room (src/ci-lost.ts, #2909). The fake GitHub answers as the real one
// did for caras-laptop's three jobs on Dec 22, 2026: the job "failure", with the lost-communication annotation, and a re-run
// that lists the jobs it leaves alone again under new ids with their old start times.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FRESH_MS, GROUP_MS, type Lost, type LostDeps, LostJobs, lookupFailed, MOST } from '../src/ci-lost.ts';
import type { Job, Run } from '../src/ci-view.ts';
import type { Project } from '../src/db.ts';
import { until } from './wait.ts';
import { deskPc, MIN, NOW, PEEK, poolWorld } from './pool-fixtures.ts';

const SLUG = 'caraminden/peek-auras';
const P = { id: PEEK, name: 'Peek Auras' } as Project;
const LOST = 'The self-hosted runner lost communication with the server. Verify the machine is running and has a healthy network connection.';
const RED = 'Process completed with exit code 1.';
const LAPTOP = 'pool-m2-w1-77';
const iso = (ms: number) => new Date(ms).toISOString();
const base64 = (s: string) => Buffer.from(s).toString('base64');

function world(yml = 'on: push\njobs: {}\n') {
  let now = NOW;
  let ids = 100;
  const runs: Run[] = [];
  const jobs = new Map<number, Job[]>();
  const said = new Map<number, string>();
  const posts: string[] = [];
  const settings = new Map<string, string>();
  const events: string[] = [];
  /** Job id → its log, and the ids read. */
  const logs = new Map<number, string>();
  const read: number[] = [];
  const g = { refuse: 0, dropAnswer: false, unread: false };
  const add = (run: Partial<Run>, its: Partial<Job & { note: string }>[]): Run => {
    const r: Run = {
      id: ids++,
      name: 'desktop',
      workflow_id: 7,
      path: '.github/workflows/desktop.yml',
      event: 'push',
      head_branch: 'main',
      head_sha: 'abc1234',
      status: 'completed',
      conclusion: 'failure',
      run_attempt: 1,
      created_at: iso(now - 30 * MIN),
      run_started_at: iso(now - 30 * MIN),
      updated_at: iso(now - MIN),
      ...run,
    };
    runs.unshift(r);
    jobs.set(
      r.id,
      its.map(({ note, ...j }) => {
        const job: Job = { id: ids++, run_id: r.id, name: 'build', status: 'completed', conclusion: 'failure', created_at: r.created_at, started_at: iso(now - 25 * MIN), completed_at: iso(now - 5 * MIN), runner_name: LAPTOP, labels: ['self-hosted', 'peek-auras-ci'], ...j };
        if (note) said.set(job.id, note);
        return job;
      }),
    );
    return r;
  };
  /** GitHub's re-run: the picked jobs queue under new ids, the rest are listed again under new ids with their old times. */
  const rerun = (r: Run, pick: (j: Job) => boolean) => {
    Object.assign(r, { status: 'queued', conclusion: null, run_attempt: (r.run_attempt ?? 1) + 1, run_started_at: iso(now), updated_at: iso(now) });
    jobs.set(
      r.id,
      jobs.get(r.id)!.map((j) => (pick(j) ? { ...j, id: ids++, status: 'queued', conclusion: null, runner_name: '', created_at: iso(now), started_at: iso(now), completed_at: null } : { ...j, id: ids++ })),
    );
  };
  /** The machine running a run's queued jobs drops off (or they end some other way). */
  const endAll = (r: Run, conclusion: string, note?: string) => {
    for (const j of jobs.get(r.id)!.filter((x) => x.status !== 'completed')) {
      Object.assign(j, { status: 'completed', conclusion, runner_name: 'pool-m1-w1-88', started_at: iso(now), completed_at: iso(now) });
      if (note) said.set(j.id, note);
    }
    Object.assign(r, { status: 'completed', conclusion: jobs.get(r.id)!.some((j) => j.conclusion === 'failure') ? 'failure' : 'success', updated_at: iso(now) });
  };
  const body = (path: string): unknown => {
    const p = path.replace(`repos/${SLUG}/`, '');
    let m: RegExpExecArray | null;
    if ((m = /^check-runs\/(\d+)\/annotations/.exec(p))) return g.unread ? null : said.has(+m[1]) ? [{ message: said.get(+m[1]) }] : [];
    if ((m = /^actions\/runs\/(\d+)\/jobs/.exec(p))) return { jobs: structuredClone(jobs.get(+m[1]) ?? []) };
    if ((m = /^actions\/runs\/(\d+)$/.exec(p))) return structuredClone(runs.find((r) => r.id === +m![1]) ?? null);
    if ((m = /^actions\/jobs\/(\d+)$/.exec(p))) return [...jobs.values()].flat().find((j) => j.id === +m![1]) ?? null;
    if ((m = /^actions\/workflows\/(\d+)\/runs\?(.*)$/.exec(p))) {
      const q = new URLSearchParams(m[2]);
      return { workflow_runs: runs.filter((r) => r.workflow_id === +m![1] && (!q.get('branch') || r.head_branch === q.get('branch')) && (!q.get('status') || r.status === q.get('status'))) };
    }
    if (p.startsWith('contents/')) return { content: base64(yml) };
    throw new Error(`no answer for ${path}`);
  };
  const deps = {
    store: {
      getSetting: <T>(k: string) => (settings.has(k) ? (JSON.parse(settings.get(k)!) as T) : undefined),
      setSetting: (k: string, v: unknown) => void settings.set(k, JSON.stringify(v)),
      addHealthEvent: (_k: string, _a: number, _d: number | null, detail: string) => void events.push(detail),
      getMachine: (id: number) => ({ name: id === 2 ? 'caras-laptop' : `pc-${id}` }),
    } as LostDeps['store'],
    get: async (path: string) => {
      const b = body(path);
      return { status: b === null ? 404 : 200, etag: null, body: b };
    },
    post: async (path: string) => {
      posts.push(path.replace(`repos/${SLUG}/actions/`, ''));
      if (g.refuse) return { status: g.refuse };
      const [, kind, id] = /(runs|jobs)\/(\d+)\/rerun/.exec(path)!;
      const r = runs.find((x) => (kind === 'runs' ? x.id === +id : jobs.get(x.id)!.some((j) => j.id === +id)))!;
      const name = kind === 'jobs' ? jobs.get(r.id)!.find((j) => j.id === +id)!.name : null;
      rerun(r, (j) => (name ? j.name === name : j.conclusion === 'failure'));
      if (g.dropAnswer) throw new Error('socket hang up');
      return { status: 201 };
    },
    as: () => undefined,
    log: async (_slug: string, id: number) => (read.push(id), logs.get(id) ?? null),
  } satisfies LostDeps;
  const w = {
    ...{ runs, jobs, said, posts, events, logs, read, g, add, rerun, endAll, deps, settings },
    lost: new LostJobs(deps),
    now: () => now,
    pass: async (after = 0) => {
      now += after;
      await w.lost.pass(P, SLUG, structuredClone(runs), structuredClone([...jobs.values()].flat()), now);
    },
    shown: (r: Run) => w.lost.hide(P.id, [r])[0].status,
    rec: () => (JSON.parse(settings.get(`ci-lost:${P.id}`) ?? '[]') as Lost[])[0],
    moving: (r: Run, job?: number) => w.lost.moving(P, SLUG, r.id, job, now),
  };
  return w;
}
const again = (r: Run) => `runs/${r.id}/rerun-failed-jobs`;

test('a job lost with its machine runs again, once, and lands on a machine with room', async () => {
  const w = world();
  const r = w.add({}, [{ name: 'build-windows', note: LOST }]);
  assert.equal(await w.moving(r), true, 'held from the first look, before the poll');
  await w.pass();
  assert.deepEqual(w.posts, [again(r)]);
  assert.match(w.events[0], /^Peek Auras: build-windows of run \d+ \(desktop on main\), lost with caras-laptop: runs again \(attempt 2\)/);
  assert.match(w.lost.said(P.id, r)!.lost, /^build-windows: caras-laptop dropped off the network; queued again/);

  // The pool places the job GitHub queued: the laptop is gone, and the desktop has room.
  const laptop = deskPc({ id: 2, os: ['windows'], schemes: [PEEK], off: 'no sample from it' });
  const pw = poolWorld({ more: [laptop] });
  const queued = w.jobs.get(r.id)!.map((j) => pw.j(pw.peek, j.id, { run: r.id, name: j.name, labels: j.labels, created: w.now() }));
  await pw.pool.pass(pw.sight(queued));
  assert.deepEqual(
    pw.starts.map((s) => [s.machine, s.job]),
    [[1, queued[0].id]],
  );
  // The laptop comes back while it runs there: nothing starts on it, and nothing is asked of GitHub again.
  laptop.off = null;
  Object.assign(r, { status: 'in_progress' });
  await pw.pool.pass(pw.sight(queued));
  await w.pass(5 * MIN);
  w.endAll(r, 'success');
  await w.pass(5 * MIN);
  assert.equal(pw.starts.length, 1);
  assert.equal(w.posts.length, 1);
  assert.equal(w.lost.said(P.id, r)!.lost, 'build-windows: caras-laptop dropped off the network, so it was run again');
});

test('with no room anywhere the job waits in line, and starts once there is some', async () => {
  const w = world();
  const r = w.add({}, [{ name: 'build-windows', note: LOST }]);
  await w.pass();
  const pw = poolWorld({ limit: 4, more: [deskPc({ id: 2, os: ['windows'], schemes: [PEEK], off: 'no sample from it' })] });
  const busy = pw.j(pw.peek, 9001);
  await pw.pool.pass(pw.sight([busy]));
  assert.equal(pw.starts.length, 1, 'the desktop is full');
  pw.answers[0]({ ok: true, output: '' });
  const running = { ...busy, status: 'in_progress', runner: pw.names[0] } as const;
  const moved = pw.j(pw.peek, w.jobs.get(r.id)![0].id, { run: r.id, name: 'build-windows', created: w.now() });
  await pw.pool.pass(pw.sight([running, moved]));
  assert.equal(pw.starts.length, 1, 'no room: it waits, it is not started starved');
  assert.match(pw.pool.view().line[0].why!, /^room on cara-desktop/);
  pw.tick(MIN);
  await pw.pool.pass(pw.sight([moved]));
  assert.deepEqual([pw.starts[1]?.job, pw.starts[1]?.machine], [moved.id, 1]);
});

test('a job red on its own tests, one a person cancelled, a ship and a machine proof stay as they ended', async () => {
  for (const [run, jobs] of [
    [{}, [{ note: RED }]],
    [{ conclusion: 'cancelled' }, [{ note: LOST }]],
    [{}, [{ note: LOST }, { name: 'test', conclusion: 'cancelled', note: 'The run was canceled by @someone.' }]],
    [{ head_branch: 'land/ticket/5-x' }, [{ note: LOST }]],
    [{ head_branch: 'early/ticket/5-x' }, [{ note: LOST }]],
    [{ display_title: 'heavy shipa-1-b' }, [{ note: LOST }]],
    [{ path: '.github/workflows/machine-proof.yml' }, [{ note: LOST }]],
    [{ updated_at: iso(NOW - FRESH_MS - MIN) }, [{ note: LOST }]],
  ] as const) {
    const w = world();
    const r = w.add(run, [...jobs]);
    await w.pass();
    await w.pass(5 * MIN);
    assert.equal(await w.moving(r, w.jobs.get(r.id)![0].id), false);
    assert.deepEqual([w.posts, w.shown(r)], [[], 'completed'], JSON.stringify([run, jobs]));
  }
});

test("beside a job red on its own tests only the lost one runs again, and another's red is told at once", async () => {
  const w = world();
  const r = w.add({}, [
    { name: 'build (windows, 1)', note: LOST },
    { name: 'test', note: RED, runner_name: 'pool-m1-w1-5' },
    { name: 'build (windows, 2)', note: LOST },
  ]);
  const [a, red] = w.jobs.get(r.id)!;
  assert.equal(await w.moving(r, a.id), true);
  assert.equal(await w.moving(r, red.id), false);
  await w.pass();
  assert.deepEqual(w.posts, [`jobs/${a.id}/rerun`]);
  assert.match(w.lost.said(P.id, r)!.lost, /^build \(windows, 1\): caras-laptop dropped off the network; queued again for a machine with room; build \(windows, 2\) after it$/);
  // GitHub re-runs one job at a time: the second goes once the first ended, by the id it has then.
  await w.pass(5 * MIN);
  assert.equal(w.posts.length, 1);
  w.endAll(r, 'success');
  const second = w.jobs.get(r.id)![2];
  w.g.refuse = 502;
  await w.pass(5 * MIN);
  w.g.refuse = 0;
  await w.pass(5 * MIN);
  assert.deepEqual(w.posts.slice(1), [`jobs/${second.id}/rerun`, `jobs/${second.id}/rerun`], 'a failed ask is asked again');
  w.endAll(r, 'success');
  await w.pass(5 * MIN);
  assert.equal(w.posts.length, 3);
  assert.equal(w.shown(r), 'completed', "the other job's red shows");
  assert.equal(await w.moving(r), false);
});

test('a job that loses its machine each time is moved MOST times, then stays failed and says so', async () => {
  const w = world();
  const r = w.add({}, [{ note: LOST }]);
  for (let n = 1; n <= MOST + 2; n++) {
    await w.pass(5 * MIN);
    assert.equal(w.posts.length, Math.min(n, MOST));
    if (r.status !== 'completed') w.endAll(r, 'failure', LOST);
  }
  assert.equal(w.shown(r), 'completed');
  assert.match(w.lost.said(P.id, r)!.lost, /Not run again: it lost its machine 3 times/);
  assert.equal(await w.moving(r), false);
  // Its record goes after two days, and its PR is still open: the job isn't lost anew.
  await w.pass(3 * 24 * 60 * MIN);
  assert.equal(await w.moving(r), false);
  await w.pass(5 * MIN);
  assert.equal(w.posts.length, MOST);
});

test('a lost job waits for the rest of its run, and its red is held meanwhile', async () => {
  const w = world();
  const r = w.add({ status: 'in_progress', conclusion: null }, [{ note: LOST }, { name: 'slow', status: 'in_progress', conclusion: null }]);
  await w.pass();
  assert.deepEqual(w.posts, [], 'GitHub refuses a re-run while the run is going');
  assert.equal(await w.moving(r, w.jobs.get(r.id)![0].id), true);
  w.endAll(r, 'success');
  await w.pass(5 * MIN);
  assert.deepEqual(w.posts, [again(r)]);
});

test('a newer run on its branch takes its place, and a busy concurrency group is waited for', async () => {
  const w = world();
  const r = w.add({}, [{ note: LOST }]);
  w.add({ conclusion: 'success' }, []);
  await w.pass();
  // A nightly or hand-started run of the same workflow replaces nothing.
  const u = world();
  const push = u.add({}, [{ note: LOST }]);
  u.add({ conclusion: 'success', event: 'schedule' }, []);
  await u.pass();
  assert.deepEqual(u.posts, [again(push)]);
  assert.deepEqual([w.posts, w.shown(r)], [[], 'completed']);
  // Nor does one that tested nothing.
  for (const conclusion of ['skipped', 'cancelled']) {
    const s = world();
    const lost = s.add({}, [{ note: LOST }]);
    s.add({ conclusion }, []);
    await s.pass();
    assert.deepEqual(s.posts, [again(lost)], conclusion);
  }

  const v = world('on: push\nconcurrency:\n  group: desktop\njobs: {}\n');
  const other = v.add({ head_branch: 'feature', status: 'in_progress', conclusion: null }, []);
  const mine = v.add({}, [{ note: LOST }]);
  await v.pass();
  assert.deepEqual([v.posts, v.shown(mine)], [[], 'queued']);
  other.status = 'completed';
  await v.pass(5 * MIN);
  assert.deepEqual(v.posts, [again(mine)]);

  const z = world('on: push\nconcurrency: desktop\njobs: {}\n');
  z.add({ head_branch: 'feature', status: 'in_progress', conclusion: null }, []);
  const never = z.add({}, [{ note: LOST }]);
  await z.pass();
  await z.pass(GROUP_MS - 5 * MIN);
  assert.equal(z.shown(never), 'queued', 'the run ahead may be waiting for room itself');
  await z.pass(10 * MIN);
  assert.deepEqual([z.posts, z.shown(never)], [[], 'completed'], 'not held red-less for ever');
});

test('a restart or a lost answer around the ask never runs the job twice', async () => {
  // GitHub took it and the answer was lost.
  const w = world();
  w.add({}, [{ note: LOST }]);
  w.g.dropAnswer = true;
  await w.pass();
  assert.equal(w.rec().step, 'moved');
  // The server stopped after the save: before GitHub heard (asked now), or after (seen as done).
  for (const heard of [false, true]) {
    const v = world();
    const r = v.add({}, [{ note: LOST }]);
    await v.pass();
    if (!heard) {
      Object.assign(r, { status: 'completed', conclusion: 'failure', run_attempt: 1, run_started_at: r.created_at });
      Object.assign(v.jobs.get(r.id)![0], { status: 'completed', conclusion: 'failure', runner_name: LAPTOP });
      v.said.set(v.jobs.get(r.id)![0].id, LOST);
    }
    v.settings.set(`ci-lost:${P.id}`, JSON.stringify([{ ...v.rec(), step: 'asking' }]));
    v.lost = new LostJobs(v.deps);
    await v.pass(5 * MIN);
    assert.deepEqual([v.posts.length, v.rec().step], [heard ? 1 : 2, 'moved']);
  }
});

test('a move a restart cut off still counts when the job is lost again before the next look', async () => {
  const w = world();
  const r = w.add({}, [{ note: LOST }]);
  await w.pass();
  w.settings.set(`ci-lost:${P.id}`, JSON.stringify([{ ...w.rec(), step: 'asking', moves: {} }]));
  w.lost = new LostJobs(w.deps);
  w.endAll(r, 'failure', LOST);
  await w.pass(5 * MIN);
  assert.deepEqual([w.posts.length, w.rec().moves], [2, { build: 2 }]);
  w.endAll(r, 'failure', LOST);
  await w.pass(5 * MIN);
  assert.equal(w.posts.length, MOST);
});

test("someone else's re-run is left to them, GitHub down is asked again, and a refusal shows the red", async () => {
  const w = world();
  const r = w.add({ status: 'in_progress', conclusion: null }, [{ note: LOST }]);
  await w.pass();
  w.rerun(r, () => true);
  await w.pass(5 * MIN);
  assert.deepEqual([w.posts, w.rec().step], [[], 'left']);

  const v = world();
  const q = v.add({}, [{ note: LOST }]);
  for (const status of [502, 429]) {
    v.g.refuse = status;
    await v.pass();
    assert.deepEqual([v.rec().step, v.rec().moves], ['waiting', {}]);
  }
  v.g.refuse = 403;
  await v.pass(5 * MIN);
  assert.deepEqual([v.posts.length, v.shown(q)], [3, 'completed']);
  assert.match(v.lost.said(P.id, q)!.lost, /GitHub refused the re-run \(HTTP 403\)/);
});

test('annotations GitHub would not show are read again later, and a restart before the last ask still asks', async () => {
  const w = world();
  const r = w.add({}, [{ note: LOST }]);
  w.g.unread = true;
  await w.pass();
  w.g.unread = false;
  await w.pass(5 * MIN);
  assert.deepEqual(w.posts, [again(r)]);
  w.endAll(r, 'failure', LOST);
  // Stopped between the save and the ask, on the last move it gets.
  const post = w.deps.post;
  w.deps.post = () => new Promise(() => {});
  void w.pass(5 * MIN);
  await until('the ask is saved', () => w.rec().step === 'asking');
  w.deps.post = post;
  w.lost = new LostJobs(w.deps);
  await w.pass(5 * MIN);
  assert.equal(w.posts.length, MOST);
});

// #2997: the endings of real pool jobs, Dec 22 to 26, 2026 (addresses changed). The step ran 08:00:10 to 08:00:20.
const STEP = { conclusion: 'failure', started_at: '2026-12-26T08:00:10Z', completed_at: '2026-12-26T08:00:20Z' };
const logOf = (...lines: [number, string][]) => lines.map(([s, l]) => `2026-12-26T08:00:${String(s).padStart(2, '0')}.1234567Z ${l}`).join('\n');
const CURL = 'curl: (6) Could not resolve host: api.example.com';
const EXIT = '##[error]Process completed with exit code 1.';
const NO_LOOKUP = {
  'curl, then the script giving up': logOf([12, CURL], [14, CURL], [20, "##[error]ci-download: GitHub didn't hand out a run token"], [20, EXIT], [21, '##[group]Run upload'], [22, 'nothing to upload']),
  'curl alone': logOf([12, CURL], [20, '##[error]Process completed with exit code 6.']),
  'the checkout': logOf([19, "##[error]fatal: unable to access 'https://github.com/o/r/': Could not resolve host: github.com"], [20, '##[error]fatal: could not fetch 05d0678b from promisor remote'], [20, "##[error]The process 'C:\\Program Files\\Git\\bin\\git.exe' failed with exit code 128"]),
  'an action of Node': logOf([20, '##[error]getaddrinfo ENOTFOUND api.example.com']),
  // What Node 26 and npm print under it, whole.
  "a Node script's crash": logOf(
    ...[
      '[TypeError: fetch failed] {',
      '  [cause]: Error: getaddrinfo ENOTFOUND api.example.com',
      '      at GetAddrInfoReqWrap.onlookupall [as oncomplete] (node:dns:122:26) {',
      '    errno: -3008,',
      "    code: 'ENOTFOUND',",
      "    syscall: 'getaddrinfo',",
      "    hostname: 'api.example.com'",
      '  }',
      '}',
      '',
      'Node.js v26.13.1',
      EXIT,
    ].map((l): [number, string] => [20, l]),
  ),
  "a Node request's crash": logOf(
    ...[
      'Error: getaddrinfo ENOTFOUND api.example.com',
      '    at GetAddrInfoReqWrap.onlookupall [as oncomplete] (node:dns:122:26)',
      "Emitted 'error' event on ClientRequest instance at:",
      ...Array(6).fill('    at TLSSocket.emit (node:events:514:20)'),
      '  errno: -3008,',
      "  hostname: 'api.example.com'",
      '}',
      '',
      'Node.js v26.13.1',
      EXIT,
    ].map((l): [number, string] => [20, l]),
  ),
  npm: logOf(
    ...[
      'npm error network request to https://registry.example.com/left-pad failed, reason: getaddrinfo ENOTFOUND registry.example.com',
      'npm error network This is a problem related to network connectivity.',
      'npm error network In most cases you are behind a proxy or have bad network settings.',
      'npm error network',
      "npm error network If you are behind a proxy, please make sure that the 'proxy' config is set properly.  See: 'npm help config'",
      'npm error A complete log of this run can be found in: /tmp/debug-0.log',
      EXIT,
    ].map((l): [number, string] => [20, l]),
  ),
  // Captured on a Windows PC, Dec 29, 2026.
  "Windows PowerShell's error block": logOf(
    ...[
      "Invoke-WebRequest : The remote name could not be resolved: 'nope.invalid'",
      'At C:\\a\\_temp\\1.ps1:2 char:1',
      '+ Invoke-WebRequest https://nope.invalid -UseBasicParsing',
      '+ ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~',
      '    + CategoryInfo          : InvalidOperation: (System.Net.HttpWebRequest:HttpWebRequest) [Invoke-WebRequest], WebExc ',
      '   eption',
      '    + FullyQualifiedErrorId : WebCmdletWebResponseException,Microsoft.PowerShell.Commands.InvokeWebRequestCommand',
      ' ',
      EXIT,
    ].map((l): [number, string] => [20, l]),
  ),
  apt: logOf([20, "E: Failed to fetch http://archive.invalid/InRelease  Could not resolve 'archive.invalid'"], [20, 'E: Some index files failed to download.'], [20, '##[error]Process completed with exit code 100.']),
  'apt, a passing failure': logOf([20, "  Temporary failure resolving 'archive.invalid'"], [20, '##[error]Process completed with exit code 100.']),
  '.NET': logOf([20, "The remote name could not be resolved: 'api.example.com'"], [20, EXIT]),
};
const OTHER_RED = {
  'a lookup that worked on the next try, then its own red': logOf([11, "##[error]fatal: unable to access 'https://github.com/o/r/': Could not resolve host: github.com"], [12, 'Waiting 11 seconds before trying again'], [15, 'a'], [16, 'b'], [17, 'c'], [18, 'd'], [19, 'e'], [20, EXIT]),
  "a lookup it got past, then a test's own stack": logOf([12, 'Error: getaddrinfo ENOTFOUND api.example.com'], ...['trying again', 'not ok 1', 'a', 'b', 'c', '    at x (y.ts:1:1)'].map((l): [number, string] => [19, l]), [20, EXIT]),
  'a lookup in an earlier step': logOf([5, CURL], [20, 'assertion failed'], [20, EXIT]),
  'a lookup in a step after the red one': logOf([20, 'assertion failed'], [20, EXIT], [25, CURL], [25, EXIT]),
  "the words in the step's own script": logOf([20, '\u001b[36;1mgrep "Could not resolve host" log\u001b[0m'], [20, EXIT]),
  'its own red': logOf([20, 'assertion failed'], [20, EXIT]),
};

test("a job failed on an address lookup is told by its failing step's last lines", () => {
  for (const [name, log] of Object.entries(NO_LOOKUP)) assert.equal(lookupFailed(log, STEP), true, name);
  for (const [name, log] of Object.entries(OTHER_RED)) assert.equal(lookupFailed(log, STEP), false, name);
});

const lookups = (w: ReturnType<typeof world>, r: Run, log = NO_LOOKUP['curl alone']) => {
  for (const j of w.jobs.get(r.id)!) if (j.conclusion === 'failure') w.logs.set(j.id, log);
};

test('a job whose PC could not look up an address runs again once, and the second time its red shows', async () => {
  const w = world();
  const r = w.add({}, [{ name: 'release', note: RED, steps: [STEP] }]);
  lookups(w, r);
  assert.equal(await w.moving(r, w.jobs.get(r.id)![0].id), true, 'nobody is told it failed');
  await w.pass();
  assert.deepEqual(w.posts, [again(r)]);
  assert.match(w.events[0], /^Peek Auras: release of run \d+ \(desktop on main\), whose address lookup failed on caras-laptop: runs again \(attempt 2\)/);
  assert.match(w.lost.said(P.id, r)!.lost, /^release: caras-laptop couldn't look up a network address; queued again/);
  w.endAll(r, 'failure', RED);
  lookups(w, r);
  w.lost = new LostJobs(w.deps); // a restart forgets nothing
  await w.pass(5 * MIN);
  await w.pass(5 * MIN);
  assert.equal(w.posts.length, 1);
  assert.equal(w.shown(r), 'completed');
  assert.equal(await w.moving(r, w.jobs.get(r.id)![0].id), false);
  assert.match(w.lost.said(P.id, r)!.lost, /Not run again: its address lookup failed again/);
});

test("a red of its own, GitHub's own runners, a ship and a cloud run a session waits on aren't run again for a lookup", async () => {
  for (const [run, job, log] of [
    [{}, {}, OTHER_RED['its own red']],
    [{}, { runner_name: 'GitHub Actions 12', labels: ['ubuntu-latest'] }, NO_LOOKUP['curl alone']],
    [{ head_branch: 'land/ticket/5-x' }, {}, NO_LOOKUP['curl alone']],
    [{ head_branch: 'check/ticket/5-x' }, {}, NO_LOOKUP['curl alone']],
    [{ path: '.github/workflows/citadel-heavy.yml' }, {}, NO_LOOKUP['curl alone']],
  ] as const) {
    const w = world();
    const r = w.add(run, [{ note: RED, steps: [STEP], ...job, labels: [...('labels' in job ? job.labels : ['self-hosted'])] }]);
    lookups(w, r, log);
    await w.pass();
    await w.pass(5 * MIN);
    assert.equal(await w.moving(r, w.jobs.get(r.id)![0].id), false);
    assert.deepEqual([w.posts, w.shown(r)], [[], 'completed'], JSON.stringify([run, job]));
    const reads = w.read.length;
    await w.pass(5 * MIN);
    assert.equal(await w.moving(r, w.jobs.get(r.id)![0].id), false);
    assert.equal(w.read.length, reads, 'an answered log is not read again');
  }
});

test('beside a job red on its own tests only the one with the failed lookup runs again, and a lost machine still has its own count', async () => {
  const w = world();
  const r = w.add({}, [
    { name: 'build', note: RED, steps: [STEP] },
    { name: 'test', note: RED, steps: [STEP] },
  ]);
  const [a, red] = w.jobs.get(r.id)!;
  w.logs.set(a.id, NO_LOOKUP['the checkout']);
  w.logs.set(red.id, OTHER_RED['its own red']);
  await w.pass();
  assert.deepEqual(w.posts, [`jobs/${a.id}/rerun`]);
  assert.equal(await w.moving(r, red.id), false);
  w.endAll(r, 'failure', LOST);
  await w.pass(5 * MIN);
  assert.equal(w.posts.length, 2, 'its machine dropped off this time');
  assert.deepEqual([w.rec().looked, w.rec().moves], [['build'], { build: 1 }]);
});

test('an old red a pull request still shows is read once, not every poll', async () => {
  const w = world();
  const r = w.add({ updated_at: iso(NOW - 2 * FRESH_MS) }, [{ note: RED, steps: [STEP] }]);
  let gets = 0;
  const get = w.deps.get;
  w.deps.get = (path) => (gets++, get(path));
  const job = w.jobs.get(r.id)![0].id;
  assert.equal(await w.moving(r, job), false);
  const once = gets;
  assert.equal(await w.moving(r, job), false);
  assert.ok(once > 0);
  assert.equal(gets, once);
});

test('a log GitHub would not show yet is read again', async () => {
  const w = world();
  const r = w.add({}, [{ note: RED, steps: [STEP] }]);
  await w.pass();
  assert.deepEqual(w.posts, []);
  lookups(w, r);
  await w.pass(MIN);
  assert.deepEqual(w.posts, [again(r)]);
});
