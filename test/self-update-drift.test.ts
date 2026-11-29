// The runner agent (public/runner-agent.mjs) and the machine agent (public/machine-agent.mjs) each carry their own copy
// of the self-update code: sha256, filesVersion, checkFiles, SelfUpdate, rollBack (#2310, #2337; why they stay two
// copies: the runner agent is one file by choice, test/size-budget.test.ts). This runs the same cases against both, so
// a fix that reaches only one copy fails here (#2403). Not run here: `supervise` (only that both export it; each agent's
// own test drives it) and the drain (UPDATE_DRAIN_MS, busy by `draining`; only the constants are compared).
//
// Differences kept on purpose, each pinned in its own agent's test and not tested here:
// - the runner agent swaps a list of files (up to 40) and the machine agent one file, so checkFiles accepts more names
//   in one and the update marker names every file replaced or added; rollBack takes a folder, not the agent's file;
// - the machine agent re-checks that nothing started while the new file downloaded (StillBusy) right before the swap,
//   and drains with `drain(on)`; the runner agent holds its job lock and slots instead, and its supervisor has no
//   connect timeout. A machine can start a task at any moment; a runner agent's jobs go through its own lock.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import * as machine from '../public/machine-agent.mjs';
import * as runner from '../public/runner-agent.mjs';
import { updateHarness } from './self-update-harness.ts';

const sameSurface = ['sha256', 'filesVersion', 'checkFiles', 'SelfUpdate', 'rollBack', 'supervise', 'UPDATED', 'UPDATE_DRAIN_MS', 'UPDATE_RETRY_MS'] as const;

type Agent = {
  name: string;
  file: string;
  mod: typeof machine | typeof runner;
  /** An updater on a folder holding only the agent, busy with `busy` (null: nothing), and the folder's marker names. */
  build: (h: ReturnType<typeof updateHarness>, o?: { busy?: string | null; supervised?: boolean }) => { want(m: unknown): Promise<void>; check(): Promise<void> };
  /** The folder's rollBack and where the update marker and the failed marker sit. */
  roll: (dir: string, code: number | null, mark?: boolean) => boolean;
  marker: string;
  failed: string;
};

const agents: Agent[] = [
  {
    name: 'machine-agent',
    file: 'machine-agent.mjs',
    mod: machine,
    build: (h, o = {}) => new machine.SelfUpdate({ file: join(h.dir, 'machine-agent.mjs'), appUrl: 'http://citadel.test:8574', busy: () => o.busy ?? null, drain: () => {}, supervised: o.supervised ?? true, report: h.report, exit: h.exit, get: h.get, now: h.now }) as never,
    roll: (dir, code, mark) => machine.rollBack(join(dir, 'machine-agent.mjs'), code, mark),
    marker: 'machine-agent.update.json',
    failed: 'machine-agent.update-failed.json',
  },
  {
    name: 'runner-agent',
    file: 'runner-agent.mjs',
    mod: runner,
    build: (h, o = {}) =>
      new runner.SelfUpdate({
        jobs: { dir: h.dir, appUrl: 'http://citadel.test:8574', busy: o.busy ?? null, draining: null },
        slots: { slots: {}, ticking: false },
        supervised: o.supervised ?? true,
        report: h.report,
        exit: h.exit,
        get: h.get,
        now: h.now,
      }) as never,
    roll: (dir, code, mark) => runner.rollBack(dir, code, mark),
    marker: 'update.json',
    failed: 'update-failed.json',
  },
];

/** The manifest of the agent's one file, in the shape each agent's checkFiles takes. */
const manifestOf = (a: Agent, body: string) => {
  const files = { [a.file]: a.mod.sha256(body) };
  return { version: a.mod.filesVersion(files), files };
};
const harness = (a: Agent) => updateHarness('self-update-drift-', { [a.file]: 'old agent' }, { [`/${a.file}`]: 'new agent' });

