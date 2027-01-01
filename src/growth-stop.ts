// The growth stop (#1748): while the box's memory level (src/memory-ease.ts) is tight, the host turn that grew most in
// the last 2 minutes, and is over 2 GB, is held at its size: a runtime MemoryHigh on its scope at what it uses now plus
// 256 MB (`systemctl --user set-property --runtime`). The kernel then throttles and reclaims inside that one turn as it
// tries to grow, so the turn causing the squeeze slows instead of the whole box swapping. Growth counts RAM and swap: a turn
// being swapped out grows with its RAM flat.
//
// When citadel.slice itself is at its MemoryHigh (#3199) that isn't enough: over that line the kernel throttles every process in the
// slice (the server too, until deploy/citadelserver.slice gave it its own), and a turn held at its size goes on swapping until the slice's swap is full. So the turn is held low enough to
// bring the slice 3 GB back under its line (as far as the swap left can take it), and never under 2 GB; one that no longer grows is held as well, and a held one again, lower, if
// the slice fills back up. In a small copy of Dec 30, 2026's squeeze a neighbour stalled 23.0 s of 45 unheld, 17.8 s held at its size, 0 s held so.
//
// Never a MemoryMax, never on a Taskmaster or the server (only citadel-turns.slice's turn scopes are
// read), and nothing is stopped or killed. While tight lasts, one more turn can be held a minute after the last.
// Leaving tight lifts every hold at once; a server start lifts any a restart left behind.
//
// Why this isn't 2026-11-20 again: that line sat on the whole turns slice, every turn stalled at it and CachyOS's oomd
// rule killed 23. This one is on one turn's scope; the turns slice has no oomd pressure rule since #1338
// (deploy/oomd.md). citadel.slice's 90%-for-60-s rule counts the time its tasks wait on memory with none running, by core: a held
// turn of 6 processes measured 91% with the rest of its slice idle, 78% beside one busy core, 66% beside two (#3199). So a hold
// on an otherwise idle Citadel can still get there, as the same turn unheld did. Containers' turns share one container cgroup per
// person, so they aren't held here.
import { join } from 'node:path';
import { hostDir, hostText } from './host-signals.ts';
import { citadelSliceDir } from './memory-storms.ts';
import type { EaseLevel, SliceRoom, Slowed } from './memory-ease.ts';
import { thrown } from './thrown.ts';
import { execFile } from './program-thread.ts';

const MB = 1024 ** 2;
export const STOP = {
  /** Only a turn at least this big is held. */
  minBytes: 2048 * MB,
  /** Held at its size plus this. */
  headroom: 256 * MB,
  /** citadel.slice with less RAM than this under its MemoryHigh is full. */
  fullRam: 1024 * MB,
  /** What a hold gives back to a full slice. A held turn still creeps up to about 15% over its line. */
  slack: 3072 * MB,
  /** Growth is measured over this window. */
  windowMs: 2 * 60_000,
  /** While tight, another turn can be held this long after the last. */
  spacingMs: 60_000,
};
const SCOPE = /^citadel-turn-.*\.scope$/;

export interface ScopeReading {
  unit: string;
  current: number;
  swap: number;
  high: number | null;
}

/** The minion a turn scope belongs to: citadel-turn-<hash>-<ticket id>-<started>.scope. */
export function scopeTicket(unit: string): number | null {
  const m = unit.match(/^citadel-turn-[0-9a-f]+-(\d+)-\d+\.scope$/);
  return m ? Number(m[1]) : null;
}

/** The turn scopes in citadel-turns.slice, with memory.current, memory.swap.current and memory.high (null for max). */
export async function readTurnScopes(turnsDir: string): Promise<ScopeReading[]> {
  const out: ScopeReading[] = [];
  for (const unit of await hostDir(turnsDir).catch(() => [] as string[])) {
    if (!SCOPE.test(unit)) continue;
    try {
      const current = Number((await hostText(join(turnsDir, unit, 'memory.current'))).trim());
      const swap = Number(await hostText(join(turnsDir, unit, 'memory.swap.current')).catch(() => '0'));
      const h = (await hostText(join(turnsDir, unit, 'memory.high'))).trim();
      if (Number.isFinite(current)) out.push({ unit, current, swap, high: h === 'max' ? null : Number(h) });
    } catch {
      /* the turn ended between the listing and the read */
    }
  }
  return out;
}

/** Sets (bytes) or lifts (null) a scope's runtime MemoryHigh. */
export function setMemoryHigh(unit: string, bytes: number | null): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('systemctl', ['--user', 'set-property', '--runtime', unit, `MemoryHigh=${bytes === null ? 'infinity' : bytes}`], { timeout: 10_000 }, (err) => (err ? reject(err) : resolve()));
  });
}

export interface GrowthStopDeps {
  /** citadel-turns.slice's cgroup folder; found from the server's own cgroup unless given. */
  turnsDir?: string | null;
  read?: (turnsDir: string) => Promise<ScopeReading[]>;
  set?: (unit: string, bytes: number | null) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
}

