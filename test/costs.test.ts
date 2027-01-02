import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { accountTokens, costDays, FABLE_CAP_KEY, fableMeter, hostWeek, localDay, modelName, spendSplit, weekLimit, whereItWent } from '../src/costs.ts';
import { Store } from '../src/db.ts';
import { usageSplitText } from '../src/mcp.ts';

const root = mkdtempSync(join(tmpdir(), 'costs-'));
after(() => rmSync(root, { recursive: true, force: true }));

function setup(name: string) {
  const store = new Store(join(root, `${name}.db`));
  const p = store.createProject(`P-${name}`, null);
  const t = store.createTicket({ project_id: p.id, title: 'x', permission_mode: 'default', created_by: 'Cara' });
  return { store, p, t };
}

const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);

test("a turn's cost is the rise in the session's running total", async () => {
  const { store, t } = setup('delta');
  const now = Date.now();
  const a = await store.recordTurn(t.id, { session_id: 's1', ended_at: now, session_cost_usd: 0.5, usage: { input_tokens: 3, output_tokens: 40, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 } });
  close(a.cost_usd, 0.5);
  assert.deepEqual([a.input_tokens, a.output_tokens, a.cache_read_tokens, a.cache_write_tokens], [3, 40, 1000, 200]);
  close((await store.recordTurn(t.id, { session_id: 's1', ended_at: now, session_cost_usd: 1.25 })).cost_usd, 0.75);
  // A total that went down started afresh; so does a new session.
  close((await store.recordTurn(t.id, { session_id: 's1', ended_at: now, session_cost_usd: 0.2 })).cost_usd, 0.2);
  close((await store.recordTurn(t.id, { session_id: 's2', ended_at: now, session_cost_usd: 0.9 })).cost_usd, 0.9);
  close(store.ticketCost(t.id), 0.5 + 0.75 + 0.2 + 0.9);
  assert.equal(store.listTurns(t.id).length, 4);
});

test('backfill works turn costs out of stored result events, once', () => {
  const { store, t } = setup('backfill');
  const add = (data: object) => store.addEvent(t.id, 'claude', data);
  add({ type: 'system', subtype: 'init', session_id: 's1' });
  add({ type: 'result', subtype: 'success', duration_ms: 1000, total_cost_usd: 1 });
  add({ type: 'system', subtype: 'init', session_id: 's1' });
  add({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } });
  add({ type: 'result', subtype: 'success', duration_ms: 2000, total_cost_usd: 3 });
  add({ type: 'system', subtype: 'init', session_id: 's2' });
  add({ type: 'result', subtype: 'success', duration_ms: 500, total_cost_usd: 0.5 });
  assert.equal(store.backfillTurns(), 3);
  assert.deepEqual(
    store.listTurns(t.id).map((u) => [u.session_id, u.cost_usd, u.duration_ms, u.input_tokens]),
    [
      ['s1', 1, 1000, null],
      ['s1', 2, 2000, null],
      ['s2', 0.5, 500, null],
    ],
  );
  assert.equal(store.backfillTurns(), 0);
});

test('daily totals: seven local days, today first, per scheme and overall', () => {
  const { store, p, t } = setup('days');
  const other = store.createProject('Other', null);
  const o = store.createTicket({ project_id: other.id, title: 'y', permission_mode: 'default', created_by: 'Cara' });
  const now = new Date(2026, 9, 28, 15, 0).getTime();
  const yesterday = new Date(2026, 9, 27, 23, 30).getTime();
  store.recordTurn(t.id, { session_id: 'a', ended_at: now, session_cost_usd: 2 });
  store.recordTurn(o.id, { session_id: 'b', ended_at: now, session_cost_usd: 1 });
  store.recordTurn(t.id, { session_id: 'c', ended_at: yesterday, session_cost_usd: 4 });
  // Eight days back: outside the window.
  store.recordTurn(t.id, { session_id: 'd', ended_at: new Date(2026, 9, 20, 12).getTime(), session_cost_usd: 9 });
  const days = costDays(store, now);
  assert.equal(days.length, 7);
  assert.equal(days[0].day, '2026-10-28');
  assert.equal(days[6].day, '2026-10-22');
  assert.equal(days[0].total, 3);
  assert.deepEqual(days[0].byProject, { [p.id]: 2, [other.id]: 1 });
  assert.equal(days[1].total, 4);
  assert.equal(
    days.reduce((s, d) => s + d.total, 0),
    7,
  );
  assert.equal(localDay(yesterday), '2026-10-27');
});

