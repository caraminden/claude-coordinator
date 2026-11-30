// The one ask call's build path (Plot 13 S7, src/routes/sched-ask.ts): perigee's book answers placed, waiting or off as
// one answer; a deadline refuses and takes the job out of the line; another asker's key answers as if it didn't exist.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import type { HeavyAnswer, HeavyAsk } from '../src/heavy-book.ts';
import type { App } from '../src/http.ts';
import { askBuild, gpuAnswer, leaseBuild, type Asker } from '../src/routes/sched-ask.ts';
import { tempRoot } from './helpers.ts';

const tmp = tempRoot('sched-ask-');
after(() => tmp.teardown());
const store = new Store(join(tmp.dir, 'coordinator.db'));
const scheme = store.createProject('Citadel', null);
const t1 = store.createTicket({ project_id: scheme.id, kind: 'ticket', title: 'one', permission_mode: 'default', created_by: 'Cara' });
const t2 = store.createTicket({ project_id: scheme.id, kind: 'ticket', title: 'two', permission_mode: 'default', created_by: 'Cara' });
const asker = (t: typeof t1): Asker => ({ scheme, ticket: { ...t, cwd: tmp.dir }, contraption: null, person: null, who: `#${t.number} ${t.title}` });

let next: HeavyAnswer = { state: 'off' };
const asks: HeavyAsk[] = [];
const ended: string[] = [];
const heavyBook = {
  ask: (a: HeavyAsk) => (asks.push(a), next),
  renew: () => true,
  end: (key: string) => void ended.push(key),
};
const app: Pick<App, 'store' | 'heavyBook'> = { store, heavyBook };

test('a build answers as perigee booked it, and the asker is derived, never passed', () => {
  next = { state: 'off' };
  assert.equal(askBuild(app, asker(t1), { what: 'npm test' }, null).state, 'off');
  next = { state: 'placed', key: 'heavy-a' };
  assert.deepEqual(askBuild(app, asker(t1), { what: 'npm test', urgent: true }, null), { state: 'placed', kind: 'build', key: 'heavy-a', place: 'perigee', why: null });
  assert.deepEqual([asks.at(-1)!.ticket, asks.at(-1)!.who], [t1.id, `#${t1.number} one`]);
  assert.equal('urgent' in asks.at(-1)!, false, 'a caller cannot talk itself up the line');
  next = { state: 'waiting', key: 'heavy-b', why: 'room on perigee: 2 of 4 threads free' };
  assert.deepEqual(askBuild(app, asker(t1), { what: 'npm test' }, null), { state: 'waiting', kind: 'build', key: 'heavy-b', place: 'perigee', why: 'room on perigee: 2 of 4 threads free' });
});

test('a build still waiting at its deadline is refused and leaves the line; one not yet past it waits', () => {
  next = { state: 'waiting', key: 'heavy-c', why: 'no room' };
  assert.equal(askBuild(app, asker(t1), { what: 'x' }, Date.now() + 60_000).state, 'waiting');
  assert.deepEqual(ended, []);
  const late = askBuild(app, asker(t1), { what: 'x' }, Date.now() - 1);
  assert.deepEqual([late.state, late.why], ['refused', 'still waiting at its deadline (no room)']);
  assert.deepEqual(ended, ['heavy-c']);
  // Asked again past its deadline: it leaves the line before perigee's book could place it.
  const n = asks.length;
  next = { state: 'placed', key: 'heavy-d' };
  assert.deepEqual([askBuild(app, asker(t1), { what: 'x', key: 'heavy-d' }, Date.now() - 1).state, asks.length], ['refused', n]);
  assert.deepEqual(ended, ['heavy-c', 'heavy-d']);
});

test("another minion's build answers as if it didn't exist: it can't renew or end it", () => {
  store.bookJobs([{ kind: 'build', key: 'heavy-own', project_id: scheme.id, ticket_id: t1.id, asked_at: Date.now() }]);
  assert.throws(() => leaseBuild(app, asker(t2), { do: 'end', key: 'heavy-own' }), /No such job/);
  assert.throws(() => askBuild(app, asker(t2), { what: 'x', key: 'heavy-own' }, null), /No such job/);
  assert.deepEqual(leaseBuild(app, asker(t1), { do: 'renew', key: 'heavy-own' }), { ok: true });
});

test("a GPU job's states read as the one answer", () => {
  const v = { id: 7, machine: 'josh-gpu', waits: null, error: null };
  assert.equal(gpuAnswer({ ...v, state: 'queued' }).why, 'next in its line');
  assert.equal(gpuAnswer({ ...v, state: 'running' }).state, 'placed');
  assert.deepEqual([gpuAnswer({ ...v, state: 'refused', error: 'the owner said no' }).state, gpuAnswer({ ...v, state: 'refused', error: 'the owner said no' }).why], ['refused', 'the owner said no']);
});

test("an app's build is booked under its title, so a renewal that leaves out who it was for still finds it", () => {
  const c = { id: 3, title: 'Mandate' } as Asker['contraption'];
  const forCara: Asker = { scheme, ticket: null, contraption: c, person: 1, who: 'Mandate for Cara' };
  next = { state: 'waiting', key: 'heavy-app', why: 'no room' };
  askBuild(app, forCara, { what: 'cargo build' }, null);
  assert.equal(asks.at(-1)!.who, 'Mandate');
  store.bookJobs([{ kind: 'build', key: 'heavy-app', project_id: scheme.id, asker: 'Mandate', asked_at: Date.now() }]);
  assert.deepEqual(leaseBuild(app, { ...forCara, person: null, who: 'Mandate' }, { do: 'renew', key: 'heavy-app' }), { ok: true });
  assert.throws(() => leaseBuild(app, { ...forCara, contraption: { id: 4, title: 'Other' } as Asker['contraption'], who: 'Other' }, { do: 'end', key: 'heavy-app' }), /No such job/);
});
