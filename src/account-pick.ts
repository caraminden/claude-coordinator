// Which of a person's Claude accounts a turn runs on (#793). Two aims pull against each other:
// spend each account's weekly allowance before its weekly reset, and never move a session whose
// prompt cache is warm (the cache is the account's: a move rereads the whole context at full
// price, and again on every move back). So a warm session stays where it is while its account has room, and only cheap
// moments (a new session, a fresh start, a cold wake, a limit, a nearly spent account) go to the account picked here:
// the one with a 5-hour window that still has room, else whose week resets soonest. Pure: claude-link.ts feeds it.

/** One window of an account's meter as a turn last reported it (runner.ts, Usage). */
export interface MeterWindow {
  utilization: number;
  resetsAt: number | null;
}
export interface Meter {
  weekly: MeterWindow | null;
  session: MeterWindow | null;
}

export interface PickAccount {
  n: number;
  /** Its plan size in Pro units (Pro 1, Max 5x 5, Max 10x 10, Max 20x 20), null or absent while unknown (#2486). */
  size?: number | null;
  expired?: number;
  limitedUntil?: number;
}

export interface PickInput {
  /** The person's accounts, in order. */
  accounts: PickAccount[];
  /** Each account's last meter, or null before a turn ran on it. */
  meter: (n: number) => Meter | null;
  /** The account new work went to last time (AccountSet.inUse): it keeps new work until another is clearly better. */
  nextUp: number;
  /** Pinned in Settings: new and cold turns run on it while it's ready. */
  pinned?: number;
  /** The account this session's cache is warm on, if it is. */
  warm?: number | null;
  /** The person's API-key overflow account (#2487) can take a turn: added, under its spend cap, not refused. */
  api?: boolean;
  /** The person's own ceilings (#2597, src/ai-use.ts claudeCeiling), fractions in place of WEEK_FULL and SESSION_FULL; with one set, a turn that finds no account under them waits (why 'ceiling'). */
  ceiling?: { session?: number; week?: number };
  now: number;
}

export type PickWhy = 'warm' | 'pinned' | 'soonest' | 'full' | 'api' | 'session' | 'ceiling';

export interface Pick {
  /** The account this turn runs on. */
  n: number;
  /** Where new work goes now, pin aside: written back as AccountSet.inUse. */
  nextUp: number;
  why: PickWhy;
  /** why 'ceiling': when the first account is back under the person's ceilings, the turn waits till then. */
  until?: number;
}

/** A cold session: its last turn ended this long ago or more. Claude Code's prompt cache lives an hour; this leaves a margin. */
export const WARM_MS = 55 * 60_000;
/** Weekly use from which an account has no room for new work (a turn on it would likely hit the limit mid-way). */
export const WEEK_FULL = 0.97;
/** The 5-hour window: the account new work goes to keeps it below FULL; another takes it only below BACK, so the two don't trade back and forth. */
export const SESSION_FULL = 0.9;
export const SESSION_BACK = 0.7;
/** New work moves to an account with room only when its week resets at least this much sooner than next-up's. */
export const RESET_MARGIN_MS = 6 * 3600_000;
const WEEK_MS = 7 * 24 * 3600_000;
/**
 * The API-key overflow account's number (#2487): not a plan login, so never in AccountSet.accounts, but numbered past
 * every plan's so its turns' cost and warm sessions are kept by account as theirs are.
 */
export const API_ACCOUNT = 9;

/** Where a person's own plan usage is kept (their container turns'), apart from the server login's `usage`. */
export const usageKey = (person: number) => `usage:user:${person}`;
/** Where one Claude account's usage is kept (#779): account 1 keeps the key it had before there were several. */
export const accountUsageKey = (payer: number | null, account = 1) => `${payer === null ? 'usage' : usageKey(payer)}${account > 1 ? `:account:${account}` : ''}`;

/**
 * A plan's size in Pro units from Claude's rate-limit tier (the account's .claude.json, `default_claude_max_20x`): Max Nx is N,
 * Pro is 1. Anything else is unknown (null), never a guess.
 */
export function planSize(tier: unknown): number | null {
  if (typeof tier !== 'string') return null;
  const max = /max_(\d+)x/.exec(tier);
  if (max) return Number(max[1]) || null;
  return /(^|_)pro($|_)/.test(tier) ? 1 : null;
}

