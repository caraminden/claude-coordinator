// Which machine a job goes to first, among those that may take it: the one order the scheduler, the runner pool, the
// turn line and the builds lane all pick by.

export interface Rankable {
  id: number;
  priority: number | null;
  /** Workers (or threads) free there now. */
  free: number;
}

/**
 * Where a job goes among the machines that may take it now (Josh, 2026-11-25: "put work on machine 1 before using
 * machine 2"): one marked for a machine goes there; else the owner's highest priority with room, filled to its budget
 * before the next; among equal priority, where it last ran while it has room (warm caches), else the most room.
 * A machine with no order stands after every one with an order. Those with no room are left out.
 */
export function rank<T extends Rankable>(machines: readonly T[], opts: { mark?: number | null; warm?: number | null } = {}): T[] {
  const open = machines.filter((m) => m.free > 0 && (opts.mark == null || m.id === opts.mark));
  const order = (m: T) => m.priority ?? Infinity;
  return [...open].sort((a, b) => order(a) - order(b) || Number(b.id === opts.warm) - Number(a.id === opts.warm) || b.free - a.free || a.id - b.id);
}
