import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import { Runner } from '../src/runner.ts';
import { lines, stopTurns, testPins } from './helpers.ts';
import { until } from './wait.ts';
testPins();

// A turn that fails for any other reason (#2258; Cara, 2026-11-27, "Retry once, then alert") is retried once by the
// server a little later, and a second failure in a row wakes the owner's Taskmaster once (onRetryFailed). Peek Auras'
// Build 2 Overseer sat in error for about 5 hours after one such turn. Fake `claude -p` as in network-resume.test.ts:
// it ends with the release file's words as its result (an error unless they are "ok"), and logs its prompt.
const root = mkdtempSync(join(tmpdir(), 'fail-retry-'));
after(async () => {
  await stopTurns(root); // turns are detached: end them before deleting their folders (#271)
  rmSync(root, { recursive: true, force: true });
});
process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
const fake = join(root, 'claude-fake');
const release = join(root, 'release');
const prompts = join(root, 'prompts.log');
writeFileSync(
  fake,
  `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
let input = '';
process.stdin.on('data', (d) => (input += d));
const wait = setInterval(() => {
  if (!input.includes('\\n') || !existsSync(${JSON.stringify(release)})) return;
  clearInterval(wait);
  appendFileSync(${JSON.stringify(prompts)}, input);
  let result = readFileSync(${JSON.stringify(release)}, 'utf8');
  // "replay <file>": a recorded turn, to its first result (test/fixtures/safeguards).
  if (result.startsWith('replay ')) {
    const all = readFileSync(result.slice(7), 'utf8').trim().split('\\n');
    const turn = all.slice(0, all.findIndex((l) => JSON.parse(l).type === 'result') + 1);
    console.log(turn.join('\\n'));
    process.exit(JSON.parse(turn.at(-1)).is_error ? 1 : 0);
  }
  // "once:<words>": these words this turn, "ok" for the next.
  if (result.startsWith('once:')) { result = result.slice(5); writeFileSync(${JSON.stringify(release)}, 'ok'); }
  if (result === 'mute') process.exit(1); // dies without a word
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: result !== 'ok', result }));
  process.exit(result === 'ok' ? 0 : 1);
}, 20);
`,
);
chmodSync(fake, 0o755);

const store = new Store(join(root, 'test.db'));
const project = store.createProject('Other scheme', null);
const pushes: { ticket: number; text: string }[] = [];
const alerts: { ticket: number; text: string }[] = [];
function makeRunner(retryMs = 300) {
  const r = new Runner(
    store,
    () => {},
    () => ({}),
    fake,
  );
  r.onTurnError = (ticket, text) => pushes.push({ ticket, text });
  r.onRetryFailed = (ticket, text) => alerts.push({ ticket, text });
  r.failRetryMs = retryMs;
  r.resumeGapMs = 0;
  return r;
}
let runner = makeRunner();

function minion() {
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  store.setTicketDir(t.id, root, null);
  store.updateTicket(t.id, { status: 'idle' });
  return t.id;
}
const setRelease = (words: string) => {
  writeFileSync(`${release}.tmp`, words);
  renameSync(`${release}.tmp`, release);
};
const turnsRun = () => lines(prompts).length;
const lastPrompt = () => lines(prompts).at(-1)!;
const events = (id: number, kind: string) =>
  store
    .listEvents(id)
    .filter((e) => e.kind === kind)
    .map((e) => JSON.parse(e.data).text as string);
const BOOM = 'API Error: 500 Internal server error';

test('a failed turn is retried once, telling the minion why, and its Taskmaster hears nothing when the retry works', async () => {
  const id = minion();
  setRelease(`once:${BOOM}`);
  const before = turnsRun();
  runner.send(id, 'Cara', 'go');
  await until('the failed turn', () => turnsRun() === before + 1 && !runner.isRunning(id));
  assert.ok(runner.failWait(id), 'it waits for its retry');
  assert.equal(store.getTicket(id)!.note, BOOM, 'the note keeps its own words');
  assert.match(events(id, 'error').at(-1)!, /retries it by itself once in about a minute/);
  await until('the retry', () => turnsRun() === before + 2 && !runner.isRunning(id) && store.getTicket(id)!.status === 'idle');
  assert.match(lastPrompt(), /Your last turn failed[\s\S]*API Error: 500 Internal server error[\s\S]*check the state of your work/);
  assert.equal(runner.failWait(id), null);
  assert.equal(store.getTicket(id)!.note, null);
  assert.equal(pushes.filter((p) => p.ticket === id).length, 1, 'people are pushed as before');
  assert.deepEqual(
    alerts.filter((a) => a.ticket === id),
    [],
  );
});

