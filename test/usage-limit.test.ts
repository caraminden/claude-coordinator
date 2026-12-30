import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { after, test } from 'node:test';
import { accountUsageKey, API_ACCOUNT, type Meter } from '../src/account-pick.ts';
import { setAiUse } from '../src/ai-use.ts';
import { ClaudeLink } from '../src/claude-link.ts';
import { codexUsageKey } from '../src/codex.ts';
import { Containers } from '../src/containers.ts';
import { Credentials } from '../src/credentials.ts';
import { geminiUsageKey } from '../src/gemini.ts';
import { Store, type Ticket } from '../src/db.ts';
import type { LimitResume } from '../src/resumes.ts';
import type { App } from '../src/http.ts';
import { setLabels } from '../src/routes/tickets.ts';
import { MAX_LIMIT_RESUMES, nextLimitResume, Runner } from '../src/runner.ts';
import { clockTime, parseResetTime } from '../src/pacific.ts';
import { RETRIES } from '../src/turn-outcome.ts';
import { holds, lines, releaseFake, stopTurns, testPins } from './helpers.ts';
import { until } from './wait.ts';
testPins();

// A failed turn says why. A usage limit is a wait: the minion is `limited`, resumes by itself after the
// reset (spaced from the others, capped, held messages included, across a restart), and nobody gets
// pushed. An account error needs a person: blocked, one push. Fake `claude -p`: helpers' releaseFake.
const root = mkdtempSync(join(tmpdir(), 'usage-limit-'));
after(async () => {
  await stopTurns(root); // turns are detached: end them before deleting their folders (#271)
  rmSync(root, { recursive: true, force: true });
});
process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
const { fake, prompts, setRelease, turnsRun } = releaseFake(root);

const store = new Store(join(root, 'test.db'));
const project = store.createProject('Test', null);
/** Each ticket broadcast's live context size (#1193). */
const shown: [number, number | null][] = [];
const pushes: { ticket: number; text: string }[] = [];
function makeRunner() {
  const r = new Runner(
    store,
    (m: { type?: string; ticket?: { id: number; context_live: number | null } }) => {
      if (m.type === 'ticket') shown.push([m.ticket!.id, m.ticket!.context_live]);
    },
    () => ({}),
    fake,
  );
  r.onTurnError = (ticket, text) => pushes.push({ ticket, text });
  r.resumeGapMs = 0; // recover() spaces resumes 3 s apart live: left on, it ate most of a 5 s deadline (#1873)
  r.limitDelayMs = 0;
  r.limitGapMs = 0;
  r.limitProvenGapMs = 0;
  r.failRetryMs = 60 * 60 * 1000; // a failed turn's retry, 60 s on live, landed in a later test's turn count on a loaded box (#2980)
  return r;
}
let runner = makeRunner();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function minion(state: Ticket['state'] = null) {
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  store.setTicketDir(t.id, root, null);
  store.updateTicket(t.id, { status: 'idle', state, note: 'before' });
  return t.id;
}

/** Run one turn of `id` that ends with `result`. */
async function turn(id: number, result: string, text = 'go') {
  setRelease(result);
  runner.send(id, 'Cara', text);
  await until('the turn to end', () => !runner.isRunning(id));
  return store.getTicket(id)!;
}

const events = (id: number, kind: string) =>
  store
    .listEvents(id)
    .filter((e) => e.kind === kind)
    .map((e) => JSON.parse(e.data).text as string);

// Two hours from now: a fixed time came round once a day, and a run in the minute before it saw no wait to speak of (#564).
const LIMIT = `You've hit your 5-hour limit · resets ${new Date(Date.now() + 2 * 60 * 60 * 1000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Los_Angeles' }).replace(' ', '').toLowerCase()} (America/Los_Angeles)`;
const IDENTITY = 'API Error: 400 Identity verification is required to continue.';

test("the reset time comes from Claude's words, in the zone they name", () => {
  const now = Date.parse('2026-10-29T10:00:00Z'); // 3am in Los Angeles (PDT, UTC-7)
  assert.equal(parseResetTime("You've hit your 5-hour limit · resets 3:30pm (America/Los_Angeles)", now), Date.parse('2026-10-29T22:30:00Z'));
  // Already past today: tomorrow's.
  assert.equal(parseResetTime("You've hit your session limit · resets 2am (America/Los_Angeles)", now), Date.parse('2026-10-30T09:00:00Z'));
  assert.equal(parseResetTime('resets 12:15am (UTC)', now), Date.parse('2026-10-30T00:15:00Z'));
  assert.equal(parseResetTime("You've hit your weekly limit · resets Nov 2, 9am", now), null);
  assert.equal(parseResetTime('resets 3pm (Not/AZone)', now), null);
});

test('the resume time says its day when it is not today, and its date a week or so out (#468 S12-9)', () => {
  const now = Date.parse('2026-10-29T10:00:00Z'); // Thursday 3am in Los Angeles
  const LA = 'America/Los_Angeles';
  assert.equal(clockTime(Date.parse('2026-10-29T22:30:00Z'), LA, now), '3:30pm');
  assert.equal(clockTime(Date.parse('2026-10-30T09:00:00Z'), LA, now), 'Fri 2:00am');
  // A weekly limit: days off.
  assert.equal(clockTime(Date.parse('2026-11-01T23:03:00Z'), LA, now), 'Sun 3:03pm'); // PST by then
  // Seven days on is Thursday again: the date too, so it can't read as today.
  assert.equal(clockTime(Date.parse('2026-11-05T19:00:00Z'), LA, now), 'Thu, Nov 5 11:00am');
});

test('a usage limit waits quietly: limited, no error, no push, the resume time on the minion', async () => {
  const resetsAt = Date.now() + 2 * 60 * 60 * 1000;
  store.setSetting('usage', { session: { utilization: 1, resetsAt, status: 'rejected' }, weekly: null, updatedAt: Date.now() });
  const id = minion();
  const t = await turn(id, LIMIT);
  assert.equal(t.status, 'error');
  assert.equal(t.state, 'limited');
  // Two hours out: tomorrow's weekday too when this runs after 10pm.
  assert.match(t.note!, /^Usage limit, resumes (?:[A-Z][a-z]{2} )?\d{1,2}:\d\d[ap]m$/);
  assert.equal(runner.view(t).limit_resume_at, resetsAt, 'the reset from the rate-limit event beats the words');
  assert.deepEqual(events(id, 'error'), []);
  assert.match(events(id, 'note').at(-1)!, /hit your 5-hour limit[\s\S]*resumes by itself at/);
  assert.equal(pushes.length, 0);
  // Stop ends the wait.
  assert.equal(runner.stop(id), true);
  assert.equal(runner.view(store.getTicket(id)!).limit_resume_at, null);
  store.deleteSetting('usage');
});

test('with both windows spent it waits for the later reset: the earlier one still leaves the week out', async () => {
  const session = Date.now() + 2 * 60 * 60 * 1000;
  const weekly = Date.now() + 30 * 60 * 60 * 1000;
  store.setSetting('usage', { session: { utilization: 1, resetsAt: session, status: 'rejected' }, weekly: { utilization: 1, resetsAt: weekly, status: 'rejected' }, updatedAt: Date.now() });
  const id = minion();
  const t = await turn(id, LIMIT);
  assert.equal(t.state, 'limited');
  assert.equal(runner.view(t).limit_resume_at, weekly);
  assert.equal(runner.stop(id), true);
  store.deleteSetting('usage');
});

test('pending-deploy outlasts a limit', async () => {
  const id = minion('pending-deploy');
  assert.equal((await turn(id, LIMIT)).state, 'pending-deploy');
  runner.stop(id);
});

test('waiting minions resume a gap apart', async () => {
  runner.limitGapMs = 30_000;
  const [a, b] = [minion(), minion()];
  await turn(a, LIMIT);
  await turn(b, LIMIT);
  const at = (id: number) => runner.view(store.getTicket(id)!).limit_resume_at!;
  assert.equal(at(b) - at(a), 30_000);
  runner.stop(a);
  runner.stop(b);
  runner.limitGapMs = 0;
});

test('an account error blocks, says it needs a person, and pushes once for everyone', async () => {
  const [a, b] = [minion(), minion()];
  const ta = await turn(a, IDENTITY);
  const tb = await turn(b, IDENTITY);
  for (const t of [ta, tb]) {
    assert.equal(t.status, 'error');
    assert.equal(t.state, 'blocked');
    assert.equal(t.note, 'Needs a person: Identity verification is required to contin…');
    assert.equal(runner.view(t).limit_resume_at, null, 'never retried');
  }
  assert.match(events(b, 'error').at(-1)!, /^API Error: 400 Identity verification[\s\S]*needs a person/);
  assert.deepEqual(pushes, [{ ticket: a, text: IDENTITY }]);
  pushes.length = 0;
});

