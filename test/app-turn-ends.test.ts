// How an app's turn ends when the agent, or something it left behind, doesn't go as it should (#3160): a stop always
// ends it, a reply that was out is an end, a steer the agent took is never lost in silence, and `end` means the
// session is free.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Contraptions } from '../src/contraptions.ts';
import type { ClaudePlaces } from '../src/contraption-turns.ts';
import { Store } from '../src/db.ts';
import { tempRoot, testPins, until } from './helpers.ts';

const tmp = tempRoot('app-turn-ends-');
after(() => tmp.teardown());
const root = tmp.dir;
const data = join(root, 'data');
process.env.DATA_DIR = data;
testPins(data);
const { ContraptionTurns, parseTurn } = await import('../src/contraption-turns.ts');

// claude -p that runs its prompt as JS: text() and done() print a reply and its result, take() waits for the next steer.
const fake = join(root, 'claude');
mkdirSync(root, { recursive: true });
writeFileSync(
  fake,
  `#!${process.execPath}
const fs = require('node:fs'), cp = require('node:child_process');
if (!process.argv.includes('--session-id') && !process.argv.includes('--resume')) { console.log('2.1.330 (Claude Code)'); process.exit(0); }
const out = (o) => fs.writeSync(1, JSON.stringify(o) + '\\n');
const queue = []; let wake;
require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => { queue.push(JSON.parse(l)); wake?.(); });
const take = async () => { while (!queue.length) await new Promise((r) => (wake = r)); const m = queue.shift(); out({ ...m, isReplay: true, parent_tool_use_id: null }); return m.message.content.map((b) => b.text).join(''); };
const text = (id, text) => out({ type: 'assistant', message: { id, content: [{ type: 'text', text }] } });
const done = (x = {}) => out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', usage: { input_tokens: 1, output_tokens: 1 }, ...x });
const seen = (f) => new Promise((r) => { const t = setInterval(() => fs.existsSync(f) && r(clearInterval(t)), 10); });
const forever = () => new Promise(() => setInterval(() => {}, 1e6));
take().then((p) => new (async () => {}).constructor('fs', 'cp', 'take', 'text', 'done', 'seen', 'forever', p)(fs, cp, take, text, done, seen, forever));
`,
);
chmodSync(fake, 0o755);

const store = new Store(join(data, 'coordinator.db'));
const contraptions = new Contraptions(store, 's'.repeat(40), join(root, 'keys'));
const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true, server_login: true });
const scheme = store.listProjects()[0] ?? store.createProject('S', null);
const app = contraptions.register({ name: 'app', title: 'App', port: 9101, icon: null, home_scheme: scheme.id, open_paths: '[]', default_model: 'haiku', turn_cap: null });
store.setContraptionUser(app.id, cara.id, true, cara.id);
const places: ClaudePlaces = {
  place: () => ({ host: true }),
  codexPlace: () => null,
  expire: () => ({ next: null }),
  configDirs: () => [],
  limitedView: (_u: number, _n: number, resetAt: number) => ({ next: null, resetAt }),
};
const turns = new ContraptionTurns(store, contraptions, places, { dataDir: data, claudeBin: fake, env: { PATH: process.env.PATH, HOME: homedir(), CLAUDE_CONFIG_DIR: join(root, 'claude-config') } });