const recorded = (name: string) => `replay ${join(import.meta.dirname, 'fixtures', 'safeguards', `${name}.jsonl`)}`;
const kinds = (id: number) => store.listEvents(id).map((e) => JSON.parse(e.data).type ?? e.kind);

test("a turn one of Claude's safeguards stopped is told in one line, counted, and never retried (#2815)", async () => {
  const id = minion();
  setRelease(recorded('unnamed'));
  const before = turnsRun();
  runner.send(id, 'Cara', 'go');
  await until('the stopped turn', () => turnsRun() === before + 1 && !runner.isRunning(id));
  assert.equal(runner.failWait(id), null, 'no retry waits');
  const t = store.getTicket(id)!;
  assert.deepEqual([t.status, t.state, t.note], ['idle', null, "Stopped by Claude's safeguards: reword the ask"]);
  assert.deepEqual(events(id, 'error'), []);
  const said = events(id, 'note').filter((x) => /safeguard/.test(x));
  assert.equal(said.length, 1);
  assert.match(said[0], /stopped this turn on Opus 5\.6, and no other model took over/);
  assert.ok(!store.listEvents(id).some((e) => /API Error/.test(e.data)), "Claude Code's own error isn't shown beside it");
  assert.equal(JSON.parse(store.listEvents(id).find((e) => JSON.parse(e.data).type === 'result')!.data).stop_reason, 'refusal');
  assert.deepEqual(
    pushes.filter((p) => p.ticket === id).map((p) => p.text),
    [said[0]],
  );
  const told = alerts.filter((a) => a.ticket === id);
  assert.equal(told.length, 1, 'its Taskmaster hears of it once');
  assert.match(told[0].text, /not retried\..*reword the ask/);
  assert.ok(told[0].text.length <= 200, 'its chat shows the note whole');
  const [row] = store.safeguards(project.id, 0, Date.now() + 1);
  assert.deepEqual({ ...row, at: 0 }, { at: 0, number: t.number, ticket_kind: t.kind, app: null, outcome: 'stopped', grunt: false, category: null, model: 'claude-opus-5-6', to: null });
  // A person's next message runs as ever, and its end clears the note.
  setRelease('ok');
  runner.send(id, 'Cara', 'said another way');
  await until('the next turn', () => turnsRun() === before + 2 && !runner.isRunning(id));
  assert.deepEqual([store.getTicket(id)!.state, store.getTicket(id)!.note], [null, null]);
});

test('a message no turn heard goes ahead of the one sent after it, once the retry has failed too', async () => {
  setRelease('mute');
  const id = minion();
  const before = turnsRun();
  runner.send(id, 'Cara', 'the unheard message');
  await until('the retry to fail', () => turnsRun() === before + 2 && !runner.isRunning(id) && !runner.busy(id));
  assert.equal(store.getTicket(id)!.status, 'error');
  setRelease('ok');
  runner.send(id, 'Cara', 'no, do this instead');
  await until('the next turn', () => turnsRun() === before + 3 && !runner.isRunning(id) && !runner.busy(id));
  assert.match(lastPrompt(), /the unheard message[\s\S]*no, do this instead/);
});

test('a turn a safeguard moved to another model says so and ends as a finished one (#2815)', async () => {
  const id = minion();
  setRelease(recorded('switch'));
  const before = turnsRun();
  runner.send(id, 'Cara', 'go');
  await until('the turn', () => turnsRun() === before + 1 && !runner.isRunning(id));
  const t = store.getTicket(id)!;
  assert.deepEqual([t.status, t.state, t.note], ['idle', null, null]);
  assert.match(events(id, 'note').find((x) => /safeguard/.test(x))!, /cybersecurity safeguard flagged this turn on Opus 5\.6, so Opus 4\.8 took over/);
  assert.ok(kinds(id).includes('assistant'), 'the reply is there');
  assert.deepEqual(
    store
      .safeguards(project.id, 0, Date.now() + 1)
      .filter((s) => s.number === t.number)
      .map((s) => [s.outcome, s.category, s.model, s.to]),
    [['switched', 'cyber', 'claude-opus-5-6', 'claude-opus-4-8']],
  );
  assert.equal(pushes.filter((p) => p.ticket === id).length, 0);
});

