import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LOCKED_FILES } from '../src/routes/runner-probe.ts';
import { runShipTool } from '../src/mcp-ship.ts';
import { turnStore } from '../src/pool-context.ts';
import { CODEX_DEFAULT } from '../src/codex.ts';
import { HttpError } from '../src/http.ts';
import { MODEL_PROMPT, PROBE_ALLOW, PROBE_NOT_NOW, probeAnswered, probeArgs, probeAskedKey, probeOkKey, runProbe, type ProbeDeps } from '../src/runner-probe.ts';
import { tripwire, type TripwireConfig } from '../src/tripwire.ts';

// runner_probe (#2608): a fixed list of agy and codex checks in the turn's person's own container, the person's Allow
// on a card first, and nothing else: no other command, no other person's container, no podman call of the turn's own.
const cara = { id: 3, name: 'Cara', login: 'cara' };

function deps(over: Partial<ProbeDeps> = {}) {
  const settings = new Map<string, unknown>();
  const ran: { name: string; argv: string[] }[] = [];
  const limits: string[][] = [];
  const cards: Parameters<ProbeDeps['ask']>[0][] = [];
  let clock = 1_000;
  const d: ProbeDeps = {
    get: <T>(k: string) => settings.get(k) as T | undefined,
    set: (k, v) => void settings.set(k, v),
    del: (k) => void settings.delete(k),
    now: () => clock,
    container: (uid) => (uid === cara.id ? 'citadel-claude-3' : null),
    ensure: async () => {},
    exec: async (name, argv) => {
      ran.push({ name, argv });
      return { code: 0, stdout: `${argv[0]} 1.5.21\ntoken eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefgh`, stderr: '' };
    },
    codexLocked: async (_uid, name, argv, opts) => d.exec(name, argv, opts),
    limits: async (argv) => {
      limits.push(argv);
      return { primary: { usedPercent: 12 } };
    },
    ask: (card) => {
      cards.push(card);
      return `#/p/2/t/9?e=${cards.length}`;
    },
    ...over,
  };
  return { d, settings, ran, limits, cards, tick: (ms: number) => (clock += ms) };
}

test('only the listed runners and checks are accepted', () => {
  assert.deepEqual(probeArgs({ runner: 'agy', check: 'usage' }), { runner: 'agy', check: 'usage' });
  for (const body of [{ runner: 'bash', check: 'version' }, { runner: 'agy', check: 'exec' }, { runner: 'codex', check: 'login' }, { runner: 'agy', check: 'version; cat ~/.gemini' }, {}, null]) {
    assert.throws(
      () => probeArgs(body as Record<string, unknown>),
      (e: unknown) => e instanceof HttpError && e.status === 400,
      JSON.stringify(body),
    );
  }
});

