// When no place a minion may run on has all it needs (specs/machine-needs.md section 7, N3; Cara, 2026-11-29: "Made
// anyway, blocked, a card, its Taskmaster told"). Its waiting turn's line shows it blocked, its owner gets a card in Runs
// on's family (src/runs-on.ts), and its Taskmaster is woken once per minion and need. All of it clears by itself once a
// place says yes (a refresh after the install), and the turn places as N1 places it. The turn line's machine tick feeds
// it (MachineHost.unmet), so nothing here runs on its own clock. Saved in the settings table: a restart neither re-asks
// nor re-wakes.
import type { Store } from './db.ts';
import { type Met, words } from './machine-needs.ts';
import { KEEP, UNSEEN_MS } from './runs-on.ts';

const PREFIX = 'needs-wait:';
/** "None at all" this long before anyone hears of it: a machine that just connected answers on its first sync. */
export const SETTLE_MS = 60_000;

export const RUN_ANYWAY = 'Run this turn at perigee anyway';
export { KEEP };
export const DROP = 'Drop that need';

interface Wait {
  /** When this wait was first seen as "none at all"; left out while it isn't waiting, so the next wait settles anew. */
  since?: number;
  /** Its open card, since when, and the needs its Drop that need takes off. */
  card?: { id: string; at: number; drop: string[] };
  /** When a person picked Keep waiting: asked again a day later. */
  kept?: number;
  /** The needs its Taskmaster was woken for. */
  told: string[];
  /** Run this turn at perigee anyway: its next turn there skips the needs. */
  once?: true;
}

/** What the line shows for one: "waits: no machine has cargo". */
export const blockedNote = (met: Pick<Met, 'nobody' | 'sealed'>, needs: readonly string[]) => `waits: ${nobodyHas(met, needs)}${met.sealed ? `: ${met.sealed}` : ''}`;
const nobodyHas = (met: Pick<Met, 'nobody'>, needs: readonly string[]) => `no machine has ${met.nobody.length ? words(met.nobody) : `all of ${words(needs)}`}`;

/** The card to the minion's owner. Drop that need takes off what nobody has, when each need is someone's to drop. */
export function needsCard(met: Met, needs: readonly string[]) {
  const drop = met.nobody;
  const what = met.nobody.length ? words(met.nobody) : `all of ${words(needs)} in one place`;
  return {
    header: 'Machine needs',
    question: `No place this minion may run on has ${what} (${met.text}), so its next turn waits. What should it do?`,
    options: [
      { label: RUN_ANYWAY, description: 'Only this turn, without the check: it may fail where it uses what is missing. The needs stay, and the next turn waits again.' },
      { label: KEEP, description: 'It starts by itself once a place has it; asked again after a day.' },
      ...(drop.length ? [{ label: DROP, description: `This minion goes without ${words(drop)} from now on, so it runs where it would have before; its scheme's other minions keep what the scheme needs.` }] : []),
    ],
  };
}

export interface NeedsWaitDeps {
  store: Pick<Store, 'setSetting' | 'deleteSetting' | 'settingsWithPrefix'> & { getTicket(id: number): { status: string } | undefined };
  /** A minion's whole list of needs, and its own alone. */
  needs: (ticketId: number) => string[];
  /** Post its card to the minion's owner and return its id. */
  ask: (ticketId: number, card: ReturnType<typeof needsCard>) => string | null;
  /** Take back a card that no longer asks anything. */
  settle: (ticketId: number, cardId: string) => void;
  /** Wake its Taskmaster (need: decision). */
  tell: (ticketId: number, text: string) => void;
  /** It goes without these needs from now on: off its own list, and let off its scheme's. */
  drop: (ticketId: number, needs: string[]) => void;
  /** Its line or place may have changed. */
  changed: (ticketId: number) => void;
  now: () => number;
}

export class NeedsWait {
  private d: NeedsWaitDeps;
  private waits: Map<number, Wait>;
  /** The last tick's word for each waiting turn whose needs no place may take now: blocked or not now. */
  private said = new Map<number, { note: string | null; reason: string }>();

  constructor(d: NeedsWaitDeps) {
    this.d = d;
    this.waits = new Map(d.store.settingsWithPrefix<Wait>(PREFIX).map(({ key, value }) => [Number(key.slice(PREFIX.length)), value]));
  }

  /** The line's note while it is blocked on "none at all", or null. */
  note(ticketId: number): string | null {
    return this.said.get(ticketId)?.note ?? null;
  }

  /** What its waiting turn waits for, in words, for the line's reason; null: the turn line's own words. */
  reason(ticketId: number): string | null {
    return this.said.get(ticketId)?.reason ?? null;
  }

