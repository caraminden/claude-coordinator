#!/usr/bin/env node
// One day replayed through the scheduler (Plot 13 S1, src/scheduler.ts place() by src/sched-watch.ts simulate()): the
// day's real minion turns and CI jobs, each asked when it really started (a turn: where it ran and how long it waited
// was not recorded before the books) or was first seen (a CI job), running as long as it really ran, on the places as
// the database has them now. Prints what it would have done instead as JSON. Read-only; tools/pool-replay.ts is the pattern.
// Usage: node tools/sched-replay.ts <coordinator.db> <YYYY-MM-DD> [--perigee-turns N] [--perigee-threads N] [--turn-size N]
import { availableParallelism } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { dayBounds } from '../src/pc-meter.ts';
import { needsOf, percentile } from '../src/runner-pool.ts';
import { runsOf, simulate, type SimJob, sizeOf, WATCH, type WatchPlace } from '../src/sched-watch.ts';
import type { SchedJob } from '../src/books.ts';

const [file, day, ...rest] = process.argv.slice(2);
if (!file || !/^\d{4}-\d\d-\d\d$/.test(day ?? '')) {
  console.error('usage: node tools/sched-replay.ts <coordinator.db> <YYYY-MM-DD> [--perigee-turns N] [--perigee-threads N] [--turn-size N]');
  process.exit(2);
}
const opt = (name: string) => (rest.includes(`--${name}`) ? Number(rest[rest.indexOf(`--${name}`) + 1]) : null);
const db = new DatabaseSync(file, { readOnly: true });
const all = <T>(sql: string, ...args: (number | string)[]) => db.prepare(sql).all(...args) as T[];
const [from, to] = dayBounds(day);

// The places, as the database has them now: each machine's roles, the schemes each is lent to, its owner's limits.
const setting = <T>(key: string) => {
  const row = all<{ value: string }>('SELECT value FROM settings WHERE key = ?', key)[0];
  return row ? (JSON.parse(row.value) as T) : null;
};
const schemes = new Map(all<{ id: number; name: string }>('SELECT id, name FROM projects').map((p) => [p.id, p.name]));
const lentTo = (machine: number, role: string, caps: { every_scheme?: boolean }) => (caps.every_scheme ? ('all' as const) : all<{ project_id: number }>('SELECT project_id FROM machine_role_projects WHERE machine_id = ? AND role = ?', machine, role).map((r) => r.project_id));
const places: WatchPlace[] = [
  {
    ...{ id: 'perigee', type: 'perigee', name: 'perigee', os: ['linux'], threads: opt('perigee-threads') ?? availableParallelism() },
    takes: { turn: { schemes: 'all', jobs: opt('perigee-turns') ?? setting<{ size: number }>('turn-pool')?.size ?? 4 }, ci: { schemes: 'all' } },
  },
];
for (const m of all<{ id: number; name: string; owner_id: number | null; report: string | null; vm_of: number | null; priority: number | null }>('SELECT id, name, owner_id, report, vm_of, priority FROM machines WHERE owner_id IS NOT NULL')) {
  const takes: WatchPlace['takes'] = {};
  for (const r of all<{ role: string; caps: string }>('SELECT role, caps FROM machine_roles WHERE machine_id = ? AND "on" = 1', m.id)) {
    const caps = JSON.parse(r.caps) as { workers?: number | null; threads?: number | null; every_scheme?: boolean };
    const threads = caps.threads == null ? {} : { threads: caps.threads };
    if (r.role === 'ci') takes.ci = { schemes: lentTo(m.id, 'ci', caps), ...threads };
    // The most turns there: the owner's cap, else the turn line's Auto size as it stands.
    if (r.role === 'turns') takes.turn = { schemes: lentTo(m.id, 'turns', caps), jobs: caps.workers ?? setting<{ size: number }>(`turn-pool:${m.id}`)?.size ?? 3, ...threads };
  }
  const threads = (JSON.parse(m.report ?? '{}') as { threads?: number }).threads;
  if (Object.keys(takes).length && threads) places.push({ id: `m${m.id}`, type: 'machine', name: m.name, owner: m.owner_id, priority: m.priority, session: m.vm_of !== null, vm: m.vm_of !== null, ...(m.vm_of === null ? {} : { host: `m${m.vm_of}` }), takes, threads });
}

// A turn's size: what the books measured for its scheme (S0), else SCHED.sizes.turn.
const runs = runsOf(all<Pick<SchedJob, 'kind' | 'project_id' | 'label' | 'cores'>>('SELECT kind, project_id, label, cores FROM sched_jobs WHERE ended_at >= ? AND cores IS NOT NULL ORDER BY ended_at DESC', Date.now() - WATCH.sizesBackMs));
const turnSize = (scheme: number) => opt('turn-size') ?? sizeOf({ kind: 'turn', project_id: scheme, label: null }, runs);

