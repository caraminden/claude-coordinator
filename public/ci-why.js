// Why the CI page's runners are busy (#2340), the parts that need no page: when the busy ones free by themselves.
/** @import { WaitsOn } from './types/releases.js' */
/** @import { CiViewData, CiRunningJob } from './types/ci.js' */

/**
 * How long the busy runners take to free, by the usual time of the finished runs of the same workflow (#2340): a wait that
 * moves by itself, as the shared chip (src/waits-on.ts). No "~Nm" when no finished run of theirs has a time.
 * @param {CiViewData} v @param {CiRunningJob[]} running @param {number} now
 * @returns {WaitsOn}
 */
export function freesIn(v, running, now) {
  const left = running.flatMap((j) => {
    const secs = v.runs
      .filter((r) => r.name === j.workflow && typeof r.secs === 'number' && r.secs > 0)
      .map((r) => /** @type {number} */ (r.secs))
      .sort((a, b) => a - b);
    return secs.length ? [Math.max(60_000, secs[Math.floor(secs.length / 2)] * 1000 - (now - Date.parse(j.since)))] : [];
  });
  const m = left.length ? Math.max(...left) : 0;
  return { on: 'self', who: null, since: now, chip: m ? `Frees by itself · ~${Math.max(1, Math.round(m / 60_000))}m` : 'Frees by itself', why: 'Nothing waits for a runner: the busy ones free as their jobs end', next: 'Nothing to do' };
}
