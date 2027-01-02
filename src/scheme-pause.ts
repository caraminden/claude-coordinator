// Pausing a scheme for everyone (#2803; Cara, 2026-12-21: "One Pause/Resume switch per scheme that holds its schedules,
// kit syncs and cards, with a catch-up on resume"). The pause is one settings row that each automatic start checks; it
// never flips a schedule or a minion, so Resume can't wake one that was paused or sealed before.
import type { Store } from './db.ts';
import { sleepKey } from './needs.ts';
import type { KitSyncState } from './kit-sync.ts';
import { pacific, pacificDayStart, pacificStamp } from './pacific.ts';
import type { CatchUp, SchemePause } from '../public/types/pause.d.ts';

const PAUSE_PREFIX = 'scheme-pause:';
const pauseKey = (projectId: number) => `${PAUSE_PREFIX}${projectId}`;
/** When a scheme was last resumed (ms): its activity triggers start one at a time for a day after (TRICKLE_MS). */
const resumedKey = (projectId: number) => `scheme-resumed:${projectId}`;

type Settings = Pick<Store, 'getSetting'>;

export const schemePause = (store: Settings, projectId: number): SchemePause | null => store.getSetting<SchemePause>(pauseKey(projectId));

/** When a scheme was last resumed (ms); null for never. */
export const resumedAt = (store: Settings, projectId: number) => store.getSetting<number>(resumedKey(projectId));

/** For a day after a resume, a scheme's activity triggers start one run an hour, so counts that grew meanwhile don't all fire at once. */
const TRICKLE_MS = 24 * 3_600_000;
export const justResumed = (store: Settings, projectId: number, now: number) => now - (resumedAt(store, projectId) ?? -Infinity) < TRICKLE_MS;

/** One-off runs that came due during the pause start this far apart. */
export const ONE_OFF_GAP_MS = 5 * 60_000;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The catch-up in one line, for the note's text (what a Taskmaster reads, and a page from before the card existed shows). */
export function catchUpLine(c: CatchUp): string {
  const n = c.messages.reduce((sum, m) => sum + m.count, 0);
  const held = [c.runs.length && `${plural(c.runs.length, 'schedule')} missed a run`, n && `${plural(n, 'message')} held`, c.cards.length && `${plural(c.cards.length, 'card')} waiting again`, c.resumes.length && `${plural(c.resumes.length, 'minion')} ready to carry on`, c.kit && 'a kit sync held'].filter(Boolean);
  return `${c.by ? `${c.by} resumed this scheme` : 'The pause reached its end date, so this scheme runs again'}. ${c.pausedBy} paused it ${pacific(c.from)}. ${held.length ? `Meanwhile: ${held.join(', ')}.` : 'Nothing was held.'}`;
}

/** What the switch needs from the runner. */
export interface PauseRunner {
  emit(ticketId: number, kind: string, data: object): unknown;
  /** What waits since `since`, by minion: unread messages, and whether its automatic resume does. */
  pausedMail(projectId: number, since: number): { ticketId: number; resumes: boolean; items: { author: string; text: string; at: number }[] }[];
  /** Queue what was held in every scheme that isn't paused, and start its turns. */
  releasePaused(): void;
}

/** The morning a pause until `day` ("2026-12-28") ends, 8 AM Pacific; null for no such day. shortcut: an hour off on the two clock-change days, and the page shows the real time. */
export const pauseEnd = (day: string): number | null => {
  const start = pacificDayStart(day);
  return start === null ? null : start + 8 * 3_600_000;
};

const endsWords = (until?: number) => (until ? `It ends by itself ${pacificStamp(until)}.` : 'It has no end date: it lasts until a member presses Resume.');

