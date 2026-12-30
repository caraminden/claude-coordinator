import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { type CardHold, leftoverLine } from '../src/card-hold.ts';
import type { Armed } from '../src/ci-armed.ts';
import { cardHoldKey } from '../src/db-keys.ts';
import { Store, TYPED_HANDLES_UP_TO } from '../src/db.ts';
import { queueKey } from '../src/minion-queue.ts';
import { git } from './git.ts';
import { addReview, agentToken, bootServer, releaseFake, type Booted, stopProcs, tempRoot, until } from './helpers.ts';

// #3125 (Cara, 2026-12-29, picked "Build it": "A Taskmaster can hold or withdraw a ship card in its own scheme. Pressing a
// held card ships nothing and points you to the newer question.").
const tmp = tempRoot('card-hold-');
const root = tmp.dir;
const fake = releaseFake(root);
const LIVE = 'land: main is now at abc1234 "#9: usage bar"\ndeploy: live now: the server reloaded the front end (v2); open tabs reload when idle. No restart.\n';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAHnOcQAAAAABJRU5ErkJggg==';
const HAND_OFF = { summary: 'Usage bar', risk: 'high', risk_reason: 'ship path', learned: 'nothing' };
const WHY = 'the review found five faults in it';

let srv: Booted;
let store: Store;
let projectId = 0;
let taskmaster = 0;
let otherTaskmaster = 0;

before(async () => {
  mkdirSync(join(root, 'data'), { recursive: true });
  srv = await bootServer({ root, env: { CLAUDE_BIN: fake.fake } });
  store = new Store(join(srv.data, 'coordinator.db'));
  const scheme = async (name: string) => {
    const { id } = (await srv.call('/api/projects', { name })).data;
    return { id, taskmaster: (await srv.call(`/api/projects/${id}`)).data.coordinator.id };
  };
  ({ id: projectId, taskmaster } = await scheme('P'));
  otherTaskmaster = (await scheme('Q')).taskmaster;
  store.addEvent(taskmaster, 'note', { text: 'Start' }, TYPED_HANDLES_UP_TO + 1); // ids as live: below it any typed message settles a card
});
after(async () => {
  await stopProcs([srv.proc]);
  await tmp.teardown();
});

/** The prompts the fake Claude was started with, one JSON a line. */
const prompts = () => (existsSync(fake.prompts) ? readFileSync(fake.prompts, 'utf8').split('\n') : []);
const as = (id: number) => srv.as({ token: agentToken(srv.data, id) });

/** A minion with a commit on its branch and an open ship card the server ships on a press. */
async function minion() {
  const t = store.createTicket({ project_id: projectId, title: 'M', permission_mode: 'default', created_by: 'Cara' });
  const cwd = join(srv.data, 'projects', String(projectId), 'tickets', String(t.id));
  mkdirSync(join(cwd, 'tools'), { recursive: true });
  writeFileSync(join(cwd, 'tools', 'land.sh'), `[ "$1" = --check ] && exit 0\ncat <<'X'\n${LIVE}X\n`);
  writeFileSync(join(cwd, 'tools', 'pipeline-files.txt'), 'tools/land.sh\n');
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'init');
  git(cwd, 'checkout', '-q', '-b', `ticket/${t.number}-m`);
  writeFileSync(join(cwd, 'a.ts'), 'export const a = 1;\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'change');
  store.setTicketDir(t.id, cwd, `ticket/${t.number}-m`);
  addReview(store, t.id);
  const post = (extra: object = {}) =>
    as(t.id)(`/api/tickets/${t.id}/questions`, {
      kind: 'ship',
      questions: [
        {
          question: 'Ship this high-risk change?',
          options: [
            { label: 'Ship It', recommended: true },
            { label: 'Not yet', why_not: 'Slower' },
          ],
        },
      ],
      hand_off: HAND_OFF,
      ...extra,
    });
  const posted = await post();
  assert.equal(posted.status, 201, JSON.stringify(posted.data));
  const card = posted.data.id as string;
  const press = (extra: object = {}) => srv.call(`/api/tickets/${t.id}/answer`, { questionId: card, answers: [{ selected: ['Ship It'], other: '' }], ...extra });
  const hold = (body: object, by = taskmaster) => as(by)(`/api/tickets/${t.id}/ship-card`, body);
  const data = () => JSON.parse(store.eventsOfKinds(t.id, ['question']).at(-1)!.data);
  const texts = () => store.eventsOfKinds(t.id, ['note', 'user_message']).map((e) => String(JSON.parse(e.data).text ?? ''));
  const queue = () => store.getSetting<{ msgs?: unknown[]; held?: { text: string }[] }>(queueKey(t.id));
  const inbox = async () => (await srv.call(`/api/projects/${projectId}/inbox`)).data.items.some((i: { ticketId: number; kind: string }) => i.ticketId === t.id && i.kind === 'question');
  return { id: t.id, card, post, press, hold, data, texts, queue, inbox, state: () => store.getTicket(t.id)! };
}

