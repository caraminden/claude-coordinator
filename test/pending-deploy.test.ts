import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import { Runner } from '../src/runner.ts';
import { runnerInsides, stopTurns, testPins, followed } from './helpers.ts';
import { until } from './wait.ts';
testPins();

// pending-deploy: the state outlasts a new turn, and a deploy that went live dismisses the minion,
// unless something is still open for a person. Same fake `claude -p` as close-self.test.ts.
const root = mkdtempSync(join(tmpdir(), 'pending-deploy-'));
after(async () => {
  await stopTurns(root); // turns are detached: end them before deleting their folders (#271)
  rmSync(root, { recursive: true, force: true });
});
process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
const fake = join(root, 'claude-fake');
writeFileSync(
  fake,
  `#!${process.execPath}
const { readFileSync, renameSync } = require('node:fs');
process.stdin.resume();
const wait = setInterval(() => {
  const release = ${JSON.stringify(join(root, 'release'))};
  // Taken, so one release ends one turn: a queued turn starting right after can't end on the same one.
  const taken = release + '.' + process.pid;
  try {
    renameSync(release, taken);
  } catch {
    return;
  }
  clearInterval(wait);
  const outcome = readFileSync(taken, 'utf8');
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: outcome === 'error', result: 'done' }));
  process.exit(0);
}, 20);
`,
);
chmodSync(fake, 0o755);

const store = new Store(join(root, 'test.db'));
const project = store.createProject('Test', null);
const runner = new Runner(
  store,
  () => {},
  () => ({}),
  fake,
);

function newTicket(state: Parameters<Store['updateTicket']>[1]['state'] = 'pending-deploy', note: string | null = null) {
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  store.setTicketDir(t.id, root, null);
  store.updateTicket(t.id, { status: 'idle', state, note });
  return t.id;
}

/** End the running turn: waits for that turn, not for nothing to run, since a queued one may start right after. */
async function endTurn(id: number, outcome: 'ok' | 'error', on = runner) {
  await until('the turn to start', () => followed(on, id)); // its launch writes its files first (#1808)
  const live = runnerInsides(on).turns.get(id);
  rmSync(join(root, 'release'), { force: true });
  writeFileSync(join(root, 'release'), outcome);
  await until('the turn to change', async () => runnerInsides(on).turns.get(id) !== live);
  rmSync(join(root, 'release'), { force: true });
}

const status = (id: number) => store.getTicket(id)!.status;

test('an idle minion in pending-deploy is dismissed when its deploy is live', () => {
  const id = newTicket();
  assert.equal(runner.deployLive(id), true);
  assert.equal(status(id), 'closed');
  assert.equal(store.getTicket(id)!.state, null);
});

test('a Plot lead with a member still open stays open when its deploy is live; it goes once the member is dismissed', () => {
  const lead = newTicket();
  const member = newTicket(null);
  store.joinCabal(member, lead, project.id, 'Member');
  assert.equal(runner.deployLive(lead), false);
  assert.equal(status(lead), 'idle');
  assert.match(runner.keptOpen(lead, true) ?? '', new RegExp(`#${store.getTicket(member)!.number}`), 'close_self is refused, naming the open member');
  assert.match(store.listEvents(lead).at(-1)!.data, /still open/);
  store.updateTicket(lead, { state: 'pending-deploy' });
  store.updateTicket(member, { status: 'closed' });
  assert.equal(runner.keptOpen(lead, true), null);
  assert.equal(runner.deployLive(lead), true);
});

test('other states are left alone, but the interim "outside / pending deploy" counts', () => {
  for (const s of ['ready', 'outside', null] as const) {
    const id = newTicket(s);
    assert.equal(runner.deployLive(id), false);
    assert.equal(status(id), 'idle');
  }
  assert.equal(runner.deployLive(newTicket('outside', 'pending deploy')), true);
});

test('an open question card keeps it open; an answered one does not', () => {
  const id = newTicket();
  store.addEvent(id, 'question', { id: 'q1', questions: [] });
  assert.equal(runner.deployLive(id), false);
  assert.equal(status(id), 'idle');
  store.addEvent(id, 'user_message', { text: 'x', answer: { questionId: 'q1', answers: [] } });
  assert.equal(runner.deployLive(id), true);
});

test('a question card the minion settled (answered in a typed reply) does not keep it open', () => {
  const id = newTicket();
  store.addEvent(id, 'question', { id: 'q1', questions: [], settled: { at: 1 } });
  assert.equal(runner.deployLive(id), true);
});

