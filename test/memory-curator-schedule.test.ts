// The weekly memory curator (#1111, kit/schedules/memory-curator.md): every scheme gets it once, a run is skipped free
// when the scheme has no notes or last week's tidy still waits, and a run's brief names the folder propose_memory checks.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import { ScheduledRuns } from '../src/schedules.ts';
import { addMemoryCurator, addMemoryCurators } from '../src/standard-audits.ts';

const root = mkdtempSync(join(tmpdir(), 'memory-curator-schedule-'));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const fresh = () => new Store(join(root, `db-${++n}.sqlite`));
const curators = (store: Store, project: number) => store.schedules.list(project).filter((s) => s.template === 'memory-curator');

test('every scheme gets the curator at boot or when it is made, staggered', () => {
  const store = fresh();
  const a = store.createProject('Alpha', null);
  const b = store.createProject('Beta', null);
  const lines = addMemoryCurators(store, '/data');
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^Beta: added "Memory curator" \(/);
  assert.equal(curators(store, a.id).length, 1);
  assert.match(curators(store, b.id)[0].brief, /Weekly memory tidy for Beta/);
  assert.notEqual(curators(store, a.id)[0].cron, curators(store, b.id)[0].cron, 'staggered');
  const c = store.createProject('Gamma', null);
  assert.match(addMemoryCurator(store, '/data', c.id)!, /^Gamma: added/);
});

test('a run is skipped free with no notes, runs over a tidy still waiting (#2891), and its brief names the folder', async () => {
  const store = fresh();
  const p = store.createProject('Delta', null);
  const made: number[] = [];
  const sent: string[] = [];
  let target: { dir: string; notes: number } | null = null;
  const runs = new ScheduledRuns({
    store,
    newMinion: async (project, m, by) => {
      const t = store.createTicket({ project_id: project.id, title: m.title, permission_mode: 'bypassPermissions', created_by: by });
      made.push(t.id);
      return { id: t.id, number: t.number! };
    },
    runner: { emit: () => {}, send: (_id: number, _by: string, text: string) => sent.push(text), limitWait: () => null, netWait: () => null, killWait: () => null, failWait: () => null } as any,
    broadcast: () => {},
    by: 'Citadel',
    dataDir: '/data',
    memoryTarget: async () => target,
  });
  const s = store.schedules.create({ project_id: p.id, name: 'Memory curator', cron: '* * * * *', brief: '', type: 'chore', template: 'memory-curator', created_by: 'Cara' });
  const due = () => store.db.prepare('UPDATE schedules SET next_run_at = ? WHERE id = ?').run(Date.now() - 1000, s.id);

  due();
  await runs.runDue();
  assert.deepEqual(made, [], 'no folder: no minion');
  assert.match(store.schedules.get(s.id)!.last_skip!, /no memory notes to tidy/);

  target = { dir: '/home/x/.claude/projects/-repo/memory', notes: 0 };
  due();
  await runs.runDue();
  assert.deepEqual(made, [], 'an empty folder: no minion');

  const old = store.createTicket({ project_id: p.id, title: 'Last week', permission_mode: 'bypassPermissions', created_by: 'Citadel' });
  store.schedules.ran(s.id, { ticketId: old.id }); // last week's run, whose card is still open
  const { proposal } = store.memoryProposals.create({ project_id: p.id, ticket_id: old.id, folder: 'f', changes: [] });
  store.addEvent(old.id, 'plan', { id: 'm', status: 'pending', summary: 'Memory tidy', plan: '', memory: { proposal: proposal.id, project: p.id, counts: '4 deletes', applied: '' } });
  assert.equal(store.openCardsOfRuns(s.id).length, 1);
  target = { dir: '/home/x/.claude/projects/-repo/memory', notes: 12 };
  due();
  await runs.runDue();
  assert.equal(made.length, 1, "last week's tidy still waits: this run goes, and its tidy will replace that card");
  assert.match(sent[0], /The folder is \/home\/x\/\.claude\/projects\/-repo\/memory: the minions' notes/);
  assert.match(sent[0], /The Taskmaster's own notes are in its taskmaster\/ folder inside it/, 'the run sorts both folders (#2652)');
});