test('a turn that fails before claude says a word is retried with its message, which its session may lack', async () => {
  setRelease('once:mute');
  const id = minion();
  const before = turnsRun();
  runner.send(id, 'Cara', 'the unheard message');
  await until('the retry to finish', () => turnsRun() === before + 2 && !runner.isRunning(id) && !runner.busy(id));
  assert.match(lastPrompt(), /the unheard message/);
  assert.equal(store.getTicket(id)!.status, 'idle');
});

test("a second failure in a row stops, stays in error and wakes the owner's Taskmaster once", async () => {
  const id = minion();
  setRelease(BOOM);
  const before = turnsRun();
  runner.send(id, 'Cara', 'go');
  await until('the failed retry', () => turnsRun() === before + 2 && !runner.isRunning(id) && alerts.some((a) => a.ticket === id));
  const t = store.getTicket(id)!;
  assert.equal(t.status, 'error');
  assert.equal(t.note, `Taskmaster told: ${BOOM}`);
  assert.equal(runner.failWait(id), null);
  const mine = alerts.filter((a) => a.ticket === id);
  assert.equal(mine.length, 1);
  assert.match(mine[0].text, /API Error: 500 Internal server error/);
  assert.match(mine[0].text, /retried once/);
  assert.match(events(id, 'error').at(-1)!, /retried once[\s\S]*Taskmaster/);
  assert.equal(pushes.filter((p) => p.ticket === id).length, 2, 'people are pushed on each failure, as before');
  // Nothing more by itself: the next turn is a person's, and it works.
  setRelease('ok');
  runner.send(id, 'Cara', 'carry on');
  await until('the next turn', () => turnsRun() === before + 3 && !runner.isRunning(id));
  assert.equal(alerts.filter((a) => a.ticket === id).length, 1);
  assert.equal(store.getTicket(id)!.status, 'idle');
});

test("a person's message during the wait takes the retry's place", async () => {
  runner.detachAll();
  runner = makeRunner(60_000);
  const id = minion();
  setRelease(BOOM);
  const before = turnsRun();
  runner.send(id, 'Cara', 'go');
  await until('the failed turn', () => turnsRun() === before + 1 && !runner.isRunning(id) && !!runner.failWait(id));
  setRelease('ok');
  runner.send(id, 'Cara', 'try again');
  await until("the person's turn", () => turnsRun() === before + 2 && !runner.isRunning(id));
  assert.doesNotMatch(lastPrompt(), /Your last turn failed/);
  assert.equal(runner.failWait(id), null);
  assert.equal(store.getSetting('fail-resumes'), null);
});

test('a stop during the wait ends it', async () => {
  const id = minion();
  setRelease(BOOM);
  const before = turnsRun();
  runner.send(id, 'Cara', 'go');
  await until('the failed turn', () => turnsRun() === before + 1 && !runner.isRunning(id) && !!runner.failWait(id));
  assert.equal(runner.stop(id), true);
  assert.equal(runner.failWait(id), null);
  assert.equal(store.getTicket(id)!.note, 'Failed: stopped, send a message to carry on');
});

test('the wait outlives a restart', async () => {
  // Long enough that the restart below comes first; the new server keeps the saved time.
  runner.detachAll();
  runner = makeRunner(2000);
  const id = minion();
  setRelease(BOOM);
  const before = turnsRun();
  runner.send(id, 'Cara', 'go');
  await until('the failed turn', () => turnsRun() === before + 1 && !runner.isRunning(id) && !!runner.failWait(id));
  // A new server on the same database.
  runner.detachAll();
  runner = makeRunner();
  setRelease('ok');
  runner.recover();
  await until('the retry after the restart', () => turnsRun() === before + 2 && !runner.isRunning(id) && store.getTicket(id)!.status === 'idle');
  assert.match(lastPrompt(), /Your last turn failed/);
  assert.equal(store.getSetting('fail-resumes'), null);
});
