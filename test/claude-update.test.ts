// Keeping the server's Claude Code current (#2772, src/claude-update.ts): it updates when npm has a newer release, and a
// version left more than 7 days behind reaches the Taskmaster once a week and the standing checks.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BEHIND_MS, behindSince, CLAUDE_UPDATE_KEY, updateClaude, type ClaudeUpdateDeps } from '../src/claude-update.ts';
import { Store } from '../src/db.ts';
import { runChecks } from '../src/standing-checks.ts';

const DAY = 24 * 3600_000;
const NOW = Date.parse('2026-12-21T12:00:00Z');
const at = (ago: number) => new Date(NOW - ago).toISOString();
const releases = { latest: '2.1.354', time: { created: at(900 * DAY), '2.1.347': at(20 * DAY), '2.1.348': at(9 * DAY), '2.1.354': at(DAY), '2.2.0-next.1': at(30 * DAY), '2.1.355': at(30 * DAY) } };

function fake(o: { updates?: boolean; native?: boolean; releases?: ClaudeUpdateDeps['releases']; now?: number } = {}) {
  const store = new Store(':memory:');
  let version = '2.1.347';
  const ran: string[] = [];
  const told: string[] = [];
  const deps: ClaudeUpdateDeps = {
    store,
    claudeBin: 'claude',
    now: () => o.now ?? NOW,
    releases: o.releases ?? (async () => releases),
    native: async () => o.native ?? true,
    turnVersion: async (installed) => installed,
    run: async (args) => {
      ran.push(args.join(' '));
      if (args[0] !== 'update') return `${version} (Claude Code)\n`;
      if (o.updates === false) throw new Error('claude update failed: disk full');
      version = '2.1.354';
      return 'ok';
    },
    tell: async (t) => void told.push(t),
  };
  return { store, deps, ran, told };
}
const found = (store: Store, now: number) => runChecks({ db: store.db, dataDir: '/nonexistent', now, snap: { at: now, queued: {}, appTurns: [], procs: [] }, integrity: false }).filter((f) => f.check === 'claude-current');

test('behindSince is the oldest release newer than the installed one, up to latest', () => {
  assert.equal(behindSince('2.1.347', releases), NOW - 9 * DAY);
  assert.equal(behindSince('2.1.348', releases), NOW - DAY);
  assert.equal(behindSince('2.1.354', releases), null);
});

test('a newer release is installed, and nobody is told', async () => {
  const f = fake();
  const s = await updateClaude(f.deps);
  assert.deepEqual(f.ran, ['--version', 'update', '--version']);
  assert.equal(s.installed, '2.1.354');
  assert.equal(s.behindSince, null);
  assert.deepEqual(f.told, []);
  assert.deepEqual(found(f.store, NOW), []);
});

test('a current install runs no update', async () => {
  const f = fake();
  await updateClaude(f.deps);
  f.ran.length = 0;
  await updateClaude(f.deps);
  assert.deepEqual(f.ran, ['--version']);
});

test('turns held on an older version by a bad mark count as behind', async () => {
  const f = fake();
  const s = await updateClaude({ ...f.deps, turnVersion: async () => '2.1.347' });
  assert.equal(s.installed, '2.1.354');
  assert.equal(s.behindSince, NOW - 9 * DAY);
  assert.equal(f.told.length, 1);
});

test('a registry answer without the newest date is a failed check', async () => {
  const f = fake();
  const s = await updateClaude({ ...f.deps, releases: async () => ({ latest: '2.1.354', time: {} }) });
  assert.match(s.error ?? '', /no publish date/);
  assert.deepEqual(f.ran, ['--version']);
});

test('an update that fails, 9 days behind, is told once and shows in the standing checks', async () => {
  const f = fake({ updates: false });
  await updateClaude(f.deps);
  await updateClaude(f.deps);
  assert.equal(f.told.length, 1);
  assert.match(f.told[0], /2\.1\.347, 9 days behind .*2\.1\.354.*disk full/);
  assert.match(found(f.store, NOW)[0].text, /9 days behind/);
  await updateClaude({ ...f.deps, now: () => NOW + BEHIND_MS + DAY });
  assert.equal(f.told.length, 2);
});

test('an install claude update cannot replace is left alone and reported', async () => {
  const f = fake({ native: false });
  await updateClaude(f.deps);
  assert.deepEqual(f.ran, ['--version']);
  assert.equal(f.told.length, 1);
});

test('npm unreadable for over 7 days is told; a short outage is not', async () => {
  const f = fake();
  await updateClaude(f.deps);
  const down = async () => Promise.reject(new Error('npm answered 503'));
  await updateClaude({ ...f.deps, releases: down, now: () => NOW + DAY });
  assert.deepEqual(f.told, []);
  await updateClaude({ ...f.deps, releases: down, now: () => NOW + 8 * DAY });
  assert.match(f.told[0], /hasn't been checked .*8 days.*503/);
  assert.equal((f.store.getSetting(CLAUDE_UPDATE_KEY) as { installed: string }).installed, '2.1.354');
});
