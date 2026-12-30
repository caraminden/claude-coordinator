import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MachineRow } from '../public/types.d.ts';
import { health } from '../public/machine-health.js';
import { capMax, raiseTo } from '../public/role-setup.js';
import { signInCommand, testWord } from '../public/machine-worker-row.js';
import { imagesChanged, imagesMissing } from '../src/role-setup.ts';

// The one word a computer's closed row says, and the fix it carries (#2939).
const role = (key: string, more: object = {}) => ({ role: key, name: key, on: true, projects: [1], caps: {}, runs: [], ...more });
const worker = (more: object = {}) => ({ on: true, here: true, host: 'PC', seen: Date.now(), max: 3, signed_in: true, held: { workers: 3, threads: 4, memory_gb: 10, disk_gb: 80 }, full: false, ...more });
const pc = (more: object = {}) => ({ id: 1, name: 'pc', online: true, status: 'ok', reason: '', roles: [role('turns')], worker: worker(), ...more }) as object as MachineRow;
const word = (m: MachineRow) => health(m, null).word;

test('a computer nothing has connected from is New, one that went quiet is Away, one with everything off is Off', () => {
  assert.equal(word(pc({ online: false, last_seen_at: null, worker: null })), 'New');
  assert.equal(word(pc({ online: false, last_seen_at: Date.now() - 60_000, worker: null })), 'Away');
  assert.equal(word(pc({ worker: { ...worker(), on: false }, roles: [role('turns', { on: false }), role('ci', { on: false })] })), 'Off');
});

test('a raise goes half as far again, never past what the drive has room for, and there is none with no room', () => {
  assert.equal(raiseTo(80, 81, 1000), 130);
  assert.equal(raiseTo(80, 81, 95), 95);
  assert.equal(raiseTo(80, 81, 81), null);
  // What is used now counts as room: raising to it moves nothing.
  assert.equal(capMax(pc(), 'turns', 'disk_gb', 80, { free: 20, used: 81 }), 101);
  // Never under the limit already set, whatever the drive says.
  assert.equal(capMax(pc(), 'turns', 'disk_gb', 80, { free: 0, used: 10 }), 80);
});

test('a full disk offers the raise, needs its owner, and says Raising while the PC still holds the old limit', () => {
  const full = worker({ full: true, disk_gb: 81 });
  const h = health(pc({ worker: full }), null);
  assert.equal(h.word, 'Disk full');
  assert.equal(h.need, true);
  assert.equal(h.act?.kind, 'raise');
  assert.equal(word(pc({ worker: full, roles: [role('turns', { caps: { disk_gb: 130 } })] })), 'Raising');
});

test('signed in to Claude but not GitHub, a Ready computer still asks for its owner, with GitHub’s own line', () => {
  const ready = { image: { state: 'ready', text: '' }, passed: true };
  assert.equal(word(pc({ worker: worker({ ...ready, github: true }) })), 'Ready');
  const h = health(pc({ worker: worker({ ...ready, github: false }) }), null);
  assert.deepEqual([h.word, h.need, h.act?.verb], ['Needs sign-in', true, 'signin-github']);
  // It still runs minions, so it counts as ready; and a worse trouble there is not hidden behind the sign-in.
  assert.equal(h.up, true);
  assert.equal(word(pc({ worker: worker({ ...ready, github: false }), signed_out: true })), 'Signed out');
});

test('a PC paused in part says so on its row, as its card does, and one paused whole says Paused', () => {
  const paused = (on: boolean) => health(pc({ paused: ['ci'], roles: [role('gpu', { on })] }));
  assert.deepEqual([paused(true).word, paused(false).word], ['Partly paused', 'Paused']);
});

