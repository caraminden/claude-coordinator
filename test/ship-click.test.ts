import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Auth } from '../src/auth.ts';
import { ARMED_NOTE, type Armed } from '../src/armed-handoff.ts';
import { keptCards } from '../src/card-wait.ts';
import { armedKey } from '../src/db-keys.ts';
import { CODEX_MODELS } from '../src/codex.ts';
import { buildOwnerKey, Store } from '../src/db.ts';
import { slimEvent } from '../src/stream-events.ts';
import { queueKey } from '../src/minion-queue.ts';
import { PrsInFlight } from '../src/release-prs.ts';
import { shipPrepKey, type ShipPrep } from '../src/waits-on.ts';
import { git, makeRepo } from './git.ts';
import { addReview, agentToken, bootServer, holdWrites, PASSWORD, releaseFake, SECRET, type Booted, stopProcs, tempRoot, until } from './helpers.ts';

// #1930 (Josh, 2026-11-25, "Yes, server ships it"): Ship It on a card whose minion prepared its hand-off ships at once
// from the server, with no turn and no worker; anything that rules that out sends the minion the answer, with why.
const tmp = tempRoot('ship-click-');
const root = tmp.dir;
const fake = releaseFake(root);
const LIVE = 'land: main is now at abc1234 "#9: usage bar"\ndeploy: live now: the server reloaded the front end (v2); open tabs reload when idle. No restart.\n';
const HAND_OFF = { summary: 'Usage bar', risk: 'high', risk_reason: 'ship path', learned: 'nothing' };
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAHnOcQAAAAABJRU5ErkJggg==';
const OPTIONS = [
  { label: 'Ship It', recommended: true },
  { label: 'Hold', why_not: 'Slower' },
];

let srv: Booted;
let store: Store;
let projectId = 0;

before(async () => {
  mkdirSync(join(root, 'data'), { recursive: true });
  const seed = new Store(join(root, 'data', 'coordinator.db'));
  seed.setSetting('turn-pool', { size: 1, at: 0, fixed: { size: 1, by: 'test' } });
  srv = await bootServer({ root, env: { CLAUDE_BIN: fake.fake } });
  store = new Store(join(srv.data, 'coordinator.db'));
  projectId = (await srv.call('/api/projects', { name: 'P' })).data.id;
});
after(async () => {
  await stopProcs([srv.proc]);
  await tmp.teardown();
});

/** A minion with one commit on its branch, and a ship card; land.sh ships, or fails while `fail` is in the worktree. */
async function minion(opts: { file?: string; handOff?: object | null; kind?: string; project?: number; reviewed?: false } = {}) {
  const t = store.createTicket({ project_id: opts.project ?? projectId, title: 'M', permission_mode: 'default', created_by: 'Cara' });
  const cwd = join(srv.data, 'projects', String(t.project_id), 'tickets', String(t.id));
  mkdirSync(join(cwd, 'tools'), { recursive: true });
  writeFileSync(
    join(cwd, 'tools', 'land.sh'),
    `if [ "$1" = --check ]; then [ ! -e moves ] || git -c user.name=t -c user.email=t@t commit -q --allow-empty -m meanwhile; [ -e conflict ] || exit 0; echo "land: it would conflict; conflicted files: a.txt" >&2; exit 3; fi\n[ -e fail ] && { echo "land: the tests failed on x"; exit 1; }\nprintf '%b' ${JSON.stringify(LIVE)}\n`,
  );
  writeFileSync(join(cwd, 'tools', 'pipeline-files.txt'), '# the pipeline\ntools/land.sh\nsrc/pipe/\n');
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'init');
  git(cwd, 'checkout', '-q', '-b', `ticket/${t.number}-m`);
  const file = join(cwd, opts.file ?? 'src/a.ts');
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, 'export const a = 1;\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'change');
  store.setTicketDir(t.id, cwd, `ticket/${t.number}-m`);
  if (opts.reviewed !== false) addReview(store, t.id);
  const asMinion = srv.as({ token: agentToken(srv.data, t.id) });
  const post = (handOff: unknown, extra: object = {}) => asMinion(`/api/tickets/${t.id}/questions`, { kind: 'ship', questions: [{ question: 'Ship this high-risk change?', options: OPTIONS }], ...(handOff === null ? {} : { hand_off: handOff }), ...extra });
  const card = async (extra: object = {}) => {
    const r = await post(opts.handOff === undefined ? HAND_OFF : opts.handOff, extra);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal((await asMinion(`/api/tickets/${t.id}`)).status, 200, "the turn's own token still works");
    return r.data.id as string;
  };
  const press = (questionId: string, answer: object = {}, extra: object = {}) => srv.call(`/api/tickets/${t.id}/answer`, { questionId, answers: [{ selected: ['Ship It'], other: '', ...answer }], ...extra });
  const texts = () => store.listEvents(t.id).map((e) => String(JSON.parse(e.data).text ?? ''));
  const commit = (name: string) => {
    writeFileSync(join(cwd, name), 'x\n');
    git(cwd, 'add', name);
    git(cwd, 'commit', '-qm', name);
  };
  return { id: t.id, cwd, card, press, post, texts, commit, state: () => store.getTicket(t.id)! };
}
type Minion = Awaited<ReturnType<typeof minion>>;

