// The desktop app's Fix it (#3036): how it runs Citadel's script and reads its steps, and when the page offers it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { FixRun } from '../public/types/desktop.js';

const { connectScript } = createRequire(import.meta.url)('../desktop/connect-script.cjs');
const home = mkdtempSync(join(tmpdir(), 'desktop-fix-'));
after(() => rmSync(home, { recursive: true, force: true }));

const SCRIPT = "$CitadelUrl = 'https://citadel.example'";
const answer =
  (text: string, status = 200) =>
  async () =>
    new Response(text, { status });
/** A run whose "PowerShell" is a node process that reads the script and prints `out`. */
async function run(out: string[], o: { get?: () => Promise<Response>; limitMs?: number; exe?: string; hang?: boolean } = {}) {
  const seen: FixRun[] = [];
  const js = `process.stdin.resume().on('end', () => { console.log(${JSON.stringify(out.join('\n'))}); ${o.hang ? 'setInterval(() => {}, 1000)' : ''} })`;
  const fixer = connectScript({ get: o.get ?? answer(SCRIPT), changed: (r: FixRun) => seen.push(r), start: () => spawn(o.exe ?? process.execPath, ['-e', js]), home, limitMs: o.limitMs });
  const started = await fixer.run('box', 'https://citadel.example/api/connection/box/fix');
  return { fixer, seen, started, end: fixer.now() as FixRun };
}
const step = (key: string, state: string, text = key) => `CITADEL-STEP ${JSON.stringify({ key, state, text })}`;

test('words on the error stream never run into a step', async () => {
  const js = `process.stdin.resume().on('end', () => { process.stderr.write('curl: (22) no newline'); setTimeout(() => console.log(${JSON.stringify(step('done', 'ok'))}), 200) })`;
  const fixer = connectScript({ get: answer(SCRIPT), changed: () => {}, start: () => spawn(process.execPath, ['-e', js]), home });
  await fixer.run('box', 'https://citadel.example/api/connection/box/fix');
  assert.equal(fixer.now().state, 'done');
});

test('each step is said as it comes, and it is done only when the script says so', async () => {
  const { seen, end } = await run([step('fresh', 'running'), 'curl noise', step('fresh', 'ok'), step('agent', 'ok'), step('done', 'ok')]);
  assert.equal(end.state, 'done');
  assert.deepEqual(
    end.steps.map((s) => `${s.key} ${s.state}`),
    ['fresh ok', 'agent ok', 'done ok'],
  );
  assert.deepEqual([seen[0].state, seen[0].steps.length], ['running', 0]);
  assert.equal((await run([step('agent', 'ok')])).end.why, 'It stopped part way without saying why.');
  assert.equal((await run([step('fresh', 'ok'), step('stopped', 'fail', 'No room')])).end.why, 'No room');
});

test('what is not the script is never run, and each failure is said in plain words', async () => {
  const never = { exe: '/nonexistent' };
  assert.match((await run([], { ...never, get: answer('<!doctype html>') })).end.why, /something else than the script/);
  assert.match((await run([], { ...never, get: answer('', 502) })).end.why, /^Citadel answered 502\. Try again/);
  assert.match((await run([], { ...never, get: async () => Promise.reject(new Error('net::ERR')) })).end.why, /^Citadel didn’t answer/);
  assert.match((await run([], never)).end.why, /PowerShell didn’t start/);
  assert.match((await run([], { hang: true, limitMs: 500 })).end.why, /more than 10 minutes/);
});

test('one run at a time', async () => {
  let go = (_: Response) => {};
  const fixer = connectScript({ get: () => new Promise<Response>((r) => (go = r)), changed: () => {}, home });
  const first = fixer.run('box', 'x');
  assert.equal(await fixer.run('box', 'x'), false);
  go(new Response('', { status: 503 }));
  assert.equal(await first, true);
});

test("the log is the end of the connection's own, then the run's, with no token in it", async () => {
  mkdirSync(join(home, 'coordinator-agent'), { recursive: true });
  const token = `ccm_7_${'a'.repeat(43)}`;
  writeFileSync(join(home, 'coordinator-agent', 'machine-agent-box.log'), `${'old line\n'.repeat(5000)}stopped with ${token}\n`);
  const { fixer } = await run([`task ${token}`, step('stopped', 'fail', 'No room')]);
  const log = (await fixer.log('box')) as string;
  assert.match(log, /stopped with ccm_…\n\nFix it:\ntask ccm_…\nNo room$/);
  assert.doesNotMatch(log, /aaaa/);
  assert.ok(log.split('\n').length < 50);
  assert.equal(await fixer.log('other'), 'It has no log yet.');
});