test('one Claude account expired there beside one that works: the closed row names it, has its button, and says turns run on the other', () => {
  const ready = { image: { state: 'ready', text: '' }, passed: true, github: true };
  const accounts = (...there: string[]) => there.map((t, i) => ({ n: i + 1, there: t }));
  const h = health(pc({ worker: worker({ ...ready, accounts: accounts('expired', 'in') }) }));
  assert.deepEqual([h.tone, h.word, h.need, h.act?.kind, h.act?.label, h.act?.verb], ['warn', 'Needs sign-in', true, 'signin', 'Sign in', undefined]);
  assert.match(h.why ?? '', /Claude account 1 .*expired/);
  assert.match(h.why ?? '', /account 2/);
  // Turns run there: it counts as ready and says so, as it does with nothing wrong.
  assert.equal(h.up, true);
  assert.equal(h.say, health(pc({ worker: worker({ ...ready, accounts: accounts('in', 'in') }) })).say);
  // Claude's comes before GitHub's, a worse trouble there before both, and one never signed in there is no trouble.
  assert.equal(health(pc({ worker: worker({ ...ready, github: false, accounts: accounts('expired', 'in') }) })).act?.verb, undefined);
  assert.equal(word(pc({ worker: worker({ ...ready, accounts: accounts('expired', 'in') }), signed_out: true })), 'Signed out');
  assert.equal(word(pc({ worker: worker({ ...ready, accounts: accounts('in', 'out') }) })), 'Ready');
  // Two of three: both are named.
  assert.match(health(pc({ worker: worker({ ...ready, accounts: accounts('expired', 'expired', 'in') }) })).why ?? '', /accounts 1 and 2 .*account 3/);
});

test('a mild sign-in warning of its own gives way to a VM that is in real trouble, and to nothing milder', () => {
  const ready = { image: { state: 'ready', text: '' }, passed: true, github: true };
  const accounts = [
    { n: 1, there: 'expired' },
    { n: 2, there: 'in' },
  ];
  const vm = (more: object) => ({ ...pc({ worker: worker({ ...ready, ...more }) }), id: 2, name: 'vm' });
  const failed = vm({ passed: false, test: { done: true, ok: false } });
  assert.equal(health(failed).tone, 'danger', 'the VM really is in trouble');
  for (const own of [{ accounts }, { github: false }]) {
    assert.equal(health(pc({ worker: worker({ ...ready, ...own }), vms: [vm({ accounts }), failed] })).on, failed);
    assert.equal(health(pc({ worker: worker({ ...ready, ...own }), vms: [vm({ accounts })] })).on.name, 'pc');
  }
});

test('the line to copy signs in the account that expired, before one never signed in there', () => {
  const accounts = [
    { n: 1, there: 'out' },
    { n: 2, there: 'expired' },
    { n: 3, there: 'in' },
  ];
  assert.match(signInCommand(pc({ worker: worker({ accounts }) })), /signin 2/);
  assert.match(signInCommand(pc({ worker: worker({ accounts: [accounts[0], accounts[2]] }) })), /signin 1/);
});

