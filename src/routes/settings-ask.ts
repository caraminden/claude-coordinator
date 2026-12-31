// propose_setting and list_settings (#3111): an agent asks for a settings change as a card, or looks settings up.
import { cardHref } from '../card-links.ts';
import { HttpError, json, readJson, type Route } from '../http.ts';
import { postPlan } from '../plan-cards.ts';
import { askCard, settingLines } from '../setting-cards.ts';
import { SETTINGS } from '../settings-registry.ts';
import { addressee } from './ticket-cards.ts';

export const settingsAskRoutes: Route[] = [
  {
    method: 'GET',
    path: '/api/tickets/:ticket/settings',
    who: ['self'],
    async handler({ res, url, app, ticket }) {
      await app.store.allWritten();
      json(res, 200, { lines: settingLines(app, app.store.getProject(ticket.project_id)!, SETTINGS, url.searchParams.get('q') ?? '') });
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/setting',
    who: ['self'],
    refuse: 'Only the minion or Taskmaster itself can ask for a settings change in its chat',
    async handler({ req, res, app, session, ticket }) {
      const body = await readJson(req);
      const card = await askCard(app, session, app.store.getProject(ticket.project_id)!, body);
      // Someone's own setting goes to them alone: the person named, else the one this minion works for.
      let to: string | undefined;
      if (card.setting.scope === 'Your own') {
        const owner = app.store.minionOwner(ticket);
        to = addressee(app, ticket, body.to ?? (owner == null ? null : app.store.getUser(owner)?.name)) ?? undefined;
        if (!to) throw new HttpError(400, 'Say whose setting it is: pass to, a member of this scheme');
      }
      const event = postPlan(app, ticket.id, { ...card, ...(to ? { to } : {}) });
      return json(res, 201, { id: JSON.parse(event.data).id, href: cardHref(ticket, event.id), page: card.setting.page, label: card.setting.label, link: card.setting.link ?? null, admin: !!card.setting.admin, to: to ?? null });
    },
  },
];
