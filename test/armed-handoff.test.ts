import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { ARMED_NOTE, type Armed } from '../src/armed-handoff.ts';
import { armedKey } from '../src/db-keys.ts';
import { Store } from '../src/db.ts';
import { git } from './git.ts';
import { addReview, agentToken, bootServer, holdWrites, releaseFake, type Booted, stopProcs, tempRoot, until } from './helpers.ts';

// #2046 (Josh, 2026-11-25, picked "Start" on #2031's "Hand off once, ship when ready"): a pipeline change from a minion
// that doesn't hold the pipeline lane is armed, not refused or started: it joins the lane's queue by itself and the
// server ships it when the lane passes to it, with no turn, through Ship It's guards (#1930). A refusal wakes it once.
const tmp = tempRoot('armed-handoff-');
const root = tmp.dir;
const fake = releaseFake(root);
const LIVE = 'land: main is now at abc1234 "#9: lane change"\ndeploy: live now: the server reloaded the front end (v2); open tabs reload when idle. No restart.\n';
const HAND_OFF = { summary: 'Lane change', risk: 'medium', risk_reason: 'ship path', learned: 'nothing' };
const LANE = 'pipeline-lane';

/** While this file is there, a minion's `land.sh --check` waits (and says so in `.on`). */
const holdCheck = (id: number) => join(root, `hold-check-${id}`);
/** While this file is there, a minion's ship itself runs on. */
const holdShip = (id: number) => join(root, `hold-ship-${id}`);

let srv: Booted;
let store: Store;
let projectId = 0;

before(async () => {
  mkdirSync(join(root, 'data'), { recursive: true });
  const seed = new Store(join(root, 'data', 'coordinator.db'));
  seed.setSetting('turn-pool', { size: 1, at: 0, fixed: { size: 1, by: 'test' } });
  srv = await bootServer({ root, env: { CLAUDE_BIN: fake.fake } });
  fake.setRelease('ok'); // a woken minion's turn ends at once
  store = new Store(join(srv.data, 'coordinator.db'));
});
// Its own scheme each, named for none of Citadel's: no queue or holder carries over.
let schemes = 0;
beforeEach(async () => {
  projectId = (await srv.call('/api/projects', { name: `Other scheme ${++schemes}` })).data.id;
});
after(async () => {
  await stopProcs([srv.proc]);
  await tmp.teardown();
});

