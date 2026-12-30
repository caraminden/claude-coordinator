// What went live from the minions a person owns (#3104, ADR 0077): the card over their Taskmaster's message box, its Got it,
// and the Taskmaster's own line at its next turn. One saved row per deployment, taken from what the Releases page reads, so
// every kind of target in every scheme counts the same way (src/gone-live-watch.ts); the words come from src/ship-words.ts when the card is read.
import type { DatabaseSync } from 'node:sqlite';
import type { Store } from './db.ts';
import type { LiveCard, LiveFailure, LiveItem, LiveWords } from '../public/types/live-card.d.ts';
import type { ShipWordsRow } from './ship-words.ts';
import { PARTS } from './show-parts.ts';

/** How long after a deployment went live its words may still be marked shipped: a landing writes them within minutes, a pull request once GitHub is asked. */
const LATE = { ship: 5 * 60_000, pr: 90 * 60_000 };
/** The setting that says since when deployments are counted (src/gone-live-watch.ts sets it): older ones had no words. */
export const SINCE = 'gone-live-since';
/** The kind of Citadel's own server among the release targets. */
export const OWN = 'citadel-server';
/** shortcut: the card reads this many of a scheme's newest deployments, until someone leaves more than that uncleared. */
const MOST = 500;
/** How many cleared lines the chat gets. */
const CLEARS = 50;

export type Outcome = 'live' | 'failed' | 'fixed';

export type Row = {
  id: number;
  project_id: number;
  target: string;
  name: string;
  kind: string;
  version: string;
  outcome: Outcome;
  link: string | null;
  back: number;
  at: number;
  seen: number;
  fixes: number | null;
};
/** A row with the minions in it. */
type Live = Row & { tickets: number[] };

const offKey = (user: number) => `gone-live-off:${user}`;
const toldKey = (coordinator: number) => `gone-live-told:${coordinator}`;

/** Citadel's own pages by the names people use for them, where src/show-parts.ts has no part so named. */
const PAGES: [RegExp, string][] = [
  [/^releases\b/i, '/releases'],
  [/\bminion rules\b/i, '/approvals'],
  [/\bmachines\b/i, '/machines'],
  [/\bfiles\b/i, '/shared'],
  [/\bschedules\b/i, '/schedules'],
  [/\bdecisions\b/i, '/decisions'],
  [/\breviewers\b/i, '/reviews'],
  [/\bmembers\b/i, '/members'],
  [/\busage\b/i, '/usage'],
  [/\byour account\b/i, '/account'],
  [/\bnotifications\b/i, '/notifications'],
  [/\borders\b/i, '/orders'],
  [/\bci\b/i, '/ci'],
  [/\bsettings\b/i, '/settings'],
];

const bare = (s: string) => s.toLowerCase().replace(/^the /, '').trim();