test('both agents export the same self-update pieces, and the shared constants agree', () => {
  for (const k of sameSurface) {
    assert.equal(typeof (machine as Record<string, unknown>)[k], typeof (runner as Record<string, unknown>)[k], `${k} is exported by both agents`);
  }
  for (const k of ['UPDATED', 'UPDATE_DRAIN_MS', 'UPDATE_RETRY_MS'] as const) assert.equal(machine[k], runner[k], `${k} is the same in both`);
});

test('sha256 and filesVersion give the same answers in both agents, and the version is what the server computes', async () => {
  const { filesVersion: serverVersion } = await import('../src/ci-runner.ts');
  for (const body of ['', 'x', 'new agent', 'é\n']) assert.equal(machine.sha256(body), runner.sha256(body));
  const files = { 'b.mjs': 'b'.repeat(64), 'a.mjs': 'a'.repeat(64) };
  assert.equal(machine.filesVersion(files), runner.filesVersion(files));
  assert.equal(machine.filesVersion(files), serverVersion(files), 'the agents and src/ci-runner.ts make one version');
});

for (const a of agents) {
  test(`${a.name}: checkFiles takes its own manifest and refuses a bad hash, a bad version, or none`, () => {
    const ok = manifestOf(a, 'x');
    assert.deepEqual(a.mod.checkFiles(ok), ok);
    const upper = { [a.file]: 'A'.repeat(64) };
    assert.throws(() => a.mod.checkFiles({ version: a.mod.filesVersion(upper), files: upper }), /not a SHA-256/);
    assert.throws(() => a.mod.checkFiles({ ...ok, version: '000000000000' }), /version doesn't match/);
    assert.throws(() => a.mod.checkFiles(null), /no files/);
    const evil = { '../x.mjs': 'a'.repeat(64) };
    assert.throws(() => a.mod.checkFiles({ version: a.mod.filesVersion(evil), files: evil }));
  });

  test(`${a.name}: a new version is fetched without following redirects, checked, swapped with the old kept, then it exits UPDATED`, async () => {
    const h = harness(a);
    try {
      await a.build(h).want(manifestOf(a, 'new agent'));
      assert.deepEqual(h.fetched, [`/${a.file}`]);
      assert.deepEqual(h.exits, [a.mod.UPDATED]);
      assert.equal(readFileSync(join(h.dir, a.file), 'utf8'), 'new agent');
      assert.equal(readFileSync(join(h.dir, `${a.file}.old`), 'utf8'), 'old agent');
      assert.ok(!readdirSync(h.dir).some((f) => f.endsWith('.new')));
      assert.ok(h.inits.every((i) => i?.redirect === 'error'));
      assert.equal(h.reports.at(-1)?.state, 'updating');
      assert.equal(JSON.parse(readFileSync(join(h.dir, a.marker), 'utf8')).swapped, true);
    } finally {
      h.done();
    }
  });

  test(`${a.name}: a download that doesn't match its hash changes nothing, says failed, and waits for the retry`, async () => {
    const h = harness(a);
    try {
      h.served[`/${a.file}`] = 'tampered';
      const u = a.build(h);
      await u.want(manifestOf(a, 'new agent'));
      assert.deepEqual(h.exits, []);
      assert.equal(readFileSync(join(h.dir, a.file), 'utf8'), 'old agent');
      assert.deepEqual(readdirSync(h.dir), [a.file]);
      assert.equal(h.reports.at(-1)?.state, 'failed');
      assert.match(h.reports.at(-1)?.why ?? '', /doesn't match its SHA-256/);
      assert.equal(h.reports.at(-1)?.version, a.mod.filesVersion({ [a.file]: a.mod.sha256('old agent') }), 'the version it still runs');
      h.fetched.length = 0;
      await u.check();
      assert.deepEqual(h.fetched, [], 'not again until the retry is due');
      h.served[`/${a.file}`] = 'new agent';
      h.tick(a.mod.UPDATE_RETRY_MS + 1);
      await u.check();
      assert.deepEqual(h.exits, [a.mod.UPDATED], 'with the right file back, it swaps');
    } finally {
      h.done();
    }
  });

  test(`${a.name}: it swaps nothing while busy, and does once free`, async () => {
    const h = harness(a);
    try {
      await a.build(h, { busy: 'a thing running' }).want(manifestOf(a, 'new agent'));
      assert.deepEqual(h.fetched, []);
      assert.deepEqual(h.exits, []);
      assert.match(h.reports.at(-1)?.why ?? '', /waits for a thing running/);
      await a.build(h).want(manifestOf(a, 'new agent'));
      assert.deepEqual(h.exits, [a.mod.UPDATED]);
    } finally {
      h.done();
    }
  });

  test(`${a.name}: without its supervisor it doesn't swap`, async () => {
    const h = harness(a);
    try {
      await a.build(h, { supervised: false }).want(manifestOf(a, 'new agent'));
      assert.deepEqual(h.fetched, []);
      assert.match(h.reports.at(-1)?.why ?? '', /without --supervise/);
    } finally {
      h.done();
    }
  });

  test(`${a.name}: rollBack puts the old file back and marks the version failed`, async () => {
    const h = harness(a);
    try {
      await a.build(h).want(manifestOf(a, 'new agent'));
      // A new version that never connected: back to the old file, that version marked, the marker gone; and only once.
      assert.equal(a.roll(h.dir, 3), true);
      assert.equal(readFileSync(join(h.dir, a.file), 'utf8'), 'old agent');
      assert.ok(!existsSync(join(h.dir, a.marker)) && !existsSync(join(h.dir, `${a.file}.old`)));
      const failed = JSON.parse(readFileSync(join(h.dir, a.failed), 'utf8'));
      assert.equal(failed.version, manifestOf(a, 'new agent').version);
      assert.equal(failed.code, 3);
      assert.equal(a.roll(h.dir, 3), false, 'no update left to undo');
      // That version is not taken again: a fresh look at the same manifest fetches nothing and swaps nothing.
      h.fetched.length = 0;
      h.exits.length = 0;
      await a.build(h).want(manifestOf(a, 'new agent'));
      assert.deepEqual(h.fetched, []);
      assert.deepEqual(h.exits, []);
      // The cut-off case (mark false): the file goes back and no failure is recorded.
      rmFailed(h.dir, a);
      await a.build(h).want(manifestOf(a, 'new agent'));
      writeFileSync(join(h.dir, a.marker), JSON.stringify({ ...JSON.parse(readFileSync(join(h.dir, a.marker), 'utf8')), swapped: false }));
      assert.equal(a.roll(h.dir, null, false), true);
      assert.equal(readFileSync(join(h.dir, a.file), 'utf8'), 'old agent');
      assert.ok(!existsSync(join(h.dir, a.failed)));
    } finally {
      h.done();
    }
  });
}

for (const a of agents) {
  test(`${a.name}: once the new version connects, the old copy and the marker go and Citadel hears current`, async () => {
    const h = harness(a);
    try {
      await a.build(h).want(manifestOf(a, 'new agent'));
      const again = a.build(h) as unknown as { connected(): void; want(m: unknown): Promise<void> };
      again.connected();
      assert.deepEqual(readdirSync(h.dir), [a.file], 'only the agent is left');
      await again.want(manifestOf(a, 'new agent'));
      const { version, state, why } = h.reports.at(-1) ?? { version: '', state: '', why: 'none' }; // the runner agent's report also names its os
      assert.deepEqual({ version, state, why }, { version: manifestOf(a, 'new agent').version, state: 'current', why: '' });
    } finally {
      h.done();
    }
  });
}

/** Back to the agent's folder as it began: the failed-version mark, which keeps that version from being taken again, goes. */
function rmFailed(dir: string, a: Agent) {
  rmSync(join(dir, a.failed), { force: true }); // timing-ok: own temp dir
}
