// The three hottest reads on the server's thread see writes still queued for the write worker, with no wait (#2404).
import { NOT_PEOPLE } from './auth.ts';
import { type EventRow, onboardingOpen, type Project, type Ticket } from './db-rows.ts';
import type { Store } from './db.ts';
import type { DeliveryRow } from './db/deliveries.ts';
import { APP_INSTRUCTIONS, ticketSettingKeys } from './db-keys.ts';
import { movedKey } from './properties.ts';
import { inScope } from './read-scope.ts';

/**
 * A minion by id, a setting by key and the open cards (#1656's recount, Nov 22-29: 229k, 154k and 93k reads past
 * queued writes; Cara, 2026-11-29, "Patch only the worst reads"). Each write in HOT_WRITES is noted as it is sent with
 * what it will change for them, and they read the file without waiting and lay those changes over it, so a stalled
 * disk costs them nothing and they never read older than a queued write. The few cases noted as unknown (a setting
 * whose value only the worker knows, a card a queued write would bring back) read as every other read does: after up
 * to READ_WAIT_MS for the queue (src/db-writer.ts). Every other read keeps that wait (no general guarantee).
 */
export const HOT_WRITES = {
  tickets: ['addTicket', 'setTicketDir', 'deleteTicket', 'updateTicketQuietly', 'updateTicket', 'setLastActivity', 'deleteUser', 'props.write', 'props.joinEffort'],
  settings: ['setSetting', 'deleteSetting', 'setSettings', 'deleteTicket', 'updateTicket', 'deleteUser', 'setAppInstructions', 'setProjectSettings'],
  cards: ['insertEvent', 'setEventData', 'updateTicket', 'deleteTicket'],
  deliveries: ['putDeliveries', 'pruneDeliveries'],
};

type Patch = { seq: number; apply: (t: Ticket | undefined) => Ticket | undefined };
type Queued = { seq: number; name: string; args: unknown[] };
/** A setting's value once its queued write lands: its JSON (null: deleted). */
type Setting = { seq: number; json: string | null };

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
const notPeople = new Set([...NOT_PEOPLE, 'Mandate'].map((n) => n.toLowerCase()));
/** src/db/cards.ts PERSON_WROTE: a person typed message `d` in the chat, which settles a card from before #812. */
const personWrote = (d: Record<string, unknown> | null) => {
  const author = typeof d?.author === 'string' ? d.author : '';
  return d?.from == null && d?.mail == null && d?.brief == null && !notPeople.has(author.toLowerCase()) && !author.startsWith('#');
};

