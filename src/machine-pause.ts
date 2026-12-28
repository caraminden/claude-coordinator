// Pause all on a machine's row (Build 7 M3, specs/machine-connections.md section 7): every role that is on switches off
// and drains, and one click puts those same roles back. Which roles it switched off is kept in one setting, by machine id,
// so the click back works from any browser and after a restart. A pause with an end (#3035, from the desktop app: an hour,
// until 8 AM) keeps it in a setting of its own, so one from before has none and stays until resumed. Pure apart from the store it is given.
import type { Store } from './db.ts';
import { isRole, type Role } from './machine-roles.ts';
import { pauseEnd, pauseWords, type PauseFor } from './owner-busy.ts';

const PAUSED = 'machines-paused';
/** When a timed pause ends (ms), by machine id; a pause until resumed has no row. */
const ENDS = 'machines-pause-ends';
type Kept = Record<string, Role[]>;
type Settings = Pick<Store, 'getSetting' | 'setSetting' | 'deleteSetting'>;

/** The roles Pause all switched off on a machine and that are still to come back; null when it isn't paused. */
export function pausedRoles(store: Pick<Store, 'getSetting'>, machineId: number): Role[] | null {
  const list = store.getSetting<Kept>(PAUSED)?.[machineId];
  return Array.isArray(list) && list.length ? list.filter(isRole) : null;
}

/** Keep (or, with an empty list, forget) the roles Pause all switched off on a machine. */
export function setPaused(store: Settings, machineId: number, roles: readonly Role[]) {
  const { [machineId]: _, ...rest } = store.getSetting<Kept>(PAUSED) ?? {};
  const next: Kept = roles.length ? { ...rest, [machineId]: [...new Set(roles)] } : rest;
  if (Object.keys(next).length) store.setSetting(PAUSED, next);
  else store.deleteSetting(PAUSED);
  if (!roles.length) setEnd(store, machineId, null);
}

function setEnd(store: Settings, machineId: number, until: number | null) {
  const { [machineId]: was, ...rest } = store.getSetting<Record<string, number>>(ENDS) ?? {};
  if (until === null && was === undefined) return;
  const next = until === null ? rest : { ...rest, [machineId]: until };
  if (Object.keys(next).length) store.setSetting(ENDS, next);
  else store.deleteSetting(ENDS);
}

/** Set when a machine's pause ends, from now: an hour, 8 AM tomorrow, or only when resumed. */
export const endPauseIn = (store: Settings, machineId: number, kind: PauseFor, now = Date.now()) => setEnd(store, machineId, pauseEnd(kind, now));

/** When a machine's pause ends, with its words ("until 9:42 PM PST"); null when it isn't paused. */
export function pausedUntil(store: Pick<Store, 'getSetting'>, machineId: number, now = Date.now()): { until: number | null; words: string } | null {
  if (!pausedRoles(store, machineId)) return null;
  const until = store.getSetting<Record<string, number>>(ENDS)?.[machineId] ?? null;
  return { until, words: pauseWords({ until }, now) };
}

/** The machines whose timed pause is over, one that ended while the server was down included. */
export const pausesOver = (store: Pick<Store, 'getSetting'>, now = Date.now()): number[] =>
  Object.entries(store.getSetting<Record<string, number>>(ENDS) ?? {})
    .filter(([, until]) => until <= now)
    .map(([id]) => Number(id));

/** A role switched on by hand while paused is back already: Resume brings back only the rest. */
export function unpause(store: Settings, machineId: number, role: Role) {
  const list = pausedRoles(store, machineId);
  if (list?.includes(role))
    setPaused(
      store,
      machineId,
      list.filter((r) => r !== role),
    );
}
