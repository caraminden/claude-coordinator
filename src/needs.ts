// What a message to a Taskmaster needs (#851): message_coordinator and message_taskmaster both require it.
// `fyi` is always held mail, whatever `wake` says: the server decides, not the prompt.
// No imports: mcp.ts is copied pinned into each turn, with every local file it imports, so this stays a leaf.

export const NEEDS = ['start', 'unpark', 'decision', 'relay', 'ask', 'fyi'] as const;
export type Need = (typeof NEEDS)[number];

export const NEED_LINES: Record<Need, string> = {
  start: "start a minion (one that waits on a ship: name it, for create_ticket's start_after)",
  unpark: 'unseal one',
  decision: 'a decision only the Taskmaster or a person can make',
  relay: 'pass something to another scheme',
  ask: 'anything else it must act on now',
  fyi: 'status, shipped, live, tracking, no action',
};

/** Why this body's `need` is refused (missing or unknown; the text names the field and the values), or null with the need. `urgent` changes nothing since #1603. */
export function checkNeed(body: { need?: unknown }): { need: Need } | { error: string } {
  const need = typeof body.need === 'string' ? body.need.trim().toLowerCase() : '';
  if (!(NEEDS as readonly string[]).includes(need)) {
    return { error: `need is required: one of ${NEEDS.map((n) => `${n} (${NEED_LINES[n]})`).join('; ')}. Resend the message with it.` };
  }
  return { need: need as Need };
}

/** The word people and agents read for a minion's state: 'parked' (the stored value, unchanged) reads "sealed" (Cara, 2026-11-22). */
export const stateWord = (s: string | null | undefined): string | null | undefined => (s === 'parked' ? 'sealed' : s);
/** What a sealed minion's line says while a turn of its waits out the usage limit, until `at` (a clock time): its note is the seal's, so it doesn't (#2980). */
export const limitText = (at: string): string => `a turn waits out the usage limit: resumes by itself at ${at}`;

/**
 * Asleep (#1636; Cara, 2026-11-22, "inbetween sealed and active"): a setting per minion, { at, by }, beside its state, so a
 * ready or complete minion keeps its meaning. It drops out of Needs you and keepalives; any turn's start clears it (Runner).
 */
export const SLEEP_PREFIX = 'sleep:';
export const sleepKey = (ticketId: number) => `${SLEEP_PREFIX}${ticketId}`;
export interface Sleep {
  at: number;
  by: string;
}