/** The plan sizes a person can pick in Settings, and what they're called. */
export const PLAN_SIZES: Record<number, string> = { 1: 'Pro', 5: 'Max 5x', 10: 'Max 10x', 20: 'Max 20x' };

/**
 * Each account's weight when its room is counted (#2486): its plan size, or while that is unknown the average of the
 * known ones, so accounts saved before sizes weigh the same as each other, as they did. All unknown: 1 each.
 * Twin: weights() in public/claudeusage.js, for the bar.
 */
export function weights(sizes: (number | null | undefined)[]): number[] {
  const known = sizes.filter((s): s is number => typeof s === 'number' && s > 0);
  const avg = known.length ? known.reduce((x, y) => x + y, 0) / known.length : 1;
  return sizes.map((s) => (typeof s === 'number' && s > 0 ? s : avg));
}

/**
 * How many times account `i`'s weekly limit all of `sizes` hold together: their weights over its own (a count of accounts
 * while sizes are unknown, as before #2486). With `i` not among them (-1), the count too, at least 1.
 */
export function scaleToAll(sizes: (number | null | undefined)[], i: number): number {
  const w = weights(sizes);
  if (i < 0) return Math.max(1, sizes.length);
  return w.reduce((x, y) => x + y, 0) / w[i];
}

/** Linked, its sign-in good, and no limit still running. */
export const accountReady = (a: PickAccount, now = Date.now()) => !a.expired && !(a.limitedUntil && a.limitedUntil > now);

/**
 * A window as it stands at `now`: one past its reset counts as empty, with its next reset a week (or weeks) on,
 * so a meter left stale by an idle account still says something true. Null when no turn has reported it.
 */
export function windowNow(w: MeterWindow | null | undefined, now: number, period: number): MeterWindow | null {
  if (!w) return null;
  if (w.resetsAt === null || w.resetsAt > now) return w;
  return { utilization: 0, resetsAt: w.resetsAt + Math.ceil((now - w.resetsAt + 1) / period) * period };
}

/** The bars an account is full at: the person's ceilings where set, else WEEK_FULL and SESSION_FULL, BACK scaled with the 5-hour one. */
function bars(input: PickInput) {
  const session = input.ceiling?.session ?? SESSION_FULL;
  return { week: input.ceiling?.week ?? WEEK_FULL, session, back: (SESSION_BACK * session) / SESSION_FULL };
}

/** Whether new work fits on account `a`: ready, its week under the weekly bar and its 5-hour window under the bar for its role (`back` off: the full bar for all). */
function hasRoom(a: PickAccount, input: PickInput, back = true): boolean {
  if (!accountReady(a, input.now)) return false;
  const m = input.meter(a.n);
  const week = windowNow(m?.weekly, input.now, WEEK_MS);
  const five = windowNow(m?.session, input.now, 5 * 3600_000);
  const bar = bars(input);
  return (week?.utilization ?? 0) < bar.week && (five?.utilization ?? 0) < (back && a.n !== input.nextUp ? bar.back : bar.session);
}

/** When the first ready account is back under the person's ceilings: each one's latest reset among its windows at a bar. Null with no reset known. */
function roomAt(input: PickInput): number | null {
  const bar = bars(input);
  const at = input.accounts
    .filter((a) => accountReady(a, input.now))
    .map((a) => {
      const m = input.meter(a.n);
      const week = windowNow(m?.weekly, input.now, WEEK_MS);
      const five = windowNow(m?.session, input.now, 5 * 3600_000);
      const full = [(week?.utilization ?? 0) >= bar.week ? week : null, (five?.utilization ?? 0) >= bar.session ? five : null].filter((w): w is MeterWindow => !!w);
      if (!full.length) return input.now;
      return full.some((w) => w.resetsAt === null) ? null : Math.max(...full.map((w) => w.resetsAt!));
    })
    .filter((t): t is number => t !== null);
  return at.length ? Math.min(...at) : null;
}

/** When `n`'s week resets; an account with no meter yet comes first (a cold turn there reads its meter for free). */
function resetOf(n: number, input: PickInput): number {
  return windowNow(input.meter(n)?.weekly, input.now, WEEK_MS)?.resetsAt ?? -Infinity;
}

