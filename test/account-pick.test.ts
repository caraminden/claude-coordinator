import assert from 'node:assert/strict';
import { test } from 'node:test';
import { API_ACCOUNT, PLAN_SIZES, pickAccount, planSize, scaleToAll, weights, windowNow, type Meter, type PickAccount, type PickInput } from '../src/account-pick.ts';

const H = 3600_000;
const NOW = 1_800_000_000_000;
const week = (utilization: number, resetsIn: number, session?: number): Meter => ({
  weekly: { utilization, resetsAt: NOW + resetsIn },
  session: session === undefined ? null : { utilization: session, resetsAt: NOW + 2 * H },
});
/** Account 1 at 40% resetting in 5 days, account 2 at 10% resetting in 1 day, unless a case says otherwise. */
function input(over: Partial<PickInput> & { meters?: Record<number, Meter | null> } = {}): PickInput {
  const meters = over.meters ?? { 1: week(0.4, 120 * H), 2: week(0.1, 24 * H) };
  return { accounts: [{ n: 1 }, { n: 2 }], meter: (n) => meters[n] ?? null, nextUp: 1, now: NOW, ...over };
}
const pick = (over: Parameters<typeof input>[0] = {}) => pickAccount(input(over));

test('a cold turn goes to the account whose week resets soonest and still has room', () => {
  assert.deepEqual(pick(), { n: 2, nextUp: 2, why: 'soonest' });
});

test('a warm session stays on its account, even when another resets sooner', () => {
  assert.deepEqual(pick({ warm: 1 }), { n: 1, nextUp: 2, why: 'warm' }, 'new work still goes to 2');
});

// Cara, 2026-11-21, picked "Move at their next turn" (#1461): keeping a cache on a nearly spent account only defers a limit mid-turn.
test('a warm session leaves an account with no room at its next turn, while another has room', () => {
  assert.deepEqual(pick({ warm: 1, meters: { 1: week(0.99, 24 * H), 2: week(0.1, 120 * H) } }), { n: 2, nextUp: 2, why: 'soonest' }, 'a nearly full week');
  assert.equal(pick({ warm: 1, meters: { 1: week(0.4, 24 * H, 0.95), 2: week(0.1, 120 * H) } })?.n, 2, 'a nearly full 5-hour window');
  assert.equal(pick({ warm: 1, meters: { 1: week(0.99, 24 * H), 2: week(0.98, 120 * H) } })?.n, 1, 'with no room anywhere it stays: moving gains nothing');
});

test('a hard limit moves even a warm session', () => {
  assert.deepEqual(pick({ warm: 2, accounts: [{ n: 1 }, { n: 2, limitedUntil: NOW + H }] }), { n: 1, nextUp: 1, why: 'soonest' });
  assert.equal(pick({ warm: 2, accounts: [{ n: 1 }, { n: 2, expired: NOW - H }] })?.n, 1, 'and so does a failed sign-in');
});

test('an account with no room loses new work: a full week, or a full 5-hour window', () => {
  assert.equal(pick({ meters: { 1: week(0.4, 120 * H), 2: week(0.98, 24 * H) } })?.n, 1);
  assert.equal(pick({ meters: { 1: week(0.4, 120 * H), 2: week(0.1, 24 * H, 0.95) } })?.n, 1);
});

test('the 5-hour window has hysteresis: next-up keeps work below 90%, another takes it only below 70%', () => {
  // 2 resets sooner, but its 5-hour window sits at 80%: it is next-up, so it keeps work...
  assert.equal(pick({ nextUp: 2, meters: { 1: week(0.4, 120 * H), 2: week(0.1, 24 * H, 0.8) } })?.n, 2);
  // ...but once work has moved to 1, 2 doesn't get it back at the same 80%.
  assert.equal(pick({ nextUp: 1, meters: { 1: week(0.4, 120 * H), 2: week(0.1, 24 * H, 0.8) } })?.n, 1);
  assert.equal(pick({ nextUp: 1, meters: { 1: week(0.4, 120 * H), 2: week(0.1, 24 * H, 0.6) } })?.n, 2);
});

test('a spent next-up hands new work to one whose 5-hour window sits between the two bars, rather than wait for its limit', () => {
  assert.deepEqual(pick({ meters: { 1: week(0.98, 120 * H), 2: week(0.1, 24 * H, 0.75) } }), { n: 2, nextUp: 2, why: 'soonest' });
  assert.equal(pick({ meters: { 1: week(0.98, 120 * H), 2: week(0.1, 24 * H, 0.92) } })?.n, 1, 'past SESSION_FULL it has no room either');
});