/** The Taskmaster's newer question in its own chat. */
async function question(text = 'Fix the five faults first, or ship as it is?') {
  const r = await as(taskmaster)(`/api/tickets/${taskmaster}/questions`, {
    not_duplicate: true,
    questions: [
      {
        question: text,
        options: [
          { label: 'Fix first', recommended: true },
          { label: 'Ship as it is', why_not: 'The faults go live' },
        ],
      },
    ],
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const answer = (pick: string) => srv.call(`/api/tickets/${taskmaster}/answer`, { questionId: r.data.id, answers: [{ selected: [pick], other: '' }] });
  return { id: r.data.id as string, href: r.data.href as string, answer };
}

/** Nothing shipped and no turn of the minion's ran or is due. */
function quiet(m: Awaited<ReturnType<typeof minion>>) {
  assert.notEqual(m.state().state, 'outside', 'not shipping');
  assert.ok(!m.texts().some((x) => x.includes('pressed Ship It')), 'no ship started');
  assert.equal(m.queue()?.msgs?.length ?? 0, 0, 'nothing waits to wake it');
  assert.equal(m.state().status, 'new', 'no turn ever ran');
}

test('a press on a held card ships nothing and points at the newer question, without waking the minion; lifted, it ships', async () => {
  const m = await minion();
  const q = await question();
  const r = await m.hold({ action: 'hold', why: WHY, question: q.href });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(m.data().hold.why, WHY);
  assert.equal(m.data().hold.href, q.href);
  assert.ok(await m.inbox(), 'still open');
  const listed = (await srv.call(`/api/projects/${projectId}`)).data.tickets.find((t: { id: number }) => t.id === m.id);
  assert.equal(listed.open_cards[0].held, true, 'the minions list can say so');
  quiet(m);

  const press = await m.press();
  assert.equal(press.status, 409);
  assert.match(press.data.error, /on hold: the review found five faults in it\. Nothing shipped/);
  assert.equal(press.data.hold.href, q.href, 'the page can link the newer question');
  quiet(m);
  assert.match(
    m
      .queue()!
      .held!.map((x) => x.text)
      .join('\n'),
    /on hold.*five faults.*Don't post it again/s,
    'its next turn reads it',
  );

  const again = await m.post();
  assert.equal(again.status, 409, 'it cannot post the same card again');
  assert.match(again.data.error, /on hold/);
  assert.equal((await as(m.id)(`/api/tickets/${m.id}/settle`, {})).status, 409, 'nor settle it out from under the hold');

  assert.equal((await m.hold({ action: 'lift' })).status, 200);
  assert.equal(m.data().hold, undefined);
  assert.equal((await m.press()).status, 202);
  assert.ok(
    m.texts().some((x) => x.includes('pressed Ship It')),
    'the ship started',
  );
});

test('a withdrawn card is out of Needs you and a press on a page still showing it ships nothing', async () => {
  const m = await minion();
  const q = await question();
  assert.equal((await m.hold({ action: 'withdraw', why: WHY, question: q.id })).status, 200);
  assert.equal(await m.inbox(), false);
  const press = await m.press();
  assert.equal(press.status, 409);
  assert.match(press.data.error, /withdrew this Ship It card: the review found five faults in it\. Nothing shipped/);
  assert.equal(press.data.hold.href, q.href);
  quiet(m);
  assert.match(m.queue()!.held![0].text, /withdrew.*Don't post the same card again/s);
});

test("another scheme's Taskmaster and an ordinary minion are refused, and a person may only lift", async () => {
  const m = await minion();
  const other = await minion();
  const q = await question();
  const body = { action: 'hold', why: WHY, question: q.href };
  for (const by of [otherTaskmaster, other.id, m.id]) assert.equal((await m.hold(body, by)).status, 403);
  assert.equal((await srv.call(`/api/tickets/${m.id}/ship-card`, body)).status, 403);
  assert.equal(m.data().hold, undefined);
});

test('a hold names an open question of the Taskmaster', async () => {
  const m = await minion();
  const mine = await question();
  assert.equal((await m.hold({ action: 'hold', why: WHY })).status, 400);
  assert.equal((await m.hold({ action: 'hold', why: WHY, question: m.card })).status, 404, "the ship card itself isn't one");
  await as(taskmaster)(`/api/tickets/${taskmaster}/settle`, { questionId: mine.id });
  assert.equal((await m.hold({ action: 'hold', why: WHY, question: mine.href })).status, 404, 'an answered question holds nothing');
  assert.equal(m.data().hold, undefined);
});

test('a one-tap Ship It is refused on a held card; the same words typed still go through', async () => {
  const m = await minion();
  const q = await question();
  store.updateTicket(m.id, { replies: JSON.stringify(['Ship it', 'Show me']) });
  await m.hold({ action: 'hold', why: WHY, question: q.href });
  assert.equal(m.state().replies, '["Show me"]', 'the button goes');
  const tap = await srv.call(`/api/tickets/${m.id}/messages`, { text: 'Ship it', tap: true });
  assert.equal(tap.status, 409);
  assert.match(tap.data.error, /on hold/);
  quiet(m);
  for (const text of ['Yes, ship it', 'Ship now', 'Go ahead and ship it']) assert.equal((await srv.call(`/api/tickets/${m.id}/messages`, { text, tap: true })).status, 409, text);
  assert.equal((await srv.call(`/api/tickets/${m.id}/messages`, { text: 'Ship it' })).status, 202);
  await srv.call(`/api/tickets/${m.id}/messages`, { text: 'Show me', tap: true });
  const said = store.eventsOfKinds(m.id, ['user_message']).map((e) => JSON.parse(e.data));
  assert.deepEqual([said.at(-2).tap, said.at(-1).tap], [undefined, true], 'only the tap is marked as one');
});

test('a hold keeps the name of the card it was put on, once that card is settled', async () => {
  const m = await minion();
  const q = await question();
  const [e] = store.eventsOfKinds(m.id, ['question']);
  store.setEventData(e.id, { ...JSON.parse(e.data), into: 1 }); // a feeder's Merge card
  await m.hold({ action: 'hold', why: WHY, question: q.href });
  store.addEvent(m.id, 'user_message', { author: 'Cara', text: 'Merge it', typed: true });
  assert.equal((await as(m.id)(`/api/tickets/${m.id}/settle`, {})).status, 200);
  await m.hold({ action: 'lift' });
  assert.match(m.queue()!.held!.at(-1)!.text, /took your Merge card off hold/);
});

test('after a typed go the minion can settle its held card, but stays on hold', async () => {
  const m = await minion();
  const q = await question();
  await m.hold({ action: 'hold', why: WHY, question: q.href });
  store.addEvent(m.id, 'user_message', { author: 'Cara', text: 'Ship it', typed: true }); // sent through the server it would start a turn, whose end ends this test's token
  assert.deepEqual((await as(m.id)(`/api/tickets/${m.id}/settle`, {})).data, { settled: [m.card] }, 'the typed go counts, so the minion can settle the card it answers');
  assert.equal((await m.press()).status, 409);
  assert.equal((await m.post()).status, 409, 'settling the card leaves the minion on hold: it cannot post a card that ships');
  assert.equal((await srv.call(`/api/tickets/${m.id}/messages`, { text: 'Ship it', tap: true })).status, 409);
  assert.equal((await m.hold({ action: 'lift' })).status, 200, 'with no card left the hold still lifts');
  assert.equal((await m.post()).status, 201);
});

test('words typed after the card but before the hold are no typed go: the held card stays', async () => {
  const m = await minion();
  const q = await question();
  const typed = store.addEvent(m.id, 'user_message', { author: 'Cara', text: 'Ship it', typed: true });
  await until('the clock to pass the words', () => Date.now() > typed.created_at); // the hold is stamped to the millisecond
  await m.hold({ action: 'hold', why: WHY, question: q.href });
  assert.equal((await as(m.id)(`/api/tickets/${m.id}/settle`, {})).status, 409);
});

test('a click on another card, a plan or a reply button, or an app asking under your name, is not a typed go: the held card stays', async () => {
  const m = await minion();
  const q = await question();
  await m.hold({ action: 'hold', why: WHY, question: q.href });
  // As the server saves them; answered through it, each would start a turn, whose end ends this test's token.
  store.addEvent(m.id, 'user_message', { author: 'Cara', text: 'Blue', answer: { questionId: 'other', answers: [{ selected: ['Blue'], other: '' }] } });
  store.addEvent(m.id, 'user_message', { author: 'Cara', text: 'Plan approved', plan: { planId: 'p', verdict: 'approve' } });
  store.addEvent(m.id, 'user_message', { author: 'Cara', text: 'Show me', typed: true, tap: true });
  store.addEvent(m.id, 'user_message', { author: 'Cara', text: 'Fix the map', ask: { app: 'mandate' } });
  assert.equal((await as(m.id)(`/api/tickets/${m.id}/settle`, {})).status, 409);
});

test('a ship card still waiting for CI is held and withdrawn like a posted one', async () => {
  const m = await minion();
  await as(m.id)(`/api/tickets/${m.id}/settle`, {});
  const cwd = m.state().cwd!;
  mkdirSync(join(cwd, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(cwd, '.github', 'workflows', 'ci.yml'), 'on:\n  pull_request:\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'ci');
  const armed = () => store.listDeliveries({ kind: 'ci_armed', dedupe: String(m.id), states: ['waiting'] })[0]?.payload as Armed | undefined;
  assert.equal((await m.post({ when_ci_passes: true, hand_off: undefined })).status, 202);
  assert.equal((await as(m.id)(`/api/tickets/${m.id}/coordinator`, { text: 'CI is green', need: 'fyi', when_ci_passes: true })).status, 202);
  const q = await question();
  const r = await m.hold({ action: 'hold', why: WHY, question: q.href });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await m.post()).status, 409, 'nor posted another way');
  assert.equal((await m.hold({ action: 'lift' })).status, 200);
  assert.ok(armed(), 'still goes out when CI passes');
  const gone = await m.hold({ action: 'withdraw', why: WHY });
  assert.match(gone.data.also, /message to the Taskmaster armed with it/);
  assert.match(m.queue()!.held!.at(-1)!.text, /message to the Taskmaster armed with it/);
  assert.equal(armed(), undefined, 'it never goes out');
  assert.equal((await m.hold({ action: 'withdraw', why: WHY })).status, 409);
});

test('a hold and a press at the same moment: one wins and the other is told', async () => {
  for (const pressFirst of [true, false]) {
    const m = await minion();
    const q = await question();
    const press = () => m.press({ images: [{ mediaType: 'image/png', data: PNG }] });
    const hold = () => m.hold({ action: 'hold', why: WHY, question: q.href });
    const [a, b] = await Promise.all(pressFirst ? [press(), hold()] : [hold(), press()]);
    const [pressed, held] = pressFirst ? [a, b] : [b, a];
    assert.deepEqual([pressed.status, held.status].sort(), pressed.status === 202 ? [202, 409] : [200, 409], JSON.stringify([pressed.data, held.data]));
    assert.equal(!!m.data().hold, held.status === 200);
    if (held.status === 409) assert.match(held.data.error, /answer/);
  }
});

test('a hold after the press is refused, saying who pressed what', async () => {
  const m = await minion();
  const q = await question();
  assert.equal((await m.press()).status, 202);
  const r = await m.hold({ action: 'hold', why: WHY, question: q.href });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /Cara already answered it: Ship It/);
});

test('once the question is answered the card stays on hold, the Taskmaster is told, and a person can lift it', async () => {
  const m = await minion();
  const q = await question();
  await m.hold({ action: 'hold', why: WHY, question: q.href });
  fake.setRelease('ok');
  assert.equal((await q.answer('Fix first')).status, 202);
  const line = await until("the Taskmaster's turn", () => prompts().find((p) => p.includes(`#${m.state().number}'s Ship It card is still on hold`)));
  assert.match(line, /hold_ship_card/);
  assert.equal((await m.press()).status, 409);
  const lifted = await srv.call(`/api/tickets/${m.id}/ship-card`, { action: 'lift' });
  assert.equal(lifted.status, 200, JSON.stringify(lifted.data));
  assert.match(m.queue()!.held!.at(-1)!.text, /Cara took your Ship It card off hold/);
});

test('a hold whose question was dismissed is reported to the Taskmaster that made it, or to any other once that one is gone', async () => {
  const m = await minion();
  const q = await question();
  await m.hold({ action: 'hold', why: WHY, question: q.href });
  const told = (id: number) => leftoverLine(store, { id, project_id: projectId })?.includes(`#${m.state().number}'s Ship It card`) ?? false;
  assert.equal(told(taskmaster), false, 'its question is still open');
  assert.equal((await srv.call(`/api/tickets/${taskmaster}/dismiss`, { cardId: q.id })).status, 200);
  assert.equal(told(taskmaster), true);
  assert.equal(told(otherTaskmaster), false, 'the one that holds it decides');
  store.setSetting(cardHoldKey(m.id), { ...store.getSetting<CardHold>(cardHoldKey(m.id))!, taskmaster: 999_999 });
  assert.equal(told(otherTaskmaster), true);
});

test('a dismissed minion is refused, so no hold is dropped with its card left behind', async () => {
  const m = await minion();
  const q = await question();
  await m.hold({ action: 'hold', why: WHY, question: q.href });
  store.updateTicket(m.id, { status: 'closed' });
  assert.equal((await m.hold({ action: 'lift' })).status, 409);
  store.updateTicket(m.id, { status: 'idle' });
  assert.equal((await m.hold({ action: 'lift' })).status, 200);
  assert.equal(m.data().hold, undefined);
});
