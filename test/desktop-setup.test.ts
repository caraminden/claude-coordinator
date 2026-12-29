// The desktop app's Set up this PC (#3038): how a run ends, what the app takes from the page, and what the card says at each point.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { after, test } from 'node:test';
import type { MachineRow } from '../public/types.js';
import type { FixRun } from '../public/types/desktop.js';
import { bootServer, ok, tempRoot, type Booted } from './helpers.ts';

const { connectScript, setupTakes } = createRequire(import.meta.url)('../desktop/connect-script.cjs');
const { setupState, setupWords } = await import('../public/this-computer-setup.js');
const min = 60_000;
type Step = FixRun['steps'][number];
const step = (key: string, state: Step['state'] = 'ok', text = key): Step => ({ key, state, text });
const run = (state: FixRun['state'], steps: Step[] = [], why = ''): FixRun => ({ name: '', setup: true, state, steps, why, at: Date.now() });
const lend = (steps: Step[], o = {}) => ({ steps, done: true, resume: false, update: false, app: false, at: Date.now(), ...o });
const row = (more: Partial<MachineRow> = {}) => ({ id: 1, name: 'box', owner_id: 1, online: true, roles: [], paused: null, ...more }) as MachineRow;
const none = { names: [], upFor: 60 * min, steadyFor: 60 * min };
const box = { ...none, names: ['box'] };

let booted: Promise<Booted> | undefined;
const tmp = tempRoot('desktop-setup-');
const server = () => (booted ??= bootServer({ root: tmp.path('srv') }));
after(async () => {
  await (await booted)?.stop();
  await tmp.teardown();
});

test('a setup ends well on done, or on the restart it waits for', async () => {
  const play = async (...steps: Step[]) => {
    const js = `process.stdin.resume().on('end', () => console.log(${JSON.stringify(steps.map((s) => `CITADEL-STEP ${JSON.stringify(s)}`).join('\n'))}))`;
    const runner = connectScript({ get: async () => new Response("$CitadelUrl = 'x'"), changed: () => {}, start: () => spawn(process.execPath, ['-e', js]), home: tmpdir() });
    await runner.run('', 'x', true);
    return runner.now() as FixRun;
  };
  assert.deepEqual([(await play(step('join'), step('done'))).state, (await play(step('wsl', 'warn'), step('restart', 'warn'))).state], ['done', 'done']);
  const no = await play(step('agent'), step('ask', 'running'), step('stopped', 'fail', 'No Yes'));
  assert.deepEqual([no.state, no.why, no.setup], ['failed', 'No Yes', true]);
});

test('the app takes a join code only while this PC has no connection, else only the name it has', async () => {
  const { code } = ok(await (await server()).call('/api/machines/joins', {}));
  assert.deepEqual([setupTakes([], code), setupTakes(['box'], code), setupTakes(['box'], 'box'), setupTakes(['box'], 'other'), setupTakes([], 'box')], [true, false, true, false, false]);
  for (const bad of ['', 'cj_short', `${code}/../fix`, `${code}\n`, '../x']) assert.equal(setupTakes([], bad), false, bad);
});

