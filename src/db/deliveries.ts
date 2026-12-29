// The one outbox's table (ADR 0021, #1385): every saved "send this later" row. src/outbox.ts is the only writer.
import { beginWrite } from '../db-begin.ts';
import type { Store } from '../db.ts';
import type { AlertBatch } from '../alert-wakes.ts';
import type { Armed } from '../ci-armed.ts';
import type { Relay, RelayAfter } from '../wake.ts';
import { inScope, scoped } from '../read-scope.ts';

export type DeliveryState = 'waiting' | 'held' | 'sending' | 'sent' | 'dropped' | 'failed';

/** Each outbox kind's two JSON columns: `when_arg` (what it waits on) and `payload` (what it sends). Its module writes both. */
type Shapes = {
  /** src/wake.ts: wake the minion once `when_arg`'s commit (null: the server's next commit) is live. `text` and `light` are set when it is met. */
  wake_when_live: { when_arg: string | null; payload: { reason: string; since: string | null; light?: boolean; text?: string } };
  /** src/wake.ts: a note `ticket` sends once its commit `when_arg` ships or is live, and each `after` minion's work too; `batch` groups the ones met together. */
  relay: { when_arg: string; payload: { ticket: number; to: Relay['to']; text: string; after?: RelayAfter[]; batch?: number } };
  /** src/wake.ts: a sealed minion's brief, held until minion `after`'s work is live or merged. `why` is set when it is met. */
  chain: { when_arg: { after: number; base: string | null; since?: number }; payload: { message: string; from: string; reason: string; told?: true; why?: string } };
  /** src/wake.ts: wake_at, due at `when_arg` (ms). */
  wake_at: { when_arg: number; payload: { note: string; setBy: string } };
  /** src/file-wake.ts: wake once a file matching the glob `when_arg` (relative to the scheme's shared folder) is there. */
  file_wake: { when_arg: string; payload: { reason: string } };
  /** src/ci-health.ts: wake once the runners labelled `when_arg` are back. `text` is set when it is met. */
  runners_back: { when_arg: string; payload: { reason: string; text?: string; starved_at?: number } };
  /** src/ci-armed.ts: a card or Taskmaster message armed for CI on commit `when_arg`. */
  ci_armed: { when_arg: string; payload: Armed };
  /** src/alert-wakes.ts: one scheme's batch of alerts for its Taskmaster. */
  alert: { when_arg: null; payload: AlertBatch };
  /** src/app-requests.ts: how a minion's request to a contraption ended (#2459), keyed on the request id. */
  app_request: { when_arg: number; payload: { text: string } };
  /** src/box-jobs.ts: news from a test box job. */
  box_job: { when_arg: number; payload: { text: string; job?: string; start?: boolean; fyi?: true } };
  /** src/kit-ui-check.ts: a scheme's tests broke on a kit change (#2830), for its Taskmaster and the minions that shipped it. */
  kit_ui: { when_arg: null; payload: { text: string } };
};
export type DeliveryKind = keyof Shapes;

type DeliveryBase = {
  id: number;
  project_id: number;
  to_kind: 'minion' | 'taskmaster';
  to_id: number;
  when_kind: string;
  set_by: string;
  state: DeliveryState;
  due: number | null;
  met_at: number | null;
  dedupe_key: string | null;
  origin: string | null;
  attempts: number;
  last_error: string | null;
  reason: string | null;
  /** The runner event a `sending` row was handed as: it is sent once a turn carrying that event starts. */
  event_id: number | null;
  created_at: number;
  updated_at: number;
};
type AnyDelivery = { [P in DeliveryKind]: DeliveryBase & { kind: P } & Shapes[P] }[DeliveryKind];
type AnyNewDelivery = {
  [P in DeliveryKind]: Pick<DeliveryBase, 'project_id' | 'to_kind' | 'to_id' | 'when_kind' | 'set_by'> & Partial<Pick<DeliveryBase, 'id' | 'state' | 'due' | 'met_at' | 'dedupe_key' | 'origin' | 'reason'>> & { kind: P; when_arg?: Shapes[P]['when_arg']; payload?: Shapes[P]['payload'] };
}[DeliveryKind];
/** A row of kind K (any kind by default): its `kind` says which `when_arg` and `payload` it holds. */
export type Delivery<K extends DeliveryKind = DeliveryKind> = Extract<AnyDelivery, { kind: K }>;
export type NewDelivery<K extends DeliveryKind = DeliveryKind> = Extract<AnyNewDelivery, { kind: K }>;
export type DeliveryPatch = Partial<Pick<DeliveryBase, 'state' | 'due' | 'met_at' | 'attempts' | 'last_error' | 'reason' | 'event_id'> & Pick<Delivery, 'when_arg' | 'payload'>>;
export type DeliveryQuery = { kind?: DeliveryKind; to?: number; toKind?: string; states?: DeliveryState[]; dedupe?: string };