/** The answer reached the minion as an ordinary one, saying why, and nothing shipped. */
async function fellBack(m: Minion, card: string, why: RegExp | null, answer: object = {}, extra: object = {}, waits = true) {
  const r = await m.press(card, answer, extra);
  assert.equal(r.status, 202, JSON.stringify(r.data));
  const said = await until('the answer', () => m.texts().find((x) => x.startsWith('My answers to your question card')));
  if (why) assert.match(said, why);
  else assert.doesNotMatch(said, /by itself/);
  assert.notEqual(m.state().state, 'outside', 'not landing');
  assert.ok(!m.texts().some((x) => x.includes('pressed Ship It')));
  if (waits) assert.ok(store.getSetting<{ msgs?: unknown[] }>(queueKey(m.id))?.msgs?.length, 'it waits for a worker as any answer does');
}

test('a ship card says when the ship on it came with no words for people', async () => {
  assert.match(String((await (await minion()).post(HAND_OFF)).data.warning), /^The ship on this card: It came with no words/);
  assert.equal((await (await minion()).post({ ...HAND_OFF, words: 'Maps load faster.' })).data.warning, undefined);
});

test('a minion a person wrote to after the card gets the answer, though its turn has ended', async () => {
  const m = await minion();
  const card = await m.card();
  fake.setRelease('ok');
  await srv.call(`/api/tickets/${m.id}/messages`, { text: 'looks good so far' });
  await until('its turn ends', () => fake.turnsRun() === 1 && m.state().status === 'idle');
  fake.setRelease(null);
  await fellBack(m, card, /a person wrote to you after the card/, {}, {}, false);
});

test('a minion whose turn runs gets the answer after it, and its worker stays taken for the tests below', async () => {
  const m = await minion();
  const card = await m.card();
  fake.setRelease('ok');
  await until('every turn ended', () => fake.turnsRun() === 2);
  fake.setRelease(null);
  await srv.call(`/api/tickets/${m.id}/messages`, { text: 'one more thing' });
  await until('it runs', () => m.state().status === 'running');
  await fellBack(m, card, /your turn was running or about to/);
});

test('Ship It ships at once with no turn while the one worker is busy, and the minion closes with its go named', async () => {
  const m = await minion({ handOff: { ...HAND_OFF, risk: 'low' } });
  const card = await m.card();
  const r = await m.press(card);
  assert.equal(r.status, 202, JSON.stringify(r.data));
  assert.equal(m.state().state, 'outside', 'it shows as landing in the answer itself');
  assert.match(String(m.state().note), /^landing: /);
  assert.ok(m.texts().includes('Cara pressed Ship It, so Citadel started this ship with no turn.'));
  assert.equal((await m.press(card)).status, 409, 'a second press is refused as answered');
  await until('it closes', () => m.state().status === 'closed');
  const line = m.texts().find((x) => x.startsWith('Shipped abc1234'))!;
  assert.match(line, /Risk low: ship path\. Go: Cara, [A-Z][a-z]{2} \d+, \d+:\d\d [AP]M \S+, by Ship It \(the server shipped it with no turn\)\./, 'who and when, even at a risk that needs no go');
  assert.ok(!m.texts().some((x) => /Dismissed before/.test(x)), 'its held note was not a message left unread');
  assert.equal(fake.turnsRun(), 2, 'no turn but the two above');
});