test('a scheme GitHub refuses shows on a working computer’s row by name, with who can fix it, and never as a failed set-up (#3077)', () => {
  const said = 'isn\'t an admin of caraminden/spam (or the repo is gone or renamed), and registering a runner needs admin on the repo. (GitHub said "Not Found" (404))';
  const step = (scheme: number, name: string) => ({ text: `${name}: Josh's GitHub login ${said}`, state: 'fail', scheme });
  const run = (more: object) => ({ run: { role: 'ci', kind: 'setup', done: 5, ok: true, why: null, steps: [step(8, 'Spam')], ...more } });
  const ci = (setup: object, projects = [1, 8], more: object = {}) => pc({ worker: null, runner_agents: [{ os: 'windows' }], ...more, roles: [role('ci', { projects, setup })] });
  const h = health(ci(run({})));
  assert.deepEqual([h.word, h.tone, h.say, h.need, h.up, h.act?.role], ['Ready', 'ok', "Waiting for your schemes' work", undefined, true, 'ci'], 'the computer works; the trouble is the scheme’s');
  assert.deepEqual(h.refused, [{ lead: 'CI for Spam can’t run here:', why: "Josh's GitHub login isn't an admin of caraminden/spam (or the repo is gone or renamed).", fix: 'Josh needs to own that repo, or be an admin of it in a GitHub organization.', scheme: 8, who: 'Josh', raw: step(8, 'Spam').text }]);
  const two = health(ci(run({ steps: [step(8, 'Spam'), step(1, 'Delve')] })));
  assert.deepEqual([two.refused?.length, two.act?.label], [2, 'See all 2']);
  assert.equal(health(ci(run({}), [1])).refused, undefined, 'no longer lent to it');
  assert.equal(health(ci(run({}), [1, 8], { runner_agents: [] })).refused, undefined, 'its runner agent is off: no CI runs there at all');
  // A limited link's fix is the repo owner's install, already in GitHub's line.
  const limited = "Spam: Josh's GitHub login can't manage runners on caraminden/spam: registering one needs admin on the repo. Their GitHub link is the limited kind, which reaches caraminden/spam only once its owner has installed Citadel's GitHub App on it. (GitHub said \"Not Found\" (404))";
  assert.deepEqual(health(ci(run({ steps: [{ text: limited, state: 'fail', scheme: 8 }] }))).refused, [
    { lead: 'CI for Spam can’t run here:', why: "Josh's GitHub login can't manage runners on caraminden/spam. Their GitHub link is the limited kind, which reaches caraminden/spam only once its owner has installed Citadel's GitHub App on it.", fix: null, scheme: 8, who: null, raw: limited },
  ]);
  assert.equal(word(ci(run({ ok: false }))), 'Set-up failed', 'the computer’s own failure speaks first');
});

test('a failed Minion turns Set up on a computer whose worker is there says why no turn starts and offers the self-test; a pass reads Ready (#3087)', () => {
  const at = (run: object, more: object = {}) => pc({ worker: worker({ passed: 9, image: { state: 'ready', text: '' }, ...more }), roles: [role('turns', { setup: { run: { role: 'turns', kind: 'setup', done: 5, ok: false, why: 'Access is denied.', steps: [], ...run } } })] });
  const h = health(at({}), null);
  assert.deepEqual([h.word, h.say, h.act?.kind, h.need], ['Set-up failed', 'No minion of yours starts here', 'test', true]);
  assert.match(h.why ?? '', /failed: Access is denied\. Your minions run here again once its self-test passes/);
  assert.match(health(at({ kind: 'test', interrupted: true, why: 'Citadel restarted', failed_before: 'Access is denied.' }), null).why ?? '', /Access is denied/, 'a test a restart cut short leaves it failed');
  const both = at({});
  both.roles?.unshift(role('screen', { setup: { run: { role: 'screen', kind: 'setup', done: 5, ok: false, why: null, steps: [] } } }) as object as NonNullable<MachineRow['roles']>[number]);
  assert.equal(health(both, null).act?.kind, 'test', 'before another role that failed too');
  assert.equal(word(at({ kind: 'test', done: null, ok: null })), 'Testing');
  assert.equal(word(at({ kind: 'test', ok: true })), 'Ready');
});

test('a failed Tools set-up counts only while Tools lends something; a real failure still shows', () => {
  const run = { id: 'a', kind: 'setup', at: 1, done: 5, ok: false, why: 'x', steps: [] };
  const tools = (projects: number[], lend: object) => pc({ worker: null, roles: [role('tools', { projects, setup: { run } }), role('screen')], lend });
  assert.equal(word(tools([], { server: null, workspaces: [] })), 'Ready');
  assert.equal(word(tools([1], { server: null, workspaces: [] })), 'Ready');
  assert.equal(word(tools([1], { server: 'godot', workspaces: [] })), 'Set-up failed');
  assert.equal(word(tools([], { server: 'godot', workspaces: [] })), 'Set-up failed', 'its test runs the ticked server, lent to a scheme or not');
});