// The states of a row not yet sent or dropped, which a read scope keeps.
const LIVE: DeliveryState[] = ['waiting', 'held', 'sending'];
/** A row as stored: both JSON columns still text. */
export type DeliveryRow = DeliveryBase & { kind: DeliveryKind; when_arg: string; payload: string };
const row = (r: DeliveryRow): Delivery => ({ ...r, when_arg: JSON.parse(r.when_arg), payload: JSON.parse(r.payload) });
const PATCHABLE = new Set(['when_arg', 'payload', 'state', 'due', 'met_at', 'attempts', 'last_error', 'reason', 'event_id']);

const COLS = ['project_id', 'kind', 'to_kind', 'to_id', 'when_kind', 'when_arg', 'payload', 'set_by', 'state', 'due', 'met_at', 'dedupe_key', 'origin', 'attempts', 'last_error', 'reason', 'event_id', 'created_at', 'updated_at'] as const;

const newRow = (id: number, d: NewDelivery, now: number): DeliveryRow => ({
  id,
  project_id: d.project_id,
  kind: d.kind,
  to_kind: d.to_kind,
  to_id: d.to_id,
  when_kind: d.when_kind,
  when_arg: JSON.stringify(d.when_arg ?? null),
  payload: JSON.stringify(d.payload ?? {}),
  set_by: d.set_by,
  state: d.state ?? 'waiting',
  due: d.due ?? null,
  met_at: d.met_at ?? null,
  dedupe_key: d.dedupe_key ?? null,
  origin: d.origin ?? null,
  attempts: 0,
  last_error: null,
  reason: d.reason ?? null,
  event_id: null,
  created_at: now,
  updated_at: now,
});

function insert(store: Store, r: DeliveryRow): boolean {
  return store.db.prepare(`INSERT INTO deliveries (id, ${COLS.join(', ')}) VALUES (?, ${COLS.map(() => '?').join(', ')}) ON CONFLICT (origin) DO NOTHING`).run(r.id, ...COLS.map((c) => r[c])).changes > 0;
}

