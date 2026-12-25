import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { claude, loadSet, pool } from '../tools/review-escapes/run.ts';

const root = mkdtempSync(join(tmpdir(), 'review-escapes-run-'));
after(() => rmSync(root, { recursive: true, force: true }));

const bin = join(root, 'bin');
mkdirSync(bin);
const end = (result: string, total_cost_usd: number, is_error = false) => JSON.stringify({ type: 'result', subtype: 'success', is_error, result, total_cost_usd, num_turns: 2 });
// A claude that prints these result lines.
const stand = (...ends: string[]) => {
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\ncat >/dev/null\ncat <<'END'\n${ends.join('\n')}\nEND\n`);
  chmodSync(join(bin, 'claude'), 0o755);
};
const run = (...ends: string[]) => {
  stand(...ends);
  return claude([], 'brief', root, join(root, 'stream.jsonl'), 20_000, { PATH: `${bin}:${process.env.PATH}` });
};

test('a review that ended its turn, woke and ended again keeps every part, and its cost once', async () => {
  const r = await run(end('1. Must fix: a.ts:3: the bug', 0.4), end('The search ended.', 0.5));
  assert.deepEqual([r.text, r.cost, r.turns, r.error], ['1. Must fix: a.ts:3: the bug\n\nThe search ended.', 0.5, 4, undefined]);
});

test('a review that woke into a usage limit names the limit, not the start of the review', async () => {
  const r = await run(end('x'.repeat(400), 0.4), end('usage limit reached', 0.5, true));
  assert.equal(r.text, '');
  assert.match(r.error ?? '', /usage limit reached$/);
});

test('a review that woke and ran out of budget names the budget, not the earlier text', async () => {
  const r = await run(end('1. Must fix: a.ts:3: the bug', 0.4), JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: 6 }));
  assert.deepEqual([r.text, r.cost, r.error], ['', 6, 'error_max_budget_usd']);
});

test('a throw waits for the runs under way and starts no more', async () => {
  const ended: number[] = [];
  const running = Promise.withResolvers<void>();
  const work = pool([1, 2, 3], 2, async (n) => {
    if (n === 1) throw new Error('no such commit');
    await running.promise;
    ended.push(n);
  });
  setImmediate(running.resolve); // after the throw, which a pool that doesn't wait has passed on by then
  await assert.rejects(work, /no such commit/);
  assert.deepEqual(ended, [2]);
});

test('run says what its reviews and their judges cost, failed ones included', () => {
  const out = join(root, 'out');
  // One case's workspace, marked ready, so no clone: the stand-in reads no code.
  const c = loadSet('all').find((c) => !c.plant)!;
  const ws = join(out, 'ws', c.id);
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, '.ready'), JSON.stringify([c.base, c.head, c.picks, c.plant]));
  stand(end('usage limit reached', 0.5, true));
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, COORDINATOR_API: '', COORDINATOR_TOKEN: '', COORDINATOR_TICKET: '' };
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '../tools/review-escapes/run.ts'), 'run', '--case', `^${c.id}$`, '--arms', 'sonnet', '--out', out], { env, encoding: 'utf8' });
  // The review and its judge, $0.50 each.
  assert.match(r.stderr, /Not booked: the eval cost \$1\.00/, r.stdout + r.stderr);
});