  /** A person picked Run this turn at perigee anyway, and that turn hasn't started yet. */
  anyway(ticketId: number): boolean {
    return !!this.waits.get(ticketId)?.once;
  }

  /** Its turn starts at perigee: true once for a Run anyway, which that start uses up. */
  take(ticketId: number): boolean {
    const w = this.waits.get(ticketId);
    if (!w?.once) return false;
    const { once: _, ...rest } = w;
    this.save(ticketId, rest);
    return true;
  }

  /**
   * Each machine tick: the waiting turns perigee can't take for their needs, with where they're met (null: not known yet).
   * "None at all" for SETTLE_MS: the card (once, again a day after Keep waiting) and a wake per need not told yet.
   */
  check(waiting: readonly { ticket: number; met: Met | null }[]) {
    const now = this.d.now();
    const seen = new Set<number>();
    for (const { ticket, met } of waiting) {
      if (!met) continue;
      seen.add(ticket);
      const needs = this.d.needs(ticket);
      if (met.met !== 'none') {
        this.clear(ticket);
        this.say(ticket, met.waits ? { note: null, reason: `it waits for ${met.waits.name}, which has it: ${met.waits.off}` } : null);
        continue;
      }
      const note = blockedNote(met, needs);
      this.say(ticket, { note, reason: `${nobodyHas(met, needs)} either${met.sealed ? ` (${met.sealed})` : ''}, so it waits until one does` });
      const was = this.waits.get(ticket);
      const w: Wait & { since: number } = { told: [], ...was, since: was?.since ?? now };
      if (was?.since === undefined) this.save(ticket, w);
      if (now - w.since < SETTLE_MS || w.once) continue;
      const keys = met.nobody.length ? met.nobody : [needs.join(' + ')];
      const fresh = keys.filter((k) => !w.told.includes(k));
      if (fresh.length) {
        this.d.tell(ticket, `This minion's turn waits: no place it may run on has ${words(fresh)} (${met.text}). Its owner has a card: run this turn at perigee anyway, keep waiting, or drop the need. Lending it a machine that has ${fresh.length === 1 ? 'it' : 'them'}, or an install, lets it go by itself.`);
        w.told = [...w.told, ...fresh];
        this.save(ticket, w);
      }
      if (w.card || (w.kept !== undefined && now - w.kept < UNSEEN_MS)) continue;
      const id = this.d.ask(ticket, needsCard(met, needs));
      if (id) this.save(ticket, { ...w, card: { id, at: now, drop: met.nobody } });
    }
    for (const id of [...this.said.keys()]) if (!seen.has(id)) this.say(id, null);
    // Not waiting now (its turn started or was stopped): a card about that turn asks nothing; a closed minion's row goes.
    for (const [id, w] of this.waits) {
      if (seen.has(id)) continue;
      const t = this.d.store.getTicket(id);
      if (!t || t.status === 'closed') this.save(id, null);
      else if (w.card || w.since !== undefined) {
        if (w.card) this.d.settle(id, w.card.id);
        const { card: _, since: __, ...rest } = w;
        this.save(id, rest);
      }
    }
  }

  /** A person's pick on its card, or false when it isn't this card's (Runs on's card answers it then). */
  answer(ticketId: number, cardId: string, pick: string | undefined): boolean {
    const w = this.waits.get(ticketId);
    if (!w?.card || w.card.id !== cardId || (pick !== RUN_ANYWAY && pick !== KEEP && pick !== DROP)) return false;
    const { drop } = w.card;
    const { card: _, ...rest } = w;
    if (pick === RUN_ANYWAY) this.save(ticketId, { ...rest, once: true });
    else if (pick === KEEP) this.save(ticketId, { ...rest, kept: this.d.now() });
    else {
      this.save(ticketId, rest);
      this.d.drop(ticketId, drop);
    }
    this.d.changed(ticketId);
    return true;
  }

  /** A place says yes: its card settles and the row goes (a Run anyway not yet used stays). */
  private clear(ticketId: number) {
    const w = this.waits.get(ticketId);
    if (!w || w.once) return;
    if (w.card) this.d.settle(ticketId, w.card.id);
    this.save(ticketId, null);
  }

  private say(ticketId: number, s: { note: string | null; reason: string } | null) {
    const was = this.said.get(ticketId);
    if (s) this.said.set(ticketId, s);
    else this.said.delete(ticketId);
    if ((was?.note ?? null) !== (s?.note ?? null)) this.d.changed(ticketId);
  }

  private save(ticketId: number, w: Wait | null) {
    if (w) {
      this.waits.set(ticketId, w);
      this.d.store.setSetting(`${PREFIX}${ticketId}`, w);
    } else {
      this.waits.delete(ticketId);
      this.d.store.deleteSetting(`${PREFIX}${ticketId}`);
    }
  }
}
