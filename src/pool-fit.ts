// The runner pool's side of the profile model (#2543, Z3 of specs/ci-sizing-from-profiles.md): a lent PC as fits()
// (src/job-profile.ts) asks of it, from the pool's readings. Pure; the placing is src/runner-pool.ts place() and
// src/scheduler.ts tryTier, which each ask fits() once for a PC whose owner switched its CI onto the model (Manners.profile).
import { type FitPlace, type FitRunning, steadyOf } from './job-profile.ts';
import type { Os, PoolPc } from './runner-pool.ts';

/** The OS of a pool runner's slot from its name (`pool-m<machine>-w<slot>-` or `-l<slot>-`); null: not a pool runner's. */
export const osOfRunner = (runner: string | null | undefined): Os | null => {
  const m = /^pool-m\d+-([wl])\d+-/i.exec(runner ?? '');
  return m ? (m[1].toLowerCase() === 'l' ? 'linux' : 'windows') : null;
};

/**
 * A PC as fits() asks of it (spec section 5): its own use is the whole PC's less what its CI runners read, a Windows slot
 * times its correction `k`; `pcShare` where its owner's being busy doesn't narrow it. Null with no fresh reading.
 */
export function fitPlaceOf(pc: Pick<PoolPc, 'pc' | 'cpu' | 'share' | 'limit'>, k: number, now: number, pcShare: number): FitPlace | null {
  if (!pc.pc) return null;
  const ci = (pc.cpu ?? []).reduce((a, r) => a + r.threads * (r.os === 'windows' ? k : 1), 0);
  return { threads: pc.pc.threads, share: pc.share ?? pcShare, used: pc.pc.used, ci, limit: pc.limit, now };
}

/** The room the model's steady line leaves on a PC, for its card: its share less its own use and its jobs' steady levels, within CI's limit, in tenths of a thread. */
export function modelFree(f: { place: FitPlace; running: readonly FitRunning[] } | undefined): number {
  if (!f) return 0;
  const share = f.place.share * f.place.threads;
  const ci = f.running.reduce((a, r) => a + Math.min(share, steadyOf(r)), 0);
  return Math.round(Math.max(0, Math.min(share - Math.max(0, f.place.used - f.place.ci) - ci, (f.place.limit ?? Infinity) - ci)) * 10) / 10;
}