test('the page offers Fix it once a retry has failed, not before, nor for an app that has none', async () => {
  const { connectionOf, fixState } = await import('../public/this-computer-fix.js');
  const min = 60_000;
  const m = { name: 'box' };
  const pc = { names: ['box'], steadyFor: 60 * min };
  const gone = (ago: number) => ({ gone: true, seen: Date.now() - ago });
  assert.equal(fixState(m, pc, gone(2 * min)), 'wait');
  assert.equal(fixState(m, pc, gone(6 * min)), 'offer');
  // Just awake, or just back on the network: its own retry comes first, however long ago it was heard from.
  assert.equal(fixState(m, { ...pc, steadyFor: min }, gone(600 * min)), 'wait');
  assert.equal(fixState(m, { names: ['box'] }, gone(60 * min)), null);
  assert.equal(fixState(m, { names: [], steadyFor: 60 * min }, gone(60 * min)), null);
  assert.equal(fixState(m, pc, { gone: false, seen: 0 }), null);
  const fix = (state: FixRun['state'], ago = 0): FixRun => ({ name: 'box', state, steps: [], why: 'No room', at: state === 'running' ? 0 : Date.now() - ago });
  const at = (f: FixRun, is: { gone: boolean; seen: number }) => fixState(m, { ...pc, fix: f }, is);
  assert.deepEqual([at(fix('running'), gone(0)), at(fix('running'), { gone: false, seen: 0 }), at(fix('done'), gone(9 * min)), at(fix('done'), { gone: false, seen: 0 })], ['run', 'run', 'run', 'again']);
  assert.deepEqual([at(fix('done', 2 * min), { gone: false, seen: 0 }), at(fix('done', 6 * min), gone(6 * min)), at(fix('failed'), gone(9 * min)), at(fix('failed'), { gone: false, seen: 0 })], [null, 'offer', 'failed', null]);
  assert.equal(at({ ...fix('failed'), name: 'other' }, gone(9 * min)), 'offer');
  // It came back by itself after the failure, then dropped again: a new time, with its own retry first.
  assert.equal(at(fix('failed', 60 * min), gone(2 * min)), 'wait');
  // Renamed in Citadel since it joined; with two connections there is no telling which it is.
  assert.equal(connectionOf({ name: 'new' }, { names: ['old'] }), 'old');
  assert.equal(connectionOf({ name: 'new' }, { names: ['old', 'older'] }), null);
});

test("Fix it's failure reaches the card and the tray in its own words", async () => {
  const { standing } = await import('../public/this-computer.js');
  type Row = NonNullable<Parameters<typeof standing>[0]>;
  const m = { id: 1, name: 'box', owner_id: 1, online: false, roles: [], paused: null, last_seen_at: 1 } as Partial<Row> as Row;
  const pc = { names: ['box'], steadyFor: 1e9, fix: { name: 'box', state: 'failed' as const, steps: [], why: 'No room', at: 2 } };
  const s = standing(m, null, pc);
  assert.deepEqual([s.word, s.why, s.fix], ['Fix it didn’t work', 'No room', true]);
  assert.equal(standing(m, null, { names: ['box'] }).fix, undefined);
  // Just fixed, it says so before what else the PC needs.
  const asks = standing(m, null, { ...pc, fix: { ...pc.fix, state: 'running', steps: [{ key: 'ask', state: 'running', text: 'Windows is asking for a Yes' }] } });
  assert.equal(asks.line, 'Windows is asking for a Yes', 'why Windows asks is on the card while it does');
  const back = standing({ ...m, online: true, roles: [{ role: 'turns', on: true }] as Row['roles'] }, null, { ...pc, fix: { ...pc.fix, state: 'done', at: Date.now() } });
  assert.deepEqual([back.word, back.tone], ['Connected again', 'ok']);
  // Paused, or with its minions' worker still here, a broken connection is still offered Fix it.
  const old = { names: ['box'], steadyFor: 1e9 };
  const paused = standing({ ...m, paused: ['ci'], paused_until: null }, null, old);
  assert.deepEqual([paused.word, paused.fix], ['Not connected', true]);
  const partly = standing({ ...m, worker: { here: true } as Row['worker'] }, null, old);
  assert.deepEqual([partly.word, partly.fix], ['Partly connected', true]);
  // Below Citadel's own address, as the page's calls are: citadel.zip/c/api, not citadel.zip/api.
  assert.match(readFileSync(new URL('../desktop/main.cjs', import.meta.url), 'utf8'), /new URL\(`api\/connection\/\$\{name\}\/fix`, START/);
});