/** A by-hand card, and what someone picked on it. */
function byHand(id: number, card: string, header: string, pick: string | null, options = ['Doing it now', 'Later', "Can't"]) {
  store.addEvent(id, 'question', { id: card, questions: [{ question: `${header}?`, header, options: options.map((label) => ({ label })) }] });
  if (pick) store.addEvent(id, 'user_message', { author: 'Cara', text: 'x', answer: { questionId: card, answers: [{ selected: [pick] }] } });
}
const stepsCard = (id: number, card: string, title: string, marks: object[], extra: object = {}) => store.addEvent(id, 'question', { id: card, questions: [], steps: { title, why: 'w', list: marks.map((m) => ({ title: 's', do: 'd', see: 's', ...m })) }, settled: { at: 1, by: 'Cara' }, ...extra });
const worked = { worked: { by: 'Cara', at: 1 } };
const off = { off: { by: 'Cara', at: 1 } };

test('a step someone said they were doing, or would do later, keeps a shipped minion open (#3141)', () => {
  for (const pick of ['Doing it now', 'Later', 'Later, keep it open']) {
    const id = newTicket();
    byHand(id, 'q1', 'Google setup', pick, ['Doing it now', 'Later', 'Later, keep it open', "Can't"]);
    assert.match(String(runner.keptOpen(id, true)), /Google setup/, 'the close of a ship that is live now, and close_self');
    assert.equal(runner.deployLive(id), false, pick);
    assert.equal(status(id), 'idle');
    assert.equal(store.getTicket(id)!.state, null, "it is people's turn, not the deploy's");
    const said = JSON.parse(store.listEvents(id).at(-1)!.data).text;
    assert.match(said, new RegExp(`The deploy is live, but Cara picked "${pick}" on "Google setup"`));
  }
});

test('a minion that owes no step is dismissed as before (#3141)', () => {
  const cases: [string, (id: number) => void][] = [
    ['done', (id) => byHand(id, 'q1', 'Setup', 'Done', ['Done', 'Later'])],
    ["can't", (id) => byHand(id, 'q1', 'Setup', "Can't")],
    ['Later on a card that asks for no step by hand', (id) => byHand(id, 'q1', 'Start it', 'Later', ['Start now', 'Later'])],
    ['a later card on the same step says done', (id) => (byHand(id, 'q1', 'Setup', 'Doing it now'), byHand(id, 'q2', 'Setup', 'Done, it works', ['Done, it works', 'Later']))],
    ['the minion said it is done', (id) => (byHand(id, 'q1', 'Setup', 'Doing it now'), store.setEventData(store.eventsOfKinds(id, ['question'])[0].id, { ...JSON.parse(store.eventsOfKinds(id, ['question'])[0].data), stepDone: { at: 1, note: 'x' } }))],
    ['every step worked', (id) => stepsCard(id, 's1', 'Peek', [worked, worked])],
    ['a steps card a person dismissed', (id) => stepsCard(id, 's1', 'Peek', [worked, {}], { settled: { at: 1, by: 'Cara', dismissed: true } })],
    ['a steps card the minion withdrew', (id) => stepsCard(id, 's1', 'Peek', [worked, {}], { settled: { at: 1 } })],
    ['carried on under another title, and it worked', (id) => (stepsCard(id, 's1', 'Peek', [worked, off]), stepsCard(id, 's2', 'Peek again', [worked, worked], { continues: 's1' }))],
  ];
  for (const [what, set] of cases) {
    const id = newTicket();
    set(id);
    assert.equal(runner.keptOpen(id, true), null, what);
    assert.equal(runner.deployLive(id), true, what);
  }
});

test('a steps card that ended with something off keeps it open, and so does a second step while another is done (#3141)', () => {
  const steps = newTicket();
  stepsCard(steps, 's1', 'Peek', [worked, off]);
  assert.match(String(runner.keptOpen(steps, true)), /1 of 2 done/);
  assert.equal(runner.deployLive(steps), false);
  const two = newTicket();
  byHand(two, 'q1', 'Google setup', 'Doing it now');
  byHand(two, 'q2', 'Reboot', 'Done', ['Done', 'Later']);
  assert.match(String(runner.keptOpen(two, true)), /Google setup/);
  const same = newTicket();
  const hand = (question: string) => ({ question, header: 'Setup', options: [{ label: 'Done' }, { label: 'Later' }] });
  store.addEvent(same, 'question', { id: 'q1', questions: [hand('Make the client?'), hand('Turn on 2FA?')] });
  store.addEvent(same, 'user_message', { author: 'Cara', text: 'x', answer: { questionId: 'q1', answers: [{ selected: ['Later'] }, { selected: ['Done'] }] } });
  assert.match(String(runner.keptOpen(same, true)), /"Later" on "Setup"/, 'one title, two questions on a card: two steps');
  store.updateTicket(two, { state: 'complete' });
  store.markSeen('Cara', two);
  assert.equal(runner.closeIfSeen(two, 'Cara'), false, 'read, but a step is still owed');
});