export class GrowthStop {
  private d: GrowthStopDeps;
  private dir: string | null | undefined;
  private seen = new Map<string, { at: number; size: number }[]>();
  private held = new Map<string, Slowed>();
  private lastHold = -Infinity;
  private cleaned = false;
  private stopped = false;

  constructor(d: GrowthStopDeps = {}) {
    this.d = d;
    this.dir = d.turnsDir;
  }

  private now() {
    return this.d.now?.() ?? Date.now();
  }
  private log(line: string) {
    (this.d.log ?? ((l: string) => console.log(`[growth-stop] ${l}`)))(line);
  }
  private set(unit: string, bytes: number | null) {
    return (this.d.set ?? setMemoryHigh)(unit, bytes);
  }

  /** The turns held now. */
  slowed(): Slowed[] {
    return [...this.held.values()];
  }

  /** One reading at this level, with citadel.slice's room where it has a line. Never throws. */
  async tick(level: EaseLevel, slice: SliceRoom | null = null): Promise<void> {
    if (this.stopped) return;
    try {
      if (this.dir === undefined) {
        const citadel = await citadelSliceDir();
        this.dir = citadel ? join(citadel, 'citadel-turns.slice') : null;
      }
      if (!this.dir) return;
      const now = this.now();
      const scopes = await (this.d.read ?? readTurnScopes)(this.dir);
      const live = new Set(scopes.map((s) => s.unit));
      for (const unit of [...this.seen.keys()]) if (!live.has(unit)) this.seen.delete(unit);
      for (const unit of [...this.held.keys()]) if (!live.has(unit)) this.held.delete(unit);
      // Lifted by someone else (the old server in a handover): no longer ours to show or lift.
      for (const s of scopes) if (s.high === null) this.held.delete(s.unit);
      for (const s of scopes) {
        const h = (this.seen.get(s.unit) ?? []).filter((r) => now - r.at <= STOP.windowMs);
        h.push({ at: now, size: s.current + s.swap });
        this.seen.set(s.unit, h);
      }
      if (!this.cleaned) {
        // A restart's leftovers: only this sets MemoryHigh on a turn scope, so any set one is ours; held now, they are
        // lifted below like any other once the box isn't tight.
        this.cleaned = true;
        for (const s of scopes) if (s.high !== null) this.held.set(s.unit, { unit: s.unit, ticket: scopeTicket(s.unit), bytes: s.high, at: now });
      }
      if (level !== 'tight') {
        for (const unit of [...this.held.keys()]) await this.lift(unit, `the box is back to ${level}`);
        return;
      }
      if (now - this.lastHold < STOP.spacingMs) return;
      const full = slice !== null && slice.ram < STOP.fullRam;
      let pick: { unit: string; bytes: number; grew: number; current: number } | null = null;
      for (const s of scopes) {
        const size = s.current + s.swap;
        const was = this.held.get(s.unit);
        if (s.current < STOP.minBytes || (was && !full)) continue;
        const grown = size - this.seen.get(s.unit)![0].size;
        // In a full slice the turn with the most RAM is the one to hold when none is really growing.
        const grew = full && grown < STOP.headroom ? 0 : grown;
        if (!full && grew <= 0) continue;
        // No lower than the swap left can take: past that a hold frees nothing, and only stalls the turn.
        const bytes = full ? Math.max(STOP.minBytes, s.current + Math.max(slice.ram - STOP.slack, -slice.swap)) : s.current + STOP.headroom;
        if (was && bytes >= was.bytes) continue;
        if (!pick || grew > pick.grew || (grew === pick.grew && s.current > pick.current)) pick = { unit: s.unit, bytes, grew, current: s.current };
      }
      if (!pick) return;
      const { bytes } = pick;
      await this.set(pick.unit, bytes);
      this.held.set(pick.unit, { unit: pick.unit, ticket: scopeTicket(pick.unit), bytes, at: now });
      this.lastHold = now;
      // A stop that came while this set ran has already lifted what it saw, so lift this one too.
      if (this.stopped) return await this.lift(pick.unit, 'the server is stopping');
      this.log(`holding ${pick.unit} at ${Math.round(bytes / MB)} MB: ${full ? `Citadel's slice is full and it has ${Math.round(pick.current / MB)} MB of its RAM` : `it grew ${Math.round(pick.grew / MB)} MB in ${STOP.windowMs / 60_000} min while memory is tight`}`);
    } catch (err) {
      console.error(`Growth stop failed: ${thrown(err).message ?? err}`);
    }
  }

  private async lift(unit: string, why: string) {
    try {
      await this.set(unit, null);
      this.held.delete(unit);
      this.log(`lifted the hold on ${unit}: ${why}`);
    } catch (err) {
      console.error(`Lifting the hold on ${unit} failed (tried again next reading): ${thrown(err).message ?? err}`);
    }
  }

  /** On shutdown: lifts every hold, so none outlives the server that watches it. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const unit of [...this.held.keys()]) await this.lift(unit, 'the server is stopping');
  }
}
