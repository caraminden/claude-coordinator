import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import type { PrSnapshot } from '../src/github.ts';
import { PrsInFlight } from '../src/release-prs.ts';
import { shipPrepKey, shipPrepRow } from '../src/waits-on.ts';

const root = mkdtempSync(join(tmpdir(), 'waits-on-'));
// timing-ok: own temp dir
after(() => rmSync(root, { recursive: true, force: true }));

function scheme() {
  const store = new Store(join(root, `w-${Math.random().toString(36).slice(2)}.db`));
  const p = store.createProject('Peek', 'https://github.com/o/peek');
  const t = store.createTicket({ project_id: p.id, title: 'Fog of war', permission_mode: 'default', created_by: 'Josh' });
  store.setTicketDir(t.id, '/w', `ticket/${t.number}-fog`);
  const pr: PrSnapshot = { number: 265, url: '', state: 'OPEN', headSha: 'x', closedAt: null, closedBy: null, checks: [{ name: 'test', status: 'passed', url: null }], remarks: [] };
  const change = (snap: PrSnapshot = pr) => new PrsInFlight({ store, pr: () => snap, now: () => 1000 }).changes(p.id)[0];
  return { store, p, t: store.getTicket(t.id)!, pr, change };
}

test("a PR that only waits for a person's go is no release change, with a Ship It card or none, and leaves its target as it was", () => {
  // Cara, 2026-11-28: "I think things waiting for "ship it" shouldnt show up in releases". Its go is asked on the card.
  const { store, p, t, pr } = scheme();
  const inFlight = new PrsInFlight({ store, pr: () => pr, now: () => 1000 });
  assert.deepEqual(inFlight.changes(p.id), [], 'no Ship It card yet');
  store.addEvent(t.id, 'question', { id: 'q1', to: 'alex', kind: 'merge', questions: [{ question: 'Ship it?', options: [{ label: 'Ship It' }, { label: 'Hold' }] }] });
  assert.deepEqual(inFlight.changes(p.id), [], 'with a Ship It card to one person');
  const target = { id: 'ci:windows:release', projectId: p.id, name: 'Windows', kind: 'ci', link: null };
  const idle = { target, current: null, next: null, line: [], recent: [] };
  const next = { number: 2, link: null, stage: 'build', since: 1, usual: null, waitingOn: null, text: 'building', eta: null, stages: [{ name: 'build', usual: null }], changes: [] };
  const building = { target, current: null, next, line: [], recent: [] };
  inFlight.attach([idle]);
  assert.equal(idle.next, null, 'a target with nothing else in flight shows no next release');
  inFlight.attach([building]);
  assert.equal(building.next, next, 'one with its own release in flight keeps it as it was: no Ship stage, no change');
});

test('failed checks wait on the minion fixing them, and queued checks on a runner, with nothing to do', () => {
  const { p, t, pr, change } = scheme();
  const failed = change({ ...pr, checks: [{ name: 'test', status: 'failed', url: null }] }).waitsOn!;
  assert.deepEqual([failed.on, failed.who, failed.chip, failed.next], ['minion', `#${t.number}`, `#${t.number} is fixing its checks`, `Nothing to do: #${t.number} fixes them and pushes again`]);
  const queued = change({ ...pr, checks: [{ name: 'test', status: 'pending', queued: true, url: null }] }).waitsOn!;
  assert.deepEqual([queued.on, queued.chip, queued.next, queued.page?.href], ['runner', 'Waits for a runner', 'Nothing to do: its checks start by themselves when one frees', `#/p/${p.id}/ci`]);
});

test("a go handed to the minion makes the PR's wait and the minion's row say it prepares the ship, over the card", () => {
  const { store, t, pr, change } = scheme();
  store.addEvent(t.id, 'question', { id: 'q1', kind: 'merge', questions: [{ question: 'Ship it?', options: [{ label: 'Ship It' }] }] });
  store.setSetting(shipPrepKey(t.id), { by: 'Cara', at: 500, note: 'needs a go' });
  const w = change().waitsOn!;
  assert.deepEqual([w.on, w.since, w.chip, w.next], ['minion', 500, `#${t.number} is preparing the ship`, 'Go received from Cara · rebasing and re-testing, then it ships by itself']);
  const { page, ...same } = w;
  assert.deepEqual(page, { label: `watch #${t.number}`, href: `#/p/${t.project_id}/t/${t.number}` });
  assert.deepEqual(shipPrepRow(store, t), { wait: same, note: 'needs a go' }, 'the row and the release say the same; the row needs no link to itself');
  const rebased = change({ ...pr, checks: [{ name: 'test', status: 'pending', queued: true, url: null }] });
  assert.deepEqual([rebased.stage, rebased.waitsOn?.chip], ['checks', `#${t.number} is preparing the ship`], 'its re-run checks after a rebase still read as preparing');
  assert.equal(change({ ...pr, checks: [{ name: 'test', status: 'failed', url: null }] }).waitsOn?.chip, `#${t.number} is fixing its checks`, 'failed checks say so over the go');
  store.deleteSetting(shipPrepKey(t.id));
  assert.equal(shipPrepRow(store, t), null);
  assert.equal(change(), undefined, 'cleared, it only waits for its go again: no release change');
});

test('the release readers send a structured wait with every sentence: no bare waitingOn left (#2339)', () => {
  for (const f of ['src/release-readers.ts', 'src/release-prs.ts', 'src/releases.ts']) {
    const src = readFileSync(join(import.meta.dirname, '..', f), 'utf8');
    const bare = src.split('\n').filter((l) => /\bwaitingOn: (?!null\b|string\b)/.test(l));
    assert.deepEqual(bare, [], `${f} sets waitingOn without waiting(...)`);
  }
});

test('a dismissed minion opened again starts its PR stage afresh, though the poll reads open minions only (#2869)', () => {
  const { store, p, t, pr } = scheme();
  let now = 1000;
  const failed: PrSnapshot = { ...pr, checks: [{ name: 'test', status: 'failed', url: null }] };
  const inFlight = new PrsInFlight({ store, pr: () => failed, now: () => now });
  assert.equal(inFlight.changes(p.id)[0].since, 1000);
  store.updateTicket(t.id, { status: 'closed' });
  now = 2000;
  assert.deepEqual(inFlight.changes(p.id), []);
  store.updateTicket(t.id, { status: 'idle' });
  now = 3000;
  assert.equal(inFlight.changes(p.id)[0].since, 3000);
});
