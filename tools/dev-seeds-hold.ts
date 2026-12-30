// High-risk ships on hold (#2848) and a ship card its Taskmaster held (#3125), apart from tools/dev-seeds.ts, which lists them as `ship-hold` and `held-ship-card`.
import type { Armed } from '../src/armed-handoff.ts';
import { armedKey } from '../src/db-keys.ts';
import { cardHref } from '../src/card-links.ts';
import type { CardHold } from '../src/card-hold.ts';
import { cardHoldKey } from '../src/db-keys.ts';
import { holdLine } from '../src/ship-hold.ts';
import { chat, hex, minion, route, taskmaster, type SeedCtx } from './dev-seeds.ts';

export const shipHoldSeed: { about: string; seed: (c: SeedCtx) => string } = {
  about: 'high-risk ships on hold on the Releases page (#2848): main red since an hour ago, two ships waiting with Ship now; Minion rules says the same under "A person\'s go"',
  seed(c) {
    const { store, project } = c;
    const now = Date.now();
    store.setSetting(`last-green:${project.id}`, { sha: 'a'.repeat(40), at: now - 3 * 3_600_000 });
    store.setSetting(`ci-health:red:${project.id}`, { 'tests.yml': { run: 1, at: new Date(now - 3_600_000).toISOString(), file: 'tests.yml' } });
    const hold = { since: now - 1_800_000, why: 'tests are red on main', ends: 'when they pass' };
    store.setSetting(`ship-hold:${project.id}`, hold);
    for (const title of ['Queued messages keep their order', 'The warm pool drops idle sessions sooner']) {
      const t = minion(c, title, { state: 'outside', note: holdLine(hold).replace('Held', 'held').split('. ')[0] });
      store.setSetting(armedKey(t.id), { when: 'healthy', args: { summary: title, risk: 'high', risk_reason: 'every turn goes through it', risk_kind: 'other' }, head: 'a'.repeat(40), person: null, event: t.id, at: now } satisfies Armed);
    }
    return `#/p/${project.id}/releases/${project.id}`;
  },
};

export const heldCardSeed = {
  about: 'a minion whose Ship It card its Taskmaster put on hold behind a newer question, and one whose card it withdrew (#3125)',
  seed(c: SeedCtx) {
    const tm = taskmaster(c);
    const why = 'the review found five faults in it';
    const q = chat(c, tm, 4).put('question', {
      id: hex(),
      questions: [
        {
          question: 'The badge change has five faults. Fix them first, or ship as it is?',
          header: 'Badges',
          multiSelect: false,
          options: [
            { label: 'Fix first', recommended: true },
            { label: 'Ship as it is', why_not: 'The faults go live' },
          ],
        },
      ],
    });
    const href = cardHref(tm, q);
    const ship = (title: string, extra: { hold?: CardHold; settled?: object }) => {
      const t = minion(c, title, { note: 'risk high: needs a go to ship' });
      if (extra.hold) c.store.setSetting(cardHoldKey(t.id), extra.hold);
      const w = chat(c, t, 10);
      w.asked('Redraw the unread badges.');
      w.init();
      w.said('Done and reviewed: risk high. It ships only on a go.');
      const options = [
        { label: 'Ship It', description: 'It goes onto main and goes live after the restart.', recommended: true },
        { label: 'Not yet', why_not: 'It waits on its branch' },
      ];
      const e = w.put('question', { id: hex(), kind: 'merge', questions: [{ question: 'Ship this high-risk change? It changes how badges count.', header: 'Ship It', multiSelect: false, options }], ...extra });
      w.done('Asked for the go to ship.');
      return route(c, t, e);
    };
    ship('Badge sounds', { settled: { at: Date.now(), withdrawn: true, by: 'Taskmaster', why, href } });
    return ship('Badge redraw', { hold: { at: Date.now(), name: 'Ship It', why, href, taskmaster: tm.id, ask: { event: q, ticket: tm.id } } });
  },
};
