// #2582: a run GitHub leaves pending with its concurrency group free is cancelled and started again, up to 3
// times an hour per workflow and branch (src/ci-unstick.ts); runs a group legitimately holds, young runs and ships'
// runs are never touched.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { AGAIN_MS, FREE_MS, groupPerRef, STUCK_MS, stuckRuns, type Unstuck, unstick, unstuckProblems } from '../src/ci-unstick.ts';
import type { Run } from '../src/ci-view.ts';

const NOW = Date.parse('2026-12-01T20:00:00Z');
const MIN = 60_000;
const iso = (ago: number) => new Date(NOW - ago).toISOString();
const SLUG = 'caraminden/peek-auras';
const PER_REF = 'on: push\nconcurrency:\n  group: desktop-${{ github.ref }}\n  cancel-in-progress: true\njobs: {}\n';
const WHOLE = 'on: push\nconcurrency: desktop\njobs: {}\n';

let ids = 100;
const run = (f: Partial<Run> = {}): Run => ({ id: ids++, name: 'desktop', workflow_id: 7, head_branch: 'main', head_sha: 'abcdef0123456', status: 'completed', conclusion: 'success', created_at: iso(60 * MIN), path: '.github/workflows/desktop.yml', ...f });
const stuck = (f: Partial<Run> = {}) => run({ status: 'pending', conclusion: null, created_at: iso(12 * MIN), ...f });