/** Pause a scheme as `by`, `until` a time if they picked one; false when it already is, so a second press keeps the first one's name and date. */
export function pauseScheme(store: Store, runner: PauseRunner, projectId: number, by: string, now = Date.now(), until?: number): boolean {
  if (schemePause(store, projectId)) return false;
  store.setSetting(pauseKey(projectId), { at: now, by, ...(until ? { until } : {}) } satisfies SchemePause);
  const home = store.getOverlord(projectId);
  if (home) runner.emit(home.id, 'note', { everyone: true, text: `${by} paused this scheme for everyone. Nothing starts here and nothing asks for anyone until a member presses Resume.${until ? ` ${endsWords(until)}` : ''}` });
  return true;
}

/** Move a paused scheme's end date, or take it off (null). */
export function setPauseEnd(store: Store, runner: PauseRunner, projectId: number, by: string, until: number | null) {
  const pause = schemePause(store, projectId);
  if (!pause || (pause.until ?? null) === until) return;
  store.setSetting(pauseKey(projectId), { at: pause.at, by: pause.by, ...(until ? { until } : {}) } satisfies SchemePause);
  const home = store.getOverlord(projectId);
  if (home) runner.emit(home.id, 'note', { everyone: true, text: `${by} changed when this pause ends. ${endsWords(until ?? undefined)}` });
}

/** Resume every scheme whose pause reached its end date: which. Run every minute, so one that passed while the server was down ends at its next start. */
export const endPauses = (store: Store, runner: PauseRunner, now = Date.now()): number[] =>
  store
    .listProjects()
    .map((p) => p.id)
    .filter((id) => (schemePause(store, id)?.until ?? Infinity) <= now && resumeScheme(store, runner, id, null, kitRoundAt(store), now));

/** When the open kit sync round began, for a catch-up's `kit`. */
export const kitRoundAt = (store: Settings) => store.getSetting<KitSyncState>('kit-sync')?.round?.at ?? null;

/** How many held messages a chat's part of the catch-up quotes. */
const QUOTED = 5;

/** End a scheme's pause as `by` (null: its end date came), post its catch-up in the Taskmaster's chat and start what was held; null when it wasn't paused. */
export function resumeScheme(store: Store, runner: PauseRunner, projectId: number, by: string | null, kitAt: number | null, now = Date.now()): { event: number | null } | null {
  const pause = schemePause(store, projectId);
  if (!pause) return null;
  const name = (id: number) => {
    const t = store.getTicket(id)!;
    return { number: t.kind === 'coordinator' ? null : t.number, title: t.kind === 'coordinator' ? 'Taskmaster' : t.title };
  };
  const waiting = runner.pausedMail(projectId, pause.at);
  const catchUp: CatchUp = {
    from: pause.at,
    to: now,
    pausedBy: pause.by,
    by,
    messages: waiting.filter((w) => w.items.length).map(({ ticketId, items }) => ({ ...name(ticketId), count: items.length, items: items.slice(-QUOTED) })),
    cards: store
      .openCards(projectId)
      .filter((e) => store.getTicket(e.ticket_id)?.state !== 'parked' && !store.getSetting(sleepKey(e.ticket_id)))
      .map((e) => ({ ...name(e.ticket_id), event: e.id, at: e.created_at, ...(JSON.parse(e.data).to ? { to: JSON.parse(e.data).to as string } : {}) })),
    resumes: waiting.filter((w) => w.resumes).map((w) => name(w.ticketId)),
    kit: kitAt !== null && kitAt > pause.at,
    runs: store.schedules.passPause(projectId, ONE_OFF_GAP_MS, now),
  };
  // The note before the switch: a crash between them leaves the scheme paused with a catch-up to spare, never resumed without one.
  const home = store.getOverlord(projectId);
  const note = home ? (runner.emit(home.id, 'note', { everyone: true, text: catchUpLine(catchUp), catchup: catchUp }) as { id: number }) : null;
  store.setSettings({ [resumedKey(projectId)]: now }, [pauseKey(projectId)]);
  runner.releasePaused();
  return { event: note?.id ?? null };
}

/** Kit sync's schemes: a paused one is held, as one whose members paused kit sync for it (#2665). */
export const kitSyncSchemes = (store: Store) => store.listProjects().map((p) => (schemePause(store, p.id) ? { ...p, kit_sync_hold: 1 } : p));
