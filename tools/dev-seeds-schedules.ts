// Scheduled minions, apart from tools/dev-seeds.ts, which lists them: run history and costs (#1057), and an audit that
// waits for the answer to its last card (#2842).
import type { Store } from '../src/db.ts';
import { loadTemplates, templateFields, templateVars } from '../src/schedules.ts';
import { waitLine } from '../src/schedule-cards.ts';
import { chat, hex, minion, seedOwner, type SeedCtx } from './dev-seeds.ts';

export const scheduleSeeds: Record<string, { about: string; seed: (c: SeedCtx) => string }> = {
  'schedule-runs': {
    about: 'a scheme with a template row beside a hand-made copy, plus Threadspace (no Test audit), with run history, outcomes and costs (#1057)',
    seed(c) {
      const user = c.store.listUsers().find((u) => u.name === c.who);
      const day = 864e5;
      const now = Date.now();
      const scheme = (name: string) => {
        const p = c.store.listProjects().find((x) => x.name === name) ?? c.store.createProject(name, null, user?.id ?? null);
        c.store.setProjectSettings(p.id, { onboarding: 'skipped' });
        if (user) c.store.addMember(p.id, user.id);
        return p;
      };
      // The Seeded scheme gets the Genesis Tree case (a template row beside a hand-made copy); Threadspace is the left-out case.
      const gt = c.project;
      scheme('Threadspace');
      const t = loadTemplates().get('code-health')!;
      const vars = templateVars(c.store, c.dataDir, gt.id);
      const row = c.store.schedules.create({ project_id: gt.id, ...templateFields(t, gt, 'Never push.', vars), created_by: c.who });
      c.store.schedules.create({ project_id: gt.id, name: 'Code health', cron: '0 4 * * 1', brief: 'Hand-made copy.', type: 'chore', created_by: c.who });
      const runMinions: [string, Parameters<Store['updateTicket']>[1], number][] = [
        ['Code health run', { status: 'idle', state: 'complete', note: '3 findings, 1 PR opened' }, 2.41],
        ['Code health run', { status: 'idle', state: 'ready', note: 'needs a go on the split' }, 1.87],
        ['Code health run', { status: 'error', note: null }, 0.2],
        ['Code health run', { status: 'running', note: 'reading src/' }, 0.5],
      ];
      runMinions.forEach(([title, fields, cost], i) => {
        const tk = c.store.createTicket({ project_id: gt.id, title, permission_mode: 'bypassPermissions', created_by: c.who });
        c.store.updateTicket(tk.id, fields);
        c.store.recordTurn(tk.id, { ended_at: now, session_cost_usd: cost, session_id: `seed-${tk.id}` });
        c.store.schedules.ran(row.id, { ticketId: tk.id }, now - (28 - i * 7) * day);
        if (i < 3) c.store.schedules.ran(row.id, { skip: `Skipped: 1 minion since last run (needs 3)` }, now - (27 - i * 7) * day);
      });
      return `#/p/${gt.id}`;
    },
  },
  'schedule-waits': {
    about: "a standard audit whose next run waits for the answer to its last card (#2842): the schedule's page and that minion's chat with Run anyway, and an older run's two cards replaced by it",
    seed(c) {
      seedOwner(c);
      const day = 864e5;
      const now = Date.now();
      const s = c.store.schedules.create({ project_id: c.project.id, ...templateFields(loadTemplates().get('code-health')!, c.project, '', templateVars(c.store, c.dataDir, c.project.id)), created_by: c.who });
      const [old, last] = [14, 7].map((days) => {
        const t = minion(c, 'Code health', { state: 'ready', note: 'needs a pick: which fixes to start' }, 'chore');
        c.store.schedules.ran(s.id, { ticketId: t.id }, now - days * day);
        return t;
      });
      const options = [
        { label: 'Split the runner', description: 'It holds four jobs in one file; two minions, a day of ships.', recommended: true },
        { label: 'Drop the old cache', description: 'Nothing has read it since November.' },
      ];
      const ask = (t: typeof old, header: string, settled?: object) => {
        const w = chat(c, t, 4);
        w.said('Two findings still hold on main. Pick what to start.');
        w.put('question', { id: hex(), questions: [{ question: 'Which of these should start?', header, multiSelect: true, options }], settled });
        return w;
      };
      const w = ask(old, 'Code health', { at: now - 7 * day, into: last.number });
      w.put('plan', { id: hex(), summary: 'Split the runner in two', plan: 'Move the scheduling half out first.', status: 'superseded', at: now - 7 * day, into: last.number });
      w.done('Asked which to start.');
      c.store.updateTicket(old.id, { state: 'complete', note: `replaced by #${last.number}` });
      ask(last, 'Code health').done('Asked which to start.');
      c.store.schedules.ran(s.id, { skip: `Skipped: ${waitLine(c.store, c.store.openCardsOf(last.id))}`, held: true }, now);
      return `#/p/${c.project.id}/schedules/${s.id} (its page), #/p/${c.project.id}/t/${last.number} (the minion it waits on), #/p/${c.project.id}/t/${old.number} (the replaced cards)`;
    },
  },
};