test('a PC set up again on its old row gets every role that is on there set up again, a new one none', async () => {
  const srv = await server();
  const setUp = async (code: string, host: string, steps: Step[], o = {}) => {
    const post = (path: string, body: object, token = '') => fetch(`${srv.base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    const { token } = (await (await post('/api/machines/join', { code, report: { host, os: 'windows', threads: 4, memory_gb: 8, agent: 11 } })).json()) as { token: string };
    return ((await (await post('/api/machines/lend', { steps, done: true, resume: false, update: false, ...o }, token)).json()) as { resumed: string[] }).resumed;
  };
  const code = async (path: string) => ok(await srv.call(path, {})).code as string;
  assert.deepEqual(await setUp(await code('/api/machines/joins'), 'NEW-PC', [step('done')]), []);
  const { machine } = ok(await srv.call('/api/machines', { name: 'old-pc' }));
  ok(await srv.call(`/api/machines/${machine.id}/roles`, { role: 'tools', on: true }, 'PATCH'));
  const again = `/api/machines/${machine.id}/join`;
  assert.deepEqual(await setUp(await code(again), 'OLD-PC', [step('restart', 'warn')]), [], 'not before the restart it waits for');
  assert.ok((await setUp(await code(again), 'OLD-PC', [step('done')])).includes('tools'));
  assert.ok((await setUp(await code(again), 'OLD-PC', [step('done')], { resume: true })).includes('tools'), 'the run at sign-in');
});

test('a restart still to come is remembered when Citadel itself restarts, until setup ends or the machine goes', async () => {
  const root = tmp.path('again');
  let srv = await bootServer({ root });
  const { machine, token } = ok(await srv.call('/api/machines', { name: 'waits' }));
  const at = `/api/machines/${machine.id}`;
  const post = (s: Step) => fetch(`${srv.base}/api/machines/lend`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ steps: [s], done: true, app: true }) });
  const known = async () => ok(await srv.call(`${at}/lend`)).progress?.steps[0].key ?? null;
  await post(step('restart', 'warn'));
  await srv.stop();
  srv = await bootServer({ root });
  try {
    assert.equal(await known(), 'restart');
    await post(step('restart', 'warn'));
    ok(await srv.call(at, undefined, 'DELETE'));
    const next = ok(await srv.call('/api/machines', { name: 'next' }));
    assert.equal(next.machine.id, machine.id, 'ids are reused');
    assert.equal(await known(), null);
  } finally {
    await srv.stop();
  }
});

test('it is offered to a PC with no connection, and not by an app that has none of this', () => {
  assert.equal(setupState(null, none)?.at, 'offer');
  assert.equal(setupState(null, { names: [], steadyFor: min }), null);
  assert.equal(setupState(null, box), null, 'connected to a computer that is not on your list');
  assert.equal(setupState(row({ online: false }), none), null, 'someone else’s');
  assert.equal(setupState(row({ online: true }), none), null, 'connected from inside WSL');
});

test('it runs, and says why Windows asks while it does', () => {
  const s = setupState(null, { ...none, fix: run('running', [step('reach'), step('node'), step('join'), step('agent'), step('ask', 'running', 'Windows is asking')]) })!;
  assert.deepEqual([s.at, setupWords(s, null).line, setupWords(s, null).why], ['run', '4 of 7 done', 'Windows is asking']);
  assert.equal(setupState(null, { ...none, fix: run('done', [step('done')]) })?.at, 'run', 'its row is not here yet: no second Set up this PC');
  assert.equal(setupState(row(), { ...box, fix: run('done', [step('done')]) }), null);
});

test('a No stays until a later setup ends well', () => {
  const pc = { ...box, fix: run('failed', [step('agent')], 'No Yes') };
  const s = setupState(row(), pc, lend([step('stopped', 'fail', 'No Yes')]))!;
  assert.deepEqual([s.at, setupWords(s, row()).why, setupWords(s, row()).line], ['failed', 'No Yes', 'This PC is connected']);
  assert.equal(setupState(row(), pc, lend([step('done')])), null);
  // The app was closed and opened since: Citadel remembers, a paste's own trouble aside.
  assert.deepEqual([setupState(row(), box, lend([step('stopped', 'fail', 'No Yes')], { app: true }))?.why, setupState(row(), box, lend([step('stopped', 'fail', 'No Yes')]))], ['No Yes', null]);
  // It failed before it had a connection: what Citadel remembers is an older setup's, and hides nothing.
  for (const old of [step('done'), step('restart', 'warn')]) assert.equal(setupState(row({ online: false }), { ...pc, names: [] }, lend([old], { at: Date.now() - 30 * min }))?.why, 'No Yes', old.key);
});

test('the restart waits until Windows has started again, then the run at sign-in shows, wherever it was started', () => {
  const waits = lend([step('restart', 'warn')], { at: Date.now() - 30 * min });
  assert.equal(setupState(row(), box, waits)?.at, 'restart', 'the app itself was started again: Citadel remembers');
  assert.equal(setupState(row(), { ...box, fix: run('done', [step('restart', 'warn')]) })?.at, 'restart', 'Citadel forgot: the app remembers');
  assert.equal(setupState(row(), { ...box, upFor: 8 * min }, waits)?.at, 'carry', 'Tailscale is slow');
  assert.equal(setupState(row(), { ...box, upFor: 20 * min, steadyFor: min }, waits)?.at, 'carry', 'signed in only now');
  assert.match(setupState(row(), { ...box, upFor: 20 * min }, waits)?.why ?? '', /didn’t carry on after the restart/, 'it never spoke');
  const going = lend([step('reach'), step('node'), step('join'), step('agent', 'running')], { done: false, resume: true });
  assert.equal(setupWords(setupState(row(), box, going)!, row()).line, '3 of 7 done');
  assert.equal(setupState(row(), box, lend([step('stopped', 'fail', 'No room')], { resume: true }))?.why, 'No room');
  assert.equal(setupState(row(), box, lend([step('stopped', 'fail')])), null, 'a paste’s own trouble is the page’s to show');
  assert.equal(setupState(row(), box, { ...going, resume: false }), null);
});

test('the card and the tray both say it, and a PC at work can still be paused', async () => {
  const { standing } = await import('../public/this-computer.js');
  const s = standing(null, null, none);
  assert.deepEqual([s.word, s.setup?.at, s.pause], ['Not connected yet', 'offer', null]);
  assert.equal(standing(null, null, { names: [], steadyFor: min }).setup, undefined);
  assert.equal(standing(row(), null, box, lend([step('restart', 'warn')])).word, 'Almost there');
});
