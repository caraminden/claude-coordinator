// The desktop app's Set up this PC (#3038): how a run ends, what the app takes from the page, and what the card says at each point.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { JOIN_CODE } from '../src/machine-join.ts';
import type { MachineRow } from '../public/types.js';
import type { FixRun } from '../public/types/desktop.js';

const { connectScript } = createRequire(import.meta.url)('../desktop/connect-script.cjs');
const { setupState, setupWords } = await import('../public/this-computer-setup.js');
const min = 60_000;
type Step = FixRun['steps'][number];
const step = (key: string, state: Step['state'] = 'ok', text = key): Step => ({ key, state, text });
const run = (state: FixRun['state'], steps: Step[] = [], why = ''): FixRun => ({ name: '', setup: true, state, steps, why, at: Date.now() });
const lend = (steps: Step[], o = {}) => ({ steps, done: true, resume: false, update: false, at: Date.now(), ...o });
const row = (more: Partial<MachineRow> = {}) => ({ id: 1, name: 'box', owner_id: 1, online: true, roles: [], paused: null, ...more }) as MachineRow;
const none = { names: [], upFor: 60 * min };
const box = { names: ['box'], upFor: 60 * min };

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

test('the app takes a join code only while this PC has no connection, else only the name it has', () => {
  const main = readFileSync(new URL('../desktop/main.cjs', import.meta.url), 'utf8');
  assert.ok(main.includes(`const JOIN_CODE = ${JOIN_CODE};`), 'the same code as the server makes');
  assert.match(main, /const \{ names \} = await readPc\(true\);\n\s*if \(!\(names\.length \? names\.includes\(who\) : JOIN_CODE\.test\(who\)\)\) return false;/);
});

test('it is offered to a PC with no connection, and not by an app that has none of this', () => {
  assert.equal(setupState(null, none)?.at, 'offer');
  assert.equal(setupState(null, { names: [] }), null);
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
});

test('the restart waits until Windows has started again, then the run at sign-in shows, wherever it was started', () => {
  const waits = lend([step('restart', 'warn')], { at: Date.now() - 30 * min });
  assert.equal(setupState(row(), box, waits)?.at, 'restart', 'the app itself was started again: Citadel remembers');
  assert.equal(setupState(row(), { ...box, fix: run('done', [step('restart', 'warn')]) })?.at, 'restart', 'Citadel forgot: the app remembers');
  assert.equal(setupState(row(), { ...box, upFor: min }, waits)?.at, 'carry');
  assert.equal(setupState(row(), { ...box, upFor: 10 * min }, waits), null, 'it never spoke: nothing to claim');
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
  assert.equal(standing(null, null, { names: [] }).setup, undefined);
  assert.equal(standing(row(), null, box, lend([step('restart', 'warn')])).word, 'Almost there');
});
