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
      .filter((r) => r.name === j.workflow && r.conclusion === 'success' && typeof r.secs === 'number' && r.secs > 0)
      .map((r) => /** @type {number} */ (r.secs))
      .sort((a, b) => a - b);
    const rest = secs.length ? secs[Math.floor(secs.length / 2)] * 1000 - (now - Date.parse(j.since)) : 0;
    return rest > 0 ? [rest] : [];
  });
  const m = left.length ? Math.max(...left) : 0;
  return { on: 'self', who: null, since: now, chip: m ? `Frees by itself · ~${Math.max(1, Math.round(m / 60_000))}m` : 'Frees by itself', why: 'Nothing waits for a runner: the busy ones free as their jobs end', next: 'Nothing to do' };
}

/**
 * The section's counts of the jobs it lists: "4 after-ship checks · 1 duplicate".
 * @param {{ kind: string }[]} whys
 */
export function whyCounts(whys) {
  /** @type {Record<string, [string, string]>} */
  const words = {
    'after-ship': ['after-ship check', 'after-ship checks'],
    pr: ['PR check', 'PR checks'],
    duplicate: ['duplicate', 'duplicates'],
    scheduled: ['scheduled check', 'scheduled checks'],
    'by-hand': ['run by hand', 'runs by hand'],
    branch: ['branch check', 'branch checks'],
  };
  return Object.keys(words)
    .map((k) => /** @type {const} */ ([k, whys.filter((/** @type {{ kind: string }} */ w) => w.kind === k).length]))
    .filter(([, n]) => n)
    .map(([k, n]) => `${n} ${words[k][n === 1 ? 0 : 1]}`)
    .join(' · ');
}
