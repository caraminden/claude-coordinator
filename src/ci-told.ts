// What CI health (src/ci-health.ts) keeps so GitHub's short run lists don't undo it: which dispatched runs' minions have
// heard, per attempt (a re-run is the same run id with the next run_attempt, and its result is news again), and when a
// ship on GitHub last cleared the fallback streak.
import { clearedAt, type Fallback, fallbackStreak, type Job, type Run } from './ci-view.ts';
import type { Store } from './db.ts';

/** fallbackStreak, remembering its clearing ship once that leaves the listed runs, while older fallbacks still count. */
export function keptStreak(store: Pick<Store, 'getSetting' | 'setSetting'>, projectId: number, runs: Run[], jobs: Job[], fallbacks: Fallback[]): Fallback[] {
  const key = `ci-health:shipCleared:${projectId}`;
  const was = store.getSetting<number>(key) ?? -Infinity;
  const cleared = Math.max(was, clearedAt(runs, jobs, fallbacks));
  if (cleared > was) store.setSetting(key, cleared);
  return fallbackStreak(runs, jobs, fallbacks, cleared);
}

/** Kept as `id:attempt`; a bare id is from before attempts were kept, and stands for whichever attempt is listed. */
export function toldRuns(saved: readonly (number | string)[], listed: readonly Run[]) {
  const set = new Set(saved);
  const keyOf = (r: Run) => `${r.id}:${r.run_attempt ?? 1}`;
  let upgraded = false;
  for (const r of listed) {
    if (!set.delete(r.id)) continue;
    set.add(keyOf(r));
    upgraded = true;
  }
  const ids = new Set(listed.map((r) => String(r.id)));
  const isListed = (k: number | string) => ids.has(String(k).split(':')[0]);
  return {
    /** A bare id was just given its attempt: save before the run can be re-run. */
    upgraded,
    has: (r: Run) => set.has(keyOf(r)),
    add: (r: Run) => void set.add(keyOf(r)),
    /** What to save: while GitHub's list was read, only the runs it still lists. */
    kept: (read: boolean) => (read ? [...set].filter(isListed) : [...set]),
    gone: () => [...set].some((k) => !isListed(k)),
  };
}
