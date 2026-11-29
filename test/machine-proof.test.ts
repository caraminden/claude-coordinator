import assert from 'node:assert/strict';
import { test } from 'node:test';
import { proofLabel, line, needsOf, place } from '../src/runner-pool.ts';
import { proveMachine, type Gh, PROOF_REPO } from '../src/machine-proof.ts';
import { CITADEL, job, MIN, NOW, PEEK, pc } from './pool-fixtures.ts';

// F9 (friends' PCs): a proof job runs only on the PC it names, ahead of ships, in a few seconds. Cara, 2026-11-29, on #2411's
// choices page: "start F9"; the brief: "setup proves itself working".
const proof = (machine: number, o: { id?: number; os?: 'windows' | 'linux' } = {}) => job({ scheme: CITADEL, ...(o.id ? { id: o.id } : {}), needs: needsOf(['self-hosted', o.os === 'linux' ? 'citadel-ci-linux' : 'citadel-ci', proofLabel(machine)], 'Citadel', true) });

test('the label names a machine, takes one thread, and drops the Rust MSVC need', () => {
  const n = needsOf(['self-hosted', 'citadel-ci', 'proof-pc-12'], 'Citadel', true);
  assert.deepEqual(n, { os: 'windows', session: false, size: 1, only: 12 });
  assert.equal(needsOf(['citadel-ci'], 'Citadel').only, undefined);
});

test('a proof job starts only on the machine it names, even when others have more room or are warmer', () => {
  const out = place({ jobs: [proof(3)], machines: [pc({ id: 2, free: 16 }), pc({ id: 3, free: 1 })], now: NOW, lastStart: new Map(), warm: new Map([[CITADEL, 2]]) });
  assert.equal(out[0].machine, 3);
});

test('a proof job waits rather than go to another PC when its machine is off or runs no such OS', () => {
  const machines = [pc({ id: 2 }), pc({ id: 3, off: 'is paused' }), pc({ id: 4, os: ['linux'] })];
  const [paused] = place({ jobs: [proof(3)], machines, now: NOW, lastStart: new Map(), warm: new Map() });
  assert.equal(paused.machine, null);
  assert.match(paused.why!, /pc3 is paused/);
  const [noOs] = place({ jobs: [proof(4)], machines, now: NOW, lastStart: new Map(), warm: new Map() });
  assert.equal(noOs.machine, null);
  assert.match(noOs.why!, /pc4 runs no/);
  const [gone] = place({ jobs: [proof(9)], machines, now: NOW, lastStart: new Map(), warm: new Map() });
  assert.equal(gone.machine, null);
  assert.match(gone.why!, /lends no CI/);
});

test('a proof job goes ahead of older ships and starts on a full machine, taking no room from them', () => {
  const ship = job({ id: 1, scheme: CITADEL, ship: true, first: true, since: NOW - 10 * MIN, needs: { os: 'windows', session: false, size: 8 } });
  const other = job({ id: 2, scheme: PEEK, ship: true, since: NOW - 20 * MIN, needs: { os: 'windows', session: false, size: 8 } });
  const p = proof(3, { id: 3 });
  assert.deepEqual(
    line([ship, other, p], NOW, new Map()).map((x) => x.job.id),
    [3, 2, 1],
  );
  const out = place({ jobs: [ship, other, p], machines: [pc({ id: 3, free: 0, limit: 8 })], now: NOW, lastStart: new Map(), warm: new Map() });
  assert.equal(out[0].job.id, 3);
  assert.equal(out[0].machine, 3);
  assert.equal(out[1].machine, null);
});

// ---- the GitHub side ----
function fake(conclusion: string, o: { jobs?: unknown; stale?: boolean; cancelled?: boolean } = {}) {
  const t0 = Date.parse('2026-11-29T20:00:00Z');
  let t = t0;
  const calls: string[] = [];
  const gh: Gh = async (path, opts) => {
    calls.push(`${opts?.method ?? 'GET'} ${path} ${JSON.stringify(opts?.fields ?? {})}`);
    if (path.includes('/dispatches')) return {};
    if (path.includes('/jobs')) return o.jobs ?? { jobs: [] };
    // Runs 70 and 71 are older presses (71 cancelled by this press's own group); this press's is 77, listed once dispatched.
    const dispatched = calls.some((c) => c.includes('/dispatches'));
    const title = 'machine-proof pc 3 windows';
    const older = [{ id: 70, display_title: title, status: 'completed', conclusion: 'success' }, ...(o.cancelled ? [{ id: 71, display_title: title, status: 'completed', conclusion: 'cancelled' }] : [])];
    return { workflow_runs: [...(dispatched && !o.stale ? [{ id: 77, display_title: title, status: 'completed', conclusion }] : []), ...older] };
  };
  return { calls, deps: { gh, now: () => t, sleep: async (ms: number) => void (t += o.stale ? ms * 40 : ms), limitMs: 60_000, pollMs: 20_000 } };
}

test('the proof dispatches the workflow with the machine and OS and reports the seconds on success', async () => {
  const f = fake('success');
  const p = await proveMachine(f.deps, 3, 'windows');
  assert.deepEqual(p, { ok: true, seconds: 20, why: null });
  assert.match(f.calls.find((c) => c.startsWith('POST'))!, new RegExp(`^POST repos/${PROOF_REPO}/actions/workflows/machine-proof.yml/dispatches .*"inputs\\[machine\\]":"3".*"inputs\\[os\\]":"windows"`));
});

test('a failed proof names the failing step', async () => {
  const f = fake('failure', {
    jobs: {
      jobs: [
        {
          name: 'windows',
          conclusion: 'failure',
          steps: [
            { name: 'Set up job', conclusion: 'success' },
            { name: 'Run a job on this Windows PC', conclusion: 'failure' },
          ],
        },
      ],
    },
  });
  const p = await proveMachine(f.deps, 3, 'windows');
  assert.equal(p.ok, false);
  assert.equal(p.why, 'step "Run a job on this Windows PC" failure');
});

test("a run cancelled by a second press, or one from an older press, is not this press's result", async () => {
  const f = fake('success', { cancelled: true });
  assert.equal((await proveMachine(f.deps, 3, 'windows')).ok, true);
});

test("a proof run from before this press doesn't count; no run in time says so", async () => {
  const f = fake('success', { stale: true });
  const p = await proveMachine(f.deps, 3, 'windows');
  assert.equal(p.ok, false);
  assert.match(p.why!, /no proof run/);
});

test("the pool starts a proof job on its machine even for a scheme on standing runners, and never hands it to GitHub's fallback", async () => {
  const { poolWorld } = await import('./pool-fixtures.ts');
  const w = poolWorld({ pooled: new Set(), standing: new Set(['caraminden/peek-auras']), limit: 8 });
  const v = w.pool.pass(w.sight([w.j(w.peek, 21, { labels: ['self-hosted', 'peek-auras-ci', 'proof-pc-1'] }), w.j(w.peek, 22)]));
  assert.deepEqual(
    w.starts.map((s) => [s.job, s.machine]),
    [[21, 1]],
    'the proof starts on machine 1; the ordinary standing job does not',
  );
  assert.equal(v.line.find((l) => l.id === 22)!.pool, false);
});