test('a ship that fails wakes the minion with the output, and its answer', async () => {
  const m = await minion();
  const card = await m.card();
  writeFileSync(join(m.cwd, 'fail'), '');
  assert.equal((await m.press(card)).status, 202);
  const woke = await until('the wake', () => m.texts().find((x) => x.includes("Your handed-off land didn't go through")));
  assert.match(woke, /the tests failed on x/);
  const q = store.getSetting<{ msgs: { text: string }[]; held: { text: string }[] }>(queueKey(m.id))!;
  assert.equal(q.msgs.length, 1, 'one turn, the failure');
  assert.match(q.held[0].text, /^Cara answered your ship card: Ship It\. .*hand it off with go "Cara, .*"\.$/, 'and that turn reads the go it has');
});

test("another member's press ships as theirs, and a failure wakes the minion on their login", async () => {
  const josh = store.createUser({ name: 'Josh', login: 'josh' });
  store.addMember(projectId, josh.id);
  const m = await minion();
  const card = await m.card();
  writeFileSync(join(m.cwd, 'fail'), '');
  const cookie = new Auth(PASSWORD, SECRET).issueCookie(josh, false).split(';')[0];
  const r = await srv.as({ cookie })(`/api/tickets/${m.id}/answer`, { questionId: card, answers: [{ selected: ['Ship It'], other: '' }] });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  assert.equal(m.state().person_id, josh.id);
  await until('the wake', () => m.texts().find((x) => x.includes("Your handed-off land didn't go through")));
});

test('two answers at once, one with a picture: one counts, the other is refused', async () => {
  const m = await minion();
  const card = await m.card();
  const both = await Promise.all([m.press(card, {}, { images: [{ mediaType: 'image/png', data: PNG }] }), m.press(card)]);
  assert.deepEqual(both.map((x) => x.status).sort(), [202, 409], JSON.stringify(both.map((x) => x.data)));
  assert.equal(m.texts().filter((x) => x.startsWith('My answers to your question card')).length, 1);
});

test('a Ship It left to the minion shows it preparing the ship, on its row and its release, until it hands off (#2339)', async () => {
  const m = await minion({ handOff: null });
  store.updateTicket(m.id, { note: 'waiting for a fresh go from Alex' });
  await fellBack(m, await m.card(), /the card had no hand-off prepared/);
  const prep = store.getSetting<ShipPrep>(shipPrepKey(m.id));
  assert.deepEqual([prep?.by, prep?.note], ['Cara', 'waiting for a fresh go from Alex'], 'who gave the go, and the note it had then');
  const n = m.state().number;
  type Row = { id: number; ship_prep: { wait: { on: string; chip: string; next: string }; note: string | null } | null };
  const row = ((await srv.call(`/api/projects/${projectId}`)).data.tickets as Row[]).find((x) => x.id === m.id)!;
  assert.deepEqual([row.ship_prep?.wait.on, row.ship_prep?.wait.chip, row.ship_prep?.wait.next, row.ship_prep?.note], ['minion', `#${n} is preparing the ship`, 'Go received from Cara · rebasing and re-testing, then it ships by itself', 'waiting for a fresh go from Alex']);
  // Its release: the open PR that waited on the go now says the minion prepares the ship, from the fact and not its note.
  const pr = { number: 265, url: '', state: 'OPEN' as const, headSha: 'x', closedAt: null, closedBy: null, checks: [{ name: 'test', status: 'passed' as const, url: null }], remarks: [] };
  const change = () => new PrsInFlight({ store, pr: (id) => (id === m.id ? pr : null) }).changes(projectId).find((c) => c.ticketId === m.id);
  assert.deepEqual([change()?.stage, change()?.waitsOn?.on, change()?.waitsOn?.chip, change()?.waitsOn?.page?.href], ['merge', 'minion', `#${n} is preparing the ship`, `#/p/${projectId}/t/${n}`]);
  // A hand-off ends it: from there the ship line says where it is.
  const handed = await srv.as({ token: agentToken(srv.data, m.id) })(`/api/tickets/${m.id}/land/handoff`, { ...HAND_OFF, go: 'Cara, 3:05 PM PST' });
  assert.ok(handed.status < 300, JSON.stringify(handed.data));
  await until('the fact cleared', () => !store.getSetting(shipPrepKey(m.id)));
});

