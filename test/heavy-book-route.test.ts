// Perigee in the scheduler (Plot 13 S5), end to end: a real server with the switch on writes citadel-heavy's switch
// file, and the real tools/citadel-heavy books its job there through the route, runs it and ends it, with one row.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Auth } from '../src/auth.ts';
import { Store } from '../src/db.ts';
import { PERIGEE_SWITCH } from '../src/heavy-book.ts';
import { bootServer, PASSWORD, SECRET, type Booted, tempRoot, until } from './helpers.ts';

const tmp = tempRoot('heavy-book-route-');
const data = join(tmp.dir, 'data');
mkdirSync(data, { recursive: true });
const store = new Store(join(data, 'coordinator.db'));
const scheme = store.createProject('Citadel', null);
const minion = store.createTicket({ project_id: scheme.id, kind: 'ticket', title: 'runs the suite', permission_mode: 'default', created_by: 'Cara' });
store.setSetting(PERIGEE_SWITCH, true);
const heavyDir = join(data, 'projects', '.heavy');
let srv: Booted;
before(async () => {
  srv = await bootServer({ root: tmp.dir });
});
after(async () => {
  if (srv) await srv.stop();
  await tmp.teardown();
});

test("switched on, citadel-heavy books its job on perigee through the server, and its history line ends that job's row", async () => {
  await until('the switch file', () => existsSync(join(heavyDir, 'sched-perigee')));
  const pressure = join(tmp.dir, 'pressure');
  writeFileSync(pressure, 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n');
  const env = {
    ...process.env,
    CITADEL_HEAVY_HELD: undefined,
    CITADEL_HEAVY_PRIORITY: undefined,
    CITADEL_HEAVY_DIR: heavyDir,
    CITADEL_HEAVY_PRESSURE: pressure,
    CITADEL_HEAVY_MEM_NEED: '0',
    CITADEL_MEM_ROOM_MB: undefined,
    CITADEL_HEAVY_HERE: '1',
    CITADEL_HEAVY_JUDGE: '0',
    CITADEL_HEAVY_CPUS: '0',
    CITADEL_HEAVY_NO_ELSEWHERE: '1',
    CITADEL_HEAVY_BOOK_POLL: '0.1',
    CITADEL_HEAVY_WHO: 'Citadel #1 (cara)',
    RUNNER_TEMP: undefined,
    GITHUB_ACTIONS: undefined,
    COORDINATOR_API: srv.base,
    COORDINATOR_TOKEN: new Auth(PASSWORD, SECRET).agentToken(minion.id),
    COORDINATOR_TICKET: String(minion.id),
  };
  const r = spawnSync(join(import.meta.dirname, '..', 'tools', 'citadel-heavy'), ['sh', '-c', 'exit 4'], { env, encoding: 'utf8', timeout: 120_000 });
  assert.equal(r.status, 4, r.stderr);
  assert.doesNotMatch(r.stderr, /didn't answer/, 'the server answered');
  const line = readFileSync(join(heavyDir, 'history'), 'utf8').trim().split('\n').at(-1)!.split('\t');
  const key = line[10]?.slice(2) ?? '';
  assert.match(line[10] ?? '', /^k:heavy-[0-9a-z-]+$/, line.join(' | '));
  const rows = new Store(join(data, 'coordinator.db')).schedJobs({ kind: 'build' }).filter((j) => j.key === key);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0]!.place, rows[0]!.ticket_id, rows[0]!.asker, rows[0]!.outcome], ['perigee', minion.id, 'Citadel #1 (cara)', 'exit 4']);
  assert.ok(rows[0]!.started_at !== null && rows[0]!.ended_at !== null);
});