test('next-up keeps new work unless another resets at least 6 hours sooner', () => {
  assert.equal(pick({ meters: { 1: week(0.4, 30 * H), 2: week(0.1, 25 * H) } })?.n, 1, '5 hours sooner: no swap');
  assert.equal(pick({ meters: { 1: week(0.4, 32 * H), 2: week(0.1, 25 * H) } })?.n, 2, '7 hours sooner: swap');
});

test('a pin wins for cold turns, but not over a warm session; a limited pin falls over and comes back after its reset', () => {
  assert.deepEqual(pick({ pinned: 1 }), { n: 1, nextUp: 2, why: 'pinned' });
  assert.equal(pick({ pinned: 1, warm: 2 })?.n, 2, 'warm minions move at their next cold moment');
  const limited: PickAccount[] = [{ n: 1, limitedUntil: NOW + H }, { n: 2 }];
  assert.equal(pick({ pinned: 1, accounts: limited })?.n, 2, 'falls over');
  assert.equal(pickAccount({ ...input({ pinned: 1, accounts: limited }), now: NOW + 2 * H })?.n, 1, 'and comes back once it resets');
});

test('a meter past its reset counts as empty, with its next reset a week on', () => {
  assert.deepEqual(windowNow({ utilization: 0.95, resetsAt: NOW - H }, NOW, 168 * H), { utilization: 0, resetsAt: NOW - H + 168 * H });
  // Account 1 read 100% but its week reset an hour ago: it has room again, and its next reset (167 h) is later than 2's.
  assert.equal(pick({ meters: { 1: week(1, -H), 2: week(0.1, 24 * H) } })?.n, 2);
  assert.equal(pick({ meters: { 1: week(1, -H), 2: week(0.99, 24 * H) } })?.n, 1);
});

test('an account with no meter yet takes a cold turn, which reads its meter', () => {
  assert.equal(pick({ meters: { 1: week(0.4, 120 * H), 2: null } })?.n, 2);
});

test('with no room anywhere, it keeps next-up while ready, else the next ready one, else any whose sign-in holds', () => {
  const full = { 1: week(0.99, 120 * H), 2: week(0.99, 24 * H) };
  assert.deepEqual(pick({ meters: full }), { n: 1, nextUp: 1, why: 'full' });
  assert.equal(pick({ meters: full, accounts: [{ n: 1, limitedUntil: NOW + H }, { n: 2 }] })?.n, 2);
  assert.equal(
    pick({
      meters: full,
      accounts: [
        { n: 1, limitedUntil: NOW + H },
        { n: 2, limitedUntil: NOW + 2 * H },
      ],
    })?.n,
    1,
  );
  assert.equal(
    pick({
      accounts: [
        { n: 1, expired: 1 },
        { n: 2, expired: 1 },
      ],
    }),
    null,
  );
});

// #2486: room counts in plan units (what's left × plan size), so a Max 20x account has four times a Max 5x one's at the same %.
test('between accounts that tie on their reset, the one with more room in plan units takes new work', () => {
  const tie = { 1: week(0.5, 24 * H), 2: week(0.5, 24 * H) };
  const sized = (a: number, b: number): PickAccount[] => [
    { n: 1, size: a },
    { n: 2, size: b },
  ];
  assert.equal(pick({ accounts: sized(5, 20), meters: tie, nextUp: 3 })?.n, 2, 'the bigger one, though it comes second');
  assert.equal(pick({ accounts: sized(5, 20), meters: { 1: null, 2: null }, nextUp: 3 })?.n, 2, 'neither metered yet');
  assert.equal(pick({ accounts: sized(20, 5), meters: { 1: week(0.9, 24 * H), 2: week(0.1, 24 * H) }, nextUp: 3 })?.n, 2, '20 × 0.1 left < 5 × 0.9 left');
  assert.equal(pick({ accounts: sized(5, 20), meters: { 1: week(0.5, 24 * H), 2: week(0.5, 48 * H) }, nextUp: 3 })?.n, 1, 'the soonest reset still wins first');
  assert.equal(pick({ accounts: [{ n: 1 }, { n: 2 }], meters: tie, nextUp: 3 })?.n, 1, 'sizes unknown: list order, as before');
});

test("a plan's size comes from Claude's rate-limit tier; a tier it doesn't know is unknown, never a guess", () => {
  assert.equal(planSize('default_claude_max_20x'), 20);
  assert.equal(planSize('default_claude_max_5x'), 5);
  assert.equal(planSize('default_claude_pro'), 1);
  assert.equal(planSize('default_claude_team'), null);
  assert.equal(planSize(null), null);
});

test('the week of all accounts together is the in-use one times their weights over its own; unknown sizes count as accounts', () => {
  assert.deepEqual(weights([20, null, 5]), [20, 12.5, 5]);
  assert.equal(scaleToAll([20, 20, 5], 2), 9, 'priced on the 5x: 45 / 5');
  assert.equal(scaleToAll([20, 20, 5], 0), 2.25, 'priced on a 20x: 45 / 20');
  assert.equal(scaleToAll([null, null], 0), 2, 'as before sizes');
  assert.equal(scaleToAll([20], -1), 1);
});