/** A minion with one commit on its branch changing `file` (a pipeline file by default); land.sh ships. */
async function minion(file = 'src/pipe/x.ts') {
  const t = store.createTicket({ project_id: projectId, title: 'M', permission_mode: 'default', created_by: 'Cara' });
  const cwd = join(srv.data, 'projects', String(t.project_id), 'tickets', String(t.id));
  mkdirSync(join(cwd, 'tools'), { recursive: true });
  writeFileSync(join(cwd, 'tools', 'land.sh'), `if [ "$1" = --check ]; then while [ -e '${holdCheck(t.id)}' ]; do touch '${holdCheck(t.id)}.on'; sleep 0.1; done; exit 0; fi\nwhile [ -e '${holdShip(t.id)}' ]; do sleep 0.1; done\nprintf '%b' ${JSON.stringify(LIVE)}\n`);
  writeFileSync(join(cwd, 'tools', 'pipeline-files.txt'), '# the pipeline\ntools/land.sh\nsrc/pipe/\n');
  mkdirSync(join(cwd, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(cwd, '.github', 'workflows', 'flake-proof.yml'), 'name: flake-proof\n');
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'init');
  git(cwd, 'checkout', '-q', '-b', `ticket/${t.number}-m`);
  mkdirSync(join(cwd, file, '..'), { recursive: true });
  writeFileSync(join(cwd, file), 'export const a = 1;\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'change');
  store.setTicketDir(t.id, cwd, `ticket/${t.number}-m`);
  addReview(store, t.id);
  const asMinion = srv.as({ token: agentToken(srv.data, t.id) });
  // The token is read each time: a turn of the minion's rotates it.
  const handOff = (extra: object = {}) => srv.as({ token: agentToken(srv.data, t.id) })(`/api/tickets/${t.id}/land/handoff`, { ...HAND_OFF, ...extra });
  const texts = () => store.listEvents(t.id).map((e) => String(JSON.parse(e.data).text ?? ''));
  const commit = (name: string) => {
    writeFileSync(join(cwd, name), 'x\n');
    git(cwd, 'add', name);
    git(cwd, 'commit', '-qm', name);
  };
  return { id: t.id, number: t.number, cwd, handOff, texts, commit, state: () => store.getTicket(t.id)!, asMinion };
}
type Minion = Awaited<ReturnType<typeof minion>>;

/** Someone else holds the lane: a plain minion with no worktree, which a person's dismissal passes it on from. */
function laneHeld() {
  const holder = store.createTicket({ project_id: projectId, title: 'Holder', permission_mode: 'default', created_by: 'Cara' });
  store.claims.take(projectId, LANE, holder.id, 'Cara');
  return { id: holder.id, passOn: () => srv.call(`/api/tickets/${holder.id}/status`, { status: 'closed' }) };
}

/** Its hand-off was armed: the answer says so, it waits in the lane's queue, and the list shows the wait. */
async function armed(m: Minion, extra: object = {}) {
  const r = await m.handOff(extra);
  assert.equal(r.status, 202, JSON.stringify(r.data));
  assert.match(String(r.data.armed), /^Armed, not started: src\/pipe\/x\.ts is a pipeline file and you don't hold the pipeline lane\. It is number \d+ in the pipeline lane's queue/);
  assert.ok(store.claims.waiting(projectId, LANE).includes(m.id), 'in the queue');
  assert.equal(m.state().state, 'outside');
  assert.equal(m.state().note, ARMED_NOTE);
  assert.ok(
    m.texts().some((x) => x.startsWith(`${ARMED_NOTE}. You handed it off`)),
    'the chat says it',
  );
  assert.ok(store.getSetting<Armed>(armedKey(m.id)));
}

/** The lane came, the armed ship was ruled out, and the minion was woken with why, once. */
async function wokeWith(m: Minion, why: RegExp) {
  const said = await until('the wake', () => m.texts().find((x) => x.includes("Your armed hand-off didn't ship by itself")));
  assert.match(said, why);
  assert.match(said, /^You hold the pipeline-lane claim now/);
  assert.equal(store.getSetting(armedKey(m.id)) ?? null, null, 'never re-armed');
  assert.notEqual(m.state().note, ARMED_NOTE);
  assert.ok(!m.texts().some((x) => x.includes('started your armed hand-off')));
}

test('a pipeline hand-off without the lane joins the end of its queue, and ships with no turn when the lane passes to it', async () => {
  const lane = laneHeld();
  const ahead = store.createTicket({ project_id: projectId, title: 'Ahead', permission_mode: 'default', created_by: 'Cara' });
  store.claims.setQueue(projectId, LANE, [ahead.id], 'Cara');
  const m = await minion();
  const turns = fake.turnsRun();
  await armed(m, { words: 'Maps load faster.' });
  assert.equal(store.shipWords.waiting(m.id, 'ship')?.words, 'Maps load faster.', 'kept while it waits, for a hand-off after this one is ruled out');
  assert.deepEqual(store.claims.waiting(projectId, LANE), [ahead.id, m.id], 'at the end, behind who was there');
  assert.ok(!m.texts().some((x) => x.startsWith('Shipped')), 'nothing shipped yet');
  // The Taskmaster still orders the lane.
  assert.equal((await srv.call(`/api/projects/${projectId}/claims/${LANE}/queue`, { queue: [m.id, ahead.id] }, 'PUT')).status, 200);
  await lane.passOn();
  await until('it ships and closes', () => m.state().status === 'closed');
  assert.deepEqual(
    store.shipWords.of(m.id).map((r) => [r.words, r.finished_at !== null]),
    [['Maps load faster.', true]],
  );
  assert.ok(m.texts().includes('The pipeline lane is yours, so Citadel started your armed hand-off with no turn.'));
  assert.ok(!m.texts().some((x) => x.startsWith('You hold the pipeline-lane claim now')), 'no wake to hand off again');
  assert.match(m.texts().find((x) => x.startsWith('Shipped abc1234'))!, /Risk medium: ship path\./);
  assert.equal(fake.turnsRun(), turns, 'no turn');
});

test('a branch that moved after it was armed does not ship: the lane wakes the minion with why', async () => {
  const lane = laneHeld();
  const m = await minion();
  await armed(m);
  m.commit('more.txt');
  await lane.passOn();
  await wokeWith(m, /your branch moved since you armed it/);
});

test('a person who wrote after it was armed stops it: the lane wakes the minion with why', async () => {
  const lane = laneHeld();
  const m = await minion();
  await armed(m);
  const turns = fake.turnsRun();
  await srv.call(`/api/tickets/${m.id}/messages`, { text: 'hold on, one more thing' });
  await until('its turn ends', () => fake.turnsRun() > turns && m.state().status === 'idle');
  await lane.passOn();
  await wokeWith(m, /a person wrote to you after you armed it/);
});

test("anyone's message after it was armed stops it, a Taskmaster's too: the lane wakes the minion with why", async () => {
  const lane = laneHeld();
  const m = await minion();
  await armed(m);
  // As message_minion or a Taskmaster's message lands; the turn it would start isn't what this is about.
  store.addEvent(m.id, 'user_message', { author: 'Taskmaster', text: 'hold that', from: lane.id });
  await lane.passOn();
  await wokeWith(m, /Taskmaster wrote to you after you armed it/);
});

test('a sealed minion is woken, not shipped, when the lane comes', async () => {
  const lane = laneHeld();
  const m = await minion();
  await armed(m);
  store.updateTicket(m.id, { state: 'parked' });
  await lane.passOn();
  await wokeWith(m, /you were sealed/);
});

// A restart while the server's checks run, seconds before the ship starts: nothing else would ever act on the "armed" note.
test('a restart while an armed hand-off is starting hands it back with a wake; one still waiting stays armed', async () => {
  const lane = laneHeld();
  const m = await minion();
  const behind = await minion();
  await armed(m);
  await armed(behind);
  writeFileSync(holdCheck(m.id), '');
  try {
    await lane.passOn();
    await until('its checks run', () => existsSync(`${holdCheck(m.id)}.on`));
    const gone = once(srv.proc, 'exit');
    srv.proc.kill('SIGKILL');
    await gone;
  } finally {
    rmSync(holdCheck(m.id), { force: true });
  }
  assert.equal(m.state().note, ARMED_NOTE, 'cut off before it started');
  srv = await bootServer({ root, env: { CLAUDE_BIN: fake.fake } });
  const said = await until('the wake', () => m.texts().find((x) => x.includes('armed hand-off') && x.includes('restarted')));
  assert.match(said, /Hand it off again/);
  assert.equal(store.getSetting(armedKey(m.id)) ?? null, null, 'never re-armed');
  assert.notEqual(m.state().note, ARMED_NOTE);
  assert.equal(behind.state().note, ARMED_NOTE);
  assert.ok(store.getSetting<Armed>(armedKey(behind.id)), 'still armed');
});

// A deploy's warm handover (#1170): the new server hands it back while the old one still runs its checks.
test('an armed hand-off handed back while its checks run neither ships nor wakes its minion a second time', async () => {
  const lane = laneHeld();
  const m = await minion();
  await armed(m);
  writeFileSync(holdCheck(m.id), '');
  try {
    await lane.passOn();
    await until('its checks run', () => existsSync(`${holdCheck(m.id)}.on`));
    store.deleteSetting(armedKey(m.id)); // as wakeCutOff does
  } finally {
    rmSync(holdCheck(m.id), { force: true });
  }
  // One that starts now runs the same checks from the top: once it has shipped, the first one's are long over.
  const after = await minion('src/a.ts');
  assert.equal((await after.handOff()).status, 202);
  await until('the next one ships', () => after.state().status === 'closed');
  assert.ok(!m.texts().some((x) => x.includes("didn't ship by itself") || x.startsWith('Shipped') || x.includes('started your armed hand-off')), String(m.texts().at(-1)));
  assert.notEqual(m.state().status, 'closed');
});

test('a free lane is taken and the pipeline change ships at once', async () => {
  const m = await minion();
  const r = await m.handOff();
  assert.equal(r.status, 202, JSON.stringify(r.data));
  assert.equal(r.data.armed, undefined);
  assert.equal(store.claims.get(projectId, LANE)?.holder, m.id);
  await until('it ships', () => m.state().status === 'closed');
});

test('what needs no lane ships at once: a change outside the pipeline, and an outage fix', async () => {
  laneHeld();
  const plain = await minion('src/a.ts');
  const r = await plain.handOff();
  assert.equal(r.status, 202, JSON.stringify(r.data));
  assert.equal(r.data.armed, undefined);
  const outage = await minion();
  const o = await outage.handOff({ outage: true });
  assert.equal(o.data.armed, undefined, JSON.stringify(o.data));
  assert.ok(!store.claims.waiting(projectId, LANE).includes(outage.id));
  await until('both ship', () => plain.state().status === 'closed' && outage.state().status === 'closed');
});

test('one taken out of the queue while armed is disarmed and woken, not stranded', async () => {
  laneHeld();
  const m = await minion();
  await armed(m);
  assert.equal((await srv.call(`/api/projects/${projectId}/claims/${LANE}/queue`, { queue: [] }, 'PUT')).status, 200);
  await until('the wake', () => m.texts().some((x) => x.includes("took you out of the pipeline lane's queue, so your armed hand-off won't ship by itself")));
  assert.equal(store.getSetting(armedKey(m.id)) ?? null, null);
  assert.notEqual(m.state().note, ARMED_NOTE);
});

test('a dismissed minion leaves no armed hand-off, nor the note of one for a reopen to show', async () => {
  laneHeld();
  const m = await minion();
  await armed(m);
  await srv.call(`/api/tickets/${m.id}/status`, { status: 'closed' });
  assert.equal(store.getSetting(armedKey(m.id)) ?? null, null);
  assert.equal(m.state().note, null);
  assert.equal(m.state().state, null);
});

test('a minion dismissed while it waits out the usage limit promises no resume once reopened', async () => {
  const m = await minion();
  fake.setRelease("You've hit your session limit");
  try {
    await srv.call(`/api/tickets/${m.id}/messages`, { text: 'go' });
    await until('the limit', () => m.state().state === 'limited' && m.state().status === 'error');
  } finally {
    fake.setRelease('ok');
  }
  assert.match(m.state().note!, /^Usage limit, resumes/);
  await srv.call(`/api/tickets/${m.id}/status`, { status: 'closed' });
  const { data } = await srv.call(`/api/tickets/${m.id}/status`, { status: 'idle' });
  assert.deepEqual([data.status, data.state, data.note, data.limit_resume_at], ['idle', null, null, null]);
});

// #2912: Peek Auras #1447's first ship ended mid-turn, which set its dismissal for the turn's end; the turn handed off a
// second ship meanwhile, and was dismissed over it.
test("a hand-off drops a dismissal waiting for the turn's end: the new ship, started or armed, dismisses it instead", async () => {
  laneHeld();
  fake.setRelease(null);
  try {
    for (const file of ['src/other.ts', 'src/pipe/x.ts']) {
      const m = await minion(file);
      writeFileSync(holdShip(m.id), '');
      await srv.call(`/api/tickets/${m.id}/messages`, { text: 'ship it' });
      await until('its turn', () => m.state().status === 'running');
      const close = await until('the dismissal to wait', async () => {
        const r = await srv.as({ token: agentToken(srv.data, m.id) })(`/api/tickets/${m.id}/close`, { reason: 'Shipped.' });
        return r.status === 202 && r;
      });
      assert.equal(close.data.closing, true);
      // The launch may still be giving the turn its token: only a refused token asks again.
      const handed = await until('its token', async () => {
        const r = await m.handOff();
        return r.status !== 401 && r;
      });
      assert.equal(handed.status, 202);
      fake.setRelease('ok');
      await until('the turn to end', () => m.state().status !== 'running');
      fake.setRelease(null);
      assert.equal(m.state().status, 'idle', `${file}: open while its ship is under way`);
      if (file.includes('pipe')) assert.ok(store.getSetting(armedKey(m.id)), 'still armed');
      rmSync(holdShip(m.id));
      if (file.includes('other')) await until('the ship to dismiss it', () => m.state().status === 'closed');
    }
  } finally {
    fake.setRelease('ok');
  }
});

// The server's wiring of it: Landings says a ship is under way, in any scheme, and the ship's end alone looks at the chain again.
test("what is chained on a minion dismissed mid-ship isn't held, and starts by itself once the ship is in", async () => {
  const m = await minion('src/other.ts');
  const repo = join(root, 'chained-repo'); // its own clone: the dismissal clears the minion's folder
  git(root, 'clone', '-q', m.cwd, repo);
  git(repo, 'checkout', '-q', '-b', 'main', 'origin/main');
  git(repo, 'remote', 'remove', 'origin');
  store.setProjectRepoDir(projectId, repo);
  const made = await srv.call(`/api/projects/${projectId}/tickets`, { title: 'Next', message: 'part two', start_after: m.number, start_when: 'merged' });
  assert.ok(made.data.id, JSON.stringify(made.data));
  const next = () => store.getTicket(made.data.id)!;
  const texts = () => store.listEvents(next().id).map((e) => String(JSON.parse(e.data).text ?? ''));
  writeFileSync(holdShip(m.id), '');
  assert.equal((await m.handOff()).status, 202);
  await srv.call(`/api/tickets/${m.id}/status`, { status: 'closed' });
  // One more chained on it is answered by the same rule, after the dismissal's own check was queued.
  assert.ok((await srv.call(`/api/projects/${projectId}/tickets`, { title: 'Later', message: 'part three', start_after: m.number, start_when: 'merged' })).data.id);
  assert.equal(next().state, 'parked');
  git(repo, 'merge', '-q', '--ff-only', m.state().branch!);
  rmSync(holdShip(m.id));
  await until('it to start', () => texts().some((x) => x.includes('part two')));
  assert.ok(!texts().some((x) => x.includes('dismissed without its work shipping')), 'never held');
});

/** A clone of the leader's repo, on main and without its work, as its scheme's own: this server doesn't run its code, so live there means on its main. */
function schemeRepo(leader: Minion, name: string) {
  const repo = join(root, name);
  git(root, 'clone', '-q', leader.cwd, repo);
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'work'); // made here: an open leader's own commits are read from its branch's reflog
  git(repo, 'checkout', '-q', '-b', 'main', 'origin/main');
  git(repo, 'remote', 'remove', 'origin');
  store.setProjectRepoDir(projectId, repo);
  return repo;
}

