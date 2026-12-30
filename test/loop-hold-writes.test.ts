// #3156: a PC's beat timeout and the steps' ratio ran on the server's thread, where a slow disk held everyone.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, mock, test } from 'node:test';
import { Store } from '../src/db.ts';
import { type Writer, writeOffThread } from '../src/db-writer.ts';
import { MachineRelay } from '../src/machines.ts';
import { TurnProgress } from '../src/turn-progress.ts';
import { STEP_RATIO } from '../src/db-rows.ts';
import { until } from './wait.ts';

const tmp = mkdtempSync(join(tmpdir(), 'loop-hold-'));
const writers: Writer[] = [];
after(async () => {
  for (const w of writers) await w.stop();
  rmSync(tmp, { recursive: true, force: true });
});
const stream = () => {
  const res = new EventEmitter() as EventEmitter & ServerResponse;
  Object.assign(res, { writableLength: 0, writeHead() {}, write: () => true, end: () => res.emit('close') });
  return res;
};

test('a PC connecting, going quiet and reporting never waits for the disk', async () => {
  const store = new Store(join(tmp, 'a.db'));
  const w = writeOffThread(store, { delayMs: 300, readWaitMs: 0 })!; // reads never wait: what is left is a write's;
  writers.push(w);
  const owner = store.createUser({ name: 'Cara', login: 'cara' }).id;
  const box = store.createMachine('box', 'x', 'Cara', owner);
  w.drain();
  const relay = new MachineRelay(store, () => {});
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: Date.now() });
  relay.connectAgent(box, stream(), { host: 'h', command: '' });
  relay.beat(box);
  w.drain();
  store.setSetting('queued', 1); // a write on the server's thread would now have to wait this one out
  const waited = w.waited();
  relay.connectAgent(store.getMachine(box.id)!, stream(), { host: 'h', command: "godot-ai (from Claude Code's config)" });
  relay.beat(box);
  const info = relay.setInfo(store.getMachine(box.id)!, { v: 2, found: [{ name: 'godot-ai' }], jobs: { folders: [], max_limit_h: 12, gpu: true }, report: { os: 'linux', disk_free_gb: 5 } });
  mock.timers.tick(10 * 60_000); // no beats: the ping timer drops it
  mock.timers.reset();
  await info;
  assert.equal(relay.isOnline(box.id), false, 'the timer dropped it');
  assert.equal(Math.round(w.waited() - waited), 0, "the server's thread waited for the writes");
  w.drain();
  const saved = store.getMachine(box.id)!;
  assert.ok(saved.last_seen_at && saved.report && saved.jobs && saved.mcp_kind && store.machineRoles(box.id).some((r) => r.role === 'tools' && r.caps.ticks), 'and they were still saved');
});

test("the steps' ratio is read off the server's thread", async () => {
  const store = new Store(join(tmp, 'b.db'));
  const p = store.createProject('p', null).id;
  const t = store.createTicket({ project_id: p, title: 'a', permission_mode: 'default', created_by: 'Cara' }).id;
  store.addStepTimes(
    t,
    Array.from({ length: STEP_RATIO.least }, (_, i) => ({ id: String(i), subject: 's', estimate: 10, startedAt: i, finishedAt: i, work: 5 * 60_000, model: null })),
    null,
  );
  const progress = new TurnProgress({ store, emit: () => ({ created_at: 0 }), broadcastTicket: () => {} });
  const read = mock.method(store, 'stepRatio');
  assert.equal(progress.stepRatio(p), 1, 'what it has so far');
  await until('the ratio arrives', () => progress.stepRatio(p) === 0.5);
  assert.equal(read.mock.callCount(), 0, 'never on this thread');
});
