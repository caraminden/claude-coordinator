// What each ship changed for people, in its minion's own words, and Citadel's own failed deployments (ADR 0074). The words come
// with the hand-off (hand_off_land) or just before the pull request (log_learned), wait as an unfinished row, and are finished
// once the ship landed or the pull request merged. A ship that gave none counts as behind the scenes; words never refuse one.
import type { DatabaseSync } from 'node:sqlite';
import { untilSaved, type App } from './http.ts';
import type { Project, Store, Ticket } from './db.ts';
import { restartWorked } from './urgent-fixes.ts';

const MAX_WORDS = 300;
const MAX_PAGE = 120;
const MAX_STEPS = 2;
const MAX_STEP = 200;

export interface Words {
  /** One plain sentence: what changed for a person. '' for behind the scenes. */
  words: string;
  /** The page to open, as people name it; '' for none. */
  page: string;
  /** What to try there. */
  steps: string[];
}

export interface ShipWordsRow extends Words {
  id: number;
  project_id: number;
  ticket_id: number;
  /** 'ship': tools/land.sh ran it; 'pr': a pull request. */
  source: 'ship' | 'pr';
  /** The build branch it merged into: not on main until the build ships. */
  into_build: string | null;
  pr: number | null;
  said_at: number;
  /** When it landed or merged; null while it is on its way. */
  finished_at: number | null;
}

export interface DeployFailure {
  id: number;
  project_id: number;
  /** The commit the deployment was for, short. */
  head: string;
  /** The minions in it, by id. */
  tickets: number[];
  /** Whether the version before it runs. */
  back: boolean;
  at: number;
  fixed_at: number | null;
}

const line = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max).trim() : '');

/** `words`, `words_page` and `words_try` of a tool call, tidied: cut, never refused. */
export function parseWords(body: Record<string, unknown>): Words {
  const words = line(body.words, MAX_WORDS);
  if (!words || /^(nothing|none|n\/?a|-+)[.!]?$/i.test(words)) return { words: '', page: '', steps: [] };
  const steps = (Array.isArray(body.words_try) ? body.words_try : [body.words_try]).map((s) => line(s, MAX_STEP)).filter(Boolean);
  return { words, page: line(body.words_page, MAX_PAGE), steps: steps.slice(0, MAX_STEPS) };
}

/** The words of a call, or null when it came with none: "nothing" is an answer, leaving them out is not. */
export const givenWords = (body: Record<string, unknown>): Words | null => (line(body.words, MAX_WORDS) ? parseWords(body) : null);

/** What the tool's reply says of a ship's words; `kept`: those saved for the ship on its way (ShipWords.waiting), which outrank the call's. */
export function wordsReply(body: Record<string, unknown>, kept: Words | null = null): string {
  const given = givenWords(body);
  const w = kept ?? given;
  if (w?.words) return `People read, once it's live${given?.words === w.words ? '' : ' (the words you gave before; only another sentence replaces them)'}: "${w.words}"`;
  if (given) return 'It counts as behind the scenes: nothing for people to see.';
  return 'It came with no words, so it counts as behind the scenes: people are told nothing of it.';
}

type Row = Omit<ShipWordsRow, 'steps'> & { steps: string };
type FailureRow = Omit<DeployFailure, 'tickets' | 'back'> & { tickets: string; back: number };

export class ShipWords {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** The words of a ship on its way, in place of its minion's last unfinished ones. Only another sentence replaces a
   * sentence: a retry with none, or "nothing", may bring only a fix to work that reached main before (a push or a deploy failed after). */
  say(t: Pick<Ticket, 'id' | 'project_id'>, given: Words | null, source: 'ship' | 'pr', into: string | null = null, now = Date.now()) {
    const w = given?.words ? given : (this.waiting(t.id, source) ?? NONE);
    const old = this.of(t.id).filter((r) => r.source === source && r.finished_at === null);
    // The new row first: a slow disk can refuse either write, and a retry with no words reads the old ones again (#3153).
    this.insert(t, w, source, into, null, now, null);
    for (const r of old) this.db.prepare('DELETE FROM ship_words WHERE id = ?').run(r.id);
  }

  /** A ship of tools/land.sh landed: its words are kept, or an empty row when it was handed off before there were any. */
  landed(t: Pick<Ticket, 'id' | 'project_id'>, now = Date.now()) {
    if (!this.finish(t.id, 'ship', null, now)) this.insert(t, NONE, 'ship', null, null, now, now);
  }

  /** A pull request of this minion merged. Seen again it does nothing. In a scheme that ships with tools/land.sh only one logged as a pull request counts: GitHub calls a landed branch's merged too. */
  merged(t: Pick<Ticket, 'id' | 'project_id'>, path: Project['ship_path'], pr: number, into: string | null = null, now = Date.now()) {
    if (this.db.prepare('SELECT 1 FROM ship_words WHERE ticket_id = ? AND pr = ?').get(t.id, pr)) return;
    if (this.finish(t.id, 'pr', pr, now, into) || !path.startsWith('pr-')) return;
    this.insert(t, NONE, 'pr', into, pr, now, now);
  }