test('any other failure shows its own words, in the chat, the note and the push', async () => {
  const id = minion('ready');
  const t = await turn(id, 'API Error: 529 Overloaded');
  assert.equal(t.status, 'error');
  assert.equal(t.note, 'API Error: 529 Overloaded');
  // It waits for its one retry, and says so (#2258).
  assert.equal(events(id, 'error').at(-1)!.split('\nCitadel retries it by itself once')[0], 'API Error: 529 Overloaded\n(claude ended without finishing)');
  assert.equal(pushes.at(-1)?.text, 'API Error: 529 Overloaded\n(claude ended without finishing)');
  pushes.length = 0;
});

test('after the reset it resumes, with the messages held while it waited', async () => {
  runner.limitFallbackMs = 600; // the words say no time
  const id = minion();
  const before = turnsRun();
  await turn(id, "You've hit your session limit");
  assert.equal(store.getTicket(id)!.state, 'limited');
  setRelease('ok');
  runner.send(id, 'Cara', 'also do this');
  assert.equal(runner.isRunning(id), false, 'held, not run into the limit');
  assert.match(events(id, 'note').at(-1)!, /^Held for the resume at/);
  assert.equal(runner.view(store.getTicket(id)!).queued, 1);
  await until('the resume to run', () => turnsRun() === before + 2 && !runner.isRunning(id));
  const prompt = lines(prompts).at(-1)!;
  assert.match(prompt, /usage limit, which has now reset/);
  assert.match(prompt, /also do this/);
  const t = store.getTicket(id)!;
  assert.equal(t.status, 'idle');
  assert.equal(t.state, null);
  assert.equal(runner.view(t).limit_resume_at, null);
  assert.ok(events(id, 'note').includes('Resumed after the usage limit reset'));
  runner.limitFallbackMs = 60 * 60 * 1000;
});

test("someone on another plan carries on through the payer's limit, on their own plan; the payer's own messages wait (#219)", async () => {
  store.createUser({ name: 'Cara', login: 'cara', admin: true, server_login: true });
  const josh = store.createUser({ name: 'Josh', login: 'josh' });
  runner.personOf = (author) => store.findUser('name', author)?.id ?? null;
  try {
    const id = minion();
    await turn(id, LIMIT);
    let t = store.getTicket(id)!;
    assert.equal(t.state, 'limited');
    assert.deepEqual(runner.view(t).payer, { id: null, name: 'Cara' });
    assert.equal(runner.view(t).context_tokens, 122005);
    // The chat's size meter (#1193): the window is the main model's, not a Grunt's; mid-turn the live size shows, and it drops with a smaller one.
    assert.ok(
      shown.some(([tid, live]) => tid === id && live === 122005),
      'the size went out while the turn ran',
    );
    assert.equal(runner.view(t).context_window, 1000000);
    assert.equal(runner.view(t).context_live, null);
    // A size left over from a turn that never sent a result isn't live once no turn runs.
    (runner as any).contextSizes.set(id, 90000);
    assert.equal(runner.view(t).context_live, null);
    (runner as any).contextSizes.delete(id);
    setRelease('ok');
    // A relay (no person of its own) waits for the payer's reset; a person's own message would try now (#477).
    runner.send(id, 'Relay', 'more from a relay');
    assert.equal(runner.isRunning(id), false, 'the relay waits for the reset');
    const before = turnsRun();
    runner.send(id, 'Josh', 'carry on, josh');
    await until("Josh's turn", () => turnsRun() === before + 1 && !runner.isRunning(id));
    t = store.getTicket(id)!;
    assert.equal(t.person_id, josh.id);
    assert.equal(t.state, null);
    assert.equal(runner.view(t).limit_resume_at, null);
    assert.deepEqual(runner.view(t).payer, { id: josh.id, name: 'Josh' });
    const prompt = lines(prompts).at(-1)!;
    assert.ok(prompt.indexOf('carry on, josh') < prompt.indexOf('more from a relay'), "Josh's message leads, so the turn is his");
  } finally {
    runner.personOf = undefined;
  }
});

test("a person's own message tries now, whatever reset time Claude gave: a reset may have come early (#477)", async () => {
  runner.personOf = (author) => (author === 'Cara' ? 1 : null);
  try {
    const id = minion();
    await turn(id, LIMIT);
    assert.equal(store.getTicket(id)!.state, 'limited');
    const before = turnsRun();
    setRelease('ok');
    runner.send(id, 'Cara', 'I reset it');
    await until('the turn to run now', () => turnsRun() === before + 1 && !runner.isRunning(id));
    const t = store.getTicket(id)!;
    assert.equal(t.status, 'idle');
    assert.equal(t.state, null);
    assert.equal(runner.limitWait(id), null);
  } finally {
    runner.personOf = undefined;
  }
});

test('a turn on the same plan getting through resumes every minion waiting on its limit, those that gave up too (#477)', async () => {
  runner.limitFallbackMs = 50;
  const gaveUp = minion();
  await turn(gaveUp, "You've hit your session limit");
  await until('it to give up', () => store.getTicket(gaveUp)!.note?.startsWith('Usage limit: gave up') ?? false);
  runner.limitFallbackMs = 60 * 60 * 1000;
  const [a, b] = [minion(), minion()];
  await turn(a, LIMIT);
  await turn(b, LIMIT);
  assert.ok(runner.limitWait(a)!.at > Date.now() + 60_000, 'waiting for the stated reset');
  const before = turnsRun();
  // The account works again: one turn gets through, and the waits end now rather than at the stated time.
  await turn(minion(), 'ok');
  await until('the waiting minions to resume', () => turnsRun() === before + 4 && [a, b, gaveUp].every((id) => !runner.isRunning(id)));
  for (const id of [a, b, gaveUp]) {
    const t = store.getTicket(id)!;
    assert.equal(t.status, 'idle');
    assert.equal(t.state, null);
    assert.equal(runner.limitWait(id), null);
    assert.ok(events(id, 'note').includes('Resumed after the usage limit reset'));
  }
  pushes.length = 0;
});

test("a turn getting through says nothing of another model's limit: a minion on that model stays given up, or waits out its time (C7)", async () => {
  runner.limitFallbackMs = 50;
  const gaveUp = minion();
  store.updateTicket(gaveUp, { model: 'opus' });
  await turn(gaveUp, "You've hit your Opus limit");
  await until('it to give up', () => store.getTicket(gaveUp)!.note?.startsWith('Usage limit: gave up') ?? false);
  runner.limitFallbackMs = 60 * 60 * 1000;
  const waiting = minion();
  store.updateTicket(waiting, { model: 'opus' });
  await turn(waiting, LIMIT);
  const at = runner.limitWait(waiting)!.at;
  const before = turnsRun();
  pushes.length = 0;
  // A turn on the plan's default model gets through: Opus's cap is its own, and reviving these would only fail them again, with a push each round.
  await turn(minion(), 'ok');
  await holds('no Opus minion ran', () => turnsRun() === before + 1, { ms: 200 });
  assert.equal(turnsRun(), before + 1, 'no Opus minion ran');
  assert.equal(runner.limitWait(gaveUp), null);
  assert.match(store.getTicket(gaveUp)!.note ?? '', /^Usage limit: gave up/);
  assert.equal(runner.limitWait(waiting)?.at, at, 'still waiting for its own reset');
  assert.deepEqual(pushes, []);
  // An Opus turn getting through is the proof they wait for.
  const opus = minion();
  store.updateTicket(opus, { model: 'opus' });
  await turn(opus, 'ok');
  await until('the Opus minions to resume', () => turnsRun() === before + 4 && [waiting, gaveUp].every((id) => !runner.isRunning(id) && !runner.limitWait(id)));
  for (const id of [waiting, gaveUp]) assert.equal(store.getTicket(id)!.state, null);
  pushes.length = 0;
});

test("a Claude turn getting through leaves a minion whose next turn runs on Codex waiting: Codex's limit is its own (#477)", async () => {
  const id = minion();
  await turn(id, LIMIT);
  // Picked Codex since: its resume would run on Codex, whatever Claude's plan does.
  store.updateTicket(id, { model: 'gpt-6-astra' });
  const at = runner.limitWait(id)!.at;
  await turn(minion(), 'ok');
  await holds('it still waits for its own reset', () => runner.limitWait(id)?.at === at, { ms: 100 });
  assert.equal(runner.limitWait(id)?.at, at, 'still waiting for its own reset');
  runner.stop(id);
});

test("a rate-limit event saying the plan works again ends the waits mid-turn, without waiting for the turn's end (#477)", async () => {
  store.setSetting('usage', { session: { utilization: 1, resetsAt: Date.now() + 2 * 60 * 60 * 1000, status: 'rejected' }, weekly: null, updatedAt: Date.now() });
  const id = minion();
  await turn(id, LIMIT);
  assert.ok(runner.limitWait(id)!.at > Date.now() + 60_000);
  const before = turnsRun();
  setRelease('ok');
  // Still limited: nothing moves.
  (runner as any).planUsage.updateUsage({ unifiedWindows: { five_hour: { utilization: 1, status: 'rejected' } } });
  assert.ok(runner.limitWait(id)!.at > Date.now() + 60_000);
  (runner as any).planUsage.updateUsage({ unifiedWindows: { five_hour: { utilization: 0.02, status: 'allowed' } } });
  await until('the resume', () => turnsRun() === before + 1 && !runner.isRunning(id));
  assert.equal(store.getTicket(id)!.state, null);
  store.deleteSetting('usage');
});

