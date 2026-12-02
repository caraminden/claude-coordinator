import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { accept, acceptedOf, seedPeekTest, stillOk, unaccept } from '../src/pool-accepted.ts';

// A job accepted over its line on purpose (#2602). Peek Auras (scheme 3) is the case; a second scheme (7) shows the marks are per scheme.
const memory = () => {
  const kept = new Map<string, unknown>();
  return {
    getSetting: <T>(k: string) => (kept.get(k) ?? null) as T | null,
    setSetting: (k: string, v: unknown) => void kept.set(k, v),
    deleteSetting: (k: string) => void kept.delete(k),
    listProjects: () =>
      [
        { id: 3, name: 'Peek Auras' },
        { id: 7, name: 'Other' },
      ] as never,
    kept,
  };
};

test('a mark holds up to 1.5 times the accepted size, is per scheme, and Undo clears it', () => {
  const s = memory();
  accept(s, 3, 'test', 10, 'Cara', 'one job', 100);
  assert.equal(stillOk(acceptedOf(s, 3).test, 15), true);
  assert.equal(stillOk(acceptedOf(s, 3).test, 16), false);
  assert.equal(stillOk(acceptedOf(s, 3).build, 6), false, 'another job was never accepted');
  assert.deepEqual(acceptedOf(s, 7), {}, 'another scheme has none');
  unaccept(s, 3, 'test');
  assert.deepEqual(acceptedOf(s, 3), {});
  assert.equal(s.kept.size, 0);
});

test("Peek Auras' test is marked once from Cara's quote, and an Undo is not redone", () => {
  const s = memory();
  seedPeekTest(s, 5);
  assert.equal(acceptedOf(s, 3).test.size, 14);
  assert.match(acceptedOf(s, 3).test.why!, /only worth doing if we can make the overall/);
  assert.deepEqual(acceptedOf(s, 7), {});
  unaccept(s, 3, 'test');
  seedPeekTest(s, 6);
  assert.deepEqual(acceptedOf(s, 3), {}, 'seeded once');
});

test("ci_accept_oversize is on a Taskmaster's tool list and not a minion's", () => {
  const tmp = mkdtempSync(join(tmpdir(), 'accept-'));
  const tools = (role: string): string[] => {
    const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n';
    const r = spawnSync(process.execPath, ['src/mcp.ts'], { input, encoding: 'utf8', env: { ...process.env, COORDINATOR_ROLE: role, COORDINATOR_PROJECT: '1', COORDINATOR_TICKET: '1', COORDINATOR_APP_INSTRUCTIONS: '', TMPDIR: tmp } });
    return JSON.parse(r.stdout.split('\n')[0]).result.tools.map((t: { name: string }) => t.name);
  };
  try {
    assert.ok(tools('coordinator').includes('ci_accept_oversize'));
    assert.ok(!tools('thread').includes('ci_accept_oversize'));
  } finally {
    rmSync(tmp, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});