const win = (utilization: number, resetsAt: number) => ({ weekly: { utilization, resetsAt } });

test("the server login's weekly limit is priced from its turns in the meter's window, one account alone", () => {
  const { store, t } = setup('budget');
  const now = Date.now();
  const resetsAt = now + 5 * 86400_000; // the window opened two days ago
  store.recordTurn(t.id, { session_id: 'a', ended_at: now - 86400_000, session_cost_usd: 140, account: 1 });
  store.recordTurn(t.id, { session_id: 'b', ended_at: now, session_cost_usd: 70, account: 1 });
  store.recordTurn(t.id, { session_id: 'c', ended_at: now - 3 * 86400_000, session_cost_usd: 1000, account: 1 }); // before the window
  store.recordTurn(t.id, { session_id: 'josh', ended_at: now, session_cost_usd: 140, payer: 7, account: 1 }); // another payer
  assert.equal(hostWeek(store, win(0.02, resetsAt), now).limit, null); // too coarse yet, and no earlier estimate
  assert.equal(hostWeek(store, null, now).limit, null);
  close(hostWeek(store, win(0.1, resetsAt), now).limit!, 210 / 0.1);
  // A fresh window's meter is too coarse again, or reset already: the last estimate stands in rather than dropping out.
  close(hostWeek(store, win(0.01, resetsAt + 7 * 86400_000), now).limit!, 210 / 0.1);
  close(hostWeek(store, win(0.2, now - 2 * 86400_000), now).limit!, 210 / 0.1);
  close(hostWeek(store, null, now).limit!, 210 / 0.1);
});

test("two accounts: the day budget is a seventh of both accounts' limits together, an account at 100% with an old estimate and one reset this morning (Cara, 2026-11-17)", () => {
  const { store, t } = setup('two');
  const now = Date.now();
  // Account 1 sits at 100% with an estimate kept from an earlier window; account 2 reset 9 hours ago and is at 17%.
  store.setSetting('week_usd:host', 1800);
  store.recordTurn(t.id, { session_id: 'a2', ended_at: now - 3600_000, session_cost_usd: 230, account: 2 });
  const usage = {
    ...win(1, now + 3 * 86400_000),
    account: 2,
    accounts: [
      { n: 1, label: "the server's own login", usage: win(1, now - 3600_000) }, // window already past
      { n: 2, label: "cara's account", usage: win(0.17, now + 7 * 86400_000 - 9 * 3600_000) },
    ],
  };
  const w = hostWeek(store, usage, now);
  close(w.limit!, 1800 + 230 / 0.17);
  assert.deepEqual(
    w.parts.map((x) => [x.n, x.label]),
    [
      [1, "the server's own login"],
      [2, "cara's account"],
    ],
  );
  close(w.parts[1].limit!, 230 / 0.17);
  // An account never priced counts like the average of the priced ones, flagged as assumed.
  const { store: s2 } = setup('two-b');
  const w2 = hostWeek(
    s2,
    {
      ...usage,
      accounts: [
        { n: 1, label: 'a', usage: win(1, now - 1) },
        { n: 2, label: 'b', usage: win(0.17, now + 86400_000) },
      ],
    },
    now,
  );
  assert.equal(w2.limit, null);
});

test('an unpriced account counts like the priced one beside it, marked assumed', () => {
  const { store, t } = setup('assume');
  const now = Date.now();
  store.recordTurn(t.id, { session_id: 'a2', ended_at: now - 3600_000, session_cost_usd: 100, account: 2 });
  const usage = {
    ...win(0.5, now + 86400_000),
    accounts: [
      { n: 1, label: 'a', usage: null },
      { n: 2, label: 'b', usage: win(0.5, now + 6 * 86400_000) },
    ],
  };
  const w = hostWeek(store, usage, now);
  close(w.limit!, 400);
  assert.deepEqual(
    w.parts.map((x) => x.assumed),
    [true, false],
  );
});

// #2486: a Max 5x account is a quarter of a Max 20x one, so an unpriced 5x beside a priced 20x adds a quarter of its price.
test('an unpriced account counts at the priced ones price per plan unit, times its own plan size', () => {
  const { store, t } = setup('assume-sized');
  const now = Date.now();
  store.recordTurn(t.id, { session_id: 'a2', ended_at: now - 3600_000, session_cost_usd: 100, account: 2 });
  const usage = {
    ...win(0.5, now + 86400_000),
    accounts: [
      { n: 1, label: 'a', size: 5, usage: null },
      { n: 2, label: 'b', size: 20, usage: win(0.5, now + 6 * 86400_000) },
    ],
  };
  const w = hostWeek(store, usage, now);
  close(w.parts[0].limit!, 50);
  close(w.limit!, 250);
});