/** Install the three reads on `store`; `fresh` runs a read without its wait for the queue. */
export function hotReads(store: Store, { applied, live, fresh }: { applied: () => number; live: () => boolean; fresh: <T>(read: () => T) => T }) {
  const tickets = new Map<number, Patch[]>();
  const everyTicket: Patch[] = []; // a person's delete clears person_id on their minions (ON DELETE SET NULL)
  const onboarding = new Map<number, { seq: number; value: Project['onboarding'] }>(); // a scheme's setup stage, queued
  const settings = new Map<string, Setting>();
  const cards: Queued[] = [];
  const deliveries = new Map<number, { seq: number; row: DeliveryRow }>();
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
      case 'runBatch':
        for (const [n, a] of args[0] as [string, unknown[]][]) sent(seq, n, a);
        return;
      case 'pruneDeliveries':
        return; // rows that ended days ago: read until it lands
      case 'putDeliveries':
        for (const row of args[0] as DeliveryRow[]) deliveries.set(row.id, { seq, row });
        return;
      case 'setSetting':
        return void set(args[0] as string, seq, args[1]);
      case 'deleteSetting':
        return void set(args[0] as string, seq, undefined);
      case 'setSettings':
        for (const [k, v] of Object.entries(args[0] as Record<string, unknown>)) set(k, seq, v);
        for (const k of (args[1] as string[] | undefined) ?? []) set(k, seq, undefined);
        return;
      case 'setAppInstructions': {
        const [text, by] = args as [string, string];
        return void set(APP_INSTRUCTIONS, seq, { text, by, at: Date.now() }); // shortcut: `at` on this thread's clock until it lands
      }
      case 'setProjectSettings': {
        // Its setup round opening (#180), as it decides: on the stage the scheme will have once the writes before it land.
        const [id, fields] = args as [number, Partial<Pick<Project, 'onboarding'>>];
        if (!fields.onboarding) return;
        const queued = onboarding.get(id)?.value;
        const was = queued === undefined ? fresh(() => store.getProject(id)) : { onboarding: queued };
        if (onboardingOpen({ onboarding: fields.onboarding }) && (fields.onboarding === 'interview' || (was && !onboardingOpen(was)))) set(`onboarding_opened:${id}`, seq, Date.now());
        return void onboarding.set(id, { seq, value: fields.onboarding });
      }
      case 'deleteUser': {
        const id = args[0] as number;
        if (id > (store.getSetting<number>('user_id_high') ?? 0)) set('user_id_high', seq, id);
        return void everyTicket.push({ seq, apply: (t) => (t?.person_id === id ? Object.assign(t, { person_id: null }) : t) });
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
      case 'addTicket':
        return; // nobody has its id before it is in the file
      case 'props.joinEffort':
        return; // the property alone: no column of the minion's row
      case 'props.write': {
        const [type, id, plan] = args as Parameters<Store['props']['write']>;
        const build = type === 'minion' && plan.find((p) => p.k.key === 'build');
        return build ? patch(id, seq, (t) => t && { ...t, build: Number(build.values[0]) || null }) : undefined;
      }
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
          return Object.assign(cols(t)!, { closed_at: closedAt, updated_at: now, ...('note' in fields ? { note_at: fields.note ? now : null } : {}) });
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
    while (everyTicket.length && everyTicket[0].seq <= done) everyTicket.shift();
    for (const [id, o] of onboarding) if (o.seq <= done) onboarding.delete(id);
    for (const [id, list] of tickets) {
      const left = list.filter((p) => p.seq > done);
      if (left.length) tickets.set(id, left);
      else tickets.delete(id);
    }
    for (const [k, s] of settings) if (s.seq <= done) settings.delete(k);
    for (const [id, d] of deliveries) if (d.seq <= done) deliveries.delete(id);
  };
  const clear = () => (tickets.clear(), settings.clear(), deliveries.clear(), onboarding.clear(), (cards.length = 0), (everyTicket.length = 0));
  /** What is noted now, to go back to: a batch's writes are noted while it gathers them, before it is sent or given up. */
  const mark = () => {
    const maps = [tickets, onboarding, settings, deliveries].map((m) => [m as Map<unknown, unknown>, [...m].map(([k, v]) => [k, Array.isArray(v) ? [...v] : v] as const)] as const);
    const lists = [everyTicket, cards].map((l) => [l as unknown[], l.length] as const);
    return () => {
      for (const [m, was] of maps) {
        m.clear();
        for (const [k, v] of was) m.set(k, v);
      }
      for (const [l, n] of lists) l.length = n;
    };
  };
  // Inside a read scope a row is read once and kept (src/read-scope.ts), maybe before a write that lands during it: lay
  // on everything not yet forgotten (landed() runs between tasks, never inside a scope). Outside one, only what is
  // still queued, so a write here after the queue (a value write, raw SQL) isn't undone by one before it.
  const after = () => (inScope(store.db) ? -1 : applied());

  store.fresh = (read) => (live() ? fresh(read) : read());
  store.queuedDeliveries = () => {
    const done = live() ? after() : Number.POSITIVE_INFINITY;
    return new Map([...deliveries].filter(([, d]) => d.seq > done).map(([id, d]) => [id, d.row]));
  };

  store.getTicket = (id: number) => {
    if (!live()) return rawTicket(id);
    // Taken before the read: a write landing during it is in the file and laid over again, which sets the same columns.
    const done = after();
    const mine = [...(tickets.get(id) ?? []), ...everyTicket].filter((p) => p.seq > done).sort((a, b) => a.seq - b.seq);
    let t = fresh(() => rawTicket(id));
    for (const p of mine) t = p.apply(t);
    return t;
  };

  store.getSetting = (<T>(key: string): T | null => {
    if (!live()) return rawSetting<T>(key);
    const s = settings.get(key);
    if (s && after() < s.seq) return s.json === null ? null : JSON.parse(s.json);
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
    // A closed minion opened again: its cards were left out of the file's read, so read them without that test.
    for (const { name, args } of queued) {
      const [ticketId, fields] = args as [number, Partial<Ticket>];
      if (name !== 'updateTicket' || fields.status === 'closed' || !mine(store, ticketId, id) || fresh(() => rawTicket(ticketId))?.status !== 'closed') continue;
      for (const e of fresh(() => rawCards('e.ticket_id = ?', ticketId, true))) rows.set(e.id, e);
    }
    // Cards still queued, open or not (a queued edit can open one), and the ones a queued answer took off.
    const posted = new Map<number, EventRow>();
    const answered = new Set<number>();
    for (const { name, args } of queued) {
      if (name === 'insertEvent') {
        const [eid, ticketId, kind, json, now] = args as [number | null, number, string, string, number];
        if (!mine(store, ticketId, id)) continue;
        if (eid === null) return rawCards(scope, id);
        if (kind !== 'user_message') {
          const e = { id: eid, ticket_id: ticketId, kind, data: json, created_at: now };
          posted.set(eid, e);
          if (openData(kind, json)) rows.set(eid, e);
          continue;
        }
        // Only a card's own answer settles it, and a person's typed message one from before #812 that names no one.
        const d = parse(json);
        const answers = ((d?.answer as { questionId?: unknown } | undefined)?.questionId ?? (d?.plan as { planId?: unknown } | undefined)?.planId) as unknown;
        for (const e of [...rows.values(), ...posted.values()]) {
          if (e.ticket_id !== ticketId || e.id >= eid) continue;
          const card = parse(e.data);
          if (answers == null ? e.id <= store.typedHandlesUpTo && personWrote(d) && card?.to == null : answers === card?.id) {
            rows.delete(e.id);
            answered.add(e.id);
          }
        }
      } else if (name === 'setEventData') {
        const [eid, data] = args as [number, unknown];
        const json = JSON.stringify(data);
        const e = rows.get(eid) ?? posted.get(eid);
        if (e) {
          if (posted.has(eid)) posted.set(eid, { ...e, data: json });
          if (openData(e.kind, json) && !answered.has(eid)) rows.set(eid, { ...e, data: json });
          else rows.delete(eid);
          continue;
        }
        if (answered.has(eid)) continue;
        // A card in the file it would open again still needs the file's answers after it: read as before.
        const was = fresh(() => store.getEvent(eid));
        if (was && (was.kind === 'plan' || was.kind === 'question') && openData(was.kind, json) && mine(store, was.ticket_id, id)) return rawCards(scope, id);
      }
    }
    // Closes and deletes, queued or not: the minion as it will be once every queued write lands.
    return [...rows.values()].filter((e) => (store.getTicket(e.ticket_id)?.status ?? 'closed') !== 'closed').sort((a, b) => a.id - b.id);
  };

  return { sent, landed, clear, mark };
}
