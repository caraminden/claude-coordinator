import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { take } from '../tools/review-escapes/fake-claude.mjs';
import { MAX_BLOCKS, NEED, shortfall, tally } from '../tools/review-escapes/verifier-stay.mjs';

// The verifier's state kit (#1740): the stand-in claude a dev copy's turns run, and the hook that keeps the verifier
// driving until it has done enough.
const HERE = join(import.meta.dirname, '../tools/review-escapes');

test('a queued turn goes to the minion it names, or to the first that asks when it names none', () => {
  const q = [{ ticket: 2, text: 'two' }, { text: 'any' }, { ticket: 3, text: 'three' }];
  assert.equal(take(q, { ticket: '3', number: '9' }).text, 'any');
  assert.equal(take(q, { ticket: '3', number: '9' }).text, 'three');
  assert.equal(take(q, { ticket: '5', number: '2' }).text, 'two'); // by its #N too
  assert.equal(take(q, { ticket: '1' }), null);
});

/** Runs the fake as the runner does, its prompt on stdin, in a scratch folder; returns its events and what it logged. */
function fake(queue: object[], extraArgs: string[] = [], files: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-claude-'));
  try {
    writeFileSync(join(dir, 'turns.jsonl'), queue.map((q) => JSON.stringify(q) + '\n').join(''));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    const r = spawnSync(process.execPath, [join(HERE, 'fake-claude.mjs'), '-p', '--input-format', 'stream-json', ...extraArgs.map((a) => a.replace('{dir}', dir))], {
      input: JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'hello' }] } }) + '\n',
      env: { ...process.env, FAKE_CLAUDE_DIR: dir, CLAUDE_CONFIG_DIR: join(dir, 'config'), COORDINATOR_TICKET: '4', COORDINATOR_ROLE: 'thread' },
      encoding: 'utf8',
      cwd: dir,
      timeout: 30_000,
    });
    const events = r.stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const calls = readFileSync(join(dir, 'calls.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l)); // raw-read-ok: spawnSync returned, so the fake has exited
    return { status: r.status, events, calls, left: readFileSync(join(dir, 'turns.jsonl'), 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
}

test('with nothing queued a turn replies ok and succeeds, logging its prompt', () => {
  const { status, events, calls } = fake([]);
  assert.equal(status, 0);
  assert.equal(events[0].subtype, 'init');
  assert.deepEqual(events.at(-1), { ...events.at(-1), type: 'result', is_error: false, result: 'ok' });
  assert.equal(calls[0].prompt, 'hello');
  assert.equal(calls[0].ticket, '4');
});

test('a usage-limit turn ends the way Claude Code does, in words the runner reads as a limit', async () => {
  const { status, events, left } = fake([{ outcome: 'usage_limit' }, { text: 'later' }]);
  assert.equal(status, 1);
  const result = events.at(-1);
  assert.equal(result.is_error, true);
  const { USAGE_LIMIT } = await import('../src/turn-launch.ts');
  assert.match(result.result, USAGE_LIMIT);
  assert.equal(left.trim(), JSON.stringify({ text: 'later' }), 'only the line it used is gone');
});

test('a not-logged-in turn reads as an account error', async () => {
  const { events } = fake([{ outcome: 'not_logged_in' }]);
  const { ACCOUNT_ERROR } = await import('../src/turn-outcome.ts');
  assert.match(events.at(-1).result, ACCOUNT_ERROR);
});

test("the clock offset boot.mjs writes moves the limit's reset hour and the log's time", () => {
  const day = 24 * 3600_000;
  const { calls } = fake([{}], [], { 'clock-offset': String(day) });
  assert.ok(Math.abs(Date.parse(calls[0].at) - (Date.now() + day)) < 60_000);
});

test("the server's shifted clock moves Date and Date.now, and a bare Date() still returns a string", () => {
  const day = 24 * 3600_000;
  const code = 'console.log(JSON.stringify([Date.now(), new Date().getTime(), typeof Date(), new Date(0).getTime(), new Date() instanceof Date, Date.UTC(2026, 0, 1)]))';
  const r = spawnSync(process.execPath, [`--import=${join(HERE, 'verifier-clock.mjs')}`, '-e', code], { env: { ...process.env, VERIFIER_CLOCK_OFFSET_MS: String(day) }, encoding: 'utf8' });
  const [now, made, bare, epoch, isDate, utc] = JSON.parse(r.stdout);
  assert.ok(Math.abs(now - (Date.now() + day)) < 60_000);
  assert.ok(Math.abs(made - (Date.now() + day)) < 60_000);
  assert.deepEqual([bare, epoch, isDate, utc], ['string', 0, true, Date.UTC(2026, 0, 1)]);
});

test("tools go to the turn's own stdio MCP server, the way Claude Code calls them", () => {
  // A tiny MCP server: answers initialize, echoes a tools/call with the ticket it runs for.
  const server = `const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (l) => { const m = JSON.parse(l); if (m.id === undefined) return;
  const result = m.method === 'tools/call' ? { content: [{ type: 'text', text: m.params.name + ':' + JSON.stringify(m.params.arguments) + ':' + process.env.COORDINATOR_TICKET }] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n'); });`;
  const mcp = JSON.stringify({ mcpServers: { thread: { type: 'stdio', command: process.execPath, args: ['-e', server] } } });
  const { events, calls } = fake([{ tools: [{ name: 'set_thread_status', arguments: { state: 'ready' } }], text: 'set' }], ['--mcp-config', '{dir}/mcp.json'], { 'mcp.json': mcp });
  assert.deepEqual(calls[0].tools[0].result.content[0].text, 'set_thread_status:{"state":"ready"}:4');
  const use = events.find((e) => e.message?.content?.[0]?.type === 'tool_use');
  assert.equal(use.message.content[0].name, 'mcp__thread__set_thread_status');
  assert.equal(events.at(-1).result, 'set');
});

const drive = (command: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command } }] } });
const say = (text: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } });

test('the stay hook counts only calls that drive the running copy', () => {
  const lines = [
    drive('curl -s -H "Cookie: $DEV_COOKIE" "${DEV_URL}api/projects"'),
    drive('node boot.mjs restart'),
    drive('node tools/ui-shot.ts "#/p/1"'),
    drive('echo \'{"outcome":"usage_limit"}\' >> fake/turns.jsonl'),
    drive('git diff main...HEAD'),
    drive('node --test test/x.test.ts'),
    drive('cat src/runner.ts'),
    'not json',
    say('done'),
  ];
  const t = tally(lines, 0, 20 * 60_000);
  assert.equal(t.drives, 4);
  assert.equal(t.minutes, 20);
  assert.equal(t.last, 'done');
});

test('the stay hook names each thing still short, and lets a run that did enough stop', () => {
  const report = '```\ncurl a\nok\n```\n```\ncurl b\nok\n```\n```\nrestart\nok\n```';
  const short = shortfall({ drives: 2, minutes: 3, last: '' });
  assert.match(short, /driven the running copy 2 times/);
  assert.match(short, /worked 3 minutes/);
  assert.match(short, /shows 0 commands/);
  assert.equal(shortfall({ drives: NEED.drives, minutes: NEED.minutes, last: report }), '');
  assert.match(shortfall({ drives: NEED.drives, minutes: NEED.minutes, last: '' }, '```\nonly one\n```'), /shows 1 commands/);
});

test('the stay hook blocks a run that stopped early, then gives way after its last block', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stay-'));
  try {
    writeFileSync(join(dir, 'started-at'), String(Date.now()));
    writeFileSync(join(dir, 'stream.jsonl'), [drive('curl "$DEV_URL"'), say('ok')].join('\n'));
    const run = () => spawnSync(process.execPath, [join(HERE, 'verifier-stay.mjs'), dir], { input: JSON.stringify({ stop_hook_active: false }), encoding: 'utf8' }).stdout;
    for (let i = 0; i < MAX_BLOCKS; i++) assert.equal(JSON.parse(run()).decision, 'block', `block ${i + 1}`);
    assert.equal(run(), '');
  } finally {
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

/**
 * A throwaway repo and a linked worktree of it, as a minion's: `origin`, `main` and a ticket branch, holding the copy
 * tool and what it copies. Nothing these tests move or remove is this checkout's.
 */
function minion() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'verifier-copy-')));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, env, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const origin = join(root, 'origin.git');
  const shared = join(root, 'shared');
  const worktree = join(root, 'worktree');
  git(root, 'init', '-q', '--bare', origin);
  git(root, 'init', '-q', '-b', 'main', shared);
  const tools = join(shared, 'tools/review-escapes');
  mkdirSync(tools, { recursive: true });
  for (const f of ['verifier-copy.ts', 'verifier-boot.mjs', 'fake-claude.mjs', 'verifier-clock.mjs']) copyFileSync(join(HERE, f), join(tools, f));
  git(shared, 'add', '.');
  git(shared, 'commit', '-qm', 'base');
  git(shared, 'remote', 'add', 'origin', origin);
  git(shared, 'push', '-q', 'origin', 'main');
  git(shared, 'worktree', 'add', '-q', '-b', 'ticket/1-x', worktree);
  writeFileSync(join(worktree, 'change.txt'), 'the change');
  git(worktree, 'add', '.');
  git(worktree, 'commit', '-qm', 'change');
  const dir = join(root, 'scratch');
  const copy = (into = dir, extra: Record<string, string> = {}) => spawnSync(process.execPath, [join(worktree, 'tools/review-escapes/verifier-copy.ts'), into], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 60_000 });
  const state = () => ({
    head: git(worktree, 'symbolic-ref', 'HEAD'),
    at: git(worktree, 'rev-parse', 'HEAD'),
    main: git(shared, 'rev-parse', 'main'),
    origin: git(shared, 'remote', '-v'),
  });
  return { root, shared, worktree, dir, git, copy, state, done: () => rmSync(root, { recursive: true, force: true }) }; // timing-ok: own temp dir
}