test("an event reporting one window keeps the other's last reading, without its status, until it resets; app turns record theirs too (#793)", () => {
  const week = Math.floor(Date.now() / 1000) + 3 * 86400;
  runner.recordUsage({ unifiedWindows: { seven_day: { utilization: 0.99, resetsAt: week, status: 'rejected' } } }, 7, 7, 2);
  runner.recordUsage({ unifiedWindows: { five_hour: { utilization: 0.1, status: 'allowed' } } }, 7, 7, 2);
  const u = store.getSetting<Meter>('usage:user:7:account:2')!;
  assert.deepEqual(u.weekly, { utilization: 0.99, resetsAt: week * 1000, status: null }, 'the account pick still sees the spent week');
  assert.equal(u.session!.utilization, 0.1);
  // Past its reset, a kept window goes.
  store.setSetting('usage:user:7:account:2', { ...u, weekly: { ...u.weekly, resetsAt: Date.now() - 1000 } });
  runner.recordUsage({ unifiedWindows: { five_hour: { utilization: 0.2, status: 'allowed' } } }, 7, 7, 2);
  assert.equal(store.getSetting<Meter>('usage:user:7:account:2')!.weekly, null);
  store.deleteSetting('usage:user:7:account:2');
});

test(`it gives up after ${MAX_LIMIT_RESUMES} resumes in a row`, async () => {
  runner.limitFallbackMs = 50;
  const id = minion();
  const before = turnsRun();
  await turn(id, "You've hit your session limit");
  await until('it to give up', () => store.getTicket(id)!.note?.startsWith('Usage limit: gave up') ?? false);
  assert.equal(turnsRun() - before, 1 + MAX_LIMIT_RESUMES);
  const t = store.getTicket(id)!;
  assert.equal(t.state, 'limited');
  assert.equal(runner.view(t).limit_resume_at, null);
  await holds('no more turns', () => turnsRun() - before === 1 + MAX_LIMIT_RESUMES, { ms: 200 });
  assert.equal(turnsRun() - before, 1 + MAX_LIMIT_RESUMES, 'no more turns');
  assert.deepEqual(pushes, [{ ticket: id, text: `Usage limit: gave up after ${MAX_LIMIT_RESUMES} resumes in a row` }], 'giving up is the one push');
  pushes.length = 0;
  runner.limitFallbackMs = 60 * 60 * 1000;
  // Gone, so the next test's turn getting through doesn't resume it (#477).
  runner.close(id, 'Cara dismissed this minion.');
});

test('the wait and its held messages outlive a restart', async () => {
  const id = minion();
  await turn(id, "You've hit your session limit");
  setRelease('ok');
  runner.send(id, 'Cara', 'held across the restart');
  const before = turnsRun();
  // A new server on the same database, once the reset time has come.
  const list = store.getSetting<LimitResume[]>('limit-resumes')!;
  store.setSetting(
    'limit-resumes',
    list.map((w) => ({ ...w, at: Date.now() })),
  );
  runner = makeRunner();
  runner.recover();
  await until('the resume after the restart', () => turnsRun() === before + 1 && !runner.isRunning(id));
  assert.match(lines(prompts).at(-1)!, /held across the restart/);
  assert.equal(store.getSetting('limit-resumes'), null);
});

test('dismissing ends the wait; a held message can be taken back', async () => {
  const id = minion();
  await turn(id, "You've hit your session limit");
  runner.send(id, 'Cara', 'never mind');
  const held = store
    .listEvents(id)
    .filter((e) => e.kind === 'user_message')
    .at(-1)!.id;
  assert.equal(runner.unqueue(id, held, 'Cara'), true);
  assert.deepEqual(runner.queue.msgs(id), [], 'gone from the saved queue');
  runner.close(id, 'Cara dismissed this minion.');
  assert.equal(runner.limitWait(id), null);
  assert.equal(store.getTicket(id)!.status, 'closed');
});

test('a turn whose claude never starts says why', async () => {
  const r = new Runner(
    store,
    () => {},
    () => ({}),
    join(root, 'no-such-claude'),
  );
  r.onTurnError = (ticket, text) => pushes.push({ ticket, text });
  const id = minion();
  r.send(id, 'Cara', 'go');
  await until('the turn to end', () => !r.isRunning(id));
  assert.match(store.getTicket(id)!.note!, /^Could not start claude: /);
  assert.match(pushes.at(-1)!.text, /^Could not start claude: /);
  pushes.length = 0;
});

// Several Claude accounts (#779): fakes for ClaudeLink's side. Account 2's turns end as FAKE_RESULT says.
function accountsFor(person: number, second: string) {
  const s = { inUse: 1, limited: new Map<number, number>(), cleared: [] as number[] };
  const labels = [
    { n: 1, label: 'one@x' },
    { n: 2, label: 'two@x' },
  ];
  runner.personOf = (author) => (author === 'Pat' ? person : null);
  runner.placeFor = () => (s.inUse === 1 ? { host: true } : { host: true, account: 2, configDir: join(root, 'acct-2'), env: { CLAUDE_CONFIG_DIR: join(root, 'acct-2'), FAKE_RESULT: second } });
  runner.claudeAccounts = () => ({ inUse: s.inUse, accounts: labels });
  runner.onLimit = (_p, n, until) => {
    s.limited.set(n, until);
    const next = labels.find((a) => !s.limited.has(a.n)) ?? null;
    if (next) s.inUse = next.n;
    return { next, resetAt: Math.min(...s.limited.values()), limits: labels.filter((a) => s.limited.has(a.n)).map((a) => ({ ...a, until: s.limited.get(a.n)! })) };
  };
  runner.onCleared = (_p, n) => void s.cleared.push(n);
  return s;
}
const noAccounts = () => {
  runner.personOf = runner.placeFor = runner.claudeAccounts = runner.onLimit = runner.onCleared = undefined;
};

test("a turn that hits its account's limit carries on at once with the next ready account, not as a limit resume (#779)", async () => {
  const pat = store.createUser({ name: 'Pat', login: 'pat779' });
  // A member, as anyone writing to a minion is: a resume runs for its turn's person only while they're in the scheme (#1270).
  store.addMember(project.id, pat.id);
  const s = accountsFor(pat.id, 'ok');
  try {
    const id = minion();
    const before = turnsRun();
    setRelease(LIMIT);
    runner.send(id, 'Pat', 'go');
    await until('the turn on account 2', () => turnsRun() === before + 2 && !runner.isRunning(id));
    const t = store.getTicket(id)!;
    assert.equal(t.status, 'idle');
    assert.equal(t.state, null, 'never limited: it carried on');
    assert.equal(s.inUse, 2);
    assert.ok(s.limited.get(1)! > Date.now(), 'account 1 marked until its reset');
    assert.match(events(id, 'note').join('\n'), /hit your 5-hour limit[^\n]*\nCarrying on with two@x \(account 2\): this turn picks up where it stopped\./);
    assert.match(lines(prompts).at(-1)!, /usage limit/i, 'the resume tells Claude why it stopped');
    assert.deepEqual(s.cleared, [2], 'the turn that got through clears its own account');
    assert.deepEqual(events(id, 'error'), []);
    assert.equal(pushes.length, 0);
  } finally {
    noAccounts();
  }
});

test("a turn that carries on on the next account keeps its asker's machines and still answers the relay that started it", async () => {
  const pat = store.findUser('name', 'Pat')!;
  accountsFor(pat.id, 'ok');
  runner.personOf = (author, from) => (author === 'Pat' || from ? pat.id : null);
  const seen: number[][] = [];
  runner.machines = (_p, askers) => (seen.push([...askers]), []);
  try {
    const id = minion();
    const relay = minion();
    const before = turnsRun();
    setRelease(LIMIT);
    runner.send(id, 'Fixer', 'go', [], { from: relay });
    await until('the turn on account 2', () => turnsRun() === before + 2 && !runner.isRunning(id));
    assert.deepEqual(seen, [[pat.id], [pat.id]]);
    assert.equal(runner.relayedBy(id), relay);
  } finally {
    noAccounts();
    runner.machines = () => [];
  }
});

