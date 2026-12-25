import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { claude } from '../tools/review-escapes/run.ts';

const root = mkdtempSync(join(tmpdir(), 'review-escapes-run-'));
after(() => rmSync(root, { recursive: true, force: true }));

test('a review that ended its turn, woke and ended again keeps every part, and its cost once', async () => {
  const end = (result: string, total_cost_usd: number) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result, total_cost_usd, num_turns: 2 });
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\ncat >/dev/null\ncat <<'END'\n${end('1. Must fix: a.ts:3: the bug', 0.4)}\n${end('The search ended.', 0.5)}\nEND\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  const r = await claude([], 'brief', root, join(root, 'stream.jsonl'), 20_000, { PATH: `${bin}:${process.env.PATH}` });
  assert.deepEqual([r.text, r.cost, r.turns, r.error], ['1. Must fix: a.ts:3: the bug\n\nThe search ended.', 0.5, 4, undefined]);
});
