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

test("an open PR whose minion asked one person for the go waits on that person's go, with the card's link (#2339)", () => {
  const { store, p, t, change } = scheme();
  const e = store.addEvent(t.id, 'question', { id: 'q1', to: 'alex', kind: 'merge', questions: [{ question: 'Ship it?', options: [{ label: 'Ship It' }, { label: 'Hold' }] }] });
  const w = change().waitsOn!;
  assert.deepEqual({ on: w.on, who: w.who, chip: w.chip, next: w.next, card: w.card, detail: w.detail }, { on: 'person', who: 'alex', chip: "Waits on alex's go", next: 'open the Ship It card', card: `#/p/${p.id}/t/${t.number}?e=${e.id}`, detail: 'PR #265' });
  assert.equal(change().waitingOn, 'PR #265 waits for a go to ship', 'the old sentence is its why');
});

test('a PR at its go with no Ship It card yet says to ask its minion for one, and links its chat', () => {
  const { p, t, change } = scheme();
  const w = change().waitsOn!;
  assert.deepEqual([w.on, w.chip, w.next, w.card, w.page], ['person', 'Waits for a go', `No Ship It card yet: ask #${t.number} for one`, undefined, { label: `open #${t.number}`, href: `#/p/${p.id}/t/${t.number}` }]);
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
  assert.equal(change().waitsOn?.on, 'person', 'cleared, the go is what it waits on again');
});

test('the release readers send a structured wait with every sentence: no bare waitingOn left (#2339)', () => {
  for (const f of ['src/release-readers.ts', 'src/release-prs.ts', 'src/releases.ts']) {
    const src = readFileSync(join(import.meta.dirname, '..', f), 'utf8');
    const bare = src.split('\n').filter((l) => /\bwaitingOn: (?!null\b|string\b)/.test(l));
    assert.deepEqual(bare, [], `${f} sets waitingOn without waiting(...)`);
  }
});