// The API-key overflow account (#2487, Cara 2026-11-29 picked "Overflow when plans run out"): only once every plan is full.
test('every plan full: the turn goes to the API account while it is under its cap', () => {
  const full = { 1: week(0.98, 24 * H), 2: week(0.99, 120 * H) };
  assert.deepEqual(pick({ api: true, meters: full }), { n: API_ACCOUNT, nextUp: 1, why: 'api' });
  assert.equal(pick({ api: true, meters: full, warm: 1 })?.n, API_ACCOUNT, 'a warm session on a full plan moves too');
  assert.equal(pick({ api: true, meters: full, pinned: 2 })?.n, API_ACCOUNT, 'and a pinned one');
  assert.equal(
    pick({
      api: true,
      accounts: [
        { n: 1, limitedUntil: NOW + H },
        { n: 2, limitedUntil: NOW + H },
      ],
    })?.n,
    API_ACCOUNT,
    'every plan at its limit',
  );
  assert.equal(pick({ api: true, meters: { 1: week(0.4, 24 * H, 0.95), 2: week(0.4, 24 * H, 0.92) } })?.n, API_ACCOUNT, 'every 5-hour window full');
});

test('one plan with room: the turn stays on a plan account, never the API one', () => {
  assert.deepEqual(pick({ api: true, meters: { 1: week(0.98, 24 * H), 2: week(0.5, 120 * H) } }), { n: 2, nextUp: 2, why: 'soonest' });
  assert.equal(pick({ api: true })?.n, 2, 'room everywhere');
  assert.equal(pick({ api: true, warm: API_ACCOUNT, meters: { 1: week(0.98, 24 * H), 2: week(0.5, 120 * H) } })?.n, 2, 'a session warm on the API goes back to a plan with room');
  assert.equal(pick({ api: true, meters: { 1: week(0.98, -1), 2: week(0.99, 120 * H) } })?.n, 1, 'a plan past its weekly reset has room again');
});

test('API spend at its cap (api off): every plan full runs as it does today, on a plan account', () => {
  const full = { 1: week(0.98, 24 * H), 2: week(0.99, 120 * H) };
  assert.deepEqual(pick({ api: false, meters: full }), { n: 1, nextUp: 1, why: 'full' });
  assert.deepEqual(pick({ meters: full }), { n: 1, nextUp: 1, why: 'full' });
});

// Cara, 2026-11-29: "the $100 is 5x and the $200 is 10x, they changed it recently" (#2486).
test('Max 10x is a plan size: read from its tier, offered in Settings, and weighed twice a Max 5x', async () => {
  assert.equal(planSize('default_claude_max_10x'), 10);
  assert.equal(PLAN_SIZES[10], 'Max 10x');
  assert.equal(scaleToAll([10, 5], 0), 1.5, 'a $200 and a $100 account: 15 / 10');
  assert.deepEqual(
    pick({
      accounts: [
        { n: 1, size: 5 },
        { n: 2, size: 10 },
      ],
      meters: { 1: week(0.5, 24 * H), 2: week(0.5, 24 * H) },
      nextUp: 3,
    }),
    { n: 2, nextUp: 2, why: 'soonest' },
    'the bigger one wins a tie on room',
  );
  // The bar's names are the server's (public/claudeusage.js, a twin).
  const { PLAN_NAMES } = await import('../public/claudeusage.js');
  assert.deepEqual(PLAN_NAMES, PLAN_SIZES);
});

// Cara, 2026-11-30: "When we have an account with a 5 hour session and other accounts without the limit, we should prio the session limited accounts".
// Her live shape: account 3 (a 5x) reports a 5-hour window; accounts 1 and 2 report none (session: null).
const three = (s3: number): Parameters<typeof input>[0] => ({
  accounts: [{ n: 1 }, { n: 2 }, { n: 3, size: 5 }],
  meters: { 1: week(0.2, 24 * H), 2: week(0.2, 48 * H), 3: week(0.3, 150 * H, s3) },
});

test('a cold turn goes first to an account with a 5-hour window, even when its week resets later', () => {
  assert.deepEqual(pick(three(0.2)), { n: 3, nextUp: 3, why: 'session' }, 'next-up is 1 and still gives way');
  assert.equal(pick({ ...three(0.2), nextUp: 3 })?.n, 3);
});

test('once the 5-hour account is at its bar, new work falls back to the others as before', () => {
  assert.deepEqual(pick({ ...three(0.92), nextUp: 3 }), { n: 1, nextUp: 1, why: 'soonest' });
});

