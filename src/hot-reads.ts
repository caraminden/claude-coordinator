// The three hottest reads on the server's thread see writes still queued for the write worker, with no wait (#2404).
import type { EventRow, Ticket } from './db-rows.ts';
import type { Store } from './db.ts';
import { APP_INSTRUCTIONS, ticketSettingKeys } from './db-keys.ts';
import { movedKey } from './properties.ts';

/**
 * A minion by id, a setting by key and the open cards (#1656's recount, Nov 22-29: 229k, 154k and 93k reads past
 * queued writes; Cara, 2026-11-29, "Patch only the worst reads"). Each write in HOT_WRITES is noted as it is sent with
 * what it will change for them, and they read the file without waiting and lay those changes over it, so a stalled
 * disk costs them nothing and they never read older than a queued write. The few cases noted as unknown (a setting
 * whose value only the worker knows, a card a queued write would bring back) read as every other read does: after up
 * to READ_WAIT_MS for the queue (src/db-writer.ts). Every other read keeps that wait (no general guarantee).
 */
export const HOT_WRITES = {
  tickets: ['setTicketDir', 'deleteTicket', 'updateTicketQuietly', 'updateTicket', 'setLastActivity'],
  settings: ['setSetting', 'deleteSetting', 'setSettings', 'deleteTicket', 'updateTicket', 'deleteUser', 'setAppInstructions', 'setProjectSettings'],
  cards: ['insertEvent', 'setEventData', 'updateTicket', 'deleteTicket'],
};

type Patch = { seq: number; apply: (t: Ticket | undefined) => Ticket | undefined };
type Queued = { seq: number; name: string; args: unknown[] };
/** A setting's value once its queued write lands: its JSON (null: deleted), or unknown until the worker runs it. */
type Setting = { seq: number; json: string | null } | { seq: number; unknown: true };

const CARD_SCOPES: Record<string, (store: Store, ticketId: number, id: number) => boolean> = {
  'e.ticket_id = ?': (_, ticketId, id) => ticketId === id,
  't.project_id = ?': (store, ticketId, id) => store.getTicket(ticketId)?.project_id === id,
};
const parse = (json: string): Record<string, unknown> | null => {
  const d = JSON.parse(json);
  return d && typeof d === 'object' ? d : null;
};
/** cardQueries.openCardsWhere's test of a card's own data. */
const openData = (kind: string, json: string) => (kind === 'plan' ? parse(json)?.status === 'pending' : parse(json)?.settled == null);