const lastId = (store: Store) => (store.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'deliveries'").get() as { seq: number } | undefined)?.seq ?? 0;

/** Lay the rows still queued for the write worker over what the file holds, keeping those `keep` takes, in id order. */
function laid(store: Store, read: () => DeliveryRow[], keep: (r: DeliveryRow) => boolean): DeliveryRow[] {
  const queued = store.queuedDeliveries(); // before the read: a row landing during it is laid over itself
  const rows = store.fresh(read);
  if (!queued.size) return rows;
  return [...rows.filter((r) => !queued.has(r.id)), ...[...queued.values()].filter(keep)].sort((a, b) => a.id - b.id);
}

/**
 * A change is worked out here, from the row as it is with every queued write on it, and the whole row goes to the write
 * worker (putDeliveries): the answer (the row, whether a claim won) never waits for the disk (#3080). Sound because
 * src/outbox.ts's server is the table's one writer.
 */
export const deliveryQueries = {
  /** Add a row and return it. */
  addDelivery(this: Store, d: NewDelivery, now = Date.now()): Delivery {
    const id =
      d.id ??
      Math.max(
        this.lastDelivery,
        this.fresh(() => lastId(this)),
      ) + 1;
    const r = newRow(id, d, now);
    if (r.dedupe_key != null && ['waiting', 'held'].includes(r.state) && this.listDeliveries({ kind: r.kind, dedupe: r.dedupe_key, states: ['waiting', 'held'] }).length) throw new Error(`a ${r.kind} row with the key ${r.dedupe_key} is already waiting`);
    this.lastDelivery = Math.max(this.lastDelivery, id);
    this.putDeliveries([r]);
    return row(r);
  },

  /** Store rows whole, in order: again does nothing more, so a write run twice (a worker that died) is harmless. */
  putDeliveries(this: Store, rows: DeliveryRow[]) {
    const update = this.db.prepare(`UPDATE deliveries SET ${COLS.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`);
    for (const r of rows) if (!update.run(...COLS.map((c) => r[c]), r.id).changes) insert(this, r);
  },

  getDelivery(this: Store, id: number): Delivery | undefined {
    const queued = this.queuedDeliveries().get(id);
    const r = queued ?? this.fresh(() => this.db.prepare('SELECT * FROM deliveries WHERE id = ?').get(id));
    return r ? row(r as unknown as DeliveryRow) : undefined;
  },

  /** Rows in id order, narrowed by kind, target (a minion's id unless toKind says otherwise), states or dedupe key. */
  listDeliveries(this: Store, q: DeliveryQuery = {}): Delivery[] {
    const keep = (r: DeliveryRow) => (q.kind == null || r.kind === q.kind) && (q.to == null || (r.to_kind === (q.toKind ?? 'minion') && Number(r.to_id) === Number(q.to))) && (q.dedupe == null || r.dedupe_key === q.dedupe) && (!q.states?.length || q.states.includes(r.state));
    // In a read scope (src/read-scope.ts) every row still to go is read once (or every row in the states asked, which the
    // prune keeps short), and each ask for some of them filters that: a scheme's list asked twice a minion (#1527).
    if (inScope(this.db) && q.dedupe == null && q.states?.length) {
      const states = q.states.every((s) => LIVE.includes(s)) ? LIVE : [...new Set(q.states)].sort();
      const file = () => scoped(this.db, `deliveries:${states.join(',')}`, () => this.db.prepare(`SELECT * FROM deliveries WHERE state IN (${states.map(() => '?').join(', ')}) ORDER BY id`).all(...states) as unknown as DeliveryRow[]);
      return laid(this, file, keep).filter(keep).map(row);
    }
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (q.kind != null) where.push('kind = ?'), args.push(q.kind);
    if (q.to != null) where.push('to_kind = ? AND to_id = ?'), args.push(q.toKind ?? 'minion', q.to);
    if (q.dedupe != null) where.push('dedupe_key = ?'), args.push(q.dedupe);
    if (q.states?.length) where.push(`state IN (${q.states.map(() => '?').join(', ')})`), args.push(...q.states);
    return laid(this, () => this.db.prepare(`SELECT * FROM deliveries ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id`).all(...args) as unknown as DeliveryRow[], keep).map(row);
  },

  /** Change a row, only if it is still in one of `from` (when given). True if it changed: a claim that lost says false. */
  updateDelivery(this: Store, id: number, patch: DeliveryPatch, from?: DeliveryState[], now = Date.now()): boolean {
    const me = this.getDelivery(id);
    if (!me || (from?.length && !from.includes(me.state))) return false;
    // A row going back to waiting or held while a twin with its dedupe key already is would break the unique index and
    // abort the outbox pass (#1431): it is dropped as the twin's duplicate instead (the twin carries the newer payload).
    const waits: DeliveryState[] = ['waiting', 'held'];
    if (patch.state && waits.includes(patch.state) && me.dedupe_key != null && !waits.includes(me.state) && this.listDeliveries({ kind: me.kind, dedupe: me.dedupe_key, states: waits }).length) patch = { state: 'dropped', reason: 'a newer row with the same key is waiting' };
    const next: Record<string, unknown> = { ...me, updated_at: now };
    for (const k of Object.keys(patch) as (keyof DeliveryPatch)[]) if (PATCHABLE.has(k)) next[k] = patch[k] ?? null;
    this.putDeliveries([{ ...next, when_arg: JSON.stringify(next.when_arg), payload: JSON.stringify(next.payload) } as DeliveryRow]);
    return true;
  },

  /** Delete sent rows older than `sentBefore` and dropped or failed rows older than `endedBefore`. */
  pruneDeliveries(this: Store, sentBefore: number, endedBefore: number) {
    this.db.prepare("DELETE FROM deliveries WHERE (state = 'sent' AND updated_at < ?) OR (state IN ('dropped', 'failed') AND updated_at < ?)").run(sentBefore, endedBefore);
  },

  /** Whether a turn of `ticketId` started after event `eventId` was posted: its session's init comes after it (output alone could be the turn it queued behind). */
  turnSince(this: Store, ticketId: number, eventId: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM events WHERE ticket_id = ? AND kind = 'claude' AND id > ? AND json_extract(data, '$.subtype') = 'init' LIMIT 1").get(ticketId, eventId);
  },

  /**
   * Run `fn`'s writes in one transaction, so the settings it writes commit with its rows or not at all (alert wakes' `told`,
   * #1392). With a write worker they are gathered and sent as one write (runBatch, src/db-writer.ts), which `fn`'s own reads
   * of deliveries, settings and tickets see; so only the writes the worker runs may be made in it.
   */
  deliveryTransaction<T>(this: Store, fn: () => T): T {
    beginWrite(this.db);
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  },

  /** The writes of one deliveryTransaction: a method's name ('setSetting', 'props.setBuild') and its arguments each. */
  runBatch(this: Store, writes: [name: string, args: unknown[]][]) {
    this.deliveryTransaction(() => {
      for (const [name, args] of writes) {
        const path = name.split('.');
        const obj = path.slice(0, -1).reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], this) as Record<string, (...a: unknown[]) => unknown>;
        obj[path.at(-1)!](...args);
      }
    });
  },

  /**
   * Move an old settings key's rows into the table and empty the key, in one transaction: all of them or none (ADR 0021,
   * "Steps"). A row keeps its old id when the table never used it, so an id a minion remembers still names its wake; an
   * `origin` already moved is skipped. Returns the rows added.
   */
  importDeliveries(this: Store, key: string, rows: NewDelivery[], now = Date.now()): Delivery[] {
    const ids: number[] = [];
    beginWrite(this.db);
    try {
      for (const d of [...rows].sort((a, b) => (a.id ?? 0) - (b.id ?? 0))) {
        const last = Math.max(this.lastDelivery, lastId(this));
        const id = d.id != null && d.id > last ? d.id : last + 1;
        if (insert(this, newRow(id, d, now))) ids.push((this.lastDelivery = id));
      }
      this.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return ids.map((id) => this.getDelivery(id)!);
  },
};