test("the day totals and a minion's share of the week count only the server login's turns, as its meter does (#468 S05-3)", () => {
  const { store, p, t } = setup('shown');
  const now = new Date(2026, 9, 28, 15, 0).getTime();
  store.recordTurn(t.id, { session_id: 'host', ended_at: now, session_cost_usd: 2 });
  store.recordTurn(t.id, { session_id: 'josh', ended_at: now, session_cost_usd: 5, payer: 7 });
  const today = costDays(store, now)[0];
  assert.equal(today.total, 2);
  assert.deepEqual(today.byProject, { [p.id]: 2 });
  assert.equal(store.ticketCost(t.id), 7, "the minion's own cost is still every turn's");
  assert.equal(store.ticketCost(t.id, true), 2);
});

test('the spend split counts every payer by person and by scheme, for 7 and 30 days, biggest month first (#689)', () => {
  const { store, p, t } = setup('split');
  const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true, server_login: true });
  const josh = store.createUser({ name: 'Josh', login: 'josh' });
  const q = store.createProject('Delve', null);
  const u = store.createTicket({ project_id: q.id, title: 'y', permission_mode: 'default', created_by: 'Josh' });
  const now = Date.now();
  const day = 86400_000;
  const turn = (ticket: number, cost: number, ago: number, payer: number | null) => store.recordTurn(ticket, { session_id: `s${Math.random()}`, ended_at: now - ago, session_cost_usd: cost, payer });
  turn(t.id, 5, 0, null);
  turn(t.id, 3, 20 * day, null);
  turn(u.id, 2, 0, josh.id);
  turn(u.id, 40, 40 * day, josh.id); // past the month
  const { people, schemes } = spendSplit(store, now);
  assert.equal(cara.server_login, 1);
  assert.deepEqual(
    people.map((r) => [r.name, r.week, r.month]),
    [
      ['Cara (server login)', 5, 8],
      ['Josh', 2, 2],
    ],
  );
  assert.deepEqual(
    schemes.map((r) => [r.name, r.week, r.month]),
    [
      [p.name, 5, 8],
      ['Delve', 2, 2],
    ],
  );
});

const usage = (m: Record<string, number>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, { costUSD: v, outputTokens: 1 }]));

test("a turn's split by model is each model's rise in the session's running total, Grunts' models included (#905)", () => {
  const { store, p, t } = setup('models');
  const now = Date.now();
  // Before the split was kept: no per-model numbers, so it counts under the minion's own model, marked estimated.
  store.updateTicket(t.id, { last_model: 'claude-fable-5-2' });
  store.recordTurn(t.id, { session_id: 's1', ended_at: now - 3000, session_cost_usd: 1 });
  // The session's next turn: its earlier per-model totals are unknown, so its own $2 splits pro rata (1:3).
  store.recordTurn(t.id, { session_id: 's1', ended_at: now - 2000, session_cost_usd: 3, modelUsage: usage({ 'claude-fable-5-2': 0.75, 'claude-sonnet-5-5': 2.25 }) });
  // Then each model's own rise: Fable +0.25, Sonnet +1.75, and a Haiku Grunt new this turn.
  store.recordTurn(t.id, { session_id: 's1', ended_at: now - 1000, session_cost_usd: 5.5, account: 2, modelUsage: usage({ 'claude-fable-5-2': 1, 'claude-sonnet-5-5': 4, 'claude-haiku-5-5': 0.5 }) });
  // A fresh session counts from zero.
  store.recordTurn(t.id, { session_id: 's2', ended_at: now, session_cost_usd: 0.4, modelUsage: usage({ 'claude-opus-5-5': 0.4 }) });
  const w = whereItWent(store, null, null, now + 1);
  close(w.total, 1 + 2 + 2.5 + 0.4);
  const by = Object.fromEntries(w.models.map((s) => [s.name, s]));
  close(by['Fable 5.2'].usd, 1 + 0.5 + 0.25);
  close(by['Fable 5.2'].estimated, 1);
  close(by['Sonnet 5.5'].usd, 1.5 + 1.75);
  close(by['Haiku 5.5'].usd, 0.5);
  close(by['Opus 5.5'].usd, 0.4);
  assert.equal(by['Sonnet 5.5'].estimated, 0);
  assert.equal(w.models[0].name, 'Sonnet 5.5', 'biggest first');
  assert.equal(store.listTurns(t.id)[2].account, 2);
  assert.deepEqual(
    w.schemes.map((s) => [s.id, s.name]),
    [[p.id, p.name]],
  );
  assert.deepEqual(
    w.top.map((m) => m.id),
    [t.id],
  );
  // A ticket deleted takes its split with it.
  store.deleteTicket(t.id);
  assert.equal(whereItWent(store, null, null, now + 1).total, 0);
});