test('a person who wrote after the deploy keeps it open, and its state is cleared', () => {
  const id = newTicket();
  runner.personWrote(id);
  assert.equal(runner.deployLive(id), false);
  assert.equal(status(id), 'idle');
  assert.equal(store.getTicket(id)!.state, null);
  assert.match(store.listEvents(id).at(-1)!.data, /someone wrote to this minion/);
});

test('only talk while in pending-deploy counts: earlier talk, or talk before a new deploy, does not', () => {
  const before = newTicket('ready');
  runner.personWrote(before);
  store.updateTicket(before, { state: 'pending-deploy' });
  assert.equal(runner.deployLive(before), true);
  const redeployed = newTicket();
  runner.personWrote(redeployed);
  runner.deployPending(redeployed);
  assert.equal(runner.deployLive(redeployed), true);
});

test('a minion whose last turn failed stays open', () => {
  const id = newTicket();
  store.updateTicket(id, { status: 'error' });
  assert.equal(runner.deployLive(id), false);
});

test('pending-deploy outlasts a stray turn, and a deploy that lands mid-turn dismisses at its end', async () => {
  const id = newTicket();
  runner.send(id, 'GitHub', 'CI passed on the PR');
  assert.equal(store.getTicket(id)!.state, 'pending-deploy', 'a new turn keeps it');
  assert.equal(runner.deployLive(id), false, 'not mid-turn');
  assert.equal(status(id), 'running');
  await endTurn(id, 'ok');
  assert.equal(status(id), 'closed');
});

test('a turn that sets another state, or fails, is not dismissed by a deploy that landed mid-turn', async () => {
  const a = newTicket();
  runner.send(a, 'Cara', 'one more feature');
  runner.deployLive(a);
  store.updateTicket(a, { state: 'try' });
  await endTurn(a, 'ok');
  assert.equal(status(a), 'idle');
  const b = newTicket();
  runner.send(b, 'Cara', 'x');
  runner.deployLive(b);
  await endTurn(b, 'error');
  assert.equal(status(b), 'error');
});

test('a message queued behind the turn defers the dismissal to the end of that turn too', async () => {
  const id = newTicket();
  runner.send(id, 'Cara', 'first');
  runner.deployLive(id);
  runner.send(id, 'Josh', 'second');
  await endTurn(id, 'ok');
  // The first turn has ended; the queued one starts once the first one's session is saved (#250).
  await until('the turn to start', async () => runner.isRunning(id));
  assert.notEqual(status(id), 'closed');
  await endTurn(id, 'ok');
  assert.equal(status(id), 'closed');
});

test('a deploy that waits for a queued message outlasts restarts before that turn runs (#1855, #2312)', async () => {
  // #1855: its deploy went live with a message queued and no turn running, so the dismissal waited for that turn; ten more
  // deploys restarted the server before the turn ran, and its end dismissed nothing and said nothing.
  const id = newTicket();
  runner.queue.put(id, { author: 'Citadel', text: 'Heads-up while your ship waits in line', images: [] });
  assert.equal(runner.deployLive(id), false, 'waits for the queued message');
  const next = new Runner(
    store,
    () => {},
    () => ({}),
    fake,
  );
  next.recover(); // the queued message starts its turn
  await endTurn(id, 'ok', next);
  assert.equal(status(id), 'closed');
  next.detachAll();
});

test("a red's fix minion isn't dismissed by its deploy or close_self until CI health lets it go; green dismisses it (#1074)", () => {
  const id = newTicket();
  let hold: string | null = 'it fixes the red tests run 9201 on main';
  runner.ciHold = (t) => (t === id ? hold : null);
  try {
    assert.equal(runner.deployLive(id), false);
    assert.equal(status(id), 'idle');
    assert.equal(store.getTicket(id)!.state, 'outside');
    assert.match(store.getTicket(id)!.note!, /waiting on the CI re-run/);
    assert.match(store.listEvents(id).at(-1)!.data, /it fixes the red tests run 9201 on main, so this minion stays open/);
    assert.equal(runner.keptOpen(id), 'it fixes the red tests run 9201 on main');
    // Another minion is untouched.
    assert.equal(runner.deployLive(newTicket()), true);
    hold = null;
    runner.ciGreen(id, 'tests.yml is green on main again (run 9203)');
    assert.equal(status(id), 'closed');
    assert.equal(store.getTicket(id)!.state, null);
  } finally {
    runner.ciHold = undefined;
  }
});
