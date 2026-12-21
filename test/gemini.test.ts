import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { geminiLines, geminiTop } from '../public/geminiusage.js';
import { AltThreads } from '../src/alt-threads.ts';
import { codexSwitchKey, codexThreadKey } from '../src/codex.ts';
import { Store } from '../src/db.ts';
import { GeminiLink, geminiLinkedKey, signInError, signInUrl } from '../src/gemini-link.ts';
import { geminiModelFor, geminiSwitchKey, geminiThreadKey, isGeminiModel, parseUsage, usageText } from '../src/gemini.ts';
import { Runner } from '../src/runner.ts';
import { testPins } from './helpers.ts';
import { until } from './wait.ts';

testPins();

// Gemini as a third runner (#2583, ADR 0049): the model map, the sign-in's parsing and states, the switch (one of
// Gemini's and Codex's at a time), the usage it keeps, and the hand-over to and from Claude.
const root = mkdtempSync(join(tmpdir(), 'gemini-'));
// timing-ok: own temp dir
after(() => rmSync(root, { recursive: true, force: true }));

test('a Claude pick maps to the Gemini model of its tier, the effort to its thinking level', () => {
  const rows: [string | null, string | null, string][] = [
    ['claude-opus-5-5', 'high', 'gemini-4-neon-high'],
    ['claude-fable-5-2', 'max', 'gemini-4-neon-xhigh'],
    ['claude-sonnet-5-5', 'medium', 'gemini-4-carbon-medium'],
    ['claude-sonnet-5-5', 'max', 'gemini-4-carbon-high'],
    ['claude-haiku-5-5', 'low', 'gemini-4-hydrogen-low'],
    [null, null, 'gemini-4-carbon-high'],
    ['gemini-4-hydrogen', 'xhigh', 'gemini-4-hydrogen-xhigh'],
    ['gemini-helium', 'low', 'gemini-helium-low'],
    ['gemini-helium', 'max', 'gemini-helium-xhigh'],
    ['gemini-4-neon', 'nonsense', 'gemini-4-neon-high'],
  ];
  for (const [model, effort, want] of rows) assert.equal(geminiModelFor(model, effort), want, `${model} ${effort}`);
  assert.ok(isGeminiModel('gemini-4-carbon'));
  assert.ok(!isGeminiModel('gemini-4-carbon-high'), 'a level suffix is agy’s id, not a pick');
  assert.ok(!isGeminiModel('gpt-6-astra'));
});

test("the sign-in link is read from agy's output once it is whole", () => {
  const out = 'Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?client_id=x&scope=y\n\nWaiting for authentication (timeout 60s)...\nOr, paste the authorization code here and press Enter:';
  assert.equal(signInUrl(out), 'https://accounts.google.com/o/oauth2/auth?client_id=x&scope=y');
  assert.equal(signInUrl('Authentication required. Please visit the URL to log in:\n'), null, 'no link yet');
  assert.equal(signInUrl('Please visit the URL to log in: https://evil.example/x'), null, "only Google's sign-in");
  assert.equal(usageText(`${out}\nWeekly quota: 40% used`), 'Weekly quota: 40% used', 'the report without the sign-in lines');
});

test('the usage report reads each line with a percent, "left" as the rest of 100', () => {
  const u = parseUsage('Gemini 4 Neon: 40% used, resets in 3 days\nDaily requests │ 75% remaining │ resets at 5pm\nPlan: Google AI Pro', 7);
  assert.deepEqual(u, {
    quotas: [
      { name: 'Gemini 4 Neon', usedPercent: 40, resets: '3 days' },
      { name: 'Daily requests', usedPercent: 25, resets: '5pm' },
    ],
    tokens: null,
    updatedAt: 7,
  });
  assert.equal(geminiTop(u), 40);
  // agy 1.5.21's real report is a tab-separated table (seen on Cara's plan, 2026-12-01): a readable name, "remaining" read as left.
  assert.deepEqual(parseUsage('Gemini Models\tWeekly Limit Remaining\t100%\nClaude and GPT models\tFive Hour Limit Remaining\t60%', 7).quotas, [
    { name: 'Gemini Models · Weekly Limit', usedPercent: 0, resets: null },
    { name: 'Claude and GPT models · Five Hour Limit', usedPercent: 40, resets: null },
  ]);
  assert.equal(geminiTop({ quotas: [], tokens: null, updatedAt: 0 }), null, 'none read yet');
  assert.deepEqual(geminiLines({ quotas: [], tokens: { input: 100, output: 5, cacheRead: 40 }, updatedAt: 0 }), ['Last turn: 140 tokens in (40 cached), 5 out']);
});