type Data = { turn: number; code?: string; id?: string };
function go(session: string, prompt: string, body: object = {}, on: (event: string) => void = () => {}, person = cara.id) {
  const events: { event: string; data: Data }[] = [];
  const over = turns.run(app, parseTurn({ person, session, prompt, ...body }, app), (event, d) => {
    events.push({ event, data: d as Data });
    on(event);
  });
  const seen = (event: string) => until(event, () => events.find((e) => e.event === event));
  const last = () => `${events.at(-1)!.event} ${events.at(-1)!.data.code ?? ''}`.trim();
  return { events, over, seen, last };
}
/** A child of the agent's that holds its output open and ignores SIGTERM; its pid goes to `file`. */
const holder = (file: string) => `cp.spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});require('fs').writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1e6)", ${JSON.stringify(file)}], { stdio: ['ignore', 'inherit', 'inherit'] });`;
const running = (pid: number) => {
  try {
    return !/^\S+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
};

test('Stop ends the turn, and what the agent started, when a child of it holds on', async () => {
  const file = join(root, 'held.pid');
  const t = go('stop', `${holder(file)} await forever()`);
  const pid = Number(await until('the child', () => existsSync(file) && readFileSync(file, 'utf8')));
  assert.ok(turns.cancel(app.id, (await t.seen('start')).data.turn));
  await until('the end', () => t.events.some((e) => e.event === 'error'));
  await t.over;
  assert.equal(t.last(), 'error canceled');
  await until('the child is gone', () => !running(pid));
});

test('the time limit ends a turn whose agent is gone but left its output open, and a whole reply is an end', async () => {
  const file = join(root, 'left.pid');
  const t = go('left', `${holder(file)} text('m', 'All done.'); done(); await seen(${JSON.stringify(file)}); process.exit(0)`, { timeoutSec: 5 });
  await t.over;
  const pid = Number(readFileSync(file, 'utf8'));
  process.kill(pid, 'SIGKILL'); // the agent was long gone, so nothing says its group is still its own
  assert.equal(t.last(), 'end');
});

test('a reply that was out before the time limit is an end, however slow the agent is to go', async () => {
  const t = go('slow', `text('m', 'All done.'); done(); await forever()`, { timeoutSec: 5 }); // room for a slow start
  await t.over;
  assert.equal(t.last(), 'end');
  const unanswered = go('slow', `text('m', 'Half'); await forever()`, { timeoutSec: 1 });
  await unanswered.over;
  assert.equal(unanswered.last(), 'error timeout');
});

test('an agent that dies answering a steer it took ends in an error, not as answered', async () => {
  for (const [how, code] of [
    [`process.kill(process.pid, 'SIGTERM'); await forever()`, 'interrupted'],
    ['process.exit(3)', 'failed'],
  ]) {
    const sentIt = join(root, `sent-${code}`);
    const t = go(`steer-${code}`, `text('m', 'First.'); await seen(${JSON.stringify(sentIt)}); done(); await take(); text('n', 'Half of the sec'); ${how}`);
    const turn = (await t.seen('start')).data.turn;
    await t.seen('text');
    const sent = turns.steer(app.id, turn, cara.id, 'and the second thing?');
    writeFileSync(sentIt, '');
    await t.over;
    assert.ok(sent && sent !== 'other_person' && sent.steered);
    assert.ok(t.events.some((e) => e.event === 'taken'));
    assert.equal(t.last(), `error ${code}`);
  }
});

test('a kept turn says end only once its session is free', async () => {
  const next: ReturnType<typeof go>[] = [];
  const t = go('kept', `text('m', 'x'.repeat(2e5)); done(); process.exit(0)`, { keep: true }, (event) => {
    if (event === 'end') setImmediate(() => next.push(go('kept', 'done(); process.exit(0)')));
  });
  await t.over;
  const second = await until('the next turn', () => next[0]);
  await second.over;
  assert.equal(second.last(), 'end');
});

test("removing a person mid-turn still clears the turn's folder", async () => {
  const zed = store.createUser({ name: 'Zed', login: 'zed' });
  store.setContraptionUser(app.id, zed.id, true, cara.id);
  const file = join(root, 'removed');
  const t = go('gone', `text('m', 'hi'); await seen(${JSON.stringify(file)}); done(); process.exit(0)`, { system: 'SECRET' }, undefined, zed.id);
  const { turn } = (await t.seen('start')).data;
  await t.seen('text');
  store.deleteUser(zed.id, cara.id);
  writeFileSync(file, '');
  await t.over;
  assert.equal(existsSync(join(data, 'run', 'contraption-turns', String(turn))), false);
});

test('a steer sent before or while the turn moves to another account reaches the next agent', async () => {
  let moved = false;
  let letGo = () => {};
  const at = (hold: Promise<void> | null) => ({ host: false as const, container: 'c', configDir: join(root, 'vol'), home: root, turnsDir: join(root, 'rt'), env: { HOME: homedir(), CLAUDE_CONFIG_DIR: join(root, 'vol') }, ensure: async () => void (await hold) });
  const podman = join(root, 'podman');
  writeFileSync(podman, `#!/bin/sh\nshift\nwhile [ "$1" != c ]; do case "$1" in -w) cd "$2"; shift;; -e) export "$2" 2>/dev/null; shift;; esac; shift; done\nshift\nexec "$@"\n`);
  chmodSync(podman, 0o755);
  const hold = new Promise<void>((r) => (letGo = r));
  let ensured = 0;
  const two: ClaudePlaces = {
    ...places,
    place: () => ({
      ...at(null),
      ensure: async () => {
        if (++ensured > 1) {
          moved = true;
          await hold;
        }
      },
    }),
    limitedView: (_u: number, _n: number, resetAt: number) => ({ next: { n: 2, label: 'b' }, resetAt }),
  } as ClaudePlaces;
  const t2 = new ContraptionTurns(store, contraptions, two, { dataDir: data, claudeBin: fake, podman, env: { PATH: process.env.PATH, HOME: homedir() } });
  const flag = join(root, 'limited');
  const events: { event: string; data: Data }[] = [];
  const prompt = `if (!fs.existsSync(${JSON.stringify(flag)})) { fs.writeFileSync(${JSON.stringify(flag)}, ''); await seen(${JSON.stringify(join(root, 'early'))}); done({ is_error: true, result: "You've hit your 5-hour limit · resets 3pm" }); process.exit(1); } text('n', await take()); text('o', await take()); done(); process.exit(0)`;
  const over = t2.run(app, parseTurn({ person: cara.id, session: 'moves', prompt }, app), (event, d) => events.push({ event, data: d as Data }));
  await until('start', () => events[0]);
  t2.steer(app.id, events[0].data.turn, cara.id, 'before the move');
  writeFileSync(join(root, 'early'), '');
  await until('the move', () => moved);
  const sent = t2.steer(app.id, events[0].data.turn, cara.id, 'one more thing');
  letGo();
  await over;
  assert.ok(sent && sent !== 'other_person' && sent.steered, JSON.stringify(sent));
  assert.deepEqual(
    events.map((e) => e.event),
    ['start', 'taken', 'text', 'taken', 'text', 'end'],
  );
});

// Citadel's own restart (#3164): the server cuts every stream right after restarting() returns, so what an app hears and
// what is kept must be there by then, whatever its turn was doing.
test('a restart ends every turn at once, each with what became of it', async () => {
  const outcome = (t: ReturnType<typeof go>) => store.getContraptionTurn(t.events[0].data.turn)?.outcome;
  const cut = go('r-cut', `text('m', 'Half'); await forever()`);
  const fresh = go('r-fresh', `text('m', 'Half'); await forever()`, { fresh: true });
  const whole = go('r-whole', `text('m', 'All done.'); done(); await forever()`);
  const stopped = go('r-stopped', `process.on('SIGTERM', () => {}); text('m', 'Half'); await forever()`);
  const refused = go('r-refused', `text('m', 'Half'); fs.writeSync(1, JSON.stringify({ type: 'system', subtype: 'model_refusal_no_fallback', original_model: 'claude-opus-5-6', api_refusal_category: 'cyber' }) + '\\n'); done({ is_error: true, stop_reason: 'refusal' }); await forever()`);
  const steered = go('r-steered', `text('m', 'First.'); await take(); done(); await take(); text('n', 'Half of the sec'); await forever()`);
  await Promise.all([cut, fresh, whole, stopped, refused, steered].map((t) => t.seen('text')));
  for (const words of ['one', 'two']) turns.steer(app.id, steered.events[0].data.turn, cara.id, words);
  await until('the second steer to be answered', () => steered.events.filter((e) => e.event === 'text').length === 2);
  for (const t of [whole, refused]) await until('its result to be in', () => turns['live'].get(t.events[0].data.turn)?.replied);
  turns.cancel(app.id, stopped.events[0].data.turn);
  const setUp = go('r-set-up', `await forever()`); // its agent hasn't started: nothing of it is in the session
  assert.deepEqual(setUp.events, []);
  let open = () => {};
  const hold = { count: 1, open: new Promise<void>((r) => (open = r)), release: () => {} };
  turns['holds'].set(app.id, hold); // its service is restarting
  const held = go('r-held', `await forever()`);
  turns.stopping = true;
  turns.restarting();
  const last = (t: ReturnType<typeof go>) => [t.last(), (t.events.at(-1)!.data as { retry?: boolean }).retry];
  try {
    assert.deepEqual(last(cut), ['error interrupted', true]);
    assert.deepEqual(last(fresh), ['error interrupted', false]);
    assert.deepEqual(last(whole), ['end', undefined]);
    assert.deepEqual(last(stopped), ['error canceled', undefined]);
    assert.deepEqual(last(refused), ['error refused', undefined], 'never a retry: the words would be refused again');
    assert.equal(outcome(refused), 'refused');
    assert.deepEqual(last(steered), ['error interrupted', true]);
    assert.equal(store.getContraptionTurn(steered.events[0].data.turn)?.input_tokens, 1, 'what it had used is kept');
    assert.deepEqual(last(setUp), ['error interrupted', false]);
    assert.deepEqual(last(held), ['error interrupted', false]);
    assert.deepEqual([cut, fresh, whole, stopped].map(outcome), ['interrupted', 'interrupted', 'end', 'canceled']);
    turns['holds'].delete(app.id);
    const late = go('r-late', `await forever()`);
    assert.deepEqual(last(late), ['error interrupted', false], 'one asked for from here on is told too');
    open();
    const all = [cut, fresh, whole, stopped, refused, steered, setUp, held, late];
    const said = all.map((t) => t.events.length);
    await Promise.all(all.map((t) => t.over));
    assert.deepEqual(
      all.map((t) => t.events.length),
      said,
      'nothing follows the last event',
    );
    assert.deepEqual([cut, fresh, whole, stopped].map(outcome), ['interrupted', 'interrupted', 'end', 'canceled'], 'the agent going changes nothing');
  } finally {
    turns.down = turns.stopping = false;
  }
  // The mark is kept: cut again before a turn ends, the session offers no retry.
  const again = go('r-cut', `text('m', 'Half'); await forever()`);
  await again.seen('text');
  turns.restarting();
  turns.down = false;
  assert.deepEqual(last(again), ['error interrupted', false]);
  await again.over;
});