// #2991: Peek Auras #1555 was armed on #1557, which shipped and stayed open for its after-ship steps. Only a ship whose
// minion was dismissed looked at what waits on it, so #1555 started 2 h 20 min later, on something unrelated.
test('a ship that leaves its minion open starts what is armed or chained on it, by itself and once', async () => {
  const leader = await minion('src/other.ts');
  const repo = schemeRepo(leader, 'open-leader-repo');
  const m = await minion('src/a.ts');
  await armedFor(m, { live: `#${leader.number}` }, `armed: ships when #${leader.number} is live`);
  const made = await srv.call(`/api/projects/${projectId}/tickets`, { title: 'Next', message: 'part two', start_after: leader.number, start_when: 'live' });
  assert.ok(made.data.id, JSON.stringify(made.data));
  const next = () => store.listEvents(made.data.id).map((e) => String(JSON.parse(e.data).text ?? ''));
  writeFileSync(holdShip(leader.id), '');
  assert.equal((await leader.handOff({ stay_open: true, waiting_on: 'Cara testing' })).status, 202);
  git(repo, 'merge', '-q', '--ff-only', leader.state().branch!);
  rmSync(holdShip(leader.id));
  await until('the armed one to ship and close', () => m.state().status === 'closed');
  await until('the chained one to start', () => next().some((x) => x.includes('part two')));
  assert.notEqual(leader.state().status, 'closed', 'it stays open for its after-ship steps');
  assert.equal(m.texts().filter((x) => x.startsWith(`#${leader.number}'s work is live`)).length, 1, 'fired once');
  assert.equal(next().filter((x) => x.includes('part two')).length, 1, 'started once');
});

