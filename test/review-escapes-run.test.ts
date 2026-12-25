import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { claude } from '../tools/review-escapes/run.ts';

const root = mkdtempSync(join(tmpdir(), 'review-escapes-run-'));
after(() => rmSync(root, { recursive: true, force: true }));

const bin = join(root, 'bin');
mkdirSync(bin);
const end = (result: string, total_cost_usd: number, is_error = false) => JSON.stringify({ type: 'result', subtype: 'success', is_error, result, total_cost_usd, num_turns: 2 });
// A claude that prints these result lines.
const run = (...ends: string[]) => {
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\ncat >/dev/null\ncat <<'END'\n${ends.join('\n')}\nEND\n`);
  chmodSync(join(bin, 'claude'), 0o755);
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