  /** Minions with words for a pull request not seen merged, since `since`. */
  waitingPrs(since: number): number[] {
    return (this.db.prepare("SELECT ticket_id AS id FROM ship_words WHERE source = 'pr' AND finished_at IS NULL AND said_at >= ?").all(since) as { id: number }[]).map((r) => r.id);
  }

  /** The words of a minion's ship on its way, if it has one. */
  waiting(ticketId: number, source: 'ship' | 'pr'): ShipWordsRow | null {
    return this.of(ticketId).findLast((r) => r.source === source && r.finished_at === null) ?? null;
  }

  /** The `land` tool's own ship ended well: finishes its row. Asked again, or on a handed-off ship, it does nothing. */
  landedHere(ticketId: number, now = Date.now()) {
    this.finish(ticketId, 'ship', null, now);
  }

  /** A minion's rows, oldest first, unfinished ones too. */
  of(ticketId: number): ShipWordsRow[] {
    return (this.db.prepare('SELECT * FROM ship_words WHERE ticket_id = ? ORDER BY id').all(ticketId) as Row[]).map((r) => ({ ...r, steps: JSON.parse(r.steps) }));
  }

  /** tools/deploy.sh's report on this server, once per minion in the restart. One that restarted and came up fixes what failed before. */
  deployReported(t: Pick<Ticket, 'id' | 'project_id'>, ok: boolean, text: string, now = Date.now()) {
    if (ok) {
      if (restartWorked(text)) this.db.prepare('UPDATE deploy_failures SET fixed_at = ? WHERE fixed_at IS NULL').run(now);
      return;
    }
    const head = /^Deploy of (\S+) failed|checkout is at ([0-9a-f]{7,})/.exec(text)?.slice(1).find(Boolean) ?? '';
    const back = /is up and healthy|the server still runs/.test(text);
    const open = this.failures(t.project_id).find((f) => f.head === head && f.fixed_at === null);
    if (open) this.db.prepare('UPDATE deploy_failures SET tickets = ?, back = ? WHERE id = ?').run(JSON.stringify([...new Set([...open.tickets, t.id])]), Number(back), open.id);
    else this.db.prepare('INSERT INTO deploy_failures (project_id, head, tickets, back, at) VALUES (?, ?, ?, ?, ?)').run(t.project_id, head, JSON.stringify([t.id]), Number(back), now);
  }

  /** Citadel's failed deployments, newest first. */
  failures(projectId: number): DeployFailure[] {
    return (this.db.prepare('SELECT * FROM deploy_failures WHERE project_id = ? ORDER BY id DESC LIMIT 100').all(projectId) as FailureRow[]).map((r) => ({ ...r, tickets: JSON.parse(r.tickets), back: !!r.back }));
  }

  private finish(ticketId: number, source: 'ship' | 'pr', pr: number | null, now: number, into: string | null = null): boolean {
    return Number(this.db.prepare('UPDATE ship_words SET finished_at = ?, pr = ?, into_build = coalesce(?, into_build) WHERE ticket_id = ? AND source = ? AND finished_at IS NULL').run(now, pr, into, ticketId, source).changes) > 0;
  }

  private insert(t: Pick<Ticket, 'id' | 'project_id'>, w: Words, source: 'ship' | 'pr', into: string | null, pr: number | null, said: number, finished: number | null) {
    this.db.prepare('INSERT INTO ship_words (project_id, ticket_id, words, page, steps, source, into_build, pr, said_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(t.project_id, t.id, w.words, w.page, JSON.stringify(w.steps), source, into, pr, said, finished);
  }
}

const NONE: Words = { words: '', page: '', steps: [] };
const DAY = 24 * 3600_000;

/** A pull request of this minion's merged into `base`: its row, by how its scheme ships. */
export function prMerged(store: Store, t: Pick<Ticket, 'id' | 'project_id'>, base: string | undefined, pr: number) {
  store.shipWords.merged(t, store.getProject(t.project_id)?.ship_path ?? 'citadel', pr, base?.startsWith('build/') ? base : null);
}

/**
 * Pull requests the GitHub watcher never sees merge, since it watches open minions only: `closed` just now (one that merged
 * its own and closed in the same turn), and with none, every closed minion whose words still wait after up to 30 days. One
 * that closes with its pull request open and gave no words gets an empty row to wait with.
 */
export async function settlePrs(app: Pick<App, 'store' | 'waiters'>, closed?: number) {
  const { store, waiters } = app;
  for (const id of closed === undefined ? store.shipWords.waitingPrs(Date.now() - 30 * DAY) : [closed]) {
    const t = store.getTicket(id);
    if (!t || t.status !== 'closed') continue;
    const waits = store.shipWords.waiting(id, 'pr') !== null;
    if (!waits && !store.getProject(t.project_id)?.ship_path.startsWith('pr-')) continue;
    const pr = await waiters.mergedPr(id);
    if (pr) await untilSaved(() => prMerged(store, t, pr.base, pr.number));
    else if (!waits && (await waiters.openPr(id))) await untilSaved(() => store.shipWords.say(t, null, 'pr'));
  }
}