/** The page a ship named, as a button: a page of Citadel's, a route inside the app, or the app itself. */
export function pageLink(page: string, r: Pick<Row, 'project_id' | 'name' | 'kind' | 'link'>): LiveWords['page'] {
  if (r.kind === OWN) {
    if (!page) return null;
    if (page.startsWith('#/')) return { label: 'its page', href: page };
    const path = PAGES.find(([re]) => re.test(page))?.[1] ?? PARTS.find((p) => /^\/[^{]*$/.test(p.page) && bare(p.label) === bare(page))?.page;
    return { label: page, href: /^home\b/i.test(page) ? '#/' : path ? `#/p/${r.project_id}${path}` : null };
  }
  const label = page && !/^[#/]/.test(page) ? page : r.name;
  if (r.link) return { label, href: page.startsWith('#') && !r.link.includes('#') ? r.link + page : r.link };
  return page ? { label, href: null } : null;
}

export class GoneLive {
  private store: Store;
  private db: DatabaseSync;

  constructor(store: Store) {
    this.store = store;
    this.db = store.db;
  }

  /** Nothing counts before the watch first ran. */
  private get since(): number {
    return this.store.getSetting<number>(SINCE) ?? Number.MAX_SAFE_INTEGER;
  }

  // ---------- a person's card ----------

  private rows(project: number, from: number, to = Number.MAX_SAFE_INTEGER): Live[] {
    const rows = this.db.prepare('SELECT w.*, (SELECT json_group_array(ticket_id) FROM went_live_changes WHERE live_id = w.id) AS tickets FROM went_live w WHERE project_id = ? AND id > ? AND id <= ? AND at >= ? ORDER BY id DESC LIMIT ?').all(project, from, to, this.since, MOST) as (Row & { tickets: string })[];
    return rows.reverse().map((r) => ({ ...r, tickets: JSON.parse(r.tickets) as number[] }));
  }

  /** `rows` with only the minions `mine` says yes to, and only those that have one. */
  private only(rows: Live[], mine: (ticket: number) => boolean): Live[] {
    return rows.map((r) => ({ ...r, tickets: r.tickets.filter(mine) })).filter((r) => r.tickets.length);
  }

  private ownedBy(user: number) {
    const known = new Map<number, boolean>();
    return (id: number) => {
      if (!known.has(id)) known.set(id, !!this.store.getTicket(id) && this.store.minionOwner({ id }) === user);
      return known.get(id)!;
    };
  }

  private mark(user: number, project: number): number {
    return (this.db.prepare('SELECT max(to_id) AS id FROM live_clears WHERE user_id = ? AND project_id = ?').get(user, project) as { id: number | null }).id ?? 0;
  }

  isOn(user: number, project: number): boolean {
    return !(this.store.getSetting<number[]>(offKey(user)) ?? []).includes(project);
  }

  /** What waits on `user`'s Got it, up to the deployment `upto` while their card is open; with `clear`, what that Got it cleared. */
  card(user: number, project: number, { upto, clear }: { upto?: number; clear?: number } = {}): LiveCard | null {
    const past = clear === undefined ? null : (this.db.prepare('SELECT from_id, to_id FROM live_clears WHERE id = ? AND user_id = ? AND project_id = ?').get(clear, user, project) as { from_id: number; to_id: number } | undefined);
    if (past === undefined) return null;
    const on = this.isOn(user, project);
    const mark = this.mark(user, project);
    const all = past ? this.only(this.rows(project, past.from_id, past.to_id), this.ownedBy(user)) : on ? this.only(this.rows(project, mark), this.ownedBy(user)) : [];
    const rows = upto === undefined ? all : all.filter((r) => r.id <= upto);
    const live = rows.filter((r) => r.outcome === 'live');
    const clears = this.db.prepare('SELECT id, n, failed, at FROM live_clears WHERE user_id = ? AND project_id = ? AND n + failed > 0 ORDER BY id DESC LIMIT ?').all(user, project, CLEARS) as LiveCard['clears'];
    const chat = this.store.coordinatorFor(project, user);
    return {
      on,
      chat: chat && (chat.coordinator_of !== null || !this.store.isSplit(project)) ? chat.id : null,
      top: rows.at(-1)?.id ?? mark,
      n: live.length,
      more: all.filter((r) => r.outcome === 'live').length - live.length,
      since: live.length ? Math.min(...live.map((r) => r.at)) : null,
      items: this.items(user, live),
      failures: this.failures(rows),
      clears: clears.map((c) => ({ ...c })),
    };
  }

  private items(user: number, live: Live[]): LiveItem[] {
    const { store } = this;
    const by = new Map<number, Live[]>();
    for (const r of live) for (const t of r.tickets) by.set(t, [...(by.get(t) ?? []), r]);
    const items = [...by].map(([id, rows]): LiveItem => {
      const t = store.getTicket(id)!;
      const said = this.wordsIn(id, rows);
      const spoken = said.filter((s) => s.w.words);
      const newest = spoken.at(-1)?.w.id ?? null;
      return {
        ticket: id,
        number: t.number,
        title: t.title,
        open: t.status !== 'closed',
        at: Math.max(...rows.map((r) => r.at)),
        on: [...new Set(rows.filter((r) => r.kind !== 'main' && r.kind !== OWN).map((r) => r.name))],
        said: spoken.map(({ w, r }) => ({ words: w.words, steps: w.steps, page: pageLink(w.page, r) })),
        words: newest,
        mark: newest === null ? null : this.marked(user, newest),
      };
    });
    return items.sort((a, b) => b.at - a.at || b.ticket - a.ticket);
  }

  /** The ships of a minion that `rows` took live, oldest first, each with the first of them that did. */
  private wordsIn(ticket: number, rows: Live[]): { w: ShipWordsRow; r: Live }[] {
    const words = this.store.shipWords.of(ticket).filter((w) => w.finished_at !== null);
    const lives = this.db.prepare("SELECT w.id, w.target, w.version, w.seen FROM went_live_changes c JOIN went_live w ON w.id = c.live_id WHERE c.ticket_id = ? AND w.outcome = 'live' ORDER BY w.seen, w.id").all(ticket) as Pick<Live, 'id' | 'target' | 'version' | 'seen'>[];
    const taken = new Set<string>();
    const out = new Map<number, { w: ShipWordsRow; r: Live }>();
    for (const l of lives) {
      const free = words.filter((w) => w.said_at <= l.seen && !taken.has(`${l.target} ${w.id}`));
      const landed = free.filter((w) => w.finished_at! <= l.seen);
      // A ship marked finished a little late is this deployment's only when nothing else explains the minion being in it: else it is the next one's.
      // shortcut: two ships in one deployment, the second marked finished after it, leave the second's words out until the next: better than calling live what isn't. Save each deployment's commits when that is missed.
      const its = l.version.startsWith('ship ') ? words.filter((w) => l.version === `ship ${w.id}`) : landed.length ? landed : free.filter((w) => w.finished_at! <= l.seen + LATE[w.source]);
      const r = rows.find((x) => x.id === l.id);
      for (const w of its) {
        taken.add(`${l.target} ${w.id}`);
        if (r && !out.has(w.id)) out.set(w.id, { w, r });
      }
    }
    return [...out.values()].sort((a, b) => a.w.id - b.w.id);
  }

  private marked(user: number, words: number): LiveItem['mark'] {
    const m = this.db.prepare('SELECT mark, text, to_ticket, fresh FROM live_marks WHERE user_id = ? AND words_id = ?').get(user, words) as { mark: 'works' | 'off'; text: string; to_ticket: number | null; fresh: number } | undefined;
    const to = m?.to_ticket ? this.store.getTicket(m.to_ticket) : undefined;
    return m ? { is: m.mark, text: m.text, to: to ? { ticket: to.id, number: to.number, fresh: !!m.fresh } : null } : null;
  }

  /** What failed, with when it was fixed; and what was fixed since a Got it that had cleared the failure. */
  private failures(rows: Live[]): LiveFailure[] {
    const here = new Set(rows.filter((r) => r.outcome === 'failed').map((r) => r.id));
    const one = (r: Live, id: number, at: number, back: boolean, fixed: number | null): LiveFailure => ({
      id,
      at,
      name: r.kind === OWN ? null : r.name,
      numbers: r.tickets.map((x) => ({ ticket: x, number: this.store.getTicket(x)?.number ?? null })),
      back,
      fixed,
    });
    return rows
      .flatMap((r) => {
        if (r.outcome === 'failed') {
          const fix = this.db.prepare('SELECT at FROM went_live WHERE fixes = ?').get(r.id) as { at: number } | undefined;
          return [one(r, r.id, r.at, !!r.back, fix?.at ?? null)];
        }
        if (r.outcome !== 'fixed' || r.fixes === null || here.has(r.fixes)) return [];
        const f = this.db.prepare('SELECT at, back FROM went_live WHERE id = ? AND at >= ?').get(r.fixes, this.since) as { at: number; back: number } | undefined;
        return f ? [one(r, r.fixes, f.at, !!f.back, r.at)] : [];
      })
      .sort((a, b) => Number(a.fixed !== null) - Number(b.fixed !== null) || b.at - a.at);
  }

  // ---------- its buttons ----------

  /** Got it: clears everything up to the deployment `to` they were shown, never one after it. The line it leaves, or null when another tab had cleared it. */
  gotIt(user: number, project: number, to: number): number | null {
    const card = this.card(user, project, { upto: to });
    if (!card || !(card.n + card.failures.length)) return null;
    return this.clear(user, project, card.top, card.n, card.failures.length);
  }

  private clear(user: number, project: number, to: number, n: number, failed: number): number {
    return Number(this.db.prepare('INSERT INTO live_clears (user_id, project_id, from_id, to_id, n, failed, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(user, project, this.mark(user, project), to, n, failed, Date.now()).lastInsertRowid);
  }

  /** Undo of a Got it: only their newest one, as an older one's deployments sit under a later mark. */
  undo(user: number, project: number, clear: number): boolean {
    const last = this.db.prepare('SELECT max(id) AS id FROM live_clears WHERE user_id = ? AND project_id = ?').get(user, project) as { id: number | null };
    return last.id === clear && this.db.prepare('DELETE FROM live_clears WHERE id = ?').run(clear).changes > 0;
  }

  /** Works, Something's off (with what they wrote and who got it), or null to take it back. Only on words of this scheme. */
  setMark(user: number, project: number, words: number, is: 'works' | 'off' | null, text = '', to: number | null = null, fresh = false): boolean {
    if (!this.db.prepare('SELECT 1 FROM ship_words WHERE id = ? AND project_id = ?').get(words, project)) return false;
    if (is === null) this.db.prepare('DELETE FROM live_marks WHERE user_id = ? AND words_id = ?').run(user, words);
    else this.db.prepare('INSERT OR REPLACE INTO live_marks (user_id, words_id, mark, text, to_ticket, fresh, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(user, words, is, text, to, Number(fresh), Date.now());
    return true;
  }

  /** Their switch for one scheme. Back on, the card starts from now rather than with all that went live meanwhile. */
  turn(user: number, project: number, on: boolean) {
    if (on === this.isOn(user, project)) return;
    const off = (this.store.getSetting<number[]>(offKey(user)) ?? []).filter((p) => p !== project);
    this.store.setSetting(offKey(user), on ? off : [...off, project]);
    if (on) this.clear(user, project, this.newest(project), 0, 0);
  }

  private newest(project: number): number {
    return (this.db.prepare('SELECT max(id) AS id FROM went_live WHERE project_id = ?').get(project) as { id: number | null }).id ?? 0;
  }

  // ---------- the Taskmaster's line ----------

  /** What went live since this Taskmaster's last turn, from its person's minions (every minion, for a scheme's shared one), in one line; none for the Overlord of a split scheme. */
  taskmasterLine(c: { id: number; project_id: number; coordinator_of: number | null }): string | null {
    const { store } = this;
    if (c.coordinator_of === null && store.isSplit(c.project_id)) return null;
    const from = store.getSetting<number>(toldKey(c.id)) ?? 0;
    const top = this.newest(c.project_id);
    if (top <= from) return null;
    store.setSetting(toldKey(c.id), top);
    const rows = this.only(this.rows(c.project_id, from), c.coordinator_of === null ? (id) => !!store.getTicket(id) : this.ownedBy(c.coordinator_of));
    const items = this.items(
      0,
      rows.filter((r) => r.outcome === 'live'),
    );
    const failed = this.failures(rows).filter((f) => !f.fixed);
    if (!items.length && !failed.length) return null;
    const spoken = items.filter((i) => i.said.length);
    const said = spoken.slice(0, 3).map((i) => `#${i.number} ("${i.said.at(-1)!.words}")`);
    const rest = items.length - said.length;
    const parts = [...said, ...(rest ? [`${rest} ${said.length ? 'more' : rest === 1 ? 'change with nothing for people to see' : 'changes with nothing for people to see'}`] : [])];
    const list = parts.length ? `Went live since your last turn: ${parts.join(', ')}.` : '';
    const bad = failed.length
      ? ` Failed and not fixed yet: a deployment with ${failed
          .flatMap((f) => f.numbers.map((n) => `#${n.number}`))
          .slice(0, 6)
          .join(', ')}.`
      : '';
    // A shared Taskmaster's line can hold minions nobody owns, which are on no one's card.
    const card = c.coordinator_of !== null && this.isOn(c.coordinator_of, c.project_id) ? " Their owner sees this on a card over your chat, so don't repeat it unasked." : '';
    return `${list}${bad}${card}`.trim();
  }
}
