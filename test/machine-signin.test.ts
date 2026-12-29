// Signing a computer in to Claude from any browser (#3025): the server's rules on a clock of the test's
// (src/worker-signin.ts), then the computer's program running its real script against a fake claude, then both together
// over the real server. Real podman, a real worker image and Anthropic are not in it.
import assert from 'node:assert/strict';
import { utimesSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { accountDir, ACCOUNTS, Worker } from '../public/machine-worker.mjs';
import { WorkerAgent } from '../public/worker-agent.mjs';
import { TOO_LONG, WorkerSignIns } from '../src/worker-signin.ts';
import { bootServer, holds, ok, tempRoot, until } from './helpers.ts';
import { BLANKED, signInPod } from './worker-signin-pod.ts';

const tmp = tempRoot('machine-signin-');
after(() => tmp.teardown());
let n = 0;

const LINK = 'https://claude.com/cai/oauth/authorize?code=true&state=abc';
const PRINTED = `Opening browser\nvisit: ${LINK}\nPaste code here > `;
const MIN = 60_000;

/** The server's side alone, on machine 7. */
function rules() {
  const at = { now: 1_000_000, seen: 1_000_000 };
  const s = new WorkerSignIns(() => at.now);
  const say = (over: Record<string, unknown> = {}) => s.heard(7, { id: s.view(7)?.id, out: PRINTED, coded: false, exit: null, there: null, ...over });
  const pass = (ms: number, here = true) => {
    at.now += ms;
    if (here) at.seen = at.now;
    s.tick(() => at.seen);
  };
  const toLink = () => {
    const id = s.start(7, 2).id;
    say();
    return id;
  };
  return { s, say, pass, toLink, step: () => s.view(7)?.step, why: () => s.view(7)?.why ?? '' };
}

test('a sign-in goes from its start to its link, the code and signed in; the row never shows the link or the code', () => {
  const t = rules();
  const { id } = t.s.start(7, 2);
  assert.deepEqual(t.s.ask(7), { id, n: 2 });
  assert.equal(t.s.link(7), null);
  t.say({ out: `visit: ${LINK.slice(0, 40)}` });
  assert.equal(t.step(), 'starting', 'half a link is not one');
  t.say();
  assert.equal(t.step(), 'link');
  assert.deepEqual(t.s.link(7), { id, url: LINK });
  assert.doesNotMatch(JSON.stringify(t.s.view(7)), /https/);
  t.s.code(7, id, 'the-code');
  assert.equal(t.step(), 'checking');
  assert.deepEqual(t.s.ask(7), { id, n: 2, code: 'the-code' });
  assert.doesNotMatch(JSON.stringify(t.s.view(7)), /the-code/);
  assert.throws(() => t.s.code(7, id, 'again'), /already being checked/);
  t.say({ coded: true });
  assert.deepEqual(t.s.ask(7), { id, n: 2 }, 'handed over once, then kept nowhere');
  t.say({ coded: true, exit: 0, there: true });
  assert.equal(t.step(), 'done');
  assert.equal(t.s.ask(7), null, 'the computer has nothing left to run');
  t.pass(MIN + 1);
  assert.equal(t.s.view(7), null);
});

test('two clicks at once share one sign-in; another account waits its turn', () => {
  const t = rules();
  const { id } = t.s.start(7, 2);
  assert.equal(t.s.start(7, 2).id, id);
  assert.throws(() => t.s.start(7, 1), /Account 2 is being signed in there/);
  assert.throws(() => t.s.start(8, 9), /numbered 1 to 3/);
  assert.throws(() => t.s.start(8, 1.5), /numbered 1 to 3/);
});

test('a wrong code says so in plain words, any other end what Claude Code said, and starting again gives a new sign-in that a late code cannot reach', () => {
  const t = rules();
  const old = t.toLink();
  t.s.code(7, old, 'bad');
  t.say({ coded: true, out: `${PRINTED}[code]\nLogin failed: status code 400\n`, exit: 1 });
  assert.equal(t.step(), 'failed');
  assert.match(t.why(), /^Anthropic didn't take that code/);
  const other = t.toLink();
  t.s.code(7, other, 'fine');
  t.say({ coded: true, out: `${PRINTED}[code]\nLogin failed: disk full\n`, exit: 1 });
  assert.match(t.why(), /^The code didn't work\. It said: Login failed: disk full/);
  assert.throws(() => t.s.code(7, old, 'late'), /has ended/);
  const next = t.toLink();
  assert.notEqual(next, old);
  assert.throws(() => t.s.code(7, old, 'late'), /has ended/);
  assert.equal(t.step(), 'link', 'the new one is untouched');
});

test('no link, a link nobody uses, no answer to the code: each ends with why, and the computer is told to stop', () => {
  const t = rules();
  t.s.start(7, 1);
  t.say({ out: '' });
  t.pass(2 * MIN);
  assert.equal(t.step(), 'starting');
  t.pass(1);
  assert.equal(t.why(), TOO_LONG.starting);
  assert.equal(t.s.ask(7), null);
  t.toLink();
  t.pass(10 * MIN + 1);
  assert.equal(t.why(), TOO_LONG.link);
  assert.equal(t.s.ask(7), null);
  t.s.code(7, t.toLink(), 'x');
  t.pass(90_001);
  assert.equal(t.why(), TOO_LONG.checking);
  assert.equal(t.s.ask(7), null);
  t.pass(10 * MIN + 1);
  assert.equal(t.s.view(7), null, 'and leaves the row in the end');
});

test('a computer that drops out or whose worker restarts ends its sign-in; a short gap does not', () => {
  const t = rules();
  t.toLink();
  t.pass(30_000, false);
  assert.equal(t.step(), 'link');
  t.pass(1, false);
  assert.match(t.why(), /went offline/);
  t.toLink();
  t.s.heard(7, null);
  assert.match(t.why(), /restarted during the sign-in/);
  t.s.start(7, 1);
  t.s.heard(7, null);
  assert.equal(t.step(), 'starting', 'one it has not been told of yet is no restart');
});

test('a restart of Citadel mid sign-in says so once it hears from that computer, and has it stopped', () => {
  for (const [exit, step] of [
    [null, 'failed'],
    [1, 'failed'],
    [0, 'done'],
  ] as const) {
    const t = rules();
    t.s.heard(7, { id: 'before', n: 2, out: PRINTED, coded: false, exit, there: exit === 0 });
    assert.deepEqual([t.step(), t.s.view(7)?.n, t.s.ask(7)], [step, 2, null]);
  }
  const t = rules();
  t.s.heard(7, null);
  t.toLink();
  t.s.cancel(7, t.s.view(7)?.id);
  t.s.heard(7, { id: 'cancelled', n: 2, out: '', exit: null });
  assert.equal(t.s.view(7), null, 'one being stopped after a cancel is no restart');
});

test('one that stopped early, or says it finished and left no login, is not signed in', () => {
  const t = rules();
  t.s.start(7, 1);
  t.say({ out: 'no such image', exit: 125 });
  assert.match(t.why(), /before it showed a link\. It said: no such image/);
  t.toLink();
  t.say({ exit: 1 });
  assert.match(t.why(), /before a code was pasted/);
  t.s.code(7, t.toLink(), 'x');
  t.say({ exit: 0, there: false });
  assert.match(t.why(), /holds no sign-in/);
});

/** The computer's program with its stand-in podman, told things as each reply from Citadel would. */
function computer() {
  const pod = signInPod(tmp.path(`pc-${++n}`));
  const log: string[] = [];
  const agent = new WorkerAgent({ config: { root: tmp.path(`w-${n}`), image: 'img', workers: 2, threads: 4, memory_gb: 8, disk_gb: 60 }, appUrl: 'http://127.0.0.1:9', token: 't', Worker, accounts: { ACCOUNTS, accountDir }, run: pod.run, spawn: pod.spawn, log: (...a) => void log.push(a.join(' ')) });
  const said = () => (agent.signin ? agent.masked(agent.signin) : '');
  const link = async (id: string, account = 1) => {
    agent.keepSignIn({ id, n: account });
    await until('the link', () => said().includes(LINK) && said().includes('Paste code'));
  };
  return { pod, agent, log, said, link };
}
const gone = (pod: ReturnType<typeof signInPod>) => until('claude to end', () => !pod.alive());

test("the computer signs an account in, in that account's own folder, and nothing it says holds the code", async () => {
  const { pod, agent, log, said, link } = computer();
  pod.put('.claude/.credentials.json', 'account one');
  await link('a', 2);
  assert.ok(pod.runs[0].includes('CLAUDE_CONFIG_DIR=/home/worker/.claude-2'));
  assert.ok(pod.runs[0].includes('citadel-worker-home:/home/worker:U'));
  assert.equal(pod.runs[0][pod.runs[0].indexOf('--stop-signal') + 1], 'SIGTERM', "the image's own signal would skip putting the old login back");
  agent.keepSignIn({ id: 'a', n: 2, code: 'good-code' });
  await until('its end', () => agent.signin?.exit === 0);
  assert.equal(agent.signin!.there, true);
  assert.equal(pod.file('.claude-2/.credentials.json'), 'new login');
  assert.equal(pod.file('.claude/.credentials.json'), 'account one');
  const slot = agent.worker.signedIn.slots?.at(-1);
  assert.deepEqual([slot?.n, slot?.org], [2, 'org-new'], 'what the page shows is read again at once');
  assert.match(said(), /\[code\]/);
  assert.doesNotMatch(said() + log.join(), /good-code/);
  agent.keepSignIn(null);
  assert.equal(agent.signin, null);
  await gone(pod);
});

test('account 1 is signed in in the default folder, and with a turn running there the home is left as it is', async () => {
  const { pod, agent, link } = computer();
  agent.worker.turns.set('x', {} as never);
  await link('a');
  assert.ok(!pod.runs[0].some((a) => a.startsWith('CLAUDE_CONFIG_DIR')));
  assert.ok(pod.runs[0].includes('citadel-worker-home:/home/worker'));
  agent.keepSignIn(null);
  await gone(pod);
});

for (const code of ['wrong', 'wipe', 'empty'])
  test(`the login that was there survives a sign-in that fails (${code})`, async () => {
    const { pod, agent, link } = computer();
    pod.put('.claude/.credentials.json', 'old login');
    await link('a');
    agent.keepSignIn({ id: 'a', n: 1, code });
    await until('its end', () => agent.signin?.exit === 1);
    assert.equal(pod.file('.claude/.credentials.json'), 'old login');
    assert.equal(pod.file('.claude/.credentials.before-signin'), null, 'and only under its own name');
  });

test('an expired mark (#3022) goes by when the login changed: a failed sign-in leaves that as it was, a good one moves it', async () => {
  const { pod, agent, link } = computer();
  pod.put('.claude/.credentials.json', 'old login');
  const then = new Date('2026-12-01T00:00:00Z');
  utimesSync(join(pod.home, '.claude/.credentials.json'), then, then);
  const changed = async () => (await agent.worker.readSignIns()).slots?.[0].changed ?? 0;
  for (const code of ['wrong', 'wipe', 'good-code']) {
    await link(code);
    agent.keepSignIn({ id: code, n: 1, code });
    await until('its end', () => agent.signin?.exit != null);
    if (code === 'good-code') assert.ok((await changed()) > then.getTime());
    else assert.equal(await changed(), then.getTime(), code);
    agent.keepSignIn(null);
  }
  await gone(pod);
});

test('a login Anthropic refuses to renew is found dead with no turn, looked at once in a while, and good again once signed in (#3071)', async () => {
  const { pod, agent, link } = computer();
  pod.put('.claude/.credentials.json', '{"claudeAiOauth":{"accessToken":"a","refreshToken":"r"}}');
  pod.put('.claude-2/.credentials.json', BLANKED);
  agent.image = { state: 'ready', text: '' };
  const facts = async () => {
    agent.at.signIn = 0;
    await agent.keepFacts();
    await agent.looking;
  };
  const dead = () => agent.worker.facts().accounts?.map((a) => [a.n, a.dead]);
  await facts();
  assert.deepEqual(pod.looks, ['.claude'], 'one already dead is left alone');
  assert.equal(pod.logged, false, 'nothing it prints goes to the journal');
  await facts();
  assert.deepEqual(dead(), [
    [1, undefined],
    [2, true],
  ]);
  assert.equal(pod.looks.length, 1, 'not asked again so soon');
  agent.at.logins = 0;
  pod.refuses = true;
  // One that runs an image of its owner's is looked at too.
  agent.image = { state: 'own', text: 'mine' };
  await facts();
  await facts();
  assert.deepEqual(dead()?.[0], [1, true]);
  await link('a');
  agent.keepSignIn({ id: 'a', n: 1, code: 'good-code' });
  await until('its end', () => agent.signin?.exit === 0);
  assert.deepEqual(dead()?.[0], [1, undefined]);
  agent.keepSignIn(null);
  await gone(pod);
});

test('a self-test has the logins looked at now, not at their next six hours: its checks pass with every one ended', async () => {
  const { pod, agent } = computer();
  pod.put('.claude/.credentials.json', '{"claudeAiOauth":{"accessToken":"a","refreshToken":"r"}}');
  agent.image = { state: 'ready', text: '' };
  const facts = async () => {
    agent.at.signIn = 0;
    await agent.keepFacts();
    await agent.looking;
  };
  await facts();
  await facts();
  assert.equal(pod.looks.length, 1);
  pod.refuses = true;
  await agent.selfTest('t');
  await facts();
  await facts();
  assert.equal(pod.looks.length, 2);
  assert.equal(agent.worker.facts().accounts?.[0]?.dead, true);
  // One asked for while a look still runs waits for it: a sign-in waits on both, and no login is renewed twice at once.
  let end = () => {};
  agent.looking = new Promise<void>((done) => (end = done));
  pod.put('.claude/.credentials.json', '{"claudeAiOauth":{"accessToken":"a","refreshToken":"r"}}');
  agent.at.signIn = agent.at.logins = 0;
  await agent.keepFacts();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(pod.looks.length, 2);
  end();
  await agent.looking;
  assert.equal(pod.looks.length, 3);
});

test('a sign-in waits for a look at the old login to end, which could blank the new one', async () => {
  const { pod, agent } = computer();
  let done = () => {};
  agent.looking = new Promise<void>((r) => (done = r));
  agent.keepSignIn({ id: 'a', n: 1 });
  await holds('nothing starts yet', () => pod.runs.length === 0, { ms: 60 });
  done();
  await until('it to start', () => pod.runs.length === 1);
  agent.keepSignIn(null);
  await until('its end', () => agent.signin?.exit != null);
});

test('one put aside by a cut-off sign-in comes back at the next', async () => {
  const { pod, agent, link } = computer();
  pod.put('.claude/.credentials.before-signin', 'old login');
  await link('a');
  assert.equal(pod.file('.claude/.credentials.json'), 'old login');
  agent.keepSignIn(null);
  await gone(pod);
});

test('cancelled or abandoned, no sign-in is left running and the old login stays; the next one waits for it to end', async () => {
  const { pod, agent, link } = computer();
  pod.put('.claude/.credentials.json', 'old login');
  await link('a');
  assert.equal(pod.alive(), true);
  agent.keepSignIn({ id: 'b', n: 1 });
  assert.equal(pod.runs.length, 1, 'never two at once');
  await gone(pod);
  await until('its container to end', () => agent.signin?.exit !== null);
  assert.equal(pod.file('.claude/.credentials.json'), 'old login');
  assert.equal(pod.file('.claude/.credentials.before-signin'), null);
  agent.keepSignIn({ id: 'b', n: 1 });
  assert.equal(agent.signin, null, 'the ended one is let go');
  await link('b');
  pod.put('mode', 'hang');
  agent.keepSignIn(null);
  await gone(pod);
});

test('a computer removed from Citadel, or that cannot reach it, stops its sign-in once Citadel has given it up', async () => {
  const { pod, agent, link } = computer();
  await link('a');
  agent.unheard(new Error('fetch failed'));
  assert.equal(agent.signin!.stopped, false, 'a dropped connection is not the end of it');
  agent.heardAt -= 31_000;
  agent.unheard(new Error('Unknown machine token'));
  await gone(pod);
});

test('a stop before its container is there is asked again until it ends', async () => {
  const { pod, agent } = computer();
  pod.put('mode', 'silent');
  agent.keepSignIn({ id: 'a', n: 1 });
  await until('claude to start', () => pod.alive());
  const run = agent.exec;
  let refused = 0;
  agent.exec = async (cmd, args, timeout) => (args[0] === 'stop' && refused++ < 1 ? { code: 125, out: '', err: 'no such container' } : run(cmd, args, timeout));
  await until('its end', () => (agent.keepSignIn(null), agent.signin === null));
  await gone(pod);
  assert.ok(refused >= 2);
});

test('a worker with no image yet, or an account number it has no folder for, runs nothing', async () => {
  const { pod, agent } = computer();
  agent.keepSignIn({ id: 'a', n: 9 });
  await until('its end', () => agent.signin?.exit === 1);
  agent.signin = null;
  agent.worker.cfg.image = 'localhost/citadel-worker:none';
  agent.keepSignIn({ id: 'b', n: 1 });
  await until('its end', () => agent.signin?.exit === 1);
  assert.equal(pod.runs.length, 0);
});

test('over the real server: its owner alone starts it, sees the link and pastes the code; an older or absent worker is refused', async () => {
  const srv = await bootServer({ root: tmp.path('srv') });
  const { pod, agent, log } = computer();
  try {
    const { machine, token } = ok(await srv.call('/api/machines', { name: 'pc', mine: true }));
    const at = `/api/machines/${machine.id}/claude-signin`;
    ok(await srv.call(`/api/machines/${machine.id}`, { worker: true }, 'PATCH'));
    const made = ok(await srv.call('/api/people', { name: 'Rin', admin: true }));
    const invited = await fetch(`${srv.base}/api/invite/${made.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'a-long-password' }) });
    const rin = { cookie: invited.headers.get('set-cookie')!.split(';')[0], 'Content-Type': 'application/json' };
    const word = (body: object) => fetch(`${srv.base}/api/machines/worker`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const view = async () => (await srv.call('/api/machines')).data.find((m: { id: number }) => m.id === machine.id).worker;

    const away = await srv.call(at, { account: 1 });
    assert.deepEqual([away.status, /offline or asleep/.test(away.data.error)], [409, true]);

    Object.assign(agent, { appUrl: srv.base, token });
    Object.assign(agent.worker, { appUrl: srv.base, token });
    agent.wsl = false;
    const going = agent.start();
    await until('the worker', async () => (await view()).signs === true);

    for (const [method, path, body] of [
      ['POST', at, '{"account":1}'],
      ['GET', at, undefined],
      ['POST', `${at}/code`, '{"id":"x","code":"y"}'],
      ['DELETE', `${at}?id=x`, undefined],
    ] as const) {
      const res = await fetch(srv.base + path, { method, headers: rin, body });
      assert.ok([403, 404].includes(res.status), `${method} ${path} is its owner's alone, not another person's: ${res.status}`);
    }

    ok(await srv.call(at, { account: 1 }));
    await until('the link', async () => (await view()).signin?.step === 'link');
    const row = await view();
    assert.doesNotMatch(JSON.stringify(row), /oauth/);
    const { link } = ok(await srv.call(at));
    assert.deepEqual(link, { id: row.signin.id, url: LINK });
    assert.equal((await srv.call(`${at}/code`, { id: link.id, code: 'two words' })).status, 400);
    assert.equal((await srv.call(`${at}/code`, { id: 'other', code: 'good-code' })).status, 409);
    ok(await srv.call(`${at}/code`, { id: link.id, code: ' good-code ' }));
    await until('signed in', async () => (await view()).signin?.step === 'done');
    await until('its chip', async () => (await view()).signed_in === true);
    assert.equal(pod.file('.claude/.credentials.json'), 'new login');

    // Started again and cancelled: nothing runs on.
    ok(await srv.call(at, { account: 1 }));
    await until('the link', async () => (await view()).signin?.step === 'link');
    ok(await srv.call(`${at}?id=${(await view()).signin.id}`, undefined, 'DELETE'));
    assert.equal((await view()).signin, null);
    await gone(pod);
    assert.equal(pod.file('.claude/.credentials.json'), 'new login');
    assert.doesNotMatch(log.join(), /good-code|oauth/);

    // Minion turns switched off midway: it ends there too.
    ok(await srv.call(at, { account: 1 }));
    await until('the link', async () => (await view()).signin?.step === 'link');
    ok(await srv.call(`/api/machines/${machine.id}/roles`, { role: 'turns', on: false }, 'PATCH'));
    assert.equal((await view()).signin, null, 'gone from the row at once, that computer heard from or not');
    await gone(pod);
    ok(await srv.call(`/api/machines/${machine.id}/roles`, { role: 'turns', on: true }, 'PATCH'));
    assert.equal((await view()).signin, null);

    agent.stop();
    await going;
    await word({ boot: 'old', installed: 5e12, host: 'pc', image: { state: 'ready', text: '' } });
    assert.match((await srv.call(at, { account: 1 })).data.error, /older version/);
    await word({ boot: 'old', installed: 5e12, host: 'pc', signs: false });
    assert.match((await srv.call(at, { account: 1 })).data.error, /not built yet/);
  } finally {
    agent.stop();
    await srv.stop();
  }
});
