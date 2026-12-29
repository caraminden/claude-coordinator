// The card of what went live from your minions (#3104), through the real watch over made-up deployments, apart from
// tools/dev-seeds.ts, which lists it. test/live-card-browser.test.ts drives the same state.
import { chat, hex, minion, route, taskmaster, type SeedCtx } from './dev-seeds.ts';
import { goLive } from './go-live.ts';

export const liveSeed: { about: string; seed: (c: SeedCtx) => Promise<string> } = {
  about: "what went live from your minions, over Seeded's Taskmaster message box (#3104): two days, a failed deployment, a minion that shipped twice, a closed one, and changes behind the scenes",
  async seed(c) {
    const tm = taskmaster(c);
    const w = chat(c, tm, 4);
    w.asked('What are we shipping today?');
    w.init();
    w.done('Three things are close: the import, the phone layout and the reminders.');
    const mine = (title: string, type = 'feature') => {
      const t = minion(c, title, {}, type);
      const login = c.store.listUsers().find((u) => u.name === c.who)?.login;
      if (login) c.store.props.set('minion', t.id, c.project.id, { assigned: login }, c.who);
      return t;
    };
    const [edit, phone, remind, search, csv, dark, photo] = ['Edit a workout', 'Phone layout', 'Reminders', 'Search that forgives typos', 'Import a CSV', 'Dark charts', 'Photos on a set'].map((t) => mine(t));
    const quiet = ['Split the slow test file', 'Retry a dropped sync', 'Drop the old cache', 'Pin the build tools', 'Count sync errors', 'Tidy the settings store', 'Speed up the first query'].map((t) => mine(t, 'chore'));
    c.store.updateTicket(search.id, { status: 'closed' });
    await goLive(c, [
      { ago: 1500, ships: [{ t: csv, words: 'A CSV from another app imports with its dates right.', page: '#/import', steps: ['Open Import', 'Drop a CSV exported from another app', 'Check that the dates match'] }, { t: quiet[0] }, { t: quiet[1] }] },
      { ago: 1440, ships: [{ t: dark, words: 'Charts follow dark mode.' }, { t: quiet[2] }] },
      { ago: 180, ships: [{ t: edit, words: 'A finished workout can be edited.', page: '#/tracker', steps: ['Open any finished workout', 'Press Edit and change a set', 'Press Save: the total changes too'] }, { t: quiet[3] }] },
      { ago: 120, ships: [{ t: phone, words: 'The tracker fits a phone without scrolling sideways, however long the name of the exercise is.', page: 'Tracker', steps: ['Open the tracker on your phone'] }, { t: quiet[4] }] },
      { ago: 90, ships: [{ t: search, words: 'Search finds an exercise even with a typo.', page: '#/search', steps: ['Search for "sqaut"'] }, { t: quiet[5] }] },
      { ago: 60, ships: [{ t: edit, words: 'Edited sets keep their notes.' }, { t: remind, words: 'Reminders come at the time you set, in your own time zone.' }, { t: quiet[6] }] },
      { ago: 30, ships: [{ t: photo }], failed: true },
    ]);
    return route(c, tm).replace(/\/t\/.*$/, '');
  },
};
