// A CI job kind accepted over its line on purpose (#2602; Cara, 2026-12-01, on Peek Auras' `test`: "only worth doing if we can
// make the overall (including waits) faster ... if we really cant, then we can go back"). A scheme's person marks it from the
// oversize problem on the CI page, or its Taskmaster does, quoting a person; the problem and its Taskmaster tell stop
// (src/ci-problems.ts oversizeProblems) until the job grows clearly past what was accepted. One settings row per scheme.
import type { Store } from './db.ts';
import { HttpError } from './http.ts';

/** What was accepted: the size the job booked then, who and when, and why. */
export interface Accepted {
  size: number;
  by: string;
  at: number;
  why?: string;
}

/** A job may grow to this many times what was accepted before it is a problem again: Peek's `test` books 9 to 14 threads run to run (a 55% spread), so 50% keeps noise quiet. */
export const GROWTH = 1.5;

const KEY = 'ci-oversize-ok:';

export const acceptedOf = (store: Pick<Store, 'getSetting'>, projectId: number): Record<string, Accepted> => store.getSetting<Record<string, Accepted>>(KEY + projectId) ?? {};

/** Whether a job booking `size` is still inside what was accepted for it (nothing accepted: false). */
export const stillOk = (a: Accepted | undefined, size: number) => !!a && size <= Math.ceil(a.size * GROWTH);

/** Marks the job over its line on purpose at `size`; a mark already there is replaced (a new decision, a new size). */
export function accept(store: Pick<Store, 'getSetting' | 'setSetting'>, projectId: number, job: string, size: number, by: string, why: string | undefined, now: number): Accepted {
  if (!job || !Number.isFinite(size) || size < 1) throw new HttpError(400, 'job is a job name');
  const a: Accepted = { size, by, at: now, ...(why ? { why } : {}) };
  store.setSetting(KEY + projectId, { ...acceptedOf(store, projectId), [job]: a });
  return a;
}

/** Takes the mark off; the problem comes back at the pool's next look if the job is still over. */
export function unaccept(store: Pick<Store, 'getSetting' | 'setSetting' | 'deleteSetting'>, projectId: number, job: string): void {
  const { [job]: _gone, ...rest } = acceptedOf(store, projectId);
  if (Object.keys(rest).length) store.setSetting(KEY + projectId, rest);
  else store.deleteSetting(KEY + projectId);
}

/** The one-off: Cara's 2026-12-01 decision on Peek Auras' `test` (one job again, ~9-14 threads), marked once at the top of its range. An undo isn't redone. */
export function seedPeekTest(store: Pick<Store, 'getSetting' | 'setSetting' | 'listProjects'>, now: number): void {
  if (store.getSetting<boolean>(`${KEY}seeded-peek-test`)) return;
  const peek = store.listProjects().find((p) => p.name === 'Peek Auras');
  if (!peek) return;
  accept(store, peek.id, 'test', 14, "Cara (quoted by Peek Auras' Taskmaster, #2602)", 'Cara, 2026-12-01: "only worth doing if we can make the overall (including waits) faster ... if we really cant, then we can go back": the split (Peek #1136) took push-to-green from ~10 to ~28 min', now);
  store.setSetting(`${KEY}seeded-peek-test`, true);
}