test('a restart after a switch to the next account, before its resume starts, still resumes it there (A1)', async () => {
  const pat = store.findUser('name', 'Pat')!;
  const s = accountsFor(pat.id, 'ok');
  try {
    const id = minion();
    const before = turnsRun();
    // The old server's save after the limited turn never finishes: the account switch's resume waits behind it when the server dies.
    runner.saveSession = () => new Promise(() => {});
    setRelease(LIMIT);
    runner.send(id, 'Pat', 'go');
    await until('the switch to account 2', () => events(id, 'note').some((n) => n.includes('Carrying on with two@x')) && !runner.isRunning(id));
    assert.equal(turnsRun(), before + 1);
    // Nothing was queued behind the turn, so no waiting messages restart it.
    const old = runner;
    runner = makeRunner();
    for (const k of ['personOf', 'placeFor', 'claudeAccounts', 'onLimit', 'onCleared'] as const) (runner as any)[k] = old[k];
    runner.recover();
    await until('the resume on account 2 after the restart', () => turnsRun() === before + 2 && !runner.isRunning(id));
    assert.equal(s.inUse, 2);
    assert.match(lines(prompts).at(-1)!, /another of your person's Claude accounts/, 'it resumes as the account switch, not as a plain restart');
    assert.equal(store.getTicket(id)!.status, 'idle');
    assert.equal(store.getSetting<{ owed?: unknown }>(`minion-queue:${id}`)?.owed ?? null, null, 'the debt is paid once the resume starts');
  } finally {
    noAccounts();
  }
});

test('a Stop while the limited turn is still being saved calls off its move to the next account', async () => {
  const pat = store.findUser('name', 'Pat')!;
  accountsFor(pat.id, 'ok');
  const save = Promise.withResolvers<void>();
  const saveSession = runner.saveSession;
  runner.saveSession = async () => save.promise;
  try {
    const id = minion();
    const before = turnsRun();
    setRelease(LIMIT);
    runner.send(id, 'Pat', 'go');
    await until('the switch to account 2', () => events(id, 'note').some((n) => n.includes('Carrying on with two@x')) && !runner.isRunning(id));
    assert.equal(runner.stop(id), true);
    save.resolve();
    await until('the lane to be free', () => !runner.busy(id));
    assert.equal(turnsRun(), before + 1, 'no turn on account 2');
    assert.equal(store.getTicket(id)!.status, 'idle', 'as a stop during its turn');
  } finally {
    save.resolve();
    runner.saveSession = saveSession;
    noAccounts();
  }
});

test('accounts that keep hitting the limit stop switching after RETRIES.switch.cap in a row and wait out the limit (#1379)', async () => {
  const pat = store.findUser('name', 'Pat')!;
  const s = accountsFor(pat.id, LIMIT);
  // Each limit finds the other account ready again: unbounded, this ping-pongs forever.
  runner.onLimit = (_p, n, until) => {
    s.limited.set(n, until);
    const next = n === 1 ? { n: 2, label: 'two@x' } : { n: 1, label: 'one@x' };
    s.inUse = next.n;
    return { next, resetAt: until };
  };
  try {
    const id = minion();
    const before = turnsRun();
    setRelease(LIMIT);
    runner.send(id, 'Pat', 'go');
    await until('the switches to stop', () => store.getTicket(id)!.state === 'limited' && !runner.isRunning(id));
    assert.equal(turnsRun(), before + 1 + RETRIES.switch.cap, 'the first turn and one per switch');
    assert.equal(events(id, 'note').filter((n) => n.includes('Carrying on with')).length, RETRIES.switch.cap);
    assert.match(events(id, 'note').join('\n'), new RegExp(`already switched Claude accounts ${RETRIES.switch.cap} times in a row, so it stops switching`));
    assert.ok(runner.view(store.getTicket(id)!).limit_resume_at, 'it waits for the reset, as with no account ready');
    assert.deepEqual(events(id, 'error'), []);
    runner.stop(id);
  } finally {
    noAccounts();
  }
});

// The runner wired to a real ClaudeLink, as server.ts wires it (#2791): a server login's person, whose accounts past 1 and API key run on the host.
let linkedN = 0;
function linkedRunner(accounts: { n: number; expired?: number }[], results: Record<number, string>, inUse = accounts[0].n) {
  const who = store.createUser({ name: `Lin ${++linkedN}`, login: `lin2791-${linkedN}`, server_login: true });
  store.addMember(project.id, who.id);
  store.setSetting(`claude_accounts:${who.id}`, { accounts: accounts.map((a) => ({ linkedAt: 1, ...a })), inUse });
  const link = new ClaudeLink(store, new Credentials(store, 'x'.repeat(40)), join(root, 'data'), fake, new Containers(async () => ({ code: 0, stdout: '', stderr: '' })), `citadel-claude-ul${linkedN}-`);
  const ran: number[] = [];
  runner.personOf = (author) => (author === who.name ? who.id : null);
  runner.placeFor = (uid, warm) => {
    const p = link.place(uid!, warm, false, undefined, true);
    if (!p?.host) return { refused: 'no account' };
    const n = p.account ?? 1;
    ran.push(n);
    return { ...p, env: { ...p.env, FAKE_RESULT: results[n] } };
  };
  runner.claudeAccounts = (uid) => link.accountList(uid);
  runner.onLimit = (uid, n, until) => link.limitedView(uid, n, until);
  runner.onAuthFailure = (uid, n, met) => link.expire(uid, n, { since: met.since });
  runner.onCleared = (uid, n) => link.cleared(uid, n);
  const week = (n: number, utilization: number) => store.setSetting(accountUsageKey(null, n), { weekly: { utilization, resetsAt: Date.now() + 86_400_000 }, session: null } satisfies Meter);
  const done = () => {
    noAccounts();
    runner.onAuthFailure = undefined;
    link.removeApiKey(who.id);
    for (const n of [1, 2, API_ACCOUNT]) store.deleteSetting(accountUsageKey(null, n));
    pushes.length = 0;
  };
  return { who, link, ran, week, done };
}
const API_KEY = `sk-ant-api03-${'k'.repeat(40)}`;
const AUTH = 'API Error: 401 authentication_error: OAuth token has expired';
const go = async (id: number, who: string) => {
  runner.send(id, who, 'go');
  await until('the turn to end', () => events(id, 'user_message').length > 0 && !runner.isRunning(id) && store.getTicket(id)!.status !== 'running');
};

test("a turn that ends well on the API key leaves the plan's waiters waiting for their own reset (#2791)", async () => {
  const waiting = minion();
  await turn(waiting, LIMIT);
  const at = runner.limitWait(waiting)!.at;
  const c = linkedRunner([{ n: 1 }], { [API_ACCOUNT]: 'ok' });
  try {
    c.link.setApiKey(c.who.id, API_KEY, 50);
    c.week(1, 0.99);
    // The key's own mark from an earlier limit goes: only the plan's waiters are left alone.
    const cleared: number[] = [];
    runner.onCleared = (_p, n) => void cleared.push(n);
    const before = turnsRun();
    const id = minion();
    await go(id, c.who.name);
    assert.deepEqual(c.ran.at(-1), API_ACCOUNT);
    assert.equal(store.getTicket(id)!.status, 'idle');
    assert.deepEqual(cleared, [API_ACCOUNT]);
    await holds('the waiter stays put', () => turnsRun() === before + 1 && runner.limitWait(waiting)?.at === at, { ms: 200 });
    assert.equal(runner.limitWait(waiting)?.at, at, 'still waiting for its own reset');
  } finally {
    c.done();
    runner.stop(waiting);
  }
});

test('a model changed mid-turn: the turn that ends well frees the minions waiting on the model it ran on, not on the new pick (#2791)', async () => {
  const on = async (model: string | null) => {
    const id = minion();
    store.updateTicket(id, { model });
    await turn(id, LIMIT);
    return id;
  };
  const [opus, sonnet] = [await on('opus'), await on('sonnet')];
  const at = runner.limitWait(sonnet)!.at;
  const before = turnsRun();
  setRelease(null);
  const id = minion();
  store.updateTicket(id, { model: 'opus' });
  runner.send(id, 'Cara', 'go');
  await until('the turn to be running', () => store.getTicket(id)!.status === 'running');
  store.updateTicket(id, { model: 'sonnet' });
  setRelease('ok');
  await until('the Opus minion to resume', () => turnsRun() === before + 2 && !runner.isRunning(id) && !runner.isRunning(opus));
  assert.equal(runner.limitWait(opus), null);
  assert.equal(store.getTicket(opus)!.state, null);
  assert.equal(runner.limitWait(sonnet)?.at, at, 'no Sonnet turn got through');
  runner.stop(sonnet);
});

// The server's own login (account 1) stopped working on 2026-12-28 and turns were tried on it again and again (#3020).
const CANNOT_RENEW = 'Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again.';

test("the server's own login expiring mid-turn moves the turn onto another of the person's accounts (#3020)", async () => {
  const c = linkedRunner([{ n: 1 }, { n: 2 }], { 1: CANNOT_RENEW, 2: 'ok' }, 1);
  try {
    c.week(1, 0.1);
    c.week(2, 0.1);
    const id = minion();
    const before = turnsRun();
    runner.send(id, c.who.name, 'go');
    await until('the turn on account 2', () => turnsRun() === before + 2 && !runner.isRunning(id));
    assert.equal(c.ran.at(-1), 2, 'one try on account 1, then account 2');
    assert.equal(store.getTicket(id)!.status, 'idle');
    assert.match(events(id, 'note').join('\n'), /Claude sign-in expired: sign in again by running `[^`]*claude auth login` in a terminal on [^\n]+\.\nCarrying on with account 2/);
    const tried = c.ran.length;
    runner.send(id, c.who.name, 'again');
    await until('the next turn', () => turnsRun() === before + 3 && !runner.isRunning(id));
    assert.ok(!c.ran.slice(tried).includes(1), 'the next turn skips the expired account');
  } finally {
    c.done();
  }
});

test("the server's own login expiring with no other account says how to sign in and isn't tried again (#3020)", async () => {
  const c = linkedRunner([{ n: 1 }], { 1: CANNOT_RENEW });
  try {
    const id = minion();
    const before = turnsRun();
    await go(id, c.who.name);
    await holds('no second try', () => turnsRun() === before + 1, { ms: 200 });
    const notes = events(id, 'note').filter((n) => /sign-in expired/.test(n));
    assert.equal(notes.length, 1);
    assert.match(notes[0], /To carry on, sign in again by running `[^`]*claude auth login` in a terminal on .+, then send a message\./);
    assert.equal(store.getTicket(id)!.status, 'error');
  } finally {
    c.done();
  }
});

test('a turn whose sign-in dies before claude says a word moves accounts with its message (#3159)', async () => {
  const c = linkedRunner([{ n: 1 }, { n: 2 }], { 1: 'ok', 2: `stderr:${AUTH}` }, 2);
  try {
    const id = minion();
    const before = turnsRun();
    runner.send(id, c.who.name, 'the unheard message');
    await until('the turn on account 1', () => turnsRun() === before + 2 && !runner.isRunning(id) && !runner.busy(id));
    assert.ok(c.ran.includes(2), 'it began on account 2');
    assert.equal(c.ran.at(-1), 1);
    assert.match(lines(prompts).at(-1)!, /the unheard message/);
    assert.equal(store.getTicket(id)!.status, 'idle');
  } finally {
    c.done();
  }
});

test("a sign-in that dies mid-turn doesn't move the turn onto an account past its person's own ceiling (#2791)", async () => {
  const c = linkedRunner([{ n: 1 }, { n: 2 }], { 1: 'ok', 2: AUTH }, 2);
  try {
    c.week(1, 0.85);
    c.week(2, 0.1);
    setAiUse(store, c.who.id, { ai: 'claude', week: 80 });
    const id = minion();
    const before = turnsRun();
    await go(id, c.who.name);
    await holds('no turn on account 1', () => turnsRun() === before + 1, { ms: 200 });
    assert.equal(turnsRun(), before + 1);
    const notes = events(id, 'note').join('\n');
    assert.doesNotMatch(notes, /Carrying on with/);
    assert.match(notes, /Claude sign-in expired/);
    assert.match(notes, /past the usage ceiling they set/);
    assert.equal(store.getTicket(id)!.status, 'error');
  } finally {
    c.done();
  }
});

test("an API key that dies mid-turn doesn't move the turn onto a plan past its person's own ceiling (#2791)", async () => {
  const c = linkedRunner([{ n: 1 }], { 1: 'ok', [API_ACCOUNT]: 'Credit balance is too low' });
  try {
    c.link.setApiKey(c.who.id, API_KEY, 50);
    c.week(1, 0.85);
    setAiUse(store, c.who.id, { ai: 'claude', week: 80 });
    const id = minion();
    const before = turnsRun();
    await go(id, c.who.name);
    await holds('no turn on the plan', () => turnsRun() === before + 1, { ms: 200 });
    assert.equal(turnsRun(), before + 1);
    assert.match(events(id, 'note').join('\n'), /API key stopped working[^\n]*past the usage ceiling they set/);
  } finally {
    c.done();
  }
});

test('a plan sign-in that dies mid-turn carries on on the API key when no other plan has room (#2791)', async () => {
  const c = linkedRunner([{ n: 1 }, { n: 2 }], { 1: LIMIT, 2: AUTH, [API_ACCOUNT]: 'ok' }, 2);
  try {
    c.link.setApiKey(c.who.id, API_KEY, 50);
    c.week(1, 0.99);
    c.week(2, 0.1);
    const id = minion();
    const before = turnsRun();
    runner.send(id, c.who.name, 'go');
    await until('the turn on the key', () => turnsRun() === before + 2 && !runner.isRunning(id));
    assert.equal(c.ran.at(-1), API_ACCOUNT);
    assert.equal(store.getTicket(id)!.status, 'idle');
    assert.match(events(id, 'note').join('\n'), /sign-in expired: link it again[^\n]*\nCarrying on with your API key …kkkk/);
  } finally {
    c.done();
  }
});

test('a plan sign-in that dies mid-turn still moves to an account waiting out a limit, and waits there (#2791)', async () => {
  const c = linkedRunner([{ n: 1 }, { n: 2 }], { 1: LIMIT, 2: AUTH }, 2);
  try {
    c.link.limited(c.who.id, 1, Date.now() + 3600_000);
    const id = minion();
    runner.send(id, c.who.name, 'go');
    await until('the wait', () => store.getTicket(id)!.state === 'limited' && !runner.isRunning(id));
    assert.match(events(id, 'note').join('\n'), /Carrying on with [^\n]*\(account 1\)/);
    runner.stop(id);
  } finally {
    c.done();
  }
});

test('a restart while a limit resume restores the session keeps the resume and its held messages (A2)', async () => {
  const id = minion();
  await turn(id, "You've hit your session limit");
  setRelease('ok');
  runner.send(id, 'Cara', 'held through the restore');
  // A stored session file this login's folder lacks: the resume restores it off the event loop before its turn starts.
  store.putClaudeState({ path: `projects/a2/${id}.jsonl`, project_id: project.id, ticket_id: id, size: 2, mtime: Date.now(), data: gzipSync('{}') });
  const list = store.getSetting<LimitResume[]>('limit-resumes')!;
  store.setSetting(
    'limit-resumes',
    list.map((w) => ({ ...w, at: Date.now() })),
  );
  const before = turnsRun();
  const old = runner;
  (old as any).limitResumeNext();
  // The old server dies mid-restore: nothing it would do after that happens.
  old.detachAll();
  clearTimeout((old as any).limitTimer);
  // takeQueue too: it writes the queue (#1378), which a dead server never gets to.
  for (const k of ['startTurn', 'next', 'cancelLimitWait']) (old as any)[k] = () => false;
  (old as any).takeQueue = () => [];
  runner = makeRunner();
  runner.recover();
  await until('the resume after the restart', () => turnsRun() === before + 1 && !runner.isRunning(id));
  assert.match(lines(prompts).at(-1)!, /held through the restore/);
  assert.match(lines(prompts).at(-1)!, /usage limit, which has now reset/);
  assert.equal(runner.limitWait(id), null, 'the wait ends with the turn that took it');
});

test('a limit resume that starts no turn still ends its wait, though it is kept until a turn takes it (A2)', async () => {
  const id = minion();
  await turn(id, "You've hit your session limit");
  const list = store.getSetting<LimitResume[]>('limit-resumes')!;
  store.setSetting(
    'limit-resumes',
    list.map((w) => ({ ...w, at: Date.now() })),
  );
  const before = turnsRun();
  // Its person's Claude can't run a turn now: the resume says so and starts nothing.
  runner.placeFor = () => ({ refused: 'Link Claude again.' });
  (runner as any).armLimitTimer();
  try {
    await until('the refused resume to end its wait', () => runner.limitWait(id) === null && events(id, 'note').includes('Link Claude again.'));
  } finally {
    runner.placeFor = undefined;
  }
  await holds('the refused resume starts nothing', () => turnsRun() === before, { ms: 100 });
  assert.equal(turnsRun(), before);
  assert.equal(runner.limitWait(id), null);
});

test("a minion's turn names its session to the account pick once it has one, and says where it ran (#793)", async () => {
  const pat = store.findUser('name', 'Pat')!;
  accountsFor(pat.id, 'ok');
  const asked: (string | undefined)[] = [];
  const ran: [number, string, number][] = [];
  const place = runner.placeFor!;
  runner.placeFor = (person, warm) => (asked.push(warm), place(person, warm));
  runner.onRan = (person, key, n) => void ran.push([person, key, n]);
  try {
    const id = minion();
    setRelease('ok');
    for (const text of ['go', 'again']) {
      const before = turnsRun();
      runner.send(id, 'Pat', text);
      await until('the turn', () => turnsRun() === before + 1 && !runner.isRunning(id));
      // The fake claude reports no session: the second turn resumes this one.
      store.updateTicket(id, { session_id: 'sess-793' });
    }
    assert.equal(asked[0], undefined, 'no session yet: it goes where new work goes');
    assert.equal(asked.at(-1), `ticket:${id}`);
    assert.deepEqual(ran.at(-1), [pat.id, `ticket:${id}`, 1]);
  } finally {
    noAccounts();
    runner.onRan = undefined;
  }
});

test('when every account is limited, the turn waits for the first of them to reset (#779)', async () => {
  const pat = store.findUser('name', 'Pat')!;
  runner.limitFallbackMs = 60 * 60 * 1000;
  const s = accountsFor(pat.id, LIMIT);
  try {
    const id = minion();
    const before = turnsRun();
    setRelease(LIMIT);
    runner.send(id, 'Pat', 'go');
    await until('both accounts to hit their limits', () => turnsRun() === before + 2 && !runner.isRunning(id) && store.getTicket(id)!.state === 'limited');
    assert.equal(s.limited.size, 2);
    assert.equal(runner.view(store.getTicket(id)!).limit_resume_at, Math.min(...s.limited.values()));
    assert.match(events(id, 'note').at(-1)!, /This account \(\w+@x\) is out until [^\n]*\. \w+@x is out until [^\n]*\. This minion carries on at/);
    assert.equal(runner.stop(id), true);
  } finally {
    noAccounts();
  }
});

const WEEKLY = `You've hit your weekly limit · resets ${new Date(Date.now() + 5 * 86_400_000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/Los_Angeles' })}, 12am (America/Los_Angeles)`;

test('weekly on one account and 5-hour on another: the note says which account is out until when, and why it waits (#819)', async () => {
  const pat = store.findUser('name', 'Pat')!;
  runner.limitFallbackMs = 60 * 60 * 1000;
  const week = Date.now() + 5 * 86_400_000;
  // Account 2's own usage state, as Claude's rate-limit events leave it: the week is spent.
  store.setSetting(accountUsageKey((runner as any).payerOf(pat.id), 2), { session: null, weekly: { utilization: 1, resetsAt: week, status: 'rejected' }, updatedAt: Date.now() });
  const s = accountsFor(pat.id, WEEKLY);
  try {
    const id = minion();
    const before = turnsRun();
    setRelease(LIMIT); // account 1: 5-hour; account 2 then hits its weekly limit
    runner.send(id, 'Pat', 'go');
    await until('both accounts to hit their limits', () => turnsRun() === before + 2 && !runner.isRunning(id) && store.getTicket(id)!.state === 'limited');
    const note = events(id, 'note').at(-1)!;
    assert.match(note, /This account \(two@x\) is out until [^\n]*\(weekly\)\./);
    // The 5-hour reset is two hours off, so from 10pm Pacific it falls tomorrow and the clock carries a weekday ("Tue 12:00am").
    assert.match(note, /one@x is out until (?:[A-Z][a-z]{2} )?\d{1,2}:\d{2}[ap]m\./);
    assert.match(note, /carries on at (?:[A-Z][a-z]{2} )?\d{1,2}:\d{2}[ap]m, when one@x's limit resets/);
    assert.doesNotMatch(note, /Every linked Claude account is limited now\. It resumes/);
    const v = runner.view(store.getTicket(id)!);
    assert.equal(v.limit_resume_at! < week, true, 'waits for the 5-hour account, not the week');
    assert.deepEqual(
      v.limit_accounts!.map((a) => [a.label, !!a.here]),
      [
        ['one@x', false],
        ['two@x', true],
      ],
    );
    assert.equal(v.limit_accounts!.find((a) => a.here)!.kind, 'weekly');
    assert.equal(runner.stop(id), true);
  } finally {
    noAccounts();
  }
});

test('the limit note says the time in Pacific, whatever zone Claude named', async () => {
  const resetsAt = Date.now() + 2 * 60 * 60 * 1000;
  store.setSetting('usage', { session: { utilization: 1, resetsAt, status: 'rejected' }, weekly: null, updatedAt: Date.now() });
  const id = minion();
  const t = await turn(id, "You've hit your 5-hour limit · resets 9:00am (Asia/Tokyo)");
  const LA = 'America/Los_Angeles';
  assert.equal(t.note, `Usage limit, resumes ${clockTime(resetsAt, LA)}`);
  assert.ok(
    events(id, 'note')
      .at(-1)!
      .includes(`resumes by itself at ${clockTime(resetsAt, LA)}`),
  );
  runner.stop(id);
  store.deleteSetting('usage');
});

test('the resume gap: 30 s for unproven waits, 5 s for ones a turn getting through released, and neither holds back the other', () => {
  const now = 1_000_000;
  const gaps = { gap: 30_000, provenGap: 5_000 };
  const unproven = [{ ticket: 1, at: now, tries: 1 }];
  const proven = [{ ticket: 2, at: now, tries: 1, proven: true as const }];
  assert.equal(nextLimitResume(unproven, now - 1_000, gaps.gap, gaps.provenGap)!.due, now + 29_000);
  assert.equal(nextLimitResume(proven, now - 1_000, gaps.gap, gaps.provenGap)!.due, now + 4_000);
  // Both due together: the proven one goes at its own 5 s, not behind the other's 30 s.
  const both = nextLimitResume([...unproven, ...proven], now - 1_000, gaps.gap, gaps.provenGap)!;
  assert.deepEqual([both.wait.ticket, both.due], [2, now + 4_000]);
  assert.equal(nextLimitResume([], 0, 30_000, 5_000), null);
});

test('"resets 3am" is right on the night the clocks change (ME5)', () => {
  const zone = '(America/Los_Angeles)';
  // 12:00 AM PST on the night clocks spring forward: 3am is already PDT, 10:00Z.
  assert.equal(parseResetTime(`resets 3am ${zone}`, Date.parse('2026-03-08T08:00:00Z')), Date.parse('2026-03-08T10:00:00Z'));
  // 6pm PDT on the evening before they fall back: 3am next day is PST, 11:00Z.
  assert.equal(parseResetTime(`resets 3am ${zone}`, Date.parse('2026-10-31T23:00:00Z')), Date.parse('2026-11-01T11:00:00Z'));
});

// #2597, Cara 2026-12-01: "API key, as today": past the person's own ceiling on every Claude account, with no key, turns wait.
test("past the person's own Claude ceiling everywhere, the turn waits with its message kept, then starts with it alone (#2597)", async () => {
  runner.personOf = (author) => (author === 'Cara' ? 1 : null);
  let asked = 0;
  runner.planUsage.claudeCeiling = () => (asked++ ? null : Date.now() + 300);
  try {
    const id = minion();
    const before = turnsRun();
    setRelease('ok');
    runner.send(id, 'Cara', 'do the thing');
    await until('the send to be held at its ceiling', () => runner.limitWait(id)?.ceiling === true);
    assert.equal(runner.isRunning(id), false, 'held, not started past the ceiling');
    assert.ok(events(id, 'note').some((n) => /Claude accounts is past the usage ceiling they set .*so this waits until/.test(n)));
    assert.equal(runner.view(store.getTicket(id)!).queued, 1);
    await until('the held turn to run', () => turnsRun() === before + 1 && !runner.isRunning(id));
    const prompt = lines(prompts).at(-1)!;
    assert.match(prompt, /do the thing/);
    assert.doesNotMatch(prompt, /usage limit, which has now reset/, 'it never started: nothing to carry on');
    assert.ok(events(id, 'note').includes('Started: under the ceiling again'));
    assert.equal(runner.limitWait(id), null);
  } finally {
    runner.personOf = undefined;
    runner.planUsage.claudeCeiling = undefined;
  }
});

test("past a person's own Codex or Gemini ceiling, their work stays off that AI; the same usage under another's numbers doesn't (#2597)", () => {
  const [a, b] = [store.createUser({ name: 'Ceil A', login: 'ceil-a' }).id, store.createUser({ name: 'Ceil B', login: 'ceil-b' }).id];
  const resets = Math.floor(Date.now() / 1000) + 3600;
  for (const p of [a, b]) {
    store.setSetting(codexUsageKey(p), { primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: resets }, secondary: { usedPercent: 75, windowDurationMins: 10080, resetsAt: resets }, updatedAt: Date.now() });
    store.setSetting(geminiUsageKey(p), { quotas: [{ name: 'Gemini Pro', usedPercent: 60, resets: null }], tokens: null, updatedAt: Date.now() });
  }
  setAiUse(store, a, { ai: 'codex', week: 70 });
  setAiUse(store, a, { ai: 'gemini', quota: 50 });
  setAiUse(store, b, { ai: 'codex', session: 30 });
  assert.match(runner.planUsage.altPast('codex', a) ?? '', /Codex weekly usage is 75%, past the 70% ceiling you set/);
  assert.match(runner.planUsage.altPast('gemini', a) ?? '', /your Gemini Pro quota is 60%, past the 50% ceiling/);
  assert.equal(runner.planUsage.altPast('codex', b), null, "B's 5-hour window is at 20%, under B's 30%");
  assert.equal(runner.planUsage.altPast('gemini', b), null, "no Gemini ceiling: today's numbers");
  // The turn-start check (turnAlt's why) reads it: past it, a turn set to Codex runs on Claude.
  assert.ok(runner.planUsage.altStartWhy('codex', a));
});

test("a turn getting through on the same plan leaves a minion held at its person's own ceiling waiting: that's its own reset (#2597)", async () => {
  runner.personOf = (author) => (author === 'Cara' ? 1 : null);
  let asked = 0;
  runner.planUsage.claudeCeiling = () => (asked++ ? null : Date.now() + 3600_000);
  const held = minion();
  try {
    runner.send(held, 'Cara', 'wait for room');
    await until('the send to be held at its ceiling', () => runner.limitWait(held)?.ceiling === true);
    const notes = events(held, 'note').length;
    await turn(minion(), 'ok');
    await until('the other turn to be done with', () => asked === 2 && !runner.isRunning(held));
    assert.ok(runner.limitWait(held)!.at > Date.now() + 30 * 60_000, 'still waiting for its own reset, not woken now');
    assert.equal(events(held, 'note').length, notes, 'no second ceiling note');
  } finally {
    runner.stop(held);
    runner.personOf = undefined;
    runner.planUsage.claudeCeiling = undefined;
  }
});

test("a turn held at its sender's own ceiling starts as theirs when it resumes, never on whoever ran the minion last (#2597)", async () => {
  const [cara, josh] = [store.findUser('name', 'Cara')!, store.findUser('name', 'Josh')!];
  runner.personOf = (author) => store.findUser('name', author)?.id ?? null;
  const seen: number[] = [];
  try {
    const id = minion();
    await turn(id, 'ok');
    assert.equal(store.getTicket(id)!.person_id, cara.id);
    runner.planUsage.claudeCeiling = (p) => (seen.push(p) === 1 ? Date.now() + 60_000 : null);
    const before = turnsRun();
    runner.send(id, 'Josh', 'josh here');
    // The send starts once the minion's lane is free, which on a loaded runner is a moment after send() returns.
    await until('the send to be held at its ceiling', () => runner.limitWait(id)?.ceiling === true);
    const held = runner.limitWait(id);
    // Due now, not after a window a slow runner could outrun: the hold is checked above, the resume below.
    runner['resumes'].saveLimits([{ ...held!, at: Date.now() }]);
    await until("Josh's held turn to run", () => turnsRun() === before + 1 && !runner.isRunning(id));
    assert.deepEqual(seen, [josh.id, josh.id], "the resume checks Josh's ceiling, as the send did");
    assert.equal(store.getTicket(id)!.person_id, josh.id);
  } finally {
    runner.personOf = undefined;
    runner.planUsage.claudeCeiling = undefined;
  }
});

const SEAL = { state: 'parked' as const, note: 'starts when #1 has shipped' };

/** A minion sealed on start_after, whose answer to a message ended on the usage limit. */
async function sealedAndLimited() {
  const id = minion();
  store.updateTicket(id, SEAL);
  runner.heldFor = (i) => (i === id ? "#1 Leader's work has shipped" : null);
  runner.personOf = (author) => (author === 'Cara' ? 1 : null); // her message tries before the reset
  const t = await turn(id, "You've hit your session limit", 'what is this?');
  assert.equal(t.state, 'limited', 'the wait shows while it lasts');
  return id;
}
const row = (id: number) => (({ state, note }) => ({ state, note }))(store.getTicket(id)!);

for (const restart of [false, true])
  test(`a sealed minion whose answer hits the limit reads as sealed again once its resume succeeds${restart ? ', across a restart' : ''}`, async () => {
    const heldFor = runner.heldFor;
    try {
      const id = await sealedAndLimited();
      setRelease('ok');
      if (restart) {
        const held = runner.heldFor;
        store.setSetting(
          'limit-resumes',
          store.getSetting<LimitResume[]>('limit-resumes')!.map((w) => ({ ...w, at: Date.now() })),
        );
        runner = makeRunner();
        runner.heldFor = held;
        runner.recover();
      } else runner.send(id, 'Cara', 'again');
      await until('the resume', () => !runner.limitWait(id) && !runner.isRunning(id));
      assert.deepEqual(row(id), SEAL);
      // Told once: a later unsealed turn finds nothing to put back.
      runner.heldFor = heldFor;
      store.updateTicket(id, { state: null, note: null });
      const before = turnsRun();
      await turn(id, 'ok');
      await until('its turn', () => turnsRun() > before && !runner.isRunning(id));
      assert.deepEqual(row(id), { state: null, note: null });
    } finally {
      runner.heldFor = heldFor;
      runner.personOf = undefined;
    }
  });

test('stopping a sealed minion that waits out the limit leaves it sealed', async () => {
  const heldFor = runner.heldFor;
  try {
    const id = await sealedAndLimited();
    assert.equal(runner.stop(id), true);
    assert.equal(runner.limitWait(id), null);
    assert.deepEqual(row(id), SEAL);
  } finally {
    runner.heldFor = heldFor;
    runner.personOf = undefined;
  }
});

test("a note written on a seal after a failed turn is the one kept, not the seal's old one", async () => {
  const heldFor = runner.heldFor;
  try {
    const id = minion();
    store.updateTicket(id, SEAL);
    runner.heldFor = (i) => (i === id ? 'its leader' : null);
    const ran = async (result: string) => {
      const before = turnsRun();
      await turn(id, result);
      await until('its turn', () => turnsRun() > before && !runner.isRunning(id));
    };
    await ran('Something broke');
    assert.equal(row(id).state, 'parked');
    assert.notEqual(row(id).note, SEAL.note, "the failure's note shows");
    await ran('ok');
    assert.deepEqual(row(id), SEAL, "the failure's own note is not kept");
    await ran('Something broke');
    store.updateTicket(id, { note: 'a new note' });
    await ran('ok');
    assert.deepEqual(row(id), { state: 'parked', note: 'a new note' });
  } finally {
    runner.heldFor = heldFor;
    pushes.length = 0;
  }
});

test('a seal outlasts any failed turn, and a minion let go while it waited is not sealed again', async () => {
  const heldFor = runner.heldFor;
  try {
    const id = minion();
    // Its own turn's end: right after another, `turn` can see the pause before the next one starts.
    const ran = async (id: number, result: string) => {
      const before = turnsRun();
      await turn(id, result);
      await until('its turn', () => turnsRun() > before && !runner.isRunning(id));
    };
    store.updateTicket(id, SEAL);
    runner.heldFor = (i) => (i === id ? 'its leader' : null);
    runner.personOf = (author) => (author === 'Cara' ? 1 : null);
    await ran(id, IDENTITY);
    assert.equal(store.getTicket(id)!.state, 'blocked');
    await ran(id, LIMIT);
    await ran(id, 'ok');
    assert.deepEqual(row(id), SEAL, 'after two failures in a row');
    await ran(id, LIMIT);
    runner.heldFor = heldFor; // its leader shipped
    await ran(id, 'ok');
    assert.equal(store.getTicket(id)!.state, null);
  } finally {
    runner.heldFor = heldFor;
    runner.personOf = undefined;
    pushes.length = 0;
  }
});

test('taking back a message sent to a minion waiting out the limit, before a worker was free for it, leaves it due to resume', async () => {
  runner.personOf = (author) => (author === 'Cara' ? 1 : null);
  try {
    const id = minion();
    const { note } = await turn(id, LIMIT);
    const due = runner.limitWait(id)!.at;
    runner.turnLine.setPause(true, 'Cara'); // no worker for it yet
    const { event } = runner.send(id, 'Cara', 'never mind');
    assert.equal(runner.view(store.getTicket(id)!).limit_resume_at, null, 'it goes as soon as a worker is free, not at the reset');
    assert.equal(runner.unqueue(id, event.id, 'Cara'), true);
    runner.turnLine.setPause(false, 'Cara');
    assert.equal(runner.limitWait(id)?.at, due);
    assert.equal(runner.view(store.getTicket(id)!).limit_resume_at, due);
    assert.equal(store.getTicket(id)!.note, note);
    const before = turnsRun();
    await holds('nothing starts before the reset', () => turnsRun() === before && !runner.isRunning(id), { ms: 200 });
    assert.equal(runner.stop(id), true);
  } finally {
    runner.turnLine.setPause(false, 'Cara');
    runner.personOf = undefined;
  }
});

test("a person's message to a minion waiting out the limit still tries now after a restart in the line", async () => {
  runner.personOf = (author) => (author === 'Cara' ? 1 : null);
  try {
    const id = minion();
    await turn(id, LIMIT);
    runner.turnLine.setPause(true, 'Cara');
    runner.send(id, 'Cara', 'try now, whatever the reset says');
    setRelease('ok');
    runner = makeRunner();
    runner.recover();
    runner.turnLine.setPause(false, 'Cara');
    // By its words: a minion an earlier test left waiting can take a turn here too.
    const theirs = () => lines(prompts).filter((p) => p.includes('try now, whatever the reset says')).length;
    await until('its turn', () => theirs() > 0 && !runner.isRunning(id));
    assert.equal(theirs(), 1);
    assert.equal(runner.limitWait(id), null);
  } finally {
    runner.turnLine.setPause(false, 'Cara');
    runner.personOf = undefined;
  }
});

test('a sealed minion dismissed while it waits out the limit is sealed as before if reopened', async () => {
  const heldFor = runner.heldFor;
  try {
    const id = await sealedAndLimited();
    void runner.close(id, 'Cara dismissed this minion.');
    assert.deepEqual(row(id), SEAL);
  } finally {
    runner.heldFor = heldFor;
    runner.personOf = undefined;
  }
});

test("messages from people on another plan, sent in the line while a limit's resume is due, run in order on their own plans", async () => {
  const [ann, bo] = ['ann2941', 'bo2941'].map((login) => store.createUser({ name: login, login }));
  for (const u of [ann, bo]) store.addMember(project.id, u.id);
  runner.personOf = (author) => [ann, bo].find((u) => u.name === author)?.id ?? null;
  const payers: (number | null)[] = [];
  runner.placeFor = (person) => (payers.push(person), { host: true });
  try {
    const id = minion();
    setRelease("You've hit your session limit");
    runner.limitFallbackMs = 1000;
    runner.send(id, ann.name, 'go');
    await until('the limit', () => !!runner.limitWait(id) && !runner.isRunning(id));
    runner.turnLine.setPause(true, 'Cara');
    await until('the resume to join the line', () => runner.turnLine.has(id));
    runner.send(id, bo.name, 'first of two');
    runner.send(id, bo.name, 'second of two');
    payers.length = 0;
    setRelease('ok');
    runner.turnLine.setPause(false, 'Cara');
    // By its words, not the count of turns: a minion an earlier test left waiting can take a turn here too.
    const theirs = () => lines(prompts).find((p) => p.includes('first of two'));
    await until('its turn', () => !!theirs() && !runner.isRunning(id));
    assert.ok(payers.includes(bo.id) && !payers.includes(ann.id), `the sender's plan is asked, not the resume's: ${payers}`);
    assert.match(theirs()!, /first of two[\s\S]*second of two/);
    assert.doesNotMatch(theirs()!, /usage limit/i, 'their turn, not the resume');
    assert.equal(runner.limitWait(id), null);
  } finally {
    runner.turnLine.setPause(false, 'Cara');
    runner.limitFallbackMs = 60 * 60 * 1000;
    noAccounts();
  }
});

test('a minion sealed during a turn that then fails, or loses the network, keeps its note (#2979)', async () => {
  for (const result of ['API Error: 500 something broke', "API Error: Can't reach the API server — check your internet or DNS (EAI_AGAIN)"]) {
    const id = minion();
    setRelease(null);
    runner.send(id, 'Cara', 'go');
    await until('the turn to start', () => runner.isRunning(id));
    store.updateTicket(id, { state: 'parked', note: 'until Monday' });
    setRelease(result);
    await until('the turn to end', () => !runner.isRunning(id));
    assert.ok(runner.failWait(id) || runner.netWait(id), `it waits to resume: ${result}`);
    const t = store.getTicket(id)!;
    assert.deepEqual([t.state, t.note], ['parked', 'until Monday'], result);
    runner.stop(id);
    assert.equal(store.getTicket(id)!.note, 'until Monday');
  }
  pushes.length = 0;
});

/** A minion someone seals while its turn runs; the turn then ends with `result`. */
async function sealedMidTurn(result: string) {
  const id = minion();
  setRelease(null);
  runner.send(id, 'Cara', 'go');
  await until('the turn to start', () => runner.isRunning(id));
  store.updateTicket(id, BY_HAND);
  setRelease(result);
  await until('the turn to end', () => !runner.isRunning(id));
  return id;
}
const BY_HAND = { state: 'parked' as const, note: 'until Monday' };
/** One whole turn of `id`, however it starts. */
async function next(id: number, result: string, start: () => void) {
  const before = turnsRun();
  setRelease(result);
  start();
  await until('its turn', () => turnsRun() > before && !runner.isRunning(id));
}

test('a minion sealed during a turn that hits the usage limit stays sealed with its note, and says when it resumes', async () => {
  const id = await sealedMidTurn(LIMIT);
  assert.deepEqual(row(id), BY_HAND, 'while it waits');
  assert.ok(runner.view(store.getTicket(id)!).limit_resume_at, 'the resume is still due');
  await next(id, 'ok', () => {
    store.setSetting(
      'limit-resumes',
      store.getSetting<LimitResume[]>('limit-resumes')!.map((w) => (w.ticket === id ? { ...w, at: Date.now() } : w)),
    );
    runner['armLimitTimer']();
  });
  assert.equal(runner.limitWait(id), null);
  assert.deepEqual(row(id), BY_HAND, 'after the resume');
});

test('a minion sealed during a turn that hits an account error stays sealed with its note through its next good turn, once', async () => {
  const id = await sealedMidTurn(IDENTITY);
  assert.deepEqual(row(id), BY_HAND, 'while a person sorts the account out');
  // A message from the page is held while it is sealed; a card's answer starts a turn.
  assert.equal(runner.send(id, 'Cara', 'fixed it, carry on', [], { hold: true }).parked, true);
  const answer = (text: string) => runner.send(id, 'Cara', text, [], { answer: {} });
  await next(id, IDENTITY, () => answer('yes'));
  assert.deepEqual(row(id), BY_HAND, 'it was not fixed yet');
  await next(id, 'ok', () => answer('yes again'));
  assert.deepEqual(row(id), BY_HAND, 'after its next good turn');
  await next(id, 'ok', () => answer('back to work'));
  assert.equal(row(id).state, null, 'then a turn unseals it, as any sealed minion');
  pushes.length = 0;
});

test("the closing status line of the turn that carries a sealed one on doesn't unseal it; a person's change does", async () => {
  const id = await sealedMidTurn(LIMIT);
  const app = { store, runner, notify() {} } as Partial<App> as App;
  const own = () => setLabels(app, store.getTicket(id)!, { state: 'ready', note: 'all done', replies: ['Ship it'] }, 'Claude', id);
  own();
  assert.deepEqual(row(id), BY_HAND);
  assert.match(store.getTicket(id)!.replies ?? '', /Ship it/, 'the rest of the line counts');
  setLabels(app, store.getTicket(id)!, { note: 'until Friday' }, 'Cara', null);
  assert.equal(row(id).note, 'until Friday');
  setLabels(app, store.getTicket(id)!, { state: 'ready' }, 'Cara', null);
  own();
  assert.deepEqual(row(id), { state: 'ready', note: 'all done' }, 'no seal left to keep');
  runner.stop(id);
});

test('a sealed minion unsealed while it waits out the limit is not sealed again: a person tries now, the Taskmaster at the reset', async () => {
  runner.personOf = (author) => (author === 'Cara' ? 1 : null);
  try {
    const id = await sealedMidTurn(LIMIT);
    assert.match(events(id, 'note').at(-1)!, /unsealing it tries now\.$/);
    assert.equal(runner.unpark(id, 'Taskmaster', 'Taskmaster'), true);
    assert.equal(row(id).state, null);
    assert.ok(runner.view(store.getTicket(id)!).limit_resume_at, 'its resume is still due');
    store.updateTicket(id, BY_HAND);
    await next(id, 'ok', () => assert.equal(runner.unpark(id, 'Cara', 'Cara'), true));
    assert.equal(row(id).state, null);
  } finally {
    runner.personOf = undefined;
  }
});

test('stopping a minion sealed mid-turn that waits out the limit leaves it sealed, not failed', async () => {
  const id = await sealedMidTurn(LIMIT);
  assert.equal(runner.stop(id), true);
  assert.equal(runner.limitWait(id), null);
  assert.deepEqual(row(id), BY_HAND);
  assert.equal(store.getTicket(id)!.status, 'idle');
  assert.equal(runner.sealKept(id), false, 'nothing is left to carry on');
});

test('a sealed minion that gave up on the usage limit keeps its seal, and resumes once the limit clears', async () => {
  const id = await sealedMidTurn(LIMIT);
  for (let i = 0; i < MAX_LIMIT_RESUMES; i++)
    await next(id, LIMIT, () => {
      store.setSetting(
        'limit-resumes',
        store.getSetting<LimitResume[]>('limit-resumes')!.map((w) => (w.ticket === id ? { ...w, at: Date.now() } : w)),
      );
      runner['armLimitTimer']();
    });
  assert.equal(runner.limitWait(id), null, 'it gave up');
  assert.deepEqual(row(id), BY_HAND);
  await next(id, 'Something broke', () => runner['limitCleared'](null));
  assert.deepEqual(row(id), BY_HAND);
  runner['limitCleared'](null);
  assert.equal(runner.limitWait(id), null, 'its last failure was no limit');
  runner.stop(id);
  pushes.length = 0;
});