// #2089: two more triggers. `when: "proof"` ships once the flake proof on the armed commit goes green; `when: {live}` once
// another minion's work or a commit is live, as wake_when_live checks it. Same guards, and once only.
const PROOF_NOTE = 'armed: ships when the proof is green';

/** A finished flake-proof run on `sha`, as CI health tells the minion that dispatched it (the server's dispatched-run wake). */
const proofRun = (m: Minion, sha: string, conclusion: string) => srv.call('/api/test/dispatched-run', { ticket: m.id, text: `flake-proof run ${conclusion}`, fyi: conclusion === 'success', run: { id: Date.now(), path: '.github/workflows/flake-proof.yml', head_sha: sha, conclusion, status: 'completed' } });
const head = (m: Minion) => git(m.cwd, 'rev-parse', 'HEAD').trim();
/** Turns this minion ran (the fake's count is every minion's, and another test's woken one may still be finishing). */
const ownTurns = (m: Minion) => store.listEvents(m.id).filter((e) => e.kind === 'claude').length;

async function armedFor(m: Minion, when: unknown, note: string) {
  const r = await m.handOff({ when });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  assert.match(String(r.data.armed), /^Armed, not started/);
  assert.equal(m.state().state, 'outside');
  assert.equal(m.state().note, note);
  assert.ok(
    m.texts().some((x) => x.startsWith(`${note}. You handed it off`)),
    'the chat says it',
  );
  assert.ok(store.getSetting<Armed>(armedKey(m.id)));
}