test('where it went: one payer only, this week against last, by kind of work (#905)', () => {
  const { store, p, t } = setup('kinds');
  const now = Date.now(),
    day = 86400_000;
  const tm = store.createTicket({ project_id: p.id, kind: 'coordinator', title: 'Taskmaster', permission_mode: 'default', created_by: 'Cara' });
  const sched = store.createTicket({ project_id: p.id, title: 'audit', permission_mode: 'default', created_by: 'Citadel' });
  store.props.set('minion', t.id, p.id, { type: 'bug' }, 'Cara');
  const turn = (id: number, at: number, usd: number, extra = {}) => store.recordTurn(id, { session_id: `s${Math.random()}`, ended_at: at, session_cost_usd: usd, modelUsage: usage({ 'claude-opus-5-5': usd }), ...extra });
  turn(t.id, now - day, 4);
  turn(t.id, now - 2 * day, 1, { keepalive: true });
  turn(tm.id, now - day, 2);
  turn(sched.id, now - day, 3);
  turn(t.id, now - 8 * day, 6); // last week
  turn(t.id, now - day, 50, { payer: 7 }); // someone else's plan
  const w = whereItWent(store, null, 100, now);
  close(w.total, 10);
  close(w.lastWeek, 6);
  assert.equal(w.weekUsd, 100);
  assert.deepEqual(
    w.kinds.map((k) => [k.name, k.usd, k.lastWeek]),
    [
      ['Bug', 4, 6],
      ['Scheduled runs', 3, 0],
      ['Taskmasters', 2, 0],
      ['Keepalive pings', 1, 0],
    ],
  );
  assert.deepEqual(
    w.top.map((m) => m.id),
    [t.id, sched.id, tm.id],
  );
  close(whereItWent(store, 7, null, now).total, 50);
});

test('model names read like the model picker', () => {
  assert.equal(modelName('claude-opus-5-5'), 'Opus 5.5');
  assert.equal(modelName('claude-opus-5-6'), 'Opus 5.6', 'Opus 5.6 and Sonnet 5.6 are their own slices (#2763)');
  assert.equal(modelName('claude-sonnet-5-6'), 'Sonnet 5.6');
  assert.equal(modelName('claude-haiku-4-5-20251001'), 'Haiku 4.5');
  assert.equal(modelName('claude-sonnet-5-5+opus-advisor'), 'Sonnet 5.5');
  assert.equal(modelName('opus'), 'Opus');
  assert.equal(modelName('gpt-5.1-codex'), 'gpt-5.1-codex');
});

