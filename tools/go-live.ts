// What went live, made up through the real watch: the state behind the went-live seed and the tests of the card (#3104).
// Apart from tools/dev-seeds-live.ts, which tools/dev-seeds.ts imports: a test that starts there would load them in a circle.
import { randomBytes } from 'node:crypto';
import type { Ticket } from '../src/db.ts';
import { SINCE } from '../src/gone-live.ts';
import { GoneLiveWatch } from '../src/gone-live-watch.ts';
import type { Release } from '../src/releases.ts';
import type { SeedCtx } from './dev-seeds.ts';

const MIN = 60_000;

export interface Ship {
  t: Ticket;
  words?: string;
  page?: string;
  steps?: string[];
}
/** Deployments of one target, oldest first, `ago` minutes before now: each with the ships in it, or failed. */
export async function goLive(c: SeedCtx, deployments: { ago: number; ships: Ship[]; failed?: boolean }[], name = 'Seeded', now = Date.now()) {
  const { store, project } = c;
  store.setSetting(SINCE, Math.min(store.getSetting<number>(SINCE) ?? now, now - 7 * 86_400_000));
  const watch = new GoneLiveWatch({ store, finder: { list: () => [] }, broadcast: () => {} });
  const id = `app:${name.toLowerCase().replaceAll(' ', '-')}`;
  const target = { id, projectId: project.id, name, kind: 'contraption', link: `/apps/seeded/` };
  const recent: Release[] = [];
  for (const { ago, ships, failed } of deployments) {
    const at = now - ago * MIN;
    for (const s of ships) {
      if (failed) continue;
      store.shipWords.say(s.t, { words: s.words ?? '', page: s.page ?? '', steps: s.steps ?? [] }, 'ship', null, at - MIN);
      store.shipWords.landed(s.t, at - MIN);
    }
    const changes = ships.map(({ t }) => ({ ticketId: t.id, number: t.number, title: t.title }));
    recent.unshift({ version: randomBytes(6).toString('hex'), number: null, link: null, changes, started: at - 1000, live: failed ? null : at, outcome: failed ? 'failed' : 'live', stages: {} });
    await watch.read([{ projectId: project.id, testCopies: [], targets: [{ target, current: null, next: null, line: [], testCopies: [], recent: [...recent] }] }]);
  }
}