test('CI whose runner agent is gone while the computer is there says so, not Ready', () => {
  const ci = (more: object = {}) => pc({ worker: null, roles: [role('ci', { setup: { runner_agent: true } })], ...more });
  assert.equal(word(ci()), 'CI offline');
  assert.equal(health(ci({ owner_id: 1 }), null).tone, 'warn');
  assert.equal(word(ci({ runner_agents: [{ os: 'windows' }] })), 'Ready');
  assert.equal(word(ci({ runners: true })), 'Ready');
  const turns = role('turns', { setup: { run: { role: 'turns', kind: 'setup', done: 5, ok: false, why: 'Access is denied.', steps: [] } } });
  const both = pc({ worker: worker({ passed: 9, image: { state: 'ready', text: '' } }), roles: [role('ci', { setup: { runner_agent: true } }), turns] });
  assert.equal(health(both, null).act?.kind, 'test', 'its owner’s minions not starting comes first');
});

test('Builds waiting for new build images say so, not that their set-up failed', () => {
  const builds = (why: string, kind = 'setup') => pc({ worker: null, roles: [role('builds', { setup: { run: { id: 'a', role: 'builds', kind, at: 1, done: 5, ok: false, why, steps: [] } } })] });
  // The server's own words for each (src/role-setup.ts), so a rewording there is caught here.
  const changed = "Citadel's build images changed since this Set up: press Set up again to pull the new ones.";
  const missing = "citadel-build-node isn't pulled on this PC: press Set up.";
  const run = (kind: string, why: string) => ({ role: 'builds', kind, ok: false, why }) as Parameters<typeof imagesChanged>[0];
  assert.ok(imagesChanged(run('setup', changed)) && imagesMissing(run('test', missing)));
  assert.equal(health(builds(changed), null).say, 'Builds need new build images');
  assert.equal(health(builds(missing, 'test'), null).say, 'Builds need new build images');
  assert.equal(word(builds('podman is not there')), 'Set-up failed');
});

test('a passed self-test does not read all good while no Claude sign-in there works', () => {
  const chip = (there: string) => testWord(pc({ worker: worker({ passed: 1, image: { state: 'ready', text: '' }, test: { id: 'a', at: 1, done: 2, ok: true, why: null, lines: [] }, accounts: [{ n: 1, there }] }) }), 9, 9);
  assert.deepEqual(chip('in'), ['ok', 'All passed']);
  assert.deepEqual(chip('expired'), ['warn', 'Passed · needs Claude sign-in']);
});

test('a test box Citadel paused says so and why, on its way down and once it is off, not Away or Signed out', () => {
  const box = (o: object) => health(pc({ vm_of: 7, worker: null, signed_out: true, roles: [role('screen')], last_seen_at: 1, manners: { held: 'paused: Cara is in a game' }, ...o }), null);
  for (const online of [true, false]) {
    const h = box({ online });
    assert.deepEqual([h.tone, h.word, h.say, !!h.need], ['neutral', 'Paused', 'Paused: Cara is in a game', false]);
  }
  assert.match(box({ online: false }).why ?? '', /shut this test box down.*starts again by itself/);
  assert.equal(box({ online: true, manners: { held: 'paused until resumed' } }).say, 'Paused until resumed');
  assert.notEqual(box({ online: true, manners: { held: null } }).word, 'Paused');
  assert.equal(box({ online: false, last_seen_at: null }).say, 'Not connected yet', 'one never built was not shut down');
});

test("the PC's own card says its test box is paused or pausing, and why", async () => {
  const { boxWords } = await import('../public/test-box-part.js');
  const at = (state: string, hold: string | null) => boxWords({ on: true, box: 14, cannot: null, hold, status: { state, text: 'Shut down while this PC is held.', at: 1 } } as never);
  assert.deepEqual(at('saved', 'Cara is in a game').slice(1), ['Paused', 'Citadel shut it down to make room on this PC: Cara is in a game. It starts again by itself.']);
  assert.equal(at('running', 'Cara is in a game')[1], 'Pausing');
  assert.equal(at('running', null)[1], 'Lending');
});