test('a warm session stays on its account, the 5-hour one or not', () => {
  assert.deepEqual(pick({ ...three(0.2), warm: 1 }), { n: 1, nextUp: 3, why: 'warm' });
});

test('with no 5-hour window anywhere, or in all of them, the order is the soonest reset', () => {
  assert.equal(pick(input({ meters: { 1: week(0.4, 120 * H), 2: week(0.1, 24 * H) } }))?.n, 2);
  assert.equal(pick({ meters: { 1: week(0.4, 120 * H, 0.1), 2: week(0.1, 24 * H, 0.1) } })?.n, 2);
});

test('an account whose stored 5-hour window has passed its reset still counts as session-limited', () => {
  const m = { 1: week(0.2, 24 * H), 2: week(0.2, 48 * H), 3: { weekly: { utilization: 0.1, resetsAt: NOW + 150 * H }, session: { utilization: 0.5, resetsAt: NOW - 30 * H } } };
  assert.equal(pick({ accounts: [{ n: 1 }, { n: 2 }, { n: 3 }], meters: m })?.n, 3);
});

// #2597: a person's own ceilings (Cara, 2026-12-01: "Session and weekly apart", "API key, as today", "Today's numbers").
test("a person's weekly ceiling counts an account full below 97%: new work moves to one under it", () => {
  const meters = { 1: week(0.6, 24 * H), 2: week(0.3, 120 * H) };
  assert.equal(pick({ meters })?.n, 1, "today's numbers: 1 resets soonest and has room");
  assert.deepEqual(pick({ meters, ceiling: { week: 0.5 } }), { n: 2, nextUp: 2, why: 'soonest' });
  assert.equal(pick({ meters, ceiling: { week: 0.5 }, warm: 1 })?.n, 2, 'a warm session moves too: its account is past the ceiling');
  assert.equal(pick({ meters, ceiling: { week: 0.5 }, pinned: 1 })?.n, 2, 'so does a pin');
  assert.equal(pick({ meters, ceiling: { week: 0.7 }, pinned: 1 })?.n, 1, 'a pin under the ceiling holds');
});

test("a person's 5-hour ceiling: each account's window against it, the others' hand-back bar scaled with it", () => {
  const meters = { 1: week(0.2, 24 * H, 0.5), 2: week(0.1, 120 * H, 0.2) };
  assert.equal(pick({ meters })?.n, 1);
  assert.equal(pick({ meters, ceiling: { session: 0.5 } })?.n, 2, 'at the ceiling: full');
  // Its BACK is 0.7 × 0.6 / 0.9 = 0.4667: account 2 at 0.45 is under it, so new work goes there; at 0.5 it isn't.
  assert.equal(pick({ meters: { 1: week(0.2, 120 * H, 0.1), 2: week(0.1, 24 * H, 0.45) }, ceiling: { session: 0.6 } })?.n, 2);
  assert.equal(pick({ meters: { 1: week(0.2, 120 * H, 0.1), 2: week(0.1, 24 * H, 0.5) }, ceiling: { session: 0.6 } })?.n, 1);
});

test('every account past the ceiling: the API key if added, else the turn waits for the first to be back under it', () => {
  const meters = { 1: week(0.6, 24 * H, 0.1), 2: week(0.3, 120 * H, 0.55) };
  const ceiling = { session: 0.5, week: 0.5 };
  assert.deepEqual(pick({ meters, ceiling, api: true }), { n: API_ACCOUNT, nextUp: 1, why: 'api' });
  // 1 is back when its week resets (24 h); 2 when its 5-hour window does (2 h): the soonest.
  assert.deepEqual(pick({ meters, ceiling }), { n: 1, nextUp: 1, why: 'ceiling', until: NOW + 2 * H });
  assert.deepEqual(pick({ meters, ceiling, warm: 2 }), { n: 1, nextUp: 1, why: 'ceiling', until: NOW + 2 * H }, 'a warm session waits too');
  assert.equal(pick({ meters })?.why, 'soonest', "with none set, today's numbers: both have room");
  assert.equal(pick({ meters: { 1: week(0.98, 24 * H), 2: week(0.99, 120 * H) } })?.why, 'full', "today's numbers past: today's try-anyway, no wait");
  const limited = {
    accounts: [
      { n: 1, limitedUntil: NOW + H },
      { n: 2, limitedUntil: NOW + H },
    ],
    meters,
    ceiling,
  };
  assert.equal(pick(limited)?.why, 'full', 'no account ready: a real limit waits on its own, as today');
  assert.deepEqual(pick({ meters: { 1: { weekly: { utilization: 0.6, resetsAt: null }, session: null }, 2: { weekly: { utilization: 0.6, resetsAt: null }, session: null } }, ceiling }), { n: 1, nextUp: 1, why: 'ceiling', until: NOW + H }, 'no reset known: an hour, then it looks again');
});
