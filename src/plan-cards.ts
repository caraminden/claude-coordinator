// Plan cards (propose_plan and the cards built on it): posted here, decided by /api/tickets/:ticket/verdict
// (src/routes/tickets.ts). Its own module so any route can post one without importing the tickets routes.
import { randomBytes } from 'node:crypto';
import { HttpError, type App } from './http.ts';
import { replaceOldCards } from './schedule-cards.ts';
import type { SettingCard } from './setting-cards.ts';

/** Plan cards (by event id) a person is answering right now: a second answer to the same card is refused (#1287 F3), and a newer card doesn't supersede it mid-answer, or its answer would overwrite "superseded". */
export const deciding = new Set<number>();

type PlanFields = Record<string, unknown> & { machine?: { id: number; name?: string; owner?: string | null }; releaseKey?: { app: string; title?: string }; hostTool?: { source: string; package: string; command?: string } };

/** What a plan card is about: a new one replaces the open ones of the same kind. A minion's own plan is `plan`. */
export const planKind = (c: PlanFields) =>
  c.machine
    ? `machine:${c.machine.id}`
    : c.setting
      ? `setting:${(c.setting as SettingCard).key}:${(c.setting as SettingCard).target ?? ''}:${c.to ?? ''}`
      : c.machineLend
        ? `lend:${(c.machineLend as { id: number }).id}`
        : c.folderAdd
          ? `folder:${(c.folderAdd as { id: number; scheme: { id: number } }).id}:${(c.folderAdd as { scheme: { id: number } }).scheme.id}`
          : c.releaseKey
            ? `key:${c.releaseKey.app}`
            : c.hostTool
              ? `tool:${c.hostTool.source}:${c.hostTool.package}`
              : c.memory
                ? 'memory'
                : c.instructions
                  ? 'instructions'
                  : 'plan';

/**
 * Post a plan card that waits, across restarts, for a person. A new one replaces any earlier one of its kind still open
 * (waiting, or sent back for changes): a plan replaces plans, a machine's notes card (#617) that machine's earlier ones, a lending card (#1638) that machine's, a settings card (#3111) that setting's,
 * a release key card (#837) that app's, a host tool card (#1147) that tool's, and a held instructions edit (#1162) the earlier held edits.
 */
export function postPlan(app: App, id: number, card: PlanFields & { summary: string; plan: string; memory?: object; instructions?: object }) {
  const { store, runner } = app;
  for (const e of store.eventsOfKinds(id, ['plan'])) {
    const old = JSON.parse(e.data);
    if (old?.status !== 'pending' && old?.status !== 'revising') continue;
    if (planKind(old) !== planKind(card) || deciding.has(e.id)) continue;
    store.setEventData(e.id, { ...old, status: 'superseded' });
    runner.emit(id, 'plan_result', { id: old.id, status: 'superseded' });
  }
  const event = runner.emit(id, 'plan', { id: randomBytes(6).toString('hex'), ...card, status: 'pending' });
  if (planKind(card) === 'plan') replaceOldCards(app, id);
  runner.broadcastTicket(id);
  app.notify(id, { kind: 'plan', summary: card.summary, eventId: event.id, ...(typeof card.to === 'string' ? { to: card.to } : {}) });
  return event;
}

/** A card for one person's own setting is theirs alone to answer: an approve, a no or a dismissal. */
export function onlyTheirs(card: { setting?: { scope: string }; to?: string }, name: string) {
  if (card.setting?.scope === 'Your own' && card.to && card.to !== name) throw new HttpError(403, `Only ${card.to} can answer this: it's their own setting`);
}