test("usage_split's text gives shares of the week, all accounts together, with dollars, and Fable's share each week (#905)", () => {
  const s = (name: string, usd: number, lastWeek: number, estimated = 0) => ({ name, usd, lastWeek, estimated });
  const text = usageSplitText({
    total: 50,
    lastWeek: 80,
    weekUsd: 500,
    accounts: 2,
    models: [s('Opus 5.5', 30, 40, 10), s('Fable 5.2', 10, 40), s('Sonnet 5.5', 10, 0)],
    schemes: [s('Citadel', 50, 80)],
    kinds: [s('Feature', 50, 80)],
    top: [{ id: 3, number: 12, title: 'Big one', scheme: 'Citadel', usd: 20 }],
  });
  assert.match(text, /^Last 7 days: 10% \(\$50\); the 7 before: 16% \(\$80\)\. 100% is the weekly limit of all 2 Claude accounts together, about \$500/);
  assert.match(text, /Fable's share of spend: 20% this week, 50% last week\./);
  assert.match(text, /- Opus 5\.5: 6\.0% \(\$30\), last week 8\.0% \(\$40\), \$10 estimated/);
  assert.match(text, /- #12 Big one \(Citadel\): 4\.0% \(\$20\)/);
  assert.match(usageSplitText({ total: 1, lastWeek: 0, weekUsd: null, models: [], schemes: [], kinds: [], top: [] }), /^Last 7 days: \$1\.00; .* dollars at API prices only/);
});

test("one account's week is priced from that account's turns since its reset, once turns keep their account (#905)", () => {
  const { store, t } = setup('weeklimit');
  const now = Date.now();
  const meter = (utilization: number, account: number) => ({ weekly: { utilization, resetsAt: now + 4 * 86400_000 }, account });
  // Before #905 turns kept no account: a window reaching back to them can't be split, so nothing is priced yet.
  store.recordTurn(t.id, { session_id: 'old', ended_at: now - 2 * 86400_000, session_cost_usd: 500, payer: 7 });
  store.recordTurn(t.id, { session_id: 'a2', ended_at: now - 3600_000, session_cost_usd: 10, payer: 7, account: 2 });
  assert.equal(weekLimit(store, 7, meter(0.5, 2), now), null);
  // A meter that reset after the first turn with an account: account 2's turns since then over its utilization.
  const fresh = { weekly: { utilization: 0.5, resetsAt: now + 7 * 86400_000 - 2 * 3600_000 }, account: 2 };
  store.recordTurn(t.id, { session_id: 'a1', ended_at: now - 1800_000, session_cost_usd: 30, payer: 7, account: 1 });
  close(weekLimit(store, 7, fresh, now)!, 10 / 0.5);
  // Too little of the meter used to price it, or another payer: the last estimate stands, or none.
  close(weekLimit(store, 7, meter(0.01, 2), now)!, 20);
  assert.equal(weekLimit(store, 8, fresh, now), null);
});

test('where it went: all time covers every turn, summed in the database (#956)', () => {
  const { store, t } = setup('alltime');
  const now = Date.now(),
    day = 86400_000;
  const turn = (at: number, usd: number) => store.recordTurn(t.id, { session_id: `s${Math.random()}`, ended_at: at, session_cost_usd: usd, modelUsage: usage({ 'claude-opus-5-5': usd }) });
  turn(now - day, 1);
  turn(now - 40 * day, 2);
  turn(now - 400 * day, 4);
  close(whereItWent(store, null, null, now).total, 1);
  const w = whereItWent(store, null, null, now, 'all');
  assert.equal(w.range, 'all');
  close(w.total, 7);
  close(w.models[0].usd, 7);
  assert.equal(w.lastWeek, 0);
});

test("the Fable meter counts every payer's Fable dollars against a share of the weekly plans (#1061)", () => {
  const { store, t } = setup('fable-meter');
  const now = Date.now();
  assert.equal(fableMeter(store, now).capPct, 20);
  assert.equal(fableMeter(store, now).over, false, 'no plan priced: no cap in dollars, never over');
  store.setSetting('week_usd:host', 200);
  store.setSetting('week_usd:999', 5000); // nobody has this id: a removed person's old estimate doesn't count
  store.recordTurn(t.id, { session_id: 'f', ended_at: now - 1000, session_cost_usd: 30, modelUsage: usage({ 'claude-fable-5-2': 30 }) });
  store.recordTurn(t.id, { session_id: 'g', ended_at: now - 1000, session_cost_usd: 69, modelUsage: usage({ 'claude-sonnet-5-5': 69 }) });
  let m = fableMeter(store, now);
  assert.equal(m.capUsd, 40);
  close(m.usd, 30);
  assert.equal(m.over, false);
  store.setSetting(FABLE_CAP_KEY, 10);
  m = fableMeter(store, now);
  assert.equal(m.capUsd, 20);
  assert.equal(m.over, true);
  assert.equal(fableMeter(store, now + 8 * 86400_000).over, false, 'a week later it has dropped out');
});

test("tokens per account: a turn's and its Grunts' together, each once, by the account's own window, with the full week its meter implies (#3254)", async () => {
  const { store, t } = setup('tokens');
  const now = Date.now(),
    day = 86400_000;
  let agent = 0;
  const turn = async (daysAgo: number, account: number | null, n: number, grunts: (number | null)[] = [], over: object = {}) => {
    const row = await store.recordTurn(t.id, { session_id: 's', ended_at: now - daysAgo * day, session_cost_usd: 1, account, usage: { input_tokens: n, output_tokens: n, cache_read_input_tokens: 7 * n, cache_creation_input_tokens: n }, ...over });
    const g = (v: number | null) => ({ agent_id: `g${++agent}`, agent_type: null, model: null, effort: null, calls: 1, cost_usd: 1, request_shape: null, spawn_depth: 1, description: null, input_tokens: v, output_tokens: v, cache_read_tokens: v && 7 * v, cache_write_tokens: v });
    store.recordGrunts(row.id, grunts.map(g));
  };
  await turn(1, 1, 1e6, [2e6, 3e6, null]);
  await turn(2, 1, 1e6);
  await turn(2, null, 1e6, [], { keepalive: true }); // a ping keeps no account: account 1's
  await turn(5, 1, 4e6, [5e6]); // the week before, for account 1
  await turn(1, 2, 8e6);
  await turn(1, 3, 1e6); // a second folder on account 2's allowance
  await turn(1, null, 64e6); // no plan account (Codex): nobody's
  await turn(1, 9, 64e6); // an API key's
  await turn(1, 1, 64e6, [], { payer: 7 }); // someone else's
  const meter = (utilization: number, resets: number) => ({ weekly: { utilization, resetsAt: now + resets * day } });
  const accounts = [
    { n: 1, label: 'one', usage: meter(0.5, 3) },
    { n: 2, label: 'two', usage: meter(0.9, -3) }, // read last before its reset 3 days ago
    { n: 3, label: 'three', same: 'two', usage: null },
  ];
  const got = await accountTokens(store, null, { weekly: null, accounts }, 1, now);
  const sum = (s: { output: number; cacheRead: number; rest: number }) => s.output + s.cacheRead + s.rest;
  assert.deepEqual(
    got.map((a) => [a.label, sum(a.now.turns), sum(a.now.grunts), a.now.grunts.unknown, a.now.meter, sum(a.before.turns), sum(a.before.grunts), a.before.meter]),
    [
      ['one', 30e6, 50e6, 1, 0.5, 40e6, 50e6, null],
      ['two', 90e6, 0, 0, null, 0, 0, 0.9],
    ],
  );
  assert.deepEqual(got[0].now.turns, { output: 3e6, cacheRead: 21e6, rest: 6e6, unknown: 0 });
  const text = usageSplitText({ total: 1, lastWeek: 0, weekUsd: null, models: [], schemes: [], kinds: [], top: [], tokens: got });
  assert.match(text, /- one: 80\.0M since \d{4}-\d\d-\d\d, 50% of its weekly meter, so a full week is about 160\.0M \(1 Grunt with no token count left out, so this is low\)\. 8\.0M output, 56\.0M cache reads, 16\.0M the rest; turns 30\.0M, Grunts 50\.0M\. The 7 days before: 90\.0M\./);
  assert.match(text, /- two: 90\.0M since \S+, no weekly meter to set it against yet\. .*The 7 days before: 0\./);
  // Two folders on one allowance: the meter is the one read last, whichever folder that was.
  const read = [
    { n: 2, label: 'two', usage: { ...meter(0.2, 3), updatedAt: now - day } },
    { n: 3, label: 'three', same: 'two', usage: { ...meter(0.8, 3), updatedAt: now } },
  ];
  assert.deepEqual(
    (await accountTokens(store, null, { weekly: null, accounts: read }, 1, now)).map((c) => [c.label, sum(c.now.turns), c.now.meter]),
    [['two', 90e6, 0.8]],
  );
  // A single account's usage has no list, and one never read has no meter.
  assert.deepEqual(
    (await accountTokens(store, 7, null, 1, now)).map((a) => [sum(a.now.turns), a.now.meter]),
    [[640e6, null]],
  );
  // The one account left can be number 2, after account 1 was unlinked.
  await turn(1, 2, 3e6, [1e6], { payer: 8 });
  assert.deepEqual(
    (await accountTokens(store, 8, meter(0.5, 3), 2, now)).map((a) => [sum(a.now.turns), sum(a.now.grunts), a.now.meter]),
    [[30e6, 10e6, 0.5]],
  );
  // Two accounts on one email (two organizations) share a label: a third folder twinned with it counts once.
  const alike = [
    { n: 1, label: 'x', usage: null },
    { n: 2, label: 'x', usage: null },
    { n: 3, label: 'y', same: 'x', usage: null },
  ];
  const counted = await accountTokens(store, null, { weekly: null, accounts: alike }, 1, now + day);
  assert.equal(
    counted.reduce((a, c) => a + sum(c.now.turns), 0),
    160e6,
  );
});
