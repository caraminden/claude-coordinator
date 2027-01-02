// What each PC can take now (#2874, out of server.ts): the readings of a machine (its roles and lends, its agents, its
// owner's use, its load and disk) turned into the runner pool's PCs, the scheduler's places and the builds lane's whole-PC
// say. It decides nothing about which job goes where: that is place() in src/pool-place.ts and src/scheduler.ts. It lists
// what it reads, as ADR 0002's background jobs do; the server makes it and keeps the timers.
import { readScope } from './read-scope.ts';
import { lendsRole } from './access.ts';
import type { CiLoad } from './ci-load.ts';
import { ciSchemes } from './ci-runner.ts';
import { toolsOf } from './ci-tools.ts';
import type { Store } from './db.ts';
import { type PerigeeMeter, perigeeBuildThreads } from './heavy-book.ts';
import type { BuildPc } from './heavy-builds.ts';
import { machineOff } from './machine-fit.ts';
import { buildThreads } from './machine-jobs.ts';
import { storedReport } from './machine-join.ts';
import type { Has } from './machine-needs.ts';
import { type Role, setupFailed } from './machine-roles.ts';
import { isVm, type MachineRelay } from './machines.ts';
import { BUSY, busyShare, memNeedGb, type OwnerBusy, type OwnerUse } from './owner-busy.ts';
import { type DiskSaid, diskUse } from './pool-disk.ts';
import { type PcUse, POOL, type PoolLineJob, type PoolPc } from './pool-place.ts';
import { type CloudSwitches, cloudPlaces, githubPlace } from './sched-outside.ts';
import type { WatchPlace } from './sched-watch.ts';

export interface PoolSightDeps {
  /** Whole, as the lending rules take it (src/access.ts lendsRole). */
  store: Store;
  machines: Pick<MachineRelay, 'isOnline' | 'runnerHost' | 'runnerMsvc'>;
  /** Its removal began (src/machine-away.ts). */
  removing(id: number): boolean;
  load: Pick<CiLoad, 'fresh' | 'pcThreads' | 'runnerThreads' | 'tools'>;
  owner: Pick<OwnerBusy, 'look' | 'use'>;
  /** Citadel's disk there, as its agents last said. */
  disk(id: number): DiskSaid;
  /** The runner pool at its last look: its line, and when CI on a machine went quiet. */
  pool: { line(): readonly PoolLineJob[]; quietSince(id: number): number };
  /** The most turns at once there (the turn line's size). */
  turnSize(id?: number): number;
  /** The commands and paths it was found to have. */
  has(id: number): Has | null;
  now(): number;
}

/** perigee's own readings, for its place. */
export interface PerigeeSight {
  has: Has | null;
  threads: number;
  /** Measured live, the server's own share set aside first (spec section 9). */
  room: ReturnType<PerigeeMeter['room']>;
}

/** Places off Citadel's machines, switched on (Plot 13 S6): the people whose Claude login may run a cloud session. */
export interface OutsideSight {
  people: Parameters<typeof cloudPlaces>[0];
  switches: CloudSwitches;
}

/** The busy share a machine's new jobs stay under, as a field to spread; nothing while it isn't busy. */
const shareOf = (use: OwnerUse | null) => {
  const share = busyShare(use);
  return share === undefined ? {} : { share };
};