/** GitHub as the runs say: cancel ends a run, a re-run queues it; `refuse` answers those POSTs with an error. */
function gh(runs: Run[], { yml = PER_REF as string | null, refuse = [] as RegExp[], cancelLags = false, jobs = {} as Record<number, { status: string; labels: string[] }[]> } = {}) {
  const posts: string[] = [];
  const saves: Unstuck[][] = [];
  const logs: string[] = [];
  const deps = {
    read: async <T>(path: string): Promise<T | null> => {
      const one = /actions\/runs\/(\d+)$/.exec(path);
      if (one) return (runs.find((r) => r.id === Number(one[1])) ?? null) as T | null;
      const js = /actions\/runs\/(\d+)\/jobs\?/.exec(path);
      if (js) return { jobs: jobs[Number(js[1])] ?? [] } as T;
      const st = /workflows\/(\d+)\/runs\?status=(\w+)&/.exec(path);
      if (st) return { workflow_runs: runs.filter((r) => r.workflow_id === Number(st[1]) && r.status === st[2]) } as T;
      if (path.includes('/contents/')) return (yml == null ? null : { content: Buffer.from(yml).toString('base64') }) as T;
      throw new Error(`unexpected read ${path}`);
    },
    post: async (path: string, fields?: Record<string, string>) => {
      posts.push(fields ? `${path} ${JSON.stringify(fields)}` : path);
      if (refuse.some((re) => re.test(path))) return { status: 403 };
      const id = Number(/runs\/(\d+)\//.exec(path)?.[1]);
      const r = runs.find((x) => x.id === id);
      if (r && path.endsWith('/cancel') && !cancelLags) Object.assign(r, { status: 'completed', conclusion: 'cancelled' });
      if (r && path.endsWith('/rerun')) Object.assign(r, { status: 'queued', conclusion: null });
      return { status: path.endsWith('/rerun') ? 201 : path.endsWith('/dispatches') ? 204 : 202 };
    },
    save: (r: Unstuck[]) => saves.push(structuredClone(r)),
    log: (l: string) => logs.push(l),
    wait: async () => {},
  };
  return { posts, saves, logs, deps };
}

test('a pending run behind a run going in its group is left alone, whether the poll lists that run or only a fresh read finds it', async () => {
  const s = stuck();
  const listed = gh([s, run({ status: 'in_progress', conclusion: null, created_at: iso(30 * MIN) })]);
  assert.deepEqual(await unstick(SLUG, [s, ...[]], [], NOW, listed.deps).then(() => listed.posts), []);
  // The poll's 50 runs missed the long one going in its group; the fresh per-status read finds it.
  const s2 = stuck();
  const going = run({ status: 'in_progress', conclusion: null, created_at: iso(5 * 60 * MIN) });
  const fresh = gh([s2, going]);
  assert.deepEqual(await unstick(SLUG, [s2], [], NOW, fresh.deps), []);
  assert.deepEqual(fresh.posts, []);
});

test('a pending run under STUCK_MS, a ship run and one a newer run on its branch replaced are left alone', async () => {
  const young = stuck({ created_at: iso(STUCK_MS - MIN) });
  const ship = stuck({ head_branch: 'land/ticket/2582-x' });
  const early = stuck({ head_branch: 'early/ticket/2582-x' });
  const old = stuck({ head_branch: 'feature', created_at: iso(20 * MIN) });
  const newer = run({ head_branch: 'feature', status: 'completed', conclusion: 'cancelled', created_at: iso(15 * MIN), updated_at: iso(15 * MIN) });
  const all = [young, ship, early, old, newer];
  assert.deepEqual(stuckRuns(all, [], NOW), []);
  const g = gh(all);
  await unstick(SLUG, all, [], NOW, g.deps);
  assert.deepEqual(g.posts, []);
  // Its group freed under FREE_MS ago: GitHub is about to start it.
  const fresh = [stuck(), run({ status: 'completed', conclusion: 'success', created_at: iso(40 * MIN), updated_at: iso(FREE_MS - 30_000) })];
  assert.deepEqual(stuckRuns(fresh, [], NOW), []);
});

test('the group is the branch only when the workflow names the ref: a run going on another branch holds a whole-workflow group', async () => {
  const other = () => run({ head_branch: 'feature', status: 'in_progress', conclusion: null, created_at: iso(5 * 60 * MIN) });
  const a = stuck();
  const per = gh([a, other()]);
  await unstick(SLUG, [a], [], NOW, per.deps);
  assert.deepEqual(per.posts, [`repos/${SLUG}/actions/runs/${a.id}/cancel`, `repos/${SLUG}/actions/runs/${a.id}/rerun`]);
  for (const yml of [WHOLE, null]) {
    const b = stuck();
    const whole = gh([b, other()], { yml });
    await unstick(SLUG, [b], [], NOW, whole.deps);
    assert.deepEqual(whole.posts, [], `held by ${yml ?? 'an unreadable file'}`);
  }
  assert.equal(groupPerRef(PER_REF), true);
  assert.equal(groupPerRef('concurrency: ci-${{ github.ref_name }}-${{ github.sha }}\n'), true);
  assert.equal(groupPerRef('concurrency: ci-${{ github.head_ref || github.run_id }}\n'), false, 'a conditional is read as the whole workflow');
  // Citadel's own tests.yml: a ref for some branches, one fixed group ('citadel-off-land') for main and the rest.
  const ours = readFileSync(join(import.meta.dirname, '../.github/workflows/tests.yml'), 'utf8');
  assert.match(ours, /^concurrency:/m);
  assert.equal(groupPerRef(ours), false);
  assert.equal(groupPerRef(WHOLE), false);
  assert.equal(groupPerRef('jobs:\n  a:\n    concurrency: x-${{ github.ref }}\n'), false, "a job's own group isn't the run's");
});

test('the records are saved before each POST, so a restart never cancels or re-runs twice', async () => {
  const s = stuck();
  const g = gh([s]);
  const kept = await unstick(SLUG, [s], [], NOW, g.deps);
  assert.deepEqual(
    g.saves.map((r) => r[0]?.step),
    ['cancelled', 'rerun'],
  );
  assert.equal(kept[0].step, 'rerun');
  // A restart reads the kept records: the same run, pending again under the wait, gets nothing.
  s.status = 'pending';
  const again = gh([s]);
  assert.deepEqual(
    (await unstick(SLUG, [s], kept, NOW + 5 * MIN, again.deps)).map((r) => r.step),
    ['rerun'],
  );
  assert.deepEqual(again.posts, []);
});

test("a cancel GitHub hasn't finished is re-run on the next poll", async () => {
  const s = stuck();
  const g = gh([s], { cancelLags: true });
  const kept = await unstick(SLUG, [s], [], NOW, g.deps);
  assert.equal(kept[0].step, 'cancelled');
  assert.deepEqual(g.posts, [`repos/${SLUG}/actions/runs/${s.id}/cancel`]);
  Object.assign(s, { status: 'completed', conclusion: 'cancelled' });
  const next = gh([s]);
  assert.equal((await unstick(SLUG, [s], kept, NOW + 5 * MIN, next.deps))[0].step, 'rerun');
  assert.deepEqual(next.posts, [`repos/${SLUG}/actions/runs/${s.id}/rerun`]);
});

test('a refused re-run falls back to a dispatch on the branch; both refused is told to people as one problem', async () => {
  const s = stuck();
  const g = gh([s], { refuse: [/\/rerun$/] });
  assert.equal((await unstick(SLUG, [s], [], NOW, g.deps))[0].step, 'dispatched');
  assert.deepEqual(g.posts.slice(1), [`repos/${SLUG}/actions/runs/${s.id}/rerun`, `repos/${SLUG}/actions/workflows/7/dispatches {"ref":"main"}`]);
  const t = stuck();
  const h = gh([t], { refuse: [/\/rerun$/, /\/dispatches$/] });
  const kept = await unstick(SLUG, [t], [], NOW, h.deps);
  assert.equal(kept[0].step, 'failed');
  assert.match(kept[0].why ?? '', /re-run \(HTTP 403\).*workflow_dispatch on main \(HTTP 403/);
  const problems = unstuckProblems('Peek Auras', kept, [t]);
  assert.deepEqual(
    problems.map((p) => [p.key, p.quiet]),
    [[`unstick:${t.id}`, undefined]],
  );
  // It clears once a newer run on its branch starts.
  assert.deepEqual(unstuckProblems('Peek Auras', kept, [run({ created_at: iso(MIN), status: 'queued' }), t]), []);
});

test('3 runs stuck on one workflow and branch within AGAIN_MS are restarted; the 4th is told, not cancelled, and uses no slot', async () => {
  let kept: Unstuck[] = [];
  const stick = async (after: number) => {
    const s = stuck();
    const g = gh([s]);
    kept = await unstick(SLUG, [s], kept, NOW + after, g.deps);
    return { restarted: g.posts.length === 2, told: unstuckProblems('Peek Auras', kept, [s]).map((p) => p.key), id: s.id };
  };
  for (const after of [0, 15 * MIN, 30 * MIN]) {
    const r = await stick(after);
    assert.deepEqual([r.restarted, r.told], [true, []], `stick at ${after / MIN} min`);
  }
  const fourth = await stick(50 * MIN);
  assert.deepEqual([fourth.restarted, fourth.told], [false, [`unstick:${fourth.id}`]]);
  assert.equal(kept.at(-1)?.limited, true);
  // The first restart has aged out: 2 restarts in the hour, the told run not among them.
  assert.equal((await stick(AGAIN_MS + MIN)).restarted, true);
});

test('only this workflow and branch within AGAIN_MS count toward the limit, and a run GitHub moved itself does not', async () => {
  const rec = (f: Partial<Unstuck> = {}): Unstuck => ({ run: 1, workflow: 7, name: 'desktop', branch: 'main', sha: 'x', at: NOW - 20 * MIN, step: 'dispatched', ...f });
  for (const other of [rec({ at: NOW - AGAIN_MS }), rec({ step: 'moved' }), rec({ workflow: 8 }), rec({ branch: 'feature' })]) {
    const s = stuck();
    const g = gh([s]);
    await unstick(SLUG, [s], [rec({ run: 2 }), rec({ run: 3 }), other], NOW, g.deps);
    assert.equal(g.posts.length, 2, JSON.stringify(other));
  }
});

test('a re-run held again by a run legitimately going in its group is not told as stuck', async () => {
  const s = stuck();
  const kept: Unstuck[] = [{ run: s.id, workflow: 7, name: 'desktop', branch: 'main', sha: s.head_sha, at: NOW - 15 * MIN, step: 'rerun' }];
  const going = run({ status: 'in_progress', conclusion: null, created_at: iso(14 * MIN) });
  const g = gh([s, going]);
  assert.equal((await unstick(SLUG, [s, going], kept, NOW, g.deps))[0].step, 'rerun');
  assert.equal((await unstick(SLUG, [s], kept, NOW, gh([s]).deps))[0].step, 'failed');
});

test('a restart between cancelling and hearing back on the re-run is told, and a re-run GitHub took is left alone (#2837)', async () => {
  for (const took of [false, true]) {
    const s = stuck();
    const g = gh([s]);
    await unstick(SLUG, [s], [], NOW, g.deps);
    // The records as last saved before the re-run's POST: what a restart reads.
    const saved = g.saves.at(-1)!;
    Object.assign(s, { status: 'completed', conclusion: 'cancelled', run_attempt: took ? 2 : 1 });
    const after = gh([s]);
    const kept = await unstick(SLUG, [s], structuredClone(saved), NOW + MIN, after.deps);
    assert.deepEqual(after.posts, [], 'never asked twice');
    assert.equal(kept[0].step, took ? 'rerun' : 'failed');
    assert.equal(unstuckProblems('Peek', kept, [s]).length, took ? 0 : 1);
  }
});

const HOME_JOB = { status: 'queued', labels: ['self-hosted', 'transitiontracker-ci-linux'] };

test('a pending run behind an older pending run GitHub has let go is left alone: that one holds the group (#3117)', async () => {
  // Dec 29, TransitionTracker's ci on main: run 52621426307 kept reading pending with its job queued, and each newer run
  // behind it was cancelled and re-run instead, "its concurrency group free", until the limit rang people.
  const holder = stuck({ created_at: iso(155 * MIN) });
  const newest = stuck();
  // Whether GitHub's filtered list names the holder, only the poll's own does (#2629), or only the filtered one.
  for (const [polled, listed] of [
    [
      [newest, holder],
      [newest, holder],
    ],
    [[newest, holder], [newest]],
    [[newest], [newest, holder]],
  ]) {
    const g = gh(listed, { jobs: { [holder.id]: [HOME_JOB] } });
    assert.deepEqual(await unstick(SLUG, polled, [], NOW, g.deps), []);
    assert.deepEqual([g.posts, g.logs], [[], []]);
  }
  // Its re-run waiting behind the holder is no failed restart either: nobody is rung about the wrong run.
  const kept: Unstuck[] = [{ run: newest.id, workflow: 7, name: 'ci', branch: 'main', sha: newest.head_sha, at: NOW - 15 * MIN, step: 'rerun' }];
  const again = gh([newest, holder], { jobs: { [holder.id]: [HOME_JOB] } });
  assert.equal((await unstick(SLUG, [newest, holder], kept, NOW, again.deps))[0].step, 'rerun');
  // An older pending run with no jobs is held too, so it holds nothing.
  const held = gh([newest, holder]);
  await unstick(SLUG, [newest, holder], [], NOW, held.deps);
  assert.equal(held.posts.length, 2);
  // One on another branch holds only a whole-workflow group; a job its own job-level group holds still holds its run's group.
  const other = stuck({ head_branch: 'feature', created_at: iso(155 * MIN) });
  for (const [yml, posts] of [
    [PER_REF, 2],
    [WHOLE, 0],
  ] as const) {
    const s = stuck();
    const g = gh([s, other], { yml, jobs: { [other.id]: [{ ...HOME_JOB, status: 'pending' }] } });
    await unstick(SLUG, [s], [], NOW, g.deps);
    assert.equal(g.posts.length, posts, yml);
  }
});

test('a pending run whose own job is queued for a self-hosted machine is waiting for the pool, never cancelled (#3117)', async () => {
  const s = stuck();
  const g = gh([s], { jobs: { [s.id]: [HOME_JOB] } });
  assert.deepEqual(await unstick(SLUG, [s], [], NOW, g.deps), []);
  assert.deepEqual(g.posts, []);
  // Its machine took it between the look at the run and the look at its jobs.
  const started = gh([s], { jobs: { [s.id]: [{ ...HOME_JOB, status: 'in_progress' }] } });
  await unstick(SLUG, [s], [], NOW, started.deps);
  assert.deepEqual(started.posts, []);
  // GitHub's own runners take such a job themselves, so one still there after STUCK_MS is stuck.
  const hosted = gh([s], { jobs: { [s.id]: [{ status: 'queued', labels: ['ubuntu-latest'] }] } });
  await unstick(SLUG, [s], [], NOW, hosted.deps);
  assert.equal(hosted.posts.length, 2);
});

test('GitHub hands a queued job to none of the runners started for it: the run holding the group is restarted, not the newer one behind it (#3117)', async () => {
  const holder = stuck({ created_at: iso(40 * MIN) });
  const newest = stuck({ created_at: iso(20 * MIN) });
  const runs = [newest, holder];
  const jobs = { [holder.id]: [{ status: 'queued', labels: ['self-hosted', 'peek-auras-ci'] }] };
  const g = gh(runs, { jobs });
  const untaken = () => [holder.id];
  assert.deepEqual(await unstick(SLUG, runs, [], NOW, g.deps), [], 'before the pool says so, neither');
  const kept = await unstick(SLUG, runs, [], NOW, { ...g.deps, untaken });
  assert.deepEqual(g.posts, [`repos/${SLUG}/actions/runs/${holder.id}/cancel`, `repos/${SLUG}/actions/runs/${holder.id}/rerun`]);
  // Its re-run's job is handed to nobody either: told, though a newer run waits behind it, and not cancelled again.
  Object.assign(holder, { status: 'pending' });
  const again = await unstick(SLUG, runs, kept, NOW + 15 * MIN, { ...g.deps, untaken });
  assert.equal(g.posts.length, 2);
  assert.deepEqual(
    unstuckProblems('Peek Auras', again, runs).map((x) => x.key),
    [`unstick:${holder.id}`],
  );
});