/**
 * Where new work goes, pin aside: among accounts with room, those with a 5-hour window only if any (then:) next-up while it has room and no account with room resets RESET_MARGIN_MS sooner,
 * else the account with room whose week resets soonest. With none that has room, even without hysteresis, today's order: next-up while
 * ready, then the next ready one after it, then any whose sign-in holds (a turn may still try). Null when every sign-in failed.
 */
function nextUp(input: PickInput): { n: number; full: boolean; session?: boolean } | null {
  const list = input.accounts;
  // Hysteresis only picks between accounts with room: when it would leave none, a 5-hour window under SESSION_FULL will do.
  const strict = list.filter((a) => hasRoom(a, input));
  const all = strict.length ? strict : list.filter((a) => hasRoom(a, input, false));
  // Session-limited accounts first (Cara, 2026-11-30): their 5-hour allowance resets unused, the others keep. A stored window marks one: turns keep it fresh (plan-usage.ts drops it when a turn stops reporting it), so an idle account is still one.
  const limited = all.filter((a) => input.meter(a.n)?.session != null);
  const narrowed = limited.length > 0 && limited.length < all.length;
  const roomy = limited.length ? limited : all;
  const cur = roomy.find((a) => a.n === input.nextUp);
  // Soonest reset first; on a tie, more room in plan units (what's left of the week × plan size, #2486), then list order.
  const w = weights(list.map((a) => a.size));
  const room = (a: PickAccount) => (1 - (windowNow(input.meter(a.n)?.weekly, input.now, WEEK_MS)?.utilization ?? 0)) * w[list.indexOf(a)];
  const before = (a: PickAccount, b: PickAccount) => resetOf(a.n, input) < resetOf(b.n, input) || (resetOf(a.n, input) === resetOf(b.n, input) && room(a) > room(b));
  const best = roomy.reduce<PickAccount | null>((b, a) => (!b || before(a, b) ? a : b), null);
  if (best) return { n: cur && !(resetOf(best.n, input) < resetOf(cur.n, input) - RESET_MARGIN_MS) ? cur.n : best.n, full: false, ...(narrowed ? { session: true } : {}) };
  const at = Math.max(
    0,
    list.findIndex((a) => a.n === input.nextUp),
  );
  const order = [...list.slice(at), ...list.slice(0, at)];
  const any = order.find((a) => accountReady(a, input.now)) ?? order.find((a) => !a.expired);
  return any ? { n: any.n, full: true } : null;
}

/**
 * The account a turn runs on: its warm one while that has room (or none does), else a pinned one while ready, else next-up.
 * A warm cache on a nearly spent account only puts off a limit mid-turn (Cara, 2026-11-21, #1461), so it moves at the next turn.
 */
export function pickAccount(input: PickInput): Pick | null {
  const up = nextUp(input);
  if (!up) return null;
  // Overflow, not a plan (Cara, 2026-11-29, "Overflow when plans run out"): only once no plan has room, warm or pinned ones included.
  if (up.full && input.api) return { n: API_ACCOUNT, nextUp: up.n, why: 'api' };
  // Past the person's own ceilings everywhere, with no key to overflow to: nothing starts (Cara, 2026-12-01, "API key, as today"), until the first account is back under them.
  // Only with one set and an account ready: today's numbers keep today's "try anyway", and a real limit already waits on its own.
  if (up.full && input.ceiling && input.accounts.some((a) => accountReady(a, input.now))) return { n: up.n, nextUp: up.n, why: 'ceiling', until: roomAt(input) ?? input.now + 3600_000 };
  const ready = (n: number | null | undefined) => n != null && input.accounts.some((a) => a.n === n && accountReady(a, input.now));
  const warm = input.accounts.find((a) => a.n === input.warm);
  if (warm && (up.full ? accountReady(warm, input.now) : hasRoom(warm, input, false))) return { n: warm.n, nextUp: up.n, why: 'warm' };
  // A pinned account past the person's own ceiling takes no more: new work goes where there's room under it.
  const pin = input.accounts.find((a) => a.n === input.pinned);
  if (ready(input.pinned) && !(input.ceiling && !hasRoom(pin!, input, false))) return { n: input.pinned!, nextUp: up.n, why: 'pinned' };
  return { n: up.n, nextUp: up.n, why: up.full ? 'full' : up.session ? 'session' : 'soonest' };
}