const jobs: SimJob[] = [];
const turns = all<{ id: number; ended_at: number; duration_ms: number; project_id: number; person_id: number | null; kind: string; keepalive: number | null }>(
  'SELECT t.id, t.ended_at, t.duration_ms, k.project_id, k.person_id, k.kind, t.keepalive FROM turns t JOIN tickets k ON k.id = t.ticket_id WHERE t.ended_at - t.duration_ms >= ? AND t.ended_at - t.duration_ms < ? AND t.duration_ms > 0',
  from,
  to,
);
for (const t of turns)
  jobs.push({
    // A Taskmaster's turn and a keepalive take no worker.
    ask: { kind: 'turn', key: String(t.id), scheme: t.project_id, asker: { person: t.person_id }, since: t.ended_at - t.duration_ms, size: turnSize(t.project_id), exempt: t.kind === 'coordinator' || !!t.keepalive },
    runMs: t.duration_ms,
  });
const ci = all<{ repo: string; job_id: number; project_id: number; labels: string; size: number; ship: number; first_seen: number; started_at: number | null; ended_at: number | null; ran_on: number | null }>(
  'SELECT repo, job_id, project_id, labels, size, ship, first_seen, started_at, ended_at, ran_on FROM pool_jobs WHERE first_seen >= ? AND first_seen < ? AND started_at IS NOT NULL AND ended_at IS NOT NULL',
  from,
  to,
);
for (const j of ci) {
  const n = needsOf(JSON.parse(j.labels) as string[], schemes.get(j.project_id) ?? '');
  jobs.push({ ask: { kind: 'ci', key: `${j.repo}#${j.job_id}`, scheme: j.project_id, asker: { ship: !!j.ship }, needs: { os: n.os, screen: n.session }, size: j.size, since: j.first_seen, seq: j.job_id }, runMs: Math.max(1, j.ended_at! - j.started_at!) });
}
db.close();

const out = simulate(jobs, places, to + 6 * 3_600_000);
const name = (id: string | null) => places.find((p) => p.id === id)?.name ?? id ?? 'nowhere';
const stats = (kind: 'turn' | 'ci') => {
  const mine = out.jobs.filter((j) => j.kind === kind && !jobs.find((x) => x.ask.kind === kind && x.ask.key === j.key)!.ask.exempt);
  const waits = mine.filter((j) => j.started !== null).map((j) => j.started! - j.asked);
  const where: Record<string, number> = {};
  for (const j of mine) where[j.started === null ? `never: ${j.why}` : name(j.place)] = (where[j.started === null ? `never: ${j.why}` : name(j.place)] ?? 0) + 1;
  return { jobs: mine.length, where, waited: waits.filter((w) => w > 0).length, waitSec: { median: (percentile(waits, 0.5) ?? 0) / 1000, p90: (percentile(waits, 0.9) ?? 0) / 1000, most: Math.max(0, ...waits) / 1000 } };
};
/** The most of `spans` open at once. */
const peak = (spans: readonly [number, number][]) => {
  const marks = spans
    .flatMap(
      ([a, b]) =>
        [
          [a, 1],
          [b, -1],
        ] as [number, number][],
    )
    .sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let n = 0;
  return Math.max(0, ...marks.map(([, d]) => (n += d)));
};
const real = {
  // Where each turn ran was not recorded: this is every place together.
  turnsAtOnce: peak(turns.filter((t) => t.kind !== 'coordinator' && !t.keepalive).map((t) => [t.ended_at - t.duration_ms, t.ended_at])),
  ciWaitSec: {
    median:
      (percentile(
        ci.map((j) => j.started_at! - j.first_seen),
        0.5,
      ) ?? 0) / 1000,
    p90:
      (percentile(
        ci.map((j) => j.started_at! - j.first_seen),
        0.9,
      ) ?? 0) / 1000,
  },
  ciAtOnce: Object.fromEntries([...new Set(ci.map((j) => j.ran_on))].map((m) => [m === null ? 'not on a machine' : name(`m${m}`), peak(ci.filter((j) => j.ran_on === m).map((j) => [j.started_at!, j.ended_at!]))])),
};
const sizes = [...new Set(jobs.filter((j) => j.ask.kind === 'turn').map((j) => j.ask.size!))].sort((a, b) => a - b);
console.log(
  JSON.stringify(
    {
      day,
      places: places.map((p) => ({ name: p.name, threads: p.threads, turns: p.takes.turn?.jobs ?? null, turnThreads: p.takes.turn?.threads ?? null, ci: !!p.takes.ci })),
      turnSizes: sizes,
      replay: { turns: stats('turn'), ci: stats('ci'), mostAtOnce: Object.fromEntries(Object.entries(out.peaks).map(([id, v]) => [name(id), v])) },
      real,
    },
    null,
    1,
  ),
);