test("nothing done in a scratch copy's repo reaches the minion's worktree or the shared repo (#3115)", () => {
  const m = minion();
  try {
    writeFileSync(join(m.worktree, 'change.txt'), 'not committed');
    const before = m.state();
    const r = m.copy();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /change\.txt/, 'names what the clone leaves out');
    const repo = join(m.dir, 'repo');
    assert.equal(m.git(repo, 'rev-parse', 'HEAD'), before.at);
    assert.equal(m.git(repo, 'rev-parse', 'main'), before.main);
    assert.equal(m.git(repo, 'remote'), '');
    assert.equal(realpathSync(m.git(repo, 'rev-parse', '--absolute-git-dir')), join(repo, '.git'));
    assert.ok(!existsSync(join(repo, '.git/objects/info/alternates')));
    assert.ok(r.stdout.includes(`${repo}/tools/ui-shot.ts`), r.stdout);
    // What #3114's Verifier did (a clone has no origin to remove, so it adds one first).
    m.git(repo, 'remote', 'add', 'origin', repo);
    m.git(repo, 'remote', 'remove', 'origin');
    m.git(repo, 'branch', '-f', 'main', 'HEAD');
    m.git(repo, 'checkout', '-q', '-B', 'main');
    m.git(repo, 'commit', '-q', '--allow-empty', '-m', 'fixture');
    m.git(repo, 'reset', '-q', '--hard', 'HEAD~1');
    assert.deepEqual(m.state(), before);
  } finally {
    m.done();
  }
});

test('a scratch folder set up before gets a fresh clone: an old link is removed, never what it points at', () => {
  const m = minion();
  try {
    const repo = join(m.dir, 'repo');
    mkdirSync(m.dir);
    for (const old of [m.worktree, join(m.root, 'gone')]) {
      rmSync(repo, { recursive: true, force: true }); // timing-ok: own temp dir
      symlinkSync(old, repo);
      const r = m.copy();
      assert.equal(r.status, 0, r.stderr);
      assert.ok(lstatSync(repo).isDirectory());
      assert.ok(existsSync(join(m.worktree, 'change.txt')));
    }
    writeFileSync(join(repo, 'left-behind'), 'x');
    assert.equal(m.copy().status, 0);
    assert.ok(!existsSync(join(repo, 'left-behind')));
  } finally {
    m.done();
  }
});

test('a clone has no remote back to the source, whatever git config names it', () => {
  const m = minion();
  try {
    writeFileSync(join(m.root, '.gitconfig'), '[clone]\n\tdefaultRemoteName = upstream\n');
    const r = m.copy(m.dir, { HOME: m.root });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(m.git(join(m.dir, 'repo'), 'remote'), '');
  } finally {
    m.done();
  }
});

test('a folder whose `repo` is not a clone this made is refused, not removed', () => {
  const m = minion();
  try {
    mkdirSync(join(m.dir, 'repo'), { recursive: true });
    writeFileSync(join(m.dir, 'repo/mine'), 'x');
    const r = m.copy();
    assert.notEqual(r.status, 0);
    assert.ok(existsSync(join(m.dir, 'repo/mine')));
    // The scratch folder named as the shared repo's parent: its `repo` would be... the shared repo itself.
    const parent = join(m.root, 'parent');
    mkdirSync(parent);
    renameSync(m.shared, join(parent, 'repo'));
    m.git(join(parent, 'repo'), 'worktree', 'repair', m.worktree);
    assert.notEqual(m.copy(parent).status, 0);
    assert.ok(existsSync(join(parent, 'repo/.git')));
  } finally {
    m.done();
  }
});

test("a verifier's server hands out its own address, never the live Citadel's (#3061)", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'verifier-copy-'));
  const run = (...args: string[]) => spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 });
  try {
    run(join(HERE, 'verifier-copy.ts'), dir);
    const up = run(join(dir, 'boot.mjs'), 'start', '--turns');
    assert.equal(up.status, 0, up.stdout + up.stderr);
    const env = Object.fromEntries([...readFileSync(join(dir, 'dev.env'), 'utf8').matchAll(/^(\w+)='(.*)'$/gm)].map((m) => [m[1], m[2]]));
    assert.equal(`${env.COORDINATOR_API}/`, env.DEV_URL, 'a tool started by hand calls this server');
    const made = await fetch(`${env.DEV_URL}api/machines/joins`, { method: 'POST', headers: { cookie: env.DEV_COOKIE, 'content-type': 'application/json' }, body: '{}' });
    const text = await made.text();
    assert.equal(made.status, 201, text);
    assert.ok(text.includes(env.COORDINATOR_API), text);
    assert.doesNotMatch(text, /citadel\.zip/);
  } finally {
    run(join(dir, 'boot.mjs'), 'stop');
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});