test('the first check asks the person on a card and runs nothing; a second call points at the same card', async () => {
  const t = deps();
  const first = await runProbe(t.d, cara, '#9', 'agy', 'version');
  assert.match(first.output, /asks them first: #\/p\/2\/t\/9\?e=1\. Nothing ran/);
  assert.equal(t.ran.length, 0);
  assert.equal(t.cards.length, 1);
  const card = t.cards[0];
  assert.equal(card.to, 'cara');
  assert.deepEqual(card.probe, { uid: 3, runner: 'agy', plan: true });
  assert.deepEqual(
    card.questions[0].options.map((o) => o.label),
    [PROBE_ALLOW, PROBE_NOT_NOW],
  );
  const again = await runProbe(t.d, cara, '#9', 'agy', 'signin');
  assert.match(again.output, /Waiting on Cara's answer .*e=1\. Nothing ran/);
  assert.equal(t.cards.length, 1);
  // Codex is asked for on its own: an Allow is per runner.
  await runProbe(t.d, cara, '#9', 'codex', 'version');
  assert.equal(t.cards.length, 2);
  // A card left a day unanswered is asked again.
  t.tick(25 * 3600_000);
  await runProbe(t.d, cara, '#9', 'agy', 'version');
  assert.equal(t.cards.length, 3);
});

test("only the person's own Allow counts; Not now and someone else's pick leave nothing allowed", () => {
  const t = deps();
  const probe = { uid: 3, runner: 'agy' as const };
  t.settings.set(probeAskedKey(3, 'agy'), { href: 'x', at: 0 });
  assert.match(probeAnswered(t.d, probe, { uid: 4, name: 'Josh' }, PROBE_ALLOW) ?? '', /Josh's answer allows nothing/);
  assert.equal(t.settings.has(probeOkKey(3, 'agy')), false);
  assert.equal(t.settings.has(probeAskedKey(3, 'agy')), false, 'the next check asks the person again');
  assert.equal(probeAnswered(t.d, probe, { uid: 3, name: 'Cara' }, PROBE_NOT_NOW), null);
  assert.equal(t.settings.has(probeOkKey(3, 'agy')), false);
  assert.equal(probeAnswered(t.d, probe, { uid: 3, name: 'Cara' }, PROBE_ALLOW), null);
  assert.equal(t.settings.has(probeOkKey(3, 'agy')), true);
  assert.equal(t.settings.has(probeOkKey(3, 'codex')), false);
});

test('once allowed, each check runs its one fixed command in the person’s container, tokens hidden', async () => {
  const t = deps();
  t.settings.set(probeOkKey(3, 'agy'), { at: 0 });
  t.settings.set(probeOkKey(3, 'codex'), { at: 0 });
  const out: Record<string, string> = {};
  for (const runner of ['agy', 'codex'] as const) for (const check of ['version', 'signin', 'usage'] as const) out[`${runner} ${check}`] = (await runProbe(t.d, cara, '#9', runner, check)).output;
  assert.deepEqual(t.ran, [
    { name: 'citadel-claude-3', argv: ['agy', '--version'] },
    { name: 'citadel-claude-3', argv: ['agy', 'models'] },
    { name: 'citadel-claude-3', argv: ['agy', '-p', '/usage'] },
    { name: 'citadel-claude-3', argv: ['codex', '--version'] },
    { name: 'citadel-claude-3', argv: ['codex', 'login', 'status', '-c', 'cli_auth_credentials_store="file"'] },
  ]);
  assert.deepEqual(t.limits, [['podman', 'exec', '-i', 'citadel-claude-3', 'codex', 'app-server', '-c', 'cli_auth_credentials_store="file"', '-c', 'history.persistence="none"']]);
  assert.match(out['agy version'], /^\$ agy --version\n\(exit 0\)\nagy 1\.5\.21\ntoken \[hidden\]$/);
  assert.doesNotMatch(Object.values(out).join('\n'), /eyJ/);
  assert.match(out['codex usage'], /"usedPercent": 12/);
  // image runs on the turn's own image driver once allowed; nothing runs here.
  assert.deepEqual(await runProbe(t.d, cara, '#9', 'agy', 'image'), { output: 'allowed', go: true });
  assert.equal(t.ran.length, 5);
});

test('a person with no container of their own gets a refusal, not someone else’s container', async () => {
  const t = deps();
  await assert.rejects(runProbe(t.d, { id: 4, name: 'Josh', login: 'josh' }, '#9', 'agy', 'version'), (e: unknown) => e instanceof HttpError && e.status === 409);
  assert.equal(t.cards.length + t.ran.length, 0);
});

test("a turn's own podman call into a person's container stays refused, allow-listed commands included", () => {
  const home = '/home/u';
  const data = `${home}/.local/share/claude-coordinator`;
  const cfg: TripwireConfig = { home, data, checkout: `${home}/claude-coordinator`, project: 2, claudeConfig: `${home}/.claude`, deployScript: false, env: { TMPDIR: `${data}/projects/2/tmp/9`, PATH: '/usr/bin:/bin' } };
  for (const command of ['podman exec citadel-claude-3 agy --version', 'podman exec -i citadel-claude-3 codex login status', 'docker exec citadel-claude-3 agy -p /usage']) {
    const v = tripwire({ tool_name: 'Bash', tool_input: { command, description: 'check agy' }, cwd: `${data}/projects/2/tickets/9` }, { ...cfg, ask: true });
    assert.ok(v && !v.ask, command);
    assert.match(v.reason, /runner_probe/);
  }
});

test("image, once allowed, needs the turn's own image driver; not allowed, the card's answer comes back and nothing runs", async (t) => {
  // The driver run itself is in test/media-tools.test.ts, beside its stand-in drivers.
  let answer: object = { output: 'allowed', go: true };
  const asked: string[] = [];
  const server = createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(answer));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const env = { COORDINATOR_API: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, COORDINATOR_TOKEN: '7.sig', COORDINATOR_TICKET: '7', COORDINATOR_FILES_DIR: tmpdir() };
  const probe = (extra: Record<string, string>) => turnStore.run({ env: { ...env, ...extra }, cwd: tmpdir() }, () => runShipTool('runner_probe', { runner: 'agy', check: 'image' }));
  assert.match(String(await probe({})), /No Gemini image driver on this turn/);
  assert.deepEqual(asked, ['POST /api/tickets/7/runner-probe']);
  answer = { output: 'asks them first: #/p/2/t/9?e=1' };
  // With the driver flag on, a not-allowed answer still comes back as it is: no driver runs (none is on PATH here to run).
  assert.equal(await probe({ COORDINATOR_GEMINI_IMAGES: '1' }), 'asks them first: #/p/2/t/9?e=1');
});

test('the model check takes only a listed id of its runner, and no text from the caller (#2823)', () => {
  assert.deepEqual(probeArgs({ runner: 'codex', check: 'model', model: CODEX_DEFAULT, prompt: 'mine' }), { runner: 'codex', check: 'model', model: CODEX_DEFAULT });
  for (const model of [undefined, 'gpt-nope', 'gemini-4-neon', `${CODEX_DEFAULT} --yolo`])
    assert.throws(
      () => probeArgs({ runner: 'codex', check: 'model', model }),
      (e: unknown) => e instanceof HttpError && e.status === 400 && /Nothing ran/.test(e.message),
      String(model),
    );
});

test('the model check runs the fixed prompt on that model and never calls the answer proof of it (#2823)', async () => {
  let code = 0;
  const ran: string[][] = [];
  const t = deps({
    exec: async (_name, argv) => {
      ran.push(argv);
      return { code, stdout: code ? '' : 'OK', stderr: code ? 'ERROR: The model is not supported on your plan.' : '' };
    },
  });
  t.settings.set(probeOkKey(3, 'codex'), { at: 0, plan: true });
  t.settings.set(probeOkKey(3, 'agy'), { at: 0, plan: true });
  const ok = await runProbe(t.d, cara, '#9', 'codex', 'model', CODEX_DEFAULT);
  assert.deepEqual(ran[0].slice(-3), ['-m', CODEX_DEFAULT, MODEL_PROMPT]);
  assert.match(ok.output, /\nOK\n[\s\S]*didn't report which model answered/);
  assert.deepEqual(ran[0].slice(0, 4), ['timeout', '90', 'codex', 'exec']);
  await runProbe(t.d, cara, '#9', 'agy', 'model', 'gemini-4-neon');
  assert.deepEqual(ran[1], ['timeout', '90', 'agy', '--model', 'gemini-4-neon-low', '-p', MODEL_PROMPT]);
  // Stopped by the limit, or exit 0 with nothing said: neither is an answer.
  for (const [c, said] of [
    [124, 'partial'],
    [0, ''],
  ] as const) {
    const quiet = deps({ exec: async () => ({ code: c, stdout: said, stderr: 'model: x' }) });
    quiet.settings.set(probeOkKey(3, 'agy'), { at: 0, plan: true });
    assert.match((await runProbe(quiet.d, cara, '#9', 'agy', 'model', 'gemini-4-neon')).output, /No answer from gemini-4-neon/);
  }
  code = 1;
  const no = await runProbe(t.d, cara, '#9', 'codex', 'model', CODEX_DEFAULT);
  assert.match(no.output, /ERROR: The model is not supported on your plan\.\n\nNo answer from/);
  assert.doesNotMatch(no.output, /and answered/);
});

test('an Allow from before the model check is asked once more for it, and the older checks keep it (#2823)', async () => {
  const t = deps();
  t.settings.set(probeOkKey(3, 'agy'), { at: 0 });
  // A card posted before this shipped, still waiting: it can't grant the model check, so a new one is posted.
  t.settings.set(probeAskedKey(3, 'agy'), { href: 'old', at: 1_000 });
  const asked = await runProbe(t.d, cara, '#9', 'agy', 'model', 'gemini-4-neon');
  assert.match(asked.output, /earlier Allow didn't cover the model check.*Nothing ran/);
  assert.match(t.cards[0].questions[0].question, /uses? a little of your plan/);
  assert.match((await runProbe(t.d, cara, '#9', 'agy', 'model', 'gemini-4-neon')).output, /Waiting on Cara/);
  assert.equal(t.cards.length, 1);
  assert.equal(t.ran.length, 0);
  await runProbe(t.d, cara, '#9', 'agy', 'version');
  assert.equal(t.ran.length, 1);
  probeAnswered(t.d, t.cards[0].probe, { uid: 3, name: 'Cara' }, PROBE_ALLOW);
  // The old card answered afterwards takes nothing back.
  probeAnswered(t.d, { uid: 3, runner: 'agy' }, { uid: 3, name: 'Cara' }, PROBE_ALLOW);
  assert.equal(t.cards.length, 1);
  await runProbe(t.d, cara, '#9', 'agy', 'model', 'gemini-4-neon');
  assert.equal(t.ran.length, 2);
});

test('an old card answered alone grants no model check and keeps the newer card waiting (#2823)', async () => {
  const t = deps();
  await runProbe(t.d, cara, '#9', 'agy', 'model', 'gemini-4-neon');
  probeAnswered(t.d, { uid: 3, runner: 'agy' }, { uid: 3, name: 'Cara' }, PROBE_ALLOW);
  assert.match((await runProbe(t.d, cara, '#9', 'agy', 'model', 'gemini-4-neon')).output, /Waiting on Cara/);
  assert.equal(t.cards.length, 1);
  assert.equal(t.ran.length, 0);
});

test("codex's model check runs under the person's Codex lock, from a copy of files that import nothing else (#2823)", async () => {
  const locked: string[][] = [];
  const t = deps({
    codexLocked: async (_uid, _name, argv) => {
      locked.push(argv);
      return { code: 0, stdout: 'OK', stderr: '' };
    },
  });
  t.settings.set(probeOkKey(3, 'codex'), { at: 0, plan: true });
  await runProbe(t.d, cara, '#9', 'codex', 'model', CODEX_DEFAULT);
  assert.deepEqual([locked.length, t.ran.length], [1, 0]);
  for (const f of LOCKED_FILES) for (const [, dep] of readFileSync(join(import.meta.dirname, '..', 'src', f), 'utf8').matchAll(/from '\.\/([\w-]+\.ts)'/g)) assert.ok(LOCKED_FILES.includes(dep), `${f} imports ${dep}`);
});

test('the locked runner runs the command it is given and passes its exit on (#2823)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-home-'));
  try {
    const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'src', 'codex-locked.ts'), process.execPath, '-e', 'console.log("ran");process.exit(3)'], { env: { ...process.env, CODEX_HOME: home } });
    let out = '';
    child.stdout.on('data', (b) => (out += b));
    assert.deepEqual([(await once(child, 'close'))[0], out], [3, 'ran\n']);
  } finally {
    rmSync(home, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});
