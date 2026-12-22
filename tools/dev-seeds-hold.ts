// High-risk ships on hold (#2848), apart from tools/dev-seeds.ts, which lists it as `ship-hold`.
import type { Armed } from '../src/armed-handoff.ts';
import { armedKey } from '../src/db-keys.ts';
import { minion, type SeedCtx } from './dev-seeds.ts';

export const shipHoldSeed: { about: string; seed: (c: SeedCtx) => string } = {
  about: 'high-risk ships on hold on the Releases page (#2848): main red since an hour ago, two ships waiting with Ship now; Minion rules says the same under "A person\'s go"',
  seed(c) {
    const { store, project } = c;
    const now = Date.now();
    store.setSetting(`last-green:${project.id}`, { sha: 'a'.repeat(40), at: now - 3 * 3_600_000 });
    store.setSetting(`ci-health:red:${project.id}`, { 'tests.yml': { run: 1, at: new Date(now - 3_600_000).toISOString(), file: 'tests.yml' } });
    store.setSetting(`ship-hold:${project.id}`, { since: now - 1_800_000, why: 'tests are red on main', ends: 'when they pass' });
    for (const title of ['Queued messages keep their order', 'The warm pool drops idle sessions sooner']) {
      const t = minion(c, title, { state: 'outside', note: 'held since 6:40 PM PST: tests are red on main' });
      store.setSetting(armedKey(t.id), { when: 'healthy', args: { summary: title, risk: 'high', risk_reason: 'every turn goes through it', risk_kind: 'other' }, head: 'a'.repeat(40), person: null, event: t.id, at: now } satisfies Armed);
    }
    return `#/p/${project.id}/releases/${project.id}`;
  },
};
