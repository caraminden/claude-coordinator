// What a release, a change or a minion waits on, as one shape (#2339, from #2335's picked take A, "The chip on the row"):
// who or what has to act, since when, the one next step, and the card or page that does it. The readers build these in
// place of a free-text "waiting" sentence, so the chip, its hover and the row's next line can't disagree. The CI and
// Machines readouts reuse it (#2340, #2341); the name follows RunnerPark.waitsOn (#2305). Drawn by public/waits-on.js.
import { cardHref, cardWhat, chatHref, type CardLink } from './card-links.ts';
import type { Store, Ticket } from './db.ts';

/**
 * Who or what holds it: a person (a go, a version bump), a minion (fixing, preparing the ship), a CI runner, a machine
 * (off or paused, which only a person brings back), itself (a timer, the line, the next deploy: it moves on its own), on
 * purpose (asleep, paused by plan), or blocked (something queued that really can't move). The chip's icon says which;
 * its colour comes from it too (public/waits-on.js tone).
 */
export type WaitsOnKind = 'person' | 'minion' | 'runner' | 'machine' | 'self' | 'rest' | 'blocked';

export interface WaitsOn {
  on: WaitsOnKind;
  /** Who, by name, when one is known: "Alex", "#928", "cara-desktop". */
  who: string | null;
  /** Since when it waits, ms. */
  since: number;
  /** The chip's words for everyone: "Waits on Alex's go", "Waits for a runner". */
  chip: string;
  /** The longer why, for the hover and the readouts that print a sentence: "PR #265 waits for a go to ship". */
  why: string;
  /** The one next step, as the row's second line says it: "open the Ship It card", "Nothing to do: e2e starts by itself when one frees". */
  next: string;
  /** The card that answers it (its in-app link): the next step links it, and any member of the scheme can answer it, so a member's chip reads "Needs your go". */
  card?: string;
  /** A page that shows more, after the next step: { label: "CI page", href }. */
  page?: { label: string; href: string };
  /** The next step's small print, after it: "PR #265". */
  detail?: string;
  /** What it holds up, when something queued can't move: "the next release". */
  blocks?: string;
}

/** A Progress's wait fields from one WaitsOn: the old sentence (waitingOn, which the estimates and the stuck line read) is its why. */
export function waiting(w: WaitsOn): { waitingOn: string; waitsOn: WaitsOn } {
  return { waitingOn: w.why, waitsOn: w };
}

/** The scheme's CI page, where the runners, the queue and the held runs are (#2330). */
export const ciPage = (projectId: number) => ({ label: 'CI page', href: `#/p/${projectId}/ci` });

/** A wait that moves on its own (a timer, a line, the next deploy): blue, "Nothing to do". */
export function itself(why: string, since: number, chip: string, next: string, page?: WaitsOn['page']): WaitsOn {
  return { on: 'self', who: null, since, chip, why, next: `Nothing to do: ${next}`, ...(page && { page }) };
}

/**
 * Why a CI run that hasn't started isn't running (#2328), as a wait: queued or requested is a runner's (it starts by
 * itself when one frees), pending is held behind the run before it (itself), and waiting is an approval gate (a person's).
 */
export function ciHold(why: string, status: string, since: number, projectId: number, jobs?: string, many = false): WaitsOn {
  const page = ciPage(projectId);
  if (status === 'queued' || status === 'requested') return { on: 'runner', who: null, since, chip: 'Waits for a runner', why, next: `Nothing to do: ${jobs ?? 'it'} ${many ? 'start by themselves' : 'starts by itself'} when one frees`, page };
  if (status === 'waiting') return { on: 'person', who: null, since, chip: 'Waits for an approval', why, next: 'Approve its run on GitHub', page };
  return itself(why, since, 'Waits for the run before it', 'it starts by itself when that one ends', page);
}

/** A run or ship that failed and needs a fix before anything after it goes out: red, and says what it holds up. */
export function blocked(why: string, since: number, chip: string, next: string, page?: WaitsOn['page'], blocks = 'the next release'): WaitsOn {
  return { on: 'blocked', who: null, since, chip, why, next, blocks, ...(page && { page }) };
}

/**
 * A change waiting for a person's go to ship: its minion's newest open Ship It card, and the one person it asks when it
 * is addressed to one. Any member can answer it, which the page shows as "Needs your go" (Cara, 2026-11-28, Q1 "Yes").
 */
export function goWait(store: Store, ticket: Ticket, detail: string, why: string, since: number): WaitsOn {
  const minion = ticket.number != null ? `#${ticket.number}` : 'its minion';
  const card = store
    .openCardsOf(ticket.id)
    .map((e) => ({ e, data: JSON.parse(e.data) as { to?: string } }))
    .filter(({ e, data }) => ['ship', 'merge'].includes(cardWhat(e.kind as CardLink['kind'], data)))
    .at(-1);
  const to = card?.data.to ? (store.props.personName(card.data.to) ?? card.data.to) : null;
  const base = { on: 'person' as const, who: to, since, chip: to ? `Waits on ${to}'s go` : 'Waits for a go', why, detail };
  if (card) return { ...base, next: 'open the Ship It card', card: cardHref(ticket, card.e.id) };
  return { ...base, next: `No Ship It card yet: ask ${minion} for one`, page: { label: `open ${minion}`, href: chatHref(ticket) } };
}

/** The fact a Ship It left (#2339): the go reached the minion, which rebases and re-tests, then ships by itself. */
export interface ShipPrep {
  /** Who gave the go. */
  by: string;
  /** When, ms. */
  at: number;
  /** The minion's note as it stood then: while it still reads the same, the row shows it struck through as older. */
  note?: string | null;
}

/** Where the fact is kept: a setting per minion, cleared when it hands off, ships, or its turn ends without a hand-off. */
export const shipPrepKey = (ticketId: number) => `ship-prep:${ticketId}`;

/** A minion row's ship_prep (#2339): the wait it shows while it prepares the ship, and its note as it stood at the go; null with none. */
export function shipPrepRow(store: Store, ticket: Ticket): { wait: WaitsOn; note: string | null } | null {
  const prep = store.getSetting<ShipPrep>(shipPrepKey(ticket.id));
  return prep ? { wait: preparing(ticket.number != null ? `#${ticket.number}` : 'It', prep), note: prep.note ?? null } : null;
}

/** "#928 is preparing the ship" as a wait: a minion's, moving by itself. `href` opens its chat. */
export function preparing(minion: string, prep: ShipPrep, href?: string): WaitsOn {
  return {
    on: 'minion',
    who: minion,
    since: prep.at,
    chip: `${minion} is preparing the ship`,
    why: `${prep.by}'s go reached ${minion}, which rebases and re-tests, then ships by itself`,
    next: `Go received from ${prep.by} · rebasing and re-testing, then it ships by itself`,
    ...(href && { page: { label: `watch ${minion}`, href } }),
  };
}