test('what rules the server out sends the answer to the minion with why', async () => {
  const none = await minion({ handOff: null });
  await fellBack(none, await none.card(), /Citadel didn't ship it by itself: the card had no hand-off prepared/);

  const moved = await minion();
  const movedCard = await moved.card();
  moved.commit('more.txt');
  await fellBack(moved, movedCard, /your branch moved since the card/);

  const dirty = await minion();
  const dirtyCard = await dirty.card();
  writeFileSync(join(dirty.cwd, 'src', 'a.ts'), 'edited\n');
  await fellBack(dirty, dirtyCard, /uncommitted changes.*src\/a\.ts/);

  const clash = await minion();
  const clashCard = await clash.card();
  writeFileSync(join(clash.cwd, 'conflict'), '');
  await fellBack(clash, clashCard, /it would conflict; conflicted files: a\.txt/);

  const meanwhile = await minion();
  const meanwhileCard = await meanwhile.card();
  writeFileSync(join(meanwhile.cwd, 'moves'), '');
  await fellBack(meanwhile, meanwhileCard, /your branch moved since the card/);

  const pic = await minion();
  await fellBack(pic, await pic.card(), /words or files added/, {}, { images: [{ mediaType: 'image/png', data: PNG }] });

  const hold = await minion();
  await fellBack(hold, await hold.card(), /the pick wasn't Ship It/, { selected: ['Hold'] });
  const words = await minion();
  await fellBack(words, await words.card(), /words or files added/, { other: 'then rename it' });

  const sealed = await minion();
  const sealedCard = await sealed.card();
  store.updateTicket(sealed.id, { state: 'parked' });
  await fellBack(sealed, sealedCard, /you were sealed/);

  // Its turn's process ended on an approval card (#1916): the turn is still half done.
  const held = await minion();
  const heldCard = await held.card();
  keptCards(store).put({ ticket: held.id, id: 'c1', call: { tool: 'Bash', input: {}, cwd: held.cwd, tripwire: null, pr: null }, person: null, at: Date.now() });
  await fellBack(held, heldCard, /your turn was running or about to/);

  const owner = await minion();
  const ownerCard = await owner.card();
  store.setSetting(buildOwnerKey(projectId, 7), owner.id);
  store.updateTicket(owner.id, { build: 7 });
  await fellBack(owner, ownerCard, null);

  const feeder = await minion({ handOff: null });
  const repo = makeRepo(join(root, 'repo'));
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(repo, 'branch', 'build/8');
  store.setProjectRepoDir(projectId, repo);
  store.updateTicket(feeder.id, { build: 8 });
  const merge = {
    question: 'Merge this high-risk change into Build 8?',
    options: [
      { label: 'Merge', recommended: true },
      { label: 'Hold', why_not: 'Slower' },
    ],
  };
  assert.match(String((await feeder.post(HAND_OFF)).data.error), /not a build's card/);
  await fellBack(feeder, await feeder.card({ questions: [merge] }), null, { selected: ['Merge'] });
});

test('one let in beside the lane holder hands off unless they came to share a pipeline file (#1985)', async () => {
  const holder = await minion({ file: 'src/pipe/a.ts' });
  const beside = await minion({ file: 'src/pipe/b.ts' });
  store.claims.take(projectId, 'pipeline-lane', holder.id, 'Cara');
  store.claims.setQueue(projectId, 'pipeline-lane', [beside.id], 'Cara');
  store.claims.setBeside(store.claims.get(projectId, 'pipeline-lane')!, beside.id);
  const card = await beside.card();
  beside.commit('src/pipe/a.ts');
  store.claims.handedOff(beside.id); // an earlier ship of it, sent back
  assert.match(String((await beside.post(HAND_OFF)).data.error), /both change src\/pipe\/a\.ts/);
  assert.equal(store.claims.get(projectId, 'pipeline-lane')!.beside_handed, 0, 'so it is woken when the lane is its own');
  git(beside.cwd, 'reset', '-q', '--hard', 'HEAD~1');
  const r = await beside.press(card);
  assert.equal(r.status, 202, JSON.stringify(r.data));
  await until('its ship to start', () => beside.texts().some((t) => /started this ship with no turn/.test(t)));
  assert.equal(store.claims.get(projectId, 'pipeline-lane')!.handed, 0, "the holder hasn't handed off");
  store.claims.releaseHeldBy(beside.id);
  store.claims.release(projectId, 'pipeline-lane');
});

test("a waiting minion's hand-off is armed for the lane and marks it ready; another change of its ships (#1985, #2046)", async () => {
  const holder = await minion({ file: 'src/pipe/a.ts' });
  const waiting = await minion({ file: 'src/pipe/b.ts' });
  const plain = await minion({ file: 'src/plain.ts' });
  store.claims.take(projectId, 'pipeline-lane', holder.id, 'Cara');
  store.claims.setQueue(projectId, 'pipeline-lane', [waiting.id, plain.id], 'Cara');
  const handOff = (id: number) => srv.as({ token: agentToken(srv.data, id) })(`/api/tickets/${id}/land/handoff`, { ...HAND_OFF, go: 'Cara, 1:00 PM PST' });
  const r = await handOff(waiting.id);
  assert.equal(r.status, 202, JSON.stringify(r.data));
  assert.match(String(r.data.armed), /^Armed, not started: src\/pipe\/b\.ts is a pipeline file/);
  const ready = () => store.claims.queue(projectId, 'pipeline-lane').map((q) => [q.ticket, q.ready]);
  assert.deepEqual(ready(), [
    [waiting.id, 1],
    [plain.id, 0],
  ]);
  store.claims.setQueue(projectId, 'pipeline-lane', [plain.id, waiting.id], 'Cara');
  assert.deepEqual(
    ready(),
    [
      [plain.id, 0],
      [waiting.id, 1],
    ],
    'a new order keeps it',
  );
  const ok = await handOff(plain.id);
  assert.ok(ok.status < 300, JSON.stringify(ok.data));
  store.claims.releaseHeldBy(waiting.id);
  store.claims.releaseHeldBy(plain.id);
  store.claims.release(projectId, 'pipeline-lane');
});

test('a pipeline change ships from the click only for the lane holder; anyone else is armed for the lane with the go (#2046)', async () => {
  const someone = store.createTicket({ project_id: projectId, title: 'Holder', permission_mode: 'default', created_by: 'Cara' });
  store.claims.take(projectId, 'pipeline-lane', someone.id, 'Cara');
  const armedBy = async (m: Minion, file: RegExp) => {
    assert.equal((await m.press(await m.card())).status, 202);
    assert.equal(m.state().note, ARMED_NOTE, 'waits for the lane, not landing');
    assert.ok(store.claims.waiting(projectId, 'pipeline-lane').includes(m.id));
    assert.match(store.getSetting<Armed>(armedKey(m.id))!.args.go as string, /^Cara, .*, by Ship It/, "the click's go waits with it");
    const q = store.getSetting<{ msgs?: unknown[]; held: { text: string }[] }>(queueKey(m.id))!;
    assert.match(q.held.at(-1)!.text, file);
    assert.ok(!q.msgs?.length, 'no turn to hand off again');
  };
  const deep = await minion({ file: 'src/pipe/deep/x.ts', handOff: { ...HAND_OFF, words: 'Maps load faster.' } });
  await armedBy(deep, /src\/pipe\/deep\/x\.ts is a pipeline file and you don't hold the pipeline lane, so Citadel armed your hand-off/);
  assert.equal(store.shipWords.waiting(deep.id, 'ship')?.words, 'Maps load faster.', 'its words too');
  await armedBy(await minion({ file: 'tools/pipeline-files.txt' }), /tools\/pipeline-files\.txt is a pipeline file/);
  const dropped = await minion({ file: 'src/pipe/deep/x.ts' });
  git(dropped.cwd, 'rm', '-q', 'tools/pipeline-files.txt');
  git(dropped.cwd, 'commit', '-qm', 'no list');
  await armedBy(dropped, /is a pipeline file/);

  const holder = await minion({ file: 'src/pipe/deep/x.ts' });
  store.claims.setQueue(projectId, 'pipeline-lane', [], 'Cara');
  store.claims.release(projectId, 'pipeline-lane');
  store.claims.take(projectId, 'pipeline-lane', holder.id, 'Cara');
  assert.equal((await holder.press(await holder.card())).status, 202);
  assert.equal(holder.state().state, 'outside');
  await until('it ships', () => holder.state().status === 'closed');
  // The server frees a dismissed holder's lane by name, a moment after it shows as closed: a test that took the lane in
  // between lost it again, and its Ship It shipped at once (#2315). So the next test starts once the server is done.
  await until('the server frees its lane', () => !store.claims.get(projectId, 'pipeline-lane'));
});

test("an armed Ship It ships with no turn once the lane passes to it: the press's own answer doesn't rule it out (#2046)", async () => {
  const someone = store.createTicket({ project_id: projectId, title: 'Holder', permission_mode: 'default', created_by: 'Cara' });
  assert.ok(!store.claims.take(projectId, 'pipeline-lane', someone.id, 'Cara').held, 'the lane was free');
  const m = await minion({ file: 'src/pipe/deep/x.ts' });
  assert.equal((await m.press(await m.card())).status, 202);
  assert.equal(m.state().note, ARMED_NOTE);
  await srv.call(`/api/tickets/${someone.id}/status`, { status: 'closed' });
  await until('it ships, or is woken', () => m.state().status === 'closed' || m.texts().some((x) => x.includes("didn't ship by itself")));
  assert.ok(m.texts().includes('The pipeline lane is yours, so Citadel started your armed hand-off with no turn.'), String(m.texts().at(-1)));
  await until('it ships', () => m.state().status === 'closed');
});

test('a hand_off the ship would refuse is refused with the card, and so is one it has no place on', async () => {
  const m = await minion();
  const why = async (handOff: unknown, extra: object = {}) => {
    const r = await m.post(handOff, extra);
    assert.ok(r.status >= 400, `refused: ${JSON.stringify(r.data)}`);
    return String(r.data.error);
  };
  assert.match(await why({ ...HAND_OFF, risk: undefined }), /Card not posted, since the ship it prepares would be refused: Risk/);
  assert.match(await why({ ...HAND_OFF, go: 'Cara' }), /takes no go/);
  assert.match(await why({ ...HAND_OFF, into: 'build/2' }), /takes no into/);
  assert.match(await why('ship'), /hand_off is an object/);
  assert.match(await why(HAND_OFF, { kind: undefined, questions: [{ question: 'A plain one?', options: OPTIONS }] }), /kind ship/);
  assert.match(
    await why(HAND_OFF, {
      questions: [
        {
          question: 'Go?',
          options: [
            { label: 'Yes', recommended: true },
            { label: 'No', why_not: 'Slower' },
          ],
        },
      ],
    }),
    /labelled "Ship It"/,
  );
  writeFileSync(join(m.cwd, 'src', 'a.ts'), 'edited\n');
  assert.match(await why(HAND_OFF), /uncommitted changes/);
  git(m.cwd, 'checkout', '--', 'src/a.ts');
  writeFileSync(join(m.cwd, 'conflict'), '');
  assert.match(await why(HAND_OFF), /it would conflict/);
  assert.match(await why(HAND_OFF), /it would conflict/, "a late refusal leaves the turn's token working, to post again");
  assert.equal(store.eventsOfKinds(m.id, ['question']).length, 0, 'no card went out');

  const prs = (await srv.call('/api/projects', { name: 'PRs' })).data.id;
  store.setProjectSettings(prs, { ship_path: 'pr-auto' } as never);
  const pr = await minion({ project: prs, handOff: null });
  assert.match(String((await pr.post(HAND_OFF)).data.error), /not a build's card or a pull request/);
  await fellBack(pr, await pr.card(), null);
});

test('a ship card nobody needs to answer is refused, and one that waits for a person still posts (#2906)', async () => {
  const auto = (await srv.call('/api/projects', { name: 'Auto' })).data.id;
  const other = { ...HAND_OFF, risk_kind: 'other' };
  const posts = async (m: Minion, handOff: object | null, why: string) => assert.equal((await m.post(handOff)).status, 201, why);
  await posts(await minion({ project: auto }), other, 'no passing run on main on record: it still asks');

  store.setSetting(`last-green:${auto}`, { sha: 'a'.repeat(40), at: 1 });
  const m = await minion({ project: auto });
  const r = await m.post(other);
  assert.equal(r.status, 400, JSON.stringify(r.data));
  assert.match(String(r.data.error), /Card not posted: .*ships by itself.*hand_off_land/);
  assert.equal(store.eventsOfKinds(m.id, ['question']).length, 0, 'no card went out');

  await posts(await minion({ project: auto }), { ...HAND_OFF, risk_kind: 'data' }, 'a kind that always asks');
  await posts(await minion({ project: auto }), HAND_OFF, 'no kind named');
  await posts(await minion({ project: auto, file: 'src/pipe/a.ts' }), other, 'a file of the ship pipeline');
  await posts(await minion({ project: auto }), null, 'no prepared hand-off');
  store.reviews.create(auto, { slug: 'look', name: 'Look', gate: 'block' }, 'Josh');
  const held = await minion({ project: auto });
  store.reviews.recordRun(auto, 'look', { ticketId: held.id, minion: '#1', round: 1, verdict: 'fail' });
  await posts(held, other, 'a blocking reviewer holds it');
  store.setProjectSettings(auto, { try_first: 'features' } as never);
  await posts(await minion({ project: auto }), other, 'a scheme that has changes tried first');
  store.setProjectSettings(auto, { go_from: 'high', try_first: 'never' } as never);
  await posts(await minion({ project: auto }), other, 'a scheme that asks on high risk');
});

test('a ship card goes up only once a reviewer has read the change, with a hand-off prepared or not (#3139)', async () => {
  const m = await minion({ reviewed: false });
  const refused = async (handOff: object | null, extra: object = {}) => {
    const r = await m.post(handOff, extra);
    assert.equal(r.status, 400, JSON.stringify(r.data));
    assert.match(String(r.data.error), /^Card not posted.*no reviewer has read this change.*citadel:self-review/s);
    return String(r.data.error);
  };
  assert.match(await refused(null), /post this card again/, 'it says what to do next');
  await refused(null, { when_ci_passes: true });
  await refused(HAND_OFF);
  assert.equal(store.eventsOfKinds(m.id, ['question']).length, 0, 'no card went out');
  addReview(store, m.id);
  assert.equal((await m.post(null)).status, 201, 'reviewed');
});

test('a card the review gate has no say on still goes up unreviewed (#3139)', async () => {
  const posts = async (m: Minion, why: string) => {
    const r = await m.post(null);
    assert.equal(r.status, 201, `${why}: ${JSON.stringify(r.data)}`);
  };
  const plain = await minion({ reviewed: false });
  assert.equal(
    (
      await plain.post(null, {
        kind: undefined,
        questions: [
          {
            question: 'Blue or green?',
            options: [
              { label: 'Blue', recommended: true },
              { label: 'Green', why_not: 'Dull' },
            ],
          },
        ],
      })
    ).status,
    201,
    'a question that is no ship card',
  );

  const prs = (await srv.call('/api/projects', { name: 'PRs unread' })).data.id;
  store.setProjectSettings(prs, { ship_path: 'pr-auto' } as never);
  await posts(await minion({ project: prs, reviewed: false }), 'a pull-request scheme');

  const bare = await minion({ reviewed: false });
  rmSync(join(bare.cwd, 'tools', 'land.sh'));
  await posts(bare, 'a repo with no tools/land.sh');

  const built = (await srv.call('/api/projects', { name: 'Built unread' })).data.id;
  const repo = makeRepo(join(root, 'repo-unread'));
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(repo, 'branch', 'build/8');
  store.setProjectRepoDir(built, repo);
  const feeder = await minion({ project: built, reviewed: false });
  store.updateTicket(feeder.id, { build: 8 });
  await posts(feeder, "a feeder's Merge card, whose merge is checked by itself");
  const owner = await minion({ project: built, reviewed: false });
  store.updateTicket(owner.id, { build: 8 });
  store.setSetting(buildOwnerKey(built, 8), owner.id);
  assert.match(String((await owner.post(null)).data.error), /no reviewer has read this change/, "the build's own Ship It card ships to main, so it is checked");

  const codex = await minion({ reviewed: false });
  store.addEvent(codex.id, 'claude', slimEvent({ type: 'system', subtype: 'init', session_id: 's', model: CODEX_MODELS[0][0], cwd: '/w', tools: [] })!);
  store.addEvent(codex.id, 'claude', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_codex', name: 'Bash', input: { command: 'citadel-codex-review < b.md' } }] } });
  store.addEvent(codex.id, 'claude', { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_codex', content: 'x', is_error: true }] } });
  await posts(codex, 'a Codex turn whose review failed, which asks a person with this card');

  const off = (await srv.call('/api/projects', { name: 'Off unread' })).data.id;
  store.setProjectSettings(off, { skills_off: 'self-review' } as never);
  await posts(await minion({ project: off, reviewed: false }), 'a scheme that switched self-review off');
});

/** A by-hand card someone answered in this minion's chat. */
function answered(id: number, header: string, pick: string) {
  store.addEvent(id, 'question', { id: `hand${id}`, questions: [{ question: `${header}?`, header, options: ['Doing it now', 'Later', "Can't"].map((label) => ({ label })) }] });
  store.addEvent(id, 'user_message', { author: 'Cara', from: 'x', text: 'x', answer: { questionId: `hand${id}`, answers: [{ selected: [pick] }] } });
}

test('hand_off_land comes back while a step by hand is owed, and goes through with stay_open or once it is said done (#3141)', async () => {
  const hand = (m: Minion, extra: object = {}) => srv.as({ token: agentToken(srv.data, m.id) })(`/api/tickets/${m.id}/land/handoff`, { ...HAND_OFF, risk: 'low', ...extra });
  const settle = (m: Minion, body: object) => srv.as({ token: agentToken(srv.data, m.id) })(`/api/tickets/${m.id}/settle`, body);

  const m = await minion();
  answered(m.id, 'Google setup', 'Doing it now');
  const refused = await hand(m);
  assert.equal(refused.status, 409, JSON.stringify(refused.data));
  assert.match(refused.data.error, /Cara picked "Doing it now" on "Google setup".*stay_open.*waiting_on.*settle_question/s);
  assert.notEqual(m.state().state, 'outside', 'nothing shipped');
  assert.equal((await hand(m, { stay_open: true, waiting_on: 'Cara: Google setup' })).status, 202);

  const done = await minion();
  answered(done.id, 'Google setup', 'Later');
  assert.match((await srv.as({ token: agentToken(srv.data, done.id) })(`/api/tickets/${done.id}/close`, {})).data.error, /settle_question with question_id \(hand\d+\) and done/, 'close_self says how too');
  assert.equal((await settle(done, { questionId: `hand${done.id}`, done: '' })).status, 400, 'it says who said so');
  assert.equal((await settle(done, { questionId: 'nope', done: 'Cara: done' })).status, 404);
  assert.equal((await settle(done, { questionId: `hand${done.id}`, done: 'Cara, 11:20: the secret is saved' })).status, 200);
  assert.ok(
    done.texts().some((x) => /Google setup.*Cara, 11:20: the secret is saved/.test(x)),
    'the chat shows it',
  );
  assert.equal((await hand(done)).status, 202);
  await until('it closes', () => done.state().status === 'closed');

  const typed = await minion();
  store.addEvent(typed.id, 'question', { id: 'typed', questions: [{ question: 'Google setup?', header: 'Google setup', options: [{ label: 'Doing it now' }, { label: 'Later' }] }] });
  assert.equal((await settle(typed, { questionId: 'typed' })).data.by_hand, true, 'a typed answer: the minion is reminded the step may still be owed');

  const steps = await minion();
  store.addEvent(steps.id, 'question', { id: 'st', questions: [], steps: { title: 'Peek', why: 'w', list: [{ title: 'a', do: 'd', see: 's' }] } });
  assert.match((await hand(steps)).data.error, /"Peek".*0 of 1 done/);
  assert.equal((await settle(steps, { questionId: 'st' })).data.by_hand, true, 'a steps card settled early too');
});

test('a pressed Ship It ships though a step by hand is owed, and leaves the minion open for it (#3141)', async () => {
  const m = await minion({ handOff: { ...HAND_OFF, risk: 'low' } });
  const card = await m.card();
  answered(m.id, 'Google setup', 'Later');
  assert.equal((await m.press(card)).status, 202);
  await until('it says why it stays', () => m.texts().find((x) => /It shipped, but Cara picked "Later" on "Google setup"/.test(x)));
  assert.notEqual(m.state().status, 'closed');
});

test('a Ship It press the disk refuses to save leaves the card open, and pressed again it is armed (#3153)', async () => {
  const someone = store.createTicket({ project_id: projectId, title: 'Holder', permission_mode: 'default', created_by: 'Cara' });
  store.claims.take(projectId, 'pipeline-lane', someone.id, 'Cara');
  const m = await minion({ file: 'src/pipe/slow.ts', handOff: { ...HAND_OFF, words: 'Maps load faster.' } });
  const card = await m.card();
  const release = holdWrites(store);
  try {
    const r = await m.press(card);
    assert.equal(r.status, 503, JSON.stringify(r.data));
  } finally {
    release();
  }
  await until('the server saves again', async () => (await srv.call('/api/projects', { name: 'Saves again' })).status < 300);
  // Its place in the lane's queue is refused alone.
  store.db.exec("CREATE TRIGGER refuse_queue BEFORE INSERT ON claim_queue BEGIN SELECT RAISE(ABORT, 'refused'); END");
  try {
    assert.equal((await m.press(card)).status, 500);
  } finally {
    store.db.exec('DROP TRIGGER refuse_queue');
  }
  const again = await m.press(card);
  assert.equal(again.status, 202, JSON.stringify(again.data));
  assert.equal(m.state().note, ARMED_NOTE);
  assert.ok(store.getSetting<Armed>(armedKey(m.id)));
  assert.equal(store.shipWords.waiting(m.id, 'ship')?.words, 'Maps load faster.');
  assert.equal(m.texts().filter((t) => t.startsWith('My answers to your question card')).length, 1, 'answered once');
  store.claims.setQueue(projectId, 'pipeline-lane', [], 'Cara');
  store.claims.release(projectId, 'pipeline-lane');
});