/** The trigger came, the armed ship was ruled out, and the minion was woken with why, once. */
async function armedWoke(m: Minion, why: RegExp) {
  const said = await until('the wake', () => m.texts().find((x) => x.includes("Your armed hand-off didn't ship by itself")));
  assert.match(said, why);
  assert.equal(store.getSetting(armedKey(m.id)) ?? null, null, 'never re-armed');
  assert.notEqual(m.state().note, PROOF_NOTE);
}

test('when: "proof" waits for a green flake proof on its commit, then ships with no turn', async () => {
  const m = await minion('src/a.ts');
  const turns = ownTurns(m);
  await armedFor(m, 'proof', PROOF_NOTE);
  assert.ok(!m.texts().some((x) => x.startsWith('Shipped')), 'nothing shipped yet');
  // Its commit, read before it closes: once closed, the reaper (src/reaper.ts) stops anything run in its worktree, a git
  // of the test's own too, which came back as a SIGTERM'd `git rev-parse HEAD` under load (#2298).
  const sha = head(m);
  await proofRun(m, sha, 'success');
  await until('it ships and closes', () => m.state().status === 'closed');
  assert.ok(m.texts().some((x) => x.startsWith(`The flake proof on ${sha.slice(0, 7)} went green`)));
  assert.equal(ownTurns(m), turns, 'no turn');
});

test("a proof on an older commit doesn't count: it is a chat note, and the armed one still ships on its own commit's green", async () => {
  const m = await minion('src/a.ts');
  const old = head(m);
  m.commit('more.txt');
  await armedFor(m, 'proof', PROOF_NOTE);
  const turns = ownTurns(m);
  await proofRun(m, old, 'success');
  assert.ok(m.texts().some((x) => x.includes('so it changes nothing there')));
  assert.ok(store.getSetting<Armed>(armedKey(m.id)), 'still armed');
  assert.equal(ownTurns(m), turns, 'no turn for it');
  await proofRun(m, head(m), 'success');
  await until('it ships and closes', () => m.state().status === 'closed');
});