/** A GeminiLink over a fake container: `models` is what `agy models` answers. */
function link(opts: { container?: boolean; running?: boolean; models?: { code: number; out: string } }, run?: typeof spawn) {
  const settings = new Map<string, unknown>();
  const calls: string[][] = [];
  const looked: string[] = [];
  const claude = { volumeHome: () => (opts.container === false ? null : '/h'), serverLogin: () => false, name: (uid: number) => `citadel-claude-${uid}`, ensure: async () => {} };
  const containers = {
    status: async (name: string) => {
      looked.push(name);
      return { state: opts.running === false ? ('stopped' as const) : ('running' as const), spec: null };
    },
    exec: async (_name: string, cmd: string[]) => {
      calls.push(cmd);
      if (cmd.join(' ') === 'agy models') return { code: opts.models?.code ?? 0, stdout: opts.models?.out ?? 'gemini-4-neon', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const l = new GeminiLink(claude, { get: (k) => settings.get(k), set: (k, v) => (v === null ? settings.delete(k) : settings.set(k, v)) }, containers, run);
  return { l, settings, calls, looked };
}

test('whether a person is signed in is what their agy says, and only in their own running container', async () => {
  const none = link({ container: false });
  assert.equal(none.l.status(1).state, 'no container');
  await none.l.refresh(1);
  assert.deepEqual(none.calls, [], 'no container: agy is never asked');

  const stopped = link({ running: false });
  stopped.settings.set(geminiLinkedKey(1), true);
  await stopped.l.refresh(1);
  assert.deepEqual(stopped.calls, [], 'a stopped container is not started for a check');
  assert.equal(stopped.l.status(1).state, 'linked');

  const never = link({});
  await never.l.refresh(1);
  assert.deepEqual(never.looked, [], 'not signed in: podman is never asked (signing in is what links them)');
  assert.equal(never.l.status(1).state, 'not linked');

  const yes = link({});
  yes.settings.set(geminiLinkedKey(1), true);
  await yes.l.refresh(1);
  assert.deepEqual(yes.calls, [['agy', 'models']]);
  assert.equal(yes.l.status(1).state, 'linked');

  const signedOut = link({ models: { code: 1, out: 'Error: Please sign in to view available models' } });
  signedOut.settings.set(geminiLinkedKey(1), true);
  await signedOut.l.refresh(1);
  assert.equal(signedOut.l.status(1).state, 'not linked', 'agy signed out: so is Settings');

  const flaky = link({ models: { code: 1, out: 'network unreachable' } });
  flaky.settings.set(geminiLinkedKey(1), true);
  await flaky.l.refresh(1);
  assert.equal(flaky.l.status(1).state, 'linked', 'an unrelated failure leaves the login as it was');

  yes.l.signedOut(1);
  assert.equal(yes.l.status(1).state, 'not linked', 'a turn that found them signed out');
});

/** podman as agy 1.5.21 answers it: on a terminal (under `script`) agy shows Google's link and reads the code; with
 * plain pipes it refuses at once and never reads one. Run in Node, so no fake executable on disk. */
const AGY = `const args = process.argv.slice(1).join(' ');
if (!args.includes('script -qefc')) { console.error("Error: authentication required. Run 'agy' to log in, then retry."); process.exit(1); }
process.stdout.write('Authentication required. Please visit the URL to log in:\\r\\n  https://accounts.google.com/o/oauth2/auth?x=1\\r\\nOr, paste the authorization code here and press Enter:');
let code = '';
process.stdin.on('data', (d) => {
  code += d;
  if (!code.includes('\\n')) return;
  if (code.trim() === 'GOODCODE1234') { process.stdout.write('Weekly quota: 3% used\\r\\n'); process.exit(0); }
  console.log('Error: authentication failed: token exchange failed: oauth2: "invalid_grant" "Malformed auth code."');
  process.exit(1);
});`;
const podmanLike = ((_cmd: string, args: readonly string[], opts: object) => spawn(process.execPath, ['-e', AGY, ...args], opts)) as typeof spawn;

test("signing in runs agy on a terminal, so Google's link shows and the pasted code reaches it", async () => {
  const usage: string[] = [];
  const good = link({}, podmanLike);
  assert.equal((await good.l.link(1, (t) => usage.push(t))).state, 'waiting');
  const waiting = good.l.status(1);
  assert.equal(waiting.state === 'waiting' && waiting.url, 'https://accounts.google.com/o/oauth2/auth?x=1');
  good.l.code(1, 'GOODCODE1234');
  await until('signed in', () => good.l.status(1).state === 'linked');
  assert.deepEqual(usage, ['Weekly quota: 3% used'], 'the usage report, with no carriage returns');

  const bad = link({}, podmanLike);
  await bad.l.link(1);
  bad.l.code(1, 'WRONGCODE1234');
  await until('the sign-in ended', () => bad.l.status(1).state === 'not linked');
  assert.match(bad.l.status(1).error ?? '', /didn't accept that code/);
});

test("a sign-in that ends before any link shows says what agy said, not that Google's 60 seconds ran out", () => {
  const refused = "Error: authentication required. Run 'agy' to log in, then retry.\nerror: authentication failed or timed out";
  assert.match(signInError(1, refused, false, false), /without signing in: .*authentication required/);
  assert.match(signInError(1, 'Waiting for authentication (timeout 60s)...\nerror: authentication failed or timed out', false, true), /60 seconds/);
});

test('a pasted code with no sign-in waiting is refused before agy sees it', () => {
  const { l } = link({});
  assert.throws(() => l.code(1, '4/0AbCdEf'), /No Gemini sign-in is waiting/);
});

test('signing out checks agy really signed out', async () => {
  const { l, settings, calls } = link({});
  settings.set(geminiLinkedKey(1), true);
  await assert.rejects(l.unlink(1), /didn't sign out/, 'agy models still answers: not signed out');
  assert.equal(l.status(1).state, 'linked');
  assert.deepEqual(calls.slice(-2), [
    ['agy', '-p', '/logout'],
    ['agy', 'models'],
  ]);
});

function runner() {
  const store = new Store(join(root, `r${Math.random().toString(36).slice(2)}.db`));
  const sent: { type: string; to: number; gemini?: { on: boolean }; codex?: { on: boolean } }[] = [];
  const r = new Runner(
    store,
    (m) => sent.push(m as (typeof sent)[number]),
    () => ({}),
    'claude',
  );
  r.codexReady = () => null;
  r.geminiReady = () => null;
  return { store, r, sent, josh: store.createUser({ name: 'Josh', login: 'josh' }).id, amy: store.createUser({ name: 'Amy', login: 'amy' }).id };
}

test('only one of the Gemini and Codex switches is on at once, and each says who it told', () => {
  const { store, r, sent, josh } = runner();
  assert.equal(r.setCodexSwitch(josh, true), null);
  assert.equal(r.planUsage.setGeminiSwitch(josh, true), null);
  assert.equal(store.getSetting(geminiSwitchKey(josh)), true);
  assert.equal(store.getSetting(codexSwitchKey(josh)), null, 'Gemini on turned Codex off');
  assert.ok(
    sent.some((m) => m.type === 'codex' && m.to === josh && m.codex?.on === false),
    "Codex's bar heard it went off",
  );
  assert.equal(r.setCodexSwitch(josh, true), null);
  assert.equal(store.getSetting(geminiSwitchKey(josh)), null, 'and Codex on turns Gemini off');
  assert.equal(sent.at(-2)?.type, 'gemini');
  assert.equal(sent.at(-2)?.gemini?.on, false);
});

test("the Gemini switch won't go on for someone who isn't signed in, and says why", () => {
  const { store, r, josh } = runner();
  r.geminiReady = () => 'you are not signed in to Gemini (Settings → Your account)';
  assert.equal(r.planUsage.setGeminiSwitch(josh, true), 'you are not signed in to Gemini (Settings → Your account)');
  assert.equal(store.getSetting(geminiSwitchKey(josh)), null);
  assert.equal(r.geminiWhy(null), 'Gemini runs only for a person');
  assert.equal(r.planUsage.geminiView(josh)?.ready, false);
});

test("a person's Gemini usage keeps the quotas when a turn brings only tokens, and is theirs alone", () => {
  const { r, josh, amy } = runner();
  r.planUsage.updateGeminiUsage('Weekly: 40% used, resets Monday', josh);
  r.planUsage.updateGeminiUsage(null, josh, { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 2 });
  const u = r.planUsage.geminiView(josh)?.usage;
  assert.deepEqual(u?.quotas, [{ name: 'Weekly', usedPercent: 40, resets: 'Monday' }]);
  assert.deepEqual(u?.tokens, { input: 10, output: 3, cacheRead: 2 });
  assert.equal(r.planUsage.geminiView(amy)?.usage, null);
});

test("a Gemini turn's tokens also re-read that person's quotas, as Codex's turns bring theirs", async () => {
  const { r, josh } = runner();
  const asked: number[] = [];
  r.planUsage.readGemini = async (uid) => (asked.push(uid), 'Weekly: 55% used, resets Friday');
  r.planUsage.updateGeminiUsage('Weekly: 40% used, resets Monday', josh);
  assert.deepEqual(asked, [], 'a usage report alone reads nothing more');
  r.planUsage.updateGeminiUsage(null, josh, { input_tokens: 10, output_tokens: 3 });
  await until('the quotas re-read', () => r.planUsage.geminiView(josh)?.usage?.quotas[0]?.usedPercent === 55);
  assert.deepEqual(asked, [josh]);
  assert.deepEqual(r.planUsage.geminiView(josh)?.usage?.tokens, { input: 10, output: 3, cacheRead: 0 }, 'the turn’s tokens stay');
});

test('a Gemini turn starts from Claude’s and Codex’s turns, resumes only its own person’s conversation, switches to Codex keeping its turns, and hands back to Claude', async () => {
  const store = new Store(join(root, 'alt.db'));
  const alt = new AltThreads(store);
  const dir = mkdtempSync(join(root, 'turn-'));
  const part = (text: string) => `${JSON.stringify({ text })}\n`;
  const handover = () => readFileSync(join(dir, 'handover.md'), 'utf8');
  store.setSetting(codexThreadKey(5), { thread: 'cx', person: 1, log: part('codex said hi') });
  // Person 1's first Gemini turn: Codex's turns move into the Gemini log, and a new conversation starts from them.
  let s = alt.start(5, 1, 'gemini');
  assert.deepEqual(s, { handBack: [], resume: null });
  assert.equal(store.getSetting(codexThreadKey(5)), null);
  await alt.handover(dir, 5, 1, 'gemini', null, s.resume);
  assert.match(handover(), /codex said hi/);
  // The turn ran: agy's conversation, and its turn added to the log (keepGeminiLog).
  const g = store.getSetting<{ log: string }>(geminiThreadKey(5));
  store.setSetting(geminiThreadKey(5), { thread: 'conv-1', person: 1, log: `${g?.log}${part('gemini said hi')}` });
  assert.equal(alt.start(5, 1, 'gemini').resume, 'conv-1', 'the same person resumes');
  // Person 2 can't resume person 1's conversation (it's in person 1's login): a new one, keeping the log.
  s = alt.start(5, 2, 'gemini');
  assert.equal(s.resume, null);
  await alt.handover(dir, 5, 2, 'gemini', null, s.resume);
  assert.equal(store.getSetting<{ thread: string | null; person: number }>(geminiThreadKey(5))?.person, 2);
  assert.match(handover(), /codex said hi[\s\S]*gemini said hi/);
  // Switched to Codex: its old thread is gone, so Codex starts over from every turn so far, in order.
  s = alt.start(5, 2, 'codex');
  assert.equal(s.resume, null);
  assert.equal(store.getSetting(geminiThreadKey(5)), null);
  await alt.handover(dir, 5, 2, 'codex', null, s.resume);
  assert.match(handover(), /codex said hi[\s\S]*gemini said hi/);
  const c = store.getSetting<{ log: string }>(codexThreadKey(5));
  store.setSetting(codexThreadKey(5), { thread: 'cx2', person: 2, log: `${c?.log}${part('codex again')}` });
  // And back to Gemini: the Codex thread's turns, the Gemini ones among them, follow in order.
  s = alt.start(5, 2, 'gemini');
  assert.equal(s.resume, null);
  await alt.handover(dir, 5, 2, 'gemini', null, s.resume);
  assert.match(handover(), /codex said hi[\s\S]*gemini said hi[\s\S]*codex again/);
  assert.ok(alt.offClaude(5, 'claude-opus-5-5', null), 'an open thread keeps it off the Claude cache');
  // Back on Claude: the turns come first; a failed hand-back keeps them, a good one drops them.
  const back = alt.start(5, 2, null).handBack.map((m) => m.text);
  assert.equal(back.length, 1);
  assert.match(back[0], /<gemini-turns>[\s\S]*codex said hi[\s\S]*gemini said hi[\s\S]*codex again/);
  alt.handedBack(5, false);
  assert.equal(store.getSetting(geminiThreadKey(5)) !== null, true, 'a failed hand-back keeps the log');
  alt.handedBack(5, true);
  assert.equal(store.getSetting(codexThreadKey(5)), null);
  assert.equal(store.getSetting(geminiThreadKey(5)), null);
  assert.ok(!alt.offClaude(5, 'claude-opus-5-5', null));
});