export function poolSight({ store, machines, removing, load, owner, disk, pool, turnSize, has, now }: PoolSightDeps) {
  /** Threads of the builds started on a machine too lately for a load reading to show them (#2333). */
  function buildsUnseen(id: number): number {
    const at = now();
    const lately = store.machineJobs({ machine: id, states: ['starting', 'running'] }, 50).filter((j) => j.go === 'builds' && at - (j.started_at ?? at) < POOL.unseenMs);
    return lately.reduce((a, j) => a + buildThreads(j), 0);
  }
  /** A PC's reading with the builds just started there, which it can't show yet, added to its use. */
  const withBuilds = (id: number, pc: PcUse | null): PcUse | null => pc && { ...pc, used: pc.used + buildsUnseen(id) };
  /** A machine's memory at its agent's newest fresh sample, in bytes; null: none fresh. */
  function pcMemory(id: number, windows: boolean): { total: number; free: number } | null {
    const s = load.fresh(id, windows ? 'windows' : 'linux');
    return s ? { total: s.mem_total, free: s.mem_free } : null;
  }

  /** A machine's whole-PC say on a build (#2333): its owner's pause or busy spell, and its CPU. */
  function buildPc(id: number, size: number): BuildPc {
    // Where CI is on the pool's pass feeds the owner-busy watch; a PC lending only builds is read again for this build's own memory.
    const ci = store.machineRoles(id).some((r) => r.role === 'ci' && r.on);
    const use = ci ? owner.use(id) : owner.look(id, size * BUSY.memPerThreadGb);
    // Only a runner agent sends the PC's readings: a Builds-only machine without one goes by the scheduler's books alone.
    const windows = !!machines.runnerHost(id, 'windows');
    return {
      off: machineOff({ removing: removing(id), links: { agent: machines.isOnline(id) }, use }, 'build'),
      ...shareOf(use),
      ...(windows || machines.runnerHost(id, 'linux') ? { use: load.pcThreads(id, now(), POOL.pcWindowMs, windows) } : {}),
    };
  }

  /** The machines lending CI, as the pool places on them (the meter replays with them too, src/pc-meter.ts). */
  function poolPcs(): PoolPc[] {
    const projects = store.listProjects();
    return store.listMachines().flatMap((m) => {
      const roles = store.machineRoles(m.id);
      const ci = roles.find((r) => r.role === 'ci');
      if (!ci?.on || m.owner_id === null) return [];
      const os = (['windows', 'linux'] as const).filter((o) => machines.runnerHost(m.id, o));
      const threads = storedReport(m)?.threads ?? 0;
      // Paused, or its owner busy (P4): the next job's memory need is that of the first waiting job of a scheme it lends to, at the last look.
      const lends = ciSchemes(store, m, projects, roles);
      const next = pool.line().find((j) => !j.starting && lends.includes(j.scheme));
      // shortcut: a job new since the last pass is checked against a plain CI job's need for that one pass; a per-job memory fit in place() is the upgrade.
      const look = owner.look(m.id, memNeedGb(next ?? { size: POOL.sizes.ci, measured: null }));
      const use = lends.length ? look : null;
      return [
        {
          id: m.id,
          name: m.name,
          priority: m.priority ?? null,
          // With no runner agent connected its OS isn't known: it is offline, which is the reason people read.
          os: os.length ? os : ['windows', 'linux'],
          // Only a test-box VM's session takes desktop jobs: on a person's own PC they draw on the screen in use (#2305).
          // shortcut: a session is taken as there while its agent is connected; the start's own refusal is the proof.
          // Nor one whose Windows screen failed its Set up: a desktop job draws on it (machine-roles.ts setupFailed).
          session: isVm(m) && os.includes('windows') && machines.isOnline(m.id) && !setupFailed(roles.find((r) => r.role === 'screen')!, 0, () => new Map()),
          // Run 46252154759 (2026-11-29): a VM whose session read false counted as a PC and took a build it couldn't link.
          vm: isVm(m),
          ...(m.vm_of == null ? {} : { host: m.vm_of }),
          schemes: lends,
          // What its Windows runner agent's MSVC probe last said (#2390): a Rust scheme's Windows builds skip a false.
          msvc: machines.runnerMsvc.get(m.id) ?? null,
          // Which of the CI tools its scheme can pick it found (#2576), MSVC's word among them: a picked one it lacks keeps that scheme's Windows jobs off.
          tools: toolsOf(load.tools.get(m.id), machines.runnerMsvc.get(m.id)),
          limit: Math.min(ci.caps.threads ?? threads, threads),
          cap: Math.min(ci.caps.threads ?? threads, threads),
          // Citadel's disk there (friends' PCs F3): under DISK.minFreeGb free, nothing starts; the card shows "41 of 60 GB".
          disk: diskUse(disk(m.id), ci.caps.disk_gb),
          // Being removed, offline, paused or stepping back (P4): the pool's reason for starting nothing here (src/machine-fit.ts).
          off: machineOff({ removing: removing(m.id), links: { runner: os.length > 0 }, use }, 'ci'),
          ...(os.length ? shareOf(use) : {}),
          hosts: os.map((o) => machines.runnerHost(m.id, o) ?? ''),
          use,
          // What its runners really use (#2333): the pool counts it where it is more than the books.
          cpu: load.runnerThreads(m.id),
          // The whole PC's (#2333): new jobs start only while it is under POOL.pcShare (BUSY.ciShare while its owner is busy); none before its first fresh sample.
          // On a test-box VM nobody sits at, running no turn or build of Citadel's, readings from before its CI went quiet are the ended job's own (#2363).
          pc: os.length ? withBuilds(m.id, load.pcThreads(m.id, now(), POOL.pcWindowMs, os.includes('windows'), isVm(m) && !store.machineJobs({ machine: m.id, states: ['starting', 'running'] }, 1).length ? pool.quietSince(m.id) : 0)) : undefined,
          // Its memory, for the model's memory line (#2544): the Windows agent's reading where it has one, as `pc` is read.
          mem: pcMemory(m.id, os.includes('windows')),
          // "Keep for me" (#2544): its owner's threads CI never plans into; the floor is the PC's, so a test-box VM keeps none (#2362).
          ...(isVm(m) || !ci.caps.keep_threads ? {} : { keep: ci.caps.keep_threads }),
        },
      ];
    });
  }
  /** The scheduler's places (Plot 13 S1): every place as it is now. `outside`: null while places off Citadel's machines are switched off. */
  function schedPlaces(perigee: PerigeeSight, outside: OutsideSight | null): WatchPlace[] {
    const projects = store.listProjects();
    const pcs = new Map(poolPcs().map((m) => [m.id, m]));
    const places: WatchPlace[] = [
      {
        id: 'perigee',
        type: 'perigee',
        name: 'perigee',
        os: ['linux'],
        has: perigee.has,
        threads: perigee.threads,
        ...perigee.room,
        // Builds take at most the CPUs citadel-heavy pins one to.
        takes: { turn: { schemes: 'all', jobs: turnSize() }, build: { schemes: 'all', threads: perigeeBuildThreads(perigee.threads, perigee.room.reserve) }, ci: { schemes: 'all' }, 'cloud-step': { schemes: 'all' } },
      },
    ];
    // Plot 13 S6, switched on: GitHub's runners take an account's GITHUB.jobs at once, and each person with a Claude login is a place of their own.
    // shortcut: GitHub takes every scheme's CI here; whether a repo is public or within the minutes guard is the fallback's routeOf, which place() doesn't model.
    if (outside) places.push(githubPlace(), ...cloudPlaces(outside.people, outside.switches));
    else places.push({ id: 'github', type: 'github', name: "GitHub's runners", os: ['linux', 'windows'], threads: null, takes: { ci: { schemes: 'all' } } });
    for (const m of store.listMachines()) {
      if (m.owner_id === null) continue;
      const roles = store.machineRoles(m.id);
      const role = (r: Role) => roles.find((x) => x.role === r && x.on);
      const lent = (r: Role) => projects.filter((p) => lendsRole(store, m, r, p, [m.owner_id!])).map((p) => p.id);
      const ci = pcs.get(m.id);
      const windows = !!machines.runnerHost(m.id, 'windows');
      // The whole PC's measure, as the pool reads it; a machine lending no CI is read the same way.
      const pc = ci ? ci.pc : withBuilds(m.id, load.pcThreads(m.id, now(), POOL.pcWindowMs, windows));
      const takes: WatchPlace['takes'] = {};
      if (ci) takes.ci = { schemes: ci.schemes, threads: ci.cap ?? ci.limit, measured: ci.cpu?.length ? ci.cpu.reduce((n, r) => n + r.threads, 0) : null };
      // The owner's limits stay as "at most this much for this kind" (section 6); the turn line's Auto size is the most turns there.
      const turns = role('turns');
      if (turns) takes.turn = { schemes: lent('turns'), jobs: turnSize(m.id), ...(turns.caps.threads == null ? {} : { threads: turns.caps.threads }) };
      const builds = role('builds');
      if (builds) takes.build = { schemes: lent('builds'), ...(builds.caps.threads == null ? {} : { threads: builds.caps.threads }) };
      if (role('gpu')) takes.gpu = { schemes: lent('gpu'), jobs: 1 };
      if (role('screen')) takes.screen = { schemes: lent('screen'), jobs: 1 };
      if (!Object.keys(takes).length) continue;
      places.push({
        ...{ id: `m${m.id}`, type: 'machine', name: m.name, owner: m.owner_id, priority: m.priority ?? null, vm: isVm(m), gpu: !!role('gpu'), has: has(m.id), takes },
        // A VM's jobs count on the PC it runs on (Cara, 2026-11-29, "Count on the PC").
        ...(m.vm_of == null ? {} : { host: `m${m.vm_of}` }),
        ...(ci ? { os: ci.os, session: ci.session, msvc: ci.msvc ?? null, tools: ci.tools ?? null } : {}),
        threads: pc?.threads ?? storedReport(m)?.threads ?? null,
        measured: pc?.used ?? null,
        // A PC lending no CI has the busy share too, from the last look.
        ...(ci ? (ci.share === undefined ? {} : { share: ci.share }) : shareOf(owner.use(m.id))),
        off: ci?.off ?? machineOff({ removing: removing(m.id), links: { agent: machines.isOnline(m.id) } }),
      });
    }
    return places;
  }
  // Each in one read scope, for a machine's roles are asked about once per scheme, role and place: 414 reads a look, up to 0.26 s (#3266).
  return {
    buildPc,
    poolPcs: () => readScope(store.db, poolPcs),
    schedPlaces: (perigee: PerigeeSight, outside: OutsideSight | null) => readScope(store.db, () => schedPlaces(perigee, outside)),
  };
}