test('a red proof wakes the minion with the run, and the armed hand-off is dropped', async () => {
  const m = await minion('src/a.ts');
  await armedFor(m, 'proof', PROOF_NOTE);
  await proofRun(m, head(m), 'failure');
  const said = await until('the wake', () => m.texts().find((x) => x.startsWith('flake-proof run failure')));
  assert.match(said, /Your armed hand-off is off: the proof wasn't green/);
  assert.equal(store.getSetting(armedKey(m.id)) ?? null, null);
  assert.notEqual(m.state().note, PROOF_NOTE);
});

test('a branch that moved after it was armed does not ship on a green proof: the minion is woken with why', async () => {
  const m = await minion('src/a.ts');
  await armedFor(m, 'proof', PROOF_NOTE);
  const sha = head(m);
  m.commit('more.txt');
  await proofRun(m, sha, 'success');
  await armedWoke(m, /your branch moved since you armed it/);
});

test("anyone's message after it was armed stops a proof ship: the minion is woken with why", async () => {
  const m = await minion('src/a.ts');
  await armedFor(m, 'proof', PROOF_NOTE);
  store.addEvent(m.id, 'user_message', { author: 'Taskmaster', text: 'hold that' });
  await proofRun(m, head(m), 'success');
  await armedWoke(m, /Taskmaster wrote to you after you armed it/);
});

test('a pipeline change armed on its proof goes to the lane once the proof is green, and ships when the lane passes to it', async () => {
  const lane = laneHeld();
  const m = await minion();
  await armedFor(m, 'proof', PROOF_NOTE);
  assert.ok(!store.claims.waiting(projectId, LANE).includes(m.id), 'not queued before its proof');
  await proofRun(m, head(m), 'success');
  // The queue is written before the note: wait on the note, the arm's last step.
  await until('it joins the lane', () => m.state().note === ARMED_NOTE);
  assert.ok(store.claims.waiting(projectId, LANE).includes(m.id));
  await lane.passOn();
  await until('it ships and closes', () => m.state().status === 'closed');
});

test('when: {live: "#N"} ships with no turn once that minion\'s work is live', async () => {
  const leader = store.createTicket({ project_id: projectId, title: 'Leader', permission_mode: 'default', created_by: 'Cara' });
  const m = await minion('src/a.ts');
  const turns = ownTurns(m);
  await armedFor(m, { live: `#${leader.number}` }, `armed: ships when #${leader.number} is live`);
  await srv.call(`/api/tickets/${leader.id}/status`, { status: 'closed' });
  await until('it ships and closes', () => m.state().status === 'closed');
  assert.ok(m.texts().some((x) => x.startsWith(`#${leader.number}'s work is live`)));
  assert.equal(ownTurns(m), turns, 'no turn');
});

test("when: {live} on what's live already ships at once; an unknown minion or commit is refused", async () => {
  const gone = store.createTicket({ project_id: projectId, title: 'Gone', permission_mode: 'default', created_by: 'Cara' });
  store.updateTicket(gone.id, { status: 'closed' });
  const m = await minion('src/a.ts');
  assert.equal((await m.handOff({ when: { live: '#99999' } })).status, 404);
  assert.equal((await m.handOff({ when: { live: 'abcdef1234' } })).status, 400);
  const digits = await m.handOff({ when: { live: '1234567890' } }); // an all-digit prefix is read as a commit (none here), not minion #1234567890
  assert.match(String(digits.data.error), /no commit 1234567890/);
  assert.equal((await m.handOff({ when: { live: `#${m.number}` } })).status, 400, 'not its own');
  assert.equal((await m.handOff({ when: 'soon' })).status, 400);
  const r = await m.handOff({ when: { live: `#${gone.number}` } });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  assert.equal(r.data.armed, undefined);
  await until('it ships', () => m.state().status === 'closed');
});

test("someone's message after a live-armed hand-off stops it: the minion is woken with why", async () => {
  const leader = store.createTicket({ project_id: projectId, title: 'Leader', permission_mode: 'default', created_by: 'Cara' });
  const m = await minion('src/a.ts');
  await armedFor(m, { live: `#${leader.number}` }, `armed: ships when #${leader.number} is live`);
  store.addEvent(m.id, 'user_message', { author: 'Taskmaster', text: 'hold that' });
  await srv.call(`/api/tickets/${leader.id}/status`, { status: 'closed' });
  await armedWoke(m, /Taskmaster wrote to you after you armed it/);
});

test("Citadel's own held note after arming (CI's hold stopping the proof) doesn't stop it; the rerun's green ships it", async () => {
  const m = await minion('src/a.ts');
  await armedFor(m, 'proof', PROOF_NOTE);
  // As leaveMail stores it: held mail marked as Citadel's note; no one spoke and no turn ran.
  store.addEvent(m.id, 'user_message', { author: 'Citadel', text: 'Your flake proof was stopped and starts again when its turn comes.', mail: true, note: true });
  await proofRun(m, head(m), 'success');
  await until('it ships and closes', () => m.state().status === 'closed');
});

test('a proof already green on its commit before the hand-off ships at once; one already red is refused', async () => {
  const m = await minion('src/a.ts');
  await proofRun(m, head(m), 'failure');
  await until('the red is told and its turn is over', () => m.texts().some((x) => x.startsWith('flake-proof run failure')) && m.state().status === 'idle');
  const red = await m.handOff({ when: 'proof' });
  assert.equal(red.status, 409, JSON.stringify(red.data));
  assert.match(String(red.data.error), /ended failure/);
  await proofRun(m, head(m), 'success');
  await until('the green is told and its turn is over', () => m.texts().some((x) => x.startsWith('flake-proof run success')) && m.state().status === 'idle');
  const r = await m.handOff({ when: 'proof' });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  assert.equal(r.data.armed, undefined);
  await until('it ships', () => m.state().status === 'closed');
});

test('when: "proof" in a repo with no flake-proof workflow is refused: no proof would ever come', async () => {
  const m = await minion('src/a.ts');
  git(m.cwd, 'rm', '-q', '.github/workflows/flake-proof.yml');
  git(m.cwd, 'commit', '-qm', 'no proof');
  const r = await m.handOff({ when: 'proof' });
  assert.equal(r.status, 400);
  assert.equal(store.getSetting(armedKey(m.id)) ?? null, null);
});

// #3122: a push from a lent computer moves origin's ref in that computer's copy only, so the server's own is missing or old.
test('when: "proof" asks origin itself when the server\'s copy of its branch is missing or old', async () => {
  const m = await minion('src/a.ts');
  const origin = join(root, `origin-${m.id}.git`);
  git(root, 'init', '-q', '--bare', origin);
  const branch = m.state().branch!;
  // By another spelling of the address: git moves refs/remotes/origin for a push to the remote's own.
  const push = () => git(m.cwd, 'push', '-q', `file://${origin}`, `HEAD:refs/heads/${branch}`);
  const refused = async (why: RegExp) => {
    const r = await m.handOff({ when: 'proof' });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(String(r.data.error), why);
    assert.equal(store.getSetting(armedKey(m.id)) ?? null, null);
  };
  const notThere = () => new RegExp(`origin's ${branch} isn't at your commit ${head(m).slice(0, 7)}, so no proof of it can run`);

  git(m.cwd, 'remote', 'add', 'origin', join(root, 'no-such-origin.git'));
  await refused(/GitHub didn't answer/);
  git(m.cwd, 'remote', 'set-url', 'origin', origin);
  await refused(notThere()); // never pushed
  push();
  git(m.cwd, 'fetch', '-q', 'origin');
  m.commit('more.txt');
  await refused(notThere()); // pushed, but an older commit
  push();
  assert.notEqual(git(m.cwd, 'rev-parse', `refs/remotes/origin/${branch}`).trim(), head(m), 'the copy here is old');
  await armedFor(m, 'proof', PROOF_NOTE);
});

test('when: "proof" is armed when the server has no copy of the pushed branch at all', async () => {
  const m = await minion('src/a.ts');
  const origin = join(root, `origin-${m.id}.git`);
  git(root, 'init', '-q', '--bare', origin);
  git(m.cwd, 'remote', 'add', 'origin', origin);
  git(m.cwd, 'push', '-q', `file://${origin}`, `HEAD:refs/heads/${m.state().branch}`); // file://, so no refs/remotes/origin here
  await armedFor(m, 'proof', PROOF_NOTE);
});

test('a branch that moved after a live-armed hand-off does not ship: the minion is woken with why', async () => {
  const leader = store.createTicket({ project_id: projectId, title: 'Leader', permission_mode: 'default', created_by: 'Cara' });
  const m = await minion('src/a.ts');
  await armedFor(m, { live: `#${leader.number}` }, `armed: ships when #${leader.number} is live`);
  m.commit('more.txt');
  await srv.call(`/api/tickets/${leader.id}/status`, { status: 'closed' });
  await armedWoke(m, /your branch moved since you armed it/);
});

test('when: {live: <commit>} on a commit the server already runs ships at once', async () => {
  const m = await minion('src/a.ts');
  const live = git(process.cwd(), 'rev-parse', 'HEAD~1').trim();
  const r = await m.handOff({ when: { live: live.slice(0, 10) } });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  assert.equal(r.data.armed, undefined);
  await until('it ships', () => m.state().status === 'closed');
});

test('a finished CI run while armed on something else is held mail, not a wake: the live trigger still ships it', async () => {
  const leader = store.createTicket({ project_id: projectId, title: 'Leader', permission_mode: 'default', created_by: 'Cara' });
  const m = await minion('src/a.ts');
  const turns = ownTurns(m);
  await armedFor(m, { live: `#${leader.number}` }, `armed: ships when #${leader.number} is live`);
  await proofRun(m, head(m), 'success');
  await srv.call('/api/test/dispatched-run', { ticket: m.id, text: 'tests run failure', run: { id: Date.now(), path: '.github/workflows/tests.yml', head_sha: head(m), conclusion: 'failure', status: 'completed' } });
  await srv.call(`/api/tickets/${leader.id}/status`, { status: 'closed' });
  await until('it ships and closes', () => m.state().status === 'closed');
  assert.equal(ownTurns(m), turns, 'no turn');
});

test('a second green proof on the same commit while the first ship starts is held mail, and the ship goes on', async () => {
  const m = await minion('src/a.ts');
  const turns = ownTurns(m);
  await armedFor(m, 'proof', PROOF_NOTE);
  await Promise.all([proofRun(m, head(m), 'success'), proofRun(m, head(m), 'success')]);
  await until('it ships and closes', () => m.state().status === 'closed');
  assert.ok(!m.texts().some((x) => x.includes("didn't ship by itself")));
  assert.equal(ownTurns(m), turns, 'no turn');
});

// Here, not in ship-hold.test.ts: that server looks at its holds every 200 ms and would hand this one back before the press.
test('Ship now on a held ship is the newest word: a message before the press does not rule it out', async () => {
  const m = await minion('src/x.ts');
  const event = store.addEvent(m.id, 'note', { text: 'held' }).id;
  store.setSetting(armedKey(m.id), { when: 'healthy', args: { ...HAND_OFF, risk: 'high', risk_kind: 'other' }, head: git(m.cwd, 'rev-parse', 'HEAD'), person: null, event, at: Date.now() } satisfies Armed);
  store.addEvent(m.id, 'user_message', { author: 'Cara', text: 'is this safe?' });
  const r = await srv.call(`/api/tickets/${m.id}/ship-now`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  await until('it ships', () => store.getTicket(m.id)!.status === 'closed');
});

test("work that goes live with nothing to say so is found by the slow check, and work whose app's deploy failed isn't live", async () => {
  const own = tempRoot('slow-check-');
  // App services on, with a systemctl that does nothing: the scheme's app is read, never deployed.
  const env = { CITADEL_WAITS_EVERY_MS: '200', CITADEL_SYSTEMCTL: '/bin/true', XDG_CONFIG_HOME: join(own.dir, 'config'), CITADEL_GIT_BASE: own.dir };
  const other = await bootServer({ root: own.dir, env });
  try {
    const db = new Store(join(other.data, 'coordinator.db'));
    const text = (id: number) => db.listEvents(id).map((e) => String(JSON.parse(e.data).text ?? ''));
    /** A scheme with an open minion's commit, and one chained on it being live. */
    const chained = async (name: string) => {
      const project = (await other.call('/api/projects', { name })).data.id;
      const repo = join(own.dir, name);
      mkdirSync(repo);
      git(repo, 'init', '-q', '-b', 'main');
      git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
      const leader = db.createTicket({ project_id: project, title: 'Leader', permission_mode: 'default', created_by: 'Cara' });
      const cwd = join(own.dir, `${name}-leader`);
      git(repo, 'worktree', 'add', '-q', '-b', 'ticket/leader', cwd);
      git(cwd, 'commit', '-q', '--allow-empty', '-m', 'work');
      db.setProjectRepoDir(project, repo);
      db.setTicketDir(leader.id, cwd, 'ticket/leader');
      const made = await other.call(`/api/projects/${project}/tickets`, { title: 'Next', message: 'part two', start_after: leader.number, start_when: 'live' });
      assert.equal(db.getTicket(made.data.id)?.state, 'parked', JSON.stringify(made.data));
      // By hand: no ship, dismissal or deploy says so.
      return { project, repo, tip: git(cwd, 'rev-parse', 'HEAD').trim(), merge: () => git(repo, 'merge', '-q', '--ff-only', 'ticket/leader'), started: () => text(made.data.id).some((x) => x.includes('part two')) };
    };
    const failed = await chained('failed-app');
    db.createContraption({ name: 'slow-app', title: 'App', icon: null, port: 1, home_scheme: failed.project, open_paths: '[]', relay_paths: '[]', repo: 'x/y', branch: null, folder: failed.repo, default_model: null, turn_cap: null, identity_public: 'x', identity_private: 'x', key_hash: 'x', keys_at: 0 });
    const deploy = (outcome: string) => db.addContraptionDeploy({ name: 'slow-app', from_sha: null, to_sha: failed.tip, by: '#1', started_at: 1, finished_at: 2, outcome, stages: '[]', changes: '[]' });
    deploy('rolled back');
    const plain = await chained('no-app');
    failed.merge();
    plain.merge();
    await until('the one with no app to start', plain.started);
    assert.equal(failed.started(), false, 'on main, but its app was rolled back');
    deploy('deployed');
    await until('it to start once a version that went live holds the work', failed.started);
  } finally {
    await other.stop();
    await own.teardown();
  }
});

test("a second call while a ship runs leaves the running ship's words alone, by the land tool or armed", async () => {
  const m = await minion();
  const kept = () => store.shipWords.of(m.id).map((r) => r.words);
  const land = (words: string) => m.asMinion(`/api/tickets/${m.id}/land`, { words });
  writeFileSync(holdShip(m.id), '');
  assert.match(String((await land('Maps load faster.')).data.words), /Maps load faster/);
  await land('Second call.');
  laneHeld();
  await armed(m, { words: 'Third call.' });
  assert.deepEqual(kept(), ['Maps load faster.']);
  rmSync(holdShip(m.id));
  await until('the ship ends', async () => (await m.asMinion(`/api/tickets/${m.id}/land`)).data.code === 0);
  assert.ok(store.shipWords.of(m.id)[0].finished_at);
});

// #3153: a write the server makes itself is refused while the disk is stuck (#3080), and each of these made one after the
// thing it describes had happened.
/** Hold the database until the server has refused a write of its own, made after what `f` started. */
async function refusedOnce<T>(f: () => Promise<T>, started: () => boolean): Promise<T> {
  const release = holdWrites(store);
  try {
    const answer = f();
    await until('it to start', started);
    assert.equal((await srv.call('/api/projects', { name: 'Refused' })).status, 503);
    release();
    return await answer;
  } finally {
    release();
  }
}

test("the land tool's ship keeps its words when their save is refused at first", async () => {
  const m = await minion();
  writeFileSync(join(m.cwd, 'tools', 'land.sh'), 'touch started\nwhile [ ! -e go ]; do sleep 0.1; done\n');
  const r = await refusedOnce(
    () => m.asMinion(`/api/tickets/${m.id}/land`, { words: 'Maps load faster.' }),
    () => existsSync(join(m.cwd, 'started')),
  );
  assert.equal(r.status, 202, JSON.stringify(r.data));
  assert.deepEqual(
    store.shipWords.of(m.id).map((w) => w.words),
    ['Maps load faster.'],
  );
  writeFileSync(join(m.cwd, 'go'), '');
  await until('the ship ends', async () => (await m.asMinion(`/api/tickets/${m.id}/land`)).data.code === 0);
});

test('a hand-off whose words are refused arms nothing, and handed off again it is armed', async () => {
  const m = await minion('src/plain.ts');
  const release = holdWrites(store);
  try {
    assert.equal((await m.handOff({ when: 'proof', words: 'Maps load faster.' })).status, 503);
  } finally {
    release();
  }
  assert.equal((await m.handOff({ when: 'proof', words: 'Maps load faster.' })).status, 202);
  assert.equal(m.texts().filter((x) => x.startsWith(PROOF_NOTE)).length, 1, 'armed once');
  assert.equal(store.shipWords.waiting(m.id, 'ship')?.words, 'Maps load faster.');
});

test('what a ship taught is not queued when its words are not saved, so a retry queues it once', async () => {
  const m = await minion();
  const learned = () => m.asMinion(`/api/tickets/${m.id}/learned`, { learned: 'the cache lives in target/', words: 'Maps load faster.' });
  store.db.exec("CREATE TRIGGER refuse_words BEFORE INSERT ON ship_words BEGIN SELECT RAISE(ABORT, 'refused'); END");
  try {
    assert.notEqual((await learned()).status, 200);
  } finally {
    store.db.exec('DROP TRIGGER refuse_words');
  }
  assert.equal((await learned()).status, 200);
  assert.equal(store.lessons.list(projectId).length, 1);
});

test("a deploy's report is kept when its save is refused at first", async () => {
  const m = await minion();
  const text = 'Deploy of abc1234 failed: the old version is up and healthy';
  const release = holdWrites(store);
  try {
    const report = m.asMinion(`/api/tickets/${m.id}/deploy`, { ok: false, text });
    assert.equal((await srv.call('/api/projects', { name: 'Refused' })).status, 503);
    release();
    const r = await report;
    assert.equal(r.status, 201, JSON.stringify(r.data));
  } finally {
    release();
  }
  assert.equal(store.shipWords.failures(projectId).length, 1);
});

test("a lane holder's ship that landed while the disk was stuck still passes the lane on", async () => {
  const m = await minion();
  store.claims.take(projectId, LANE, m.id, 'Cara');
  writeFileSync(join(m.cwd, 'tools', 'land.sh'), `[ "$1" = --check ] && exit 0\ntouch started\nwhile [ ! -e go ]; do sleep 0.1; done\nprintf '%b' 'land: main is now at abc1234 "#9: lane change"\\n'\ntouch ended\n`);
  assert.equal((await m.handOff()).status, 202);
  await until('it runs', () => existsSync(join(m.cwd, 'started')));
  await refusedOnce(
    async () => writeFileSync(join(m.cwd, 'go'), ''),
    () => existsSync(join(m.cwd, 'ended')),
  );
  await until('the lane to know it shipped', () => /abc1234/.test(store.claims.get(projectId, LANE)?.landed ?? 'abc1234'));
});