/** Install the three reads on `store`; `fresh` runs a read without its wait for the queue. */
export function hotReads(store: Store, { applied, live, fresh }: { applied: () => number; live: () => boolean; fresh: <T>(read: () => T) => T }) {
  const tickets = new Map<number, Patch[]>();
  const settings = new Map<string, Setting>();
  const cards: Queued[] = [];
  const rawTicket = store.getTicket.bind(store);
  const rawSetting = store.getSetting.bind(store);
  const rawCards = store.openCardsWhere.bind(store);

  const patch = (id: number, seq: number, apply: Patch['apply']) => {
    const list = tickets.get(id) ?? [];
    list.push({ seq, apply });
    tickets.set(id, list);
  };
  const set = (key: string, seq: number, value: unknown) => settings.set(key, { seq, json: value === undefined ? null : JSON.stringify(value) });
  const columns = (fields: Record<string, unknown>) => {
    const copy = Object.fromEntries(Object.keys(fields).map((k) => [k, fields[k] ?? null]));
    return (t: Ticket | undefined) => t && Object.assign(t, copy);
  };

  /** What the write numbered `seq` will change for the three reads, noted as it goes to the worker. */
  const sent = (seq: number, name: string, args: unknown[]) => {
    switch (name) {
      case 'setSetting':
        return void set(args[0] as string, seq, args[1]);
      case 'deleteSetting':
        return void set(args[0] as string, seq, undefined);
      case 'setSettings':
        for (const [k, v] of Object.entries(args[0] as Record<string, unknown>)) set(k, seq, v);
        for (const k of (args[1] as string[] | undefined) ?? []) set(k, seq, undefined);
        return;
      case 'setAppInstructions':
        return void settings.set(APP_INSTRUCTIONS, { seq, unknown: true }); // stamped with the worker's clock
      case 'setProjectSettings': {
        const [id, fields] = args as [number, { onboarding?: unknown }];
        if (fields.onboarding) settings.set(`onboarding_opened:${id}`, { seq, unknown: true }); // a setup round opening, stamped by the worker
        return;
      }
      case 'deleteUser': {
        const id = args[0] as number;
        if (id > (store.getSetting<number>('user_id_high') ?? 0)) set('user_id_high', seq, id);
        return;
      }
      case 'setTicketDir': {
        const [id, cwd, branch] = args as [number, string, string | null];
        return patch(id, seq, (t) => t && Object.assign(t, { cwd, branch }));
      }
      case 'setLastActivity': {
        const [id, text] = args as [number, string];
        return patch(id, seq, (t) => t && Object.assign(t, { last_activity: text }));
      }
      case 'updateTicketQuietly':
        return patch(args[0] as number, seq, columns(args[1] as Record<string, unknown>));
      case 'updateTicket': {
        const [id, fields] = args as [number, Partial<Ticket>];
        if (!Object.keys(fields).length) return;
        const status = fields.status;
        // updateTicket's props.statusChanged: a minion opened again forgets where its ask moved.
        const before = status ? store.getTicket(id)?.status : undefined;
        if (before && status && before !== status && status !== 'closed') set(movedKey(id), seq, undefined);
        if (status) cards.push({ seq, name, args });
        const cols = columns(fields as Record<string, unknown>);
        const now = Date.now(); // shortcut: the worker stamps its own clock, a few ms later; the file's time wins once it lands
        return patch(id, seq, (t) => {
          if (!t) return t;
          const closedAt = status === 'closed' ? (t.status === 'closed' ? t.closed_at : now) : status ? null : t.closed_at;
          return Object.assign(cols(t)!, { closed_at: closedAt, updated_at: now });
        });
      }
      case 'deleteTicket': {
        const id = args[0] as number;
        for (const k of ticketSettingKeys(id)) set(k, seq, undefined);
        cards.push({ seq, name, args });
        return patch(id, seq, () => undefined);
      }
      case 'insertEvent':
        if (['plan', 'question', 'user_message'].includes(args[2] as string)) cards.push({ seq, name, args });
        return;
      case 'setEventData':
        return void cards.push({ seq, name, args });
    }
  };

  /** Forget what has landed: the file holds it now. */
  const landed = () => {
    const done = applied();
    while (cards.length && cards[0].seq <= done) cards.shift();
    for (const [id, list] of tickets) {
      const left = list.filter((p) => p.seq > done);
      if (left.length) tickets.set(id, left);
      else tickets.delete(id);
    }
    for (const [k, s] of settings) if (s.seq <= done) settings.delete(k);
  };
  const clear = () => (tickets.clear(), settings.clear(), (cards.length = 0));

  store.getTicket = (id: number) => {
    if (!live()) return rawTicket(id);
    // Taken before the read: a write landing during it is in the file and laid over again, which sets the same columns.
    const done = applied();
    const mine = tickets.get(id)?.filter((p) => p.seq > done) ?? [];
    let t = fresh(() => rawTicket(id));
    for (const p of mine) t = p.apply(t);
    return t;
  };

  store.getSetting = (<T>(key: string): T | null => {
    if (!live()) return rawSetting<T>(key);
    const s = settings.get(key);
    if (s && applied() < s.seq) {
      if ('unknown' in s) return rawSetting<T>(key);
      return s.json === null ? null : JSON.parse(s.json);
    }
    return fresh(() => rawSetting<T>(key));
  }) as typeof store.getSetting;

  store.openCardsWhere = (scope: string, id: number): EventRow[] => {
    if (!live()) return rawCards(scope, id);
    const done = applied();
    const queued = cards.filter((c) => c.seq > done);
    if (!queued.length) return fresh(() => rawCards(scope, id));
    const mine = CARD_SCOPES[scope];
    if (!mine) return rawCards(scope, id);
    const rows = new Map(fresh(() => rawCards(scope, id)).map((e) => [e.id, e]));
    for (const { name, args } of queued) {
      if (name === 'insertEvent') {
        const [eid, ticketId, kind, json, now] = args as [number | null, number, string, string, number];
        if (!mine(store, ticketId, id)) continue;
        if (eid === null) return rawCards(scope, id);
        if (kind !== 'user_message') {
          if (openData(kind, json)) rows.set(eid, { id: eid, ticket_id: ticketId, kind, data: json, created_at: now });
          continue;
        }
        // Only a card's own answer settles it; a typed message settles a card from before #812 (PERSON_WROTE): read those as before.
        const d = parse(json);
        const answers = ((d?.answer as { questionId?: unknown } | undefined)?.questionId ?? (d?.plan as { planId?: unknown } | undefined)?.planId) as unknown;
        for (const e of rows.values()) {
          if (e.ticket_id !== ticketId || e.id >= eid) continue;
          if (answers == null) {
            if (e.id <= store.typedHandlesUpTo) return rawCards(scope, id);
          } else if (answers === parse(e.data)?.id) rows.delete(e.id);
        }
      } else if (name === 'setEventData') {
        const [eid, data] = args as [number, unknown];
        const json = JSON.stringify(data);
        const e = rows.get(eid);
        if (e) {
          if (openData(e.kind, json)) rows.set(eid, { ...e, data: json });
          else rows.delete(eid);
          continue;
        }
        // A card it would open again still needs the answers after it checked: read as before.
        const was = fresh(() => store.getEvent(eid));
        if (was && (was.kind === 'plan' || was.kind === 'question') && openData(was.kind, json) && mine(store, was.ticket_id, id)) return rawCards(scope, id);
      } else if (name === 'updateTicket') {
        // A closed minion opened again: its cards were left out of the file's read.
        const [ticketId, fields] = args as [number, Partial<Ticket>];
        if (fields.status !== 'closed' && mine(store, ticketId, id) && fresh(() => rawTicket(ticketId))?.status === 'closed') return rawCards(scope, id);
      }
    }
    // Closes and deletes, queued or not: the minion as it will be once every queued write lands.
    return [...rows.values()].filter((e) => (store.getTicket(e.ticket_id)?.status ?? 'closed') !== 'closed').sort((a, b) => a.id - b.id);
  };

  return { sent, landed, clear };
}
